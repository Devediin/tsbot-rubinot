import cron from 'node-cron';
import moment from 'moment';
import TibiaAPI from '../tibia';
import Characters, { removeCharacter } from '../models/characters';
import Meta, {
  updateMeta,
  getDeathsCache,
  addDeathsCache,
} from '../models/meta';
import OnlineTracker, {
  upsertOnlineTracker,
  getOnlineTrackerByName,
} from '../models/online-tracker';
import { getSyncGuilds } from '../models/sync-guild.js';
import {
  ensureMonthlyLevelTracker,
  getMonthlyLevelTrackerByName,
} from '../models/monthly-level-tracker';
import {
  ensureLevelTracker,
  setLevelTrackerLevel,
} from '../models/level-tracker';
import {
  sendMassPoke,
  sendMassPrivateMessage,
} from '../../scripts/client';
import { moveAfkClients } from '../../scripts/afk';
import { syncRegistrationGroups, syncClientLevelGroupByMainCharacter } from '../../scripts/registration-groups';
import {
  updateChannel,
  upsertNeutralPageChannel,
  deleteUnusedNeutralPageChannels,
} from '../../scripts/channels';
import WarEvent from '../models/war-event';
import { syncGuildsTask } from './guild-sync.js';
import { collectExpSnapshots } from './exp-tracker.js';

export const lastDeathKillers = new Map();
const { WORLD_NAME } = process.env;
const NEUTRAL_PAGE_SIZE = 50;
const RECENT_OFFLINE_DEATH_WINDOW_SECONDS = 180;

const tibiaAPI = new TibiaAPI({ worldName: WORLD_NAME || 'Infernum' });
let isFastTaskRunning = false;
let isSlowTaskRunning = false;
let isNeutralTaskRunning = false;
const announcedLevelUps = new Map();
let previousOnlineNames = new Set();
const recentlyOfflineMap = new Map();

// --- DELETE COM CONFIRMAÇÃO TRIPLA (portado do SPK) ---
// Um char só é dado como deletado depois de 3 leituras frescas
// consecutivas de "não existe". Erro de rede/API (throw) NÃO conta:
// é "desconhecido", não "deletado". O contador zera quando o char
// reaparece. Depois de confirmado, o char é removido da lista de
// monitoramento (friend/enemy) pra nunca mais checar nem alertar.
// "Não existe" no Rubinot: a API de busca volta com player vazio
// (level 0, vocação 'None', sem last_login). Level 0 é impossível
// pra um char real (todo char nasce com level 1+), então level 0 =
// char não existe no servidor. A API NÃO devolve flag notFound
// explícita — o sinal é esse level 0, por isso a confirmação tripla
// é obrigatória: uma falha isolada da API só loga [DELETE SUSPEITO].
const DELETE_CONFIRM_COUNT = 3;
const deleteNotFoundCount = new Map();
const deletedAlertedSet = new Set();
let deleteScanCursor = 0;

const getVocationLabel = ({ vocation = '' }) => {
  if (vocation.includes('Royal Paladin') || vocation === 'Paladin') return '🏹 [RP]';
  if (vocation.includes('Master Sorcerer') || vocation === 'Sorcerer') return '🔥 [MS]';
  if (vocation.includes('Elder Druid') || vocation === 'Druid') return '🌿 [ED]';
  if (vocation.includes('Elite Knight') || vocation === 'Knight') return '🛡️ [EK]';
  if (vocation.includes('Exalted Monk') || vocation === 'Monk') return '🥋 [EM]';
  return 'FB [UNK]';
};

const getVocationEmoji = (vocation = '') => {
  if (vocation.includes('Royal Paladin') || vocation === 'Paladin') return '🏹';
  if (vocation.includes('Master Sorcerer') || vocation === 'Sorcerer') return '🔥';
  if (vocation.includes('Elder Druid') || vocation === 'Druid') return '🌿';
  if (vocation.includes('Elite Knight') || vocation === 'Knight') return '🛡️';
  if (vocation.includes('Exalted Monk') || vocation === 'Monk') return '🥋';
  return '❓';
};

const getTypeLabel = (type = '') => {
  if (type === 'friend') return 'FRIEND';
  if (type === 'enemy') return 'ENEMY';
  if (type === 'neutral') return 'NEUTRAL';
  return String(type || 'CHAR').toUpperCase();
};

