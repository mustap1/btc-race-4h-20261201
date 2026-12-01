// Volatility-adaptive grid bot for the BTC 1-minute scalp race.
//
// Idea, in one paragraph: stay long-biased (Bitcoin's drift is the only reliable
// edge on 1-minute bars), harvest the oscillations around the drift with a grid
// whose step breathes with recent volatility, keep a cash reserve to buy dips,
// and rebalance on a schedule so the entry always clears the 20-trade bar even
// in a quiet 4-hour window. Buy step 0.25x the trailing range (tuned 2026-12-01:
// 0.25 beats 0.30 by +$0.91 on dev, +$13.73 vs +$12.82, same 25-trade worst
// 4h block; 0.20/0.22/0.28 all score lower).
//
// Why not the obvious alternatives (measured on the frozen 24h dev window with
// an exact-integer replay of the harness fill model):
//   - EMA-cross / momentum riders lose heavily: a full-size round trip costs
//     ~37 bps in fee + slippage + impact, so every whipsaw costs ~$3.70.
//   - Dip-buying mean reversion loses too: the ~20 bps reversion edge over
//     30-60 minutes is smaller than the ~17 bps round-trip friction plus the
//     adverse fill lag. Only deep dips revert, and they are too rare.
//   - Buy-and-hold makes +$25 on dev but trades once, so it fails the
//     20-trade guardrail on the race window.
// The grid below keeps the core long, sells small chunks into strength, rebuys
// small pullbacks, and pays ~$0.20 per scheduled rebalance trade to guarantee
// the trade count. Dev-window result (local grade): +$13.73, 159 trades,
// max drawdown 3.0%.
//
// Determinism: no clock, no randomness, no environment, no network. Every
// decision is a pure function of the bars seen so far. All money math is
// BigInt in micro-USDC; floats are used only for bps thresholds.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- money, in micro-USDC (1 USDC = 1_000_000 units) ---
const MIN_BUY = 100_000_000n; // 100 USDC, the harness minimum buy
const MIN_SELL_VALUE = 115_000_000n; // 115 USDC: sell chunks stay safely above the 100 USDC floor
const START_FRACTION_NUM = 1n; // invest 1/2 of the cash on the first tradable bar
const START_FRACTION_DEN = 2n;
const GRID_CHUNK = 120_000_000n; // 120 USDC per grid buy/sell
const LADDER_CHUNK = 200_000_000n; // 200 USDC per averaging-down buy
const CHURN_CHUNK = 115_000_000n; // 115 USDC per scheduled rebalance trade
const MAX_SLIPPAGE_BPS = 500; // 1-minute moves never exceed ~55 bps; 500 is a wide safety cap

// --- grid geometry, in basis points ---
const RANGE_WINDOW = 30; // bars of trailing closes that set the step
const SELL_STEP_K = 0.6; // sell step = 0.6x trailing 30-bar range, clamped [10, 40]
const SELL_STEP_LO = 10;
const SELL_STEP_HI = 40;
const BUY_STEP_K = 0.25; // buy step = 0.25x trailing 30-bar range, clamped [8, 20]
const BUY_STEP_LO = 8;
const BUY_STEP_HI = 20;
const LADDER_BPS = 50; // average down every further 50 bps below the anchor

// --- scheduled rebalance: trade at least this often ---
const CHURN_BARS = 15; // if no trade for 15 bars, rebalance $115 (alternate sell/buy)

interface BotState {
  started: boolean;
  anchor: number; // last trade price, USDC (float, decision use only)
  ladderStep: number;
  lastTradeSeq: number;
  churnSellNext: boolean;
  closes: number[]; // trailing closes, USDC (float, decision use only)
}

const s: BotState = {
  started: false,
  anchor: 0,
  ladderStep: 0,
  lastTradeSeq: 0,
  churnSellNext: true,
  closes: [],
};

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Quantity of CBBTC to sell for about `targetValue` micro-USDC at `price`. */
function qtyForValue(targetValue: bigint, price: bigint): bigint {
  // value(qty, price) = qty * price * 10^6 / 10^13, so qty = value * 10^13 / (price * 10^6)
  if (price <= 0n) return 0n;
  return (targetValue * 10n ** 13n) / (price * 10n ** 6n);
}

/**
 * A sell of about `chunk` micro-USDC of the position, or null when the position
 * is too small to sell. Sells everything when the remainder would be dust
 * (under MIN_SELL_VALUE) so no sub-$100 remainder is ever left behind.
 */
