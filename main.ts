// Early-launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most new pump.fun coins die within minutes, but the few that run do so
// almost immediately. This bot watches every coin from its CreateEvent and buys
// only launches that pass a small rug filter, within a few slots of creation,
// then exits fast: take profit, cut losers, never hold long, and leave at once
// when the creator sells. It never chases a coin that has already run up.
//
// Entry (decided on a batch carrying the coin's early trades, age <= 5 slots
// since its CreateEvent):
//   - the creator's own buy is small (<= 1 SOL): a launch the creator loaded
//     up on is usually their own dump waiting to happen;
//   - at most 2 distinct buyers in the coin's first slot: a launch bundled by
//     many wallets in its first slot is usually the creator's cluster;
//   - the creator has not sold yet;
//   - the curve already holds >= 1 SOL of real SOL (so a real buy can land)
//     and <= 30 SOL (past that the early move is mostly over);
//   - the price is at or above its create price.
// One buy per coin, 0.10 SOL (capped by the 1%-of-real-reserve size cap, floor
// 0.005 SOL), wide slippage so a fast launch never refuses the fill.
//
// Exits (whole position, checked every batch from the marks):
//   - take profit at +10% over cost (net proceeds after curve + tx fees);
//   - stop loss at -8% under cost;
//   - trailing stop: once the position's value peaked >= +10% over cost, sell
//     if it falls 10% from that peak;
//   - max hold 10 slots after the buy fills; a coin that goes nowhere frees
//     its slot fast;
//   - the creator sells -> sell immediately;
//   - no trade on the coin for 600 slots -> sell (dead coin, free the slot).
//
// Deterministic by construction: no clock, no randomness, no I/O; every
// decision is a pure function of the batches (insertion-ordered maps only),
// so the two grading runs agree byte for byte. All money math is bigint
// lamports; price comparisons are cross-multiplied integer ratios.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- tuned constants (lamports / bps / slots) ----
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 10n; // 0.10 SOL per launch
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n; // 0.005 SOL
const MAX_AGE_SLOTS = 5; // buy only this soon after the CreateEvent
const MIN_REAL_SOL = LAMPORTS_PER_SOL; // 1 SOL
const MAX_REAL_SOL = LAMPORTS_PER_SOL * 30n; // 30 SOL
const MAX_CREATOR_BUY = LAMPORTS_PER_SOL; // 1 SOL
const MAX_FIRST_SLOT_BUYERS = 2;
const BUY_SLIPPAGE_BPS = 10_000; // never refuse a fill for a moving price
const SELL_SLIPPAGE_BPS = 1_000;
const TP_BPS = 1_000; // +10% over cost
const SL_BPS = 800; // -8% under cost
const TRAIL_ARM_BPS = 1_000; // trail arms once value is +10% over cost
const TRAIL_DROP_BPS = 1_000; // ... then sells on a 10% fall from its peak
const MAX_HOLD_SLOTS = 10;
const DEAD_SLOTS = 600;
const BPS = 10_000n;
const PROTO_BPS = 95n;
const CREATOR_BPS = 30n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Net SOL a seller receives for `tokens` against (vq, vt), curve fees out. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = vq - (vq * vt) / (vt + tokens);
  if (q <= 0n) return 0n;
  return q - ceilDiv(q * PROTO_BPS, BPS) - ceilDiv(q * CREATOR_BPS, BPS);
}

interface Coin {
  mint: string;
  createSlot: number;
  creator: string;
  createVq: bigint;
  createVt: bigint;
  firstSlot: number;
  firstSlotBuyers: Set<string>;
  creatorBuy: bigint;
  creatorSold: boolean;
  trades: number;
  lastTradeSlot: number;
  decided: boolean;
}

interface Held {
  mint: string;
  peakValue: bigint; // best net proceeds seen (lamports)
  filledSlot: number;
  selling: boolean; // a sell for this mint is in flight
}

// Session-local tables, kept on the BotState object the shim hands us.
interface Tables {
  coins: Map<string, Coin>;
  held: Map<string, Held>;
  buyIds: Map<string, string>; // client_id -> mint, buys in flight
  sellIds: Map<string, string>; // client_id -> mint, sells in flight
  buySeq: number;
  sellSeq: number;
}

