/**
 * Steady Basket: invest conservatively in four equal slices, then make tiny
 * periodic corrections. Preserve cash for execution costs, reduce exposure
 * once at 12% drawdown, and exit permanently at 20% drawdown.
 * Decisions depend only on replay state; no clock, randomness, or external IO.
 */
import { runBars } from './vendor/makefun-bars.ts';

const USDC = 1_000_000n;
const INITIAL_BPS = 2300n;
const REBALANCE_BARS = 36;
const MICRO_MIN = 2n * USDC;
const MICRO_MAX = 6n * USDC;
const STOP_SEQ = 1420;
const SLIPPAGE_BPS = 10000;

const min = (a: bigint, b: bigint): bigint => a < b ? a : b;
// Accept either decimal-place counts or explicit scale factors.
function scaleUnits(value: number | string | bigint): bigint {
  const scale = BigInt(value);
  return scale <= 18n ? 10n ** scale : scale;
}

let entered = false;
let firstTradeSeq = 0;
let peakEquity = 0n;
let reduced = false;
let stopped = false;

await runBars({
  onBatch(state, batch) {
    type Order =
      | { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number }
      | { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number };
    const orders: Order[] = [];
    if (state.warmingUp || stopped) return orders;
    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    if (batch.seq >= STOP_SEQ || equity <= 0n) return orders;

    const caps = state.hello.caps;
    const limit = Math.min(4, caps.max_orders_per_bar);
    const weightBps = BigInt(caps.max_weight_bps);
    const minimumBuy = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.hello.symbols.flatMap(asset => {
      const position = state.positions.get(asset.symbol);
      const price = state.close(asset.symbol);
      if (!position || position.qty <= 0n || price === null || price <= 0n) return [];
      const denominator = scaleUnits(asset.price_scale) * scaleUnits(asset.qty_scale);
      const value = position.qty * price * USDC / denominator;
      return [{ symbol: asset.symbol, qty: position.qty, price, denominator, value }];
    });

    if (equity * 100n < peakEquity * 80n) {
      for (const position of held.slice(0, limit)) {
        orders.push({ side: 'sell', symbol: position.symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
      stopped = true;
      return orders;
    }
    if (!reduced && equity * 100n < peakEquity * 88n) {
      for (const position of held.slice(0, limit)) {
        const qty = position.qty / 2n;
        if (qty > 0n) orders.push({ side: 'sell', symbol: position.symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
      reduced = true;
      return orders;
    }

    // Every buy is funded from current cash; sale proceeds are never assumed.
    let cash = state.cash;
    const addBuy = (symbol: string, notional: bigint, currentValue: bigint): boolean => {
      const debit = notional + (notional + 99n) / 100n;
      if (orders.length >= limit || notional < minimumBuy || debit > cash) return false;
      if ((currentValue + notional) * 10000n > equity * weightBps) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
      cash -= debit;
      return true;
    };

    if (!entered) {
      const slice = equity * min(INITIAL_BPS, weightBps) / 10000n;
      let slots = Math.max(0, caps.max_open_positions - state.positions.size);
      for (const asset of state.hello.symbols) {
        const price = state.close(asset.symbol);
        if (slots <= 0 || orders.length >= limit) break;
        if (price === null || price <= 0n || state.positions.has(asset.symbol)) continue;
        if (addBuy(asset.symbol, slice, 0n)) slots--;
      }
      if (orders.length > 0) {
        entered = true;
        firstTradeSeq = batch.seq;
      }
      return orders;
    }

    if ((batch.seq - firstTradeSeq) % REBALANCE_BARS !== 0 || held.length === 0) return orders;
    const total = held.reduce((sum, position) => sum + position.value, 0n);
    const target = total / BigInt(held.length);
    let drifted = false;
    for (const position of held) {
      if (orders.length >= limit) break;
      const drift = position.value > target ? position.value - target : target - position.value;
      if (drift <= MICRO_MIN) continue;
      drifted = true;
      const amount = min(drift, MICRO_MAX);
      if (position.value < target) {
        addBuy(position.symbol, amount, position.value);
      } else {
        const qty = min(position.qty, amount * position.denominator / (position.price * USDC));
        if (qty > 0n) orders.push({ side: 'sell', symbol: position.symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    if (!drifted) {
      const smallest = held.reduce((best, position) => position.value < best.value ? position : best);
      addBuy(smallest.symbol, MICRO_MIN, smallest.value);
    }
    return orders;
  },
});
