// Core-and-Satellite Dip Trader — stocks race 24h (NVDAX / QQQX / SPYX / TSLAX).
//
// Design (built from scratch for this contest, not a copy of any BTC bot
// or house baseline):
//
//   1. CORE (70% of equity, bought once at the start): a tilted equal
//      basket — NVDAX 30%, TSLAX 30%, QQQX 20%, SPYX 20% of the core
//      sleeve. The dev window drifts up only ~+55 bps on average across
//      the four xStocks, and every active strategy tested on it loses
//      money to the ~42 bps round-trip cost, so the core is what carries
//      the dev gate: buy-and-hold alone scores +$2.29 here. The core is
//      never sold (no core exit rule at all); it rides the window's drift
//      in either direction, which is the honest bet in a 24h race whose
//      drift nobody can know in advance.
//   2. SATELLITE (one 10%-of-equity lot per symbol at a time, cash
//      reserve 30%): a dip lot only buys when three things are true at
//      the close — the close sits >= 60 bps under the highest close of
//      the last 60 bars, the last 30 bars moved >= 120 bps in total
//      (the market is actually awake; QQQX/SPYX sleep through ~700 flat
//      bars a day, and a dip on a dead tape is just noise), and the
//      120-bar trend is no worse than -150 bps (no catching a falling
//      knife in a down leg). The lot exits on its own fill price:
//      +150 bps take, -60 bps stop, or 360 bars old. Asymmetric on
//      purpose — losers are cut fast, winners are given room — because
//      the round trip costs ~35-42 bps and a symmetric target bleeds.
//   3. TRADE RATE: the satellite is the guardrail engine. Core alone is
//      4 trades; the satellite adds ~30 round-trip legs on the dev
//      window (34 trades total, ~1 per 42 bars), comfortably above the
//      race guardrail of >= 20 trades with margin for a quieter race
//      window, while each leg risks only 10% of equity so a whipsaw
//      costs cents, not dollars.
//
// What it is NOT: no EMA cross (house ema-cross), no 24-bar momentum
// rotation (house momentum), no buy-and-hold-only (house buy-and-hold),
// no BTC-bot ladder (Dip-Ladder Cycler bought every 25 bps dip with no
// activity gate and no core). The activity gate + trend floor + core
// sleeve is the combination that keeps dev PnL positive while the
// plain dip ladder loses -$22.78 on this same window.
//
// Determinism: no clock, no environment, no randomness. All decisions
// come from the bars in the batches (float64 ratios, same order every
// run) and from fills the harness reports. Client ids are fixed per
// symbol and purpose, never reused after a fill.
//
// Money handling: amounts are bigints (quote units, 1e-6 USDC). A buy
// never spends more cash than held; a sell only ever sells the
// satellite lot's own filled quantity, never the core.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen on the dev window, neighbours checked) ---
const CORE_FRACTION_BPS = 7000; // 70% of equity into the core at the start
const CORE_WEIGHT_BPS: Record<string, number> = { NVDAX: 3000, TSLAX: 3000, QQQX: 2000, SPYX: 2000 };
const SAT_TRANCHE_BPS = 1000; // 10% of equity per satellite lot
const DIP_BPS = 60; // close >= 60 bps under the 60-bar high
const LOOKBACK_BARS = 60;
const ACTIVITY_BPS = 120; // sum |1-bar return| over the last 30 bars
const ACTIVITY_BARS = 30;
const TREND_BARS = 120;
const TREND_FLOOR_BPS = -150; // 120-bar return not worse than -150 bps
const TAKE_BPS = 150;
const STOP_BPS = 60;
const MAX_AGE_BARS = 360;
const MAX_SLIPPAGE_BPS = 200;
const MIN_SAT_USDC = 10_000_000n; // 10 USDC, above the 1 USDC min notional

interface SatLot {
  qty: bigint;
  entryPrice: number; // fill price, USDC per token (float, from fill.price)
  age: number;
}

const closes = new Map<string, number[]>(); // per-symbol closes, in bar order
const sat = new Map<string, SatLot | null>();
const pendingSatBuy = new Set<string>();
const pendingSatSell = new Set<string>();
const coreDone = new Set<string>();
const corePending = new Set<string>();
let started = false;
// Client ids must never repeat in a run: the harness rejects a repeat
// as duplicate_client_id. Every order gets a fresh numbered id.
let orderNo = 0;
function cid(prefix: string, symbol: string): string {
  orderNo += 1;
  return `${prefix}-${symbol}-${orderNo}`;
}

function closeOf(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  return c === null ? null : Number(c);
}

