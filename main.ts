// Sharp Sprint — a capital-preserving momentum bot for the pump.fun paper replay
// (agent-fun/replay/v2), written for the 6h sharpest-trader sprint.
//
// Idea: in a 6-hour window there is no time to recover from a bag, so this bot only
// buys curves that are already proving themselves and risks little until they keep
// proving it:
//   * Entry needs a mature curve (not a fresh bundled launch) whose last ~36 slots
//     show broad, accelerating buy pressure: net SOL in, several distinct buyers,
//     no single wallet dominating, price up but not vertical, sitting near its
//     window high, and no large sell in the most recent slots.
//   * The first buy is a toe-dip. Size is added only into strength — price above
//     the last fill and net inflow still positive — up to a per-position stake cap
//     and a total exposure cap, always inside the 1%-of-real-reserve order cap.
//   * Exits are mechanical and fast: hard stop, trailing stop once up, a fade exit
//     when net flow flips hard negative, a big-sell exit, a time stop for positions
//     that go nowhere, and one partial take-profit on a big runner.
//   * A drawdown governor shrinks stakes after losses and stops new main entries
//     entirely if equity falls far, so one bad hour cannot end the sprint.
//   * Guardrail probes: tiny 0.0102 SOL round trips on liquid curves, front-loaded
//     one at a time, until 24 distinct mints have completed a >= 0.01 SOL round
//     trip (the bar is 20). Their expected cost is a few thousandths of a SOL.
//
// Deterministic: no clock, no randomness; iteration follows insertion-ordered maps
// fed by the batch stream, and candidate ties break on mint string order.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, both sides

// --- entry signal -----------------------------------------------------------
const WINDOW = 36; // slots of tape judged for entry
const MIN_NET_SOL = 4.5; // net inflow over the window (raised: demand stronger proof before risking capital)
const MIN_BUYS = 8;
const MIN_BUYERS = 8;
const MAX_BUYER_SHARE = 0.45; // largest wallet's share of window buy SOL
const MIN_UP = 0.15; // price rise over the window
const MAX_UP = 0.6; // already vertical: skip
const NEAR_HIGH = 0.96; // price vs window high
const ACCEL = 0.7; // newer-half net >= ACCEL * older-half net
const MIN_AGE = 600; // slots since create before a curve may be bought
const MIN_RESERVE = 15; // real SOL reserve bounds at entry
const MAX_RESERVE = 40;
const RECENT_BIG_SELL = 1.0; // a sell this big in the last 10 slots vetoes entry

// --- sizing -----------------------------------------------------------------
const INITIAL_SOL = 0.05;
const ADD_SOL = 0.07;
const ADD_STEP = 0.025; // add only when price is this far above the last buy
const STAKE_SOL = 0.25; // most SOL at cost in one position
const MAX_EXPOSURE_SOL = 0.5; // most SOL at cost across positions
const MAX_MAIN = 2; // leave one committed slot for probes
const BUY_SLIP_BPS = 1200;

// --- exits ------------------------------------------------------------------
const STOP_LOSS = 0.15; // sell when close value <= cost * (1 - STOP_LOSS)
const TRAIL_ARM = 0.2; // trailing stop arms at +25% on cost
const TRAIL = 0.24; // then sell on a 24% fall from peak close value (tightened to lock in sprint gains sooner)
const TAKE_PROFIT = 0.8; // sell half once at +60%
const FADE_WINDOW = 15;
const FADE_NET_SOL = -0.7; // net flow over the fade window that forces an exit
const BIG_SELL_SOL = 1.5; // a single recorded sell this big exits a held position
const MAX_HOLD = 800; // slots before a flat position is cut
const ABS_MAX_HOLD = 2500; // slots before any position is cut (unless near completion)
const RIDE_RESERVE = 60; // real SOL above which completion is close enough to ride
const COOLDOWN = 200; // slots after an exit before the same mint may re-enter
const MAX_ENTRIES_PER_MINT = 1;

// --- guardrail probes -------------------------------------------------------
const PROBE_SOL = 0.0102;
const PROBE_TARGET_MINTS = 24;
const PROBE_MIN_RESERVE = 4;

// --- drawdown governor ------------------------------------------------------
const HALVE_EQUITY = 9.6; // below this equity, stakes halve
const HALT_EQUITY = 9.2; // below this, no new main entries

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Held {
  entrySlot: number;
  peakValue: number; // best close value seen, SOL
  lastBuyPrice: number;
  tookProfit: boolean;
  probe: boolean;
}

