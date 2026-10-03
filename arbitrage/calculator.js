import { availableShares, calculateVwap } from './vwap.js';
import { roundDownToStep } from './rounding.js';

const safeDivide = (numerator, denominator) => denominator > 0 ? numerator / denominator : 0;

/**
 * Calculates settlement P&L from the actual capital and payouts of both legs.
 * Every value is denominated in RUB. This intentionally supports asymmetric
 * payouts so execution metrics do not assume the theoretical hedge was exact.
 */
export function calculateExecutableOutcomeMetrics({
  bookmakerStakeRub,
  polymarketCostRub,
  feesRub = 0,
  bookmakerPayoutRub,
  polymarketPayoutRub
} = {}) {
  const values = [bookmakerStakeRub, polymarketCostRub, feesRub, bookmakerPayoutRub, polymarketPayoutRub]
    .map(Number);
  if (!values.every(Number.isFinite) || values.some((value) => value < 0)) return null;

  const [bookmakerStake, polymarketCost, fees, bookmakerPayout, polymarketPayout] = values;
  const totalCapitalRequired = bookmakerStake + polymarketCost + fees;
  if (totalCapitalRequired <= 0) return null;

  const payoutByOutcome = { bookmaker: bookmakerPayout, polymarket: polymarketPayout };
  const profitByOutcome = {
    bookmaker: bookmakerPayout - totalCapitalRequired,
    polymarket: polymarketPayout - totalCapitalRequired
  };
  const executableGuaranteedProfit = Math.min(profitByOutcome.bookmaker, profitByOutcome.polymarket);
  return {
    totalCapitalRequired,
    payoutByOutcome,
    profitByOutcome,
    executableGuaranteedProfit,
    executableGuaranteedRoiPct: safeDivide(executableGuaranteedProfit, totalCapitalRequired) * 100
  };
}

/**
 * Rebuilds the Polymarket hedge after a bookmaker leg has been accepted at a
 * fixed stake and price. This intentionally reuses the same order-book walker
 * and settlement P&L model as the normal calculator; it does not infer a new
 * bookmaker stake or bypass fees/FX.
 */
export function calculateFixedBookmakerHedge({
  bookmakerStakeRub,
  bookmakerOdds,
  asks,
  usdcRubRate,
  polymarketFeeRate = 0
} = {}) {
  const stake = Number(bookmakerStakeRub);
  const odds = Number(bookmakerOdds);
  const fx = Number(usdcRubRate);
  const feeRate = Number(polymarketFeeRate);
  const normalizedAsks = Array.isArray(asks) ? asks
    .map((level) => ({ price: Number(level?.price), shares: Number(level?.shares ?? level?.size) }))
    .filter((level) => Number.isFinite(level.price) && level.price > 0 && level.price <= 1
      && Number.isFinite(level.shares) && level.shares > 0) : [];
  if (!(stake > 0) || !(odds > 1) || !(fx > 0) || !(feeRate >= 0) || !normalizedAsks.length) {
    return { state: 'INVALID', reason: 'Invalid accepted bookmaker leg, FX, fees, or order book.' };
  }
  const bookmakerPayoutRub = stake * odds;
  const polymarketShares = bookmakerPayoutRub / fx;
  const order = calculateVwap(normalizedAsks, polymarketShares);
  if (!order.fillable) return { state: 'UNFILLABLE', reason: 'Insufficient order-book liquidity.', polymarketShares, order };
  const polymarketCostRub = order.costUsdc * fx;
  const feesRub = polymarketCostRub * feeRate;
  const metrics = calculateExecutableOutcomeMetrics({
    bookmakerStakeRub: stake,
    polymarketCostRub,
    feesRub,
    bookmakerPayoutRub,
    polymarketPayoutRub: polymarketShares * fx
  });
  if (!metrics) return { state: 'INVALID', reason: 'Invalid fixed-leg settlement metrics.' };
  return {
    state: 'CALCULATED',
    bookmakerStakeRub: stake,
    bookmakerOdds: odds,
    bookmakerPayoutRub,
    polymarketShares,
    polymarketCostUsd: order.costUsdc,
    polymarketCostRub,
    feesRub,
    bestAsk: Math.min(...normalizedAsks.map((level) => level.price)),
    vwap: order.vwap,
    maxPrice: order.levelsUsed.at(-1)?.price ?? order.vwap,
    levelsUsed: order.levelsUsed,
    availableShares: availableShares(normalizedAsks),
    ...metrics
  };
}

/**
 * All final P&L values are denominated in RUB. A book stake pays `odds` RUB
 * for each RUB staked. One Polymarket share pays 1 USDC and is converted at
 * `usdcRubRate`, making the two settlement legs comparable.
 */
