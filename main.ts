// Pump.fun 6h Paper Sprint — early-surge pyramid bot with liquidation-value exits (v3 tuning).
//
// Mechanism, from the dev-window evidence: coins that reach 3x do almost all of it early
// (142 of 145 reached 1.5x within 300 slots of creation, at a median real reserve near
// 8 SOL), and a confirmed-surge entry held blindly loses about a fifth of its stake —
// the money is in harvesting the move, not in predicting it. So the bot buys small and
// early on broad-based inflow, pyramids only into positions that are already working
// (price stepping up, flow still arriving, adds continue after the first harvest),
// banks part of the gain at +65% and again at 3x, trails the remainder wide, and
// cuts anything that has not worked within a
// few hundred slots. Every exit decision uses liquidation value — what a sell would
// actually return after curve fees and the tx fee — never the spot price, so stops
// and targets mean what they say. A creator sell exits at once. A pacing governor
// keeps the distinct-mint round-trip count ahead of the guardrail with tiny probes,
// and a realized-PnL brake (cash plus open cost against the 10 SOL start) shrinks
// stakes after real losses.
//
// Deterministic: decisions depend only on slots, events, reserves and fills.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const solToLamports = (sol: number): bigint => BigInt(Math.round(sol * SOL));
const lamportsToSol = (l: bigint): number => Number(l) / SOL;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback; liquidation estimates only

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

// ---------------------------------------------------------------- parameters

const P = {
  // Tier E: early surge (main engine).
  eMinAge: 20,
  eMaxAge: 500,
  eWindow: 20,
  eFlowSol: 0.8,
  eBuyers: 6,
  eRqGrowthSol: 0.75,
  eWindowUpMin: 0.03,
  eWindowUpMax: 0.7,
  eNearPeakFrac: 0.92,
  eRunupMin: 1.15,
  eRunupMax: 2.0,
  eRqMinSol: 1.5,
  eRqMaxSol: 30,
  eDevShareMax: 0.08,
  eStrongFlowSol: 2.5,
  eStrongBuyers: 8,
  // Tier A: confirmed surge.
  aWindow: 30,
  aFlowSol: 1.5,
  aBuyers: 10,
  aRqGrowthSol: 2,
  aWindowUpMin: 0.05,
  aWindowUpMax: 0.65,
  aNearPeakFrac: 0.9,
  aRunupMin: 1.3,
  aRunupMax: 3.5,
  aRqMinSol: 8,
  aRqMaxSol: 40,
  aDevShareMax: 0.1,
  aStrongFlowSol: 4.0,
  // Tier C: dip absorption.
  cDipMin: 0.5,
  cPeakRqMinSol: 10,
  cPeakMultipleMax: 3.0,
  cReclaimMin: 0.2,
  cFlowSol: 1.0,
  cBuyers: 3,
  // Tier D: completer door.
  dEnabled: 1,
  dRqMinSol: 55,
  dFlowSol: 1.0,
  dBuyers: 4,
  // Hard filters.
  maxBuyerShare: 0.5,
  maxWindowUp: 1.0,
  // Optional quality filters (0 = off).
  eAccelMin: 1,
  aAccelMin: 0,
  eBuyRatioMin: 0.6,
  aBuyRatioMin: 0,
  maxBigSellFrac: 0,
  fastFailSlots: 0,
  fastFailFrac: 0.08,
  eMaxCommitted: 5,
  // Sizing.
  stakeE: 0.06,
  stakeEStrong: 0.12,
  stakeA: 0.08,
  stakeAStrong: 0.25,
  stakeC: 0.25,
  stakeD: 0.15,
  perCoinCapSol: 1.2,
  perCoinRqFrac: 0.1,
  maxExposureSol: 6.5,
  minOrderSol: 0.012,
  pyramidMaxAdds: 8,
  pyramidFirstStep: 0.07,
  pyramidStep: 0.1,
  pyramidMinProfit: 0.05,
  pyramidFlowSol: 0.3,
  pyramidFlowWindow: 15,
  addBaseSol: 0.13,
  addsAfterTp1: 1,
  addTimeSlots: 0,
  addTimeMinProfit: 0.2,
  addMinRqSol: 0,
  rideRqSol: 0,
  // Exits (liquidation-value based).
  stopLossFrac: 0.18,
  tp1Frac: 0.65,
  tp1SellFrac: 0.3,
  tp1FloorFrac: 0.0,
  tp2Multiple: 3.0,
  tp2SellFrac: 0.3,
  tp2FloorFrac: 0.25,
  trailArmFrac: 1.0,
  trailDropFrac: 0.5,
  rqDrainFrac: 0.35,
  rqDrainValueMax: 1.2,
  timeStopSlots: 150,
  timeStopPnlMax: 0.1,
  staleSlots: 200,
  maxHoldSlots: 1200,
  // Reentry.
  reentryCooldown: 100,
  maxEntriesPerCoin: 2,
  // Governor + brake.
  paceSlotsPerTrip: 3300,
  probeStakeSol: 0.03,
  probeTpFrac: 0.06,
  probeSlFrac: 0.06,
  probeMaxHold: 200,
  halveAtRealizedSol: -1.0,
  stopAtRealizedSol: -2.5,
  buySlippageBps: 1500,
  sellSlippageBps: 10000,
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
  lastTradeSlot: number;
  samples: Sample[];
  flow: { slot: number; netSol: number; user: Pubkey; isBuy: boolean }[];
  tier: 'E' | 'A' | 'C' | 'D' | 'P' | null;
  entrySlot: number | null;
  spentSol: number;
  adds: number;
  lastAddSlot: number;
  lastAddPrice: number;
  lastAddRqSol: number;
  peakValue: number;
  peakRqSinceEntry: number;
  tp1Done: boolean;
  tp2Done: boolean;
  pnlFloor: number;
  entries: number;
  lastExitSlot: number;
  roundTripped: boolean;
  boughtGuardrailSize: boolean;
}

