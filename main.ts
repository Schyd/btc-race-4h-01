// BTC scalp-race bot: regime rider + paced momentum scalp.
//
// Two layers, one position (long only, CBBTC):
//
//  1. Slow layer ("regime rider"). Enters only when the 120-bar log return
//     exceeds +0.6% -- a sustained multi-hour rally, not a one-minute wiggle.
//     Buys a $250 probe, then scales in $250 at a time while the 120-bar
//     return stays above +0.5%, up to $1,000. Exits everything when the
//     120-bar return fades below +0.1%, or on a +1.5% take-profit / -1.0%
//     stop-loss measured from the volume-weighted average entry. After an
//     exit it waits 30 bars before it may enter again, so it cannot churn
//     at the top of a spike.
//  2. Fast layer ("paced momentum scalp"). Small $100 scalps that keep the
//     bot active: enter on two consecutive up closes, or on a one-minute
//     rise over +10 bps; exit on two consecutive down closes, a one-minute
//     fall under -10 bps, after 4 bars, or on +30 / -20 bps. A governor
//     stops the fast layer once 24 fills are banked, and a pacing rule
//     (one fill per six tradable bars) loosens the entry when the fill
//     count falls behind, so the 20-trade guardrail is met early in any
//     window instead of being chased at the end.
//
// Costs shape every choice here: a full-size round trip pays roughly
// 43 bps (fee + slippage + constant-product impact on a ~$640k pool),
// while a $100 round trip pays about 15 bps. That is why the slow layer
// scales in across bars (fresh pool depth each bar) and the fast layer
// never trades larger than $100.
//
// Deterministic by construction: every decision comes only from the bars
// fed in, the fills reported, and the account state. No clock, no
// environment, no unseeded randomness, no file or network access.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n; // $100 in quote units (USDC, 6 decimals)
const FAST_NOTIONAL = 100_000_000n; // $100 scalp
const PROBE_NOTIONAL = 250_000_000n; // $250 slow probe
const SCALE_NOTIONAL = 250_000_000n; // $250 slow scale-in
const MAX_SLIPPAGE_BPS = 150;
const FILL_TARGET = 24; // guardrail is 20 trades; bank a small buffer

// Slow layer.
const SLOW_LOOKBACK = 120;
const SLOW_ENTER = 0.006; // +0.6% 120-bar log return
const SLOW_SCALE = 0.005; // keep scaling while the 120-bar return tops +0.5%
const SLOW_EXIT_R = 0.001; // exit when the 120-bar return fades under +0.1%
const SLOW_TP = 0.015; // +1.5% from average entry
const SLOW_SL = -0.01; // -1.0% from average entry
const SLOW_COOLDOWN = 30; // bars to wait after a slow exit
const SCALE_STEPS = 3;

// Fast layer.
const FAST_TP = 0.003; // +30 bps
const FAST_SL = -0.002; // -20 bps
const FAST_MAX_HOLD = 4; // bars
const STRONG_MOVE = 0.001; // 10 bps in one minute

// --- run state (all derived from the feed; nothing else) -------------------
const closes: number[] = []; // close in USDC per BTC, in bar order
let fills = 0; // filled orders reported by the harness
let tradableBars = 0; // bars answered while trading was open
let cooldown = 0;
let slowActive = false;
let scaleLeft = 0;
let fastPending = false; // a fast buy was sent, fill not yet reported
let fastBuySeq = -1;
let fastLive = false; // a fast scalp position is held
let fastEntry = 0; // close at which the fast scalp was entered
let fastHold = 0;

function logReturn(lookback: number): number | null {
  if (closes.length <= lookback) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - lookback];
  if (then <= 0 || now <= 0) return null;
  return Math.log(now / then);
}