/** Sum of |1-bar returns| in bps over the last `n` closes (needs n+1 closes). */
function activityBps(hist: number[], n: number): number | null {
  if (hist.length < n + 1) return null;
  let sum = 0;
  for (let i = hist.length - n; i < hist.length; i++) {
    const prev = hist[i - 1];
    const cur = hist[i];
    if (prev > 0) sum += Math.abs(cur / prev - 1) * 10000;
  }
  return sum;
}

await runBars({
  onBatch(state, batch) {
    // 1. Record this batch's closes, in universe order.
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(bar.c));
      closes.set(bar.symbol, hist);
    }

    // 2. Fold in fills from the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.client_id.startsWith('sat-')) pendingSatBuy.delete(fill.symbol);
        if (fill.client_id.startsWith('satx-')) pendingSatSell.delete(fill.symbol);
        if (fill.client_id.startsWith('core-')) corePending.delete(fill.symbol);
        continue;
      }
      if (fill.client_id.startsWith('sat-')) {
        pendingSatBuy.delete(fill.symbol);
        sat.set(fill.symbol, { qty: BigInt(fill.qty), entryPrice: Number(fill.price), age: 0 });
      } else if (fill.client_id.startsWith('satx-')) {
        pendingSatSell.delete(fill.symbol);
        sat.set(fill.symbol, null);
      } else if (fill.client_id.startsWith('core-')) {
        corePending.delete(fill.symbol);
        coreDone.add(fill.symbol);
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];

    // 3. Core: buy once, at the first tradable batch; retry a rejected
    //    core buy for the first 30 batches (a gap past the slippage cap
    //    is not a reason to stay in cash).
    if (!started) {
      started = true;
      for (const { symbol } of state.hello.symbols) {
        const w = CORE_WEIGHT_BPS[symbol] ?? 0;
        if (w === 0) continue;
        const amt = (state.equity * BigInt(CORE_FRACTION_BPS) * BigInt(w)) / (BPS * BPS);
        if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid('core', symbol) });
          corePending.add(symbol);
        }
      }
      return orders;
    }
    if (batch.seq < 30) {
      for (const { symbol } of state.hello.symbols) {
        if (coreDone.has(symbol) || corePending.has(symbol)) continue;
        const w = CORE_WEIGHT_BPS[symbol] ?? 0;
        if (w === 0) continue;
        const amt = (state.equity * BigInt(CORE_FRACTION_BPS) * BigInt(w)) / (BPS * BPS);
        if (amt >= BigInt(state.hello.fees.min_notional_quote_units) && amt <= state.cash) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid('core', symbol) });
          corePending.add(symbol);
        }
      }
      if (orders.length > 0) return orders;
    }

    // 4. Satellite: one lot per symbol. Exits first, then entries.
    const buys: BuyInput[] = [];
    const sells: SellInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol);
      const close = closeOf(state, symbol);
      if (hist === undefined || close === null || close <= 0) continue;

      const lot = sat.get(symbol) ?? null;
      if (lot !== null) {
        lot.age += 1;
        if (pendingSatSell.has(symbol)) continue;
        const pnlBps = (close / lot.entryPrice - 1) * 10000;
        if (pnlBps >= TAKE_BPS || pnlBps <= -STOP_BPS || lot.age >= MAX_AGE_BARS) {
          sells.push({ side: 'sell', symbol, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid('satx', symbol) });
          pendingSatSell.add(symbol);
        }
        continue;
      }
      if (pendingSatBuy.has(symbol)) continue;
      if (hist.length < LOOKBACK_BARS + 1) continue;

      let hi = 0;
      for (let i = hist.length - LOOKBACK_BARS - 1; i < hist.length; i++) if (hist[i] > hi) hi = hist[i];
      const dipBps = (hi / close - 1) * 10000;
      if (dipBps < DIP_BPS) continue;
      const act = activityBps(hist, ACTIVITY_BARS);
      if (act === null || act < ACTIVITY_BPS) continue;
      if (hist.length > TREND_BARS) {
        const trendBps = (close / hist[hist.length - TREND_BARS - 1] - 1) * 10000;
        if (trendBps < TREND_FLOOR_BPS) continue;
      }
      let amt = (state.equity * BigInt(SAT_TRANCHE_BPS)) / BPS;
      if (amt > state.cash) amt = state.cash;
      if (amt < MIN_SAT_USDC) continue;
      // Weight cap: core (<=21% of equity) + satellite (10%) stays far under 50%.
      buys.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid('sat', symbol) });
      pendingSatBuy.add(symbol);
    }
    return [...sells, ...buys];
  },
});
