import { unstable_cache } from "next/cache";
import { authorize, handle, jsonResponse } from "../../../lib/api";
import { getDb, assertNoError } from "../../../lib/supabase";
import { parseInteger, parseInterval, parseSource, parseSymbol, parseTimestamp } from "../../../lib/params";

export const runtime = "nodejs";

const MAX_LIMIT = 2000;
const DEFAULT_LIMIT = 500;

// Allow only explicitly bounded, old windows into the server data cache. Live
// and incremental requests keep going to the origin; auth runs on every request.
const DAY_MS = 86_400_000;
function isHistoricalWindow(from: string | null, to: string | null): boolean {
  return from !== null && to !== null && from <= to && Date.parse(to) <= Date.now() - 2 * DAY_MS;
}

async function readCandles(
  symbol: ReturnType<typeof parseSymbol>,
  source: ReturnType<typeof parseSource>,
  interval: ReturnType<typeof parseInterval>,
  from: string | null,
  to: string | null,
  limit: number,
): Promise<Record<string, unknown>[]> {
  let query = getDb()
    .from("candles")
    .select("ts, open, high, low, close, volume, vol_ccy, confirmed")
    .eq("symbol", symbol)
    .eq("source", source)
    .eq("interval", interval);
  if (from) query = query.gte("ts", from);
  if (to) query = query.lte("ts", to);

  // With a `from` bound we return the earliest bars forward; otherwise the most recent `limit` bars.
  const ascending = from !== null;
  const { data, error } = await query.order("ts", { ascending }).limit(limit);
  assertNoError(error);

  const rows = (data ?? []) as Record<string, unknown>[];
  return ascending ? rows : rows.reverse();
}

class MutableWindow extends Error {
  constructor(readonly rows: Record<string, unknown>[]) {
    super("Candle window is empty or includes unconfirmed bars");
  }
}

const cachedHistory = unstable_cache(async (...args: Parameters<typeof readCandles>) => {
  const rows = await readCandles(...args);
  if (rows.length === 0 || rows.some((row) => row.confirmed !== true)) throw new MutableWindow(rows);
  return rows;
}, ["hive-confirmed-candles-v1"], { revalidate: 300 });

async function loadHistoricalCandles(...args: Parameters<typeof readCandles>) {
  try {
    return await cachedHistory(...args);
  } catch (error) {
    if (error instanceof MutableWindow) return error.rows;
    throw error;
  }
}

export async function GET(request: Request): Promise<Response> {
  return handle(async () => {
    const denied = await authorize(request);
    if (denied) return denied;

    const params = new URL(request.url).searchParams;
    const symbol = parseSymbol(params.get("symbol"));
    const source = parseSource(params.get("source"));
    const interval = parseInterval(params.get("interval"));
    const from = parseTimestamp(params.get("from"), "from");
    const to = parseTimestamp(params.get("to"), "to");
    const limit = parseInteger(params.get("limit"), "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);

    const args = [symbol, source, interval, from, to, limit] as const;
    const candles = isHistoricalWindow(from, to)
      ? await loadHistoricalCandles(...args)
      : await readCandles(...args);
    return jsonResponse({ symbol, source, interval, count: candles.length, candles });
  });
}
