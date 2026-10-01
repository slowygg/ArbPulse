// Presentation safety is deliberately stricter than the calculator's internal
// status vocabulary: a mathematical verification is not execution readiness.
export function workspaceState(item) {
  if (item?.status === 'EXECUTABLE') return 'EXECUTABLE';
  if (item?.status === 'UNVERIFIED_MAPPING' || ['BLOCKED', 'SUSPICIOUS', 'INVALID'].includes(item?.status)) return 'BLOCKED';
  if (item?.status === 'STALE') return 'EXPIRED';
  if (item?.status === 'VERIFIED') return 'MATH_CHECKED';
  return 'DETECTED';
}

export function canPreparePolymarket(item) {
  return item?.status === 'EXECUTABLE';
}