const books = new Map<Pubkey, MintBook>();
const debugEntries: { mint: string; tier: string; slot: number; stake: number }[] = [];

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
      lastTradeSlot: -1,
      samples: [],
      flow: [],
      tier: null,
      entrySlot: null,
      spentSol: 0,
      adds: 0,
      lastAddSlot: -1e12,
      lastAddPrice: 0,
      lastAddRqSol: 0,
      peakValue: 0,
      peakRqSinceEntry: 0,
      tp1Done: false,
      tp2Done: false,
      pnlFloor: -P.stopLossFrac,
      entries: 0,
      lastExitSlot: -1e12,
      roundTripped: false,
      boughtGuardrailSize: false,
    };
    books.set(mint, b);
  }
  return b;
}

function sampleAt(b: MintBook, slot: number): Sample | null {
  let found: Sample | null = null;
  for (const s of b.samples) {
    if (s.slot <= slot) found = s;
    else break;
  }
  if (found === null && b.samples.length > 0) found = b.samples[0]!;
  return found;
}

interface WindowStats {
  netSol: number;
  buySol: number;
  sellSol: number;
  buyers: Set<Pubkey>;
  maxBuyerShare: number;
  peakPrice: number;
  priceThen: number;
  rqThenSol: number;
  netFirstHalf: number;
  netSecondHalf: number;
  maxSellSol: number;
}

