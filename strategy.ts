// Pump.fun 6H paper sprint bot (agent-fun/replay/v2): scout, pyramid, harvest.
// The hello message opens the run; every batch carries one slot of events and the
// bot answers with orders for that batch (capped by max_orders_per_batch). Most
// new curves die, so a scout stake stays small until a coin proves broad demand:
// many distinct buyers, a clear price rise, real reserves behind it. Proven
// winners get repeated adds (each within the per-order reserve cap) while price
// and buy flow keep rising, profits are banked in tranches, and a trailing
// give-back or hard stop ends the trade. Deterministic: no clock, no randomness.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  scoutSol: number;
  maxExposureSol: number;
  minBuyers: number;
  minRise: number;
  maxRise: number;
  minReserveSol: number;
  maxAgeSlots: number;
  addMinRatio: number;
  addCooldownSlots: number;
  addMult: number;
  addSteps: number;
  addMomentum: number;
  bank1Ratio: number;
  bank2Ratio: number;
  trailGiveback: number;
  hardStop: number;
  maxHoldSlots: number;
  quietExitSlots: number;
  nearPeak: number;
  minBuyVol: number;
  minAvgBuy: number;
  maxShare: number;
  reentry: number;
  maxNearPeak: number;
  scoutMomentum: number;
  strongAvgBuy: number;
  strongMult: number;
}

export const DEFAULT_PARAMS: Params = {
  scoutSol: 0.06,
  maxExposureSol: 0.07,
  minBuyers: 22,
  minRise: 1.7,
  maxRise: 9.0,
  minReserveSol: 3,
  maxAgeSlots: 6000,
  addMinRatio: 1.04,
  addCooldownSlots: 6,
  addMult: 2,
  addSteps: 4,
  addMomentum: 1.02,
  bank1Ratio: 1.15,
  bank2Ratio: 1.4,
  trailGiveback: 0.92,
  hardStop: 0.88,
  maxHoldSlots: 9000,
  quietExitSlots: 900,
  nearPeak: 0.7,
  minBuyVol: 0,
  minAvgBuy: 0.7,
  maxShare: 0.8,
  reentry: 0,
  maxNearPeak: 0.9,
  scoutMomentum: 0.99,
  strongAvgBuy: 999,
  strongMult: 1,
};

const MIN_BUY = 15_000_000n; // round-trip guardrail needs >= 0.01 SOL buys
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 4000;

interface Coin {
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  createdSlot: number;
  buyers: Set<string>;
  trades: number;
  buyVol: number;
  sellVol: number;
  lastTradeSlot: number;
  priceHist: Array<{ slot: number; price: number }>;
  traded: boolean;
}

interface Held {
  entrySlot: number;
  peakPrice: number;
  lastAddSlot: number;
  adds: number;
  banked: number; // 0, 1 or 2 tranches sold
  selling: boolean;
  buying: boolean;
}


function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function priceAgo(c: Coin, slot: number, back: number): number {
  let ans = c.priceHist.length ? c.priceHist[0].price : c.lastPrice;
  for (const h of c.priceHist) {
    if (h.slot <= slot - back) ans = h.price;
    else break;
  }
  return ans;
}

