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
import { protectListChannels } from '../../scripts/auto-registro.js';
import {
  updateChannel,
  upsertNeutralPageChannel,
  deleteUnusedNeutralPageChannels,
} from '../../scripts/channels';
import WarEvent from '../models/war-event';
import { syncGuildsTask } from './guild-sync.js';
import { collectExpSnapshots } from './exp-tracker.js';
import { ensureListChannel, getDescriptionClassification, splitFriendsByMakers } from '../../utils/listChannels.js';

export const lastDeathKillers = new Map();
const { WORLD_NAME } = process.env;
const NEUTRAL_PAGE_SIZE = 50;
const RECENT_OFFLINE_DEATH_WINDOW_SECONDS = 180;

const tibiaAPI = new TibiaAPI({ worldName: WORLD_NAME || 'Infernum' });
let isFastTaskRunning = false;
let isSlowTaskRunning = false;
let isNeutralTaskRunning = false;
const announcedLevelUps = new Map();

// --- LEVEL-UP RÁPIDO VIA CONSULTA INDIVIDUAL ---
// A lista online (/api/worlds/<mundo>) só refresca a cada ~2min no
// servidor do Rubinot (2 medições reais: anúncio 2m17s depois do
// level, idêntico). O bot já checa a cada 5s — quem atrasa é a
// fonte. A busca individual (/api/characters/search) pode ser mais
// fresca; é o teste. Pra não disparar o Cloudflare, o polling é
// gentil: rodízio de no máximo 4 monitorados online por ciclo de
// 5s, chamadas sequenciais pelo pageLock existente (sem rajada).
// Com poucos online, todos são checados a cada ciclo (5s); com
// muitos, cada um a cada ~ceil(N/4)*5s (ex: 20 online -> ~25s).
// Teto de tempo: nenhuma consulta de level começa depois de 3,5s
// de ciclo, pra fastTask não estourar os 5s e pular ciclo de morte.
const LEVEL_CHECK_MAX_PER_CYCLE = 4;
const LEVEL_CHECK_TIME_BUDGET_MS = 3500;
const LEVEL_FRESH_WINDOW_MS = 180000;
let levelCheckCursor = 0;
let levelCheckBudgetLogAt = 0;
// Último level visto pela consulta individual (fonte fresca), por
// nome em minúsculas. Serve pra lista online defasada NÃO desfazer
// um level-up já anunciado: se a lista ainda mostra o level velho,
// ela é ignorada enquanto a leitura fresca for recente.
const freshCharacterLevels = new Map();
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
  if (type === 'enemy') return 'HUNTED';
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

  const isHunted = type === 'enemy';
  const color = isHunted ? 'red' : 'green';
  const tag = isHunted ? '[HUNTED]' : '[FRIEND]';
  const emoji = isHunted ? '💀 🔴' : '🛡️ 🟢';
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


// --- TEMPO ONLINE RESETA NO SERVER SAVE (10:00 America/Sao_Paulo) ---
// O Rubinot desconecta todo mundo no server save. Sessão que começou
// antes das 10:00 NÃO pode atravessar: quem continua online depois
// conta a partir das 10:00, nunca da sessão anterior. Isso vale na
// exibição (cap defensivo) e na persistência (syncOnlineTrackers
// corrige o firstSeenOnline gravado). Restart do bot não inventa
// tempo: firstSeenOnline persistido depois das 10:00 é mantido;
// anterior às 10:00 é limitado às 10:00.
const SERVER_SAVE_HOUR_SP = 10;

const getServerSaveStart = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  // Horário de parede em SP tratado como UTC só pra medir o offset.
  const wallAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  const offsetMs = wallAsUtc - Math.floor(now.getTime() / 1000) * 1000;
  let saveWall = Date.UTC(get('year'), get('month') - 1, get('day'), SERVER_SAVE_HOUR_SP, 0, 0);
  if (wallAsUtc < saveWall) saveWall -= 24 * 60 * 60 * 1000;
  return new Date(saveWall - offsetMs);
};

const getEffectiveOnlineStart = (firstSeenOnline, now = new Date()) => {
  if (!firstSeenOnline) return null;
  const firstSeen = new Date(firstSeenOnline);
  if (Number.isNaN(firstSeen.getTime())) return null;
  const saveStart = getServerSaveStart(now);
  const effective = firstSeen > saveStart ? firstSeen : saveStart;
  return effective > now ? now : effective;
};

