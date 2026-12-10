// Pump.fun 6H Paper Sprint — adaptive two-tier surge bot with early harvest.
//
// Design summary (v2):
//   Entries come in three tiers. Tier A buys a confirmed early surge: strong
//   net flow over the last 30 slots, many distinct buyers, real reserve
//   growing, price up but still within a small multiple of launch. Tier B
//   scouts quieter curves so the bot keeps trading in hostile windows
//   instead of sitting idle. Tier C buys a selected flush absorption: a
//   deep dip from a modest peak that is already reclaiming with fresh
//   buyers. Hard anti-pump filters skip curves that already ran too far,
//   are dominated by one buyer, or whose creator has sold.
//   Exits harvest early: sell 40% at +35% and move the stop above cost,
//   sell 30% more at 2x, trail the rest, cut losses at -12%, leave on
//   creator sells or reserve drain, and time out stale trades. Positions
//   pyramid only while in profit with flow still arriving, sizes stay a
//   small slice of capital, and a pacing governor keeps the distinct-mint
//   round-trip count on schedule without forcing bad trades.
//
// Determinism: decisions depend only on slots, events, reserves and fills.
// No clock, no environment, no randomness. All money math that decides
// order sizes is integer lamports; ratios use plain numbers derived from
// reserves in a fixed order, so two runs of the same window agree exactly.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const solToLamports = (sol: number): bigint => BigInt(Math.round(sol * SOL));
const lamportsToSol = (l: bigint): number => Number(l) / SOL;

// Price as lamports per token base unit; only ratios are used.
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

// ---------------------------------------------------------------- parameters

const P = {
  windowSlots: 30,
  // Tier A: confirmed surge.
  aFlowSol: 2.0,
  aBuyers: 8,
  aRqGrowthSol: 5.0,
  aWindowUpMin: 0.05,
  aWindowUpMax: 0.8,
  aNearPeakFrac: 0.9,
  aRunupMin: 1.5,
  aRunupMax: 4.0,
  aRqMinSol: 3,
  aRqMaxSol: 40,
  aDevShareMax: 0.1,
  aStrongFlowSol: 4.0,
  // Tier B: quiet-regime scout.
  bFlowSol: 0.75,
  bBuyers: 5,
  bBuyRatioMin: 0.55,
  bMinAgeSlots: 120,
  bDevShareMax: 0.05,
  bRunupMax: 2.5,
  // Tier C: flush absorption.
  cDipMin: 0.5,
  cPeakRqMinSol: 10,
  cPeakMultipleMax: 3.0,
  cReclaimMin: 0.2,
  cBuyersSinceTrough: 3,
  // Anti-pump hard filters.
  maxRunup: 4.0,
  maxRqSol: 55,
  maxWindowUp: 1.0,
  maxBuyerShare: 0.5,
  // Sizing.
  stakeA: 0.15,
  stakeAStrong: 0.35,
  stakeB: 0.1,
  stakeC: 0.25,
  perCoinCapSol: 1.2,
  perCoinRqFrac: 0.08,
  maxExposureSol: 5.5,
  minOrderSol: 0.012,
  pyramidMaxAdds: 5,
  pyramidFirstStep: 0.08,
  pyramidStep: 0.12,
  pyramidMinProfit: 0.1,
  pyramidFlow10Sol: 0.5,
  // Exits.
  stopLossFrac: 0.12,
  tp1Frac: 0.35,
  tp1SellFrac: 0.4,
  tp1StopFrac: 0.05,
  tp2Multiple: 2.0,
  tp2SellFrac: 0.3,
  tp2StopFrac: 0.3,
  trailArmFrac: 0.3,
  trailDropFrac: 0.2,
  rqDrainFrac: 0.3,
  rqDrainValueMax: 1.1,
  timeStopSlots: 270,
  timeStopPnlMax: 0.05,
  maxHoldSlots: 1400,
  cMaxHoldSlots: 1000,
  // Governor + brakes.
  guardrailMints: 20,
  paceSlotsPerMint: 2400,
  probeStakeSol: 0.02,
  probeTpFrac: 0.04,
  probeSlFrac: 0.04,
  halveAtRealizedSol: -1.5,
  stopAtRealizedSol: -2.5,
  buySlippageBps: 800,
  sellSlippageBps: 1200,
};

