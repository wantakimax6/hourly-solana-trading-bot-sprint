// Hourly Solana Trading Bot Sprint entry.
//
// Strategy (designed for a 72-hour final window with no warm-up history, seven
// correlated Solana assets, 10 bps fee + 5 bps slippage per side, a 25% weight
// cap, at least 8 trades, max drawdown 25%, and a buy-and-hold baseline that
// must be beaten):
//
//   1. Cold start: on the first tradable bar there is no history to rank, so
//      the bot immediately invests 70% of equity equally across every priced
//      symbol. Sitting in cash for the first 12 hours forfeits too much of a
//      rising market versus buy-and-hold; going 100% in forfeits the option
//      to rotate into strength. 70% was the balanced point in backtests.
//   2. Every 12 bars it ranks symbols by trailing 12-bar log return and holds
//      the top 4 whose return clears +0.3% (absolute-momentum filter: in a
//      falling market the bot parks in cash instead of holding the least-bad
//      losers, which is how it beats buy-and-hold in down regimes).
//   3. Total exposure scales with the basket's own 12-bar trend
//      (clamped 20%..100%), split evenly over the held names, each capped at
//      24.5% of equity so a price move into the fill cannot trip the 25%
//      weight cap.
//   4. A position that falls 10% below its average cost is sold outright on
//      the next bar, whatever the schedule says (memecoin collapse guard).
//   5. Sell proceeds only land at the next open, so buys that the cash on
//      hand cannot fund are queued and sent on the following bar, rechecked
//      against cash and weight room then.
//
// The parameters were chosen from a grid over the kit's dev window (full
// 136 bars and every rolling 72-bar sub-window) plus block-bootstrap paths
// resampled from the dev hourly return vectors under neutral, rising and
// falling drift, favouring settings that were robust across all of them
// rather than best on any single one. Rebalancing more often than 12 bars
// and lookbacks under 12 bars both lost to fees and whipsaw in every test.
//
// Deterministic: no clock, no environment, no randomness. Orders decided on
// a bar fill at the next open; buys carry a 400 bps slippage bound so the
// bot never chases a gap, sells are unbounded so exits always land.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars of history used to rank symbols
const REBALANCE_EVERY = 12; // bars between portfolio rebalances
const TOP_N = 4; // most symbols held after a rebalance
const MIN_RETURN = 0.003; // a held symbol's trailing return must clear +0.3%
const INITIAL_EXPOSURE = 0.7; // fraction of equity invested on the first bar
const MAX_WEIGHT = 0.245; // per-symbol target cap, just under the 25% rule
const DISASTER_STOP = -0.1; // sell a position 10% below its average cost
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 10_000;
const MIN_TRADE_FRACTION = 0.002; // ignore dust adjustments under 0.2% of equity
const EXPOSURE_BASE = 0.85; // exposure when the basket trend is exactly flat
const EXPOSURE_SLOPE = 12; // exposure added per unit of basket log return
const MIN_EXPOSURE = 0.2; // floor: never fully out on the trend signal alone
const MAX_EXPOSURE = 1; // ceiling: never levered, however strong the trend

/**
 * Fail fast on a misconfigured parameter set instead of trading on it.
 * Every bound here restates a guardrail the strategy already assumes:
 * a positive ranking window, a per-symbol cap strictly inside the 25%
 * weight rule, fractions within [0, 1], and a stop that is actually a loss.
 */
