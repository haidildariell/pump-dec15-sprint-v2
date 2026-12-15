// Launch-quality paper-trading strategy for the Pump.fun 6H sprint.
//
// Idea, from the dev board: the only strongly positive profile was a selective
// launch sniper (about 50 mints), while overtrading hundreds of mints lost
// several SOL. So this bot only buys young curves that already show three
// things at once: the creator put real SOL in and has not sold, demand is
// broad (many distinct buyers, no single whale dominating), and buying is
// still arriving right now (recent velocity) without heavy sell pressure.
// It probes with part of the intended stake, adds once if momentum holds,
// and exits on take-profit, stop-loss, a trailing stop, a creator sale,
// staleness, or a time stop. A pacing rule relaxes the entry bar only when
// completed round trips are falling behind the 20-coin minimum bar. An
// optional two-beat confirmation wait exists (confirmSlots) but defaults
// off: on the dev window waiting cost more winners than it saved losers.
//
// Deterministic: decisions use only hello/batch data (slots, events, marks,
// fills). No clock, no randomness, no environment, no file or network access.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minBuyers: number;
  minBuys: number;
  minReserveSol: number;
  maxReserveSol: number;
  minCreatorBuySol: number;
  maxSellShare: number;
  maxWhaleShare: number;
  recentWindowSlots: number;
  minRecentBuyers: number;
  minRecentBuySol: number;
  maxAgeSlots: number;
  probeSol: number;
  targetSol: number;
  takeProfitRatio: number;
  partialProfitRatio: number;
  stopLossRatio: number;
  trailArmRatio: number;
  trailDropShare: number;
  softTimeStopSlots: number;
  hardTimeStopSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  confirmSlots: number;
  confirmGrowth: number;
}

export const DEFAULT_PARAMS: Params = {
  minBuyers: 16,
  minBuys: 24,
  minReserveSol: 8,
  maxReserveSol: 45,
  minCreatorBuySol: 0.25,
  maxSellShare: 0.5,
  maxWhaleShare: 0.45,
  recentWindowSlots: 120,
  minRecentBuyers: 8,
  minRecentBuySol: 3,
  maxAgeSlots: 1800,
  probeSol: 0.12,
  targetSol: 0.26,
  takeProfitRatio: 1.55,
  partialProfitRatio: 1.32,
  stopLossRatio: 0.72,
  trailArmRatio: 1.18,
  trailDropShare: 0.12,
  softTimeStopSlots: 1800,
  hardTimeStopSlots: 4500,
  buySlippageBps: 900,
  sellSlippageBps: 1200,
  confirmSlots: 0,
  confirmGrowth: 0.04,
};

const LAMPORTS = 1_000_000_000;

interface RecentTrade {
  slot: number;
  user: string;
  sol: number;
  isBuy: boolean;
}

interface MintInfo {
  creator: string;
  createSlot: number;
  buyers: Set<string>;
  buyCount: number;
  sellCount: number;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSellSol: number;
  maxBuySol: number;
  peakReserveSol: number;
  lastTradeSlot: number;
  recent: RecentTrade[];
  complete: boolean;
  qualifySlot: number;
  qualifyReserveSol: number;
}

interface HoldingInfo {
  entrySlot: number;
  peakRatio: number;
  added: boolean;
  partialSold: boolean;
  creatorSellAtEntry: number;
  sellSentSlot: number;
}

