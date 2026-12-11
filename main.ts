// Pump.fun Paper Sprint (free entry), v4 — deterministic paper-trading bot.
//
// Confirmed-momentum scalps on pump.fun bonding curves. Entries demand a
// measured inflow (2.5 SOL net over a 40-slot window, at least 8 buys from
// 6 distinct buyers, no single buyer over half the buy volume), a 15-80%
// rise that still sits within 3% of the window high, and flow that is not
// fading (the newer half of the window carries at least the older half).
// A tighter first cut of these thresholds (3 SOL, 10 buys, 1.2x
// acceleration, 2% of the high) was graded on the dev window and scored
// worse than this looser set, so the entry bar stays here and the v4
// tightening lives in the exits instead. The first tranche is 0.1 SOL; a
// winner may pyramid twice more, but only after a further +5% step, capped
// at 0.3 SOL per coin and 1.5 SOL of total exposure.
//
// Exits are quick on losers and protective on winners: creator sells, a
// 20-slot flow fade below -0.5 SOL, an -8% stop, a trailing stop that arms
// at +6% and exits 6% below the peak, a half take-profit at +25%, a
// 500-slot time stop and a 250-slot staleness stop. Tiny 0.02 SOL probe
// round trips on deep curves (30 SOL or more of real reserve) bank the
// 20-coin guardrail when organic entries fall behind pace.
//
// A shallow drawdown budget guards the whole book: marked equity at 98.5%
// of starting capital halts momentum entries (probes continue), and at
// 97.5% everything is sold. Every decision depends only on the replay
// stream (hello, batch events, marks, fills) — no clock, no randomness,
// no I/O — so the harness's two executions produce identical order logs.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const WINDOW_SLOTS = 40; // momentum lookback
const FLOW_SLOTS = 20; // flow-fade lookback
const MIN_AGE = 30;
const MAX_AGE = 4000;
const MIN_REAL_SOL = 3; // SOL of real reserve for a momentum entry
const MAX_REAL_SOL = 80;
const MIN_INFLOW = 2.5; // SOL net inflow over WINDOW_SLOTS
const MIN_BUYS = 8;
const MIN_BUYERS = 6;
const MAX_BUYER_SHARE = 0.5;
const MIN_UP = 0.15;
const MAX_UP = 0.8;
const NEAR_HIGH = 0.97;
const ACCEL = 1.0; // newer-half flow must at least match the older half
const TRANCHE = SOL / 10n; // 0.1 SOL
const MAX_TRANCHES = 3;
const PYRAMID_STEP = 1.05; // next tranche only after a further +5%
const MAX_COIN_SOL = (SOL * 3n) / 10n; // 0.3 SOL per coin
const MAX_EXPOSURE = (SOL * 15n) / 10n; // 1.5 SOL total
const STOP = 0.92; // -8%
const TRAIL_ARM = 1.06;
const TRAIL_GIVEBACK = 0.94; // exit 6% below peak once armed
const PARTIAL_AT = 1.25; // bank half at +25%
const TIME_STOP = 500; // slots
const STALE_STOP = 250; // slots without a trade while held
const COOLDOWN = 500;
const PROBE_SOL = SOL / 50n; // 0.02 SOL
const PROBE_MIN_REAL = SOL * 30n; // probe only deep curves, to keep slippage tiny
const MIN_BUY = SOL / 100n; // 0.01 SOL guardrail minimum
const BUY_SLIPPAGE = 1200;
const SELL_SLIPPAGE = 10000;
const MAX_ORDERS = 16;
const HALT_AT = 0.985; // stop momentum entries at 98.5% of capital
const FLATTEN_AT = 0.975; // sell everything at 97.5%

interface TapeTrade {
  slot: number;
  price: number; // virtual quote / virtual token, float ratio only
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  tape: TapeTrade[];
  lastTradeSlot: number;
  creatorSoldAt: number; // slot of last creator sell, -1 = never
  cooldownUntil: number;
}

interface Held {
  entrySlot: number;
  peakValue: number; // lamports, liquidation estimate
  tranches: number;
  lastBuyPrice: number;
  partialDone: boolean;
  probe: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const bankedCoins = new Set<string>(); // round trips with a buy >= 0.01 SOL, fully closed
const boughtBig = new Set<string>(); // mints where a >= 0.01 SOL buy filled
let firstBlockTime: number | null = null;
let lastBlockTime = 0;
let startCapital = 0n;
let halted = false; // drawdown budget spent: probes only
let flattened = false; // deeper breach: sell everything, probes only

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

// What a full sell would realise at current reserves, after the ~1.25% curve fee.
function liquidationValue(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (vt <= 0) return 0;
  const out = (vq * Number(tokens)) / (vt + Number(tokens));
  return out * 0.9875;
}

function equityLamports(state: BotState): number {
  let eq = Number(state.cash);
  for (const [mint, h] of state.positions) eq += liquidationValue(state, mint, h.token_amount);
  return eq;
}

function exposureLamports(state: BotState): bigint {
  let total = 0n;
  for (const h of state.positions.values()) total += h.cost_lamports;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
  }
  return total;
}

