// Pump.fun 6H Paper Sprint — deterministic early-momentum scalp bot.
//
// Strategy in one paragraph: watch every fresh bonding curve in the replay
// window, and buy only curves that prove early demand — several distinct
// buyers, rising price, growing real SOL reserve — while the price is still
// within a small multiple of its launch price. Positions are built in small
// slices under the per-batch reserve cap, capped at five concurrent names
// and a fixed slice of capital each. Exits are mechanical: a firm
// stop-loss, a take-profit, a trailing stop once a trade is well in profit,
// a maximum holding time, and an immediate exit when the creator sells or
// sell flow takes over. The bot trades many distinct mints in small size so
// no single trade decides the result, and it de-risks as drawdown grows.
//
// Determinism: decisions depend only on slots, events, reserves and fills
// delivered by the harness. No clock, no environment, no randomness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const P = {
  // Entry window: only curves created inside the replay, old enough to have
  // a track record, young enough that the early move is still tradeable.
  minAgeSlots: 6,
  maxAgeSlots: 900,
  // Momentum proof required before the first buy.
  minBuys: 6,
  minDistinctBuyers: 4,
  minBuyVolumeSol: 1.2,
  minPriceMultiple: 1.15,
  maxPriceMultiple: 3.2,
  minRealReserveSol: 0.7,
  // Recent-flow window (slots) for entry and exit flow checks.
  flowWindowSlots: 60,
  minRecentNetSol: 0.15,
  // Position sizing.
  targetPositionSol: 0.25,
  minOrderSol: 0.012,
  maxExposureFrac: 0.6,
  // Exits.
  stopLossFrac: 0.25,
  takeProfitFrac: 0.65,
  trailArmFrac: 0.3,
  trailDropFrac: 0.2,
  maxHoldSlots: 1800,
  // Risk brakes.
  halveSizeDrawdown: 0.18,
  stopEntriesDrawdown: 0.32,
  // Guardrail support: distinct mints that must round-trip at least 0.01 SOL.
  guardrailMints: 20,
  guardrailMinBuySol: 0.012,
  // Slippage tolerance sent with orders (bps).
  buySlippageBps: 800,
  sellSlippageBps: 1200,
};

const SOL = Number(LAMPORTS_PER_SOL);

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * SOL));
}

// ---------------------------------------------------------------- per-mint book

interface MintBook {
  createdSlot: number | null;
  firstPrice: number; // quote per token at first sight (scaled, see priceOf)
  peakPrice: number;
  buys: number;
  sells: number;
  buyers: Set<Pubkey>;
  buyVolumeSol: number;
  sellVolumeSol: number;
  creator: Pubkey | null;
  creatorSold: boolean;
  flow: { slot: number; netSol: number }[];
  lastPrice: number;
  // Our position bookkeeping.
  entrySlot: number | null;
  spentSol: number; // cumulative filled buy cost incl. fees
  peakSinceEntry: number;
  roundTripped: boolean; // bought >= guardrail minimum and later sold
  boughtGuardrailSize: boolean;
  dead: boolean; // completed or abandoned; never buy again
}

const books = new Map<Pubkey, MintBook>();

function bookFor(mint: Pubkey): MintBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      createdSlot: null,
      firstPrice: 0,
      peakPrice: 0,
      buys: 0,
      sells: 0,
      buyers: new Set(),
      buyVolumeSol: 0,
      sellVolumeSol: 0,
      creator: null,
      creatorSold: false,
      flow: [],
      lastPrice: 0,
      entrySlot: null,
      spentSol: 0,
      peakSinceEntry: 0,
      roundTripped: false,
      boughtGuardrailSize: false,
      dead: false,
    };
    books.set(mint, b);
  }
  return b;
}

// Price in SOL per 1e6 tokens, from virtual reserves. Only ratios matter.
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function recentNetSol(b: MintBook, slot: number): number {
  let net = 0;
  for (const f of b.flow) if (slot - f.slot <= P.flowWindowSlots) net += f.netSol;
  return net;
}

function pruneFlow(b: MintBook, slot: number): void {
  while (b.flow.length > 0 && slot - b.flow[0].slot > P.flowWindowSlots * 4) b.flow.shift();
}

// ---------------------------------------------------------------- equity / risk

let peakEquitySol = 10;

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    eq += (price * Number(pos.token_amount)) / SOL;
  }
  return eq;
}