function tables(state: BotState): Tables {
  const s = state as unknown as { __t?: Tables };
  if (s.__t === undefined) {
    s.__t = { coins: new Map(), held: new Map(), buyIds: new Map(), sellIds: new Map(), buySeq: 0, sellSeq: 0 };
  }
  return s.__t;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const t = tables(state);
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // ---- fold this batch's events into the coin table ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        t.coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          createVq: BigInt(e.virtual_quote_reserves),
          createVt: BigInt(e.virtual_token_reserves),
          firstSlot: e.slot,
          firstSlotBuyers: new Set(),
          creatorBuy: 0n,
          creatorSold: false,
          trades: 0,
          lastTradeSlot: e.slot,
          decided: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = t.coins.get(e.mint);
        if (c === undefined) continue;
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          if (e.slot === c.firstSlot) c.firstSlotBuyers.add(e.user);
          if (e.user === c.creator) c.creatorBuy += sol;
        } else if (e.user === c.creator) {
          c.creatorSold = true;
        }
      }
    }

    // ---- sync held positions with the fills that just landed ----
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const mint = t.buyIds.get(f.client_id);
        if (mint !== undefined) {
          t.buyIds.delete(f.client_id);
          if (f.status === 'filled') {
            const h = t.held.get(mint);
            if (h !== undefined) h.filledSlot = batch.slot;
            else t.held.set(mint, { mint, peakValue: 0n, filledSlot: batch.slot, selling: false });
          }
        }
      } else {
        const mint = t.sellIds.get(f.client_id);
        if (mint !== undefined) {
          t.sellIds.delete(f.client_id);
          const h = t.held.get(mint);
          if (h !== undefined) h.selling = false;
          if (f.status === 'filled') t.held.delete(mint);
        }
      }
    }
    // positions the harness closed (complete / flatten) are gone from state
    for (const mint of [...t.held.keys()]) {
      if (!state.positions.has(mint)) t.held.delete(mint);
    }

    // ---- exits first: whole-position sells ----
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    for (const [mint, pos] of state.positions) {
      const h = t.held.get(mint);
      if (h !== undefined && h.selling) continue; // a sell is already in flight
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk !== undefined ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk !== undefined ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const tokens = pos.token_amount;
      const value = sellProceeds(tokens, vq, vt) - tx; // net if sold now
      const cost = pos.cost_lamports + tx; // sell tx fee on top of the buy's cost
      if (h !== undefined && value > h.peakValue) h.peakValue = value;
      const coin = t.coins.get(mint);

      let sell = false;
      if (value * BPS >= cost * (BPS + BigInt(TP_BPS))) sell = true; // +15%
      else if (value * BPS <= cost * (BPS - BigInt(SL_BPS))) sell = true; // -12%
      else if (
        h !== undefined &&
        h.peakValue * BPS >= cost * (BPS + BigInt(TRAIL_ARM_BPS)) &&
        value * BPS <= h.peakValue * (BPS - BigInt(TRAIL_DROP_BPS))
      ) {
        sell = true; // gave back 10% from its peak
      } else if (h !== undefined && batch.slot - h.filledSlot > MAX_HOLD_SLOTS) {
        sell = true; // went nowhere fast: free the slot
      } else if (coin !== undefined && coin.creatorSold) {
        sell = true; // creator is out: we are out
      } else if (coin !== undefined && batch.slot - coin.lastTradeSlot > DEAD_SLOTS) {
        sell = true; // dead coin
      }
      if (sell && orders.length < cap) {
        const id = `s${++t.sellSeq}`;
        t.sellIds.set(id, mint);
        if (h !== undefined) h.selling = true;
        const o: SellInput = {
          side: 'sell',
          client_id: id,
          mint,
          token_amount: tokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        };
        orders.push(o);
      }
    }

    // ---- entries: one early buy per passing launch ----
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= cap || slots <= 0) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const c = t.coins.get(e.mint);
      if (c === undefined || c.decided) continue;
      const age = batch.slot - c.createSlot;
      if (age > MAX_AGE_SLOTS) {
        c.decided = true; // too old: never chase it
        continue;
      }
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        c.decided = true;
        continue;
      }
      // rug filter
      if (c.creatorBuy > MAX_CREATOR_BUY) {
        c.decided = true;
        continue;
      }
      if (c.firstSlotBuyers.size > MAX_FIRST_SLOT_BUYERS) {
        c.decided = true;
        continue;
      }
      if (c.creatorSold) {
        c.decided = true;
        continue;
      }
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue; // too small to buy / too late
      // price at or above its create price (no buying a launch already dumping)
      if (curve.virtual_quote_reserves * c.createVt < c.createVq * curve.virtual_token_reserves) {
        continue;
      }
      const maxBuy = state.maxBuyLamports(e.mint);
      if (maxBuy < MIN_BUY_LAMPORTS) continue;
      const amount = maxBuy < STAKE_LAMPORTS ? maxBuy : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      c.decided = true;
      const id = `b${++t.buySeq}`;
      t.buyIds.set(id, e.mint);
      const o: BuyInput = {
        side: 'buy',
        client_id: id,
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(o);
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
