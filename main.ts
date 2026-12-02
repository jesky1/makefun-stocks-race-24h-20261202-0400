// Stocks race 24h bot: core-hold + dip-ladder sleeves + core take-profit cycles.
//
// Idea (tuned on the frozen dev window with an offline replica of the kit fill
// model; the kit's own trend baselines all lose money there, eaten by the
// ~42 bps round-trip cost, so this bot trades rarely and only on wide moves):
//  - Bar 0: buy an equal-weight core of all four xStocks with 70% of the cash.
//  - Dip sleeves: per symbol, buy a slice when the close falls a vol-scaled
//    distance below the trailing 240-bar max close (NVDAX -2.0%/-3.5%,
//    TSLAX -1.5%/-2.8%, QQQX -0.5%/-1.0%, SPYX -0.3%/-0.6%), at most two
//    open sleeves per symbol, 30 bars apart. A sleeve exits at +1.0% over its
//    entry close or on a -1.5% trailing stop from its peak since entry.
//  - Core take-profit cycles: sell a symbol's whole core when its close is
//    +2.5% over the cycle reference (first close, then the last rebuy price),
//    buy it back when the close falls to reference +0.5%, and re-arm.
//  - Long only, no leverage, no clock, no randomness: every decision is a
//    pure function of the closes seen so far and the fills already reported.
//
// Units: prices are raw (price_scale 7, so price/1e7 USDC per whole token),
// quantities are raw token units (qty_scale 8), cash/equity are micro-USDC
// (quote_scale 6). A quantity q of a symbol at price p is worth
// q * p / 1e9 micro-USDC.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMS)[number];

// Per-symbol dip-ladder parameters, in basis points and micro-USDC.
const PARAMS: Record<Sym, { dip1Bps: number; dip2Bps: number; slice: bigint }> = {
  NVDAX: { dip1Bps: 200, dip2Bps: 350, slice: 150_000_000n },
  TSLAX: { dip1Bps: 150, dip2Bps: 280, slice: 150_000_000n },
  QQQX: { dip1Bps: 50, dip2Bps: 100, slice: 100_000_000n },
  SPYX: { dip1Bps: 30, dip2Bps: 60, slice: 100_000_000n },
};

const BPS = 10_000n;
const W = 240; // trailing-max window, in bars
const SLEEVE_TP_BPS = 100n; // sleeve exit: +1.0% over entry
const SLEEVE_STOP_BPS = 150n; // sleeve exit: -1.5% trailing stop from peak
const CORE_TP_BPS = 250n; // core take-profit: +2.5% over cycle reference
const CORE_REBUY_BPS = 50n; // rebuy at reference + 0.5% (TP minus 2.0%)
const COOLDOWN_BARS = 30;
const MAX_SLEEVES = 2;
const CORE_FRACTION_BPS = 7_000n; // 70% of cash into the core at bar 0
const CASH_BUFFER = 20_000_000n; // keep at least $20 cash for sleeve buys
const MIN_NOTIONAL = 1_000_000n; // $1
const MAX_SLIPPAGE_BPS = 10_000;
const LAST_TRADE_SEQ = 1439; // 1,440-bar window: orders on the last batch are rejected

interface Sleeve {
  id: string;
  qty: bigint;
  entry: bigint;
  peak: bigint;
  state: 'opening' | 'open' | 'closing';
}

interface Pending {
  kind: 'core-buy' | 'sleeve-buy' | 'tp-buy' | 'sleeve-sell' | 'core-sell';
  symbol: Sym;
  sleeveId?: string;
  qty: bigint; // for sells: the quantity offered; for buys: the notional
}