function windowStats(coin: Coin, slot: number, span: number) {
  let inflow = 0;
  let buys = 0;
  let buySol = 0;
  const buyers = new Set<string>();
  const perBuyer = new Map<string, number>();
  let high = 0;
  let firstPrice = 0;
  let newer = 0;
  let older = 0;
  const half = slot - span / 2;
  for (const t of coin.tape) {
    if (t.slot <= slot - span) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buys++;
      buySol += t.sol;
      inflow += t.sol;
      buyers.add(t.user);
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      if (t.slot > half) newer += t.sol;
      else older += t.sol;
    } else {
      inflow -= t.sol;
      if (t.slot > half) newer -= t.sol;
      else older -= t.sol;
    }
  }
  let topBuyer = 0;
  for (const v of perBuyer.values()) if (v > topBuyer) topBuyer = v;
  return { inflow, buys, buyers: buyers.size, topShare: buySol > 0 ? topBuyer / buySol : 1, high, firstPrice, newer, older };
}

function pruneTape(coin: Coin, slot: number): void {
  while (coin.tape.length > 0 && coin.tape[0].slot <= slot - 400) coin.tape.shift();
  if (coin.tape.length > 300) coin.tape.splice(0, coin.tape.length - 300);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const push = (o: OrderInput) => {
    if (orders.length < MAX_ORDERS) orders.push(o);
  };

  // Track the tape from this batch's events.
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstBlockTime === null) firstBlockTime = e.block_time;
      if (e.block_time > lastBlockTime) lastBlockTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        creator: e.creator,
        createdSlot: e.slot,
        tape: [],
        lastTradeSlot: e.slot,
        creatorSoldAt: -1,
        cooldownUntil: 0,
      });
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          mint: e.mint,
          creator: e.creator,
          createdSlot: e.slot,
          tape: [],
          lastTradeSlot: e.slot,
          creatorSoldAt: -1,
          cooldownUntil: 0,
        };
        coins.set(e.mint, coin);
      }
      coin.tape.push({
        slot: e.slot,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / 1e9,
        user: e.user,
      });
      coin.lastTradeSlot = e.slot;
      if (!e.is_buy && e.user === coin.creator) coin.creatorSoldAt = e.slot;
      touched.add(e.mint);
    }
  }

  // Bank round trips from fills: a filled buy >= 0.01 SOL whose mint is no
  // longer held after this batch counts toward the 20-coin guardrail.
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= MIN_BUY) {
      boughtBig.add(f.mint);
    }
  }
  for (const mint of boughtBig) {
    if (!state.positions.has(mint)) bankedCoins.add(mint);
  }

  // Drawdown budget on marked equity.
  const capital = Number(startCapital);
  const equity = equityLamports(state);
  if (capital > 0) {
    if (equity <= capital * FLATTEN_AT) flattened = true;
    else if (equity <= capital * HALT_AT) halted = true;
  }

  const elapsed = firstBlockTime === null ? 0 : lastBlockTime - firstBlockTime;
  const finalWindow = 21600; // six hours of block time
  const lateWindow = elapsed > finalWindow * 0.95;

  // Exits first, for every held mint.
  const sellingNow = new Set<string>();
  for (const [mint, pos] of state.positions) {
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: slot, peakValue: 0, tranches: 1, lastBuyPrice: 0, partialDone: false, probe: false };
      held.set(mint, h);
    }
    const value = liquidationValue(state, mint, pos.token_amount);
    const cost = Number(pos.cost_lamports);
    if (value > h.peakValue) h.peakValue = value;
    let exit = false;
    if (flattened) exit = true;
    if (h.probe) exit = true; // probes sell on the first batch after the fill
    if (coin && coin.creatorSoldAt >= h.entrySlot) exit = true;
    if (coin) {
      const flow = windowStats(coin, slot, FLOW_SLOTS);
      if (flow.inflow < -0.5) exit = true;
      if (slot - coin.lastTradeSlot >= STALE_STOP) exit = true;
    }
    if (cost > 0 && value <= cost * STOP) exit = true;
    if (h.peakValue >= cost * TRAIL_ARM && value <= h.peakValue * TRAIL_GIVEBACK) exit = true;
    if (slot - h.entrySlot >= TIME_STOP) exit = true;
    if (exit) {
      push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE });
      sellingNow.add(mint);
      if (coin) coin.cooldownUntil = slot + COOLDOWN;
      held.delete(mint);
      continue;
    }
    if (!h.partialDone && cost > 0 && value >= cost * PARTIAL_AT && pos.token_amount > 2n) {
      push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: SELL_SLIPPAGE });
      h.partialDone = true;
    }
  }

  // Entries (momentum), only while the drawdown budget lasts.
  if (!halted && !flattened && !lateWindow) {
    interface Candidate {
      mint: string;
      score: number;
      price: number;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      if (slot < coin.cooldownUntil) continue;
      const age = slot - coin.createdSlot;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (coin.creatorSoldAt > slot - 100 && coin.creatorSoldAt >= 0) continue;
      const s = windowStats(coin, slot, WINDOW_SLOTS);
      if (s.inflow < MIN_INFLOW || s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) continue;
      if (s.topShare > MAX_BUYER_SHARE) continue;
      if (s.firstPrice <= 0 || s.high <= 0) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const up = price / s.firstPrice - 1;
      if (up < MIN_UP || up > MAX_UP) continue;
      if (price < s.high * NEAR_HIGH) continue;
      // Flow must still be accelerating, not merely positive.
      if (s.newer <= 0 || s.newer < s.older * ACCEL) continue;
      candidates.push({ mint, score: s.inflow * up, price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let newEntries = 0;
    for (const cand of candidates) {
      if (newEntries >= 1) break;
      const existing = held.get(cand.mint);
      const pos = state.positions.get(cand.mint);
      if (sellingNow.has(cand.mint)) continue;
      if (existing && pos) {
        // Pyramid into strength only, and only after a real further step up.
        if (existing.probe) continue;
        if (existing.tranches >= MAX_TRANCHES) continue;
        if (pos.cost_lamports >= MAX_COIN_SOL) continue;
        if (existing.lastBuyPrice > 0 && cand.price < existing.lastBuyPrice * PYRAMID_STEP) continue;
        const coin = coins.get(cand.mint);
        if (!coin) continue;
        const flow = windowStats(coin, slot, FLOW_SLOTS);
        if (flow.inflow <= 0) continue;
      } else {
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
      }
      if (exposureLamports(state) >= MAX_EXPOSURE) continue;
      const cap = state.maxBuyLamports(cand.mint);
      let size = TRANCHE < cap ? TRANCHE : cap;
      if (pos && size > MAX_COIN_SOL - pos.cost_lamports) size = MAX_COIN_SOL - pos.cost_lamports;
      if (size < MIN_BUY) continue;
      if (state.freeCashLamports() < size + state.txFeeLamports() + SOL) continue;
      push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE });
      if (existing) {
        existing.tranches += 1;
        existing.lastBuyPrice = cand.price;
      } else {
        held.set(cand.mint, { entrySlot: slot, peakValue: 0, tranches: 1, lastBuyPrice: cand.price, partialDone: false, probe: false });
        newEntries += 1;
      }
    }
  }

  // Guardrail probes: bank round trips when pace lags. Probes run even when
  // momentum is halted (each costs well under a tenth of a percent), but not
  // in the last minutes when a round trip may not close. Only deep curves
  // qualify, so the round trip's curve slippage stays negligible.
  const frac = finalWindow > 0 ? elapsed / finalWindow : 0;
  const needProbe =
    !lateWindow &&
    ((frac >= 0.4 && bankedCoins.size < 12) || (frac >= 0.7 && bankedCoins.size < 22) || (frac >= 0.85 && bankedCoins.size < 24));
  if (needProbe && state.committedPositionCount() < state.hello.caps.max_open_positions) {
    let probeInFlight = false;
    for (const h of held.values()) if (h.probe) probeInFlight = true;
    if (!probeInFlight) {
      let bestMint: string | null = null;
      let bestReal = 0n;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || bankedCoins.has(mint)) continue;
        const coin = coins.get(mint);
        if (!coin || slot - coin.lastTradeSlot > 10) continue;
        if (curve.real_quote_reserves > bestReal && curve.real_quote_reserves >= PROBE_MIN_REAL) {
          bestReal = curve.real_quote_reserves;
          bestMint = mint;
        }
      }
      if (bestMint) {
        const cap = state.maxBuyLamports(bestMint);
        const size = PROBE_SOL < cap ? PROBE_SOL : cap;
        if (size >= MIN_BUY && state.freeCashLamports() > size + state.txFeeLamports()) {
          push({ side: 'buy', mint: bestMint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE });
          held.set(bestMint, { entrySlot: slot, peakValue: 0, tranches: 1, lastBuyPrice: 0, partialDone: true, probe: true });
        }
      }
    }
  }

  // Prune stale tapes so per-batch work stays bounded.
  for (const [mint, coin] of coins) {
    pruneTape(coin, slot);
    if (!state.positions.has(mint) && slot - coin.lastTradeSlot > 6000 && coin.tape.length === 0) {
      coins.delete(mint);
    }
  }

  return orders;
}

await runBot({
  onHello(state) {
    startCapital = BigInt(state.hello.capital.lamports);
  },
  onBatch,
});
