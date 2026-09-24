import { availableShares, calculateVwap } from './vwap.js';
import { roundDownToStep } from './rounding.js';

const safeDivide = (numerator, denominator) => denominator > 0 ? numerator / denominator : 0;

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
    bookmakerTimestamp = now,
    polymarketTimestamp = now,
    receivedTimestamp = now,
    processedTimestamp = now,
    maxQuoteAgeMs = 1_000
  } = input;

  const bestAsk = Math.min(...asks.map((level) => Number(level.price)));
  if (![odds, bestAsk, usdcRubRate].every((value) => Number.isFinite(Number(value))) || odds <= 1 || bestAsk <= 0 || usdcRubRate <= 0) {
    return { state: 'INVALID', reason: 'Invalid odds, order book, or FX rate.' };
  }

  const theoreticalEdge = 1 - (1 / odds + bestAsk);
  const effectiveBankRub = Math.max(0, Math.min(bankRub, maxBankPerOpportunityRub, maxSingleOrderRub));
  const preliminaryReturnRub = safeDivide(effectiveBankRub, 1 / odds + bestAsk);
  const liquidityLimitedStakeRub = safeDivide(availableShares(asks) * usdcRubRate, odds);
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
    order = calculateVwap(asks, polymarketShares);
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
      theoreticalEdge,
      bestAsk,
      availableLiquidityUsdc: asks.reduce((total, level) => total + level.price * level.shares, 0)
    };
  }

  const potentialProfitRub = guaranteedReturnRub - deployedRub;
  const executableEdge = safeDivide(potentialProfitRub, deployedRub);
  const quoteAgeMs = Math.max(now - bookmakerTimestamp, now - polymarketTimestamp);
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
    executableEdge,
    bestAsk,
    vwap: order.vwap,
    maxConsumedPrice: order.levelsUsed.at(-1)?.price ?? order.vwap,
    slippage: order.vwap - bestAsk,
    availableLiquidityUsdc: asks.reduce((total, level) => total + level.price * level.shares, 0),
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