const formatDeathAgeShort = (time) => {
  const deathMoment = moment(time);
  if (!deathMoment.isValid()) return 'agora';
  const diffMinutes = moment().diff(deathMoment, 'minutes');
  if (diffMinutes < 1) return 'agora';
  if (diffMinutes < 60) return `${diffMinutes}m`;
  const diffHours = moment().diff(deathMoment, 'hours');
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = moment().diff(deathMoment, 'days');
  return `${diffDays}d`;
};

const MAX_POKE_LENGTH = 95;

const formatDeathMessage = ({ type, characterName, level, killers = [], time }) => {
  const deathAge = formatDeathAgeShort(time);
  const safeName = characterName || 'Unknown';

  const filteredKillers = killers.filter(
    k => k && k.name && k.name.toLowerCase() !== safeName.toLowerCase()
  );

  const pokeKillersBase = filteredKillers
    .slice(0, 2)
    .map(k => k.name)
    .join(', ');

  const extraCount = filteredKillers.length - 2;
  const pokeKillersText =
    extraCount > 0
      ? `${pokeKillersBase} (+${extraCount})`
      : (pokeKillersBase || killers[0]?.name || 'unknown');

  const fullKillersText =
    filteredKillers.map(k => k.name).join(', ') ||
    killers[0]?.name ||
    'unknown';

  const isEnemy = type === 'enemy';
  const color = isEnemy ? 'red' : 'green';
  const tag = isEnemy ? '[ENEMY]' : '[FRIEND]';
  const emoji = isEnemy ? '💀 🔴' : '🛡️ 🟢';
  const actionText = 'Morreu para';

  let shortMessage = `[b][${deathAge}] [color=${color}]${tag}[/color] ${safeName} ${level}[/b] ${actionText} [b]${pokeKillersText}[/b]`;

  if (shortMessage.length > MAX_POKE_LENGTH) {
    shortMessage = shortMessage.substring(0, MAX_POKE_LENGTH - 7) + '...[/b]';
  }

  const fullMessage = `${emoji} [b][color=${color}]${tag}[/color][/b] [B]${safeName}[/B] (${level}) ${actionText} [b]${fullKillersText}[/b]`;

  lastDeathKillers.set(
    safeName.toLowerCase(),
    killers.map(k => k.name)
  );

  return { shortMessage, fullMessage };
};

const formatLevelMessage = ({ name, previousLevel, currentLevel, vocation, monitoredType }) => {
  const typeLabel = getTypeLabel(monitoredType);
  const emoji = getVocationEmoji(vocation);
  const levelsGained = Number(currentLevel) - Number(previousLevel);
  return `✨ 🆙 [${typeLabel}] ${emoji} [B]${name}[/B] upou de [B]${previousLevel}[/B] para [B]${currentLevel}[/B] (+${levelsGained})`;
};

const sortDescendingByLevel = (characters = []) => [...characters].sort((a, b) => Number(b.level) - Number(a.level));

const splitByProfessions = (onlineCharacters = []) => {
  const eks = sortDescendingByLevel(onlineCharacters.filter(({ vocation = '' }) => vocation.includes('Elite Knight') || vocation === 'Knight'));
  const ems = sortDescendingByLevel(onlineCharacters.filter(({ vocation = '' }) => vocation.includes('Exalted Monk') || vocation === 'Monk'));
  const rps = sortDescendingByLevel(onlineCharacters.filter(({ vocation = '' }) => vocation.includes('Royal Paladin') || vocation === 'Paladin'));
  const eds = sortDescendingByLevel(onlineCharacters.filter(({ vocation = '' }) => vocation.includes('Elder Druid') || vocation === 'Druid'));
  const mss = sortDescendingByLevel(onlineCharacters.filter(({ vocation = '' }) => vocation.includes('Master Sorcerer') || vocation === 'Sorcerer'));
  const nons = sortDescendingByLevel(onlineCharacters.filter(({ vocation = '' }) => vocation === 'None' || !vocation));
  return { eks, ems, rps, eds, mss, nons };
};