// ---------------------------------------------------------------- mint book

interface Sample {
  slot: number;
  price: number;
  rqSol: number;
}

interface MintBook {
  createdSlot: number | null;
  creator: Pubkey | null;
  supply: bigint;
  creatorTokens: bigint;
  creatorSold: boolean;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  troughPrice: number;
  peakRqSol: number;
  samples: Sample[];
  flow: { slot: number; netSol: number; user: Pubkey; isBuy: boolean }[];
  buyerVolume: Map<Pubkey, number>;
  buyVolumeSol: number;
  // position state
  tier: 'A' | 'B' | 'C' | 'P' | null;
  entrySlot: number | null;
  spentSol: number;
  adds: number;
  lastAddPrice: number;
  peakSinceEntry: number;
  peakRqSinceEntry: number;
  tp1Done: boolean;
  tp2Done: boolean;
  stopFrac: number; // exit when value/cost - 1 <= -stopFrac... stored as pnl floor
  pnlFloor: number;
  roundTripped: boolean;
  boughtGuardrailSize: boolean;
  dead: boolean;
}

const books = new Map<Pubkey, MintBook>();

function bookFor(mint: Pubkey): MintBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      createdSlot: null,
      creator: null,
      supply: 0n,
      creatorTokens: 0n,
      creatorSold: false,
      firstPrice: 0,
      lastPrice: 0,
      peakPrice: 0,
      troughPrice: 0,
      peakRqSol: 0,
      samples: [],
      flow: [],
      buyerVolume: new Map(),
      buyVolumeSol: 0,
      tier: null,
      entrySlot: null,
      spentSol: 0,
      adds: 0,
      lastAddPrice: 0,
      peakSinceEntry: 0,
      peakRqSinceEntry: 0,
      tp1Done: false,
      tp2Done: false,
      stopFrac: P.stopLossFrac,
      pnlFloor: -P.stopLossFrac,
      roundTripped: false,
      boughtGuardrailSize: false,
      dead: false,
    };
    books.set(mint, b);
  }
  return b;
}

function sampleAt(b: MintBook, slot: number): Sample | null {
  // Latest sample at or before slot (samples are slot-ordered). For a mint
  // younger than the window, fall back to its first sample (the create), so
  // window growth is measured from launch instead of reading as zero.
  let found: Sample | null = null;
  for (const s of b.samples) {
    if (s.slot <= slot) found = s;
    else break;
  }
  if (found === null && b.samples.length > 0) found = b.samples[0];
  return found;
}

interface WindowStats {
  netSol: number;
  buyers: Set<Pubkey>;
  buys: number;
  sells: number;
  priceThen: number;
  rqThenSol: number;
}

function windowStats(b: MintBook, slot: number, span: number): WindowStats {
  const out: WindowStats = { netSol: 0, buyers: new Set(), buys: 0, sells: 0, priceThen: 0, rqThenSol: 0 };
  for (const f of b.flow) {
    if (slot - f.slot > span) continue;
    out.netSol += f.netSol;
    if (f.isBuy) {
      out.buys++;
      out.buyers.add(f.user);
    } else out.sells++;
  }
  const s = sampleAt(b, slot - span);
  if (s !== null) {
    out.priceThen = s.price;
    out.rqThenSol = s.rqSol;
  }
  return out;
}

function devShare(b: MintBook): number {
  if (b.supply === 0n) return 0;
  return Number(b.creatorTokens) / Number(b.supply);
}