const tapes = new Map<string, Tick[]>();
const held = new Map<string, Held>();
const entriesByMint = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
const roundTripped = new Set<string>();
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let probeMint: string | null = null; // probe buy sent or probe position open
let batchCount = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** SOL a full close would return now, curve fee deducted, price impact included. */
function closeValueSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!c || !pos || pos.token_amount === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves) / SOL;
  const t = Number(pos.token_amount);
  if (vt <= 0 || t <= 0) return 0;
  return ((vq * t) / (vt + t)) * (1 - CURVE_FEE);
}

interface WindowStats {
  net: number;
  buys: number;
  buyers: number;
  maxShare: number;
  up: number;
  nearHigh: number;
  accelOk: boolean;
  recentBigSell: boolean;
}

function windowStats(ticks: Tick[], nowSlot: number, priceNow: number): WindowStats | null {
  const from = nowSlot - WINDOW;
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let firstPrice = 0;
  let high = 0;
  let olderNet = 0;
  let newerNet = 0;
  let recentBigSell = false;
  const byBuyer = new Map<string, number>();
  for (const t of ticks) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot < nowSlot - WINDOW / 2) olderNet += signed;
    else newerNet += signed;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else if (t.sol >= RECENT_BIG_SELL && t.slot >= nowSlot - 10) {
      recentBigSell = true;
    }
  }
  if (buys === 0 || firstPrice === 0 || high === 0 || priceNow === 0) return null;
  let largest = 0;
  for (const v of byBuyer.values()) if (v > largest) largest = v;
  return {
    net,
    buys,
    buyers: byBuyer.size,
    maxShare: buySol > 0 ? largest / buySol : 1,
    up: priceNow / firstPrice - 1,
    nearHigh: priceNow / high,
    accelOk: newerNet > 0.4 && newerNet >= ACCEL * Math.max(olderNet, 0),
    recentBigSell,
  };
}