function buyOrder(notional: bigint): OrderInput {
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellAllOrder(qty: bigint): OrderInput {
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const fill of batch.fills) {
    if (fill.status === 'filled') fills += 1;
  }
  if (cooldown > 0) cooldown -= 1;

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar !== undefined) {
    closes.push(Number(BigInt(bar.c)) / 100000);
  }
  // Warm-up bars build history but never take orders; a barless batch
  // carries no new price, so there is nothing to decide on.
  if (state.warmingUp || bar === undefined) return [];
  tradableBars += 1;

  const pos = state.positions.get(SYMBOL);
  const qty = pos === undefined ? 0n : BigInt(pos.qty);
  const hasPos = qty > 0n;
  const cash = state.cash;
  const close = closes[closes.length - 1];

  // Average entry of the open position, in USDC per BTC. The harness
  // reports cost including fees, so this is a touch above the average
  // fill price -- conservative for the take-profit / stop-loss.
  let avgEntry = 0;
  if (hasPos && pos !== undefined) {
    avgEntry = (Number(BigInt(pos.cost)) * 100) / Number(qty);
  }

  // --- slow layer ---------------------------------------------------------
  if (slowActive) {
    if (!hasPos) {
      // Position already gone (sold); disarm cleanly.
      slowActive = false;
      scaleLeft = 0;
    } else {
      const r120 = logReturn(SLOW_LOOKBACK);
      const ret = avgEntry > 0 ? close / avgEntry - 1 : 0;
      if (
        (r120 !== null && r120 < SLOW_EXIT_R) ||
        ret > SLOW_TP ||
        ret < SLOW_SL
      ) {
        slowActive = false;
        scaleLeft = 0;
        cooldown = SLOW_COOLDOWN;
        return [sellAllOrder(qty)];
      }
      if (scaleLeft > 0 && r120 !== null && r120 > SLOW_SCALE && cash >= MIN_NOTIONAL) {
        // Never chase the top: only add while the price is still within
        // +0.3% of the average entry. (In the dev window the scale-ins all
        // filled below the probe, so this guard does not change them.)
        const chase = avgEntry > 0 ? close / avgEntry - 1 : 0;
        if (chase <= 0.003) {
          scaleLeft -= 1;
          const amt = cash < SCALE_NOTIONAL ? cash : SCALE_NOTIONAL;
          return [buyOrder(amt)];
        }
      }
      return [];
    }
  } else if (!hasPos && cooldown === 0) {
    const r120 = logReturn(SLOW_LOOKBACK);
    if (r120 !== null && r120 > SLOW_ENTER && cash >= MIN_NOTIONAL) {
      slowActive = true;
      scaleLeft = SCALE_STEPS;
      fastPending = false;
      fastLive = false;
      fastEntry = 0;
      const amt = cash < PROBE_NOTIONAL ? cash : PROBE_NOTIONAL;
      return [buyOrder(amt)];
    }
  }

  // --- fast layer (only while the slow layer is not riding a trend) -------
  if (slowActive) return [];

  // Reconcile the fast scalp with the position the harness reports.
  if (fastPending) {
    if (hasPos) {
      fastPending = false;
      fastLive = true;
      fastHold = 0;
    } else if (state.seq > fastBuySeq) {
      // The buy never filled (rejected); drop it.
      fastPending = false;
      fastEntry = 0;
    }
  }
  if (fastLive && !hasPos) {
    fastLive = false;
    fastEntry = 0;
  }

  if (!hasPos) {
    if (fastLive) {
      fastLive = false;
      fastEntry = 0;
    }
    if (fills < FILL_TARGET && cash >= FAST_NOTIONAL) {
      const pace = Math.min(FILL_TARGET, Math.floor(tradableBars / 6));
      const behind = pace - fills;
      const n = closes.length;
      const twoUp =
        n >= 3 && closes[n - 1] > closes[n - 2] && closes[n - 2] > closes[n - 3];
      const strongUp =
        n >= 2 && Math.log(closes[n - 1] / closes[n - 2]) > STRONG_MOVE;
      const anyUp = n >= 2 && closes[n - 1] > closes[n - 2];
      if (twoUp || strongUp || (behind >= 2 && anyUp) || behind >= 6) {
        fastPending = true;
        fastBuySeq = state.seq;
        fastEntry = close;
        return [buyOrder(FAST_NOTIONAL)];
      }
    }
  } else if (fastLive) {
    fastHold += 1;
    const n = closes.length;
    const twoDown =
      n >= 3 && closes[n - 1] < closes[n - 2] && closes[n - 2] < closes[n - 3];
    const strongDown =
      n >= 2 && Math.log(closes[n - 1] / closes[n - 2]) < -STRONG_MOVE;
    const ret = fastEntry > 0 ? close / fastEntry - 1 : 0;
    if (
      twoDown ||
      strongDown ||
      fastHold >= FAST_MAX_HOLD ||
      ret > FAST_TP ||
      ret < FAST_SL
    ) {
      fastLive = false;
      fastEntry = 0;
      return [sellAllOrder(qty)];
    }
  }

  return [];
}

await runBars({ onBatch });