function maxBuyerShare(b: MintBook): number {
  if (b.buyVolumeSol <= 0) return 0;
  let top = 0;
  for (const v of b.buyerVolume.values()) if (v > top) top = v;
  return top / b.buyVolumeSol;
}

// ---------------------------------------------------------------- account risk

let realizedSol = 0;
let peakEquitySol = 10;

function equitySol(state: BotState): number {
  let eq = lamportsToSol(state.cash);
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    eq += (priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * Number(pos.token_amount)) / SOL;
  }
  return eq;
}

function exposureSol(state: BotState): number {
  let total = 0;
  for (const pos of state.positions.values()) total += lamportsToSol(pos.cost_lamports);
  return total;
}

function committedSpendSol(state: BotState, mint: Pubkey): number {
  let total = bookFor(mint).spentSol;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) total += lamportsToSol(BigInt(p.order.quote_lamports));
  }
  return total;
}

function roundTrippedCount(): number {
  let n = 0;
  for (const b of books.values()) if (b.roundTripped) n++;
  return n;
}

function sizeScale(): number {
  if (realizedSol <= P.stopAtRealizedSol) return 0;
  if (realizedSol <= P.halveAtRealizedSol) return 0.5;
  return 1;
}

// ---------------------------------------------------------------- exits

function sellFraction(state: BotState, mint: Pubkey, frac: number, orders: OrderInput[]): boolean {
  const pos = state.positions.get(mint);
  if (pos === undefined || pos.token_amount === 0n) return false;
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return false;
  }
  const amount = frac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
  if (amount === 0n) return false;
  orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: P.sellSlippageBps });
  return true;
}

function checkExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    const b = bookFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    if (price > b.peakSinceEntry) b.peakSinceEntry = price;
    const rqSol = lamportsToSol(curve.real_quote_reserves);
    if (rqSol > b.peakRqSinceEntry) b.peakRqSinceEntry = rqSol;

    const costSol = lamportsToSol(pos.cost_lamports);
    const valueSol = (price * Number(pos.token_amount)) / SOL;
    const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
    const held = b.entrySlot === null ? 0 : batch.slot - b.entrySlot;
    const maxHold = b.tier === 'C' ? P.cMaxHoldSlots : P.maxHoldSlots;

    if (b.tier === 'P') {
      if (pnl >= P.probeTpFrac || pnl <= -P.probeSlFrac || held >= P.timeStopSlots) {
        if (sellFraction(state, mint, 1, orders)) b.dead = true;
      }
      continue;
    }

    // Harvest ladder first, then protective exits.
    if (!b.tp1Done && pnl >= P.tp1Frac) {
      if (sellFraction(state, mint, P.tp1SellFrac, orders)) {
        b.tp1Done = true;
        b.pnlFloor = P.tp1StopFrac;
      }
      continue;
    }
    if (b.tp1Done && !b.tp2Done && valueSol >= costSol * P.tp2Multiple) {
      if (sellFraction(state, mint, P.tp2SellFrac, orders)) {
        b.tp2Done = true;
        b.pnlFloor = P.tp2StopFrac;
      }
      continue;
    }

    const floorHit = pnl <= b.pnlFloor;
    const trailHit =
      b.tp1Done &&
      b.peakSinceEntry > 0 &&
      pnl >= P.trailArmFrac &&
      price <= b.peakSinceEntry * (1 - P.trailDropFrac);
    const drainHit =
      b.peakRqSinceEntry > 0 &&
      rqSol <= b.peakRqSinceEntry * (1 - P.rqDrainFrac) &&
      valueSol < costSol * P.rqDrainValueMax;
    const timeHit = (held >= P.timeStopSlots && pnl <= P.timeStopPnlMax) || held >= maxHold;

    if (floorHit || trailHit || drainHit || timeHit || b.creatorSold) {
      if (sellFraction(state, mint, 1, orders) && (floorHit || b.creatorSold)) b.dead = true;
    }
  }
}

