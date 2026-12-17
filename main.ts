// Ember Relay: a deterministic momentum bot for the pump.fun replay.
//
// Idea: most new bonding curves die quietly, but a coin that has already
// attracted broad, buy-dominated flow while its price climbs steadily (not
// in one vertical candle) often keeps drifting up for a few more minutes.
// We buy that confirmed strength in small size, then leave quickly:
// take-profit, stop-loss, a trailing give-back rule, a flow-reversal rule
// and a hard time stop. One shot per coin, at most five positions, so a
// single rug can only cost a slice of the 10 SOL paper bankroll.
//
// The harness sends a hello, then one batch per slot; we answer each batch
// with orders. No clock, no randomness: decisions use slot numbers only.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry filters (tier 1: the trades we actually want) -----------------
// A long flow window (~4 minutes) turned out to matter most: buy-dominated
// flow sustained over 600 slots, from many distinct buyers, with the price
// up a solid but not vertical amount, on a curve already holding real SOL.
const FLOW_WINDOW = 600;
const PEAK_PROXIMITY = 0.9; // price within 10% of the window peak
const MIN_TRADES = 25;

interface Tier {
  minAge: number;
  maxAge: number;
  minRealSol: number;
  maxRealSol: number;
  minBuyers: number;
  minBuyFlowSol: number;
  minFlowRatio: number; // buy SOL / sell SOL in the window
  minMomentum: number;
  maxMomentum: number;
  targetSol: number;
}

const TIER1: Tier = {
  minAge: 25, maxAge: 2600, minRealSol: 12, maxRealSol: 80,
  minBuyers: 14, minBuyFlowSol: 3.0, minFlowRatio: 2.2,
  minMomentum: 0.18, maxMomentum: 0.85, targetSol: 0.4,
};
// Tier 2/3 exist for the guardrail: a round trip of at least 0.01 SOL on
// at least 20 coins. Tier 1 alone may not reach 20 coins inside a 6-hour
// window, so when entries fall behind the pace that guardrail needs, we
// accept progressively weaker setups at smaller size rather than rank
// below every entry that met the bar.
const TIER2: Tier = {
  minAge: 20, maxAge: 4000, minRealSol: 8, maxRealSol: 85,
  minBuyers: 9, minBuyFlowSol: 2.0, minFlowRatio: 1.6,
  minMomentum: 0.12, maxMomentum: 1.0, targetSol: 0.22,
};
const TIER3: Tier = {
  minAge: 15, maxAge: 6000, minRealSol: 5, maxRealSol: 85,
  minBuyers: 6, minBuyFlowSol: 1.2, minFlowRatio: 1.25,
  minMomentum: 0.05, maxMomentum: 1.2, targetSol: 0.09,
};
const WINDOW_SLOTS = 54000; // 6 hours at ~400ms per slot
const PACE_TARGET = 26; // coins we aim to have traded by window end
const MIN_ORDER_SOL = 0.05;

// ---- exits ---------------------------------------------------------------
const TAKE_PROFIT = 1.3;
const STOP_LOSS = 0.88;
const TRAIL_ARM = 1.16; // trailing rule arms after +16%
const TRAIL_GIVEBACK = 0.11; // exit if we give back 11 points from the peak
const MAX_HOLD_SLOTS = 1400; // ~9 minutes, then recycle the slot
const STALE_SLOTS = 650; // no trades for this long: leave
const REVERSAL_WINDOW = 220;

interface Tick {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface Coin {
  ticks: Tick[];
  lastTradeSlot: number;
  entered: boolean;
}

interface Position {
  entryPrice: number;
  entrySlot: number;
  peakRatio: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Position>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { ticks: [], lastTradeSlot: -1, entered: false };
    coins.set(mint, c);
  }
  return c;
}

// Record this batch's trades into per-coin tick history, pruning old ticks.
function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const c = coinFor(e.mint);
    const vt = Number(BigInt(e.virtual_token_reserves));
    const vq = Number(BigInt(e.virtual_quote_reserves));
    if (vt <= 0) continue;
    const sol = Number(BigInt(e.sol_amount)) / SOL;
    c.ticks.push({
      slot: e.slot,
      price: vq / vt,
      buySol: e.is_buy ? sol : 0,
      sellSol: e.is_buy ? 0 : sol,
      buyer: e.is_buy ? e.user : null,
    });
    c.lastTradeSlot = e.slot;
    touched.add(e.mint);
    // Keep a little more than the longest window we look back over.
    const cutoff = e.slot - 900;
    let drop = 0;
    while (drop < c.ticks.length && c.ticks[drop].slot < cutoff) drop++;
    if (drop > 0) c.ticks.splice(0, drop);
    if (c.ticks.length > 1500) c.ticks.splice(0, c.ticks.length - 1500);
  }
  return touched;
}

// Learn our real entry price from buy fills; forget sold positions.
function syncFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      const tokens = Number(BigInt(f.token_amount));
      const spent = Number(BigInt(f.quote_lamports));
      if (tokens > 0) {
        held.set(f.mint, {
          entryPrice: spent / tokens,
          entrySlot: f.slot,
          peakRatio: 1,
          selling: false,
        });
      }
    } else {
      held.delete(f.mint);
    }
  }
  // Positions the account no longer reports (completed / written off).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: number;
  startPrice: number;
  peakPrice: number;
  trades: number;
}

