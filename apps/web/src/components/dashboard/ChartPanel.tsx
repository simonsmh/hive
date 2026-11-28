"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatPrice, formatSignedPercent, formatUtcDate } from "@/src/modules/format";
import { useTopic } from "@/src/modules/live/stream-client";
import { applyLivePrice, barChangePct, candleDeltaFrom, mergeCandleDelta, needsCandleReconcile, smaSeries } from "@/src/modules/quotes/chart-math";
import {
  summarizeLatest,
  toCandleBars,
  type CandleBar,
  type CandleRow,
  type QuoteView,
} from "@/src/modules/quotes/mapper";
import { MA_PERIODS, ProChart, maColor } from "./ProChart";

/** Mirrors INTERVALS in @hive/core without importing the server-oriented package client-side. */
const CHART_INTERVALS = ["1m", "5m", "15m", "1H", "1D"] as const;
type ChartInterval = (typeof CHART_INTERVALS)[number];

const INTERVAL_MS: Record<ChartInterval, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1H": 3_600_000,
  "1D": 86_400_000,
};

const INTERVAL_LIMIT: Record<ChartInterval, number> = { "1m": 480, "5m": 480, "15m": 480, "1H": 500, "1D": 500 };

const CANDLE_DELTA_LIMIT = 32;
const DEFAULT_MA: readonly number[] = [5, 10, 20];

interface CandlesResponse {
  candles?: unknown;
  error?: string;
}

/**
 * Interactive chart panel: server-rendered first paint from the initial bars, then
 * interval switching through /api/candles and a live tail folded in from the quote
 * stream, so the forming candle moves with the market between full refreshes.
 */