function solOf(lamports: string): number {
  return Number(BigInt(lamports)) / LAMPORTS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const mints = new Map<string, MintInfo>();
  const holdings = new Map<string, HoldingInfo>();
  const everBought = new Set<string>();
  const boughtFilled = new Set<string>();
  const soldFilled = new Set<string>();
  let firstSlot = -1;

  function infoFor(mint: string, slot: number): MintInfo {
    let info = mints.get(mint);
    if (info === undefined) {
      info = {
        creator: '',
        createSlot: slot,
        buyers: new Set<string>(),
        buyCount: 0,
        sellCount: 0,
        buySol: 0,
        sellSol: 0,
        creatorBuySol: 0,
        creatorSellSol: 0,
        maxBuySol: 0,
        peakReserveSol: 0,
        lastTradeSlot: slot,
        recent: [],
        complete: false,
        qualifySlot: -1,
        qualifyReserveSol: 0,
      };
      mints.set(mint, info);
    }
    return info;
  }

  function ingest(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && solOf(fill.quote_lamports) >= 0.01) boughtFilled.add(fill.mint);
      if (fill.side === 'sell' && solOf(fill.quote_lamports) >= 0.01) soldFilled.add(fill.mint);
    }
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const info = infoFor(event.mint, event.slot);
        info.creator = event.creator;
        info.createSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const info = infoFor(event.mint, event.slot);
        if (info.creator === '') info.creator = event.creator;
        const sol = solOf(event.quote_amount !== '0' ? event.quote_amount : event.sol_amount);
        const reserve = solOf(event.real_quote_reserves);
        if (reserve > info.peakReserveSol) info.peakReserveSol = reserve;
        info.lastTradeSlot = event.slot;
        info.recent.push({ slot: event.slot, user: event.user, sol, isBuy: event.is_buy });
        while (info.recent.length > 0 && event.slot - info.recent[0]!.slot > 600) info.recent.shift();
        if (event.is_buy) {
          info.buyers.add(event.user);
          info.buyCount += 1;
          info.buySol += sol;
          if (sol > info.maxBuySol) info.maxBuySol = sol;
          if (event.user === info.creator) info.creatorBuySol += sol;
        } else {
          info.sellCount += 1;
          info.sellSol += sol;
          if (event.user === info.creator) info.creatorSellSol += sol;
        }
      } else {
        infoFor(event.mint, event.slot).complete = true;
      }
    }
  }

  function recentStats(info: MintInfo, slot: number): { buyers: number; buySol: number; sellSol: number } {
    const users = new Set<string>();
    let buySol = 0;
    let sellSol = 0;
    for (const trade of info.recent) {
      if (slot - trade.slot > params.recentWindowSlots) continue;
      if (trade.isBuy) {
        users.add(trade.user);
        buySol += trade.sol;
      } else {
        sellSol += trade.sol;
      }
    }
    return { buyers: users.size, buySol, sellSol };
  }

  function valueRatio(state: BotState, mint: string): number {
    const position = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (position === undefined || curve === undefined || position.cost_lamports === 0n) return 1;
    const tokens = Number(position.token_amount);
    const gross = (tokens * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + tokens);
    const net = gross * 0.987 - 105_000;
    return net / Number(position.cost_lamports);
  }

  function entryScore(info: MintInfo, reserveSol: number, slot: number, relaxed: boolean): number {
    const age = slot - info.createSlot;
    if (age < 3 || age > params.maxAgeSlots) return -1;
    if (reserveSol < (relaxed ? 1.8 : params.minReserveSol)) return -1;
    if (reserveSol > params.maxReserveSol) return -1;
    if (info.buyers.size < (relaxed ? 6 : params.minBuyers)) return -1;
    if (info.buyCount < (relaxed ? 8 : params.minBuys)) return -1;
    if (info.creatorBuySol < params.minCreatorBuySol) return -1;
    if (info.creatorSellSol > 0) return -1;
    if (info.buySol <= 0) return -1;
    if (info.sellSol > params.maxSellShare * info.buySol) return -1;
    if (info.maxBuySol > params.maxWhaleShare * info.buySol) return -1;
    if (info.peakReserveSol > 0 && reserveSol < 0.82 * info.peakReserveSol) return -1;
    const recent = recentStats(info, slot);
    if (recent.buyers < (relaxed ? 3 : params.minRecentBuyers)) return -1;
    if (recent.buySol < (relaxed ? 0.6 : params.minRecentBuySol)) return -1;
    if (recent.sellSol > 0.5 * recent.buySol) return -1;
    const breadth = Math.min(info.buyers.size, 40);
    const velocity = Math.min(recent.buySol, 8);
    const skin = Math.min(info.creatorBuySol, 2);
    const sellPenalty = 6 * (info.sellSol / info.buySol);
    const latePenalty = reserveSol / 12;
    return breadth + 3 * velocity + 2 * skin + recent.buyers - sellPenalty - latePenalty;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

    // Exits first: freeing a slot matters more than opening a new coin.
    for (const mint of [...state.positions.keys()].sort()) {
      const info = mints.get(mint);
      let held = holdings.get(mint);
      if (held === undefined) {
        held = {
          entrySlot: batch.slot,
          peakRatio: 1,
          added: false,
          partialSold: false,
          creatorSellAtEntry: info?.creatorSellSol ?? 0,
          sellSentSlot: -1,
        };
        holdings.set(mint, held);
      }
      if (pendingMints.has(mint) || info?.complete) continue;
      const ratio = valueRatio(state, mint);
      if (ratio > held.peakRatio) held.peakRatio = ratio;
      const heldSlots = batch.slot - held.entrySlot;
      const creatorDumped = info !== undefined && info.creatorSellSol > held.creatorSellAtEntry + 0.01;
      const stale = info !== undefined && batch.slot - info.lastTradeSlot > 600 && ratio < 1;
      let sellShare = 0;
      if (creatorDumped || ratio <= params.stopLossRatio) sellShare = 1;
      else if (ratio >= params.takeProfitRatio) sellShare = 1;
      else if (held.peakRatio >= params.trailArmRatio && ratio <= held.peakRatio * (1 - params.trailDropShare)) sellShare = 1;
      else if (heldSlots > params.hardTimeStopSlots) sellShare = 1;
      else if (heldSlots > params.softTimeStopSlots && ratio < 1.08) sellShare = 1;
      else if (stale) sellShare = 1;
      else if (ratio >= params.partialProfitRatio && !held.partialSold) sellShare = 0.5;
      if (sellShare > 0) {
        const tokens = state.positions.get(mint)!.token_amount;
        const amount = sellShare >= 1 ? tokens : tokens / 2n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: params.sellSlippageBps });
          if (sellShare < 1) held.partialSold = true;
          held.sellSentSlot = batch.slot;
          pendingMints.add(mint);
        }
      }
    }

    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    const freeSol = Number(state.freeCashLamports()) / LAMPORTS;

    // One add-on per coin, only while momentum is still confirming.
    for (const mint of [...state.positions.keys()].sort()) {
      const held = holdings.get(mint);
      const info = mints.get(mint);
      if (held === undefined || info === undefined || held.added || pendingMints.has(mint)) continue;
      if (batch.slot - held.entrySlot < 40) continue;
      const costSol = Number(state.positions.get(mint)!.cost_lamports) / LAMPORTS;
      const room = params.targetSol - costSol;
      if (room < 0.03) {
        held.added = true;
        continue;
      }
      if (info.creatorSellSol > held.creatorSellAtEntry) continue;
      if (valueRatio(state, mint) < 1.02) continue;
      if (recentStats(info, batch.slot).buyers < 4) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const stake = Math.min(room, capSol * 0.92, freeSol - 1);
      if (stake < 0.03) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
        max_slippage_bps: params.buySlippageBps,
      });
      held.added = true;
      pendingMints.add(mint);
    }

    // New entries, best score first, at most two per batch.
    if (committed < maxPositions && freeSol > 1.2 && everBought.size < 80) {
      const elapsed = batch.slot - firstSlot;
      const roundTrips = [...boughtFilled].filter((mint) => soldFilled.has(mint)).length;
      const paceTarget = Math.min(24, Math.floor(elapsed / 2200));
      const relaxed = elapsed > 15_000 && roundTrips + committed < paceTarget;
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, info] of mints) {
        if (info.complete || everBought.has(mint) || pendingMints.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const score = entryScore(info, reserveSol, batch.slot, relaxed);
        if (score <= 0) {
          info.qualifySlot = -1;
          continue;
        }
        // Two-beat confirmation: a coin must first qualify, then still be
        // qualifying after a short wait with its reserve grown, before any
        // SOL is committed. A reserve fade resets the watch.
        if (params.confirmSlots > 0 && !relaxed) {
          if (info.qualifySlot < 0) {
            info.qualifySlot = batch.slot;
            info.qualifyReserveSol = reserveSol;
            continue;
          }
          if (reserveSol < 0.92 * info.qualifyReserveSol) {
            info.qualifySlot = batch.slot;
            info.qualifyReserveSol = reserveSol;
            continue;
          }
          if (batch.slot - info.qualifySlot < params.confirmSlots) continue;
          if (reserveSol < info.qualifyReserveSol * (1 + params.confirmGrowth)) continue;
        }
        candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let opened = 0;
      for (const candidate of candidates) {
        if (opened >= 2 || committed + opened >= maxPositions) break;
        const capSol = Number(state.maxBuyLamports(candidate.mint)) / LAMPORTS;
        const wanted = relaxed ? Math.min(params.probeSol, 0.05) : params.probeSol + Math.min(0.04, candidate.score / 1000);
        const stake = Math.min(wanted, capSol * 0.92, freeSol - 1);
        if (stake < 0.03) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
          max_slippage_bps: params.buySlippageBps,
        });
        everBought.add(candidate.mint);
        holdings.set(candidate.mint, {
          entrySlot: batch.slot,
          peakRatio: 1,
          added: false,
          partialSold: false,
          creatorSellAtEntry: mints.get(candidate.mint)?.creatorSellSol ?? 0,
          sellSentSlot: -1,
        });
        opened += 1;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  }

  return { onBatch };
}