function flowOver(coin: Coin, now: number, window: number): Flow {
  const from = now - window;
  let buySol = 0;
  let sellSol = 0;
  let startPrice = 0;
  let peakPrice = 0;
  let trades = 0;
  const buyers = new Set<string>();
  for (const t of coin.ticks) {
    if (t.slot < from) continue;
    if (startPrice === 0) startPrice = t.price;
    if (t.price > peakPrice) peakPrice = t.price;
    buySol += t.buySol;
    sellSol += t.sellSol;
    if (t.buyer) buyers.add(t.buyer);
    trades++;
  }
  return { buySol, sellSol, buyers: buyers.size, startPrice, peakPrice, trades };
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of held) {
    const holding = state.positions.get(mint);
    if (!holding || pos.selling) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const mark = priceOf(state, mint);
    if (mark <= 0 || pos.entryPrice <= 0) continue;
    const ratio = mark / pos.entryPrice;
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;

    const coin = coins.get(mint);
    const heldSlots = batch.slot - pos.entrySlot;
    const stale = coin !== undefined && batch.slot - coin.lastTradeSlot > STALE_SLOTS;
    let reversal = false;
    if (coin && ratio < 1.06) {
      const f = flowOver(coin, batch.slot, REVERSAL_WINDOW);
      reversal = f.sellSol > 0.6 && f.sellSol > f.buySol * 1.9;
    }

    const leave =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (pos.peakRatio >= TRAIL_ARM && ratio <= pos.peakRatio - TRAIL_GIVEBACK) ||
      heldSlots >= MAX_HOLD_SLOTS ||
      stale ||
      reversal;
    if (leave) {
      pos.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 2500,
      });
    }
  }
  return orders;
}

let firstSlot = -1;
let entriesDone = 0;

// Which tiers may trade on this batch, given guardrail pace.
function activeTiers(batch: Batch): Tier[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const elapsed = batch.slot - firstSlot;
  const expected = Math.min(PACE_TARGET, (PACE_TARGET * elapsed) / WINDOW_SLOTS);
  const deficit = expected - entriesDone;
  const tiers = [TIER1];
  if (deficit > 1) tiers.push(TIER2);
  if (deficit > 5 || (elapsed > 36000 && entriesDone < 20)) tiers.push(TIER3);
  return tiers;
}

function passesTier(
  state: BotState,
  batch: Batch,
  mint: string,
  tier: Tier,
): { score: number; size: bigint } | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!coin || !curve || curve.complete || coin.entered) return null;
  if (curve.created_slot !== null) {
    const age = batch.slot - curve.created_slot;
    if (age < tier.minAge || age > tier.maxAge) return null;
  } else {
    // Coin created before we started watching: judge it on the history we
    // have, but only once that history spans most of the flow window.
    const ticks = coin.ticks;
    if (ticks.length < MIN_TRADES) return null;
    if (batch.slot - ticks[0].slot < FLOW_WINDOW * 0.7) return null;
  }
  if (curve.trades < MIN_TRADES && curve.created_slot !== null) return null;

  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < tier.minRealSol || realSol > tier.maxRealSol) return null;

  const mark = priceOf(state, mint);
  if (mark <= 0) return null;
  const flow = flowOver(coin, batch.slot, FLOW_WINDOW);
  if (flow.startPrice <= 0 || flow.peakPrice <= 0) return null;
  if (flow.buySol < tier.minBuyFlowSol) return null;
  if (flow.buySol < flow.sellSol * tier.minFlowRatio) return null;
  if (flow.buyers < tier.minBuyers) return null;

  const momentum = mark / flow.startPrice - 1;
  if (momentum < tier.minMomentum || momentum > tier.maxMomentum) return null;
  if (mark < flow.peakPrice * PEAK_PROXIMITY) return null;

  const cap = state.maxBuyLamports(mint);
  const target = BigInt(Math.round(tier.targetSol * SOL));
  let size = target < cap ? target : (cap * 9n) / 10n;
  const free = state.freeCashLamports();
  if (size > free / 4n) size = free / 4n;
  if (size < BigInt(Math.round(MIN_ORDER_SOL * SOL))) return null;

  const score = flow.buySol * (1 + momentum) * Math.min(flow.buyers, 30);
  return { score, size };
}

function entryOrders(state: BotState, batch: Batch, touched: Set<string>, room: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (room <= 0) return orders;
  const tiers = activeTiers(batch);

  // Best tier first: a coin is judged by the strictest tier it passes, and
  // tier-1 candidates outrank filler when position slots are scarce.
  const candidates: { mint: string; tier: number; score: number; size: bigint }[] = [];
  for (const mint of touched) {
    if (held.has(mint) || state.positions.has(mint)) continue;
    for (let t = 0; t < tiers.length; t++) {
      const hit = passesTier(state, batch, mint, tiers[t]);
      if (hit) {
        candidates.push({ mint, tier: t, score: hit.score, size: hit.size });
        break;
      }
    }
  }

  candidates.sort(
    (a, b) => a.tier - b.tier || b.score - a.score || (a.mint < b.mint ? -1 : 1),
  );
  for (const c of candidates.slice(0, room)) {
    const coin = coins.get(c.mint);
    if (coin) coin.entered = true;
    entriesDone++;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: c.size,
      max_slippage_bps: 900,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    const touched = ingest(batch);
    syncFills(state, batch);
    const sells = exitOrders(state, batch);
    const committed = state.committedPositionCount();
    const room = Math.max(0, state.hello.caps.max_open_positions - committed);
    const buys = entryOrders(state, batch, touched, room);
    const orders = [...sells, ...buys];
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
