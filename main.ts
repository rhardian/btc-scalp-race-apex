// Apex Core v1 — Vol-Scaled 10-Slice Harvest + Super-Trend Runner
// Deterministic agent-fun/bars-replay/v1 bot for CBBTC on 1-minute bars.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// End-of-cycle unwind and trade-count guardrail windows (240-bar 4h race)
const UNWIND_START_SEQ = 227;
const CYCLE_END_SEQ = 238;
const MIN_TRADES = 20;

// Indicator lookbacks
const ATR_WIN = 20;
const ER_WIN = 28;
const MACRO_WIN = 60;

// Core strategy parameters
const VOL_TP_MULT = 14.0;
const TP_FLOOR_BPS = 50.0;
const TP_CEIL_BPS = 220.0;
const SL_BPS = 85.0;
const CRASH_PNL_TH_BPS = -35.0;

const SUPER_ER_MIN = 0.48;
const SUPER_RET_MIN_BPS = 50.0;
const SUPER_TRAIL_FLOOR_BPS = 45.0;
const SUPER_TRAIL_ATR_MULT = 5.0;

const BUY_SLICE_USD = 102.0;
const SELL_SLICE_USD = 106.0;
const REF_DEPTH_USD = 750_000.0;

type Phase = 0 | 1 | 2 | 3 | 4;

// Scales initialized on hello
let priceScalePow = 1_000_000n;
let qtyScalePow = 100_000_000n;
let quoteScalePow = 1_000_000n;
let priceScaleDiv = 1_000_000;
let qtyScaleDiv = 100_000_000;
let quoteScaleDiv = 1_000_000;
let minNotional = 100_000_000n;
let minBuyBuffer = 100_500_000n;
let sellSafeMin = 103_000_000n;

// Persistent bar-by-bar state
let filledTrades = 0;
const closes: number[] = [];
const trs: number[] = [];
let prevClose = 0;
let peakPrice = 0;
let entryPrice = 0;
let armedTpBps = 0;
let phase: Phase = 0;

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function retBps(lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0;
  const prev = closes[n - 1 - lookback]!;
  if (prev <= 0) return 0;
  return ((closes[n - 1]! - prev) / prev) * 10_000;
}

function meanRecent(arr: readonly number[], win: number): number {
  const n = arr.length;
  if (n === 0) return 0;
  const count = n < win ? n : win;
  let sum = 0;
  for (let i = n - count; i < n; i++) sum += arr[i]!;
  return sum / count;
}

function efficiencyRatio(win: number): number {
  const n = closes.length;
  const m = n - 1 < win ? n - 1 : win;
  if (m <= 0) return 0;
  const net = Math.abs(closes[n - 1]! - closes[n - 1 - m]!);
  let path = 0;
  for (let i = n - m; i < n; i++) {
    path += Math.abs(closes[i]! - closes[i - 1]!);
  }
  return path > 0 ? net / path : 0;
}

function qtyForQuote(targetQuote: bigint, closePrice: bigint): bigint {
  if (targetQuote <= 0n || closePrice <= 0n) return 0n;
  const denom = closePrice * quoteScalePow;
  const numer = targetQuote * qtyScalePow * priceScalePow;
  return (numer + denom - 1n) / denom;
}

function effectiveSlippageBps(
  state: BarsState,
  quoteAmount: bigint,
  baseSlippageBps: number,
): number {
  const impact = Number(state.impactBps(SYMBOL, quoteAmount) ?? 0n);
  const floorBps = state.hello.fees.slippage_bps + impact + 15;
  const eff = Math.max(baseSlippageBps, Math.ceil(floorBps));
  return eff > 300 ? 300 : eff;
}

function buildSafeSell(
  state: BarsState,
  posQty: bigint,
  closePrice: bigint,
  targetQuote: bigint,
  forceAll: boolean,
  maxSlippageBps: number,
): OrderInput[] {
  if (posQty <= 0n) return [];
  if (forceAll) {
    const fullVal = state.value(SYMBOL, posQty, closePrice);
    const slip = effectiveSlippageBps(state, fullVal, maxSlippageBps);
    return [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: slip }];
  }
  let qty = qtyForQuote(targetQuote, closePrice);
  if (qty <= 0n) return [];
  if (qty >= posQty) {
    const fullVal = state.value(SYMBOL, posQty, closePrice);
    const slip = effectiveSlippageBps(state, fullVal, maxSlippageBps);
    return [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: slip }];
  }
  while (qty < posQty && state.value(SYMBOL, qty, closePrice) < minNotional) {
    qty += 1n;
  }
  const remQty = posQty - qty;
  if (remQty <= 0n || state.value(SYMBOL, remQty, closePrice) < sellSafeMin) {
    const fullVal = state.value(SYMBOL, posQty, closePrice);
    const slip = effectiveSlippageBps(state, fullVal, maxSlippageBps);
    return [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: slip }];
  }
  const sliceVal = state.value(SYMBOL, qty, closePrice);
  const slip = effectiveSlippageBps(state, sliceVal, maxSlippageBps);
  return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: slip }];
}

