// Hourly Solana rotation bot: regime-aware momentum with cash discipline.
//
// The scored window is only 72 hourly bars with no warm-up history, so the
// strategy is built around three facts: (1) it must deploy early or it can
// never catch buy-and-hold in an up window, (2) it must be able to sit in
// cash or it can never beat buy-and-hold in a down window, and (3) every
// round trip costs about 30 bps (10 bps fee + 5 bps slippage, each way)
// plus pool impact, so churn is the enemy. Structure over fit: fixed
// horizons, fixed thresholds, no parameter tuned to any single window.
//
// Orders decided on bar k fill at bar k+1's open. A sell's proceeds never
// fund a buy in the same reply, so rotations stage: sells first, the
// matching buys on the next bar. Fully deterministic: no clock, no
// environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const CORE = new Set(['SOL', 'JITOSOL', 'WETH']);
const MEME = new Set(['FARTCOIN', 'POPCAT', 'WIF']);
// Cold-start basket: deep-pool quality names only, 70% deployed on bar 0.
// The remaining cash is dry powder for the first momentum read at bar 12,
// and the under-investment is the first line of defence if the window
// opens with a sell-off (buy-and-hold is fully invested from bar 0).
const COLD: Record<string, number> = { WETH: 0.25, SOL: 0.22, JITOSOL: 0.13, RAY: 0.1 };

const REBALANCE_EVERY = 12; // bars between scheduled rotations
const BAND = 0.05; // hysteresis: ignore target drifts under 5% of equity
const MIN_TRADE_USD = 90; // ignore dust orders; fees would eat them
const MAX_WEIGHT = 0.25; // harness cap per symbol

const closes = new Map<string, number[]>();
const ema = new Map<string, number>();
const peak = new Map<string, number>(); // highest close while held (trailing stop)
const cooldownUntil = new Map<string, number>(); // no rebuy before this seq
let riskOff = false;
let filledTrades = 0;
let pendingTargets: Map<string, number> | null = null; // buys staged after sells

function ret(sym: string, hours: number): number {
  const h = closes.get(sym);
  if (!h || h.length < 2) return 0;
  const back = Math.min(hours, h.length - 1);
  return h[h.length - 1] / h[h.length - 1 - back] - 1;
}

