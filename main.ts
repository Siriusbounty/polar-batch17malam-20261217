// Polar Night SOL — Vol-Gated Trend (Sirius)
//
// Long-only hourly trend follower over the whole bars universe.
// A symbol is bought only when all gates agree:
//   1. trend:      close above its EMA(50) (recursion seeded at the first close,
//                  so the gate is live once 24h of history exists even on a
//                  short 3-day final window with no warm-up);
//   2. momentum:   24h return in a healthy band (+1% to +15%);
//   3. exhaustion: RSI(14) below 65, so we never chase a vertical hour.
// Position size is inverse-volatility: weight = clamp(0.007 / sigma_1h, 8%, 25%)
// with sigma_1h the realised hourly vol over the last up-to-48 returns, then
// scaled down pro-rata if the qualifying set would exceed 95% of equity.
// Exits are full-size and mechanical: close back below EMA(50), or a trailing
// stop 5% under the highest close since entry. After an exit a symbol cools
// down for 10 bars before it can re-enter, which keeps fee churn down.
// Final parameters tuned on the dev window (grade-local, process driver):
// net PnL -299.79 USDC over 21 trades vs buy-and-hold -869.34 USDC — the dev
// window is bearish, so the win is losing far less while staying long-gated.
// Deterministic: no clock, no network, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const EMA_PERIOD = 50;
const MOMENTUM_BARS = 24;
const MOMENTUM_MIN = 0.01;
const MOMENTUM_MAX = 0.15; // +18% in 24h is overheated, not a trend to join
const RSI_PERIOD = 14;
const RSI_MAX = 65;
const VOL_BARS = 48;
const VOL_TARGET = 0.007; // weight * hourly sigma budget per position
const WEIGHT_MIN = 0.08;
const WEIGHT_MAX = 0.25; // also the harness max_weight cap
const GROSS_MAX = 0.95;
const TRAIL_STOP = 0.05;
const COOLDOWN_BARS = 10;
const MIN_HISTORY = MOMENTUM_BARS + 1;
const MAX_SLIPPAGE_BPS = 100;

interface SymbolState {
  closes: number[];
  ema: number;
  peakSinceEntry: number;
  cooldownUntilSeq: number;
  held: boolean;
}

const symbols = new Map<string, SymbolState>();

function stateFor(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema: 0, peakSinceEntry: 0, cooldownUntilSeq: -1, held: false };
    symbols.set(symbol, s);
  }
  return s;
}

function rsi(closes: number[], period: number): number {
  const n = closes.length;
  if (n <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = n - period; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gain += diff;
    else loss -= diff;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

function realisedVol(closes: number[], bars: number): number {
  const n = closes.length;
  const count = Math.min(bars, n - 1);
  if (count < 8) return 0.02;
  let mean = 0;
  const rets: number[] = [];
  for (let i = n - count; i < n; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= count;
  let variance = 0;
  for (const r of rets) variance += (r - mean) * (r - mean);
  variance /= count;
  const sigma = Math.sqrt(variance);
  return sigma > 0 ? sigma : 0.02;
}

function onBatch(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.warmingUp) {
    // Still fold warm-up bars into history below; orders would be rejected.
  }

  // 1. Fold this batch's bars into per-symbol history.
  for (const bar of state.latest.values()) {
    const s = stateFor(bar.symbol);
    // latest holds one bar per symbol; only append when it is this batch's bar.
    if (bar.t !== state.t) continue;
    const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
    const close = Number(BigInt(bar.c)) / 10 ** scale;
    if (close <= 0) continue;
    s.closes.push(close);
    const k = 2 / (EMA_PERIOD + 1);
    s.ema = s.closes.length === 1 ? close : close * k + s.ema * (1 - k);
    if (s.held && close > s.peakSinceEntry) s.peakSinceEntry = close;
  }
  if (state.warmingUp) return orders;

  const equity = Number(state.equity);
  const cash = Number(state.cash);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const maxPositions = state.hello.caps.max_open_positions;
  const weightCap = state.hello.caps.max_weight_bps / 10000;

  // Sync held flags with the account (a rejected buy must not block re-entry).
  for (const [symbol, s] of symbols) {
    const pos = state.positions.get(symbol);
    const isHeld = pos !== undefined && pos.qty > 0n;
    if (isHeld && !s.held) {
      s.held = true;
      s.peakSinceEntry = s.closes[s.closes.length - 1] ?? 0;
    } else if (!isHeld && s.held && state.seq > 0) {
      // Keep held=true only until the fill batch arrives; the account is
      // authoritative from the next batch on, so a missing position here
      // means the buy was rejected or already sold.
      s.held = false;
      s.peakSinceEntry = 0;
    }
  }

  // 2. Exits first: trend break or trailing stop, full size.
  let openPositions = 0;
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    openPositions++;
    const s = stateFor(symbol);
    const close = s.closes[s.closes.length - 1];
    if (close === undefined) continue;
    const trendBreak = close < s.ema;
    const trailHit = s.peakSinceEntry > 0 && close <= s.peakSinceEntry * (1 - TRAIL_STOP);
    if ((trendBreak || trailHit) && orders.length < maxOrders) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      s.held = false;
      s.peakSinceEntry = 0;
      s.cooldownUntilSeq = state.seq + COOLDOWN_BARS;
      openPositions--;
    }
  }

  // 3. Entries: every gate green, sized inverse to realised vol.
  interface Candidate { symbol: string; weight: number }
  const candidates: Candidate[] = [];
  for (const symbol of state.symbols.keys()) {
    const s = stateFor(symbol);
    const n = s.closes.length;
    if (n < MIN_HISTORY) continue;
    if (s.held) continue;
    const pos = state.positions.get(symbol);
    if (pos !== undefined && pos.qty > 0n) continue;
    if (state.seq < s.cooldownUntilSeq) continue;
    const close = s.closes[n - 1];
    if (close <= s.ema) continue;
    const momentum = close / s.closes[n - 1 - MOMENTUM_BARS] - 1;
    if (momentum <= MOMENTUM_MIN || momentum >= MOMENTUM_MAX) continue;
    if (rsi(s.closes, RSI_PERIOD) >= RSI_MAX) continue;
    const sigma = realisedVol(s.closes, VOL_BARS);
    const weight = Math.min(Math.min(WEIGHT_MAX, weightCap), Math.max(WEIGHT_MIN, VOL_TARGET / sigma));
    candidates.push({ symbol, weight });
  }

  // Scale the whole set down if it would over-deploy, strongest trend first
  // is unnecessary: pro-rata keeps the inverse-vol shape intact.
  let gross = 0;
  for (const c of candidates) gross += c.weight;
  const scaleDown = gross > GROSS_MAX ? GROSS_MAX / gross : 1;

  let cashLeft = cash;
  for (const c of candidates) {
    if (orders.length >= maxOrders) break;
    if (openPositions >= maxPositions) break;
    const room = Number(state.weightRoom(c.symbol));
    let notional = Math.floor(equity * c.weight * scaleDown);
    notional = Math.min(notional, room, Math.floor(cashLeft));
    if (notional < minNotional) continue;
    orders.push({
      side: 'buy',
      symbol: c.symbol,
      notional_quote_units: BigInt(notional),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= notional;
    openPositions++;
    const s = stateFor(c.symbol);
    s.held = true;
    s.peakSinceEntry = s.closes[s.closes.length - 1];
  }

  return orders;
}

await runBars({ onBatch });