export function calculateArbitrage(input) {
  const {
    bankRub,
    odds,
    asks,
    bookmakerMaxStakeRub,
    bookmakerStakeStepRub,
    maxBankPerOpportunityRub,
    maxSingleOrderRub,
    usdcRubRate,
    polymarketFeeRate = 0,
    minExecutableEdge = 0,
    maxExecutableEdge = Number.POSITIVE_INFINITY,
    minPotentialProfitRub = 0,
    minExecutableStakeRub = 0,
    now = Date.now(),
    bookmakerTimestamp,
    polymarketTimestamp,
    receivedTimestamp,
    processedTimestamp = now,
    maxQuoteAgeMs = 1_000
  } = input;

  const normalizedAsks = Array.isArray(asks) ? asks
    .map((level) => ({ price: Number(level?.price), shares: Number(level?.shares) }))
    .filter((level) => Number.isFinite(level.price) && level.price > 0 && level.price <= 1
      && Number.isFinite(level.shares) && level.shares > 0) : [];
  const bestAsk = normalizedAsks.length ? Math.min(...normalizedAsks.map((level) => level.price)) : NaN;
  const capitalInputs = [bankRub, bookmakerMaxStakeRub, bookmakerStakeStepRub, maxBankPerOpportunityRub, maxSingleOrderRub]
    .map(Number);
  if (![odds, bestAsk, polymarketFeeRate].every((value) => Number.isFinite(Number(value)))
    || !capitalInputs.every((value) => Number.isFinite(value) && value > 0)
    || odds <= 1 || bestAsk <= 0 || polymarketFeeRate < 0) {
    return { state: 'INVALID', reason: 'Invalid odds or order book.' };
  }
  const timestamps = [bookmakerTimestamp, polymarketTimestamp, receivedTimestamp, processedTimestamp].map(Number);
  if (!timestamps.every((value) => Number.isFinite(value) && value > 0)
    || Number(bookmakerTimestamp) > now || Number(polymarketTimestamp) > now
    || Number(receivedTimestamp) > now || Number(processedTimestamp) > now
    || Number(receivedTimestamp) < Math.min(Number(bookmakerTimestamp), Number(polymarketTimestamp))
    || Number(processedTimestamp) < Number(receivedTimestamp)) {
    return { state: 'INVALID', reason: 'Missing, future, or out-of-order quote timestamps.' };
  }

  const rawCombinedImpliedProbability = 1 / odds + bestAsk;
  const theoreticalEdge = 1 - rawCombinedImpliedProbability;
  const rawArbRoiPct = (safeDivide(1, rawCombinedImpliedProbability) - 1) * 100;
  if (!Number.isFinite(Number(usdcRubRate)) || Number(usdcRubRate) <= 0) {
    return {
      state: 'THEORETICAL',
      reason: 'USD/RUB FX unavailable; executable RUB economics cannot be calculated.',
      workingCapitalRub: Number(bankRub),
      theoreticalEdge,
      rawArbRoiPct,
      bestAsk,
      fxUnavailable: true,
      sizingPreviewAvailable: false,
      sizingPreviewUnavailableReason: 'USD/RUB FX unavailable; sizing preview blocked.',
      polymarketPrice: bestAsk,
      bookmakerStakeRub: null,
      polymarketShares: null,
      polymarketCostUsd: null,
      polymarketCostRub: null,
      totalCapitalRub: null,
      profitIfBookmakerWinsRub: null,
      profitIfPolymarketWinsRub: null,
      guaranteedProfitRub: null,
      previewRoiPct: null,
      totalCapitalRequired: null,
      payoutByOutcome: null,
      profitByOutcome: null,
      executableGuaranteedProfit: null,
      executableGuaranteedRoiPct: null,
      availableLiquidityUsdc: normalizedAsks.reduce((total, level) => total + level.price * level.shares, 0)
    };
  }
  const effectiveBankRub = Math.max(0, Math.min(bankRub, maxBankPerOpportunityRub, maxSingleOrderRub));
  const preliminaryReturnRub = safeDivide(effectiveBankRub, rawCombinedImpliedProbability);
  const liquidityLimitedStakeRub = safeDivide(availableShares(normalizedAsks) * usdcRubRate, odds);
  const cappedBookmakerStakeRub = Math.min(
    safeDivide(preliminaryReturnRub, odds),
    bookmakerMaxStakeRub,
    liquidityLimitedStakeRub
  );
  let bookmakerStakeRub = roundDownToStep(cappedBookmakerStakeRub, bookmakerStakeStepRub);
  let guaranteedReturnRub = 0;
  let polymarketShares = 0;
  let order = null;
  let polymarketCostRub = 0;
  let feesRub = 0;
  let deployedRub = 0;

  // The initial allocation uses the best ask. After walking the book and
  // applying fees, reduce by the bookmaker's permitted stake step until the
  // *actual* outlay fits the risk-capped bank.
  while (bookmakerStakeRub > 0) {
    guaranteedReturnRub = bookmakerStakeRub * odds;
    polymarketShares = safeDivide(guaranteedReturnRub, usdcRubRate);
    order = calculateVwap(normalizedAsks, polymarketShares);
    polymarketCostRub = order.costUsdc * usdcRubRate;
    feesRub = polymarketCostRub * polymarketFeeRate;
    deployedRub = bookmakerStakeRub + polymarketCostRub + feesRub;
    if (order.fillable && deployedRub <= effectiveBankRub + 1e-7) break;
    bookmakerStakeRub = roundDownToStep(bookmakerStakeRub - bookmakerStakeStepRub, bookmakerStakeStepRub);
  }

  if (!order?.fillable || bookmakerStakeRub <= 0) {
    return {
      state: 'THEORETICAL',
      reason: 'Insufficient order-book liquidity after limits and rounding.',
      workingCapitalRub: Number(bankRub),
      theoreticalEdge,
      rawArbRoiPct,
      bestAsk,
      sizingPreviewAvailable: false,
      sizingPreviewUnavailableReason: 'Insufficient order-book liquidity after limits and rounding.',
      polymarketPrice: bestAsk,
      bookmakerStakeRub: null,
      polymarketShares: null,
      polymarketCostUsd: null,
      polymarketCostRub: null,
      totalCapitalRub: null,
      profitIfBookmakerWinsRub: null,
      profitIfPolymarketWinsRub: null,
      guaranteedProfitRub: null,
      previewRoiPct: null,
      availableLiquidityUsdc: normalizedAsks.reduce((total, level) => total + level.price * level.shares, 0)
    };
  }

  const outcomeMetrics = calculateExecutableOutcomeMetrics({
    bookmakerStakeRub,
    polymarketCostRub,
    feesRub,
    bookmakerPayoutRub: guaranteedReturnRub,
    polymarketPayoutRub: polymarketShares * usdcRubRate
  });
  if (!outcomeMetrics) return { state: 'INVALID', reason: 'Invalid executable stake or payout values.' };
  const potentialProfitRub = outcomeMetrics.executableGuaranteedProfit;
  const executableEdge = outcomeMetrics.executableGuaranteedRoiPct / 100;
  const extremeArb = outcomeMetrics.executableGuaranteedRoiPct >= 20;
  const quoteAgeMs = Math.max(0, now - bookmakerTimestamp, now - polymarketTimestamp);
  const sourceToReceiveMs = Math.max(0, receivedTimestamp - Math.min(bookmakerTimestamp, polymarketTimestamp));
  const receiveToProcessMs = Math.max(0, processedTimestamp - receivedTimestamp);
  const latencyMs = sourceToReceiveMs + receiveToProcessMs;
  const stale = quoteAgeMs > maxQuoteAgeMs;
  const suspicious = executableEdge > maxExecutableEdge;
  const meetsThresholds = executableEdge >= minExecutableEdge
    && potentialProfitRub >= minPotentialProfitRub
    && deployedRub >= minExecutableStakeRub;
  const executable = !stale && !suspicious && meetsThresholds;

  return {
    state: stale ? 'STALE' : suspicious ? 'SUSPICIOUS' : executable ? 'EXECUTABLE' : 'VERIFIED',
    reason: stale
      ? 'Quote age exceeds the configured limit.'
      : suspicious ? 'Edge exceeds the safety ceiling and requires independent source verification.'
        : meetsThresholds ? null : 'Below edge or profit threshold.',
    theoreticalEdge,
    rawArbRoiPct,
    workingCapitalRub: Number(bankRub),
    polymarketPrice: bestAsk,
    polymarketCostUsd: order.costUsdc,
    totalCapitalRub: outcomeMetrics.totalCapitalRequired,
    profitIfBookmakerWinsRub: outcomeMetrics.profitByOutcome.bookmaker,
    profitIfPolymarketWinsRub: outcomeMetrics.profitByOutcome.polymarket,
    guaranteedProfitRub: outcomeMetrics.executableGuaranteedProfit,
    previewRoiPct: outcomeMetrics.executableGuaranteedRoiPct,
    sizingPreviewAvailable: true,
    sizingPreviewUnavailableReason: null,
    executableEdge,
    ...outcomeMetrics,
    extremeArb,
    bestAsk,
    vwap: order.vwap,
    maxConsumedPrice: order.levelsUsed.at(-1)?.price ?? order.vwap,
    slippage: order.vwap - bestAsk,
    availableLiquidityUsdc: normalizedAsks.reduce((total, level) => total + level.price * level.shares, 0),
    bookmakerStakeRub,
    bookmakerMaxStakeRub,
    polymarketShares,
    polymarketCostUsdc: order.costUsdc,
    polymarketCostRub,
    guaranteedReturnRub,
    feesRub,
    deployedRub,
    potentialProfitRub,
    maxExecutableRub: deployedRub,
    quoteAgeMs,
    sourceToReceiveMs,
    receiveToProcessMs,
    latencyMs,
    levelsUsed: order.levelsUsed,
    effectiveBankRub,
    isBankCapped: effectiveBankRub < bankRub,
    isBookmakerCapped: bookmakerStakeRub < safeDivide(preliminaryReturnRub, odds)
  };
}