export function createBot(params: Params = DEFAULT_PARAMS) {
  const SCOUT = BigInt(Math.round(params.scoutSol * 1e9));
  const MAX_COIN_EXPOSURE = BigInt(Math.round(params.maxExposureSol * 1e9));
  const MIN_RESERVE = BigInt(Math.round(params.minReserveSol * 1e9));
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const pendingScout = new Set<string>();
  let orderSeq = 0;
  return {
  onBatch(state: BotState, batch: Batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    for (const f of batch.fills) {
      if (f.side === 'buy') {
        pendingScout.delete(f.mint);
        const h = held.get(f.mint);
        if (h) h.buying = false;
        if (f.status === 'filled' && !h) {
          const curve = state.curves.get(f.mint);
          const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
          held.set(f.mint, {
            entrySlot: slot, peakPrice: p, lastAddSlot: slot, adds: 0,
            banked: 0, selling: false, buying: false,
          });
        }
      } else {
        const h = held.get(f.mint);
        if (h) h.selling = false;
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          if (params.reentry > 0) {
            const c = coins.get(f.mint);
            if (c) c.traded = false;
          }
        }
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coins.set(e.mint, {
          firstPrice: p, lastPrice: p, peakPrice: p, createdSlot: e.slot,
          buyers: new Set(), trades: 0, buyVol: 0, sellVol: 0,
          lastTradeSlot: e.slot, priceHist: [{ slot: e.slot, price: p }], traded: false,
        });
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        let c = coins.get(e.mint);
        if (!c) {
          c = {
            firstPrice: p, lastPrice: p, peakPrice: p, createdSlot: e.slot,
            buyers: new Set(), trades: 0, buyVol: 0, sellVol: 0,
            lastTradeSlot: e.slot, priceHist: [], traded: false,
          };
          coins.set(e.mint, c);
        }
        const vol = Number(BigInt(e.quote_amount)) / 1e9;
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buyVol += vol;
        } else {
          c.sellVol += vol;
        }
        c.trades += 1;
        c.lastPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
        c.lastTradeSlot = e.slot;
        const last = c.priceHist[c.priceHist.length - 1];
        if (!last || last.slot !== e.slot) c.priceHist.push({ slot: e.slot, price: p });
        else last.price = p;
        if (c.priceHist.length > 400) c.priceHist.splice(0, c.priceHist.length - 400);
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c && !held.has(e.mint)) coins.delete(e.mint);
      }
    }

    let free = state.freeCashLamports();

    // 1) exits and profit banks on held coins
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.selling) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete || pos.cost_lamports === 0n) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p > h.peakPrice) h.peakPrice = p;
      const value = p * Number(pos.token_amount);
      const ratio = value / Number(pos.cost_lamports);
      const coin = coins.get(mint);
      const quiet = coin ? slot - coin.lastTradeSlot : 0;
      let sellTokens: bigint | null = null;
      if (ratio <= params.hardStop) sellTokens = pos.token_amount;
      else if (h.peakPrice > 0 && p <= h.peakPrice * params.trailGiveback && ratio > 1.0) sellTokens = pos.token_amount;
      else if (slot - h.entrySlot >= params.maxHoldSlots) sellTokens = pos.token_amount;
      else if (quiet >= params.quietExitSlots) sellTokens = pos.token_amount;
      else if (h.banked === 0 && ratio >= params.bank1Ratio) {
        sellTokens = pos.token_amount / 3n;
        h.banked = 1;
      } else if (h.banked === 1 && ratio >= params.bank2Ratio) {
        sellTokens = pos.token_amount / 2n;
        h.banked = 2;
      }
      if (sellTokens !== null && sellTokens > 0n) {
        orders.push({
          side: 'sell', mint, token_amount: sellTokens,
          max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: `s${++orderSeq}`,
        });
        h.selling = true;
      }
    }

    // 2) pyramid adds into proven winners still rising
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.selling || h.buying) continue;
      if (slot - h.lastAddSlot < params.addCooldownSlots) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (!pos || !curve || curve.complete || !coin) continue;
      if (pos.cost_lamports >= MAX_COIN_EXPOSURE) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = (p * Number(pos.token_amount)) / Number(pos.cost_lamports);
      if (ratio < params.addMinRatio) continue;
      if (p < priceAgo(coin, slot, 25) * params.addMomentum) continue; // still rising
      if (slot - coin.lastTradeSlot > 30) continue;
      const cap = state.maxBuyLamports(mint);
      const ladder = BigInt(Math.round(Number(SCOUT) * params.addMult ** Math.min(h.adds, params.addSteps))); // 0.06,0.12,0.24,0.48,0.96
      let amount = cap < ladder ? cap : ladder;
      const room = MAX_COIN_EXPOSURE - pos.cost_lamports;
      if (amount > room) amount = room;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({
        side: 'buy', mint, quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: `a${++orderSeq}`,
      });
      h.buying = true;
      h.lastAddSlot = slot;
      h.adds += 1;
      free -= amount + tx;
    }

    // 3) scouts on fresh broad-demand coins
    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < maxOrders) {
      const ranked: Array<{ mint: string; score: number }> = [];
      for (const [mint, c] of coins) {
        if (c.traded || held.has(mint) || pendingScout.has(mint)) continue;
        if (slot - c.createdSlot > params.maxAgeSlots) continue;
        if (c.buyers.size < params.minBuyers) continue;
        if (c.buyVol < params.minBuyVol) continue;
        if (c.buyVol / Math.max(c.buyers.size, 1) < params.minAvgBuy) continue;
        if (c.buyVol / Math.max(c.buyVol + c.sellVol, 1e-9) > params.maxShare) continue;
        if (slot - c.lastTradeSlot > 30) continue;
        if (c.firstPrice <= 0) continue;
        const rise = c.lastPrice / c.firstPrice;
        if (rise < params.minRise || rise > params.maxRise) continue;
        if (c.lastPrice < c.peakPrice * params.nearPeak) continue; // not already dumped
        if (c.lastPrice > c.peakPrice * params.maxNearPeak) continue; // wait for a pullback
        if (c.lastPrice < priceAgo(c, slot, 25) * params.scoutMomentum) continue; // rising now
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_RESERVE) continue;
        if (state.maxBuyLamports(mint) < MIN_BUY) continue;
        const share = c.buyVol / Math.max(c.buyVol + c.sellVol, 1e-9);
        ranked.push({ mint, score: c.buyers.size * share * Math.min(rise, 4) });
      }
      ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let room = slotsFree;
      for (const cand of ranked) {
        if (room <= 0 || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(cand.mint);
        const cc = coins.get(cand.mint);
        const strong = cc !== undefined && cc.buyVol / Math.max(cc.buyers.size, 1) >= params.strongAvgBuy;
        const target = strong ? BigInt(Math.round(Number(SCOUT) * params.strongMult)) : SCOUT;
        const amount = cap < target ? cap : target;
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({
          side: 'buy', mint: cand.mint, quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: `b${++orderSeq}`,
        });
        const c = coins.get(cand.mint);
        if (c) c.traded = true;
        pendingScout.add(cand.mint);
        free -= amount + tx;
        room -= 1;
      }
    }

    if (coins.size > 4000) {
      for (const [mint, c] of coins) {
        if (slot - c.createdSlot > params.maxAgeSlots && !held.has(mint)) coins.delete(mint);
        if (coins.size <= 3000) break;
      }
    }
    return orders;
  },
  };
}