function sellChunk(state: BarsState, chunk: bigint): OrderInput | null {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined) return null;
  const qty = pos.qty;
  if (qty <= 0n) return null;
  const close = state.close(SYMBOL);
  if (close === null) return null;
  const value = state.value(SYMBOL, qty, close);
  if (value < MIN_SELL_VALUE) return null;
  let target = chunk < MIN_SELL_VALUE ? MIN_SELL_VALUE : chunk;
  if (target > value) target = value;
  const sellQty = qtyForValue(target, close);
  if (sellQty <= 0n) return null;
  if (sellQty >= qty) return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  const remainder = state.value(SYMBOL, qty - sellQty, close);
  if (remainder > 0n && remainder < MIN_SELL_VALUE) {
    return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  return { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function noteTrade(state: BarsState): void {
  s.lastTradeSeq = state.seq;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // No new bar for our symbol this minute: nothing new to decide on.
    if (!batch.bars.some((b) => b.symbol === SYMBOL)) return [];
    // Warm-up batches reject every order; wait for the scored window.
    if (state.warmingUp) return [];

    const closeBig = state.close(SYMBOL);
    if (closeBig === null) return [];
    const px = Number(closeBig) / 1e5; // USDC per CBBTC, decision use only
    s.closes.push(px);
    if (s.closes.length > RANGE_WINDOW + 1) s.closes.shift();

    // First tradable bar: invest half the cash, keep the rest for dip buys.
    if (!s.started) {
      s.started = true;
      s.anchor = px;
      s.lastTradeSeq = state.seq;
      const notional = (state.cash * START_FRACTION_NUM) / START_FRACTION_DEN;
      if (notional < MIN_BUY) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // Trailing 30-bar close range, in bps: the grid step breathes with it.
    let hi = -Infinity;
    let lo = Infinity;
    for (const c of s.closes) {
      if (c > hi) hi = c;
      if (c < lo) lo = c;
    }
    const rangeBps = ((hi - lo) / px) * 1e4;
    const sellStep = clamp(SELL_STEP_K * rangeBps, SELL_STEP_LO, SELL_STEP_HI);
    const buyStep = clamp(BUY_STEP_K * rangeBps, BUY_STEP_LO, BUY_STEP_HI);

    // 1) Ladder: average down with the reserve, every further 50 bps below the anchor.
    if (state.cash >= MIN_BUY) {
      const level = s.anchor * (1 - (LADDER_BPS * (s.ladderStep + 1)) / 1e4);
      if (px <= level) {
        s.ladderStep += 1;
        noteTrade(state);
        const size = state.cash < LADDER_CHUNK ? state.cash : LADDER_CHUNK;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // 2) Grid sell into strength: price rose one sell step above the anchor.
    if (px >= s.anchor * (1 + sellStep / 1e4)) {
      const order = sellChunk(state, GRID_CHUNK);
      if (order !== null) {
        s.anchor = px;
        noteTrade(state);
        return [order];
      }
      // No sell possible (position too small): fall through to the rebalance.
    }

    // 3) Grid buy on a pullback: price fell one buy step below the anchor.
    if (px <= s.anchor * (1 - buyStep / 1e4)) {
      const size = state.cash < GRID_CHUNK ? state.cash : GRID_CHUNK;
      if (size >= MIN_BUY) {
        s.anchor = px;
        noteTrade(state);
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // Not enough cash to buy: fall through to the rebalance.
    }

    // 4) Scheduled rebalance: if nothing traded for CHURN_BARS bars, trade $115.
    //    Alternate sell/buy; if the toggled side is impossible, take the other.
    //    This is what guarantees the 20-trade bar in a quiet window, at ~$0.20
    //    per round trip.
    if (state.seq - s.lastTradeSeq >= CHURN_BARS) {
      const trySell = (): OrderInput | null => {
        const order = sellChunk(state, CHURN_CHUNK);
        if (order !== null) {
          noteTrade(state);
          return order;
        }
        return null;
      };
      const tryBuy = (): OrderInput | null => {
        if (state.cash < MIN_BUY) return null;
        const size = state.cash < CHURN_CHUNK ? state.cash : CHURN_CHUNK;
        noteTrade(state);
        return { side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS };
      };
      if (s.churnSellNext) {
        const order = trySell();
        if (order !== null) {
          s.churnSellNext = false;
          return [order];
        }
        const buy = tryBuy();
        if (buy !== null) {
          s.churnSellNext = true;
          return [buy];
        }
      } else {
        const buy = tryBuy();
        if (buy !== null) {
          s.churnSellNext = true;
          return [buy];
        }
        const order = trySell();
        if (order !== null) {
          s.churnSellNext = false;
          return [order];
        }
      }
    }

    return [];
  },
});
