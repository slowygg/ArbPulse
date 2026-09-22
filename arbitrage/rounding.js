export function roundDownToStep(amount, step) {
  const normalizedStep = Number(step);
  if (!Number.isFinite(normalizedStep) || normalizedStep <= 0) return amount;
  return Math.floor((Number(amount) + 1e-8) / normalizedStep) * normalizedStep;
}
