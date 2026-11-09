import cron from 'node-cron';
import moment from 'moment';
import { capitalize } from 'lodash';
import TibiaAPI from '../tibia';
import Characters from '../models/characters';
import Channels from '../models/channels';
import Meta, {
  updateMeta,
  getDeathsCache,
  addDeathsCache,
  removeOldDeathsCache,
  getServerSaveStatus,
  setServerSaveOffline,
  setServerSaveOnline,
  setServerSaveAnnounced,
} from '../models/meta';
import {
  upsertOnlineTracker,
  getOnlineTrackerByName,
} from '../models/online-tracker';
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
import { shouldAlertDown, shouldAlertRecovery } from '../../utils/apiHealth';
import { collectExpSnapshots } from './exp-tracker.js';


export const lastDeathKillers = new Map();
const { WORLD_NAME } = process.env;
const NEUTRAL_PAGE_SIZE = 50;
const RECENT_OFFLINE_DEATH_WINDOW_SECONDS = 180;

const tibiaAPI = new TibiaAPI({ worldName: WORLD_NAME });
let isFastTaskRunning = false;
let isSlowTaskRunning = false;
const announcedLevelUps = new Map();
let previousOnlineNames = new Set();
const recentlyOfflineMap = new Map();

const getVocationLabel = ({ vocation }) => {
  if (vocation.includes('Royal Paladin') || vocation === 'Paladin') return '🏹 [RP]';
  if (vocation.includes('Master Sorcerer') || vocation === 'Sorcerer') return '🔥 [MS]';
  if (vocation.includes('Elder Druid') || vocation === 'Druid') return '🌿 [ED]';
  if (vocation.includes('Elite Knight') || vocation === 'Knight') return '🛡️ [EK]';
  if (vocation.includes('Exalted Monk') || vocation === 'Monk') return '🥋 [EM]';
  return '❔ [UNK]';
};

const getVocationEmoji = (vocation = '') => {
  if (vocation.includes('Royal Paladin') || vocation === 'Paladin') return '🏹';
  if (vocation.includes('Master Sorcerer') || vocation === 'Sorcerer') return '🔥';
  if (vocation.includes('Elder Druid') || vocation === 'Druid') return '🌿';
  if (vocation.includes('Elite Knight') || vocation === 'Knight') return '🛡️';
  if (vocation.includes('Exalted Monk') || vocation === 'Monk') return '🥋';
  return '❔';
};

const getTypeLabel = (type = '') => {
  if (type === 'friend') return 'FRIEND';
  if (type === 'enemy') return 'ENEMY';
  if (type === 'neutral') return 'NEUTRAL';
  return String(type || 'CHAR').toUpperCase();
};