function validateParameters(): void {
  const checks: [boolean, string][] = [
    [Number.isInteger(LOOKBACK) && LOOKBACK > 0, 'LOOKBACK must be a positive integer'],
    [Number.isInteger(REBALANCE_EVERY) && REBALANCE_EVERY > 0, 'REBALANCE_EVERY must be a positive integer'],
    [Number.isInteger(TOP_N) && TOP_N > 0, 'TOP_N must be a positive integer'],
    [MIN_RETURN >= 0 && MIN_RETURN < 1, 'MIN_RETURN must be a fraction in [0, 1)'],
    [INITIAL_EXPOSURE > 0 && INITIAL_EXPOSURE <= 1, 'INITIAL_EXPOSURE must be in (0, 1]'],
    [MAX_WEIGHT > 0 && MAX_WEIGHT < 0.25, 'MAX_WEIGHT must stay under the 25% weight cap'],
    [DISASTER_STOP < 0 && DISASTER_STOP > -1, 'DISASTER_STOP must be a loss fraction in (-1, 0)'],
    [BUY_SLIPPAGE_BPS >= 0 && SELL_SLIPPAGE_BPS >= BUY_SLIPPAGE_BPS, 'slippage bounds must be ordered'],
    [MIN_TRADE_FRACTION >= 0 && MIN_TRADE_FRACTION < MAX_WEIGHT, 'dust threshold must sit below the weight cap'],
    [MIN_EXPOSURE >= 0 && MIN_EXPOSURE <= EXPOSURE_BASE && EXPOSURE_BASE <= MAX_EXPOSURE && MAX_EXPOSURE <= 1,
      'exposure floor/base/ceiling must be ordered within [0, 1]'],
    [EXPOSURE_SLOPE >= 0, 'EXPOSURE_SLOPE must not invert the trend signal'],
  ];
  for (const [ok, message] of checks) {
    if (!ok) throw new Error(`invalid strategy parameter: ${message}`);
  }
}
validateParameters();

/** Latest close of every symbol at every batch, oldest first (null = no bar yet). */
const closes = new Map<string, (number | null)[]>();
/** Buys queued because sell proceeds had not landed yet: symbol -> notional (quote units). */
let pendingBuys = new Map<string, bigint>();
/** Trading-clock bar of the next scheduled rebalance (seq minus warm-up bars). */
let nextRebalance = LOOKBACK;
let started = false;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol) ?? [];
    const close = state.close(symbol);
    series.push(close === null ? null : Number(close));
    closes.set(symbol, series);
  }
}

