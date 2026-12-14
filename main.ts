// pump-d14 — deterministic momentum bot for the pump.fun 6h paper replay.
//
// Idea in one line: only buy curves that are already proving broad, sustained
// demand (many distinct buyers, buy volume dominating sell volume, price
// rising but not vertical), size small and repeatedly under the per-batch
// reserve cap, then let a trailing stop / partial take-profit / time stop
// decide the exit. Everything is a pure function of the event stream:
// no randomness, no clock, no network.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
// Entry gates.
const MIN_REAL_SOL = 12; // below this the curve is too thin / rug-prone
const MAX_REAL_SOL = 65; // above this most of the curve move is already gone
const MIN_TRADES = 45;
const MIN_BUYERS_RECENT = 16; // distinct buyers in the recent window
const RECENT_SLOTS = 360; // ~2.4 minutes of slots
const FAST_SLOTS = 60;
const MIN_MOMENTUM = 0.25; // price gain over RECENT_SLOTS
const MAX_MOMENTUM = 0.9; // beyond this we would be chasing a blow-off
const MAX_FAST_GAIN = 0.25; // no buying a vertical last-minute candle
const MIN_BUY_SELL_RATIO = 2.2;
const MAX_SINGLE_BUYER_SHARE = 0.3; // one wallet dominating = wash / insider
const MAX_CREATOR_SELL_SHARE = 0.15;
// Sizing. Dev-window grading showed loose sizing overtrades and fees
// (about 1.25% per side) compound fast, so positions stay small.
const TARGET_SOL = 0.3; // intended spend per position, built in slices
const MIN_SLICE_SOL = 0.035;
const MAX_ADDS = 1;
const ADD_COOLDOWN_SLOTS = 90;
// Exits.
const STOP_RATIO = 0.88; // estimated proceeds / cost
const PARTIAL_RATIO = 1.35; // sell 60% here, trail the rest
const TRAIL_ARM = 1.12;
const TRAIL_DROP = 0.1; // exit if ratio falls 10% below its peak
const STALE_SLOTS = 700; // ~5 min without progress -> leave
const STALE_RATIO = 1.05;
const MAX_HOLD_SLOTS = 3000; // ~20 min hard cap
const BUY_SLIPPAGE_BPS = 650;
const SELL_SLIPPAGE_BPS = 1600;

interface TradeTick {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
  creatorSell: boolean;
}

interface MintStats {
  firstSlot: number;
  creator: string | null;
  ticks: TradeTick[];
  prices: { slot: number; price: number }[];
  lastPrice: number;
  bannedUntil: number; // after we exit a mint, do not re-enter it soon
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  adds: number;
  lastBuySlot: number;
  partialSold: boolean;
  spentSol: number;
}

const stats = new Map<string, MintStats>();
const meta = new Map<string, PositionMeta>();

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = { firstSlot: slot, creator: null, ticks: [], prices: [], lastPrice: 0, bannedUntil: -1 };
    stats.set(mint, s);
  }
  return s;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const s = statsFor(e.mint, e.slot);
      s.creator = e.creator;
      s.firstSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const s = statsFor(e.mint, e.slot);
      if (!s.creator) s.creator = e.creator;
      const vt = Number(e.virtual_token_reserves);
      const vq = Number(e.virtual_quote_reserves);
      if (vt > 0 && vq > 0) {
        s.lastPrice = vq / vt;
        const last = s.prices[s.prices.length - 1];
        if (!last || e.slot - last.slot >= 4) s.prices.push({ slot: e.slot, price: s.lastPrice });
        else last.price = s.lastPrice;
      }
      s.ticks.push({
        slot: e.slot,
        sol: Number(e.quote_amount) / LAMPORTS,
        isBuy: e.is_buy,
        user: e.user,
        creatorSell: !e.is_buy && e.user === e.creator,
      });
      // Keep only what the windows need; prune lazily on the mint we touched.
      const cutoff = e.slot - RECENT_SLOTS - 60;
      while (s.ticks.length > 0 && s.ticks[0].slot < cutoff) s.ticks.shift();
      while (s.prices.length > 2 && s.prices[0].slot < cutoff) s.prices.shift();
    }
  }
}

interface Signal {
  score: number;
  momentum: number;
  buySellRatio: number;
}

