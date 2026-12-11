// Pump.fun paper sprint bot (free entry, v5 rewrite).
//
// Approach in one paragraph: watch every curve's recent order flow in a
// rolling slot window; only step in when buyers have already confirmed the
// move (enough net inflow, enough distinct buyers, price near its window
// high after a real but not exhausted rise, and flow that is not fading).
// Size stays small and depth-capped, winners may add one step at a time,
// and every position carries a stop, a trailing exit, a half take-profit
// and a time stop. A portfolio-level drawdown budget halts new risk long
// before the guardrail drawdown is threatened. Tiny probe round trips on
// deep curves bank the 20-coin guardrail early. All decisions read only
// the hello / batch / orders / slot stream, so two runs agree byte for
// byte.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type BotState,
  type Batch,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = LAMPORTS_PER_SOL;
const WINDOW_SLOTS = 60; // flow window for momentum confirmation
const ENTRY_MIN_RESERVE = SOL * 25n; // momentum entries need real depth
const HISTORY_SLOTS = 160; // trades retained per curve
const MIN_NET_INFLOW = (SOL * 25n) / 10n; // 2.5 SOL
const MIN_BUYS = 8;
const MIN_BUYERS = 6;
const RISE_MIN = 0.15;
const RISE_MAX = 0.8;
const HIGH_PROXIMITY = 0.97; // price at least 97% of window high
const ACCEL_MIN = 1.0; // newer half of window vs older half

const TRANCHE = SOL / 10n; // 0.1 SOL per entry step
const PER_COIN_CAP = (SOL * 3n) / 10n; // 0.3 SOL
const TOTAL_CAP = (SOL * 15n) / 10n; // 1.5 SOL
const MIN_BUY = SOL / 100n; // 0.01 SOL guardrail round-trip floor
const BUY_COOLDOWN_SLOTS = 30;
const REENTRY_COOLDOWN_SLOTS = 240;

const STOP_LOSS = -0.08;
const TRAIL_ARM = 0.03; // trailing exit arms once peak gain reaches +3%
const TRAIL_GIVEBACK = 0.06; // exit 6% below the peak price
const TAKE_PROFIT = 0.25; // sell half at +25%
const TIME_STOP_SLOTS = 500;
const PYRAMID_STEP = 1.05; // next tranche needs +5% over last buy price
const FADE_MIN_HOLD = 120;
const FADE_NET = -(SOL / 2n); // 20-slot net outflow that ends a stale trade

const PROBE_SIZE = SOL / 100n; // 0.01 SOL (guardrail floor: cheapest round trip)
const PROBE_MIN_RESERVE = SOL * 30n; // real reserve at least 30 SOL
const PROBE_TARGET = 21; // bank a small buffer above the 20-coin guardrail

const HALT_NEW_AT = 0.972; // equity / start: stop momentum entries
const FLATTEN_AT = 0.962; // equity / start: sell everything, stop buying

const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1200;

// ------------------------------------------------------------------ records

interface FlowPrint {
  slot: number;
  signedQuote: bigint; // +buy / -sell, lamports
  buyer: Pubkey | null; // set on buys, for distinct-buyer counting
  price: number; // curve price right after this trade
}

interface CurveWatch {
  prints: FlowPrint[];
  lastPrice: number;
  creator: Pubkey | null;
  creatorSoldAt: number; // slot of latest creator sell, -1 when none
}

interface HoldingMeta {
  entrySlot: number;
  entryPrice: number; // first-fill price; the trailing exit measures from here
  peakPrice: number;
  lastBuyPrice: number;
  halfTaken: boolean;
  probe: boolean;
}

const watches = new Map<Pubkey, CurveWatch>();
const metas = new Map<Pubkey, HoldingMeta>();
const bankedCoins = new Set<Pubkey>(); // buys filled at >= 0.01 SOL
const lastBuySlot = new Map<Pubkey, number>();
const cooldownUntil = new Map<Pubkey, number>();
let startCapital = 0n;
let flattened = false;

// ------------------------------------------------------------------ helpers