const formatOnlineDuration = (firstSeenOnline) => {
  if (!firstSeenOnline) return '0m';
  const start = moment(firstSeenOnline);
  const now = moment();
  const totalMinutes = now.diff(start, 'minutes');
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes}m`;
  return `${hours}h${minutes}m`;
};

const formatMonthlyLevelDiff = (startLevel, currentLevel) => {
  const diff = Number(currentLevel) - Number(startLevel);
  if (diff > 0) return `+${diff}`;
  if (diff < 0) return `${diff}`;
  return '+0';
};

const formatExpDiff = (expDiff) => {
  if (!expDiff && expDiff !== 0) return '';
  const isPositive = expDiff >= 0;
  const abs = Math.abs(expDiff);
  let formatted = '';

  if (abs >= 1000000) {
    formatted = (abs / 1000000).toFixed(2) + 'kk';
  } else if (abs >= 1000) {
    formatted = (abs / 1000).toFixed(1) + 'k';
  } else {
    formatted = abs + '';
  }

  const color = isPositive ? 'green' : 'red';
  const sign = isPositive ? '+' : '-';

  return ` - [color=${color}]${sign}${formatted}[/color]`;
};

// Neutro online há 12h ou mais direto (720 min) ganha a marca de
// possível bot. A sessão é medida pelo firstSeenOnline do tracker
// (a sessão atual, não a soma do dia).
const BOT_FLAG_MINUTES = 720;

const buildCharacterDescription = async ({ name, vocation, level }, isNeutral = false, trackerByName = null) => {
  if (isNeutral) {
    const tracker = trackerByName ? trackerByName.get(String(name).toLowerCase()) : null;
    const firstSeen = tracker ? tracker.firstSeenOnline : null;
    const duration = firstSeen ? formatOnlineDuration(firstSeen) : '0m';
    const totalMinutes = firstSeen ? moment().diff(moment(firstSeen), 'minutes') : 0;
    const flag = totalMinutes >= BOT_FLAG_MINUTES ? '[color=red][b]⚠ POSSÍVEL BOT[/b][/color] ' : '';
    return `${flag}${getVocationLabel({ vocation })} - ${level} - ${name} - ${duration}\n`;
  }

  const tracker = await getOnlineTrackerByName(name);
  const monthlyTracker = await getMonthlyLevelTrackerByName(name);
  const onlineDuration = tracker?.firstSeenOnline ? formatOnlineDuration(tracker.firstSeenOnline) : '0m';
  const monthlyDiff = monthlyTracker ? formatMonthlyLevelDiff(monthlyTracker.startLevel, level) : '+0';

  const expData = global.dailyExpCache?.[name.toLowerCase()];
  const expLabel = expData ? formatExpDiff(expData.expDiff) : '';

  return `${getVocationLabel({ vocation })} - ${level} [${monthlyDiff}] - ${name} - ${onlineDuration}${expLabel}\n`;
};

const appendProfessionBlock = async (title, list = [], description = '', isNeutral = false, trackerByName = null) => {
  if (!list.length) return description;
  let nextDescription = `${description}\n[b]${title} (${list.length})[/b]\n`;
  for (const character of list) nextDescription += await buildCharacterDescription(character, isNeutral, trackerByName);
  return nextDescription;
};

const generateDescription = async (data = {}, isNeutral = false, trackerByName = null) => {
  const { online = [], dbCharacters = [] } = data;
  const { eks, ems, rps, eds, mss, nons } = splitByProfessions(online);
  let description = `[b][color=#00AAFF]Online ${online.length}/${dbCharacters.length}[/color][/b]\n`;
  description += `[size=8][color=#666666]Exp ganha/perdida no dia anterior.[/color][/size]\n`;
  description = await appendProfessionBlock('🛡️ Elite Knights', eks, description, isNeutral, trackerByName);
  description = await appendProfessionBlock('🥋 Exalted Monks', ems, description, isNeutral, trackerByName);
  description = await appendProfessionBlock('🏹 Royal Paladins', rps, description, isNeutral, trackerByName);
  description = await appendProfessionBlock('🌿 Elder Druids', eds, description, isNeutral, trackerByName);
  description = await appendProfessionBlock('🔥 Master Sorcerers', mss, description, isNeutral, trackerByName);
  description = await appendProfessionBlock('❔ No Vocation', nons, description, isNeutral, trackerByName);
  return { online, description, dbCharacters };
};

const getOnlineCharacters = (onlineCharacters = [], dbCharacters = []) => {
  const online = [];
  onlineCharacters.forEach((onlineCharacter) => {
    dbCharacters.forEach(({ characterName }) => {
      if (characterName && onlineCharacter.name && characterName.toLowerCase() === onlineCharacter.name.toLowerCase()) {
        online.push(onlineCharacter);
      }
    });
  });
  return { online, dbCharacters };
};