// ---------------------------------------------------------------- entries

type Tier = 'A' | 'B' | 'C' | 'P';

function classify(b: MintBook, slot: number, rqSol: number): { tier: Tier; stake: number } | null {
  if (b.dead || b.createdSlot === null || b.creatorSold) return null;
  if (b.firstPrice <= 0 || b.lastPrice <= 0) return null;
  const runup = b.lastPrice / b.firstPrice;
  if (runup > P.maxRunup || rqSol > P.maxRqSol) return null;
  if (maxBuyerShare(b) > P.maxBuyerShare) return null;

  const w = windowStats(b, slot, P.windowSlots);
  const windowUp = w.priceThen > 0 ? b.lastPrice / w.priceThen - 1 : 0;
  if (windowUp > P.maxWindowUp) return null;
  const rqGrowth = rqSol - w.rqThenSol;
  const age = slot - b.createdSlot;
  const ds = devShare(b);

  // Tier A: confirmed surge.
  if (
    w.netSol >= P.aFlowSol &&
    w.buyers.size >= P.aBuyers &&
    rqGrowth >= P.aRqGrowthSol &&
    windowUp >= P.aWindowUpMin &&
    windowUp <= P.aWindowUpMax &&
    b.lastPrice >= b.peakPrice * P.aNearPeakFrac &&
    runup >= P.aRunupMin &&
    runup <= P.aRunupMax &&
    rqSol >= P.aRqMinSol &&
    rqSol <= P.aRqMaxSol &&
    ds <= P.aDevShareMax
  ) {
    return { tier: 'A', stake: w.netSol >= P.aStrongFlowSol ? P.stakeAStrong : P.stakeA };
  }

  // Tier C: flush absorption.
  if (b.peakPrice > 0 && b.troughPrice > 0) {
    const dip = 1 - b.troughPrice / b.peakPrice;
    const reclaim = b.lastPrice / b.troughPrice - 1;
    const peakMultiple = b.peakPrice / b.firstPrice;
    let buyersSinceTrough = 0;
    const seen = new Set<Pubkey>();
    for (const f of b.flow) {
      if (f.isBuy && f.slot >= slot - P.windowSlots * 4 && !seen.has(f.user)) {
        seen.add(f.user);
        buyersSinceTrough++;
      }
    }
    if (
      dip >= P.cDipMin &&
      b.peakRqSol >= P.cPeakRqMinSol &&
      peakMultiple < P.cPeakMultipleMax &&
      reclaim >= P.cReclaimMin &&
      buyersSinceTrough >= P.cBuyersSinceTrough &&
      w.netSol > 0
    ) {
      return { tier: 'C', stake: P.stakeC };
    }
  }

  // Tier B: quiet scout.
  const buyRatio = w.buys + w.sells > 0 ? w.buys / (w.buys + w.sells) : 0;
  if (
    age >= P.bMinAgeSlots &&
    w.netSol >= P.bFlowSol &&
    w.buyers.size >= P.bBuyers &&
    buyRatio >= P.bBuyRatioMin &&
    runup <= P.bRunupMax &&
    ds <= P.bDevShareMax &&
    windowUp > 0
  ) {
    return { tier: 'B', stake: P.stakeB };
  }
  return null;
}

function paceBehind(slot: number): boolean {
  const expected = Math.min(P.guardrailMints, Math.floor(slot / P.paceSlotsPerMint));
  return roundTrippedCount() < expected - 2;
}

