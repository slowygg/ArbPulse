export const DEFAULT_MIN_OPPORTUNITY_EDGE = 0.03;

export function meetsMinimumRawEdge(opportunity, minimumEdge = DEFAULT_MIN_OPPORTUNITY_EDGE) {
  const rawRoiPct = Number(opportunity?.rawArbRoiPct);
  const thresholdPct = Number(minimumEdge) * 100;
  return Number.isFinite(rawRoiPct) && Number.isFinite(thresholdPct) && rawRoiPct >= thresholdPct;
}

export function filterOpportunityFeed(opportunities = [], minimumEdge = DEFAULT_MIN_OPPORTUNITY_EDGE) {
  return opportunities.filter((opportunity) => meetsMinimumRawEdge(opportunity, minimumEdge));
}
