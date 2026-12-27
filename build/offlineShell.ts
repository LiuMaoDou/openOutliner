import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { OutputBundle } from "rollup";
import type { Plugin } from "vite";

const iconPath = "person/飞机.png";
const manifestPath = "manifest.webmanifest";

export function offlineAssets(bundle: OutputBundle): { shell: string[]; assets: string[] } {
  const shell = new Set(["/", `/${manifestPath}`, `/${iconPath}`]);
  const visit = (name: string) => {
    if (shell.has(`/${name}`)) return;
    const entry = bundle[name];
    if (!entry) return;
    shell.add(`/${name}`);
    if (entry.type === "chunk") entry.imports.forEach(visit);
  };
  for (const [name, entry] of Object.entries(bundle)) {
    // Vite emits dedicated workers as standalone assets. Precache them
    // alongside the WASM runtime, including for a fresh offline reload.
    const runtime = /\.(css|wasm)$/.test(name) || /\/database\.worker-.*\.js$/.test(name);
    if (runtime || (entry.type === "chunk" && (entry.isEntry || entry.name === "KnowledgeEditor"))) visit(name);
  }
  return {
    shell: [...shell],
    assets: [...new Set([...shell, ...Object.keys(bundle).filter(name => !name.endsWith(".map")).map(name => `/${name}`)])]
  };
}

export function serviceWorkerSource(version: string, shell: string[], assets: string[]): string {
  return `
const CACHE = "openoutliner-shell-${version}";
const SHELL = ${JSON.stringify(shell)};
const ASSETS = new Set(${JSON.stringify(assets)}.map(path => new URL(path, self.location.origin).href));
const assetKey = request => {
  const url = new URL(typeof request === "string" ? request : request.url, self.location.origin);
  url.search = "";
  return url.href;
};
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL)));
  // Keep the default waiting phase: open tabs retain their worker and cache.
});
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    // Activation happens after the previous worker has no remaining clients.
    for (const name of await caches.keys()) {
      if (name.startsWith("openoutliner-") && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});
self.addEventListener("message", event => {
  if (event.data?.type === "ACTIVATE_UPDATE") {
    event.waitUntil((async () => {
      const reply = value => event.ports?.[0]?.postMessage(value);
      try {
        const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const scope = self.registration.scope;
        const windows = clients.filter(client => client.url.startsWith(scope));
        if (!event.source?.id || windows.length !== 1 || windows[0].id !== event.source.id) {
          reply({ ok: false, error: "请关闭此网站的其他标签页或独立窗口后再更新；本机数据未清除。" });
          return;
        }
        await self.skipWaiting();
        reply({ ok: true });
      } catch { reply({ ok: false, error: "无法确认其他窗口的状态，更新已取消。" }); }
    })());
    return;
  }
  if (event.data?.type !== "CACHE_VISITED_ASSETS" || !Array.isArray(event.data.urls)) return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const urls = [...new Set(event.data.urls.filter(url => typeof url === "string").map(assetKey))].filter(url => ASSETS.has(url));
    // Cache fonts and icons loaded before the first worker took control.
    await Promise.all(urls.map(async url => {
      try {
        if (await cache.match(url)) return;
        const response = await fetch(url);
        if (response.ok) await cache.put(url, response);
      } catch { /* Optional assets must not prevent offline startup. */ }
    }));
  })());
});
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  const navigation = event.request.mode === "navigate";
  const key = navigation ? "/" : assetKey(event.request);
  if (!navigation && !ASSETS.has(key)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(key);
    if (cached) return cached;
    const response = await fetch(event.request);
    if (response.ok) {
      event.waitUntil(cache.put(key, response.clone()).catch(() => {}));
    }
    return response;
  })());
});
`;
}

export function offlineShell(): Plugin {
  let iconFile: string;
  let manifestFile: string;
  return {
    name: "offline-shell",
    configResolved(config) {
      iconFile = resolve(config.root, iconPath);
      manifestFile = resolve(config.publicDir, manifestPath);
    },
    buildStart() {
      this.addWatchFile(iconFile);
      this.addWatchFile(manifestFile);
    },
    generateBundle(_options, bundle) {
      const icon = readFileSync(iconFile);
      // The manifest refers to the stable icon URL on both static and Node hosts.
      this.emitFile({ type: "asset", fileName: iconPath, source: icon });
      const { shell, assets } = offlineAssets(bundle);
      const hash = createHash("sha256");
      // Vite copies the public directory separately from the Rollup bundle.
      hash.update(manifestPath).update("\0").update(readFileSync(manifestFile)).update("\0");
      for (const [name, entry] of Object.entries(bundle).sort(([left], [right]) => left.localeCompare(right))) {
        hash.update(name).update("\0").update(entry.type === "chunk" ? entry.code : entry.source).update("\0");
      }
      const version = hash.digest("hex").slice(0, 16);
      this.emitFile({ type: "asset", fileName: "sw.js", source: serviceWorkerSource(version, shell, assets) });
    }
  };
}
