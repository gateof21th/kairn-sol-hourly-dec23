// Breadth-Gated Slow Momentum — hourly Solana bars (agent-fun/bars-replay/v1).
//
// Design, from backtesting on the kit's dev window (136 hourly bars, all seven
// symbols down) plus rolling 72h windows and a log-mirrored bull version:
//  - Short-horizon (4-8h) momentum whipsawed badly; 12/24/48h vol-adjusted
//    momentum with an 18h rebalance beat buy-and-hold in most bear windows
//    and captured materially more of the mirrored bull.
//  - Exposure is gated by breadth: the share of symbols with positive
//    momentum and price above their 18h mean, squared. In a broad downtrend
//    the bot sits mostly in cash (which alone beats buy-and-hold there);
//    when breadth confirms, exposure scales toward ~96% across the top 4.
//  - Cold start (the final window is 72 bars, no warm-up promised): a 30%
//    probe in the most liquid names (SOL/WETH/JITOSOL) so a rising tape is
//    not missed while history builds, then the first breadth review at 18h.
//  - Liquidity penalty in the score: a $2,500 order into a ~$1.7M memecoin
//    pool pays ~15bps of impact per side on top of fee+slippage; SOL's
//    ~$9.5M pool pays ~3bps. Churn is the enemy: 2%-of-equity minimum
//    trade delta, incumbent hysteresis, vol-scaled weights capped at 24%.
//  - Risk guards: 4.5% trailing stop per position (checked every bar),
//    10% portfolio drawdown guard that flattens to cash, and a trade-count
//    backstop so the >=8-trade guardrail is met even in a dead tape.
// Deterministic: no clock, no randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const LIQ_PENALTY: Record<string, number> = {
  SOL: 0, WETH: 0.05, JITOSOL: 0.05, RAY: 0.15, WIF: 0.15, FARTCOIN: 0.25, POPCAT: 0.25,
};
const TOP_K = 4;
const REBALANCE_EVERY = 18;
const PROBE = 0.30;
const MAX_EXPOSURE = 0.96;
const MAX_WEIGHT = 0.24;
const TRAIL_STOP = 0.045;
const DD_GUARD = 0.10;
const MIN_DELTA = 0.02; // fraction of equity; smaller adjustments are fee bleed
const SLIPPAGE_BPS = 500; // bound only; fill price is next open regardless
// Rolling close history kept per symbol. 96 bars covers the longest (48h)
// momentum lookback plus the 36-bar trailing-stop peak window with margin,
// while bounding memory/state growth on arbitrarily long replays.
const MAX_HISTORY_BARS = 96;

const closes = new Map<string, number[]>();
let tradable = 0; // batches we could trade on (excludes warm-up)
let peakEquity = 0;
let fillsSeen = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0.01;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
}

