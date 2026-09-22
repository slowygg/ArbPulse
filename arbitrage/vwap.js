/**
 * Calculates the cost of buying `shares` from ascending ask levels.
 * A level amount is measured in outcome shares; its price is USDC per share.
 */
export function calculateVwap(asks, shares) {
  const target = Number(shares);
  if (!Number.isFinite(target) || target <= 0) {
    return { fillable: false, filledShares: 0, costUsdc: 0, vwap: null, levelsUsed: [] };
  }

  let remaining = target;
  let costUsdc = 0;
  const levelsUsed = [];
  for (const level of [...asks].sort((a, b) => a.price - b.price)) {
    if (remaining <= 1e-9) break;
    const take = Math.min(remaining, Number(level.shares));
    if (take <= 0) continue;
    costUsdc += take * Number(level.price);
    remaining -= take;
    levelsUsed.push({ price: Number(level.price), shares: take });
  }

  const filledShares = target - remaining;
  return {
    fillable: remaining <= 1e-7,
    filledShares,
    costUsdc,
    vwap: filledShares ? costUsdc / filledShares : null,
    levelsUsed
  };
}

export function availableShares(asks) {
  return asks.reduce((total, level) => total + Math.max(0, Number(level.shares) || 0), 0);
}