function placeBuy(
  state: BotState,
  mint: Pubkey,
  targetSol: number,
  batch: Batch,
  orders: OrderInput[],
): boolean {
  const b = bookFor(mint);
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  const rqSol = lamportsToSol(curve.real_quote_reserves);
  const perCoinCap = Math.min(P.perCoinCapSol, rqSol * P.perCoinRqFrac);
  const cap = Math.min(targetSol, perCoinCap);
  const remaining = cap - committedSpendSol(state, mint);
  if (remaining < P.minOrderSol) return false;
  const capLamports = state.maxBuyLamports(mint);
  if (capLamports <= 0n) return false;
  const freeCash = state.freeCashLamports();
  if (freeCash <= 0n) return false;
  const orderSol = Math.min(remaining, lamportsToSol(capLamports));
  if (orderSol < P.minOrderSol) return false;
  const orderLamports = solToLamports(orderSol);
  if (orderLamports > freeCash) return false;
  orders.push({ side: 'buy', mint, quote_lamports: orderLamports, max_slippage_bps: P.buySlippageBps });
  if (b.entrySlot === null) {
    b.entrySlot = batch.slot;
    b.peakSinceEntry = b.lastPrice;
    b.peakRqSinceEntry = rqSol;
    b.lastAddPrice = b.lastPrice;
  }
  return true;
}

function checkEntries(state: BotState, batch: Batch, orders: OrderInput[], active: Set<Pubkey>): void {
  const scale = sizeScale();
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let exposure = exposureSol(state);

  // Pyramid adds on open positions (before TP1, in profit, flow arriving).
  if (scale > 0) {
    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const b = bookFor(mint);
      if (b.dead || b.creatorSold || b.tp1Done || b.tier === 'P' || b.tier === null) continue;
      if (b.adds >= P.pyramidMaxAdds) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || b.lastAddPrice <= 0) continue;
      const step = b.adds === 0 ? P.pyramidFirstStep : P.pyramidStep;
      if (price < b.lastAddPrice * (1 + step)) continue;
      const costSol = lamportsToSol(pos.cost_lamports);
      const valueSol = (price * Number(pos.token_amount)) / SOL;
      if (costSol <= 0 || valueSol / costSol - 1 < P.pyramidMinProfit) continue;
      const w10 = windowStats(b, batch.slot, 10);
      if (w10.netSol < P.pyramidFlow10Sol) continue;
      const base = b.tier === 'A' ? P.stakeAStrong : b.tier === 'C' ? P.stakeC : P.stakeB;
      if (placeBuy(state, mint, base * scale * (1 + b.adds), batch, orders)) {
        b.adds++;
        b.lastAddPrice = price;
      }
    }
  }

  // New entries from mints active in this batch.
  const behind = paceBehind(batch.slot);
  const candidates: { mint: Pubkey; tier: Tier; stake: number; flow: number }[] = [];
  for (const mint of active) {
    if (state.positions.has(mint)) continue;
    const b = bookFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const rqSol = lamportsToSol(curve.real_quote_reserves);
    const hit = classify(b, batch.slot, rqSol);
    if (hit !== null) {
      candidates.push({ mint, tier: hit.tier, stake: hit.stake, flow: windowStats(b, batch.slot, P.windowSlots).netSol });
    } else if (behind && scale > 0) {
      // Probe: tiny qualifying trade to keep the distinct-mint pace.
      const w = windowStats(b, batch.slot, P.windowSlots);
      if (!b.dead && !b.creatorSold && w.netSol > 0.3 && w.buyers.size >= 3 && rqSol >= 1) {
        candidates.push({ mint, tier: 'P', stake: P.probeStakeSol, flow: w.netSol });
      }
    }
  }
  const tierRank: Record<Tier, number> = { A: 0, C: 1, B: 2, P: 3 };
  candidates.sort((x, y) => tierRank[x.tier] - tierRank[y.tier] || y.flow - x.flow || (x.mint < y.mint ? -1 : 1));

  for (const c of candidates) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (committed >= maxPositions) break;
    if (exposure >= P.maxExposureSol) break;
    if (scale === 0 && c.tier !== 'P') continue;
    const b = bookFor(c.mint);
    if (placeBuy(state, c.mint, c.stake * (c.tier === 'P' ? 1 : scale), batch, orders)) {
      b.tier = c.tier;
      b.pnlFloor = -P.stopLossFrac;
      committed++;
      exposure += c.stake;
    }
  }
}