const getTypeColorTag = (type = '') => {
  if (type === 'friend') return '🟢';
  if (type === 'enemy') return '🔴';
  return '⚪';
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

  // Filtra killers (remove o próprio char se ele se matou)
  const filteredKillers = killers.filter(
    k => k && k.name && k.name.toLowerCase() !== safeName.toLowerCase()
  );

  // --- Killers do poke (máx 2) ---
  const pokeKillersBase = filteredKillers
    .slice(0, 2)
    .map(k => k.name)
    .join(', ');

  const extraCount = filteredKillers.length - 2;
  const pokeKillersText =
    extraCount > 0
      ? `${pokeKillersBase} (+${extraCount})`
      : (pokeKillersBase || killers[0]?.name || 'unknown');

  // --- Killers completos da privada ---
  const fullKillersText =
    filteredKillers.map(k => k.name).join(', ') ||
    killers[0]?.name ||
    'unknown';

  const isEnemy = type === 'enemy';
  const color = isEnemy ? 'red' : 'green';
  const tag = isEnemy ? '[ENEMY]' : '[FRIEND]';
  const emoji = isEnemy ? '💀 🔴' : '🛡️ 🟢';

  // TEXTO FIXO
  const actionText = 'Morreu para';

  // --- POKE ---
  let shortMessage = `[b][${deathAge}] [color=${color}]${tag}[/color] ${safeName} ${level}[/b] ${actionText} [b]${pokeKillersText}[/b]`;

  if (shortMessage.length > MAX_POKE_LENGTH) {
    shortMessage = shortMessage.substring(0, MAX_POKE_LENGTH - 7) + '...[/b]';
  }

  // --- PRIVADA ---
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

const buildServerSaveMessage = ({ worldName, boostedCreature, boostedBoss }) => {
  const lines = [`🟢 [B]${worldName}[/B] voltou do server save.`];
  if (boostedCreature) lines.push(`🐉 Boosted Creature: [B]${boostedCreature}[/B]`);
  if (boostedBoss) lines.push(`👹 Boosted Boss: [B]${boostedBoss}[/B]`);
  return lines.join(' ');
};

const sortDescendingByLevel = (characters = []) => [...characters].sort((a, b) => Number(b.level) - Number(a.level));

const splitByProfessions = (onlineCharacters = []) => {
  const eks = sortDescendingByLevel(onlineCharacters.filter(({ vocation }) => vocation.includes('Elite Knight') || vocation === 'Knight'));
  const ems = sortDescendingByLevel(onlineCharacters.filter(({ vocation }) => vocation.includes('Exalted Monk') || vocation === 'Monk'));
  const rps = sortDescendingByLevel(onlineCharacters.filter(({ vocation }) => vocation.includes('Royal Paladin') || vocation === 'Paladin'));
  const eds = sortDescendingByLevel(onlineCharacters.filter(({ vocation }) => vocation.includes('Elder Druid') || vocation === 'Druid'));
  const mss = sortDescendingByLevel(onlineCharacters.filter(({ vocation }) => vocation.includes('Master Sorcerer') || vocation === 'Sorcerer'));
  const nons = sortDescendingByLevel(onlineCharacters.filter(({ vocation }) => vocation === 'None'));
  return { eks, ems, rps, eds, mss, nons };
};

const chunkArray = (array = [], size = 5) => {
  const chunks = [];
  for (let i = 0; i < array.length; i += size) chunks.push(array.slice(i, i + size));
  return chunks;
};

const getInformationFromCharacters = async (characterNames = []) => {
  try {
    const uniqueCharacters = [];
    const seen = new Set();
    for (const entry of characterNames) {
      const key = `${entry.type}:${entry.characterName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueCharacters.push(entry);
    }
    const chunks = chunkArray(uniqueCharacters, 5);
    const results = [];
    for (const chunk of chunks) {
      const chunkResults = await Promise.all(chunk.map(async ({ type, characterName }) => {
        try {
          const information = await tibiaAPI.getCharacterInformation(characterName);
          if (information.kills && Array.isArray(information.kills)) {
            information.kills.forEach((death) => {
              death.type = type;
              death.characterName = characterName;
            });
          }
          return { ...information, monitoredType: type, monitoredCharacterName: characterName };
        } catch (error) {
          return undefined;
        }
      }));
      results.push(...chunkResults);
    }
    return results;
  } catch (error) {
    throw error;
  }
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

const buildCharacterDescription = async ({ name, vocation, level }, isNeutral = false) => {
  if (isNeutral) {
    return `${getVocationLabel({ vocation })} - ${level} - ${name}\n`;
  }

  const tracker = await getOnlineTrackerByName(name);
  const monthlyTracker = await getMonthlyLevelTrackerByName(name);
  const onlineDuration = tracker?.firstSeenOnline ? formatOnlineDuration(tracker.firstSeenOnline) : '0m';
  const monthlyDiff = monthlyTracker ? formatMonthlyLevelDiff(monthlyTracker.startLevel, level) : '+0';

  // Exp do dia anterior (só aparece se tiver dados)
  const expData = global.dailyExpCache?.[name.toLowerCase()];
  const expLabel = expData ? formatExpDiff(expData.expDiff) : '';

  return `${getVocationLabel({ vocation })} - ${level} [${monthlyDiff}] - ${name} - ${onlineDuration}${expLabel}\n`;
};

const appendProfessionBlock = async (title, list = [], description = '', isNeutral = false) => {
  if (!list.length) return description;
  let nextDescription = `${description}\n[b]${title} (${list.length})[/b]\n`;
  for (const character of list) nextDescription += await buildCharacterDescription(character, isNeutral);
  return nextDescription;
};

const generateDescription = async (data = {}, isNeutral = false) => {
  const { online = [], dbCharacters = [] } = data;
  const { eks, ems, rps, eds, mss, nons } = splitByProfessions(online);
    let description = `[b][color=#00AAFF]Online ${online.length}/${dbCharacters.length}[/color][/b]\n`;
  description += `[size=8][color=#666666]Exp ganha/perdida no dia anterior. (Top 1000 de experiência)[/color][/size]\n`;
  description = await appendProfessionBlock('🛡️ Elite Knights', eks, description, isNeutral);
  description = await appendProfessionBlock('🥋 Exalted Monks', ems, description, isNeutral);
  description = await appendProfessionBlock('🏹 Royal Paladins', rps, description, isNeutral);
  description = await appendProfessionBlock('🌿 Elder Druids', eds, description, isNeutral);
  description = await appendProfessionBlock('🔥 Master Sorcerers', mss, description, isNeutral);
  description = await appendProfessionBlock('❔ No Vocation', nons, description, isNeutral);
  return { online, description, dbCharacters };
};

const getOnlineCharacters = (onlineCharacters = [], dbCharacters = []) => {
  const online = [];
  onlineCharacters.forEach((onlineCharacter) => {
    dbCharacters.forEach(({ characterName }) => {
      if (characterName === onlineCharacter.name) online.push(onlineCharacter);
    });
  });
  return { online, dbCharacters };
};

const getAutomaticNeutralCharacters = (onlineCharacters = [], friendCharacters = [], enemyCharacters = []) => {
  const friendNames = new Set(friendCharacters.map(({ characterName }) => characterName));
  const enemyNames = new Set(enemyCharacters.map(({ characterName }) => characterName));
  const neutralOnline = onlineCharacters.filter(({ name }) => !friendNames.has(name) && !enemyNames.has(name));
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

const getRecentlyOfflineCharacters = (characters = []) => {
  const recentlyOffline = [];
  for (const character of characters) {
    const { type, characterName } = character;
    if (recentlyOfflineMap.has(characterName)) recentlyOffline.push({ type, characterName });
  }
  return recentlyOffline;
};

/* -------------------
Progress LevelUP
--------------------- */

const processLevelUps = async (playersOnline = [], friendCharacters = [], teamspeak) => {
  const friendNames = new Set(friendCharacters.map(({ characterName }) => characterName));

  for (const player of playersOnline) {
    if (!friendNames.has(player.name)) continue;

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

    // Se mudou de level (pra cima ou pra baixo), atualiza o grupo do TS imediatamente
    if (levelChanged) {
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

      await sendMassPrivateMessage(teamspeak, message);
      announcedLevelUps.set(name, currentLevel);
    }

    await setLevelTrackerLevel({ name, level: currentLevel });
  }
};

/* -------------------
  DEATH CACHE
  ------------------ */

const getDeathCacheKey = ({ characterName, time }) => `${characterName}::${time}`;

const getNotPokedKills = async (kills = []) => {
  try {
    const deathsCache = await getDeathsCache();
    const cachedKeys = new Set(
      deathsCache.map(({ characterName, time }) =>
        getDeathCacheKey({ characterName, time })
      )
    );

    const killsToPoke = [];

    for (const death of kills) {
      const { type, level, killers = [], time, characterName } = death;

      if (type !== 'friend' && type !== 'enemy') continue;

      const cacheKey = getDeathCacheKey({ characterName, time });
      if (cachedKeys.has(cacheKey)) continue;

      /* =========================
         NOVO: SALVAR NO MONGO
      ========================= */

      try {
        await WarEvent.create({
          characterName,
          type,
          level,
          killers: killers.map(k => ({
            name: k.name,
            isPlayer: k.player ?? true
          })),
          time: new Date(time)
        });
      } catch (err) {
        console.error('[WAR] Erro salvando WarEvent:', err.message);
      }

      /* ========================= */

      killsToPoke.push(
        formatDeathMessage({
          type,
          characterName,
          level,
          killers,
          time
        })
      );

      await addDeathsCache({ characterName, time });
    }

    return killsToPoke;

  } catch (error) {
    throw error;
  }
};

const deleteOrphanNeutralPageChannelsFromTs = async (teamspeak) => {
  try {
    const tsChannels = await teamspeak.channelList();
    const dbNeutralPages = await Channels.find({ type: { $regex: /^neutral-page-/ } });
    const validDbCids = new Set(dbNeutralPages.map(({ cid }) => Number(cid)));

    const orphanNeutralPageChannels = tsChannels.filter(({ propcache = {} }) => {
      const channelName = String(propcache.channel_name || '');
      const cid = Number(propcache.cid || 0);
      const isNeutralPageName =
        channelName.startsWith('[cspacer]Neutrals Page ') ||
        channelName.startsWith('Neutrals Page ');

      if (!isNeutralPageName) return false;
      return !validDbCids.has(cid);
    });

    for (const orphanChannel of orphanNeutralPageChannels) {
      try {
        const orphanCid = String(orphanChannel.propcache?.cid || '');
        const orphanName = String(orphanChannel.propcache?.channel_name || '');

        console.log(`[NEUTRAL CLEANUP] Apagando canal órfão: ${orphanName} (cid=${orphanCid})`);

        await teamspeak.channelDelete(orphanCid, 1);

        console.log(`[NEUTRAL CLEANUP] Removido com sucesso: ${orphanName}`);
      } catch (error) {
        console.error('[NEUTRAL CLEANUP ERROR]', error.message || error);
      }
    }
  } catch (error) {
    console.error('Erro limpando canais órfãos de neutral page:', error);
  }
};



const processServerSaveStatus = async (teamspeak) => {
  try {
    const worldOverview = await tibiaAPI.getWorldOverview();
    const serverSaveStatus = await getServerSaveStatus();
    const onlineCount = Number(worldOverview.onlineCount || 0);
    if (onlineCount <= 0) {
      if (!serverSaveStatus?.isOffline) {
        console.log('[SERVERSAVE] Mundo aparenta estar offline.');
        await setServerSaveOffline();
      }
      return;
    }
    if (serverSaveStatus?.isOffline) {
      const message = buildServerSaveMessage({
        worldName: worldOverview.name || WORLD_NAME,
        boostedCreature: worldOverview.boostedCreature,
        boostedBoss: worldOverview.boostedBoss,
      });
      console.log(`[SERVERSAVE] Mundo voltou. Mensagem: ${message}`);
      await sendMassPrivateMessage(teamspeak, message);
      await setServerSaveOnline();
      await setServerSaveAnnounced();
      const { updateDailyInfoChannel } = await import('./daily-info');
      await updateDailyInfoChannel(teamspeak);

      // Coleta de exp diária (após SS)
      await collectExpSnapshots();
    }
  } catch (error) {
    console.error('[SERVERSAVE] Erro processando status do server save:', error);
  }
};

export const startTasks = (teamspeak) => {
  const fastTask = cron.schedule('0-59/5 * * * * *', async () => {
    if (isFastTaskRunning) {
      console.log('[CRON] fastTask ainda em execução. Pulando esta rodada.');
      return;
    }

    isFastTaskRunning = true;

    try {
      const enemyCharacters = await Characters.find({ type: 'enemy' });
      const friendCharacters = await Characters.find({ type: 'friend' });

      const monitoredCharacters = [
        ...enemyCharacters.map(({ type, characterName }) => ({ type, characterName })),
        ...friendCharacters.map(({ type, characterName }) => ({ type, characterName })),
      ];

      let playersOnline = [];
try {
  playersOnline = await tibiaAPI.getWorldOnline();
} catch (e) {
  console.error('[API] getWorldOnline falhou:', e.message);
}
      const onlinePlayerNames = new Set(playersOnline.map(({ name }) => name));

      /* =========================
         FOCO - BANCO (LOGIN)
      ========================= */

      if (!global.focusOnlineState) {
        global.focusOnlineState = false;
      }

      const focusCharacter = await Characters.findOne({ isFocus: true });

      if (focusCharacter) {
        const focusName = focusCharacter.characterName.toLowerCase();
        const isOnline = playersOnline.some(p => p.name.toLowerCase() === focusName);

        if (isOnline && !global.focusOnlineState) {
          global.focusOnlineState = true;
          await sendMassPoke(
            teamspeak,
            `🎯 [b]FOCO ONLINE:[/b] ${focusCharacter.characterName}`
          );
        }

        if (!isOnline) {
          global.focusOnlineState = false;
        }
      }

      updateRecentlyOfflineMap(onlinePlayerNames);

      const onlineEnemyCharacters = enemyCharacters
        .filter(({ characterName }) => onlinePlayerNames.has(characterName))
        .map(({ type, characterName }) => ({ type, characterName }));

      const onlineFriendCharacters = friendCharacters
        .filter(({ characterName }) => onlinePlayerNames.has(characterName))
        .map(({ type, characterName }) => ({ type, characterName }));

      const recentlyOfflineCharacters = getRecentlyOfflineCharacters(monitoredCharacters);

      const deathPriorityCharacters = [
        ...onlineEnemyCharacters,
        ...onlineFriendCharacters,
        ...recentlyOfflineCharacters
      ].filter(({ characterName }) => characterName);

      const allCharactersInformation = await getInformationFromCharacters(deathPriorityCharacters);

      const deathListByCharacters = [];

      if (allCharactersInformation && allCharactersInformation.length > 0) {
        allCharactersInformation.forEach((data) => {
          if (data && data.kills) deathListByCharacters.push(...data.kills);
        });
      }

      console.log(`[DEATH] Characters monitorados online: ${onlineEnemyCharacters.length + onlineFriendCharacters.length}`);
      console.log(`[DEATH] Characters monitorados recem-offline: ${recentlyOfflineCharacters.length}`);
      console.log(`[DEATH] Death entries recentes encontradas: ${deathListByCharacters.length}`);

      // ✅ CHARSYNC log detalhado
const enemyOnlineDetails = playersOnline.filter(p =>
  enemyCharacters.some(e => e.characterName === p.name)
);

const friendOnlineDetails = playersOnline.filter(p =>
  friendCharacters.some(f => f.characterName === p.name)
);

console.log(`[CHARSYNC] >>> Iniciando ciclo`);
console.log(`[CHARSYNC] Online no Tibia: ${playersOnline.length}`);
console.log(`[CHARSYNC] Friends online: ${friendOnlineDetails.length}`);
console.log(`[CHARSYNC] Enemys online: ${enemyOnlineDetails.length}`);

for (const p of friendOnlineDetails) {
  console.log(`[CHARSYNC] FRIEND -> ${p.name} (${p.vocation}, level ${p.level})`);
}

for (const p of enemyOnlineDetails) {
  console.log(`[CHARSYNC] ENEMY  -> ${p.name} (${p.vocation}, level ${p.level})`);
}

if (deathListByCharacters.length > 0) {
  for (const d of deathListByCharacters) {
    const killers = (d.killers || []).map(k => k.name).join(', ');
    console.log(`[CHARSYNC] ⚰ Morte: ${d.characterName} (${d.type}) por ${killers}`);
  }
}

console.log(`[CHARSYNC] <<< Ciclo finalizado`);

      const killsToPoke = await getNotPokedKills(deathListByCharacters);

      if (killsToPoke.length > 0) {
        for (const deathData of killsToPoke) {
          console.log(`[DEATH] Enviando poke: ${deathData.shortMessage}`);
          // 1. Envia o Poke (Curto + Negrito + Cor)
          await sendMassPoke(teamspeak, deathData.shortMessage);
          // 2. Envia a Mensagem Privada (Completa + Emojis)
          await sendMassPrivateMessage(teamspeak, deathData.fullMessage);
        }
      }

      /* =========================
         FOCO - MATOU FRIEND
      ========================= */

      if (focusCharacter) {
        const focusName = focusCharacter.characterName.toLowerCase();

        const matchedDeath = deathListByCharacters.find(d =>
          d.type === 'friend' &&
          d.killers?.some(k => k.name?.toLowerCase() === focusName)
        );

        if (matchedDeath) {
          await sendMassPoke(
            teamspeak,
            `🚨 [b]FOCO MATOU:[/b] ${focusCharacter.characterName} eliminou ${matchedDeath.characterName}`
          );
        }
      }

      await processLevelUps(playersOnline, friendCharacters, teamspeak);
      await syncOnlineTrackers(playersOnline);
      await syncMonthlyLevelTrackers(playersOnline);
      await syncRegistrationGroups(teamspeak);

      const enemyOnlineOfflineData = await generateDescription(getOnlineCharacters(playersOnline, enemyCharacters));
      const friendOnlineOfflineData = await generateDescription(getOnlineCharacters(playersOnline, friendCharacters));

      const channelLists = await teamspeak.channelList();
      const channelListsName = channelLists.map(({ propcache }) => propcache.channel_name);

      await updateChannel(teamspeak, 'enemy', enemyOnlineOfflineData, channelListsName);
      await updateChannel(teamspeak, 'friend', friendOnlineOfflineData, channelListsName);

      await moveAfkClients(teamspeak);
      await processServerSaveStatus(teamspeak);

      // Verifica se API se recuperou
      if (shouldAlertRecovery()) {
        await sendMassPrivateMessage(teamspeak, '✅ [b]Leitura de dados funcionando novamente.[/b]');
        console.log('[API HEALTH] Recuperação detectada. Alerta enviado.');
      }

    } catch (error) {
      console.error('[CRON] Erro na fastTask:', error);

      // Verifica se deve alertar instabilidade
      if (shouldAlertDown()) {
        await sendMassPrivateMessage(teamspeak, '⚠️ [b]Falha na comunicação com API do Tibia.[/b]');
        console.log('[API HEALTH] Alerta de instabilidade enviado.');
      }
    } finally {
      isFastTaskRunning = false;
    }

  }, { scheduled: false });

  const neutralTask = cron.schedule('0 * * * * *', async () => {
    if (isSlowTaskRunning) {
      console.log('[CRON] neutralTask ainda em execução. Pulando esta rodada.');
      return;
    }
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
      const automaticNeutralData = getAutomaticNeutralCharacters(playersOnline, friendCharacters, enemyCharacters);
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
        `❔ No Vocation: [b]${nons.length}[/b]\n`;

      const neutralSummaryData = {
        online: neutralOnline,
        dbCharacters: automaticNeutralData.dbCharacters,
        description: neutralSummaryDescription,
      };
      await updateChannel(teamspeak, 'neutral', neutralSummaryData, channelListsName);
      const neutralPages = paginateList(automaticNeutralData.online, NEUTRAL_PAGE_SIZE);
      const neutralParentChannel = await Channels.findOne({ type: 'neutral' });
      for (let i = 0; i < neutralPages.length; i += 1) {
        const page = neutralPages[i];
        const start = i * NEUTRAL_PAGE_SIZE + 1;
        const end = i * NEUTRAL_PAGE_SIZE + page.length;
        const pageData = { online: page, dbCharacters: page.map(({ name }) => ({ characterName: name, type: 'neutral-auto' })) };
        const { description } = await generateDescription(pageData, true);
        const rangeLabel = `${start}-${end}`;
        await upsertNeutralPageChannel(teamspeak, i, rangeLabel, description, neutralParentChannel);
      }
      await deleteUnusedNeutralPageChannels(teamspeak, neutralPages.map((_, index) => index));
      // await deleteOrphanNeutralPageChannelsFromTs(teamspeak);
      await syncRegistrationGroups(teamspeak);
      await updateMeta();
    } catch (error) {
      console.error('[CRON] Erro na neutralTask:', error);
    } finally {
      isSlowTaskRunning = false;
    }
  }, { scheduled: false });

  fastTask.start();
  neutralTask.start();

  // Sincronização Automática de Guildas (De hora em hora)
  cron.schedule('0 * * * *', async () => {
    console.log('[CRON] Buscando guilds para sincronização...');
    
    // Busca todas as guilds únicas que estão na sua Enemy List e Friend List
    const friendGuilds = await Characters.distinct('guildName', { type: 'friend' });
    const enemyGuilds = await Characters.distinct('guildName', { type: 'enemy' });

    // Roda a sincronização para cada uma encontrada
    for (const g of friendGuilds) { if (g) await syncGuildsTask(teamspeak, g, 'friend'); }
    for (const g of enemyGuilds) { if (g) await syncGuildsTask(teamspeak, g, 'enemy'); }
  });
  
};