function curvePrice(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function positionValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n || tokens === 0n) return 0n;
  return (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves;
}

function markedEquity(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, h] of state.positions) {
    equity += positionValue(state, mint, h.token_amount);
  }
  return equity;
}

function pendingBuyTotal(state: BotState, mint?: Pubkey): bigint {
  let total = 0n;
  for (const p of state.pending.values()) {
    if (p.order.side !== 'buy') continue;
    if (mint !== undefined && p.order.mint !== mint) continue;
    total += BigInt(p.order.quote_lamports);
  }
  return total;
}

function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function exposureOf(state: BotState, mint: Pubkey): bigint {
  const held = state.positions.get(mint)?.cost_lamports ?? 0n;
  return held + pendingBuyTotal(state, mint);
}

function totalExposure(state: BotState): bigint {
  let total = pendingBuyTotal(state);
  for (const h of state.positions.values()) total += h.cost_lamports;
  return total;
}

function watchFor(mint: Pubkey): CurveWatch {
  let w = watches.get(mint);
  if (!w) {
    w = { prints: [], lastPrice: 0, creator: null, creatorSoldAt: -1 };
    watches.set(mint, w);
  }
  return w;
}

interface WindowStats {
  netInflow: bigint;
  buys: number;
  buyers: number;
  rise: number;
  highProximity: number;
  accel: number;
  recentNet: bigint; // last 20 slots
}

function windowStats(w: CurveWatch, nowSlot: number): WindowStats | null {
  const from = nowSlot - WINDOW_SLOTS;
  let net = 0n;
  let buys = 0;
  const buyers = new Set<Pubkey>();
  let firstPrice = 0;
  let high = 0;
  let olderNet = 0n;
  let newerNet = 0n;
  let recentNet = 0n;
  const mid = nowSlot - WINDOW_SLOTS / 2;
  for (const p of w.prints) {
    if (p.slot > nowSlot - 20) recentNet += p.signedQuote;
    if (p.slot <= from) continue;
    if (firstPrice === 0) firstPrice = p.price;
    if (p.price > high) high = p.price;
    net += p.signedQuote;
    if (p.slot <= mid) olderNet += p.signedQuote;
    else newerNet += p.signedQuote;
    if (p.buyer !== null) {
      buys++;
      buyers.add(p.buyer);
    }
  }
  if (firstPrice === 0 || high === 0 || w.lastPrice === 0) return null;
  const accel = olderNet > 0n ? Number(newerNet) / Number(olderNet) : newerNet > 0n ? 2 : 0;
  return {
    netInflow: net,
    buys,
    buyers: buyers.size,
    rise: w.lastPrice / firstPrice - 1,
    highProximity: w.lastPrice / high,
    accel,
    recentNet,
  };
}

function momentumConfirmed(s: WindowStats): boolean {
  return (
    s.netInflow >= MIN_NET_INFLOW &&
    s.buys >= MIN_BUYS &&
    s.buyers >= MIN_BUYERS &&
    s.rise >= RISE_MIN &&
    s.rise <= RISE_MAX &&
    s.highProximity >= HIGH_PROXIMITY &&
    s.accel >= ACCEL_MIN
  );
}

// ------------------------------------------------------------------ intake