const getOnlineMinutes = (firstSeenOnline, now = new Date()) => {
  const start = getEffectiveOnlineStart(firstSeenOnline, now);
  if (!start) return 0;
  return Math.max(0, Math.floor((now.getTime() - start.getTime()) / 60000));
};

const formatOnlineDuration = (firstSeenOnline) => {
  const totalMinutes = getOnlineMinutes(firstSeenOnline);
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

// EXP curta igual o Edson pediu: 5.633.455.817 -> 5,6kkk;
// 12.500.000 -> 12,5kk; 1.500 -> 1,5k. Uma casa decimal com
// vírgula, sem ",0" sobrando.
const formatExpShort = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0';
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs < 1000) return sign + String(Math.round(abs));
  const divisor = abs >= 1000000000 ? 1000000000 : abs >= 1000000 ? 1000000 : 1000;
  const suffix = divisor === 1000000000 ? 'kkk' : divisor === 1000000 ? 'kk' : 'k';
  const scaled = (abs / divisor).toFixed(1).replace('.', ',').replace(',0', '');
  return sign + scaled + suffix;
};

const formatExpDiff = (expDiff) => {
  if (!expDiff && expDiff !== 0) return '';
  const isPositive = expDiff >= 0;
  const color = isPositive ? 'green' : 'red';
  const sign = isPositive ? '+' : '';
  return ` - [color=${color}]${sign}${formatExpShort(expDiff)}[/color]`;
};

// Rank e experiência total vêm do cache que o EXP tracker já monta
// a partir dos highscores (snapshot diário pós server save). Assim
// os canais Friends/Friends Makers/Hunteds ganham a informação sem nenhuma
// requisição nova: nada de consultar cada personagem a cada 30s
// nem aumentar a pressão no Cloudflare. Personagem fora do snapshot
// (ex.: fora das páginas coletadas) simplesmente não mostra o trecho.
const formatExperienceTotal = (experience) => {
  const value = Number(experience);
  if (!Number.isFinite(value) || value <= 0) return '';
  return formatExpShort(value);
};

const formatRankExperienceLabel = (expData) => {
  if (!expData) return '';

  const parts = [];
  const rank = Number(expData.rank);
  if (Number.isFinite(rank) && rank > 0) parts.push(`Rank #${Math.round(rank)}`);

  const experience = formatExperienceTotal(expData.experience);
  if (experience) parts.push(`Exp ${experience}`);

  return parts.length ? ` - ${parts.join(' - ')}` : '';
};

// Neutro online há 8h ou mais direto (480 min, igual SPK) ganha a marca de
// possível bot. A sessão é medida pelo firstSeenOnline do tracker
// (a sessão atual, não a soma do dia).
const BOT_FLAG_MINUTES = 480;