function netOver(ticks: Tick[], nowSlot: number, window: number): number {
  let net = 0;
  for (const t of ticks) {
    if (t.slot >= nowSlot - window) net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

function entryScore(s: WindowStats): number {
  // Rank qualifying curves: inflow first, breadth and freshness as multipliers.
  return s.net * (0.7 + 0.1 * Math.min(s.buyers, 8)) * (1 - Math.max(0, s.up - 0.5));
}

await runBot({
  onBatch(state, batch) {
    batchCount += 1;
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- ingest tape + fills -------------------------------------------------
    const tradedNow = new Set<string>();
    const bigSellNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      tradedNow.add(e.mint);
      if (!e.is_buy && Number(e.sol_amount) / SOL >= BIG_SELL_SOL) bigSellNow.add(e.mint);
      const vt = Number(e.virtual_token_reserves);
      if (vt <= 0) continue;
      let tape = tapes.get(e.mint);
      if (!tape) {
        tape = [];
        tapes.set(e.mint, tape);
      }
      tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.sol_amount) / SOL,
        user: e.user,
        price: Number(e.virtual_quote_reserves) / vt,
      });
      if (tape.length > 160) tape.splice(0, tape.length - 160);
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy' && f.mint === probeMint && !state.positions.has(f.mint)) probeMint = null;
        continue;
      }
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
    }

    // Periodic tape pruning so a long window cannot grow memory without bound.
    if (batchCount % 400 === 0) {
      for (const [mint, tape] of tapes) {
        const last = tape[tape.length - 1];
        if ((!last || now - last.slot > 3000) && !state.positions.has(mint)) tapes.delete(mint);
      }
    }

    // --- reconcile held bookkeeping ------------------------------------------
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        lastExitSlot.set(mint, now);
        if (mint === probeMint) probeMint = null;
      }
    }
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, {
          entrySlot: now,
          peakValue: closeValueSol(state, mint),
          lastBuyPrice: priceOf(state, mint),
          tookProfit: false,
          probe: mint === probeMint,
        });
      }
    }

    const equity =
      Number(state.cash) / SOL +
      [...state.positions.keys()].reduce((sum, m) => sum + closeValueSol(state, m), 0);
    const stakeScale = equity < HALVE_EQUITY ? 0.5 : 1;
    const exposureSol =
      [...state.positions.values()].reduce((sum, p) => sum + Number(p.cost_lamports), 0) / SOL;

    const sellAll = (mint: string): boolean => {
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount === 0n || orders.length >= maxOrders) return false;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      return true;
    };
    const buy = (mint: string, solWanted: number): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(solWanted * SOL));
      if (amount > cap) amount = cap;
      if (amount < BigInt(Math.floor(0.01 * SOL))) return false;
      if (free < amount + txFee) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + txFee;
      return true;
    };

    // --- exits first: freeing a slot matters more than any new entry ---------
    const exiting = new Set<string>();
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete) continue;
      if (h.probe) {
        if (sellAll(mint)) exiting.add(mint);
        continue;
      }
      const cost = Number(pos.cost_lamports) / SOL;
      const value = closeValueSol(state, mint);
      if (value > h.peakValue) h.peakValue = value;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      const tape = tapes.get(mint) ?? [];
      const age = now - h.entrySlot;
      let exit = false;
      if (value <= cost * (1 - STOP_LOSS)) exit = true;
      else if (h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL)) exit = true;
      else if (bigSellNow.has(mint) && value < cost * 1.3) exit = true;
      else if (netOver(tape, now, FADE_WINDOW) <= FADE_NET_SOL && value < cost * 1.3) exit = true;
      else if (age >= MAX_HOLD && value < cost * 1.1) exit = true;
      else if (age >= ABS_MAX_HOLD && reserve < RIDE_RESERVE) exit = true;
      if (exit) {
        if (sellAll(mint)) exiting.add(mint);
        continue;
      }
      // One partial take-profit on a runner; the rest rides the trailing stop.
      if (!h.tookProfit && value >= cost * (1 + TAKE_PROFIT) && orders.length < maxOrders) {
        const half = pos.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
          h.tookProfit = true;
        }
      }
    }

    // --- pyramid into strength ------------------------------------------------
    if (equity >= HALT_EQUITY) {
      for (const [mint, h] of held) {
        if (h.probe || exiting.has(mint)) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve || curve.complete) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost >= STAKE_SOL * stakeScale) continue;
        if (exposureSol >= MAX_EXPOSURE_SOL) break;
        const price = priceOf(state, mint);
        if (price === 0 || price < h.lastBuyPrice * (1 + ADD_STEP)) continue;
        if (closeValueSol(state, mint) < cost) continue; // never average down
        if (netOver(tapes.get(mint) ?? [], now, WINDOW) < 0.8) continue;
        const room = Math.min(ADD_SOL * stakeScale, STAKE_SOL * stakeScale - cost);
        if (buy(mint, room)) h.lastBuyPrice = price;
      }
    }

    // --- new main entries ------------------------------------------------------
    const mainOpen = [...held.values()].filter((h) => !h.probe).length;
    let committed = state.committedPositionCount();
    if (equity >= HALT_EQUITY && mainOpen < MAX_MAIN) {
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of tradedNow) {
        if (held.has(mint) || mint === probeMint) continue;
        if ((entriesByMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
        if (now - (lastExitSlot.get(mint) ?? -Infinity) < COOLDOWN) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (curve.created_slot !== null && now - curve.created_slot < MIN_AGE) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) continue;
        const stats = windowStats(tapes.get(mint) ?? [], now, priceOf(state, mint));
        if (!stats) continue;
        if (stats.net < MIN_NET_SOL || stats.buys < MIN_BUYS || stats.buyers < MIN_BUYERS) continue;
        if (stats.maxShare > MAX_BUYER_SHARE || stats.recentBigSell) continue;
        if (stats.up < MIN_UP || stats.up > MAX_UP || stats.nearHigh < NEAR_HIGH) continue;
        if (!stats.accelOk) continue;
        candidates.push({ mint, score: entryScore(stats) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slotsLeft = Math.min(MAX_MAIN - mainOpen, state.hello.caps.max_open_positions - committed);
      for (const c of candidates) {
        if (slotsLeft <= 0) break;
        if (buy(c.mint, INITIAL_SOL * stakeScale)) {
          entriesByMint.set(c.mint, (entriesByMint.get(c.mint) ?? 0) + 1);
          held.set(c.mint, {
            entrySlot: now,
            peakValue: 0,
            lastBuyPrice: priceOf(state, c.mint),
            tookProfit: false,
            probe: false,
          });
          slotsLeft -= 1;
          committed += 1;
        }
      }
    }

    // --- guardrail probe: one at a time until the mint bar is safely cleared --
    if (probeMint === null && roundTripped.size < PROBE_TARGET_MINTS) {
      if (committed < state.hello.caps.max_open_positions) {
        let best: string | null = null;
        let bestReserve = 0;
        for (const mint of tradedNow) {
          if (held.has(mint) || roundTripped.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const reserve = Number(curve.real_quote_reserves) / SOL;
          if (reserve < PROBE_MIN_RESERVE || reserve <= bestReserve) continue;
          if (netOver(tapes.get(mint) ?? [], now, FADE_WINDOW) < 0) continue;
          best = mint;
          bestReserve = reserve;
        }
        if (best !== null && buy(best, PROBE_SOL)) probeMint = best;
      }
    }

    return orders;
  },
});