const getAutomaticNeutralCharacters = (onlineCharacters = [], friendCharacters = [], enemyCharacters = []) => {
  const friendNames = new Set(friendCharacters.map(({ characterName }) => characterName.toLowerCase()));
  const enemyNames = new Set(enemyCharacters.map(({ characterName }) => characterName.toLowerCase()));
  const neutralOnline = onlineCharacters.filter(({ name }) => name && !friendNames.has(name.toLowerCase()) && !enemyNames.has(name.toLowerCase()));
  return { online: sortDescendingByLevel(neutralOnline), dbCharacters: neutralOnline.map(({ name }) => ({ characterName: name, type: 'neutral-auto' })) };
};

const paginateList = (items = [], pageSize = 50) => {
  const pages = [];
  for (let i = 0; i < items.length; i += pageSize) pages.push(items.slice(i, i + pageSize));
  return pages;
};

const syncOnlineTrackers = async (playersOnline = []) => {
  const onlineNames = new Set(playersOnline.map(({ name }) => name));
  for (const player of playersOnline) await upsertOnlineTracker({ name: player.name, isOnline: true });
  const trackedCharacters = await Characters.find({});
  for (const { characterName } of trackedCharacters) {
    if (!onlineNames.has(characterName)) await upsertOnlineTracker({ name: characterName, isOnline: false });
  }
};

const syncMonthlyLevelTrackers = async (playersOnline = []) => {
  for (const player of playersOnline) await ensureMonthlyLevelTracker({ name: player.name, level: player.level });
};

const updateRecentlyOfflineMap = (onlinePlayerNames = new Set()) => {
  const now = Date.now();
  for (const previousName of previousOnlineNames) {
    if (!onlinePlayerNames.has(previousName)) recentlyOfflineMap.set(previousName, now);
  }
  for (const currentName of onlinePlayerNames) {
    if (recentlyOfflineMap.has(currentName)) recentlyOfflineMap.delete(currentName);
  }
  for (const [name, timestamp] of recentlyOfflineMap.entries()) {
    if ((now - timestamp) / 1000 > RECENT_OFFLINE_DEATH_WINDOW_SECONDS) recentlyOfflineMap.delete(name);
  }
  previousOnlineNames = new Set(onlinePlayerNames);
};

const processLevelUps = async (playersOnline = [], friendCharacters = [], teamspeak) => {
  const friendNames = new Set(friendCharacters.map(({ characterName }) => characterName.toLowerCase()));

  for (const player of playersOnline) {
    if (!player.name || !friendNames.has(player.name.toLowerCase())) continue;

    const name = player.name;
    const currentLevel = Number(player.level);
    const vocation = player.vocation;
    const monitoredType = 'friend';

    const tracker = await ensureLevelTracker({ name, level: currentLevel });
    const previousLevel = Number(tracker?.lastLevel);
    const alreadyAnnouncedLevel = announcedLevelUps.get(name);

    const levelChanged =
      Number.isFinite(previousLevel) &&
      Number.isFinite(currentLevel) &&
      currentLevel !== previousLevel;

    const shouldAnnounce =
      Number.isFinite(previousLevel) &&
      Number.isFinite(currentLevel) &&
      currentLevel > previousLevel &&
      alreadyAnnouncedLevel !== currentLevel;

    if (levelChanged && teamspeak) {
      try {
        await syncClientLevelGroupByMainCharacter(teamspeak, name, currentLevel);
      } catch (error) {
        console.error('[LEVEL GROUP SYNC ERROR]', error.message || error);
      }
    }

    if (shouldAnnounce) {
      const message = formatLevelMessage({
        name,
        previousLevel,
        currentLevel,
        vocation,
        monitoredType
      });

      console.log(`[LEVEL UP] ${message}`);
      if (teamspeak) {
        await sendMassPrivateMessage(teamspeak, message);
      }
      announcedLevelUps.set(name, currentLevel);
    }

    await setLevelTrackerLevel({ name, level: currentLevel });
  }
};

const getDeathCacheKey = ({ characterName, time }) => `${characterName}::${time}`;