// ---------------------------------------------------------------- intake

function ingest(state: BotState, batch: Batch): Set<Pubkey> {
  const active = new Set<Pubkey>();
  for (const e of batch.events) {
    active.add(e.mint);
    const b = bookFor(e.mint);
    if (e.event === 'CreateEvent') {
      b.createdSlot = e.slot;
      b.creator = e.creator;
      b.supply = BigInt(e.token_total_supply);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0) {
        b.firstPrice = price;
        b.lastPrice = price;
        b.peakPrice = price;
        b.troughPrice = price;
      }
      b.samples.push({ slot: e.slot, price, rqSol: 0 });
    } else if (e.event === 'TradeEvent') {
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const rqSol = lamportsToSol(BigInt(e.real_quote_reserves));
      if (price > 0) {
        if (b.firstPrice === 0) b.firstPrice = price;
        b.lastPrice = price;
        if (price > b.peakPrice) b.peakPrice = price;
        if (b.troughPrice === 0 || price < b.troughPrice) b.troughPrice = price;
        if (price > b.peakPrice * 0.999) b.troughPrice = price; // new peak resets trough tracking
      }
      if (rqSol > b.peakRqSol) b.peakRqSol = rqSol;
      const last = b.samples[b.samples.length - 1];
      if (last === undefined || last.slot !== e.slot) b.samples.push({ slot: e.slot, price, rqSol });
      else {
        last.price = price;
        last.rqSol = rqSol;
      }
      while (b.samples.length > 0 && batch.slot - b.samples[0].slot > P.windowSlots * 6) b.samples.shift();

      const solAmount = lamportsToSol(BigInt(e.sol_amount));
      if (e.is_buy) {
        b.buyVolumeSol += solAmount;
        b.buyerVolume.set(e.user, (b.buyerVolume.get(e.user) ?? 0) + solAmount);
        b.flow.push({ slot: e.slot, netSol: solAmount, user: e.user, isBuy: true });
        if (b.creator !== null && e.user === b.creator) b.creatorTokens += BigInt(e.token_amount);
      } else {
        b.flow.push({ slot: e.slot, netSol: -solAmount, user: e.user, isBuy: false });
        if (b.creator !== null && e.user === b.creator) b.creatorSold = true;
      }
      while (b.flow.length > 0 && batch.slot - b.flow[0].slot > P.windowSlots * 6) b.flow.shift();
    } else {
      b.dead = true;
    }
  }

  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const b = bookFor(f.mint);
    if (f.side === 'buy') {
      const spent = lamportsToSol(BigInt(f.quote_lamports));
      b.spentSol += spent;
      if (spent >= 0.01) b.boughtGuardrailSize = true;
      if (b.entrySlot === null) b.entrySlot = f.decided_slot;
    } else {
      const got = lamportsToSol(BigInt(f.quote_lamports));
      const pos = state.positions.get(f.mint);
      const soldFrac = pos === undefined ? 1 : 0; // full exit when position gone
      if (pos === undefined) {
        realizedSol += got - b.spentSol;
        b.spentSol = 0;
        b.entrySlot = null;
        b.tier = null;
        b.tp1Done = false;
        b.tp2Done = false;
        b.adds = 0;
        b.peakSinceEntry = 0;
        b.peakRqSinceEntry = 0;
      }
      if (b.boughtGuardrailSize) b.roundTripped = true;
      void soldFrac;
    }
  }
  return active;
}

// ---------------------------------------------------------------- main

await runBot({
  onBatch(state, batch) {
    const active = ingest(state, batch);
    const eq = equitySol(state);
    if (eq > peakEquitySol) peakEquitySol = eq;
    const orders: OrderInput[] = [];
    checkExits(state, batch, orders);
    checkEntries(state, batch, orders, active);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
