let consecutiveErrors = 0;
let lastAlertAt = null;
let isCurrentlyDown = false;

const ALERT_THRESHOLD = 5;
const ALERT_COOLDOWN_MS = 60 * 60 * 1000; // 1 hora

export const reportError = () => {
  consecutiveErrors++;
};

export const reportSuccess = () => {
  consecutiveErrors = 0;
};

export const shouldAlertDown = () => {
  if (consecutiveErrors < ALERT_THRESHOLD) return false;
  if (isCurrentlyDown) return false;

  const now = Date.now();
  if (lastAlertAt && (now - lastAlertAt) < ALERT_COOLDOWN_MS) return false;

  isCurrentlyDown = true;
  lastAlertAt = now;
  return true;
};

export const shouldAlertRecovery = () => {
  if (!isCurrentlyDown) return false;

  isCurrentlyDown = false;
  consecutiveErrors = 0;
  return true;
};
