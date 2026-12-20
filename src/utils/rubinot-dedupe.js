// rubinot-dedupe.js — dedupe level/morte Rubinot.
// Fonte única de confirmação: a LISTA ONLINE.
//
// As duas fontes oscilam nos dois sentidos (logs reais 2026-12-18):
// - 00:02 Chris: character API stale menor (706) x lista online 707;
// - 01:49 Well Flam: character API adiantada (735) x lista online
//   atrasada (734), e uma morte antiga dentro de 30min liberava a
//   queda 735->734, repetindo o level-up 3x.
//
// Regras:
// - Level-up só anuncia quando a lista online confirma o destino.
// - Character API maior vira pendente: não anuncia, não grava
//   tracker, não rebaixa nada.
// - Character API menor/equal é stale: ignora.
// - Lista online ainda no level confirmado enquanto há pendente é
//   atraso da lista: não é queda, não reseta epoch/claim.
// - Queda por morte só vale se a morte aconteceu DEPOIS da
//   confirmação online do level destino (timestamp posterior e
//   level da morte >= level confirmado). Morte antiga não libera.
// - Epoch do claim só muda numa queda real aceita, de forma
//   determinística (timestamp da morte), nunca por oscilação.
// - Pendente NUNCA cria claim. Claim só nasce no anúncio
//   confirmado pela lista online, atômico (first-wins).
// - Claim legado (chave v1, criada antes da fonte única, sem
//   prova de anúncio confirmado) NÃO bloqueia: a chave atual é
//   v2 e claims v1 são ignorados (log real 2026-12-18 02:15:
//   Well 736->737 pendente 02:14:45, lista confirmou 02:15:00
//   mas claim legado pulou o anúncio; Chris 706->707 idem).

export const LEVEL_FALL_CONFIRM_READINGS = 3;
export const LEVEL_FALL_CONFIRM_SPAN_MS = 30000;
export const RECENT_DEATH_FALL_WINDOW_MS = 30 * 60 * 1000;

const norm = (value) => String(value || '').trim().toLowerCase();

// Período do server save Rubinot: 10:00 America/Sao_Paulo.
// Antes das 10:00, o período é o dia anterior.
export const serverSavePeriodKey = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
  const base = new Date(Date.UTC(get('year'), get('month') - 1, get('day')));
  if (get('hour') < 10) base.setUTCDate(base.getUTCDate() - 1);
  return base.toISOString().slice(0, 10);
};

// v2: claims v1 (sem o prefixo de versão) foram criados por
// versões em que a character API anunciava/claimava sem
// confirmação da lista online; não provam anúncio e não podem
// pular o primeiro level confirmado. Só claim v2 bloqueia.
export const LEVEL_CLAIM_VERSION = 2;
export const levelClaimKey = ({ name, fromLevel, toLevel, period, epoch = 'base' }) =>
  `level:v${LEVEL_CLAIM_VERSION}:${norm(name)}:${Number(fromLevel)}->${Number(toLevel)}:${period}:${epoch}`;

export const deathClaimKey = ({ name, timeIso, killer }) =>
  `death:${norm(name)}:${timeIso}:${norm(killer) || 'unknown'}`;

// Estado por personagem:
// {
//   confirmedLevel,      // último level confirmado pela lista online
//   confirmedAt,         // quando esse level foi confirmado online
//   pendingLevel,        // destino visto só na character API (ou null)
//   pendingFromLevel,
//   pendingFirstAt,
//   pendingFall,         // { level, count, firstAt } queda candidata
//   epoch,               // epoch do claim; só muda em queda real
// }
export const createLevelState = (confirmedLevel = null) => ({
  confirmedLevel: Number.isFinite(Number(confirmedLevel)) && Number(confirmedLevel) > 0
    ? Number(confirmedLevel)
    : null,
  confirmedAt: 0,
  pendingLevel: null,
  pendingFromLevel: null,
  pendingFirstAt: 0,
  pendingFall: null,
  epoch: 'base',
});

const cloneState = (state) => ({
  ...createLevelState(),
  ...(state || {}),
  pendingFall: state?.pendingFall ? { ...state.pendingFall } : null,
});