const buildCharacterDescription = async ({ name, vocation, level }, isNeutral = false, trackerByName = null) => {
  if (isNeutral) {
    const tracker = trackerByName ? trackerByName.get(String(name).toLowerCase()) : null;
    const firstSeen = tracker ? tracker.firstSeenOnline : null;
    const duration = firstSeen ? formatOnlineDuration(firstSeen) : '0m';
    const totalMinutes = getOnlineMinutes(firstSeen);
    const flag = totalMinutes >= BOT_FLAG_MINUTES ? '[color=red][b]⚠ POSSÍVEL BOT[/b][/color] ' : '';
    return `${flag}${getVocationLabel({ vocation })} - ${level} - ${name} - ${duration}\n`;
  }

  const tracker = await getOnlineTrackerByName(name);
  const monthlyTracker = await getMonthlyLevelTrackerByName(name);
  const onlineDuration = tracker?.firstSeenOnline ? formatOnlineDuration(tracker.firstSeenOnline) : '0m';
  const monthlyDiff = monthlyTracker ? formatMonthlyLevelDiff(monthlyTracker.startLevel, level) : '+0';

  const expData = global.dailyExpCache?.[name.toLowerCase()];
  const rankExperienceLabel = formatRankExperienceLabel(expData);
  const expLabel = expData ? formatExpDiff(expData.expDiff) : '';

  return `${getVocationLabel({ vocation })} - ${level} [${monthlyDiff}] - ${name}${rankExperienceLabel} - ${onlineDuration}${expLabel}\n`;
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
  if (!isNeutral) {
    description += `[size=8][color=#666666]Rank/exp total do snapshot diário; último valor é a exp ganha/perdida no dia anterior.[/color][/size]\n`;
  }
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

// Cura única dos firstSeenOnline corrompidos (ver syncOnlineTrackers).
let staleTrackersHealed = false;

const syncOnlineTrackers = async (playersOnline = []) => {
  const onlineNames = new Set(playersOnline.map(({ name }) => name));
  for (const player of playersOnline) await upsertOnlineTracker({ name: player.name, isOnline: true });
  const trackedCharacters = await Characters.find({});
  for (const { characterName } of trackedCharacters) {
    if (!onlineNames.has(characterName)) await upsertOnlineTracker({ name: characterName, isOnline: false });
  }

  // BUG (700h): só os monitorados (friends/enemies) eram marcados
  // offline — o loop acima lê `characters`. Neutro que saía do jogo
  // ficava com isOnline: true e o firstSeenOnline da primeira vez que
  // apareceu, pra sempre (com o bot parado ~1 mês, chegou a 700h e
  // praticamente todo neutro virou "possível bot"). Agora todo tracker
  // online que não está na lista do mundo vira offline e zera o
  // firstSeenOnline — quando voltar, a sessão recomeça do zero. Só
  // roda quando a lista veio com gente (se a API falhar e vier vazia,
  // não apaga a sessão de ninguém). Mesmo conserto do SPK.
  if (playersOnline.length > 0) {
    const now = new Date();
    await OnlineTracker.updateMany(
      { name: { $nin: [...onlineNames] }, isOnline: true },
      { $set: { isOnline: false, firstSeenOnline: null, lastSeenOnline: now } }
    );

    // Cap do server save: quem está online agora mas com
    // firstSeenOnline anterior às 10:00 (sessão atravessou o save,
    // lista da API ficou velha durante a queda, ou bot reiniciou)
    // tem o início corrigido pras 10:00 no banco. Quem entrou
    // depois das 10:00 mantém o horário real. Roda todo ciclo;
    // depois da correção não casa mais ninguém até o próximo save.
    try {
      const saveStart = getServerSaveStart(now);
      const capped = await OnlineTracker.updateMany(
        { name: { $in: [...onlineNames] }, isOnline: true, firstSeenOnline: { $lt: saveStart } },
        { $set: { firstSeenOnline: saveStart } }
      );
      const cappedCount = capped && typeof capped.modifiedCount === 'number' ? capped.modifiedCount : 0;
      if (cappedCount > 0) {
        console.log(`[TEMPO ONLINE] ${cappedCount} sessão(ões) anterior(es) ao server save limitada(s) às 10:00 (America/Sao_Paulo) — tempo online não atravessa o save.`);
      }
    } catch (capErr) {
      console.error('[TEMPO ONLINE] Erro limitando sessões ao server save:', capErr.message || capErr);
    }

    // Cura única dos firstSeenOnline corrompidos: neutro online agora
    // pode ter firstSeenOnline de semanas atrás (nunca foi marcado
    // offline). Como o server save desconecta todo mundo 1x por dia,
    // nenhuma sessão legítima passa de 24h — firstSeenOnline mais
    // velho que isso é dado corrompido e recomeça agora. Roda 1x por
    // boot; depois a varredura acima mantém tudo certo e a flag de
    // possível bot (12h de sessão contínua) volta a ser confiável.
    if (!staleTrackersHealed) {
      staleTrackersHealed = true;
      try {
        const healed = await OnlineTracker.updateMany(
          { isOnline: true, firstSeenOnline: { $lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
          { $set: { firstSeenOnline: now } }
        );
        const healedCount = healed && typeof healed.modifiedCount === 'number' ? healed.modifiedCount : 0;
        console.log(`[TRACKER] Cura de firstSeenOnline: ${healedCount} tracker(s) com sessão velha (>24h) resetado(s) — fim dos tempos absurdos tipo 700h.`);
      } catch (healErr) {
        console.error('[TRACKER] Erro na cura dos firstSeenOnline:', healErr.message || healErr);
      }
    }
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

// Uma observação de level (de qualquer fonte) contra o tracker.
// Dedup first-wins: quem anunciar primeiro grava o tracker e o
// announcedLevelUps; a outra fonte, vendo o mesmo level depois,
// não anuncia de novo. Queda de level: pela consulta individual
// (fonte fresca) atualiza o tracker; pela lista, só atualiza se
// não houver leitura fresca recente maior (lista defasada não
// desfaz level-up já anunciado).
const processLevelObservation = async ({ name, currentLevel, vocation, monitoredType, source, teamspeak }) => {
  const level = Number(currentLevel);
  if (!name || !Number.isFinite(level) || level <= 0) return false;

  const tracker = await ensureLevelTracker({ name, level });
  const previousLevel = Number(tracker?.lastLevel);
  if (!Number.isFinite(previousLevel)) {
    await setLevelTrackerLevel({ name, level });
    return false;
  }

  if (level > previousLevel) {
    if (monitoredType === 'friend' && teamspeak) {
      try {
        await syncClientLevelGroupByMainCharacter(teamspeak, name, level);
      } catch (error) {
        console.error('[LEVEL GROUP SYNC ERROR]', error.message || error);
      }
    }

    if (announcedLevelUps.get(name) !== level) {
      const message = formatLevelMessage({
        name,
        previousLevel,
        currentLevel: level,
        vocation,
        monitoredType
      });
      console.log(`[LEVELUP] ${name} ${previousLevel}->${level} via ${source}`);
      console.log(`[LEVEL UP] ${message}`);
      if (teamspeak) {
        await sendMassPrivateMessage(teamspeak, message);
      }
      announcedLevelUps.set(name, level);
    }

    await setLevelTrackerLevel({ name, level });
    return true;
  }

  if (level < previousLevel) {
    if (source !== 'character API') {
      const fresh = freshCharacterLevels.get(name.toLowerCase());
      if (fresh && (Date.now() - fresh.at) < LEVEL_FRESH_WINDOW_MS && fresh.level >= previousLevel) {
        // Lista online defasada mostrando o level de antes do
        // level-up já anunciado: ignora, não rebaixa o tracker.
        return false;
      }
    }
    // Queda real (morte): atualiza tracker e libera re-anúncio
    // quando recuperar o level.
    if (monitoredType === 'friend' && teamspeak) {
      try {
        await syncClientLevelGroupByMainCharacter(teamspeak, name, level);
      } catch (error) {
        console.error('[LEVEL GROUP SYNC ERROR]', error.message || error);
      }
    }
    if (announcedLevelUps.get(name) > level) announcedLevelUps.delete(name);
    await setLevelTrackerLevel({ name, level });
    console.log(`[LEVEL] ${name} ${previousLevel}->${level} via ${source} (queda, tracker atualizado)`);
    return false;
  }

  return false;
};

// Caminho de reserva: level pela lista online (defasada ~2min).
// Cobre quem não foi consultado neste ciclo e qualquer falha da
// consulta individual — nunca pior que o comportamento anterior.
const processLevelUpsFromList = async (playersOnline = [], monitoredCharacters = [], teamspeak) => {
  const typeByName = new Map();
  for (const c of monitoredCharacters) {
    if (c.characterName) typeByName.set(c.characterName.toLowerCase(), c.type || 'friend');
  }
  for (const player of playersOnline) {
    if (!player.name) continue;
    const monitoredType = typeByName.get(player.name.toLowerCase());
    if (!monitoredType) continue;
    await processLevelObservation({
      name: player.name,
      currentLevel: player.level,
      vocation: player.vocation,
      monitoredType,
      source: 'lista online',
      teamspeak
    });
  }
};

// Caminho rápido (teste): consulta individual em rodízio gentil
// dos monitorados (friends+enemies) online agora. Presença vem da
// lista online; o level vem da busca individual. Sequencial pelo
// pageLock, no máximo LEVEL_CHECK_MAX_PER_CYCLE por ciclo e sem
// começar consulta nova depois do teto de tempo do ciclo — a
// morte do próximo ciclo nunca espera uma fila longa de levels.
const processLevelUpsFromCharacterApi = async (playersOnline = [], monitoredCharacters = [], teamspeak, cycleStartedAt = Date.now()) => {
  const onlineByName = new Map();
  for (const player of playersOnline) {
    if (player.name) onlineByName.set(player.name.toLowerCase(), player);
  }

  const seen = new Set();
  const candidates = [];
  // Friends primeiro na ordem estável do rodízio, depois enemies.
  const ordered = [...monitoredCharacters].sort((a, b) => {
    const rank = (c) => (c.type === 'friend' ? 0 : 1);
    return rank(a) - rank(b) || String(a.characterName).localeCompare(String(b.characterName));
  });
  for (const c of ordered) {
    if (!c.characterName) continue;
    const key = c.characterName.toLowerCase();
    if (seen.has(key) || !onlineByName.has(key)) continue;
    seen.add(key);
    candidates.push({ name: onlineByName.get(key).name, type: c.type || 'friend', vocation: onlineByName.get(key).vocation });
  }
  if (!candidates.length) return;

  const batchSize = Math.min(LEVEL_CHECK_MAX_PER_CYCLE, candidates.length);
  const start = levelCheckCursor % candidates.length;
  let attempted = 0;

  for (let i = 0; i < batchSize; i += 1) {
    if ((Date.now() - cycleStartedAt) > LEVEL_CHECK_TIME_BUDGET_MS) {
      // Ciclo já longo (morte/online demoraram): pula o resto do
      // rodízio neste ciclo pra não atrasar a próxima morte. O
      // cursor só avança pelo que foi tentado, ninguém é pulado
      // na rotação. Log no máximo 1x por minuto.
      if ((Date.now() - levelCheckBudgetLogAt) > 60000) {
        levelCheckBudgetLogAt = Date.now();
        console.log('[LEVELUP] Consulta individual pulada neste ciclo (teto de tempo da fastTask) — morte tem prioridade.');
      }
      break;
    }

    const candidate = candidates[(start + i) % candidates.length];
    attempted += 1;

    let info = null;
    try {
      info = await tibiaAPI.getCharacterLevel(candidate.name);
    } catch (error) {
      info = null;
    }
    // Falha/Cloudflare/char não encontrado: sem anúncio nem erro
    // fatal — o caminho da lista (logo depois) cobre este char.
    if (!info) continue;

    freshCharacterLevels.set(candidate.name.toLowerCase(), { level: info.level, at: Date.now() });
    await processLevelObservation({
      name: candidate.name,
      currentLevel: info.level,
      vocation: info.vocation || candidate.vocation,
      monitoredType: candidate.type,
      source: 'character API',
      teamspeak
    });
  }

  levelCheckCursor = (start + attempted) % candidates.length;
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
      const isHunted = enemyMap.has(victimLower);
      const isFriend = friendMap.has(victimLower);

      if (!isHunted && !isFriend) continue;

      const type = isHunted ? 'enemy' : 'friend';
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

      const tag = charType === 'enemy' ? 'HUNTED' : 'FRIEND';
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
    const cycleStartedAt = Date.now();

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

      // Level rápido primeiro (consulta individual em rodízio
      // gentil, friends+enemies online), lista online depois como
      // reserva. Dedup first-wins entre os dois caminhos.
      const monitoredCharacters = [...friendCharacters, ...enemyCharacters];
      await processLevelUpsFromCharacterApi(playersOnline, monitoredCharacters, teamspeak, cycleStartedAt);
      await processLevelUpsFromList(playersOnline, monitoredCharacters, teamspeak);
    } catch (error) {
      console.error('[CRON] Erro na fastTask:', error);
    } finally {
      isFastTaskRunning = false;
    }

  }, { scheduled: false });

  // TAREFA LENTA: a cada 30 segundos.
  // Tudo que NÃO é morte/level-up: foco, trackers, delete, sync de
  // grupos de registro, canais Friends/Friends Makers/Hunteds e mover AFK. Busca a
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
        const descriptionClassification = await getDescriptionClassification(teamspeak);
        const { mainFriends, makerFriends } = splitFriendsByMakers(friendCharacters, descriptionClassification);
        const friendOnlineOfflineData = await generateDescription(getOnlineCharacters(playersOnline, mainFriends));
        const makerOnlineOfflineData = await generateDescription(getOnlineCharacters(playersOnline, makerFriends));

        await ensureListChannel(teamspeak, 'friend', friendOnlineOfflineData, { rubinotPrefix: true });
        await ensureListChannel(teamspeak, 'friend-makers', makerOnlineOfflineData, { rubinotPrefix: true });
        await ensureListChannel(teamspeak, 'enemy', enemyOnlineOfflineData, { rubinotPrefix: true });
        // Visitante (subscribe 10) não vê as listas: subscribe 20.
        await protectListChannels(teamspeak);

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
        // Páginas novas de neutrals também nascem escondidas do Visitante.
        await protectListChannels(teamspeak);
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
    // por guild (!addFriendsByGuild / !addHuntedsByGuild).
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