function windowStats(b: MintBook, slot: number, span: number): WindowStats {
  const out: WindowStats = {
    netSol: 0, buySol: 0, sellSol: 0, buyers: new Set(), maxBuyerShare: 0,
    peakPrice: 0, priceThen: 0, rqThenSol: 0, netFirstHalf: 0, netSecondHalf: 0, maxSellSol: 0,
  };
  const byBuyer = new Map<Pubkey, number>();
  for (const f of b.flow) {
    if (slot - f.slot > span) continue;
    out.netSol += f.netSol;
    if (slot - f.slot > span / 2) out.netFirstHalf += f.netSol;
    else out.netSecondHalf += f.netSol;
    if (f.isBuy) {
      out.buySol += f.netSol;
      out.buyers.add(f.user);
      byBuyer.set(f.user, (byBuyer.get(f.user) ?? 0) + f.netSol);
    } else {
      out.sellSol += -f.netSol;
      if (-f.netSol > out.maxSellSol) out.maxSellSol = -f.netSol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  out.maxBuyerShare = out.buySol > 0 ? top / out.buySol : 0;
  for (const s of b.samples) {
    if (slot - s.slot <= span && s.price > out.peakPrice) out.peakPrice = s.price;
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

// ---------------------------------------------------------------- account risk

let firstSlot: number | null = null;

function realizedProxySol(state: BotState): number {
  let total = lamportsToSol(state.cash);
  for (const pos of state.positions.values()) total += lamportsToSol(pos.cost_lamports);
  return total - 10;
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

function sizeScale(state: BotState): number {
  const r = realizedProxySol(state);
  if (r <= P.stopAtRealizedSol) return 0;
  if (r <= P.halveAtRealizedSol) return 0.5;
  return 1;
}

/** What selling the whole position now would return, in SOL, after curve + tx fees. */
function liquidationSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const t = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (t <= 0 || vt <= 0) return 0;
  const gross = (t * vq) / (vt + t) / SOL;
  const tx = lamportsToSol(state.txFeeLamports());
  return gross * (1 - CURVE_FEE) - tx;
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
    const rqSol = lamportsToSol(curve.real_quote_reserves);
    if (rqSol > b.peakRqSinceEntry) b.peakRqSinceEntry = rqSol;

    const costSol = lamportsToSol(pos.cost_lamports);
    const valueSol = liquidationSol(state, mint);
    // Track the peak value/cost ratio, not raw value: a partial sell scales both
    // value and cost down together, so the ratio survives harvests unchanged.
    const ratio = costSol > 0 ? valueSol / costSol : 0;
    if (ratio > b.peakValue) b.peakValue = ratio;
    const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
    const held = b.entrySlot === null ? 0 : batch.slot - b.entrySlot;

    if (b.tier === 'P') {
      if (pnl >= P.probeTpFrac || pnl <= -P.probeSlFrac || held >= P.probeMaxHold) {
        sellFraction(state, mint, 1, orders);
      }
      continue;
    }

    if (!b.tp1Done && pnl >= P.tp1Frac) {
      if (sellFraction(state, mint, P.tp1SellFrac, orders)) {
        b.tp1Done = true;
        b.pnlFloor = P.tp1FloorFrac;
      }
      continue;
    }
    if (b.tp1Done && !b.tp2Done && valueSol >= costSol * P.tp2Multiple) {
      if (sellFraction(state, mint, P.tp2SellFrac, orders)) {
        b.tp2Done = true;
        b.pnlFloor = P.tp2FloorFrac;
      }
      continue;
    }

    const fastFailHit = P.fastFailSlots > 0 && held <= P.fastFailSlots && pnl <= -P.fastFailFrac;
    const floorHit = pnl <= b.pnlFloor || fastFailHit;
    const trailHit =
      b.peakValue >= 1 + P.trailArmFrac &&
      ratio <= b.peakValue * (1 - P.trailDropFrac);
    const drainHit =
      b.peakRqSinceEntry > 0 &&
      rqSol <= b.peakRqSinceEntry * (1 - P.rqDrainFrac) &&
      valueSol < costSol * P.rqDrainValueMax;
    const timeHit = held >= P.timeStopSlots && pnl <= P.timeStopPnlMax;
    const staleHit = b.lastTradeSlot >= 0 && batch.slot - b.lastTradeSlot >= P.staleSlots;
    const maxHit = held >= P.maxHoldSlots;

    const riding = P.rideRqSol > 0 && rqSol >= P.rideRqSol && pnl > 0;
    if (b.creatorSold || (!riding && (floorHit || trailHit || drainHit || timeHit || staleHit || maxHit))) {
      sellFraction(state, mint, 1, orders);
    }
  }
}

// ---------------------------------------------------------------- entries

type Tier = 'E' | 'A' | 'C' | 'D' | 'P';

function classify(b: MintBook, slot: number, rqSol: number): { tier: Tier; stake: number; score: number } | null {
  if (b.createdSlot === null || b.creatorSold) return null;
  if (b.firstPrice <= 0 || b.lastPrice <= 0) return null;
  if (b.entries >= P.maxEntriesPerCoin) return null;
  if (slot - b.lastExitSlot < P.reentryCooldown) return null;
  const runup = b.lastPrice / b.firstPrice;
  const age = slot - b.createdSlot;
  const ds = devShare(b);

  const wE = windowStats(b, slot, P.eWindow);
  const upE = wE.priceThen > 0 ? b.lastPrice / wE.priceThen - 1 : 0;
  if (upE > P.maxWindowUp || wE.maxBuyerShare > P.maxBuyerShare) return null;
  if (P.maxBigSellFrac > 0 && rqSol > 0 && wE.maxSellSol > rqSol * P.maxBigSellFrac) return null;
  const rqGrowthE = rqSol - wE.rqThenSol;
  const accelE = wE.netFirstHalf > 0 ? wE.netSecondHalf / wE.netFirstHalf : wE.netSecondHalf > 0 ? 99 : 0;
  const buyRatioE = wE.buySol + wE.sellSol > 0 ? wE.buySol / (wE.buySol + wE.sellSol) : 0;

  // Tier E: early surge.
  if (
    age >= P.eMinAge && age <= P.eMaxAge &&
    wE.netSol >= P.eFlowSol &&
    wE.buyers.size >= P.eBuyers &&
    rqGrowthE >= P.eRqGrowthSol &&
    upE >= P.eWindowUpMin && upE <= P.eWindowUpMax &&
    (wE.peakPrice === 0 || b.lastPrice >= wE.peakPrice * P.eNearPeakFrac) &&
    runup >= P.eRunupMin && runup <= P.eRunupMax &&
    rqSol >= P.eRqMinSol && rqSol <= P.eRqMaxSol &&
    ds <= P.eDevShareMax &&
    accelE >= P.eAccelMin &&
    buyRatioE >= P.eBuyRatioMin
  ) {
    const strong = wE.netSol >= P.eStrongFlowSol || wE.buyers.size >= P.eStrongBuyers;
    return { tier: 'E', stake: strong ? P.stakeEStrong : P.stakeE, score: wE.netSol + rqGrowthE };
  }

  // Tier A: confirmed surge.
  const wA = windowStats(b, slot, P.aWindow);
  const upA = wA.priceThen > 0 ? b.lastPrice / wA.priceThen - 1 : 0;
  const rqGrowthA = rqSol - wA.rqThenSol;
  const accelA = wA.netFirstHalf > 0 ? wA.netSecondHalf / wA.netFirstHalf : wA.netSecondHalf > 0 ? 99 : 0;
  const buyRatioA = wA.buySol + wA.sellSol > 0 ? wA.buySol / (wA.buySol + wA.sellSol) : 0;
  if (
    age >= 30 &&
    wA.netSol >= P.aFlowSol &&
    wA.buyers.size >= P.aBuyers &&
    rqGrowthA >= P.aRqGrowthSol &&
    upA >= P.aWindowUpMin && upA <= P.aWindowUpMax &&
    (wA.peakPrice === 0 || b.lastPrice >= wA.peakPrice * P.aNearPeakFrac) &&
    runup >= P.aRunupMin && runup <= P.aRunupMax &&
    rqSol >= P.aRqMinSol && rqSol <= P.aRqMaxSol &&
    ds <= P.aDevShareMax &&
    accelA >= P.aAccelMin &&
    buyRatioA >= P.aBuyRatioMin
  ) {
    return { tier: 'A', stake: wA.netSol >= P.aStrongFlowSol ? P.stakeAStrong : P.stakeA, score: wA.netSol + rqGrowthA };
  }

  // Tier D: completer door.
  if (
    P.dEnabled === 1 &&
    rqSol >= P.dRqMinSol &&
    wA.netSol >= P.dFlowSol &&
    wA.buyers.size >= P.dBuyers &&
    b.lastPrice >= b.peakPrice * 0.9
  ) {
    return { tier: 'D', stake: P.stakeD, score: wA.netSol };
  }

  // Tier C: dip absorption.
  if (b.peakPrice > 0 && b.troughPrice > 0 && b.troughPrice < b.peakPrice) {
    const dip = 1 - b.troughPrice / b.peakPrice;
    const reclaim = b.lastPrice / b.troughPrice - 1;
    const peakMultiple = b.peakPrice / b.firstPrice;
    if (
      dip >= P.cDipMin &&
      b.peakRqSol >= P.cPeakRqMinSol &&
      peakMultiple < P.cPeakMultipleMax &&
      reclaim >= P.cReclaimMin &&
      wA.netSol >= P.cFlowSol &&
      wA.buyers.size >= P.cBuyers &&
      rqSol >= 3 && rqSol <= 30
    ) {
      return { tier: 'C', stake: P.stakeC, score: wA.netSol };
    }
  }
  return null;
}

function paceBehind(slot: number): boolean {
  if (firstSlot === null) return false;
  const expected = Math.floor((slot - firstSlot) / P.paceSlotsPerTrip);
  return roundTrippedCount() < expected - 2;
}

function placeBuy(
  state: BotState,
  mint: Pubkey,
  targetCumulativeSol: number,
  batch: Batch,
  orders: OrderInput[],
): boolean {
  const b = bookFor(mint);
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return false;
  const rqSol = lamportsToSol(curve.real_quote_reserves);
  const perCoinCap = Math.min(P.perCoinCapSol, rqSol * P.perCoinRqFrac);
  const cap = Math.min(targetCumulativeSol, perCoinCap);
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
    b.peakValue = 0;
    b.peakRqSinceEntry = rqSol;
    b.lastAddPrice = b.lastPrice;
    b.lastAddSlot = batch.slot;
    b.lastAddRqSol = rqSol;
  }
  return true;
}

function checkEntries(state: BotState, batch: Batch, orders: OrderInput[], active: Set<Pubkey>): void {
  const scale = sizeScale(state);
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let exposure = exposureSol(state);

  // Pyramid adds: only into working positions.
  if (scale > 0) {
    for (const [mint, pos] of state.positions) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const b = bookFor(mint);
      if (b.creatorSold || b.tier === 'P' || b.tier === null) continue;
      if (b.tp1Done && P.addsAfterTp1 !== 1) continue;
      if (b.adds >= P.pyramidMaxAdds) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || b.lastAddPrice <= 0) continue;
      const step = b.adds === 0 ? P.pyramidFirstStep : P.pyramidStep;
      const costSol = lamportsToSol(pos.cost_lamports);
      const valueSol = liquidationSol(state, mint);
      const pnlNow = costSol > 0 ? valueSol / costSol - 1 : 0;
      const priceStepHit = price >= b.lastAddPrice * (1 + step);
      const timeHit =
        P.addTimeSlots > 0 &&
        batch.slot - b.lastAddSlot >= P.addTimeSlots &&
        pnlNow >= P.addTimeMinProfit &&
        price >= b.lastAddPrice * 0.98;
      if (!priceStepHit && !timeHit) continue;
      if (costSol <= 0 || pnlNow < P.pyramidMinProfit) continue;
      const wF = windowStats(b, batch.slot, P.pyramidFlowWindow);
      if (wF.netSol < P.pyramidFlowSol) continue;
      const rqSol = lamportsToSol(curve.real_quote_reserves);
      if (rqSol < b.lastAddRqSol * 0.95) continue;
      if (rqSol < P.addMinRqSol) continue;
      const target = b.spentSol + P.addBaseSol * scale * (1 + b.adds * 0.5);
      if (placeBuy(state, mint, target, batch, orders)) {
        b.adds++;
        b.lastAddPrice = price;
        b.lastAddSlot = batch.slot;
        b.lastAddRqSol = rqSol;
      }
    }
  }

  // New entries.
  const behind = paceBehind(batch.slot);
  const candidates: { mint: Pubkey; tier: Tier; stake: number; score: number }[] = [];
  for (const mint of active) {
    if (state.positions.has(mint)) continue;
    const b = bookFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const rqSol = lamportsToSol(curve.real_quote_reserves);
    const hit = classify(b, batch.slot, rqSol);
    if (hit !== null) {
      candidates.push({ mint, tier: hit.tier, stake: hit.stake, score: hit.score });
    } else if (behind && scale > 0 && b.entries < P.maxEntriesPerCoin && batch.slot - b.lastExitSlot >= P.reentryCooldown) {
      const w = windowStats(b, batch.slot, P.aWindow);
      if (!b.creatorSold && w.netSol > 0.3 && w.buyers.size >= 3 && rqSol >= 3) {
        candidates.push({ mint, tier: 'P', stake: P.probeStakeSol, score: w.netSol });
      }
    }
  }
  const tierRank: Record<Tier, number> = { E: 0, A: 1, D: 2, C: 3, P: 4 };
  candidates.sort((x, y) => tierRank[x.tier] - tierRank[y.tier] || y.score - x.score || (x.mint < y.mint ? -1 : 1));

  for (const c of candidates) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (committed >= maxPositions) break;
    if (exposure >= P.maxExposureSol) break;
    if (scale === 0 && c.tier !== 'P') continue;
    if ((c.tier === 'E' || c.tier === 'P') && committed >= P.eMaxCommitted) continue;
    const b = bookFor(c.mint);
    if (placeBuy(state, c.mint, c.stake * (c.tier === 'P' ? 1 : scale), batch, orders)) {
      b.tier = c.tier;
      b.pnlFloor = -P.stopLossFrac;
      b.entries++;
      debugEntries.push({ mint: c.mint, tier: c.tier, slot: batch.slot, stake: c.stake });
      committed++;
      exposure += c.stake;
    }
  }
}