function buildSafeBuy(
  state: BarsState,
  desiredQuote: bigint,
  maxSlippageBps: number,
): OrderInput[] {
  const room = state.weightRoom(SYMBOL);
  let spend = desiredQuote;
  if (spend > state.cash) spend = state.cash;
  if (spend > room) spend = room;
  if (spend < minNotional) return [];
  const slip = effectiveSlippageBps(state, spend, maxSlippageBps);
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: slip }];
}

await runBars({
  onHello(state: BarsState) {
    const sym = state.symbols.get(SYMBOL);
    if (sym) {
      priceScalePow = 10n ** BigInt(sym.price_scale);
      qtyScalePow = 10n ** BigInt(sym.qty_scale);
      priceScaleDiv = 10 ** sym.price_scale;
      qtyScaleDiv = 10 ** sym.qty_scale;
    }
    quoteScalePow = 10n ** BigInt(state.hello.capital.quote_scale);
    quoteScaleDiv = 10 ** state.hello.capital.quote_scale;
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    minBuyBuffer = minNotional + 500_000n;
    sellSafeMin = minNotional + 3_000_000n;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Count our own filled orders reported on this batch
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        filledTrades++;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];

    const h = Number(bar.h) / priceScaleDiv;
    const l = Number(bar.l) / priceScaleDiv;
    const c = Number(bar.c) / priceScaleDiv;
    const closePrice = BigInt(bar.c);

    // Effective pool depth in USD at bar close
    let depthUsd = REF_DEPTH_USD;
    if (bar.c_depth.length > 0) {
      let invSum = 0;
      for (const rawD of bar.c_depth) {
        const dUsd = Number(rawD) / 1_000_000;
        if (dUsd > 0) invSum += 1 / dUsd;
      }
      if (invSum > 0) depthUsd = 1 / invSum;
    }

    // Update True Range (in bps) and close history
    const trRaw = prevClose > 0
      ? Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose))
      : h - l;
    const trBps = c > 0 ? (trRaw / c) * 10_000 : 0;
    closes.push(c);
    trs.push(trBps);
    prevClose = c;

    if (state.warmingUp) return [];

    const scoredSeq = batch.seq - state.warmupBars;
    const n = closes.length;
    const clv = h > l ? (c - l) / (h - l) : 0.5;
    const r1 = retBps(1);
    const r10 = retBps(10);
    const r28 = retBps(28);
    const r60 = retBps(60);
    const atr20 = meanRecent(trs, ATR_WIN);
    const er28 = efficiencyRatio(ER_WIN);
    const er60 = efficiencyRatio(MACRO_WIN);

    const pos = state.positions.get(SYMBOL);
    const posQty = pos?.qty ?? 0n;
    const posCost = pos?.cost ?? 0n;
    const posVal = posQty > 0n ? state.value(SYMBOL, posQty, closePrice) : 0n;

    if (posQty === 0n) {
      peakPrice = 0;
      entryPrice = 0;
    } else {
      const qtyUnits = Number(posQty) / qtyScaleDiv;
      const costUsd = Number(posCost) / quoteScaleDiv;
      entryPrice = qtyUnits > 0 ? costUsd / qtyUnits : c;
      peakPrice = peakPrice === 0 ? c : Math.max(peakPrice, c);
    }

    const pnlBps = posQty > 0n && entryPrice > 0 ? ((c - entryPrice) / entryPrice) * 10_000 : 0;
    const ddPeakBps = posQty > 0n && peakPrice > 0 ? ((peakPrice - c) / peakPrice) * 10_000 : 0;

    // ------------------------------------------------------------------
    // Phase A: End-of-cycle unwind (bars 227..238)
    // ------------------------------------------------------------------
    if (scoredSeq >= UNWIND_START_SEQ && scoredSeq <= CYCLE_END_SEQ && posQty > 0n) {
      const barsLeft = 239 - scoredSeq;
      const slicesNeeded = Math.max(1, Math.ceil(Number(posVal) / 108_000_000));
      if (barsLeft <= slicesNeeded + 1) {
        const perBar = BigInt(Math.floor(Number(posVal) / barsLeft));
        const sliceVal = perBar > sellSafeMin ? perBar : sellSafeMin;
        const forceAll = barsLeft <= 1 || posVal <= sliceVal || posVal - sliceVal < sellSafeMin;
        return buildSafeSell(state, posQty, closePrice, sliceVal, forceAll, 300);
      }
    }

    // ------------------------------------------------------------------
    // Phase B: Guardrail pace keeper (ensure >= 20 filled trades by bar 238)
    // ------------------------------------------------------------------
    if (scoredSeq < CYCLE_END_SEQ && filledTrades < MIN_TRADES) {
      const barsLeft = CYCLE_END_SEQ - scoredSeq;
      const need = MIN_TRADES - filledTrades;
      const nat = posQty > 0n ? Math.max(1, Math.floor(Number(posVal) / 106_000_000)) : 0;
      const extra = Math.max(0, need - nat);

      if (!(extra === 0 && barsLeft > nat + 1) && barsLeft <= Math.floor(need * 3.2) + 3) {
        const urgent = barsLeft <= need + 4;
        const forceNow = barsLeft <= need + 1;
        const slip = barsLeft <= need + 2 ? 300 : 150;
        const buyTh = urgent ? 1.0 : 3.5;
        const sellTh = urgent ? -1.0 : -3.5;
        const buyClv = urgent ? 0.6 : 0.72;
        const sellClv = urgent ? 0.4 : 0.28;

        const mustSell = posQty > 0n && (state.cash < minBuyBuffer || barsLeft <= nat + 2);
        if (mustSell) {
          if (forceNow || r1 <= sellTh || clv <= sellClv) {
            const sellWhole = posVal < 240_000_000n;
            return buildSafeSell(state, posQty, closePrice, sellSafeMin, sellWhole, slip);
          }
          return [];
        }

        if (state.cash >= minBuyBuffer) {
          if (forceNow || r1 >= buyTh || clv >= buyClv) {
            return buildSafeBuy(state, minBuyBuffer, slip);
          }
          return [];
        }
      }
    }

    // ------------------------------------------------------------------
    // Post-cycle guard: stay flat after bar 238 once unwound
    // ------------------------------------------------------------------
    if (scoredSeq > CYCLE_END_SEQ && posQty === 0n) {
      phase = 4;
      return [];
    }

    // ------------------------------------------------------------------
    // Core Vol-Scaled Harvest + Super-Trend Runner
    // ------------------------------------------------------------------
    const effTp = clamp(atr20 * VOL_TP_MULT, TP_FLOOR_BPS, TP_CEIL_BPS);
    const crashNow =
      (n >= 8 && r10 <= -32) ||
      (n >= 55 && r60 <= -55 && er60 >= 0.35) ||
      (er28 >= 0.45 && r28 <= -40);

    // Phase 0: 10-slice initial deployment
    if (phase === 0) {
      if (state.cash < minNotional) {
        phase = 1;
      } else if (crashNow) {
        if (posQty > 0n && pnlBps <= -SL_BPS) {
          phase = 3;
        } else {
          return [];
        }
      } else {
        const buySliceQuote = BigInt(Math.floor(BUY_SLICE_USD * quoteScaleDiv));
        const desired = state.cash < 200_000_000n ? state.cash : buySliceQuote;
        const orders = buildSafeBuy(state, desired, 80);
        if (orders.length > 0) return orders;
        phase = 1;
      }
    }

    // Phase 1: Holding — wait for vol-scaled TP, super-trend upgrade, or stop/crash exit
    if (phase === 1) {
      if (posQty === 0n) {
        phase = 4;
        return [];
      }
      if (pnlBps <= -SL_BPS || (crashNow && pnlBps <= CRASH_PNL_TH_BPS)) {
        phase = 3;
      } else if (pnlBps >= effTp) {
        if (n >= 20 && er28 >= SUPER_ER_MIN && r28 >= SUPER_RET_MIN_BPS && r1 >= 0 && clv >= 0.55) {
          phase = 2;
          armedTpBps = effTp;
          return [];
        }
        phase = 3;
      } else {
        return [];
      }
    }

    // Phase 2: Super-Trend Runner — trail peak with ATR floor + profit lock
    if (phase === 2) {
      if (posQty === 0n) {
        phase = 4;
        return [];
      }
      const trailBps = Math.max(SUPER_TRAIL_FLOOR_BPS, atr20 * SUPER_TRAIL_ATR_MULT);
      if (ddPeakBps >= trailBps || pnlBps < armedTpBps - 15 || crashNow) {
        phase = 3;
      } else {
        return [];
      }
    }

    // Phase 3: Clean 10-slice depth-aware exit
    if (phase === 3) {
      if (posQty === 0n) {
        phase = 4;
        return [];
      }
      const urgentExit = pnlBps <= -SL_BPS || crashNow;
      const depthScale = Math.sqrt(clamp(depthUsd / REF_DEPTH_USD, 0.4, 2.0));
      const mult = urgentExit ? 1.4 : 1.0;
      const maxSl = BigInt(Math.floor(Math.max(103.0, SELL_SLICE_USD * mult * depthScale) * quoteScaleDiv));
      const forceAll =
        Number(posVal) <= Number(maxSl) * 1.4 ||
        posVal <= maxSl ||
        posVal - maxSl < sellSafeMin;
      return buildSafeSell(state, posQty, closePrice, maxSl, forceAll, urgentExit ? 150 : 80);
    }

    // Phase 4: Done — stay flat in cash, banking the harvest
    return [];
  },
});