function signal(mint: string, slot: number): Signal | null {
  const s = stats.get(mint);
  if (!s || s.lastPrice <= 0 || slot < s.bannedUntil) return null;

  let buySol = 0;
  let sellSol = 0;
  let creatorSellSol = 0;
  const buyerSol = new Map<string, number>();
  for (const t of s.ticks) {
    if (slot - t.slot > RECENT_SLOTS) continue;
    if (t.isBuy) {
      buySol += t.sol;
      buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
      if (t.creatorSell) creatorSellSol += t.sol;
    }
  }
  if (buyerSol.size < MIN_BUYERS_RECENT || buySol < 1.2) return null;
  const ratio = buySol / Math.max(sellSol, 0.05);
  if (ratio < MIN_BUY_SELL_RATIO) return null;
  let topBuyer = 0;
  for (const v of buyerSol.values()) topBuyer = Math.max(topBuyer, v);
  if (topBuyer / buySol > MAX_SINGLE_BUYER_SHARE) return null;
  if (sellSol > 0 && creatorSellSol / sellSol > MAX_CREATOR_SELL_SHARE) return null;

  const priceAgo = (slots: number): number | null => {
    // Oldest retained price at or before slot-slots, else the earliest we have
    // if it is at least half the window old.
    let best: number | null = null;
    for (const p of s.prices) {
      if (p.slot <= slot - slots) best = p.price;
      else break;
    }
    if (best !== null) return best;
    const first = s.prices[0];
    return first && slot - first.slot >= slots / 2 ? first.price : null;
  };
  const past = priceAgo(RECENT_SLOTS);
  if (past === null || past <= 0) return null;
  const momentum = s.lastPrice / past - 1;
  if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) return null;
  const fastPast = priceAgo(FAST_SLOTS);
  if (fastPast !== null && fastPast > 0 && s.lastPrice / fastPast - 1 > MAX_FAST_GAIN) return null;

  // Rank: breadth of demand first, then flow imbalance, then momentum.
  const score =
    Math.log1p(buyerSol.size) * 2 +
    Math.min(ratio, 6) * 0.55 +
    Math.min(momentum, 1.2) * 1.4 +
    Math.log1p(buySol) * 0.5;
  return { score, momentum, buySellRatio: ratio };
}

/** Estimated sell proceeds / cost for a holding, after curve fees. */
function valueRatio(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  const holding = state.positions.get(mint);
  if (!curve || !holding || holding.cost_lamports <= 0n) return null;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const tokens = Number(holding.token_amount);
  if (vt <= 0 || vq <= 0 || tokens <= 0) return null;
  const gross = (vq * tokens) / (vt + tokens); // constant-product proceeds
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  const net = gross * (1 - feeBps / 10_000);
  return net / Number(holding.cost_lamports);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // Drop bookkeeping for positions that are fully closed.
  for (const mint of [...meta.keys()]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) meta.delete(mint);
  }

  // ---- exits first -------------------------------------------------------
  for (const [mint, holding] of state.positions) {
    let m = meta.get(mint);
    if (!m) {
      m = { entrySlot: slot, peakRatio: 1, adds: 0, lastBuySlot: slot, partialSold: false, spentSol: 0 };
      meta.set(mint, m);
    }
    const ratio = valueRatio(state, mint);
    if (ratio === null) continue;
    m.peakRatio = Math.max(m.peakRatio, ratio);
    if (pendingMints.has(mint)) continue;

    const age = slot - m.entrySlot;
    const sig = signal(mint, slot);
    const flowTurned = sig === null && age > 300 && ratio < 1.12;
    let sellFraction = 0;
    if (ratio <= STOP_RATIO) sellFraction = 1;
    else if (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * (1 - TRAIL_DROP)) sellFraction = 1;
    else if (age >= MAX_HOLD_SLOTS) sellFraction = 1;
    else if (age >= STALE_SLOTS && ratio < STALE_RATIO) sellFraction = 1;
    else if (flowTurned) sellFraction = 1;
    else if (ratio >= PARTIAL_RATIO && !m.partialSold) sellFraction = 0.6;

    if (sellFraction > 0) {
      const amount =
        sellFraction >= 1
          ? holding.token_amount
          : (holding.token_amount * 60n) / 100n;
      if (amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        if (sellFraction >= 1) {
          const s = stats.get(mint);
          if (s) s.bannedUntil = slot + 6000; // no revenge re-entry
        } else {
          m.partialSold = true;
        }
      }
    }
  }

  // ---- entries and adds --------------------------------------------------
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
  const candidates: { mint: string; score: number; isAdd: boolean }[] = [];

  for (const [mint, curve] of state.curves) {
    if (curve.complete || pendingMints.has(mint)) continue;
    if (curve.trades < MIN_TRADES) continue;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
    const held = state.positions.has(mint);
    const m = meta.get(mint);
    if (held) {
      if (!m || m.adds >= MAX_ADDS || m.partialSold) continue;
      if (slot - m.lastBuySlot < ADD_COOLDOWN_SLOTS) continue;
      const ratio = valueRatio(state, mint);
      if (ratio === null || ratio < 0.94 || ratio > 1.45) continue; // add only to working trades
    } else if (committed >= maxPositions) {
      continue;
    }
    const sig = signal(mint, slot);
    if (!sig) continue;
    candidates.push({ mint, score: sig.score, isAdd: held });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const c of candidates) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (!c.isAdd && committed >= maxPositions) continue;
    const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
    const m = meta.get(c.mint);
    const already = m ? m.spentSol : 0;
    const slice = Math.min(TARGET_SOL - already, capSol * 0.95, freeCash * 0.3);
    if (slice < MIN_SLICE_SOL) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(slice * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    freeCash -= slice;
    if (c.isAdd && m) {
      m.adds += 1;
      m.lastBuySlot = slot;
      m.spentSol += slice;
    } else {
      committed += 1;
      meta.set(c.mint, {
        entrySlot: slot,
        peakRatio: 1,
        adds: 0,
        lastBuySlot: slot,
        partialSold: false,
        spentSol: slice,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
