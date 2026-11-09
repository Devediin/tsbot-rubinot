const cooldowns = new Map();

const COOLDOWN_CONFIG = {
  '!spy': 10,
  '!checkprice': 5,
  '!char': 5,
  '!loot': 5,
};

export const checkCooldown = (command, uniqueId) => {
  const cooldownSeconds = COOLDOWN_CONFIG[command];

  // Se o comando não tem cooldown configurado, libera
  if (!cooldownSeconds) return { blocked: false };

  const key = `${uniqueId}::${command}`;
  const now = Date.now();
  const lastUsed = cooldowns.get(key);

  if (lastUsed) {
    const elapsed = (now - lastUsed) / 1000;
    const remaining = Math.ceil(cooldownSeconds - elapsed);

    if (remaining > 0) {
      return { blocked: true, remaining };
    }
  }

  cooldowns.set(key, now);
  return { blocked: false };
};