function hourlyVol(sym: string): number {
  const h = closes.get(sym);
  if (!h || h.length < 4) return 0.01;
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    rets.push(Math.log(h[i] / h[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

// Multi-horizon momentum plus trend, minus a volatility penalty, plus a
// small structural tilt: core names (deep pools, cheap impact) get a bonus,
// memecoins must earn their slot with genuinely strong momentum.
function score(sym: string): number {
  const h = closes.get(sym);
  if (!h || h.length === 0) return -Infinity;
  const price = h[h.length - 1];
  const trend = price / (ema.get(sym) ?? price) - 1;
  let tilt = 0;
  if (CORE.has(sym)) tilt = 0.002;
  else if (MEME.has(sym)) tilt = ret(sym, 12) > 0.05 ? 0.002 : -0.003;
  return (
    0.3 * ret(sym, 6) +
    0.4 * ret(sym, 12) +
    0.3 * ret(sym, 24) +
    0.5 * trend -
    2.0 * hourlyVol(sym) +
    tilt
  );
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Broad-market regime from breadth: the median symbol's 12h return and how
// many symbols are rising over 6h. Hysteresis on both entry and exit so a
// choppy tape does not flip exposure (and pay fees) every few bars.
function updateRegime(symbols: string[]): { exposure: number } {
  const med12 = median(symbols.map((s) => ret(s, 12)));
  const med6 = median(symbols.map((s) => ret(s, 6)));
  const breadth = symbols.filter((s) => ret(s, 6) > 0).length;
  if (!riskOff && (med12 < -0.035 || (med6 < -0.025 && breadth <= 2))) riskOff = true;
  else if (riskOff && med12 > -0.01 && breadth >= 3) riskOff = false;
  if (riskOff) return { exposure: 0.25 };
  if (med12 < -0.015) return { exposure: 0.55 };
  if (med12 < 0) return { exposure: 0.8 };
  return { exposure: 0.96 };
}

function targetWeights(state: BarsState, symbols: string[]): Map<string, number> {
  const { exposure } = updateRegime(symbols);
  const ranked = symbols
    .filter((s) => (cooldownUntil.get(s) ?? -1) <= state.seq)
    .sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));

  const picked: string[] = [];
  const maxNames = riskOff ? 2 : 5;
  for (const sym of ranked) {
    if (picked.length >= maxNames) break;
    // Memecoins only on confirmed strength, never as filler.
    if (MEME.has(sym) && ret(sym, 6) <= 0) continue;
    // In risk-off, hold only quality names.
    if (riskOff && MEME.has(sym)) continue;
    // Do not buy clear downtrends just to fill slots; cash is a position.
    if (!riskOff && score(sym) < -0.012 && picked.length >= 2) continue;
    picked.push(sym);
  }
  if (picked.length === 0) {
    // Everything is falling: keep a token core holding so a snap-back is
    // not missed entirely, the rest stays in cash.
    const bestCore = ranked.find((s) => CORE.has(s));
    if (bestCore) picked.push(bestCore);
  }

  const rankShape = [1, 0.85, 0.7, 0.55, 0.45];
  const shapeSum = picked.reduce((a, _s, i) => a + rankShape[i], 0);
  const targets = new Map<string, number>();
  picked.forEach((sym, i) => {
    let w = (exposure * rankShape[i]) / shapeSum;
    // Memecoin cap unless the move is exceptional.
    const cap = MEME.has(sym) && ret(sym, 12) <= 0.05 ? 0.18 : MAX_WEIGHT;
    w = Math.min(w, cap);
    targets.set(sym, w);
  });
  return targets;
}

function currentWeights(state: BarsState, symbols: string[]): Map<string, number> {
  const equity = Number(state.equity);
  const weights = new Map<string, number>();
  for (const sym of symbols) {
    const pos = state.positions.get(sym);
    weights.set(sym, pos && equity > 0 ? Number(state.value(sym, pos.qty)) / equity : 0);
  }
  return weights;
}

// Turn target weights into orders. Sells go first; buys are limited to the
// cash actually on hand (sell proceeds land next bar), and any buy that
// could not be funded is staged into pendingTargets for the next bar.
function ordersToward(
  state: BarsState,
  symbols: string[],
  targets: Map<string, number>,
  band: number,
): OrderInput[] {
  const equity = Number(state.equity);
  const current = currentWeights(state, symbols);
  const orders: OrderInput[] = [];
  let cashLeft = Number(state.cash);
  let stagedBuys = false;

  for (const sym of symbols) {
    const delta = (targets.get(sym) ?? 0) - (current.get(sym) ?? 0);
    if (delta >= -band) continue;
    const pos = state.positions.get(sym);
    if (!pos || pos.qty === 0n) continue;
    const heldValue = Number(state.value(sym, pos.qty));
    if (heldValue <= 0) continue;
    const sellValue = Math.min(heldValue, -delta * equity);
    if (sellValue < MIN_TRADE_USD * 1e6 && sellValue < heldValue * 0.95) continue;
    const qty = sellValue >= heldValue * 0.98
      ? pos.qty
      : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.floor(heldValue));
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: 450 });
  }

  for (const sym of symbols) {
    const delta = (targets.get(sym) ?? 0) - (current.get(sym) ?? 0);
    if (delta <= band) continue;
    let notional = delta * equity;
    notional = Math.min(notional, Number(state.weightRoom(sym)));
    if (notional < MIN_TRADE_USD * 1e6) continue;
    if (notional > cashLeft) {
      // Not enough settled cash this bar: stage for next bar (after the
      // sells above fill), but still spend what cash we do have if the
      // slice is meaningful.
      stagedBuys = true;
      if (cashLeft < MIN_TRADE_USD * 1e6) continue;
      notional = cashLeft;
    }
    // Skip trades whose pool impact alone would eat the edge.
    const impact = state.impactBps(sym, BigInt(Math.floor(notional)));
    if (impact !== null && impact > 60n) continue;
    orders.push({
      side: 'buy',
      symbol: sym,
      notional_quote_units: BigInt(Math.floor(notional)),
      max_slippage_bps: 300,
    });
    cashLeft -= notional;
  }

  pendingTargets = stagedBuys ? targets : null;
  return orders.slice(0, 16);
}