// Decide uma observação de level de qualquer fonte.
// recentDeath: { at, level } da morte confirmada mais recente.
// Retorna { action, state, fromLevel, toLevel, reason }.
// Ações: seed, announce, pending, ignore, await-fall, accept-fall.
export const decideLevelObservation = ({
  state: inputState,
  source,
  level: rawLevel,
  now = Date.now(),
  recentDeath = null,
}) => {
  const state = cloneState(inputState);
  const level = Number(rawLevel);
  if (!Number.isFinite(level) || level <= 0) {
    return { action: 'ignore', state, reason: 'level-invalido' };
  }

  const isOnlineList = source === 'lista online';

  // Sem baseline confirmado: só a lista online semeia. Character
  // API sozinha vira pendente sem baseline (nunca anuncia).
  if (!state.confirmedLevel) {
    if (isOnlineList) {
      state.confirmedLevel = level;
      state.confirmedAt = now;
      state.pendingLevel = null;
      state.pendingFromLevel = null;
      state.pendingFirstAt = 0;
      return { action: 'seed', state, toLevel: level, reason: 'lista-online' };
    }
    if (!state.pendingLevel || level > state.pendingLevel) {
      state.pendingLevel = level;
      state.pendingFirstAt = state.pendingFirstAt || now;
    }
    return { action: 'pending', state, toLevel: state.pendingLevel, reason: 'sem-baseline-online' };
  }

  const confirmedLevel = state.confirmedLevel;

  if (!isOnlineList) {
    // Character API: nunca anuncia, nunca grava, nunca rebaixa.
    if (level > confirmedLevel) {
      const isNewPending = !state.pendingLevel || level > state.pendingLevel;
      if (isNewPending) {
        state.pendingFromLevel = confirmedLevel;
        state.pendingLevel = level;
        if (!state.pendingFirstAt) state.pendingFirstAt = now;
      }
      // API adiantada cancela candidata a queda: é oscilação.
      state.pendingFall = null;
      return {
        action: 'pending',
        state,
        fromLevel: confirmedLevel,
        toLevel: state.pendingLevel,
        reason: isNewPending ? 'character-api-pendente' : 'character-api-pendente-repetido',
      };
    }
    // Menor/equal: stale. Não cancela pendente maior já visto,
    // porque só a lista online confirma ou cancela de verdade.
    return {
      action: 'ignore',
      state,
      fromLevel: confirmedLevel,
      toLevel: level,
      reason: level === confirmedLevel ? 'character-api-igual' : 'character-api-stale',
    };
  }

  // Lista online: fonte única de confirmação.
  if (level > confirmedLevel) {
    const fromLevel = confirmedLevel;
    state.confirmedLevel = level;
    state.confirmedAt = now;
    state.pendingFall = null;
    if (state.pendingLevel && state.pendingLevel <= level) {
      state.pendingLevel = null;
      state.pendingFromLevel = null;
      state.pendingFirstAt = 0;
    }
    // Epoch NÃO muda em level-up nem em oscilação.
    return {
      action: 'announce',
      state,
      fromLevel,
      toLevel: level,
      reason: 'lista-online-confirmou',
    };
  }

  if (level === confirmedLevel) {
    // Primeira confirmação online do baseline semeado do tracker:
    // marca o instante pra morte antiga não liberar queda depois.
    // Não renova confirmedAt nas repetições, senão uma morte real
    // logo após o level-up ficaria "antes" da confirmação.
    if (!state.confirmedAt) state.confirmedAt = now;
    state.pendingFall = null;
    return {
      action: 'ignore',
      state,
      fromLevel: confirmedLevel,
      toLevel: level,
      reason: state.pendingLevel
        ? 'lista-online-atrasada-pendente'
        : 'lista-online-igual',
    };
  }

  // Lista online menor que o confirmado: candidata a queda real.
  const deathAt = Number(recentDeath?.at) || 0;
  const deathLevel = Number(recentDeath?.level) || 0;
  const deathQualifies = Boolean(
    deathAt
    && state.confirmedAt
    && deathAt > state.confirmedAt
    && deathAt <= now
    && (now - deathAt) <= RECENT_DEATH_FALL_WINDOW_MS
    && deathLevel >= confirmedLevel
  );

  if (deathQualifies) {
    state.confirmedLevel = level;
    state.confirmedAt = now;
    state.pendingLevel = null;
    state.pendingFromLevel = null;
    state.pendingFirstAt = 0;
    state.pendingFall = null;
    // Determinístico: reprocessar a mesma morte gera o mesmo epoch.
    state.epoch = `queda-${deathAt}-${level}`;
    return {
      action: 'accept-fall',
      state,
      fromLevel: confirmedLevel,
      toLevel: level,
      reason: 'morte-apos-confirmacao',
    };
  }

  const pendingFall = state.pendingFall && state.pendingFall.level === level
    ? { level, count: state.pendingFall.count + 1, firstAt: state.pendingFall.firstAt }
    : { level, count: 1, firstAt: now };

  if (
    pendingFall.count >= LEVEL_FALL_CONFIRM_READINGS
    && (now - pendingFall.firstAt) >= LEVEL_FALL_CONFIRM_SPAN_MS
  ) {
    state.confirmedLevel = level;
    state.confirmedAt = now;
    state.pendingLevel = null;
    state.pendingFromLevel = null;
    state.pendingFirstAt = 0;
    state.pendingFall = null;
    state.epoch = `queda-lista-${pendingFall.firstAt}-${level}`;
    return {
      action: 'accept-fall',
      state,
      fromLevel: confirmedLevel,
      toLevel: level,
      reason: 'lista-consistente',
    };
  }

  state.pendingFall = pendingFall;
  return {
    action: 'await-fall',
    state,
    fromLevel: confirmedLevel,
    toLevel: level,
    reason: deathAt && deathAt <= state.confirmedAt
      ? 'morte-antiga-nao-libera'
      : 'aguardando-consistencia',
  };
};

// Compatibilidade: decisão isolada de queda (sem estado completo).
// Mantida pra não quebrar importadores antigos; a regra de morte
// agora exige timestamp posterior à confirmação do destino.
export const decideLevelFall = ({
  source,
  level,
  previousLevel,
  recentDeathAt = 0,
  recentDeathLevel = 0,
  confirmedAt = 0,
  now = Date.now(),
  pending = null,
}) => {
  const state = createLevelState(previousLevel);
  state.confirmedAt = confirmedAt;
  state.pendingFall = pending;
  const result = decideLevelObservation({
    state,
    source,
    level,
    now,
    recentDeath: recentDeathAt ? { at: recentDeathAt, level: recentDeathLevel } : null,
  });
  return {
    accept: result.action === 'accept-fall',
    pending: result.state.pendingFall,
    reason: result.reason,
  };
};

// Claim persistente first-wins numa coleção Mongo (driver nativo).
// Retorna true só pra quem gravou primeiro; restart não repete.
export const claimOnce = async (collection, key, data = {}) => {
  const result = await collection.updateOne(
    { _id: key },
    { $setOnInsert: { _id: key, ...data, createdAt: new Date() } },
    { upsert: true },
  );
  return Boolean(result && result.upsertedCount > 0);
};