export function ChartPanel({
  symbol,
  initialBars,
  initialInterval,
}: {
  symbol: string;
  initialBars: CandleBar[];
  initialInterval: ChartInterval;
}) {
  const [interval, setInterval] = useState<ChartInterval>(initialInterval);
  const [bars, setBars] = useState<readonly CandleBar[]>(initialBars);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [enabledMa, setEnabledMa] = useState<readonly number[]>(DEFAULT_MA);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const barsIntervalRef = useRef<ChartInterval>(initialInterval);
  const barsRef = useRef<readonly CandleBar[]>(initialBars);
  // Keep fetched bars separate from the displayed candles that include live quotes.
  const authoritativeRef = useRef<readonly CandleBar[]>(initialBars);
  const requestPendingRef = useRef(false);
  // Newest live quote seen for this symbol. A reconcile fetch can take
  // hundreds of milliseconds; quotes arriving in flight must not be lost,
  // and the snapshot must never be folded back with an older quote than
  // the data it already carries.
  const latestQuoteRef = useRef<{ price: number; tsMs: number } | null>(null);
  useEffect(() => {
    barsRef.current = bars;
  }, [bars]);

  const loadBars = useCallback(
    (target: ChartInterval, requestId: number, incremental = false) => {
      requestPendingRef.current = true;
      setLoading(true);
      setError(null);
      setHoverIndex(null);
      const previous = authoritativeRef.current;
      const limit = INTERVAL_LIMIT[target];
      const from = incremental && barsIntervalRef.current === target ? candleDeltaFrom(previous) : null;
      async function fetchBars(size: number, since: number | null) {
        const params = new URLSearchParams({ symbol, source: "okx", interval: target, limit: String(size) });
        if (since !== null) params.set("from", String(since));
        const response = await fetch(`/api/candles?${params.toString()}`);
        const body = (await response.json()) as CandlesResponse;
        if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
        return toCandleBars(Array.isArray(body.candles) ? (body.candles as CandleRow[]) : []);
      }
      async function snapshot() {
        if (from === null) return fetchBars(limit, null);
        const delta = await fetchBars(CANDLE_DELTA_LIMIT, from);
        if (requestRef.current !== requestId) return previous;
        // An ascending delta at the cap may be truncated. Refresh the recent
        // window instead of keeping the chart stuck behind the live edge.
        if (delta.length >= CANDLE_DELTA_LIMIT) return fetchBars(limit, null);
        return mergeCandleDelta(previous, delta, limit);
      }
      void snapshot()
        .then((next) => {
          if (requestRef.current !== requestId) return;
          barsIntervalRef.current = target;
          authoritativeRef.current = next;
          // Fold the newest live quote back in: the server snapshot can still
          // predate it (the collector persists the ticker before the candles),
          // and dropping it would leave the chart behind until the next tick.
          // Always use the latest quote seen, never the older boundary quote
          // that may have triggered a reconcile: replaying a stale quote would
          // overwrite newer candles already present in the snapshot.
          // applyLivePrice is a no-op when the snapshot already covers it.
          const latest = latestQuoteRef.current;
          setBars(latest ? applyLivePrice(next, latest.price, latest.tsMs, INTERVAL_MS[target]) : next);
        })
        .catch((cause: unknown) => {
          if (requestRef.current !== requestId) return;
          setError(cause instanceof Error ? cause.message : "加载失败");
        })
        .finally(() => {
          if (requestRef.current !== requestId) return;
          requestPendingRef.current = false;
          setLoading(false);
        });
    },
    [symbol],
  );

  useEffect(() => {
    // Always bump the request id so a still-in-flight fetch for another interval
    // can never overwrite the newly selected one; skip the network round trip
    // only when the displayed bars already belong to this interval.
    const requestId = ++requestRef.current;
    if (barsIntervalRef.current === interval) {
      requestPendingRef.current = false;
      setLoading(false);
      return;
    }
    loadBars(interval, requestId);
  }, [interval, initialInterval, loadBars]);

  useTopic("quotes", (data) => {
    const quotes = (data as { quotes?: QuoteView[] } | null)?.quotes;
    const quote = quotes?.find((item) => item.symbol === symbol);
    if (!quote || quote.price === null || !quote.ts) return;
    const tsMs = Date.parse(quote.ts);
    if (!Number.isFinite(tsMs)) return;
    latestQuoteRef.current = { price: quote.price!, tsMs };
    const intervalMs = INTERVAL_MS[interval];
    // When the chart stays open across an interval boundary, the tail holds a
    // synthetic bar (sampled high/low, zero volume); reconcile it against the
    // authoritative series instead of letting the approximation linger. The
    // newest quote is replayed onto the fetched snapshot via latestQuoteRef,
    // so quotes arriving while the fetch is in flight are not lost.
    if (barsIntervalRef.current !== interval) return;
    if (!requestPendingRef.current && needsCandleReconcile(barsRef.current, tsMs, intervalMs)) {
      loadBars(interval, ++requestRef.current, true);
      return;
    }
    setBars((previous) => applyLivePrice(previous, quote.price!, tsMs, intervalMs));
  });

  const activeMa = useMemo(() => MA_PERIODS.filter((period) => enabledMa.includes(period)), [enabledMa]);
  const focus = hoverIndex !== null ? bars[hoverIndex] : bars[bars.length - 1];
  const latest = summarizeLatest(bars);
  const maValues = useMemo(() => {
    if (!focus) return [];
    const index = bars.indexOf(focus);
    return activeMa.map((period) => ({ period, value: smaSeries(bars, period)[index] ?? null }));
  }, [bars, focus, activeMa]);

  return (
    <div className="chart-panel">
      <div className="chart-toolbar">
        <nav className="chips" aria-label="选择周期">
          {CHART_INTERVALS.map((value) => (
            <button
              key={value}
              type="button"
              className="chip"
              aria-current={value === interval ? "true" : undefined}
              onClick={() => setInterval(value)}
            >
              {value}
            </button>
          ))}
        </nav>
        <div className="chips" aria-label="均线开关">
          {MA_PERIODS.map((period) => {
            const on = enabledMa.includes(period);
            return (
              <button
                key={period}
                type="button"
                className="chip chip-toggle"
                aria-pressed={on}
                aria-current={on ? "true" : undefined}
                onClick={() => setEnabledMa(on ? enabledMa.filter((p) => p !== period) : [...enabledMa, period])}
              >
                <span className="ma-swatch" style={{ background: maColor(period) }} aria-hidden="true" />
                MA{period}
              </button>
            );
          })}
        </div>
      </div>

      {latest ? (
        <div className="candle-summary">
          <strong className="price">{formatPrice(latest.close)}</strong>
          {latest.changePct === null ? null : (
            <span className={latest.changePct >= 0 ? "up" : "down"}>{formatSignedPercent(latest.changePct)}</span>
          )}
          <span className="muted">
            {formatUtcDate(latest.time)} {bars[bars.length - 1]?.confirmed ? "收盘" : "进行中"}
          </span>
          {loading ? <span className="muted">切换周期中…</span> : null}
        </div>
      ) : null}

      {error ? (
        <div className="error" role="alert">
          K 线加载失败：{error}
        </div>
      ) : bars.length === 0 ? (
        <div className="empty">
          <strong>{symbol} 暂无此周期数据</strong>
          采集函数写入该周期 K 线后会显示在这里。
        </div>
      ) : (
        <>
          <ProChart
            bars={bars}
            maPeriods={activeMa}
            intraday={interval !== "1D"}
            hoverIndex={hoverIndex}
            onHover={setHoverIndex}
          />
          {focus ? (
            <p className="chart-legend meta" aria-live="off">
              <span>{new Date(focus.time).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}</span>
              <span>
                开 {formatPrice(focus.open)} 高 {formatPrice(focus.high)} 低 {formatPrice(focus.low)} 收{" "}
                {formatPrice(focus.close)}
              </span>
              {(() => {
                const pct = barChangePct(focus);
                return pct === null ? null : (
                  <span className={pct >= 0 ? "up" : "down"}>{formatSignedPercent(pct)}</span>
                );
              })()}
              <span>量 {focus.volume > 0 ? focus.volume.toLocaleString("zh-CN") : "—"}</span>
              {maValues.map(({ period, value }) =>
                value === null ? null : (
                  <span key={period} style={{ color: maColor(period) }}>
                    MA{period} {formatPrice(value)}
                  </span>
                ),
              )}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
