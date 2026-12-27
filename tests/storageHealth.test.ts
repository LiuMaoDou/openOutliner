import { afterEach, describe, expect, it, vi } from "vitest";
import { diagnose, openStore, StorageFailure } from "../src/web/storageHealth";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("local database diagnosis", () => {
  it.each([
    ["SecurityError", "允许此网站"],
    ["QuotaExceededError", "空间不足"],
    ["VersionError", "版本较新"],
    ["UnknownError", "可能损坏"]
  ])("retains the underlying %s and the failure stage", (name, hint) => {
    const failure = diagnose(new StorageFailure("打开 IndexedDB", new DOMException("original", name)));
    expect(failure.advice).toContain(hint);
    expect(failure.detail).toContain(name + " · original");
    expect(failure.stage).toBe("打开 IndexedDB");
  });

  it("does not create a missing store from a worker read", async () => {
    const abort = vi.fn();
    const request = { transaction: { abort }, error: new DOMException("Missing", "AbortError") } as unknown as IDBOpenDBRequest;
    vi.stubGlobal("indexedDB", { open: () => request });
    const result = openStore("test", { existingOnly: true });
    request.onupgradeneeded?.(new Event("upgradeneeded") as IDBVersionChangeEvent);
    expect(abort).toHaveBeenCalledOnce();
    request.onerror?.(new Event("error"));
    await expect(result).rejects.toMatchObject({ cause: { name: "AbortError" } });
  });

  it.each(["blocked", "timeout"])("rejects %s and closes a late successful handle", async mode => {
    vi.useFakeTimers();
    const request = { result: { close: vi.fn() } } as unknown as IDBOpenDBRequest;
    vi.stubGlobal("indexedDB", { open: () => request });
    const result = openStore("test");
    const rejected = expect(result).rejects.toMatchObject({
      cause: { name: mode === "blocked" ? "BlockedError" : "TimeoutError" }
    });
    if (mode === "blocked") request.onblocked?.(new Event("blocked") as IDBVersionChangeEvent);
    else await vi.advanceTimersByTimeAsync(12_000);
    await rejected;
    request.onsuccess?.(new Event("success"));
    expect(request.result.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