function ingestBatch(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const w = watchFor(e.mint);
      w.creator = e.creator;
      const vt = BigInt(e.virtual_token_reserves);
      if (vt > 0n) w.lastPrice = Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
    } else if (e.event === 'TradeEvent') {
      const w = watchFor(e.mint);
      if (w.creator === null) w.creator = e.creator;
      const vt = BigInt(e.virtual_token_reserves);
      const price = vt > 0n ? Number(BigInt(e.virtual_quote_reserves)) / Number(vt) : w.lastPrice;
      const quote = BigInt(e.quote_amount) > 0n ? BigInt(e.quote_amount) : BigInt(e.sol_amount);
      w.prints.push({
        slot: e.slot,
        signedQuote: e.is_buy ? quote : -quote,
        buyer: e.is_buy ? e.user : null,
        price,
      });
      w.lastPrice = price;
      if (!e.is_buy && w.creator !== null && e.user === w.creator) {
        w.creatorSoldAt = e.slot;
      }
      const cutoff = batch.slot - HISTORY_SLOTS;
      while (w.prints.length > 0 && w.prints[0].slot <= cutoff) w.prints.shift();
    }
  }

  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      if (BigInt(f.quote_lamports) >= MIN_BUY) bankedCoins.add(f.mint);
      lastBuySlot.set(f.mint, f.slot);
      const price = curvePrice(state, f.mint);
      const meta = metas.get(f.mint);
      if (meta) {
        // A probe meta is seeded when the order is sent; anchor its clock
        // to the fill so the time stop measures from real ownership.
        if (meta.probe) meta.entrySlot = f.slot;
        meta.lastBuyPrice = price;
        if (price > meta.peakPrice) meta.peakPrice = price;
      } else {
        metas.set(f.mint, {
          entrySlot: f.slot,
          entryPrice: price,
          peakPrice: price,
          lastBuyPrice: price,
          halfTaken: false,
          probe: false,
        });
      }
    }
  }

  // Drop bookkeeping for positions that are gone and have nothing pending.
  for (const mint of [...metas.keys()]) {
    if (!state.positions.has(mint) && !hasPending(state, mint, 'buy') && !hasPending(state, mint, 'sell')) {
      metas.delete(mint);
      cooldownUntil.set(mint, batch.slot + REENTRY_COOLDOWN_SLOTS);
    }
  }
}

// ------------------------------------------------------------------ exits

function exitOrders(state: BotState, batch: Batch, flattenAll: boolean): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (hasPending(state, mint, 'sell')) continue;
    const meta = metas.get(mint);
    const price = curvePrice(state, mint);
    const value = positionValue(state, mint, holding.token_amount);
    const ret = holding.cost_lamports > 0n ? Number(value) / Number(holding.cost_lamports) - 1 : 0;
    const w = watches.get(mint);

    if (meta && price > meta.peakPrice) meta.peakPrice = price;
    // Measure the peak from the entry price, not the latest tranche:
    // pyramiding must not reset the trailing exit's memory.
    const peakRet =
      meta && meta.entryPrice > 0 ? meta.peakPrice / meta.entryPrice - 1 : 0;

    let sellAll = false;
    if (flattenAll) sellAll = true;
    else if (meta?.probe) sellAll = true; // probes round-trip immediately
    else if (ret <= STOP_LOSS) sellAll = true;
    else if (meta && peakRet >= TRAIL_ARM && price <= meta.peakPrice * (1 - TRAIL_GIVEBACK)) sellAll = true;
    else if (meta && batch.slot - meta.entrySlot >= TIME_STOP_SLOTS) sellAll = true;
    else if (meta && w && w.creatorSoldAt >= meta.entrySlot) sellAll = true;
    else if (meta && batch.slot - meta.entrySlot >= FADE_MIN_HOLD && ret < 0.02) {
      const s = windowStats(w ?? watchFor(mint), batch.slot);
      if (s && s.recentNet <= FADE_NET) sellAll = true;
    }

    if (sellAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      continue;
    }

    if (meta && !meta.halfTaken && ret >= TAKE_PROFIT) {
      const half = holding.token_amount / 2n;
      if (half > 0n) {
        meta.halfTaken = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: half,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
  }
  return orders;
}

// ------------------------------------------------------------------ entries

function sizedBuy(state: BotState, mint: Pubkey, want: bigint, plannedThisBatch: bigint): bigint {
  const depthCap = state.maxBuyLamports(mint);
  const coinRoom = PER_COIN_CAP - exposureOf(state, mint);
  // Buys already queued in this reply count against the caps too:
  // the shim records them only after onBatch returns.
  const totalRoom = TOTAL_CAP - totalExposure(state) - plannedThisBatch;
  const cashRoom = state.freeCashLamports() - plannedThisBatch - state.txFeeLamports() * 4n;
  let size = want;
  if (size > depthCap) size = depthCap;
  if (size > coinRoom) size = coinRoom;
  if (size > totalRoom) size = totalRoom;
  if (size > cashRoom) size = cashRoom;
  return size;
}

