import { CalendarPlus, Ellipsis, Trash2, type LucideIcon } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { offlineShell } from "./build/offlineShell";

// One self-contained mask per repeated outline action. Use the same Lucide
// paths offline without building an SVG subtree for each virtual row.
function iconMask(icon: LucideIcon) {
  const svg = renderToStaticMarkup(createElement(icon))
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

export default defineConfig({
  plugins: [react(), offlineShell(), {
    name: "outline-icons",
    transformIndexHtml() {
      return [{ tag: "style", injectTo: "head", children: `:root {
        --row-calendar: ${iconMask(CalendarPlus)};
        --row-menu: ${iconMask(Ellipsis)};
        --row-delete: ${iconMask(Trash2)};
      }` }]
    }
  }],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4317",
        changeOrigin: false
      }
    }
  },
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
    sourcemap: true
  }
});