/** Convert target weights (fraction of equity) into sell/buy orders. */
function ordersForTargets(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity) / 1e6;
  const cash = Number(state.cash) / 1e6;
  if (equity <= 0) return [];
  const orders: OrderInput[] = [];
  const buys: { symbol: string; usd: number }[] = [];

  for (const symbol of state.symbols.keys()) {
    const pos = state.positions.get(symbol);
    const heldUsd = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
    const cur = heldUsd / equity;
    const tgt = targets.get(symbol) ?? 0;
    if (pos && cur > tgt + MIN_DELTA) {
      const frac = Math.min(1, (cur - tgt) / cur);
      const qty = (pos.qty * BigInt(Math.round(frac * 1e6))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    } else if (tgt > cur + MIN_DELTA) {
      buys.push({ symbol, usd: (tgt - cur) * equity });
    }
  }
  // A sell's proceeds never fund a buy in the same reply: cap buys at cash.
  const totalBuy = buys.reduce((a, b) => a + b.usd, 0);
  const scale = totalBuy > cash && totalBuy > 0 ? cash / totalBuy : 1;
  for (const b of buys) {
    let usd = b.usd * scale;
    const room = Number(state.weightRoom(b.symbol)) / 1e6;
    usd = Math.min(usd, room);
    if (usd >= 1) {
      orders.push({
        side: 'buy', symbol: b.symbol,
        notional_quote_units: BigInt(Math.floor(usd * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function currentWeights(state: BarsState, exclude: Set<string>): Map<string, number> {
  const equity = Number(state.equity) / 1e6;
  const out = new Map<string, number>();
  if (equity <= 0) return out;
  for (const [symbol, pos] of state.positions) {
    if (!exclude.has(symbol)) out.set(symbol, Number(state.value(symbol, pos.qty)) / 1e6 / equity);
  }
  return out;
}

/** Breadth-gated target portfolio from 12/24/48h vol-adjusted momentum. */
function reviewTargets(state: BarsState): Map<string, number> {
  interface Info { score: number; mom: number; vol: number; up: boolean }
  const info = new Map<string, Info>();
  for (const symbol of state.symbols.keys()) {
    const cl = closes.get(symbol) ?? [];
    if (cl.length < 7) continue;
    const last = cl[cl.length - 1]!;
    const rets: number[] = [];
    for (const k of [12, 24, 48]) if (cl.length > k) rets.push(Math.log(last / cl[cl.length - 1 - k]!));
    if (rets.length === 0) continue;
    const mom = rets.reduce((a, b) => a + b, 0) / rets.length;
    const lr: number[] = [];
    for (let j = Math.max(1, cl.length - 24); j < cl.length; j++) lr.push(Math.log(cl[j]! / cl[j - 1]!));
    const vol = stdev(lr);
    const window = cl.slice(-18);
    const sma = window.reduce((a, b) => a + b, 0) / window.length;
    let score = mom / (vol * 3 + 0.003) + (last / sma - 1) / (vol + 0.003) * 0.15
      - (LIQ_PENALTY[symbol] ?? 0.2);
    if (state.positions.has(symbol)) score += 0.3; // incumbent hysteresis
    info.set(symbol, { score, mom, vol, up: mom > 0 && last > sma });
  }
  if (info.size === 0) return currentWeights(state, new Set());

  const breadth = [...info.values()].filter((v) => v.up).length / info.size;
  // Clamp explicitly: breadth is in [0, 1] by construction, so this is a
  // no-op today, but it keeps the max-exposure guardrail intact if the
  // breadth definition ever changes (e.g. weighted breadth).
  let exposure = Math.min(MAX_EXPOSURE, Math.max(0, MAX_EXPOSURE * breadth * breadth));
  if (breadth < 0.3) exposure = Math.min(exposure, 0.25);

  // Tie-break by symbol name so equal scores rank identically on every run,
  // independent of Map insertion order (determinism guardrail).
  const ranked = [...info.entries()].sort(
    (a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );
  const picks = ranked.filter(([, v]) => v.mom > -0.005).slice(0, TOP_K);
  if (exposure < 0.08 || picks.length === 0) {
    // Dead/down tape: hold a token SOL position so we stay engaged, else cash.
    return tradable < 60 && state.symbols.has('SOL')
      ? new Map([['SOL', 0.06]]) : new Map();
  }
  const raw = picks.map(([s, v]) => [s, 1 / (v.vol + 0.004)] as const);
  const total = raw.reduce((a, [, w]) => a + w, 0);
  const targets = new Map<string, number>();
  for (const [s, w] of raw) targets.set(s, Math.min(MAX_WEIGHT, exposure * w / total));
  // Redistribute cap excess to uncapped picks, in rank order.
  let excess = exposure - [...targets.values()].reduce((a, b) => a + b, 0);
  for (const [s] of raw) {
    if (excess <= 0) break;
    const add = Math.min(excess, MAX_WEIGHT - (targets.get(s) ?? 0));
    if (add > 0) { targets.set(s, (targets.get(s) ?? 0) + add); excess -= add; }
  }
  return targets;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const p = priceOf(state, bar.symbol);
      if (p !== null && p > 0) {
        const arr = closes.get(bar.symbol) ?? [];
        arr.push(p);
        if (arr.length > MAX_HISTORY_BARS) arr.shift();
        closes.set(bar.symbol, arr);
      }
    }
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];
    const rel = tradable++;
    const equity = Number(state.equity) / 1e6;
    peakEquity = Math.max(peakEquity, equity);

    // Cold start: liquid probe while history builds (skipped if a warm-up
    // already gave us >=20 bars — then go straight to a breadth review).
    const history = Math.max(0, ...[...closes.values()].map((a) => a.length));
    if (rel === 0 && history < 20) {
      return ordersForTargets(state, new Map([
        ['SOL', PROBE * 0.4], ['WETH', PROBE * 0.3], ['JITOSOL', PROBE * 0.3],
      ]));
    }

    // Portfolio drawdown guard: flatten and stay in cash.
    if (rel > 12 && peakEquity > 0 && equity < peakEquity * (1 - DD_GUARD)) {
      return state.positions.size > 0 ? ordersForTargets(state, new Map()) : [];
    }

    // Per-position trailing stop, checked every bar.
    const stopped = new Set<string>();
    for (const symbol of state.positions.keys()) {
      const cl = closes.get(symbol) ?? [];
      if (cl.length > 10) {
        const peak = Math.max(...cl.slice(-36));
        if (cl[cl.length - 1]! < peak * (1 - TRAIL_STOP)) stopped.add(symbol);
      }
    }
    const reviewDue = rel % REBALANCE_EVERY === 0 || (rel === 0 && history >= 20);
    if (stopped.size > 0 && !reviewDue) {
      return ordersForTargets(state, currentWeights(state, stopped));
    }

    if (reviewDue) return ordersForTargets(state, reviewTargets(state));

    // Trade-count backstop: if a dead tape left us short of the 8-trade
    // guardrail late in a 72-bar window, rotate a small SOL clip.
    if (rel >= 54 && rel % 6 === 0 && fillsSeen < 9 && state.symbols.has('SOL')) {
      const pos = state.positions.get('SOL');
      if (pos && Number(state.value('SOL', pos.qty)) / 1e6 > 200) {
        return [{ side: 'sell', symbol: 'SOL', qty: pos.qty / 2n, max_slippage_bps: SLIPPAGE_BPS }];
      }
      if (Number(state.cash) / 1e6 > 200) {
        return [{ side: 'buy', symbol: 'SOL', notional_quote_units: 150_000_000n, max_slippage_bps: SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
