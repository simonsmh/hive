import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/api/candles/route";
import { candleDeltaFrom, mergeCandleDelta } from "../src/modules/quotes/chart-math";
import type { CandleBar } from "../src/modules/quotes/mapper";

const { query, cache, reset } = vi.hoisted(() => {
  const read = vi.fn();
  const entries = new Map<string, unknown>();
  const cache = vi.fn((fn: (...args: never[]) => Promise<unknown>) => async (...args: never[]) => {
    const key = JSON.stringify(args);
    if (entries.has(key)) return entries.get(key);
    const value = await fn(...args);
    entries.set(key, value);
    return value;
  });
  return { query: read, cache, reset: () => entries.clear() };
});
vi.mock("next/cache", () => ({ unstable_cache: cache }));
vi.mock("../lib/supabase", () => ({
  getDb: () => {
    const chain = {
      from: () => chain, select: () => chain, eq: () => chain,
      gte: () => chain, lte: () => chain, order: () => chain, limit: query,
    };
    return chain;
  },
  assertNoError: (error: unknown) => { if (error) throw new Error("database unavailable"); },
}));

const url = "http://localhost/api/candles?symbol=BTC&interval=1m";
const history = "&from=2026-01-01&to=2026-01-03";
const request = (suffix = "", auth = true) => new Request(url + suffix, {
  headers: auth ? { authorization: "Bearer test-token" } : {},
});

describe("candle caching", () => {
  beforeEach(() => {
    vi.stubEnv("HIVE_API_TOKEN", "test-token");
    reset();
    query.mockReset().mockResolvedValue({ data: [{ ts: "2026-01-01", confirmed: true }], error: null });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("reuses normalized historical queries after authentication, without HTTP caching", async () => {
    expect((await GET(request(history))).status).toBe(200);
    const response = await GET(request("&from=2026-01-01T00:00:00Z&to=2026-01-03T00:00:00Z&limit=500"));
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ count: 1 });
    expect((await GET(request(history, false))).status).toBe(401);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("keeps the live tail and incremental fetch uncached", async () => {
    await GET(request()); await GET(request());
    await GET(request("&from=2026-01-01&limit=32")); await GET(request("&from=2026-01-01&limit=32"));
    expect(query.mock.calls.map(([limit]) => limit)).toEqual([500, 500, 32, 32]);
  });

  it("returns unconfirmed or empty history without retaining it", async () => {
    query.mockResolvedValueOnce({ data: [{ ts: "2026-01-01", confirmed: false }], error: null });
    query.mockResolvedValueOnce({ data: [], error: null });
    expect((await (await GET(request(history))).json()).candles).toEqual([{ ts: "2026-01-01", confirmed: false }]);
    expect((await (await GET(request(history))).json()).count).toBe(0);
    expect((await (await GET(request(history))).json()).count).toBe(1);
    await GET(request(history));
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("separates history across different query parameters", async () => {
    await GET(request(history));
    await GET(request(history + "&limit=12"));
    await GET(request(history + "&source=yahoo"));
    expect(query).toHaveBeenCalledTimes(3);
  });
});

const bar = (time: number, confirmed = true, close = time): CandleBar =>
  ({ time, open: time, high: time, low: time, close, volume: 100, confirmed });

it("overlaps the previous candle, replaces old values, appends and trims", () => {
  const previous = [bar(1), bar(2), bar(3, false)];
  const delta = [bar(2), bar(3, true, 30), bar(4, false)];
  expect(candleDeltaFrom(previous)).toBe(2);
  expect(candleDeltaFrom([bar(1)])).toBe(1);
  expect(candleDeltaFrom([])).toBeNull();
  expect(mergeCandleDelta(previous, [], 3)).toBe(previous);
  expect(mergeCandleDelta(previous, delta, 3)).toEqual(delta);
});
