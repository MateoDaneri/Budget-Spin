import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearFxRateCacheForTests, fetchLatestFxRate } from "@/src/finance/fx-rate";

describe("fetchLatestFxRate in-memory TTL cache", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearFxRateCacheForTests();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    clearFxRateCacheForTests();
  });

  it("caches responses for 6 hours, deduplicates concurrent calls, uses cache: no-store, and expires after TTL", async () => {
    let calls = 0;
    const seenInits: Array<RequestInit | undefined> = [];
    globalThis.fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      seenInits.push(init);
      return new Response(
        JSON.stringify({ base: "USD", quote: "UYU", rate: 40 + calls, date: "2026-11-10" }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    // Concurrent calls share one in-flight fetch
    const [a, b] = await Promise.all([fetchLatestFxRate("USD", "UYU"), fetchLatestFxRate("USD", "UYU")]);
    expect(calls).toBe(1);
    expect(seenInits[0]?.cache).toBe("no-store");
    expect("next" in (seenInits[0] ?? {})).toBe(false);
    expect(a.rate).toBe(41);
    expect(b.rate).toBe(41);

    // Subsequent call within TTL hits memory cache
    const c = await fetchLatestFxRate("USD", "UYU");
    expect(calls).toBe(1);
    expect(c.rate).toBe(41);

    // Advance past 6h TTL -> re-fetches
    vi.advanceTimersByTime(6 * 60 * 60 * 1000 + 1);
    const d = await fetchLatestFxRate("USD", "UYU");
    expect(calls).toBe(2);
    expect(d.rate).toBe(42);

    // clearFxRateCacheForTests forces a fresh fetch immediately
    clearFxRateCacheForTests();
    const e = await fetchLatestFxRate("USD", "UYU");
    expect(calls).toBe(3);
    expect(e.rate).toBe(43);
  });

  it("does not cache HTTP errors and rejects invalid currency codes", async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response("fail", { status: 503 });
      return new Response(
        JSON.stringify({ base: "USD", quote: "UYU", rate: 40.5, date: "2026-11-10" }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    await expect(fetchLatestFxRate("usd", "UYU")).rejects.toThrow("Invalid currency pair");
    expect(calls).toBe(0);

    await expect(fetchLatestFxRate("USD", "UYU")).rejects.toThrow("HTTP 503");
    const recovered = await fetchLatestFxRate("USD", "UYU");
    expect(recovered.rate).toBe(40.5);
    expect(calls).toBe(2);
  });
});