const processRubinotGlobalDeaths = async (teamspeak, enemyCharacters = [], friendCharacters = []) => {
  try {
    const rawDeaths = await tibiaAPI.getGlobalDeaths(1);
    const deathsCache = await getDeathsCache();
    const cachedKeys = new Set(
      deathsCache.map(({ characterName, time }) =>
        getDeathCacheKey({ characterName, time })
      )
    );

    const enemyMap = new Map(enemyCharacters.map(c => [c.characterName.toLowerCase(), c]));
    const friendMap = new Map(friendCharacters.map(c => [c.characterName.toLowerCase(), c]));

    const killsToPoke = [];

    for (const death of rawDeaths) {
      const victimName = death.victim;
      if (!victimName) continue;

      const victimLower = victimName.toLowerCase();
      const isEnemy = enemyMap.has(victimLower);
      const isFriend = friendMap.has(victimLower);

      if (!isEnemy && !isFriend) continue;

      const type = isEnemy ? 'enemy' : 'friend';
      const timestampMs = death.time ? Number(death.time) * 1000 : Date.now();
      const timeIso = new Date(timestampMs).toISOString();
      const cacheKey = getDeathCacheKey({ characterName: victimName, time: timeIso });

      if (cachedKeys.has(cacheKey)) continue;

      const killers = [];
      if (death.killed_by) {
        killers.push({ name: death.killed_by, player: Boolean(death.is_player) });
      }
      if (death.mostdamage_by && death.mostdamage_by !== death.killed_by) {
        killers.push({ name: death.mostdamage_by, player: Boolean(death.mostdamage_is_player) });
      }

      try {
        await WarEvent.create({
          characterName: victimName,
          type,
          level: death.level,
          killers: killers.map(k => ({
            name: k.name,
            isPlayer: k.player ?? true
          })),
          time: new Date(timestampMs)
        });
      } catch (err) {
        console.error('[WAR] Erro salvando WarEvent:', err.message);
      }

      const formatted = formatDeathMessage({
        type,
        characterName: victimName,
        level: death.level,
        killers,
        time: timeIso
      });

      killsToPoke.push(formatted);
      await addDeathsCache({ characterName: victimName, time: timeIso });
    }

    return killsToPoke;
  } catch (error) {
    console.error('[RUBINOT DEATH PROCESSOR ERROR]', error.message);
    return [];
  }
};

// "Não existe" = a API voltou com player vazio (level 0).
// Erro de rede/API joga exceção e é tratado fora daqui.
const isCharacterNotFound = (info) => {
  if (!info) return false;
  return Number(info.level) === 0;
};

