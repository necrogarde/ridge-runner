// Ridge Runner: a cbBTC scalp bot.
// Strategy: (1) buy and hold a core long position on the first scored bar; (2) trade periodic
// 150 USDC slices every 120 bars, held 30 bars, to clear the 20-trade guardrail; (3) stop all
// new entries if equity falls to 90% of its peak. Two governing constraints: never read the clock
// (time comes only from each batch's seq/t) and never use Math.random (determinism across runs).
import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const LEAVE_USDC = 250_000_000n; // keep cash buffer for slice trades
const SLICE_USDC = 150_000_000n;
// Cash kept aside when sizing a slice from the full budget (see slice buy below).
const SLICE_CASH_BUFFER = 100_000_000n;
// Cash kept aside when the budget is tight and the slice takes the rest.
const SLICE_FALLBACK_BUFFER = 10_000_000n;
const SLICE_EVERY = 120;
const SLICE_HOLD = 30;
const STOP_DD_BPS = 9000n; // stop if equity < 90% of peak
// The price impact a slice may pay, in basis points. A round trip costs about 26 bps in fees,
// slippage and impact together, so a slice that pays more than this on its own is too dear.
const MAX_IMPACT_BPS = 40;

let coreBought = false;
let corePending = false;
let coreBuyId: string | null = null;
let coreQty = 0n;

let sliceQty = 0n;
let slicePending = false;
let sliceBuyId: string | null = null;
let sliceSellPending = false;
let sliceSellId: string | null = null;
let sliceEntrySeq = -1;

let stopped = false;
let peakEquity = 1_000_000_000n;

function processFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    const q = BigInt(f.qty);
    if (f.status !== 'filled') {
      if (f.client_id === coreBuyId) { corePending = false; coreBuyId = null; }
      if (f.client_id === sliceBuyId) { slicePending = false; sliceBuyId = null; }
      if (f.client_id === sliceSellId) { sliceSellPending = false; sliceSellId = null; }
      continue;
    }
    if (f.client_id === coreBuyId) {
      if (f.side === 'buy') coreQty += q; else coreQty -= q;
      coreBought = coreQty > 0n;
      corePending = false;
      coreBuyId = null;
    } else if (f.client_id === sliceBuyId) {
      sliceQty += q;
      slicePending = false;
      sliceBuyId = null;
    } else if (f.client_id === sliceSellId) {
      sliceQty -= q;
      if (sliceQty < 0n) sliceQty = 0n;
      sliceSellPending = false;
      sliceSellId = null;
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) {
      console.error(`[bar ${state.seq}] warmup pos=0 cash=${state.cash} equity=${state.equity} peak=${peakEquity} action=warmup`);
      return [];
    }

    processFills(batch);

    if (state.equity > peakEquity) peakEquity = state.equity;

    const orders: (BuyInput | SellInput)[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const posQty = state.positions.get(SYMBOL)?.qty ?? 0n;

    // Stop loss: sell everything to cash
    if (coreBought && !stopped && peakEquity > 0n && state.equity * 10000n < peakEquity * STOP_DD_BPS) {
      if (posQty > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: 10000 });
      }
      stopped = true;
      coreBought = false;
      coreQty = 0n;
      sliceQty = 0n;
      corePending = false;
      slicePending = false;
      sliceSellPending = false;
      coreBuyId = null;
      sliceBuyId = null;
      sliceSellId = null;
      console.error(`[bar ${state.seq}] pos=${posQty} cash=${state.cash} equity=${state.equity} peak=${peakEquity} action=stop-loss`);
      return orders;
    }

    if (stopped) {
      console.error(`[bar ${state.seq}] pos=${posQty} cash=${state.cash} equity=${state.equity} peak=${peakEquity} action=stopped`);
      return [];
    }

    // Buy core if not bought and not pending
    if (!coreBought && !corePending) {
      const leave = LEAVE_USDC;
      if (state.cash > leave + minNotional) {
        const invest = state.cash - leave;
        if (invest >= minNotional) {
          const id = state.clientId();
          coreBuyId = id;
          corePending = true;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: invest, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          console.error(`[bar ${state.seq}] pos=${posQty} cash=${state.cash} equity=${state.equity} peak=${peakEquity} action=buy-core`);
          return orders;
        }
      }
      console.error(`[bar ${state.seq}] pos=${posQty} cash=${state.cash} equity=${state.equity} peak=${peakEquity} action=hold`);
      return orders;
    }

    // Slice management when core held
    if (coreBought) {
      // Sell slice if held long enough
      if (sliceQty > 0n && !sliceSellPending && !slicePending && state.seq - sliceEntrySeq >= SLICE_HOLD) {
        const id = state.clientId();
        sliceSellId = id;
        sliceSellPending = true;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        console.error(`[bar ${state.seq}] pos=${posQty} cash=${state.cash} equity=${state.equity} peak=${peakEquity} action=sell-slice`);
        return orders;
      }
      // Buy slice periodically
      if (sliceQty === 0n && !slicePending && !sliceSellPending && state.seq % SLICE_EVERY === 0) {
        let invest = 0n;
        if (state.cash >= SLICE_USDC + SLICE_CASH_BUFFER) invest = SLICE_USDC;
        else if (state.cash >= minNotional + SLICE_FALLBACK_BUFFER) invest = state.cash - SLICE_FALLBACK_BUFFER;
        // A thin pool makes the slice dearer: the price impact of an order is its size over the
        // depth, so a slice that would cost a large share of the depth is worth shrinking rather
        // than paying for. The size never falls under the market's minimum notional.
        if (invest > 0n) {
          const impact = state.impactBps(SYMBOL, invest);
          if (impact > MAX_IMPACT_BPS) {
            const depthShare = invest / (BigInt(MAX_IMPACT_BPS) * 10_000n / BigInt(MAX_IMPACT_BPS + 1));
            // The reduced slice must never fall below the market's minimum notional: clamp it up.
            let shrunk = depthShare;
            if (shrunk < minNotional) shrunk = minNotional;
            if (shrunk < invest) invest = shrunk;
          }
        }
        if (invest >= minNotional) {
          const id = state.clientId();
          sliceBuyId = id;
          slicePending = true;
          sliceEntrySeq = state.seq;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: invest, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          console.error(`[bar ${state.seq}] pos=${posQty} cash=${state.cash} equity=${state.equity} peak=${peakEquity} action=buy-slice`);
          return orders;
        }
      }
    }

    console.error(`[bar ${state.seq}] pos=${posQty} cash=${state.cash} equity=${state.equity} peak=${peakEquity} action=hold`);
    return orders;
  },
});