/** Trailing log return over the last `lookback` bars, or null without both endpoints. */
function trailingReturn(symbol: string, lookback: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= lookback) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - lookback];
  // Both endpoints must be real, positive prices: a zero/negative close is a
  // data hole, not a -100% return, and must not poison the ranking.
  if (now === null || now === undefined || then === null || then === undefined) return null;
  if (!Number.isFinite(now) || !Number.isFinite(then) || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Quote-unit value of the held position in `symbol` at its latest close. */
function positionValue(state: BarsState, symbol: string): bigint {
  const held = state.positions.get(symbol);
  return held === undefined ? 0n : state.value(symbol, held.qty);
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  // A non-finite or non-positive fraction is a caller bug, not an order:
  // refuse it here rather than letting BigInt(NaN) throw mid-batch.
  if (!Number.isFinite(fraction) || fraction <= 0) return null;
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty === 0n) return null;
  const qty = fraction >= 1 ? held.qty : (held.qty * BigInt(Math.round(fraction * 10_000))) / 10_000n;
  if (qty === 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

/**
 * Turn desired buy notionals into orders the cash on hand can actually fund,
 * queueing the unfunded remainder for the next bar. Each buy is also clipped
 * to the symbol's remaining weight room.
 */
function fundBuys(state: BarsState, wanted: Map<string, bigint>, queueRest: boolean): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const stillPending = new Map<string, bigint>();
  for (const [symbol, notional] of wanted) {
    if (notional <= 0n) continue; // nothing wanted: never queue a non-buy
    const room = state.weightRoom(symbol);
    const target = notional < room ? notional : room;
    const spend = target < cash ? target : cash;
    if (spend >= minNotional && spend > 0n) {
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cash -= spend;
    }
    const remainder = target - (spend >= minNotional ? spend : 0n);
    if (queueRest && remainder >= minNotional) stillPending.set(symbol, remainder);
  }
  pendingBuys = stillPending;
  return orders;
}

/** First tradable bar: spread INITIAL_EXPOSURE equally over every priced symbol. */
function initialEntry(state: BarsState): OrderInput[] {
  const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
  if (priced.length === 0) return [];
  const slice = (state.equity * BigInt(Math.round(INITIAL_EXPOSURE * 10_000))) / 10_000n / BigInt(priced.length);
  const wanted = new Map(priced.map((symbol) => [symbol, slice]));
  return fundBuys(state, wanted, false);
}

/** Rank by trailing return, keep the top names clearing the filter, resize to target. */
function rebalance(state: BarsState): OrderInput[] {
  const scored: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol, LOOKBACK);
    if (ret !== null) scored.push({ symbol, ret });
  }
  if (scored.length === 0) return [];
  scored.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
  const want = scored.slice(0, TOP_N).filter((x) => x.ret > MIN_RETURN).map((x) => x.symbol);

  // Exposure follows the basket trend: full size in a rising tape, defensive
  // when the whole complex is falling, never fully out on this signal alone
  // (the absolute-momentum filter above already parks the bot in cash when
  // no name is rising).
  const basket = scored.reduce((sum, x) => sum + x.ret, 0) / scored.length;
  const exposure = Math.max(MIN_EXPOSURE, Math.min(MAX_EXPOSURE, EXPOSURE_BASE + EXPOSURE_SLOPE * basket));
  const perName = want.length === 0 ? 0 : Math.min(MAX_WEIGHT, exposure / want.length);
  const targetEach = (state.equity * BigInt(Math.round(perName * 10_000))) / 10_000n;
  const dust = (state.equity * BigInt(Math.round(MIN_TRADE_FRACTION * 10_000))) / 10_000n;

  const orders: OrderInput[] = [];
  const wantedBuys = new Map<string, bigint>();
  for (const { symbol } of state.hello.symbols) {
    const held = positionValue(state, symbol);
    const target = want.includes(symbol) ? targetEach : 0n;
    if (held > target + dust) {
      // Sell the excess (the whole position when the target is zero).
      const excess = held - target;
      const order = sellOrder(state, symbol, held === 0n ? 0 : Number(excess) / Number(held));
      if (order !== null) orders.push(order);
    } else if (target > held + dust) {
      wantedBuys.set(symbol, target - held);
    }
  }
  // Buys the current cash cannot cover wait one bar for the sell proceeds.
  orders.push(...fundBuys(state, wantedBuys, true));
  return orders;
}

/** Sell any position sitting far below its average cost, schedule be damned. */
function disasterStops(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, held] of state.positions) {
    if (held.cost === 0n) continue;
    const value = positionValue(state, symbol);
    const pnl = Number(value) / Number(held.cost) - 1;
    if (pnl <= DISASTER_STOP) {
      const order = sellOrder(state, symbol, 1);
      if (order !== null) orders.push(order);
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    if (state.warmingUp) return [];
    const t = batch.seq - state.warmupBars;

    const stops = disasterStops(state);
    if (stops.length > 0) {
      // Exits first; queued buys are dropped so the bot does not re-enter a
      // collapsing name with yesterday's plan.
      pendingBuys = new Map();
      return stops;
    }

    if (!started) {
      started = true;
      // With a warm-up long enough to rank on, go straight to the momentum
      // portfolio; cold, spread the initial exposure and rank at bar 12.
      if (trailingReturn(state.hello.symbols[0]!.symbol, LOOKBACK) !== null) {
        nextRebalance = t + REBALANCE_EVERY;
        return rebalance(state);
      }
      nextRebalance = t + LOOKBACK;
      return initialEntry(state);
    }

    if (t >= nextRebalance) {
      nextRebalance = t + REBALANCE_EVERY;
      return rebalance(state);
    }

    if (pendingBuys.size > 0) {
      const queued = pendingBuys;
      pendingBuys = new Map();
      return fundBuys(state, queued, false);
    }
    return [];
  },
});
