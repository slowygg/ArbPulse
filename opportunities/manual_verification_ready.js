const finite = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const sourceAge = (now, timestamp) => {
  const value = finite(timestamp);
  return value !== null && value > 0 && value <= now ? now - value : null;
};

// This is a presentation-only readiness marker. It never verifies orientation
// and is emitted only when the calculator was otherwise executable.
export function manualVerificationReady(item, { now = Date.now(), maxQuoteAgeMs = 15_000, minOpportunityEdge = 0.03 } = {}) {
  const bookmakerSourceTimestamp = finite(item?.sourceTimestamps?.bookmaker ?? item?.observedTimestamps?.bookmaker);
  const polymarketSourceTimestamp = finite(item?.sourceTimestamps?.polymarket ?? item?.observedTimestamps?.polymarket);
  const bookmakerSourceAgeMs = sourceAge(now, bookmakerSourceTimestamp);
  const polymarketAgeMs = sourceAge(now, polymarketSourceTimestamp);
  const freshBoth = bookmakerSourceAgeMs !== null && polymarketAgeMs !== null
    && bookmakerSourceAgeMs <= maxQuoteAgeMs && polymarketAgeMs <= maxQuoteAgeMs;
  const ready = item?.status === 'UNVERIFIED_MAPPING'
    && item?.calculationState === 'EXECUTABLE'
    && freshBoth
    && finite(item?.rawArbRoiPct) !== null
    && finite(item?.rawArbRoiPct) >= minOpportunityEdge * 100
    && finite(item?.bookmaker?.odds) !== null
    && finite(item?.bestAsk ?? item?.vwap) !== null
    && finite(item?.vwap) !== null
    && finite(item?.availableLiquidityUsdc) !== null
    && finite(item?.guaranteedProfitRub) !== null
    && item?.providerEventId
    && item?.polymarketEventId
    && item?.bookmakerOutcomeKey
    && item?.polymarket?.tokenId;
  if (!ready) return null;
  return {
    status: 'MANUAL_VERIFICATION_READY',
    providerEventId: item.providerEventId,
    bookmaker: item.bookmaker?.name ?? null,
    teams: { home: item.homeTeam ?? null, away: item.awayTeam ?? null },
    bookmakerMarket: item.marketType ?? null,
    sourceKey: item.bookmakerOutcomeKey,
    odds: finite(item.bookmaker?.odds),
    bookmakerSourceAgeMs,
    bookmakerLink: item.bookmakerLink ?? item.bookmaker?.link ?? null,
    polymarket: {
      eventId: item.polymarketEventId ?? null,
      marketId: item.marketId ?? null,
      outcome: item.polymarket?.outcome ?? null,
      tokenId: item.polymarket?.tokenId ?? null,
      ageMs: polymarketAgeMs
    },
    rawArbRoiPct: finite(item.rawArbRoiPct),
    vwap: finite(item.vwap),
    availableLiquidityUsdc: finite(item.availableLiquidityUsdc),
    sizing: {
      workingCapitalRub: finite(item.workingCapitalRub),
      bookmakerStakeRub: finite(item.bookmakerStakeRub),
      polymarketCostUsd: finite(item.polymarketCostUsd ?? item.polymarketCostUsdc),
      guaranteedProfitRub: finite(item.guaranteedProfitRub),
      previewRoiPct: finite(item.previewRoiPct)
    },
    currentBlocker: 'UNVERIFIED_MAPPING'
  };
}