// ---------------------------------------------------------------- intake

function ingest(state: BotState, batch: Batch): Set<Pubkey> {
  const active = new Set<Pubkey>();
  if (firstSlot === null) firstSlot = batch.slot;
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
      b.lastTradeSlot = e.slot;
      if (price > 0) {
        if (b.firstPrice === 0) b.firstPrice = price;
        b.lastPrice = price;
        if (price > b.peakPrice) {
          b.peakPrice = price;
          b.troughPrice = price;
        } else if (b.troughPrice === 0 || price < b.troughPrice) b.troughPrice = price;
      }
      if (rqSol > b.peakRqSol) b.peakRqSol = rqSol;
      const last = b.samples[b.samples.length - 1];
      if (last === undefined || last.slot !== e.slot) b.samples.push({ slot: e.slot, price, rqSol });
      else {
        last.price = price;
        last.rqSol = rqSol;
      }
      while (b.samples.length > 0 && batch.slot - b.samples[0]!.slot > 400) b.samples.shift();

      const solAmount = lamportsToSol(BigInt(e.sol_amount));
      if (e.is_buy) {
        b.flow.push({ slot: e.slot, netSol: solAmount, user: e.user, isBuy: true });
        if (b.creator !== null && e.user === b.creator) b.creatorTokens += BigInt(e.token_amount);
      } else {
        b.flow.push({ slot: e.slot, netSol: -solAmount, user: e.user, isBuy: false });
        if (b.creator !== null && e.user === b.creator) b.creatorSold = true;
      }
      while (b.flow.length > 0 && batch.slot - b.flow[0]!.slot > 400) b.flow.shift();
    } else {
      // CompleteEvent: harness closes the position; nothing to decide.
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
      const pos = state.positions.get(f.mint);
      if (pos === undefined) {
        b.spentSol = 0;
        b.entrySlot = null;
        b.tier = null;
        b.tp1Done = false;
        b.tp2Done = false;
        b.adds = 0;
        b.peakValue = 0;
        b.peakRqSinceEntry = 0;
        b.lastExitSlot = batch.slot;
      }
      if (b.boughtGuardrailSize) b.roundTripped = true;
    }
  }
  return active;
}

// ---------------------------------------------------------------- main

await runBot({
  onBatch(state, batch) {
    const active = ingest(state, batch);
    const orders: OrderInput[] = [];
    checkExits(state, batch, orders);
    checkEntries(state, batch, orders, active);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