const closes: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
const firstClose: Partial<Record<Sym, bigint>> = {};
const tpRef: Partial<Record<Sym, bigint>> = {};
// 'armed' -> may take profit; 'selling' -> TP sell in flight; 'sold' -> may rebuy.
const tpState: Record<Sym, 'armed' | 'selling' | 'sold'> = {
  NVDAX: 'armed',
  QQQX: 'armed',
  SPYX: 'armed',
  TSLAX: 'armed',
};
const coreQty: Record<Sym, bigint> = { NVDAX: 0n, QQQX: 0n, SPYX: 0n, TSLAX: 0n };
const tpSoldQty: Record<Sym, bigint> = { NVDAX: 0n, QQQX: 0n, SPYX: 0n, TSLAX: 0n };
const sleeves: Record<Sym, Sleeve[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
const lastDipBar: Record<Sym, number> = { NVDAX: -1e9, QQQX: -1e9, SPYX: -1e9, TSLAX: -1e9 };
const pending = new Map<string, Pending>();
let idCounter = 1;

function nextId(prefix: string): string {
  return `${prefix}${idCounter++}`;
}

/** Micro-USDC value of qty raw units at raw price p. */
function valueMicro(qty: bigint, price: bigint): bigint {
  return (qty * price) / 1_000_000_000n;
}

/** Projected total quantity held of a symbol: ledger + in-flight buys - in-flight sells. */
function projectedQty(symbol: Sym): bigint {
  let q = coreQty[symbol];
  for (const s of sleeves[symbol]) q += s.qty;
  for (const p of pending.values()) {
    if (p.symbol !== symbol) continue;
    if (p.kind === 'core-buy' || p.kind === 'sleeve-buy' || p.kind === 'tp-buy') {
      // Buy qty unknown until filled; approximate with notional at latest close.
      const c = closes[symbol].at(-1);
      if (c !== undefined && c > 0n) q += (p.qty * 1_000_000_000n) / c;
    } else {
      q -= p.qty;
    }
  }
  return q < 0n ? 0n : q;
}

/** Room under the 50%-of-equity per-position cap, in micro-USDC, for a buy. */
function weightRoom(state: BarsState, symbol: Sym): bigint {
  const close = state.close(symbol);
  if (close === null) return 0n;
  const room = (5_000n * state.equity) / BPS - valueMicro(projectedQty(symbol), close);
  return room > 0n ? room : 0n;
}

function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') {
      // Rejected: undo the state the decision staged.
      if (p.kind === 'sleeve-buy' && p.sleeveId !== undefined) {
        const list = sleeves[p.symbol];
        const i = list.findIndex((s) => s.id === p.sleeveId);
        if (i >= 0) list.splice(i, 1);
      } else if (p.kind === 'sleeve-sell' && p.sleeveId !== undefined) {
        const s = sleeves[p.symbol].find((x) => x.id === p.sleeveId);
        if (s !== undefined) s.state = 'open';
      } else if (p.kind === 'core-sell') {
        tpState[p.symbol] = 'armed';
      }
      continue;
    }
    const qty = BigInt(fill.qty);
    if (p.kind === 'core-buy' || p.kind === 'tp-buy') {
      coreQty[p.symbol] += qty;
      if (p.kind === 'tp-buy') {
        tpSoldQty[p.symbol] = 0n;
        tpState[p.symbol] = 'armed';
      }
    } else if (p.kind === 'sleeve-buy' && p.sleeveId !== undefined) {
      const s = sleeves[p.symbol].find((x) => x.id === p.sleeveId);
      if (s !== undefined) {
        s.qty += qty;
        s.state = 'open';
      }
    } else if (p.kind === 'sleeve-sell' && p.sleeveId !== undefined) {
      const list = sleeves[p.symbol];
      const i = list.findIndex((s) => s.id === p.sleeveId);
      if (i >= 0) list.splice(i, 1);
    } else if (p.kind === 'core-sell') {
      // The sold core leaves the ledger: without this decrement a later
      // take-profit cycle would offer more than the account actually holds.
      coreQty[p.symbol] = coreQty[p.symbol] > qty ? coreQty[p.symbol] - qty : 0n;
      tpSoldQty[p.symbol] = qty;
      tpState[p.symbol] = 'sold';
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): Array<BuyInput | SellInput> {
    applyFills(batch);
    for (const s of SYMS) {
      const c = state.close(s);
      if (c !== null) closes[s].push(c);
    }
    if (state.warmingUp) return [];
    if (state.seq >= LAST_TRADE_SEQ) return [];

    const orders: Array<BuyInput | SellInput> = [];
    let spent = 0n; // buy notionals already emitted on this reply
    const cashAvail = (): bigint => {
      const avail = state.cash - spent - CASH_BUFFER;
      return avail > 0n ? avail : 0n;
    };

    // Bar 0: equal-weight core with 70% of the cash.
    if (state.seq === 0) {
      const slice = (state.cash * CORE_FRACTION_BPS) / BPS / BigInt(SYMS.length);
      for (const s of SYMS) {
        const close = state.close(s);
        if (close === null) continue;
        const room = weightRoom(state, s);
        const notional = slice < room ? slice : room;
        if (notional < MIN_NOTIONAL) continue;
        const id = nextId('core');
        pending.set(id, { kind: 'core-buy', symbol: s, qty: notional });
        orders.push({ side: 'buy', symbol: s, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        spent += notional;
        firstClose[s] = close;
        tpRef[s] = close;
      }
      return orders;
    }

    for (const s of SYMS) {
      const close = state.close(s);
      if (close === null) continue;
      const hist = closes[s];
      const w = Math.min(W, hist.length);
      let trailMax = 0n;
      for (let i = hist.length - w; i < hist.length; i++) {
        if (hist[i]! > trailMax) trailMax = hist[i]!;
      }
      if (firstClose[s] === undefined) {
        firstClose[s] = close;
        tpRef[s] = close;
      }

      // Sleeve exits: take profit or trailing stop.
      for (const sl of [...sleeves[s]]) {
        if (sl.state !== 'open' || sl.qty <= 0n) continue;
        if (close > sl.peak) sl.peak = close;
        const takeProfit = close * BPS >= sl.entry * (BPS + SLEEVE_TP_BPS);
        const stoppedOut = close * BPS <= sl.peak * (BPS - SLEEVE_STOP_BPS);
        if (takeProfit || stoppedOut) {
          sl.state = 'closing';
          const id = nextId('sld');
          pending.set(id, { kind: 'sleeve-sell', symbol: s, sleeveId: sl.id, qty: sl.qty });
          orders.push({ side: 'sell', symbol: s, qty: sl.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }

      // Core take-profit cycle.
      const ref = tpRef[s]!;
      if (tpState[s] === 'armed' && coreQty[s] > 0n && close * BPS >= ref * (BPS + CORE_TP_BPS)) {
        const id = nextId('tps');
        pending.set(id, { kind: 'core-sell', symbol: s, qty: coreQty[s] });
        orders.push({ side: 'sell', symbol: s, qty: coreQty[s], max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        tpState[s] = 'selling';
      } else if (tpState[s] === 'sold' && tpSoldQty[s] > 0n && close * BPS <= ref * (BPS + CORE_REBUY_BPS)) {
        const want = valueMicro(tpSoldQty[s], close);
        const room = weightRoom(state, s);
        let spend = want < room ? want : room;
        const avail = cashAvail();
        if (spend > avail) spend = avail;
        if (spend >= MIN_NOTIONAL) {
          const id = nextId('tpb');
          pending.set(id, { kind: 'tp-buy', symbol: s, qty: spend });
          orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          spent += spend;
          tpRef[s] = close;
        }
      }

      // Dip-ladder sleeve entries.
      const params = PARAMS[s];
      const openCount = sleeves[s].filter((x) => x.state !== 'closing').length;
      if (openCount < MAX_SLEEVES) {
        const dip2 = close * BPS <= trailMax * (BPS - BigInt(params.dip2Bps));
        const dip1 = close * BPS <= trailMax * (BPS - BigInt(params.dip1Bps));
        if (dip2 || (dip1 && state.seq - lastDipBar[s] >= COOLDOWN_BARS)) {
          const room = weightRoom(state, s);
          let spend = params.slice < room ? params.slice : room;
          const avail = cashAvail();
          if (spend > avail) spend = avail;
          if (spend >= MIN_NOTIONAL) {
            const sleeveId = nextId('slv');
            sleeves[s].push({ id: sleeveId, qty: 0n, entry: close, peak: close, state: 'opening' });
            const id = nextId('dip');
            pending.set(id, { kind: 'sleeve-buy', symbol: s, sleeveId, qty: spend });
            orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            spent += spend;
            lastDipBar[s] = state.seq;
          }
        }
      }
    }
    return orders;
  },
});