// Checa delete em rodízio: 1 char offline por ciclo + quem já está
// com confirmação pendente (re-checado todo ciclo até confirmar 3x
// ou reaparecer). Char online nem é checado (online = existe).
// No máximo 4 verificações por ciclo pra não pesar no page lock.
const processDeleteChecks = async (teamspeak, monitoredCharacters = [], onlineNamesLower = new Set()) => {
  if (!monitoredCharacters.length) return;

  const queue = [];
  const queuedKeys = new Set();

  for (const [pendingKey, pendingCount] of deleteNotFoundCount) {
    if (pendingCount >= DELETE_CONFIRM_COUNT) continue;
    if (queuedKeys.has(pendingKey)) continue;
    const match = monitoredCharacters.find((c) => c.characterName && c.characterName.toLowerCase() === pendingKey);
    if (match) {
      queue.push(match);
      queuedKeys.add(pendingKey);
      if (queue.length >= 3) break;
    }
  }

  const offlineCharacters = monitoredCharacters.filter(
    (c) => c.characterName && !onlineNamesLower.has(c.characterName.toLowerCase()) && !queuedKeys.has(c.characterName.toLowerCase())
  );
  if (offlineCharacters.length > 0) {
    const target = offlineCharacters[deleteScanCursor % offlineCharacters.length];
    deleteScanCursor = (deleteScanCursor + 1) % offlineCharacters.length;
    if (target) queue.push(target);
  }

  for (const char of queue) {
    const charName = char.characterName;
    const charKey = charName.toLowerCase();
    const charType = char.type || 'friend';

    let info = null;
    try {
      const result = await tibiaAPI.getCharacterInformation(charName);
      info = result && result.info ? result.info : null;
    } catch (error) {
      // Erro de rede/API: "desconhecido" — não conta, não zera, não alerta.
      continue;
    }

    if (isCharacterNotFound(info)) {
      const prevCount = deleteNotFoundCount.get(charKey) || 0;
      const confirmCount = prevCount >= DELETE_CONFIRM_COUNT ? DELETE_CONFIRM_COUNT : prevCount + 1;
      deleteNotFoundCount.set(charKey, confirmCount);

      // 1 ou 2 leituras: pode ser falha isolada da API — só loga e
      // espera a próxima leitura. NUNCA alerta aqui.
      if (confirmCount < DELETE_CONFIRM_COUNT) {
        console.log(`[DELETE SUSPEITO] ${charName} não encontrado no Rubinot (${confirmCount}/${DELETE_CONFIRM_COUNT}) — aguardando confirmação, sem alerta.`);
        continue;
      }

      if (deletedAlertedSet.has(charKey)) continue;
      deletedAlertedSet.add(charKey);

      const tag = charType === 'enemy' ? 'ENEMY' : 'FRIEND';
      const pokeMsg = `⚠️ [DELETE] [${tag}] ${charName} nao existe mais no Rubinot!`.substring(0, 100);
      const pmMsg = `[color=#FF0000]━━━━━━━━━━━━━━━━━━━━━━━━━━━━[/color]\n⚠️ [b][color=#FF0000]ALERTA DE DELETE / RENAME[/color][/b]\n[color=#FF0000]━━━━━━━━━━━━━━━━━━━━━━━━━━━━[/color]\nO personagem [b]${charName}[/b] ([b]${tag}[/b]) não foi encontrado no Rubinot!\nStatus: [b][color=#FF0000]DELETADO OU MUDOU DE NOME[/color][/b]\n[color=#FF0000]━━━━━━━━━━━━━━━━━━━━━━━━━━━━[/color]`;

      console.log(`[DELETE DETECTADO] 🚨 ${charName} (${tag}) sumiu do Rubinot!`);
      if (teamspeak) {
        await sendMassPoke(teamspeak, pokeMsg);
        await sendMassPrivateMessage(teamspeak, pmMsg);
      }

      // Delete confirmado (3x): tira da lista de monitoramento pra
      // nunca mais checar nem alertar de novo.
      try {
        const removed = await removeCharacter({ characterName: charName, type: charType });
        if (removed && removed.removed) {
          console.log(`[DELETE REMOVIDO] ${charName} (${tag}) removido da lista de monitoramento.`);
        } else {
          console.log(`[DELETE REMOVIDO] ${charName} (${tag}) não estava mais na lista (já removido).`);
        }
        deleteNotFoundCount.delete(charKey);
        deletedAlertedSet.delete(charKey);
      } catch (error) {
        console.log(`[DELETE REMOVIDO] Falha ao remover ${charName} da lista: ${error.message} — fica na lista, sem novo alerta nesta execução.`);
      }
    } else {
      // Char existe: zera o contador (reapareceu) e limpa o alerta.
      if (deleteNotFoundCount.has(charKey) || deletedAlertedSet.has(charKey)) {
        deleteNotFoundCount.delete(charKey);
        deletedAlertedSet.delete(charKey);
      }
    }
  }
};