function entryOrders(state: BotState, batch: Batch, momentumAllowed: boolean): OrderInput[] {
  const orders: OrderInput[] = [];
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let plannedThisBatch = 0n;

  // Momentum candidates first, strongest inflow first, mint as tie-break.
  const candidates: { mint: Pubkey; stats: WindowStats }[] = [];
  if (momentumAllowed) {
    for (const [mint, w] of watches) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < ENTRY_MIN_RESERVE) continue;
      if (batch.slot < (cooldownUntil.get(mint) ?? 0)) continue;
      const s = windowStats(w, batch.slot);
      if (s && momentumConfirmed(s)) candidates.push({ mint, stats: s });
    }
    candidates.sort((a, b) =>
      a.stats.netInflow === b.stats.netInflow
        ? a.mint < b.mint
          ? -1
          : 1
        : a.stats.netInflow > b.stats.netInflow
          ? -1
          : 1,
    );
  }

  for (const { mint } of candidates) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
    const held = state.positions.has(mint);
    const meta = metas.get(mint);
    if (meta?.probe) continue;
    if (!held && committed >= maxPositions) continue;

    if (held) {
      // Pyramid: only after a further +5% step over the last buy price,
      // and not in the same breath as the previous tranche.
      if (!meta || meta.lastBuyPrice === 0) continue;
      if (curvePrice(state, mint) < meta.lastBuyPrice * PYRAMID_STEP) continue;
      if (batch.slot - (lastBuySlot.get(mint) ?? 0) < BUY_COOLDOWN_SLOTS) continue;
    }

    const size = sizedBuy(state, mint, TRANCHE, plannedThisBatch);
    if (size < MIN_BUY) continue;
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
    plannedThisBatch += size;
    if (!held) committed++;
  }

  // Probes: bank distinct coins on deep curves until the buffer is met.
  const probeInflight = [...state.pending.values()].filter(
    (p) => p.order.side === 'buy' && !bankedCoins.has(p.order.mint),
  ).length;
  if (bankedCoins.size + probeInflight < PROBE_TARGET) {
    const probeCandidates: Pubkey[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete) continue;
      if (bankedCoins.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      if (hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
      if (curve.real_quote_reserves < PROBE_MIN_RESERVE) continue;
      probeCandidates.push(mint);
    }
    probeCandidates.sort();
    for (const mint of probeCandidates) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (committed >= maxPositions) break;
      if (bankedCoins.size + probeInflight + orders.filter((o) => o.side === 'buy' && !bankedCoins.has(o.mint)).length >= PROBE_TARGET) break;
      const size = sizedBuy(state, mint, PROBE_SIZE, plannedThisBatch);
      if (size < MIN_BUY) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
      plannedThisBatch += size;
      committed++;
      // Mark the intent now so the fill handler's meta is treated as a
      // probe; entrySlot is corrected when the fill lands.
      metas.set(mint, {
        entrySlot: batch.slot,
        entryPrice: curvePrice(state, mint),
        peakPrice: curvePrice(state, mint),
        lastBuyPrice: curvePrice(state, mint),
        halfTaken: true,
        probe: true,
      });
    }
  }

  return orders;
}

// ------------------------------------------------------------------ main

await runBot({
  onHello(state) {
    startCapital = BigInt(state.hello.capital.lamports);
  },
  onBatch(state, batch) {
    ingestBatch(state, batch);

    const equity = markedEquity(state);
    const equityRatio = startCapital > 0n ? Number(equity) / Number(startCapital) : 1;
    if (equityRatio <= FLATTEN_AT) flattened = true;

    const sells = exitOrders(state, batch, flattened);
    const room = state.hello.caps.max_orders_per_batch - sells.length;
    if (room <= 0) return sells;

    const momentumAllowed = !flattened && equityRatio > HALT_NEW_AT;
    const buys = flattened ? [] : entryOrders(state, batch, momentumAllowed);
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
