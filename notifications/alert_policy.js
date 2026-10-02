export function isTelegramAlertsHardDisabled(environmentValue) {
  return typeof environmentValue === 'string' && environmentValue.trim().toLowerCase() === 'false';
}

// Precedence is deliberate: an explicit process-level false is an operational
// safety stop. Otherwise the persisted user preference retains its normal role.
export function resolveTelegramAlertPolicy({ environmentValue, persistedEnabled, defaultEnabled = true } = {}) {
  const hardDisabled = isTelegramAlertsHardDisabled(environmentValue);
  return {
    hardDisabled,
    enabled: hardDisabled ? false : (typeof persistedEnabled === 'boolean' ? persistedEnabled : defaultEnabled !== false)
  };
}