export const startTasks = (teamspeak) => {
  // Coleta inicial dos dados de EXP ao ligar o bot
  collectExpSnapshots();

  // TAREFA RÁPIDA (PRIORIDADE MÁXIMA): a cada 5 segundos.
  // SÓ morte e level-up — nada mais. Todo o resto (canais, grupos,
  // trackers, foco, AFK, delete) foi pra slowTask de 30s, pra um
  // ciclo pesado nunca pular/atrasar a detecção.
  // A morte roda ANTES do getWorldOnline: o scrape da lista online
  // leva segundos e usa o mesmo page lock da API de mortes, então
  // buscar online primeiro atrasava o poke de morte à toa.
  const fastTask = cron.schedule('*/5 * * * * *', async () => {
    if (isFastTaskRunning) return;
    isFastTaskRunning = true;

    try {
      const enemyCharacters = await Characters.find({ type: 'enemy' });
      const friendCharacters = await Characters.find({ type: 'friend' });

      const killsToPoke = await processRubinotGlobalDeaths(teamspeak, enemyCharacters, friendCharacters);

      if (killsToPoke.length > 0) {
        for (const deathData of killsToPoke) {
          console.log(`[DEATH] ${deathData.shortMessage}`);
          if (teamspeak) {
            await sendMassPoke(teamspeak, deathData.shortMessage);
            await sendMassPrivateMessage(teamspeak, deathData.fullMessage);
          }
        }
      }

      let playersOnline = [];
      try {
        playersOnline = await tibiaAPI.getWorldOnline();
      } catch (e) {
        console.error('[API] getWorldOnline falhou:', e.message);
      }

      await processLevelUps(playersOnline, friendCharacters, teamspeak);
    } catch (error) {
      console.error('[CRON] Erro na fastTask:', error);
    } finally {
      isFastTaskRunning = false;
    }

  }, { scheduled: false });

  // TAREFA LENTA: a cada 30 segundos.
  // Tudo que NÃO é morte/level-up: foco, trackers, delete, sync de
  // grupos de registro, canais Friends/Enemies e mover AFK. Busca a
  // lista online por conta própria (cache de 5s da API ajuda quando
  // coincide com um ciclo da fastTask).
  // O delete fica AQUI, não na fastTask: cada checagem são 2 chamadas
  // de API no mesmo page lock da morte/level, e até 4 checagens por
  // ciclo segurando a fastTask atrasaria a detecção — que é a
  // prioridade. Delete não é urgente: a confirmação tripla continua
  // igual (3 leituras frescas), só leva ~60-90s em vez de ~20-30s.
  const slowTask = cron.schedule('*/30 * * * * *', async () => {
    if (isSlowTaskRunning) return;
    isSlowTaskRunning = true;

    try {
      const enemyCharacters = await Characters.find({ type: 'enemy' });
      const friendCharacters = await Characters.find({ type: 'friend' });

      let playersOnline = [];
      try {
        playersOnline = await tibiaAPI.getWorldOnline();
      } catch (e) {
        console.error('[API] getWorldOnline falhou:', e.message);
      }

      const onlinePlayerNames = new Set(playersOnline.map(({ name }) => name));

      if (!global.focusOnlineState) global.focusOnlineState = false;
      const focusCharacter = await Characters.findOne({ isFocus: true });

      if (focusCharacter) {
        const focusName = focusCharacter.characterName.toLowerCase();
        const isOnline = playersOnline.some(p => p.name && p.name.toLowerCase() === focusName);

        if (isOnline && !global.focusOnlineState) {
          global.focusOnlineState = true;
          if (teamspeak) {
            await sendMassPoke(teamspeak, `🎯 [b]FOCO ONLINE:[/b] ${focusCharacter.characterName}`);
          }
        }
        if (!isOnline) global.focusOnlineState = false;
      }

      updateRecentlyOfflineMap(onlinePlayerNames);

      await syncOnlineTrackers(playersOnline);
      await syncMonthlyLevelTrackers(playersOnline);

      // Delete: checa em rodízio 1 char offline por ciclo + pendentes.
      const onlineNamesLower = new Set([...onlinePlayerNames].map((n) => String(n).toLowerCase()));
      await processDeleteChecks(teamspeak, [...friendCharacters, ...enemyCharacters], onlineNamesLower);

      if (teamspeak) {
        await syncRegistrationGroups(teamspeak);

        const enemyOnlineOfflineData = await generateDescription(getOnlineCharacters(playersOnline, enemyCharacters));
        const friendOnlineOfflineData = await generateDescription(getOnlineCharacters(playersOnline, friendCharacters));

        const channelLists = await teamspeak.channelList();
        const channelListsName = channelLists.map(({ propcache }) => propcache.channel_name);

        await updateChannel(teamspeak, 'enemy', enemyOnlineOfflineData, channelListsName);
        await updateChannel(teamspeak, 'friend', friendOnlineOfflineData, channelListsName);

        await moveAfkClients(teamspeak);
      }

    } catch (error) {
      console.error('[CRON] Erro na slowTask:', error);
    } finally {
      isSlowTaskRunning = false;
    }

  }, { scheduled: false });

  // Atualização de neutros, extraída do cron: roda 1x na inicialização
  // e depois a cada 10 min. O cron sozinho só roda nos marcos
  // :00/:10/:20/etc — sem essa chamada o bot ligava com os neutros
  // velhos até o próximo marco.
  const runNeutralUpdate = async (teamspeak) => {
    if (isNeutralTaskRunning) return;
    isNeutralTaskRunning = true;
    try {
      const enemyCharacters = await Characters.find({ type: 'enemy' });
      const friendCharacters = await Characters.find({ type: 'friend' });
      let playersOnline = [];
      try {
        playersOnline = await tibiaAPI.getWorldOnline();
      } catch (e) {
        console.error('[API] getWorldOnline falhou:', e.message);
      }

      const automaticNeutralData = getAutomaticNeutralCharacters(playersOnline, friendCharacters, enemyCharacters);

      if (teamspeak) {
        const channelLists = await teamspeak.channelList();
        const channelListsName = channelLists.map(({ propcache }) => propcache.channel_name);
        const neutralOnline = automaticNeutralData.online;
        const { eks, ems, rps, eds, mss, nons } = splitByProfessions(neutralOnline);

        const neutralSummaryDescription = `[b][color=#00AAFF]Online ${neutralOnline.length}/${automaticNeutralData.dbCharacters.length}[/color][/b]\n\n` +
          `🛡️ Elite Knights: [b]${eks.length}[/b]\n` +
          `🥋 Exalted Monks: [b]${ems.length}[/b]\n` +
          `🏹 Royal Paladins: [b]${rps.length}[/b]\n` +
          `🌿 Elder Druids: [b]${eds.length}[/b]\n` +
          `🔥 Master Sorcerers: [b]${mss.length}[/b]\n` +
          `PB No Vocation: [b]${nons.length}[/b]\n`;

        const neutralSummaryData = {
          online: neutralOnline,
          dbCharacters: automaticNeutralData.dbCharacters,
          description: neutralSummaryDescription,
        };
        await updateChannel(teamspeak, 'neutral', neutralSummaryData, channelListsName);
        const neutralPages = paginateList(automaticNeutralData.online, NEUTRAL_PAGE_SIZE);

        for (let i = 0; i < neutralPages.length; i += 1) {
          const page = neutralPages[i];
          const start = i * NEUTRAL_PAGE_SIZE + 1;
          const end = i * NEUTRAL_PAGE_SIZE + page.length;
          const pageData = { online: page, dbCharacters: page.map(({ name }) => ({ characterName: name, type: 'neutral-auto' })) };
          // Trackers da página numa única query (pra flag de possível bot
          // de 12h e o tempo online — sem 1 query por neutro).
          let trackerByName = null;
          try {
            const names = page.map(({ name }) => String(name));
            const trackers = await OnlineTracker.find({ name: { $in: names } }).lean();
            trackerByName = new Map((trackers || []).map((t) => [String(t.name).toLowerCase(), t]));
          } catch (_) {}
          const { description } = await generateDescription(pageData, true, trackerByName);
          const rangeLabel = `${start}-${end}`;
          await upsertNeutralPageChannel(teamspeak, i, rangeLabel, description);
        }
        await deleteUnusedNeutralPageChannels(teamspeak, neutralPages.map((_, index) => index));
      }
      await updateMeta();
    } catch (error) {
      console.error('[CRON] Erro na neutralTask:', error);
    } finally {
      isNeutralTaskRunning = false;
    }
  };

  // TAREFA LENTA (BAIXA PRIORIDADE): A cada 10 minutos
  // Atualiza as páginas e canais de Neutros ("inglês ver") sem travar o TS3
  const neutralTask = cron.schedule('0 */10 * * * *', () => runNeutralUpdate(teamspeak), { scheduled: false });

  fastTask.start();
  slowTask.start();
  neutralTask.start();
  // Neutros de imediato na inicialização (não espera o próximo marco :10).
  runNeutralUpdate(teamspeak);

  // Cron de sincronização de Guildas (a cada 1 hora)
  cron.schedule('0 * * * *', async () => {
    if (!teamspeak) return;
    console.log('[CRON] Buscando guilds para sincronização Rubinot...');
    // Lê SÓ o registro sync_guilds (não o guildName dos personagens).
    // Uma guild real que aparece no cadastro de um amigo NUNCA vira alvo
    // do sync por acidente — só entra no registro quem foi adicionado
    // por guild (!addFriendsByGuild / !addEnemysByGuild).
    const friendGuilds = await getSyncGuilds('friend');
    const enemyGuilds = await getSyncGuilds('enemy');

    for (const g of friendGuilds) { if (g) await syncGuildsTask(teamspeak, g, 'friend'); }
    for (const g of enemyGuilds) { if (g) await syncGuildsTask(teamspeak, g, 'enemy'); }
  });

  // Cron diário pós Server Save do Rubinot (10:05 BRT) para atualizar EXP ganha/perdida
  cron.schedule('5 10 * * *', async () => {
    console.log('[CRON] Coletando snapshots diários de EXP pós Server Save...');
    await collectExpSnapshots();
  });
};
