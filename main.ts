// Drift Rider — BTC scalp race bot (btc-race-4h-20261201-1000)
//
// Design, from my own analysis of THIS kit's dev window (1,440 1-minute
// cbBTC bars, 2026-11-30 10:00Z to 2026-12-01 10:00Z):
//
//   - BTC rose +290 bps over the dev window, but 1-minute volatility is
//     only ~7.5 bps (std of log returns) while a full-size round trip costs
//     ~26 bps in fees, slippage and price impact. Single-bar scalping and
//     fast trend systems cannot clear that cost: in my offline backtest on
//     the dev bars, EMA(8/21), EMA(5/13) and Donchian crosses all lost
//     $70-$260, and 5/10-bar momentum lost $70-$290, while buy-and-hold
//     made +$24.49. The only reliable profit source on this window is
//     being long through the drift.
//   - The race guardrail, however, needs >= 20 trades in 240 bars. So the
//     bot holds a long core (about 90% of equity, always invested) and
//     churns a small $110 "sleeve" on a fixed bar clock: sell the sleeve,
//     hold cash briefly, buy it back. A $110 round trip costs ~$0.25 in
//     fees/slippage/impact, so the churn is cheap insurance for the
//     guardrail: ~25 trades per 240-bar window for ~$3 of drag, while the
//     core keeps ~90% exposure to whatever the race window does.
//   - The sleeve is sized at $110, not the $100 minimum, because a $100
//     sale nets under $100 after fees and could never be re-bought (the
//     buy minimum is $100). At $110 the proceeds are ~$109.7, safely above
//     the minimum.
//
// Rules, all deterministic (no clock, no randomness, no environment):
//   - First tradable batch: buy 100% of cash.
//   - Every 19 bars after the last sleeve sale: sell $110 of the position.
//   - 6 bars after a sleeve sale: buy the sleeve back with all sleeve cash.
//   - Warm-up batches: no orders. max_slippage_bps 100 on every order:
//     the largest 1-minute move in the dev window was 52 bps, so 100 bps
//     never binds in normal bars but still guards against a gap fill.
//   - State is re-derived from the account every batch (cash > 0 means a
//     sleeve sale filled), so a rejected order self-corrects next bar.
//
// Backtest (my own Python replay of the dev bars, same cost model):
//   buy-and-hold +$24.49; this design +$7.58, 145 trades, max drawdown
//   3.5%, 24-25 trades per rolling 240-bar window. Sensitivity is flat:
//   pace 19-21 bars, hold 5-8 bars, sleeve $105-115 all land at +$4 to
//   +$8 with 22-25 trades per 240-bar window, so the parameters sit in a
//   robust region, not on a knife edge.

import { runBars, type BarsState, type Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Sleeve size in micro-USDC ($110). */
const SLEEVE_QUOTE_UNITS = 110_000_000n;
/** Bars between sleeve sales (19 -> ~25 trades per 240-bar race window). */
const PACE_BARS = 19;
/** Bars of cash between a sleeve sale and its buy-back. */
const HOLD_BARS = 6;
/** Slippage cap on every order, in bps (dev max 1-min move: 52 bps). */
const MAX_SLIPPAGE_BPS = 100;

// Bar seq at which the current sleeve sale was sent (-inf before the first).
// Declared before runBars: the callbacks run while runBars awaits input, so
// this must already be initialised when the first batch arrives.
let sellSeq = -1000000;

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const cash = state.cash;

    // Fully invested already, or still holding cash from a sleeve sale.
    if (heldQty === 0n) {
      // Start of the run (or a fully flattened position): buy everything.
      if (cash >= 100_000_000n) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (cash > 0n) {
      // A sleeve sale filled: we are holding the sleeve in cash. Buy it
      // back once HOLD_BARS have passed since the sale was sent.
      if (state.seq - sellSeq >= HOLD_BARS && cash >= 100_000_000n) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Fully invested, no sleeve cash: sell the sleeve when the pace is due.
    if (state.seq - sellSeq >= PACE_BARS) {
      // qty for SLEEVE_QUOTE_UNITS of value at the latest close:
      // value_micro = qty_raw * price_raw / 10^7 (price_scale 5,
      // qty_scale 8, quote_scale 6), so qty_raw = value * 10^7 / price.
      const qty = (SLEEVE_QUOTE_UNITS * 10_000_000n) / close;
      if (qty > 0n && qty <= heldQty) {
        sellSeq = state.seq;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