// Filled spend plus buys still in flight, so top-ups cannot overshoot target
// while fills lag two slots behind decisions.
function committedSpendSol(state: BotState, mint: Pubkey): number {
  const b = bookFor(mint);
  let total = b.spentSol;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) {
      total += Number(BigInt(p.order.quote_lamports)) / SOL;
    }
  }
  return total;
}

function drawdownFrac(state: BotState): number {
  const eq = equitySol(state);
  if (eq > peakEquitySol) peakEquitySol = eq;
  return peakEquitySol > 0 ? (peakEquitySol - eq) / peakEquitySol : 0;
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const pos of state.positions.values()) total += Number(pos.cost_lamports) / SOL;
  return total;
}

function roundTrippedCount(): number {
  let n = 0;
  for (const b of books.values()) if (b.roundTripped) n++;
  return n;
}

// ---------------------------------------------------------------- exits

function sellAll(state: BotState, mint: Pubkey, orders: OrderInput[]): void {
  const pos = state.positions.get(mint);
  if (pos === undefined || pos.token_amount === 0n) return;
  // Skip a sell already in flight for this mint.
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return;
  }
  orders.push({
    side: 'sell',
    mint,
    token_amount: pos.token_amount,
    max_slippage_bps: P.sellSlippageBps,
  });
}

function checkExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    const b = bookFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    if (price > b.peakSinceEntry) b.peakSinceEntry = price;

    const costSol = Number(pos.cost_lamports) / SOL;
    const valueSol = (price * Number(pos.token_amount)) / SOL;
    const pnlFrac = costSol > 0 ? valueSol / costSol - 1 : 0;
    const heldSlots = b.entrySlot === null ? 0 : batch.slot - b.entrySlot;

    const stopHit = pnlFrac <= -P.stopLossFrac;
    const targetHit = pnlFrac >= P.takeProfitFrac;
    const trailHit =
      b.peakSinceEntry > 0 &&
      pnlFrac >= P.trailArmFrac &&
      price <= b.peakSinceEntry * (1 - P.trailDropFrac);
    const timeHit = heldSlots >= P.maxHoldSlots;
    const creatorHit = b.creatorSold;
    const flowHit = recentNetSol(b, batch.slot) < -0.1 && pnlFrac < 0.05;

    if (stopHit || targetHit || trailHit || timeHit || creatorHit || flowHit) {
      sellAll(state, mint, orders);
      if (stopHit || creatorHit) b.dead = true;
    }
  }
}

// ---------------------------------------------------------------- entries

function entrySignal(b: MintBook, slot: number, relaxed: boolean): boolean {
  if (b.dead || b.createdSlot === null) return false;
  const age = slot - b.createdSlot;
  if (age < P.minAgeSlots || age > P.maxAgeSlots) return false;
  if (b.creatorSold) return false;
  if (b.firstPrice <= 0 || b.lastPrice <= 0) return false;
  const multiple = b.lastPrice / b.firstPrice;
  if (multiple < P.minPriceMultiple || multiple > P.maxPriceMultiple) return false;
  const minBuys = relaxed ? 4 : P.minBuys;
  const minBuyers = relaxed ? 3 : P.minDistinctBuyers;
  const minVolume = relaxed ? 0.6 : P.minBuyVolumeSol;
  if (b.buys < minBuys || b.buyers.size < minBuyers) return false;
  if (b.buyVolumeSol < minVolume) return false;
  if (recentNetSol(b, slot) < P.minRecentNetSol) return false;
  return true;
}

function checkEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const dd = drawdownFrac(state);
  if (dd >= P.stopEntriesDrawdown) return;
  const sizeScale = dd >= P.halveSizeDrawdown ? 0.5 : 1;

  const capitalSol = Number(state.hello.capital.lamports) / SOL;
  const exposureCap = capitalSol * P.maxExposureFrac;
  let exposure = exposureSol(state);
  // Count buys already queued this batch against the position cap.
  let committed = state.committedPositionCount();
  const maxPositions = state.hello.caps.max_open_positions;

  // Late-window guardrail support: if few mints have round-tripped yet,
  // relax the entry proof so the distinct-mint minimum stays reachable.
  const relaxed = roundTrippedCount() < P.guardrailMints && batch.slot > 20000;

  // Rank candidates by recent net flow, strongest first (deterministic:
  // flow desc, then mint string asc).
  const candidates: { mint: Pubkey; flow: number }[] = [];
  for (const [mint, b] of books) {
    if (state.positions.has(mint)) continue;
    if (!entrySignal(b, batch.slot, relaxed)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (Number(curve.real_quote_reserves) / SOL < P.minRealReserveSol) continue;
    candidates.push({ mint, flow: recentNetSol(b, batch.slot) });
  }
  candidates.sort((x, y) => y.flow - x.flow || (x.mint < y.mint ? -1 : 1));

  for (const c of candidates) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (committed >= maxPositions) break;
    if (exposure >= exposureCap) break;

    const b = bookFor(c.mint);
    const target = P.targetPositionSol * sizeScale;
    const remaining = target - committedSpendSol(state, c.mint);
    if (remaining < P.minOrderSol) continue;

    const capLamports = state.maxBuyLamports(c.mint);
    if (capLamports <= 0n) continue;
    const freeCash = state.freeCashLamports();
    if (freeCash <= 0n) break;

    let orderSol = Math.min(remaining, Number(capLamports) / SOL, exposureCap - exposure);
    if (orderSol < P.minOrderSol) continue;
    const orderLamports = solToLamports(orderSol);
    if (orderLamports > freeCash) continue;

    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: orderLamports,
      max_slippage_bps: P.buySlippageBps,
    });
    committed++;
    exposure += orderSol;
    if (b.entrySlot === null) {
      b.entrySlot = batch.slot;
      b.peakSinceEntry = b.lastPrice;
    }
  }

  // Top up open positions that are still below target while momentum holds.
  for (const [mint] of state.positions) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const b = bookFor(mint);
    if (b.dead || b.creatorSold) continue;
    const target = P.targetPositionSol * sizeScale;
    const remaining = target - committedSpendSol(state, mint);
    if (remaining < P.minOrderSol) continue;
    if (recentNetSol(b, batch.slot) < 0) continue;
    const capLamports = state.maxBuyLamports(mint);
    if (capLamports <= 0n) continue;
    const freeCash = state.freeCashLamports();
    if (freeCash <= 0n) break;
    const orderSol = Math.min(remaining, Number(capLamports) / SOL);
    if (orderSol < P.minOrderSol) continue;
    const orderLamports = solToLamports(orderSol);
    if (orderLamports > freeCash) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: orderLamports,
      max_slippage_bps: P.buySlippageBps,
    });
  }
}

// ---------------------------------------------------------------- batch intake

function ingest(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    const b = bookFor(e.mint);
    if (e.event === 'CreateEvent') {
      b.createdSlot = e.slot;
      b.creator = e.creator;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0) {
        b.firstPrice = price;
        b.lastPrice = price;
        b.peakPrice = price;
      }
    } else if (e.event === 'TradeEvent') {
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0) {
        if (b.firstPrice === 0) b.firstPrice = price;
        b.lastPrice = price;
        if (price > b.peakPrice) b.peakPrice = price;
      }
      const solAmount = Number(BigInt(e.sol_amount)) / SOL;
      if (e.is_buy) {
        b.buys++;
        b.buyers.add(e.user);
        b.buyVolumeSol += solAmount;
        b.flow.push({ slot: e.slot, netSol: solAmount });
      } else {
        b.sells++;
        b.sellVolumeSol += solAmount;
        b.flow.push({ slot: e.slot, netSol: -solAmount });
        if (b.creator !== null && e.user === b.creator) b.creatorSold = true;
      }
      pruneFlow(b, batch.slot);
    } else {
      b.dead = true;
    }
  }

  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const b = bookFor(f.mint);
    if (f.side === 'buy') {
      const spent = Number(BigInt(f.quote_lamports)) / SOL;
      b.spentSol += spent;
      if (spent >= P.guardrailMinBuySol) b.boughtGuardrailSize = true;
      if (b.entrySlot === null) b.entrySlot = f.decided_slot;
    } else {
      if (b.boughtGuardrailSize) b.roundTripped = true;
      if (!state.positions.has(f.mint)) {
        b.spentSol = 0;
        b.entrySlot = null;
        b.peakSinceEntry = 0;
      }
    }
  }
}

// ---------------------------------------------------------------- main

await runBot({
  onBatch(state, batch) {
    ingest(state, batch);
    const orders: OrderInput[] = [];
    checkExits(state, batch, orders);
    checkEntries(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