await runBars({
  onBatch(state, batch) {
    const symbols = [...state.symbols.keys()].sort();
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;

    // Record history first: every decision below uses closes up to now.
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const price = Number(bar.c) / 10 ** info.price_scale;
      const h = closes.get(bar.symbol) ?? [];
      h.push(price);
      if (h.length > 96) h.shift();
      closes.set(bar.symbol, h);
      const prevEma = ema.get(bar.symbol);
      ema.set(bar.symbol, prevEma === undefined ? price : prevEma + (2 / 13) * (price - prevEma));
      if (state.positions.has(bar.symbol)) {
        peak.set(bar.symbol, Math.max(peak.get(bar.symbol) ?? price, price));
      } else {
        peak.delete(bar.symbol);
      }
    }

    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;

    // Cold start: deploy the quality basket immediately.
    if (seq === 0) {
      const equity = Number(state.equity);
      const orders: OrderInput[] = [];
      for (const [sym, w] of Object.entries(COLD)) {
        if (!state.symbols.has(sym)) continue;
        orders.push({
          side: 'buy',
          symbol: sym,
          notional_quote_units: BigInt(Math.floor(equity * w)),
          max_slippage_bps: 300,
        });
      }
      return orders;
    }

    // Crash cuts run every bar, ahead of any scheduled rotation: a held
    // name falling hard is sold in full and benched for 8 bars. A deep
    // give-back from the holding peak, or a large winner rolling over,
    // trims half instead of exiting outright.
    const crashOrders: OrderInput[] = [];
    const crashed = new Set<string>();
    const trimmed = new Set<string>();
    for (const sym of symbols) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty === 0n) continue;
      const h = closes.get(sym);
      if (!h || h.length < 2) continue;
      const price = h[h.length - 1];
      const heldValue = Number(state.value(sym, pos.qty));
      if (heldValue < MIN_TRADE_USD * 1e6) continue;
      const hardFall = ret(sym, 3) < -0.055 || (ret(sym, 1) < -0.04 && ret(sym, 6) < 0);
      if (hardFall) {
        crashOrders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 900 });
        crashed.add(sym);
        cooldownUntil.set(sym, state.seq + 12);
        peak.delete(sym);
        continue;
      }
      const peakPrice = peak.get(sym) ?? price;
      const unrealised = pos.cost > 0n ? heldValue / Number(pos.cost) - 1 : 0;
      const giveBack = unrealised > 0.04 && price < peakPrice * 0.93;
      const winnerRolling = unrealised > 0.12 && ret(sym, 3) < -0.02;
      if (giveBack || winnerRolling) {
        crashOrders.push({ side: 'sell', symbol: sym, qty: pos.qty / 2n, max_slippage_bps: 600 });
        trimmed.add(sym);
        peak.set(sym, price); // re-arm the trailing stop from here
      }
    }
    if (crashOrders.length > 0) {
      // Stage a re-rotation next bar so freed cash is redeployed (or
      // deliberately held) with fresh prices, not left idle by accident.
      // Names just cut or trimmed are capped at their post-sale weight in
      // those targets, so the staged buys cannot undo the cut next bar.
      const before = currentWeights(state, symbols);
      pendingTargets = targetWeights(state, symbols);
      for (const sym of crashed) pendingTargets.delete(sym);
      for (const sym of trimmed) {
        const cap = (before.get(sym) ?? 0) / 2;
        if ((pendingTargets.get(sym) ?? 0) > cap) pendingTargets.set(sym, cap);
      }
      return crashOrders.slice(0, 16);
    }

    // Staged buys from last bar's sells fill the book toward the targets
    // that were already decided; a tighter band avoids re-litigating them.
    if (pendingTargets) {
      const targets = pendingTargets;
      pendingTargets = null;
      return ordersToward(state, symbols, targets, 0.02);
    }

    if (seq % REBALANCE_EVERY !== 0) return [];

    // Guardrail insurance: at least 8 filled trades. If the tape has been
    // so quiet that hysteresis suppressed almost everything, loosen the
    // band late in the window so rotations still register.
    const band = filledTrades < 8 && seq >= 36 ? 0.015 : BAND;
    return ordersToward(state, symbols, targetWeights(state, symbols), band);
  },
});
