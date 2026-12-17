// rubinot-extras.js — Daily Info + Bazaar + Top Players + Status
// dos Mundos (canais) e alertas de notícia nova, versão nova, ban
// e transfer de monitorado.
//
// Desenho (pedido do Edson): informação estática mora em CANAL
// (Daily Info, Bazaar, Top Players, Status dos Mundos), evento
// vira ALERTA (poke + PM), e comando
// só pra consulta (!guild, em command.js). Nada de !boosted/!daily/
// !bazaar — ninguém precisa ficar dando comando pra ver boosted.
//
// Ciclo: a cada 10 min (polling moderado — o robots.txt do site
// bloqueia /api/ pra crawlers), chamadas sequenciais reusando o
// requestApi/pageLock que já existe. Status dos Mundos entra em
// todo ciclo (1 req /api/worlds); Top Players só a cada 30 min
// (highscores filtrada por mundo, top 10 por vocação — ranking
// muda devagar; paginação defensiva de até 6 páginas sequenciais
// até fechar o top 10 das 5 vocações promovidas, normalmente a
// página 1 já vem com até 1000 jogadores e resolve sozinha).
// Primeira rodada ~15s depois do boot (canais populados já nela;
// o baseline de alerta não segura os canais). Todo dia há uma
// (America/Sao_Paulo), logo depois do server save das 10:00, com
// retries curtos se a API ainda não tiver voltado — Daily Info e
// Bazaar não esperam o próximo ciclo normal pra refletir o novo
// dia. Estado (notícias vistas, bans/transfers já
// avisados, versão do changelog) fica no Mongo, coleção
// rubinot_extras_state, pra restart não re-avisar coisa antiga.
// No primeiro boot só registra o estado atual, sem alerta
// retroativo.
//
// Ligado no init.js: startRubinotExtras(teamspeak).

import moment from 'moment';
import mongoose from 'mongoose';
import TibiaAPI from '../api/tibia/index.js';
import Characters from '../api/models/characters.js';
import { sendMassPoke, sendMassPrivateMessage } from './client.js';
import { prefixoNatal } from '../utils/tema.js';
import { startRespawnChecker } from './respawn-checker.js';

const { WORLD_NAME } = process.env;
const WORLD = WORLD_NAME || 'Infernum';
const tibiaAPI = new TibiaAPI({ worldName: WORLD });

const CYCLE_MS = 600000; // 10 min
const FIRST_RUN_DELAY_MS = 15000;
const POST_SERVER_SAVE_HOUR = 10;
const POST_SERVER_SAVE_MINUTE = 2;
// Se a API ainda estiver fora às 10:02, tenta de novo às 10:04,
// 10:07 e 10:12. Depois disso o ciclo normal de 10 min assume.
const POST_SERVER_SAVE_RETRY_DELAYS_MS = [120000, 180000, 300000];
const STATE_COLLECTION = 'rubinot_extras_state';
const MAX_SEEN_KEYS = 300;
const MAX_NEWS_ALERTS_PER_CYCLE = 3;
const BAZAAR_CHANNEL_NAME = '[cspacer]🛒 Char Bazaar';
const BAZAAR_SHOWN_LIMIT = 25; // encerrando mais cedo primeiro, sem corte do SS
const TOP_PLAYERS_CHANNEL_NAME = '[cspacer]🏆 Top Players';
const WORLDS_CHANNEL_NAME = '[cspacer]🌐 Status dos Mundos';
const LAST_DEATHS_CHANNEL_NAME = '[cspacer]💀 Last Deaths';
const HUNTED_CHANNEL_NAME = '[cspacer]🎯 Hunted Tracker';
const TRANSFERS_CHANNEL_NAME = '[cspacer]🌍 Transferências';
const BANS_CHANNEL_NAME = '[cspacer]🚫 Bans';
const WAR_CHANNEL_NAME = '[cspacer]⚔️ War';
const EXP_CHANNEL_NAME = '[cspacer]📈 EXP de Ontem';
const HELP_CHANNEL_DESCRIPTION = `${prefixoNatal()}❓ [b]HELP CHANNEL — RUBINOT[/b]\n━━━━━━━━━━━━━━━━━━\nManda [b]!help[/b] por PM pro bot pra ver todos os comandos.\n\nSem descrição? Manda por PM: [b]!desc NomeDoChar[/b] (com makers: [b]!desc NomeDoChar, Maker1, Maker2[/b]).`;
const EXP_SNAPSHOT_MAX_PAGES = 20;
const MEMBER_CHANNEL_SUBSCRIBE_POWER = 20;
const TOP_PLAYERS_PER_VOCATION = 10;
// Teto de páginas do highscores por rodada: para antes se fechar
// o top 10 das 5 vocações promovidas ou se o ranking acabar.
const TOP_PLAYERS_MAX_PAGES = 6;
// Highscores muda devagar: buscar a cada 30 min (1 ciclo sim, 2
// não) é o suficiente pro canal e poupa a API. Em erro, tenta de
// novo já no ciclo seguinte (o relógio só anda em sucesso).
const TOP_PLAYERS_FETCH_INTERVAL_MS = 1800000; // 30 min
// Proteção dos canais de informação (padrão SPK): membro vê
// (subscribe 10), ninguém entra (join 99).
const INFO_CHANNEL_SUBSCRIBE_POWER = 10;
const INFO_CHANNEL_JOIN_POWER = 99;
// Aviso de volta do server save: a checagem rápida observa a
// partir das 09:50, mas o aviso só pode sair depois do SS das
// 10:00 — antes disso o mundo online é o mundo de antes de fechar
// (16/12: avisou 09:55 com 606 online, marcou o dia, e a volta de
// verdade depois das 10:06 ficou sem PM). Pra avisar, precisa ter
// visto o mundo offline já depois das 10:00; se o bot estava fora
// e só viu o mundo de volta, o fallback das 10:15 libera.
const SERVER_SAVE_ANNOUNCE_START_MINUTES = 590; // 09:50, só observa
const SERVER_SAVE_TIME_MINUTES = 600; // 10:00, SS fecha
const SERVER_SAVE_ANNOUNCE_FALLBACK_MINUTES = 615; // 10:15
const SERVER_SAVE_ANNOUNCE_END_MINUTES = 690; // 11:30

let started = false;
let cycleRunning = false;
let bazaarCreateAttempted = false;
let bazaarMissingLogged = false;
let dailyInfoMissingLogged = false;
let postServerSaveTimer = null;
let postServerSaveAttempt = 0;
let lastDailyInfoData = {
  boosted: null,
  worldStatus: null,
  news: null,
  changelog: null,
};
let lastDailyInfoDescription = null;
let dailyInfoStaleLogged = false;
let lastSuccessfulBazaarDescription = null;
let bazaarErrorLogged = false;
const topPlayersChannelState = {
  createAttempted: false,
  missingLogged: false,
  anchorMissingLogged: false,
  lastSuccessfulDescription: null,
  errorLogged: false,
};
let lastTopPlayersFetchAt = 0;
const worldsChannelState = {
  createAttempted: false,
  missingLogged: false,
  anchorMissingLogged: false,
  lastSuccessfulDescription: null,
  errorLogged: false,
};
const lastDescriptionByCid = new Map();
// Proteção já aplicada neste boot (cid -> "subscribe/join"): evita
// channelSetPerm a cada ciclo (Last Deaths roda a cada 15s).
const channelProtectionApplied = new Map();
const channelProtectionRetryAt = new Map();
const mkChannelState = () => ({ createAttempted: false, missingLogged: false, anchorMissingLogged: false, duplicateLogged: false, lastSuccessfulDescription: null, errorLogged: false });
const lastDeathsChannelState = mkChannelState();
const huntedChannelState = mkChannelState();
const transfersChannelState = mkChannelState();
const bansChannelState = mkChannelState();
const warChannelState = mkChannelState();
const expChannelState = mkChannelState();
const banCharacterCache = new Map();
const deathCharacterCache = new Map();
let expSnapshotRunning = false;
let lastDeathsLastCycleLogAt = 0;
let lastDeathsLastCycleCount = -1;
let huntedPrevOnline = null;
let huntedPrevOnlineSince = {};
let huntedLastSeen = {};
let huntedEvents = [];
let huntedStateLoaded = false;
let lastDeathsCycleRunning = false;
const LAST_DEATHS_PER_SECTION = 25;
const LAST_DEATHS_MAX_DESCRIPTION_BYTES = 7000;
let lastDeathsSeen = null; // Map key -> {detectedAt, latencySec}
let lastDeathsBaselineDone = false;
let lastDeathsFeed = null; // Map key -> morte do Infernum acumulada desde o SS
let lastDeathsFeedCycleStart = null;
let lastDeathsBackfillDone = false;
let lastDeathsFetchPromise = null;
let huntedLastMasslogAt = 0;
let huntedCycleRunning = false;

/* ---------------- helpers ---------------- */

const stripHtml = (text = '') => String(text).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

// Texto vindo da API não pode quebrar o BBCode da descrição/PM.
const sanitize = (text = '') => stripHtml(text).replace(/\[/g, '(').replace(/\]/g, ')');

const truncate = (text = '', max = 120) => {
  const clean = String(text);
  return clean.length > max ? clean.substring(0, max - 3) + '...' : clean;
};

// Poke: máximo 100 caracteres, sem BBCode (tags tipo [BAN] ficam).
const pokeText = (text = '') => truncate(String(text).replace(/\[\/?(b|i|u|color[^\]]*|size[^\]]*|url[^\]]*)\]/gi, ''), 100);

const pick = (obj, keys) => {
  if (!obj) return null;
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
};

// Aceita unix em segundos, unix em ms ou string ISO.
const parseDateValue = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) {
    const ms = num > 100000000000 ? num : num * 1000;
    const m = moment(ms);
    return m.isValid() ? m : null;
  }
  const m = moment(value);
  return m.isValid() ? m : null;
};

const formatDateBR = (value) => {
  const m = parseDateValue(value);
  return m ? m.format('DD/MM HH:mm') : '';
};

const formatNumberBR = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value || '0');
  return num.toLocaleString('pt-BR');
};

// EXP curta igual o Edson pediu: 5.633.455.817 -> 5,6kkk;
// 12.500.000 -> 12,5kk; 1.500 -> 1,5k. Uma casa decimal com
// vírgula, sem ",0" sobrando.
export const formatExpShort = (value) => {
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

const formatTimeLeft = (endMoment, now = moment()) => {
  if (!endMoment) return '';
  const diffMinutes = endMoment.diff(now, 'minutes');
  if (diffMinutes < 0) return 'encerrado';
  if (diffMinutes < 60) return diffMinutes + 'm';
  const hours = Math.floor(diffMinutes / 60);
  if (hours < 24) return hours + 'h' + (diffMinutes % 60) + 'm';
  const days = Math.floor(hours / 24);
  return days + 'd ' + (hours % 24) + 'h';
};

// Próximo server save: 10:00 em America/Sao_Paulo. Se agora (no fuso
// do servidor) é antes das 10:00, o próximo SS é hoje; senão, amanhã.
// Intl evita depender de moment-timezone, que o bot não usa aqui.
const SERVER_SAVE_TIME_ZONE = 'America/Sao_Paulo';

const getSaoPauloParts = (date) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SERVER_SAVE_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = {};
  for (const part of parts) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return values;
};

const saoPauloWallTimeToUtcMs = (year, month, day, hour, minute = 0) => {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utcMs = targetAsUtc;
  for (let attempt = 0; attempt < 2; attempt++) {
    const parts = getSaoPauloParts(new Date(utcMs));
    const shownAsUtc = Date.UTC(
      parts.year, parts.month - 1, parts.day,
      parts.hour, parts.minute, parts.second
    );
    utcMs += targetAsUtc - shownAsUtc;
  }
  return utcMs;
};

const getNextDailyMoment = (hour, minute, now = moment()) => {
  const parts = getSaoPauloParts(now.toDate());
  let candidateMs = saoPauloWallTimeToUtcMs(parts.year, parts.month, parts.day, hour, minute);
  if (now.valueOf() >= candidateMs) {
    const tomorrow = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    candidateMs = saoPauloWallTimeToUtcMs(
      tomorrow.getUTCFullYear(),
      tomorrow.getUTCMonth() + 1,
      tomorrow.getUTCDate(),
      hour,
      minute
    );
  }
  return moment(candidateMs);
};

const getNextServerSaveMoment = (now = moment()) => getNextDailyMoment(10, 0, now);

const getNextPostServerSaveMoment = (now = moment()) => getNextDailyMoment(
  POST_SERVER_SAVE_HOUR,
  POST_SERVER_SAVE_MINUTE,
  now
);

const getPostServerSaveRetryDelayMs = (attempt) => (
  POST_SERVER_SAVE_RETRY_DELAYS_MS[attempt - 1] || null
);

const formatSaoPauloDateLabel = (now = moment()) => {
  const label = new Intl.DateTimeFormat('pt-BR', {
    timeZone: SERVER_SAVE_TIME_ZONE,
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(now.toDate());
  return label.charAt(0).toUpperCase() + label.slice(1);
};

const formatServerSaveLabel = (serverSaveMoment) => new Intl.DateTimeFormat('pt-BR', {
  timeZone: SERVER_SAVE_TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
}).format(serverSaveMoment.toDate()).replace(',', '');

const getStateCollection = () => {
  if (!mongoose.connection || mongoose.connection.readyState !== 1) return null;
  return mongoose.connection.db.collection(STATE_COLLECTION);
};

const loadState = async () => {
  const coll = getStateCollection();
  if (!coll) return null;
  try {
    return await coll.findOne({ key: 'state' });
  } catch (error) {
    console.error('[EXTRAS] Erro lendo estado no Mongo:', error.message);
    return null;
  }
};

const saveState = async (state) => {
  const coll = getStateCollection();
  if (!coll) return false;
  try {
    await coll.updateOne(
      { key: 'state' },
      { $set: { ...state, key: 'state', updatedAt: new Date() } },
      { upsert: true }
    );
    return true;
  } catch (error) {
    console.error('[EXTRAS] Erro salvando estado no Mongo:', error.message);
    return false;
  }
};

const capKeys = (keys = []) => keys.slice(-MAX_SEEN_KEYS);

/* ---------------- canais ---------------- */

// channel_order no TS3 NÃO é número sequencial: é o cid do canal que
// fica ACIMA (0 = topo da lista). Pra um canal ficar logo abaixo de
// outro, channel_order = cid do canal de cima e cpid = pai dele
// (mesmo nível). É o padrão já provado no SPK (boss-check/respawn).
const getChannelName = (channel) => String(
  (channel && channel.name) || (channel && channel.propcache && channel.propcache.channel_name) || ''
);

const getChannelCid = (channel) => Number(
  (channel && channel.cid) || (channel && channel.propcache && channel.propcache.cid) || 0
);

const getChannelPid = (channel) => Number(
  (channel && channel.propcache && channel.propcache.channel_pid)
  || (channel && channel.pid)
  || (channel && channel.propcache && channel.propcache.pid)
  || (channel && channel.cpid)
  || (channel && channel.propcache && channel.propcache.cpid)
  || 0
);

const getChannelOrder = (channel) => Number(
  (channel && channel.propcache && channel.propcache.channel_order) || 0
);

const findChannelInList = (channels, needle) => {
  const lowerNeedle = needle.toLowerCase();
  return (channels || []).find((channel) => getChannelName(channel).toLowerCase().includes(lowerNeedle)) || null;
};

const normalizeChannelName = (name) => String(name || '')
  .replace(/^\[cspacer[^\]]*\]/i, '')
  .toLowerCase()
  .replace(/^[^a-z0-9]+/i, '')
  .replace(/\s*\(\d+\/\d+\)\s*$/, '')
  .trim();

const findChannelExactInList = (channels, needle) => {
  const target = normalizeChannelName(needle);
  return (channels || []).find((channel) => normalizeChannelName(getChannelName(channel)) === target) || null;
};

const findChannelByName = async (teamspeak, needle) => {
  const channels = await teamspeak.channelList();
  return findChannelInList(channels, needle);
};

// Edita a descrição só se mudou (não spamma o log do TS3 à toa).
const setChannelDescription = async (teamspeak, channel, description) => {
  const cid = getChannelCid(channel);
  if (!cid) return false;
  if (lastDescriptionByCid.get(String(cid)) === description) return true;
  await teamspeak.channelEdit(cid, { channel_description: description });
  lastDescriptionByCid.set(String(cid), description);
  return true;
};

// Subscribe/join NÃO são propriedades do channelEdit/channelCreate:
// são permissões do canal (i_channel_needed_*), aplicadas via
// channelSetPerm — igual o SPK faz. Misturar channel_needed_* no
// mesmo channelEdit da descrição faz o TS3 recusar o comando
// inteiro: a descrição nunca atualiza (Last Deaths capturava no
// log, mas o canal ficava velho — Edson 2026-12-14 08:32).
// Aqui a proteção é separada e nunca bloqueia a descrição.
const applyChannelProtection = async (teamspeak, channel, subscribePower, label) => {
  const cid = getChannelCid(channel);
  if (!cid || typeof teamspeak.channelSetPerm !== 'function') return false;
  const wanted = subscribePower + '/' + INFO_CHANNEL_JOIN_POWER;
  if (channelProtectionApplied.get(String(cid)) === wanted) return true;
  const propcache = (channel && channel.propcache) || {};
  const currentSubscribe = Number(propcache.channel_needed_subscribe_power);
  const currentJoin = Number(propcache.channel_needed_join_power);
  if (currentSubscribe === subscribePower && currentJoin === INFO_CHANNEL_JOIN_POWER) {
    channelProtectionApplied.set(String(cid), wanted);
    return true;
  }
  if (Date.now() < (channelProtectionRetryAt.get(String(cid)) || 0)) return false;
  try {
    await teamspeak.channelSetPerm(cid, 'i_channel_needed_subscribe_power', subscribePower);
    await teamspeak.channelSetPerm(cid, 'i_channel_needed_join_power', INFO_CHANNEL_JOIN_POWER);
    channelProtectionApplied.set(String(cid), wanted);
    channelProtectionRetryAt.delete(String(cid));
    console.log('[EXTRAS] Canal ' + label + ' (cid ' + cid + '): proteção aplicada (subscribe ' + subscribePower + ', join ' + INFO_CHANNEL_JOIN_POWER + ').');
    return true;
  } catch (error) {
    channelProtectionRetryAt.set(String(cid), Date.now() + 300000);
    console.error('[EXTRAS] Canal ' + label + ' (cid ' + cid + '): erro aplicando proteção (descrição não é afetada):', error.message || error);
    return false;
  }
};

/* ---------------- Daily Info ---------------- */

const normalizeNewsItem = (item, prefix) => {
  if (!item) return null;
  const rawTitle = pick(item, ['title', 'headline', 'name', 'text', 'message', 'content']);
  const title = sanitize(rawTitle || '');
  if (!title) return null;
  const id = pick(item, ['id', 'newsId']);
  return {
    key: prefix + ':' + (id !== null ? String(id) : title.substring(0, 80)),
    title: truncate(title, 140),
    category: sanitize(pick(item, ['category', 'type']) || 'Notícia'),
    date: pick(item, ['date', 'createdAt', 'publishedAt', 'time']),
  };
};

const latestNewsItem = (news) => {
  if (!news) return null;
  const items = [
    ...(news.tickers || []).map((item) => normalizeNewsItem(item, 't')),
    ...(news.articles || []).map((item) => normalizeNewsItem(item, 'a')),
  ].filter(Boolean);
  if (items.length === 0) return null;
  // Mais recente pela data; sem data, mantém a ordem da API (primeiro = mais novo).
  const withDate = items
    .map((item) => ({ item, m: parseDateValue(item.date) }))
    .filter(({ m }) => m);
  if (withDate.length > 0) {
    withDate.sort((a, b) => b.m.valueOf() - a.m.valueOf());
    return withDate[0].item;
  }
  return items[0];
};

const changelogVersions = (changelog) => {
  if (!changelog || !changelog.latest) return { server: null, client: null, serverId: null, clientId: null };
  const server = changelog.latest.server || null;
  const client = changelog.latest.client || null;
  return {
    server: server ? pick(server, ['version', 'name', 'title']) : null,
    client: client ? pick(client, ['version', 'name', 'title']) : null,
    serverId: server && server.id !== undefined ? String(server.id) : null,
    clientId: client && client.id !== undefined ? String(client.id) : null,
  };
};

const isUsableBoosted = (boosted) => Boolean(
  boosted
  && ((boosted.boss && boosted.boss.name) || (boosted.monster && boosted.monster.name))
);

const isUsableWorldStatus = (worldStatus) => Boolean(
  worldStatus && Number.isFinite(Number(worldStatus.playersOnline))
);

const isUsableNews = (news) => Boolean(
  news && (Array.isArray(news.tickers) || Array.isArray(news.articles))
);

const isUsableChangelog = (changelog) => {
  const versions = changelogVersions(changelog);
  return Boolean(versions.server || versions.client || versions.serverId || versions.clientId);
};

// Mescla a rodada atual com o último dado bom de cada fonte. Se um
// endpoint falhar durante o SS, o canal não perde boosted/online/
// notícia/versão que já estavam certos; quando a API volta, a
// rodada pós-SS (ou o ciclo normal) troca tudo pelo dado novo.
const mergeDailyInfoData = (rawData = {}) => {
  const fresh = {
    boosted: isUsableBoosted(rawData.boosted),
    worldStatus: isUsableWorldStatus(rawData.worldStatus),
    news: isUsableNews(rawData.news),
    changelog: isUsableChangelog(rawData.changelog),
  };

  if (fresh.boosted) lastDailyInfoData.boosted = rawData.boosted;
  if (fresh.worldStatus) lastDailyInfoData.worldStatus = rawData.worldStatus;
  if (fresh.news) lastDailyInfoData.news = rawData.news;
  if (fresh.changelog) lastDailyInfoData.changelog = rawData.changelog;

  return {
    data: { ...lastDailyInfoData },
    fresh,
    hasFreshData: Object.values(fresh).some(Boolean),
    coreFresh: fresh.boosted
      && fresh.worldStatus
      && Number(rawData.worldStatus.playersOnline) > 0,
  };
};

const buildDailyInfoDescription = ({ boosted, worldStatus, news, changelog }, now = moment()) => {
  const nextServerSave = getNextServerSaveMoment(now);
  const nextServerSaveLabel = formatServerSaveLabel(nextServerSave);
  const timeUntilServerSave = formatTimeLeft(nextServerSave, now);

  let description = '[b]' + prefixoNatal() + '📅 DAILY INFO — RUBINOT[/b]\n';
  description += '━━━━━━━━━━━━━━━━━━\n';
  description += `[i]${formatSaoPauloDateLabel(now)} • ${WORLD}[/i]\n\n`;

  const bossName = boosted && boosted.boss ? sanitize(boosted.boss.name || '') : '';
  const monsterName = boosted && boosted.monster ? sanitize(boosted.monster.name || '') : '';
  description += '[b]✨ BOOSTED DO DIA[/b]\n';
  description += `• 🐲 Boss: [b]${bossName || 'não confirmado agora'}[/b]\n`;
  description += `• 👹 Monster: [b]${monsterName || 'não confirmado agora'}[/b]\n\n`;

  description += `[b]🌎 ${WORLD.toUpperCase()}[/b]\n`;
  if (worldStatus) {
    description += `• 👥 Online agora: [b]${formatNumberBR(worldStatus.playersOnline)}[/b]\n`;
    if (Number(worldStatus.record) > 0) {
      description += `• 🏆 Recorde do mundo: [b]${formatNumberBR(worldStatus.record)}[/b]\n`;
    }
  } else {
    description += '• 👥 Online agora: [b]não confirmado agora[/b]\n';
  }
  description += `• 🕙 Próximo SS: [b]${nextServerSaveLabel}[/b] (em ${timeUntilServerSave})\n\n`;

  description += '[b]📰 NOVIDADES[/b]\n';
  const latest = latestNewsItem(news);
  if (latest) {
    const dateLabel = formatDateBR(latest.date);
    description += `• [b][${latest.category}][/b] ${latest.title}`;
    if (dateLabel) description += ` (${dateLabel})`;
    description += '\n';
  } else {
    description += '• Nenhuma notícia confirmada agora.\n';
  }

  const versions = changelogVersions(changelog);
  if (versions.server || versions.client) {
    const parts = [];
    if (versions.server) parts.push('Servidor v' + sanitize(versions.server));
    if (versions.client) parts.push('Cliente v' + sanitize(versions.client));
    description += `• 🛠️ ${parts.join(' • ')}\n`;
  }
  description += '\n';

  description += '[b]🎁 DAILY REWARD[/b]\n';
  description += '• Colete após o server save das 10:00.\n\n';
  description += '[i]Atualiza a cada 10 min • rodada extra pós-SS às 10:02[/i]';
  return description;
};

const updateDailyInfoChannel = async (teamspeak, data, options = {}) => {
  const channel = await findChannelByName(teamspeak, 'daily info');
  if (!channel) {
    if (!dailyInfoMissingLogged) {
      dailyInfoMissingLogged = true;
      console.log('[EXTRAS] Canal "Daily Info" não encontrado no TS3 — Daily Info pulado (crie o canal ou confira o nome).');
    }
    return false;
  }
  dailyInfoMissingLogged = false;

  // API inteira fora (ex.: durante o SS) e já existe uma descrição
  // boa: mantém exatamente o conteúdo atual em vez de trocar por
  // campos vazios. A rodada pós-SS/ciclo normal atualiza quando a
  // API responder.
  if (options.hasFreshData === false && lastDailyInfoDescription) {
    if (!dailyInfoStaleLogged) {
      dailyInfoStaleLogged = true;
      console.log('[EXTRAS] Daily Info: API sem resposta; mantendo a última descrição até a próxima tentativa.');
    }
    return false;
  }

  const description = buildDailyInfoDescription(data, options.now || moment());
  const updated = await setChannelDescription(teamspeak, channel, description);
  if (updated) {
    lastDailyInfoDescription = description;
    dailyInfoStaleLogged = false;
  }
  return updated;
};

/* ---------------- Bazaar (canal) ---------------- */

// O canal Bazaar fica LOGO ABAIXO do Daily Info (pedido do Edson —
// na primeira versão ele nasceu abaixo do AFK, no fim da lista).
// Posição conferida a cada ciclo e corrigida se estiver errada,
// igual o respawn-checker do SPK faz.
let bazaarAnchorMissingLogged = false;

const auctionWorldName = (item) => {
  const raw = pick(item, ['worldName', 'world', 'server', 'world_name']);
  if (!raw) return '';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'object' && raw.name) return String(raw.name).trim();
  return '';
};

const normalizeAuction = (item) => {
  if (!item) return null;
  const name = pick(item, ['name', 'characterName', 'charName']) || (item.character && item.character.name) || null;
  // auctionEnd é epoch em segundos na API. Sem data legível não dá
  // pra ordenar por término, então o leilão fica fora da lista do
  // canal (mas continua contado nos recebidos).
  const endMoment = parseDateValue(pick(item, ['auctionEnd', 'endDate', 'endsAt', 'auction_end', 'end']));
  // currentValue vem 0 quando ainda não há lance; nesse caso o
  // preço que interessa é o inicial.
  const currentValue = Number(item.currentValue);
  const startingValue = Number(item.startingValue);
  const price = Number.isFinite(currentValue) && currentValue > 0
    ? currentValue
    : (Number.isFinite(startingValue) && startingValue > 0
      ? startingValue
      : pick(item, ['currentBid', 'price']));
  return {
    name: name ? sanitize(name) : 'Personagem',
    level: Number(item.level) || 0,
    vocation: sanitize(item.vocationName || item.vocation || ''),
    worldName: auctionWorldName(item),
    price,
    endMoment,
  };
};

// Aceita array direto ou objeto embrulhado ({ auctions: [...] } etc.),
// pra uma mudança de formato da API não zerar o canal em silêncio.
const unwrapAuctions = (auctions) => {
  if (Array.isArray(auctions)) return auctions;
  if (auctions && typeof auctions === 'object') {
    for (const key of ['auctions', 'bazaar', 'items', 'data', 'results']) {
      if (Array.isArray(auctions[key])) return auctions[key];
    }
  }
  return [];
};

const buildBazaarDescription = (bazaarResult = {}) => {
  const result = Array.isArray(bazaarResult) ? { auctions: bazaarResult } : (bazaarResult || {});
  const auctions = unwrapAuctions(result.auctions || result);
  const now = moment();
  const normalized = auctions.map(normalizeAuction).filter(Boolean);
  const worldAuctions = normalized.filter(
    (auction) => auction.worldName.toLowerCase() === WORLD.toLowerCase()
  );
  // Recorte pedido (Edson, 2026-12-14): sem corte do server save —
  // os que encerram mais cedo primeiro, em ordem de término.
  const endingSoonest = worldAuctions
    .filter((auction) => auction.endMoment && auction.endMoment.isAfter(now))
    .sort((a, b) => a.endMoment.valueOf() - b.endMoment.valueOf());
  const shownAuctions = endingSoonest.slice(0, BAZAAR_SHOWN_LIMIT);
  const totalFiltered = Number(result.total) || worldAuctions.length;
  const pagesConsulted = Number(result.pagesConsulted) || 1;

  let description = `[b]${prefixoNatal()}🏷️ BAZAAR — ${WORLD}[/b]\n`;
  description += '━━━━━━━━━━━━━━━━━━\n';
  description += `⏰ Encerrando mais cedo — ordem de término (${shownAuctions.length} primeiros):\n\n`;

  if (result.error) {
    description += 'Não consegui consultar os leilões agora. Tento de novo no próximo ciclo.\n';
    description += '\nAtualiza a cada 10 min.';
    return {
      description,
      received: 0,
      active: 0,
      endingSoonest: 0,
      shown: 0,
      totalFiltered: 0,
      pagesConsulted: 0,
      normalized,
    };
  }

  if (shownAuctions.length === 0) {
    description += `Nenhum leilão ativo do ${WORLD} no momento.\n`;
    if (totalFiltered > 0) {
      description += `Há ${formatNumberBR(totalFiltered)} leilões ativos do ${WORLD} no total.\n`;
    }
    description += '\nAtualiza a cada 10 min.';
    return {
      description,
      received: normalized.length,
      active: worldAuctions.length,
      endingSoonest: 0,
      shown: 0,
      totalFiltered,
      pagesConsulted,
      normalized,
    };
  }

  shownAuctions.forEach((auction, index) => {
    const priceLabel = auction.price !== null && auction.price !== undefined
      ? '💰 ' + formatNumberBR(auction.price)
      : '💰 —';
    const timeLabel = '⏳ ' + formatTimeLeft(auction.endMoment);
    const levelLabel = auction.level > 0 ? `lvl ${auction.level}` : 'lvl —';
    const vocationLabel = auction.vocation ? ` ${auction.vocation}` : '';
    description += `${index + 1}. [b]${auction.name}[/b] — ${levelLabel}${vocationLabel} — ${priceLabel} — ${timeLabel}\n`;
  });

  description += '\nAtualiza a cada 10 min.';
  return {
    description,
    received: normalized.length,
    active: worldAuctions.length,
    endingSoonest: endingSoonest.length,
    shown: shownAuctions.length,
    totalFiltered,
    pagesConsulted,
    normalized,
  };
};

const updateBazaarChannel = async (teamspeak, bazaarResult) => {
  let {
    description,
    received,
    active,
    endingSoonest,
    shown,
    totalFiltered,
    pagesConsulted,
    normalized,
  } = buildBazaarDescription(bazaarResult);

  // Diagnóstico no log: recebidos na página filtrada, ativos do
  // mundo nela, quantos encerram mais cedo foram exibidos em
  // ordem de término e o total filtrado.
  const bazaarApiError = Boolean(bazaarResult && bazaarResult.error);
  if (bazaarApiError) {
    // Durante o SS a API pode falhar: se já existe uma descrição
    // boa, ela fica intacta até a rodada pós-SS/ciclo normal
    // conseguir consultar de novo. Sem descrição anterior, o
    // canal mostra o aviso honesto de falha.
    if (lastSuccessfulBazaarDescription) {
      description = lastSuccessfulBazaarDescription;
    }
    if (!bazaarErrorLogged) {
      bazaarErrorLogged = true;
      console.log(lastSuccessfulBazaarDescription
        ? '[EXTRAS] Bazaar: API sem resposta; mantendo a última descrição até a próxima tentativa.'
        : '[EXTRAS] Bazaar: erro consultando a API; canal mostra aviso e tenta no próximo ciclo.');
    }
  } else if (received > 0 && active === 0) {
    const worldsSeen = [...new Set(normalized.map((a) => a.worldName || '(sem mundo)'))].slice(0, 5);
    console.log(`[EXTRAS] Bazaar: ${received} leilões recebidos, 0 ativos no ${WORLD} (total filtrado: ${totalFiltered}, páginas consultadas: ${pagesConsulted}). Mundos na resposta: ${worldsSeen.join(', ')}`);
  } else {
    console.log(`[EXTRAS] Bazaar: ${received} leilões recebidos, ${active} ativos no ${WORLD}, ${shown} encerrando mais cedo exibidos em ordem de término de ${endingSoonest} ativos com data (total filtrado: ${totalFiltered}, páginas consultadas: ${pagesConsulted}).`);
  }

  const channels = await teamspeak.channelList();
  const dailyInfoChannel = findChannelInList(channels, 'daily info');
  const anchorCid = dailyInfoChannel ? getChannelCid(dailyInfoChannel) : 0;
  const anchorPid = dailyInfoChannel ? getChannelPid(dailyInfoChannel) : 0;
  if (!anchorCid && !bazaarAnchorMissingLogged) {
    bazaarAnchorMissingLogged = true;
    console.log('[EXTRAS] Canal "Daily Info" não encontrado — Bazaar fica onde está (sem âncora pra posicionar abaixo).');
  }
  if (anchorCid) bazaarAnchorMissingLogged = false;

  let channel = findChannelInList(channels, 'bazaar');

  if (!channel) {
    // Canal novo: cria 1x por boot, já logo abaixo do Daily Info
    // (channel_order = cid do Daily Info, cpid = pai dele). Se a
    // criação falhar (permissão), loga e pula — tenta de novo no
    // próximo restart, sem spammar tentativa a cada ciclo.
    if (bazaarCreateAttempted) {
      if (!bazaarMissingLogged) {
        bazaarMissingLogged = true;
        console.log('[EXTRAS] Canal Bazaar não encontrado e criação já tentada neste boot — pulando até o próximo restart.');
      }
      return false;
    }
    bazaarCreateAttempted = true;
    try {
      await teamspeak.channelCreate(BAZAAR_CHANNEL_NAME, {
        channel_flag_permanent: 1,
        channel_maxclients: 0,
        channel_flag_maxclients_unlimited: 0,
        channel_description: description,
        ...(anchorCid ? { cpid: anchorPid, channel_order: anchorCid } : {}),
      });
      console.log('[EXTRAS] Canal Bazaar criado: ' + BAZAAR_CHANNEL_NAME + (anchorCid ? ' (logo abaixo do Daily Info)' : ''));
      channel = await findChannelByName(teamspeak, 'bazaar');
      if (channel && getChannelCid(channel)) {
        lastDescriptionByCid.set(String(getChannelCid(channel)), description);
      }
      if (!bazaarApiError) {
        lastSuccessfulBazaarDescription = description;
        bazaarErrorLogged = false;
      }
      return !bazaarApiError;
    } catch (error) {
      console.error('[EXTRAS] Não consegui criar o canal Bazaar:', error.message || error);
      return false;
    }
  }

  bazaarMissingLogged = false;

  // Canal já existe: só nome/descrição. POSIÇÃO quem manda é o
  // organizador da árvore (runChannelTreeCycle) — se cada ciclo
  // reposicionasse o seu canal, eles brigavam entre si e a árvore
  // ficava mudando na frente do Edson (foto 2026-12-14 08:22).
  const cid = getChannelCid(channel);
  if (!cid) return false;
  const editParams = {};
  if (getChannelName(channel) !== BAZAAR_CHANNEL_NAME) editParams.channel_name = BAZAAR_CHANNEL_NAME;
  if (lastDescriptionByCid.get(String(cid)) !== description) {
    editParams.channel_description = description;
  }
  if (Object.keys(editParams).length > 0) {
    await teamspeak.channelEdit(cid, editParams);
    if (editParams.channel_description) lastDescriptionByCid.set(String(cid), description);
  }
  if (!bazaarApiError) {
    lastSuccessfulBazaarDescription = description;
    bazaarErrorLogged = false;
  }
  return !bazaarApiError;
};


/* ---------------- árvore de canais (profissional) ---------------- */

// Ordem fixa + separação profissional (Edson 2026-12-14 08:22:
// "formata melhor, tá muito poluído, divide, separação
// profissional, use as linhas de separação"):
//   *** NiideHelp TS BOT ***
//   ❓ Help channel · 📅 Daily Info
//   ──────────────── (linha)
//   🛒 Char Bazaar · 🏆 Top Players · 🌐 Status · 🔮 Imbuiments
//   ────────────────
//   📋 Respawn List · ⏳ Respawn
//   ────────────────
//   💀 Last Deaths · 🌍 Transferências · 🚫 Bans · ⚔️ War
//   ────────────────
//   *** NiideHelp RubinOT ***
//   Friends · Hunteds · 🎯 Hunted Tracker · Neutrals (juntos)
//   ──────────────── (fecha a seção)
//
// ESTABILIDADE: este organizador é a ÚNICA autoridade de posição.
// Bazaar/ensureInfoChannel/respawn-checker não reposicionam mais
// canal existente (só criam no lugar aproximado) — antes cada
// ciclo arrastava o seu canal pra baixo da âncora e a árvore
// ficava mudando na foto. Aqui: idempotente, só edita o que
// estiver fora do lugar; árvore certa = zero edição, zero log.
// Friends/Friends Makers/Hunteds/Neutrals mantêm nome/contagem (lists.js manda);
// cabeçalhos mantêm o nome (channels.js manda). Separadores:
// reaproveita as linhas [*cspacer]▂ que já existem (renomeia pra
// [*cspacerNN]─, número = nome único no TS3, visual = linha
// cheia), cria a que faltar e apaga linha excedente sem filhos
// (era a poluição: linha solta em lugar aleatório).
const SEPARATOR_NAME = (n) => '[*cspacer' + String(n).padStart(2, '0') + ']─';
const isSeparatorChannel = (channel) => {
  const raw = getChannelName(channel).trim();
  // [*cspacer]▂▂ / [cspacer]──── / [*cspacer01]─ : só linha, sem texto
  return /^\[\*?[clr]spacer\d*\][\s▂─━\-_=·.]+$/i.test(raw);
};
const CHANNEL_TREE_ORDER = [
  { label: 'NiideHelp TS BOT', match: (n) => n.includes('niidehelp ts bot') },
  { label: 'Help channel', match: (n) => n === 'help channel', rename: '[cspacer]❓ Help channel', description: HELP_CHANNEL_DESCRIPTION },
  { label: 'Daily Info', match: (n) => n === 'daily info', rename: '[cspacer]📅 Daily Info' },
  { separator: 1, label: 'linha 1' },
  { label: 'Char Bazaar', match: (n) => n.includes('bazaar') },
  { label: 'Top Players', match: (n) => n === 'top players' },
  { label: 'Status dos Mundos', match: (n) => n === 'status dos mundos' },
  { label: 'Imbuiments', match: (n) => n.includes('imbuiment'), rename: '[cspacer]🔮 Imbuiments' },
  { separator: 2, label: 'linha 2' },
  { label: 'Respawn List', match: (n) => n === 'respawn list', rename: '[cspacer]📋 Respawn List' },
  { label: 'Respawn', match: (n) => n === 'respawn', rename: '[cspacer]⏳ Respawn' },
  { separator: 3, label: 'linha 3' },
  { label: 'Last Deaths', match: (n) => n === 'last deaths' },
  { label: 'Transferências', match: (n) => n.startsWith('transfer') },
  { label: 'Bans', match: (n) => n === 'bans' },
  { label: 'War', match: (n) => n === 'war' },
  { label: 'EXP de Ontem', match: (n) => n === 'exp de ontem' },
  { separator: 4, label: 'linha 4' },
  { label: 'NiideHelp RubinOT', match: (n) => n.includes('niidehelp rubinot') },
  { label: 'Friends', match: (n) => (n === 'friends' || n === 'rubinot friends') },
  { label: 'Friends Makers', match: (n) => n.includes('friends makers') },
  { label: 'Hunteds', match: (n) => (n.includes('hunteds') || n.includes('enemys') || n.includes('enemies')) },
  { label: 'Hunted Tracker', match: (n) => n === 'hunted tracker' },
  { label: 'Neutrals', match: (n) => n.includes('neutrals') },
  { separator: 5, label: 'linha 5' },
];

let channelTreeRunning = false;
const runChannelTreeCycle = async (teamspeak) => {
  if (channelTreeRunning || !teamspeak) return;
  channelTreeRunning = true;
  try {
    const channels = await teamspeak.channelList();
    const usedCids = new Set();
    // Pool de linhas que já existem, na ordem em que estão.
    // Pool ordenado pela posição atual na árvore (segue a corrente
    // channel_order a partir do topo) — a ordem do channelList
    // sozinha não é confiável e fazia a atribuição oscilar.
    const treePosition = new Map();
    {
      const byOrder = new Map();
      for (const c of channels || []) {
        const o = getChannelOrder(c);
        if (!byOrder.has(o)) byOrder.set(o, []);
        byOrder.get(o).push(c);
      }
      let pos = 0;
      const walk = (order) => {
        for (const c of byOrder.get(order) || []) {
          const cid = getChannelCid(c);
          if (!cid || treePosition.has(cid)) continue;
          treePosition.set(cid, pos++);
          walk(cid);
        }
      };
      walk(0);
    }
    const separatorPool = (channels || [])
      .filter((channel) => {
        const cid = getChannelCid(channel);
        return cid && isSeparatorChannel(channel);
      })
      .sort((a, b) => (treePosition.get(getChannelCid(a)) ?? 9999) - (treePosition.get(getChannelCid(b)) ?? 9999));
    // A última linha existente fica reservada pro fechamento
    // (linha 5): sala de voz ancorada nela continua abaixo da
    // seção, não é arrastada pro meio da árvore.
    const separatorNumbers = CHANNEL_TREE_ORDER.filter((e) => e.separator).map((e) => e.separator);
    const separatorAssign = new Map();
    if (separatorPool.length > 0) {
      separatorAssign.set(separatorNumbers[separatorNumbers.length - 1], separatorPool[separatorPool.length - 1]);
      const rest = separatorPool.slice(0, -1);
      separatorNumbers.slice(0, -1).forEach((num, i) => { if (rest[i]) separatorAssign.set(num, rest[i]); });
    }
    let prevChannel = null;
    let moved = 0;
    for (let entry of CHANNEL_TREE_ORDER) {
      let channel = null;
      if (entry.separator) {
        channel = separatorAssign.get(entry.separator) || null;
        if (!channel && prevChannel) {
          // Falta linha: cria já no lugar (permanente, só leitura).
          try {
            const created = await teamspeak.channelCreate(SEPARATOR_NAME(entry.separator), {
              channel_flag_permanent: 1,
              channel_maxclients: 0,
              channel_flag_maxclients_unlimited: 0,
              cpid: getChannelPid(prevChannel),
              channel_order: getChannelCid(prevChannel),
            });
            const createdCid = getChannelCid(created);
            if (createdCid) {
              channel = { cid: createdCid, name: SEPARATOR_NAME(entry.separator), propcache: { cid: createdCid, channel_name: SEPARATOR_NAME(entry.separator), channel_pid: getChannelPid(prevChannel), channel_order: getChannelCid(prevChannel) } };
              moved += 1;
              console.log('[ARVORE] ' + entry.label + ' criada.');
            }
          } catch (error) {
            console.error('[ARVORE] Não consegui criar ' + entry.label + ':', error.message || error);
          }
        }
        if (!channel) continue;
        entry = { ...entry, rename: SEPARATOR_NAME(entry.separator) };
      } else {
        const matches = (channels || []).filter((c) => {
          const cid = getChannelCid(c);
          return cid && !usedCids.has(cid) && !isSeparatorChannel(c)
            && entry.match(normalizeChannelName(getChannelName(c)));
        });
        if (matches.length === 0) continue;
        if (matches.length > 1) {
          console.log('[ARVORE] ' + entry.label + ': ' + matches.length + ' canais com esse nome — usando o primeiro, duplicado fica onde está (apagar na mão).');
        }
        channel = matches[0];
      }
      const cid = getChannelCid(channel);
      usedCids.add(cid);
      const editParams = {};
      if (entry.rename && getChannelName(channel) !== entry.rename) {
        editParams.channel_name = entry.rename;
      }
      if (entry.description && lastDescriptionByCid.get(String(cid)) !== entry.description) {
        const currentDescription = channel.propcache && channel.propcache.channel_description;
        if (currentDescription !== entry.description) editParams.channel_description = entry.description;
        else lastDescriptionByCid.set(String(cid), entry.description);
      }
      if (prevChannel) {
        const prevCid = getChannelCid(prevChannel);
        const prevPid = getChannelPid(prevChannel);
        if (getChannelOrder(channel) !== prevCid || getChannelPid(channel) !== prevPid) {
          editParams.channel_order = prevCid;
          editParams.cpid = prevPid;
        }
      }
      if (Object.keys(editParams).length > 0) {
        await teamspeak.channelEdit(cid, editParams);
        moved += 1;
        console.log('[ARVORE] ' + entry.label + ' reposicionado na árvore.');
        // Snapshot local acompanha a edição pra não reeditar à toa.
        channel.name = entry.rename || getChannelName(channel);
        if (channel.propcache) {
          channel.propcache.channel_name = channel.name;
          if (editParams.channel_description) lastDescriptionByCid.set(String(cid), editParams.channel_description);
        if (editParams.channel_order !== undefined) channel.propcache.channel_order = editParams.channel_order;
          if (editParams.cpid !== undefined) channel.propcache.channel_pid = editParams.cpid;
        }
      }
      prevChannel = channel;
    }
    // Linha excedente (poluição antiga): apaga só se for linha pura
    // e não tiver canal filho — nunca apaga canal com conteúdo.
    for (const extra of separatorPool) {
      const cid = getChannelCid(extra);
      if (!cid || usedCids.has(cid)) continue;
      const hasChild = (channels || []).some((c) => getChannelPid(c) === cid);
      if (hasChild) continue;
      try {
        await teamspeak.channelDelete(cid, 0);
        moved += 1;
        console.log('[ARVORE] Linha excedente apagada (cid ' + cid + ').');
      } catch (error) {
        console.error('[ARVORE] Não consegui apagar linha excedente cid ' + cid + ':', error.message || error);
      }
    }
    if (moved > 0) console.log('[ARVORE] Árvore arrumada: ' + moved + ' ajuste(s).');
  } catch (error) {
    console.error('[ARVORE] Erro arrumando a árvore:', error.message || error);
  } finally {
    channelTreeRunning = false;
  }
};

/* ---------------- Top Players + Status dos Mundos ---------------- */

// Posição pedida: Daily Info → Bazaar → Top Players → Status dos
// Mundos. Cada canal novo ancora no de cima (channel_order = cid
// do canal de cima, cpid = pai dele), conferido a cada ciclo —
// mesmo padrão do Bazaar, sem mexer no código dele. Se a âncora
// principal não existir, cai pra anterior da fila; sem nenhuma,
// o canal fica onde está e o log avisa 1x.
const ensureInfoChannel = async (teamspeak, options) => {
  const {
    needle,
    channelName,
    label,
    description,
    anchorNeedles,
    anchorExactNeedles = [],
    anchorLabel,
    state,
    subscribePower = INFO_CHANNEL_SUBSCRIBE_POWER,
    forceDescriptionUpdate = false,
  } = options;

  const channels = await teamspeak.channelList();
  let anchorChannel = null;
  for (const anchorNeedle of anchorExactNeedles) {
    anchorChannel = findChannelExactInList(channels, anchorNeedle);
    if (anchorChannel) break;
  }
  for (const anchorNeedle of anchorChannel ? [] : anchorNeedles) {
    anchorChannel = findChannelInList(channels, anchorNeedle);
    if (anchorChannel) break;
  }
  const anchorCid = anchorChannel ? getChannelCid(anchorChannel) : 0;
  const anchorPid = anchorChannel ? getChannelPid(anchorChannel) : 0;
  if (!anchorCid && !state.anchorMissingLogged) {
    state.anchorMissingLogged = true;
    console.log(`[EXTRAS] Canal âncora (${anchorLabel}) não encontrado — ${label} fica onde está (sem âncora pra posicionar).`);
  }
  if (anchorCid) state.anchorMissingLogged = false;

  // Match EXATO primeiro (nome normalizado): "last deaths" não pode
  // cair num canal parecido/duplicado e atualizar o canal errado
  // enquanto o visível fica velho. Duplicado é logado com os cids.
  const exactMatches = (channels || []).filter((c) =>
    getChannelCid(c) && normalizeChannelName(getChannelName(c)) === normalizeChannelName(needle));
  if (exactMatches.length > 1 && !state.duplicateLogged) {
    state.duplicateLogged = true;
    console.log('[EXTRAS] Canal ' + label + ': ' + exactMatches.length + ' canais com esse nome (cids '
      + exactMatches.map((c) => getChannelCid(c)).join(', ') + ') — usando o primeiro; apagar o duplicado na mão.');
  }
  let channel = exactMatches[0] || findChannelInList(channels, needle);

  if (!channel) {
    // Cria 1x por boot, já na posição certa. Proteção (subscribe/
    // join) é permissão, aplicada depois via channelSetPerm. Se a
    // criação falhar (permissão), loga e só tenta de novo no
    // próximo restart.
    if (state.createAttempted) {
      if (!state.missingLogged) {
        state.missingLogged = true;
        console.log(`[EXTRAS] Canal ${label} não encontrado e criação já tentada neste boot — pulando até o próximo restart.`);
      }
      return false;
    }
    state.createAttempted = true;
    try {
      const created = await teamspeak.channelCreate(channelName, {
        channel_flag_permanent: 1,
        channel_maxclients: 0,
        channel_flag_maxclients_unlimited: 0,
        channel_description: description,
        ...(anchorCid ? { cpid: anchorPid, channel_order: anchorCid } : {}),
      });
      channel = getChannelCid(created) ? created : await findChannelByName(teamspeak, needle);
      const createdCid = getChannelCid(channel);
      console.log('[EXTRAS] Canal ' + label + ' criado: ' + channelName + ' (cid ' + createdCid + ')'
        + (anchorCid ? ' (logo abaixo do ' + anchorLabel + ')' : ''));
      if (createdCid) {
        lastDescriptionByCid.set(String(createdCid), description);
        await applyChannelProtection(teamspeak, channel, subscribePower, label);
      }
      return { ok: true, cid: createdCid, created: true, edited: true, descriptionBytes: Buffer.byteLength(description || '', 'utf8') };
    } catch (error) {
      console.error(`[EXTRAS] Não consegui criar o canal ${label}:`, error.message || error);
      return false;
    }
  }

  state.missingLogged = false;

  const cid = getChannelCid(channel);
  if (!cid) return false;
  const editParams = {};
  if (getChannelName(channel) !== channelName) editParams.channel_name = channelName;
  // Descrição: compara com o cache E com o que o TS3 expôs no
  // propcache — se o canal real estiver diferente do cache (edit
  // anterior recusado, edição manual), força a atualização.
  const currentDescription = channel.channel_description
    || (channel.propcache && channel.propcache.channel_description) || '';
  if (forceDescriptionUpdate || lastDescriptionByCid.get(String(cid)) !== description || currentDescription !== description) {
    editParams.channel_description = description;
  }
  // Sem reposicionar aqui: posição é só do organizador da árvore
  // (runChannelTreeCycle), senão os ciclos brigam e a árvore muda
  // sozinha. Âncora acima serve só pra canal novo nascer no lugar.
  // Proteção vai SEPARADA (channelSetPerm), nunca no mesmo
  // channelEdit da descrição — ver applyChannelProtection.
  let edited = false;
  if (Object.keys(editParams).length > 0) {
    await teamspeak.channelEdit(cid, editParams);
    edited = true;
    if (editParams.channel_description) lastDescriptionByCid.set(String(cid), description);
  }
  await applyChannelProtection(teamspeak, channel, subscribePower, label);
  return { ok: true, cid, created: false, edited, descriptionBytes: Buffer.byteLength(description || '', 'utf8') };
};

// Vocação do highscores vem NUMÉRICA. Promovidas confirmadas em
// 2026-12-12 cruzando o top do Infernum com /api/characters/search
// (level idêntico nos dois): 5 Dylanz Betstorm = Master Sorcerer,
// 6 Luizin Tankaizi = Elder Druid (mesma vocação do Edililn),
// 7 Cai Ling = Royal Paladin, 8 Inabalavel Pzk = Elite Knight,
// 10 Ex Hetero = Exalted Monk. As não-promovidas (0-4, 9) seguem
// o padrão TFS e praticamente não aparecem num top 25 de level
// 1000+; número desconhecido vira "Vocação N", nunca chute.
const HIGHSCORE_VOCATION_NAMES = {
  0: 'None',
  1: 'Sorcerer',
  2: 'Druid',
  3: 'Paladin',
  4: 'Knight',
  5: 'Master Sorcerer',
  6: 'Elder Druid',
  7: 'Royal Paladin',
  8: 'Elite Knight',
  9: 'Monk',
  10: 'Exalted Monk',
};

const highscoreVocationName = (vocation) => {
  if (typeof vocation === 'string' && vocation.trim() && !/^\d+$/.test(vocation.trim())) {
    return sanitize(vocation);
  }
  const num = Number(vocation);
  if (Number.isFinite(num) && HIGHSCORE_VOCATION_NAMES[num]) {
    return HIGHSCORE_VOCATION_NAMES[num];
  }
  return vocation === undefined || vocation === null || vocation === ''
    ? 'Sem vocação'
    : 'Vocação ' + sanitize(vocation);
};

// Famílias de vocação do Top Players, na ordem das seções do
// canal. Não-promovida entra na seção da família (Knight em Elite
// Knight etc.); código fora da tabela vai pra seção final, sem
// inventar nome. Ícones iguais aos do Bazaar.
const TOP_PLAYERS_VOCATION_FAMILIES = [
  { title: 'Elite Knight', short: 'EK', icon: '⚔️', promotedCode: 8, codes: [8, 4] },
  { title: 'Royal Paladin', short: 'RP', icon: '🏹', promotedCode: 7, codes: [7, 3] },
  { title: 'Elder Druid', short: 'ED', icon: '🌿', promotedCode: 6, codes: [6, 2] },
  { title: 'Master Sorcerer', short: 'MS', icon: '🔮', promotedCode: 5, codes: [5, 1] },
  { title: 'Exalted Monk', short: 'EM', icon: '👊', promotedCode: 10, codes: [10, 9] },
];
const TOP_PLAYERS_UNKNOWN_FAMILY = {
  title: 'Vocação desconhecida', short: 'Outras', icon: '🔹', promotedCode: null, codes: [],
};

const topPlayersFamilyOf = (vocation) => {
  if (vocation !== undefined && vocation !== null && String(vocation).trim() !== '') {
    const num = Number(vocation);
    if (Number.isFinite(num)) {
      const byCode = TOP_PLAYERS_VOCATION_FAMILIES.find((family) => family.codes.includes(num));
      if (byCode) return byCode;
    }
    const name = highscoreVocationName(vocation);
    const byName = TOP_PLAYERS_VOCATION_FAMILIES.find(
      (family) => family.codes.some((code) => HIGHSCORE_VOCATION_NAMES[code] === name)
    );
    if (byName) return byName;
  }
  return TOP_PLAYERS_UNKNOWN_FAMILY;
};

const isPromotedOfFamily = (player, family) => {
  if (!family.promotedCode) return false;
  if (Number(player.vocation) === family.promotedCode) return true;
  return highscoreVocationName(player.vocation) === HIGHSCORE_VOCATION_NAMES[family.promotedCode];
};

const isWorldPlayer = (player) => player && player.name
  && String(player.world || WORLD).toLowerCase() === WORLD.toLowerCase();

// Paginação defensiva do highscores: páginas sequenciais (pelo
// pageLock do requestApi, sem rajada) até fechar o top 10 das 5
// vocações promovidas, acabar o ranking ou bater o teto de
// páginas. Normalmente a página 1 já vem com até 1000 jogadores
// e resolve sozinha. Falha depois da página 1 usa o parcial já
// coletado; falha na página 1 devolve o erro pra quem chama
// preservar a última descrição boa.
const fetchTopPlayersHighscores = async (api = tibiaAPI) => {
  const byName = new Map();
  let pagesRead = 0;
  let pageSize = 0;
  let totalCount = 0;
  let worldId = null;
  let partial = false;

  for (let page = 1; page <= TOP_PLAYERS_MAX_PAGES; page++) {
    const result = await api.getHighscores(page, { filterWorld: true });
    if (!result || result.error) {
      if (page === 1) {
        return result && result.error ? result : {
          error: true,
          data: { highscores: { highscore_list: [] } },
          totalCount: 0,
          worldId: null,
          pagesRead: 0,
          partial: false,
        };
      }
      partial = true;
      break;
    }

    pagesRead += 1;
    worldId = result.worldId || worldId;
    totalCount = Number(result.totalCount) || totalCount;
    const list = (result.data && result.data.highscores && result.data.highscores.highscore_list) || [];
    if (page === 1) pageSize = list.length;
    for (const player of list) {
      if (!player || !player.name) continue;
      const key = String(player.name).toLowerCase();
      if (!byName.has(key)) byName.set(key, player);
    }

    if (list.length === 0) break;
    if (totalCount > 0 && byName.size >= totalCount) break;
    const worldPlayers = [...byName.values()].filter(isWorldPlayer);
    const promotedComplete = TOP_PLAYERS_VOCATION_FAMILIES.every(
      (family) => worldPlayers.filter((player) => isPromotedOfFamily(player, family)).length
        >= TOP_PLAYERS_PER_VOCATION
    );
    if (promotedComplete) break;
    if (pageSize > 0 && list.length < pageSize) break;
  }

  return {
    data: { highscores: { highscore_list: [...byName.values()] } },
    totalCount,
    worldId,
    error: false,
    pagesRead,
    partial,
  };
};

const formatSaoPauloTimeLabel = (date = new Date()) => new Intl.DateTimeFormat('pt-BR', {
  timeZone: SERVER_SAVE_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
}).format(date);

const buildTopPlayersDescription = (highscoresResult = {}, monitoredMap = null) => {
  const result = highscoresResult || {};
  const list = (result.data && result.data.highscores && result.data.highscores.highscore_list) || [];
  const received = Array.isArray(list) ? list.length : 0;
  const pagesRead = Number(result.pagesRead) || (received > 0 ? 1 : 0);
  const partial = Boolean(result.partial);
  // Defesa: se o filtro de mundo falhar um dia, mostra só quem é
  // do mundo do bot e avisa no canal que o escopo é parcial —
  // nunca apresenta ranking global como se fosse do Infernum.
  const worldPlayers = (Array.isArray(list) ? list : [])
    .filter(isWorldPlayer)
    .sort((a, b) => (Number(a.rank) || 0) - (Number(b.rank) || 0));
  const scopePartial = received > 0 && worldPlayers.length < received;

  let description = `[b]${prefixoNatal()}🏆 TOP PLAYERS — ${WORLD}[/b]\n`;
  description += '━━━━━━━━━━━━━━━━━━\n';
  description += `Top ${TOP_PLAYERS_PER_VOCATION} por vocação do ${WORLD} por experiência (highscores do Rubinot):\n\n`;

  const emptyStats = {
    received,
    shown: 0,
    friends: 0,
    enemies: 0,
    scopePartial,
    worldId: result.worldId || null,
    pagesRead,
    partial,
    perVocation: '',
  };

  if (result.error) {
    description += 'Não consegui consultar o ranking agora. Tento de novo no próximo ciclo.\n';
    description += '\nAtualiza a cada 30 min.';
    return { description, ...emptyStats, received: 0, scopePartial: false };
  }

  if (worldPlayers.length === 0) {
    description += `Nenhum jogador do ${WORLD} no ranking consultado agora.\n`;
    description += '\nAtualiza a cada 30 min.';
    return { description, ...emptyStats };
  }

  // Agrupa por família mantendo a ordem do rank geral dentro de
  // cada seção; seção vazia é omitida, desconhecida vai no fim.
  const familiesInOrder = [...TOP_PLAYERS_VOCATION_FAMILIES, TOP_PLAYERS_UNKNOWN_FAMILY];
  const groups = familiesInOrder
    .map((family) => ({
      family,
      players: worldPlayers.filter((player) => topPlayersFamilyOf(player.vocation) === family),
    }))
    .filter((group) => group.players.length > 0);

  const medals = { 1: '🥇', 2: '🥈', 3: '🥉' };
  let shown = 0;
  let friends = 0;
  let enemies = 0;
  const perVocationParts = [];
  let sections = '';

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const { family, players } = groups[groupIndex];
    const groupShown = players.slice(0, TOP_PLAYERS_PER_VOCATION);
    shown += groupShown.length;
    perVocationParts.push(`${family.short} ${groupShown.length}`);

    if (groupIndex > 0) sections += '\n';
    const countLabel = players.length > groupShown.length
      ? `${groupShown.length} de ${players.length}`
      : String(groupShown.length);
    sections += `[b]${family.icon} ${family.title}[/b] (${countLabel})\n`;

    groupShown.forEach((player, index) => {
      const rank = Number(player.rank) || 0;
      const monitored = monitoredMap ? monitoredMap.get(String(player.name).toLowerCase()) : null;
      let marker = '';
      if (monitored && monitored.type === 'friend') {
        marker = ' 💚';
        friends += 1;
      } else if (monitored && monitored.type === 'enemy') {
        marker = ' ⚔️';
        enemies += 1;
      }
      const medal = medals[rank] ? medals[rank] + ' ' : '';
      const levelLabel = Number(player.level) > 0 ? 'lvl ' + formatNumberBR(player.level) : 'lvl —';
      const vocationName = highscoreVocationName(player.vocation);
      const vocationLabel = vocationName !== family.title ? ' ' + vocationName : '';
      const rankLabel = rank > 0 ? ` — rank geral #${formatNumberBR(rank)}` : '';
      sections += `${index + 1}. ${medal}[b]${sanitize(player.name)}[/b]${marker} — ${levelLabel}${vocationLabel} — exp ${formatExpShort(player.value)}${rankLabel}\n`;
    });
  }

  description += `Exibindo ${shown} jogadores • 💚 ${friends} friend(s) • ⚔️ ${enemies} hunted(s) • atualizado às ${formatSaoPauloTimeLabel()}\n\n`;
  description += sections;

  if (friends > 0 || enemies > 0) {
    description += '\n💚 friend monitorado • ⚔️ hunted monitorado\n';
  } else if (monitoredMap) {
    description += '\nNenhum friend/hunted monitorado no top por vocação agora.\n';
  }
  if (scopePartial) {
    description += `\n⚠️ Filtro de mundo não confirmado nesta rodada: mostrando os jogadores do ${WORLD} encontrados no ranking consultado.\n`;
  }
  if (partial) {
    description += '\n⚠️ Ranking parcial nesta rodada: uma página do highscores falhou e o canal usa o que já tinha coletado.\n';
  }
  description += '\nAtualiza a cada 30 min.';
  return {
    description,
    received,
    shown,
    friends,
    enemies,
    scopePartial,
    worldId: result.worldId || null,
    pagesRead,
    partial,
    perVocation: perVocationParts.join(', '),
  };
};

// result null = ciclo sem busca (gate de 30 min): só garante
// canal/posição/proteção com a última descrição boa, sem gastar
// requisição. Erro de API preserva a última boa; sem nenhuma,
// o canal nasce com o aviso honesto (descrição nunca vazia).
const updateTopPlayersChannel = async (teamspeak, highscoresResult, monitoredMap = null) => {
  try {
    let description = topPlayersChannelState.lastSuccessfulDescription;
    let fetchedOk = false;

    if (highscoresResult) {
      const built = buildTopPlayersDescription(highscoresResult, monitoredMap);
      if (highscoresResult.error) {
        if (!description) description = built.description;
        if (!topPlayersChannelState.errorLogged) {
          topPlayersChannelState.errorLogged = true;
          console.log(topPlayersChannelState.lastSuccessfulDescription
            ? '[EXTRAS] Top Players: API sem resposta; mantendo a última descrição até a próxima tentativa.'
            : '[EXTRAS] Top Players: erro consultando a API; canal mostra aviso e tenta no próximo ciclo.');
        }
      } else {
        description = built.description;
        fetchedOk = true;
        topPlayersChannelState.errorLogged = false;
        console.log(`[EXTRAS] Top Players: ${built.shown} exibidos do ${WORLD} (${built.perVocation}; ${built.received} recebidos em ${built.pagesRead} página(s), filtro world=${built.worldId || 'sem filtro'}${built.scopePartial ? ', escopo parcial' : ''}${built.partial ? ', ranking parcial' : ''}; ${built.friends} friend(s), ${built.enemies} hunted(s) no top).`);
      }
    }

    if (!description) {
      description = buildTopPlayersDescription({ error: true }).description;
    }

    const ensured = await ensureInfoChannel(teamspeak, {
      needle: 'top players',
      channelName: TOP_PLAYERS_CHANNEL_NAME,
      label: 'Top Players',
      description,
      anchorNeedles: ['bazaar', 'daily info'],
      anchorLabel: 'Bazaar',
      state: topPlayersChannelState,
    });
    if (ensured && fetchedOk) {
      topPlayersChannelState.lastSuccessfulDescription = description;
    }
    return ensured && !Boolean(highscoresResult && highscoresResult.error);
  } catch (error) {
    console.error('[EXTRAS] Erro atualizando o canal Top Players:', error.message || error);
    return false;
  }
};

const formatRecordDateLabel = (value) => {
  const m = parseDateValue(value);
  if (!m) return '';
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: SERVER_SAVE_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(m.toDate());
};

const buildWorldsDescription = (worldsResult = {}) => {
  const result = worldsResult || {};
  const worlds = (Array.isArray(result.worlds) ? result.worlds : [])
    .filter((world) => world && world.name)
    .sort((a, b) => (Number(b.playersOnline) || 0) - (Number(a.playersOnline) || 0));
  const totalOnline = Number(result.totalOnline) || worlds.reduce(
    (sum, world) => sum + (Number(world.playersOnline) || 0),
    0
  );
  const overallRecord = Number(result.overallRecord) || 0;
  const recordDateLabel = formatRecordDateLabel(result.overallRecordTime);
  const ownWorldIndex = worlds.findIndex(
    (world) => String(world.name).toLowerCase() === WORLD.toLowerCase()
  );
  const ownWorld = ownWorldIndex >= 0 ? worlds[ownWorldIndex] : null;

  let description = '[b]' + prefixoNatal() + '🌎 STATUS DOS MUNDOS — RUBINOT[/b]\n';
  description += '━━━━━━━━━━━━━━━━━━\n';

  if (result.error) {
    description += 'Não consegui consultar os mundos agora. Tento de novo no próximo ciclo.\n';
    description += '\nAtualiza a cada 10 min.';
    return {
      description,
      worlds: 0,
      totalOnline: 0,
      ownWorldOnline: null,
      ownWorldLocked: null,
    };
  }

  if (worlds.length === 0) {
    description += 'Nenhum mundo retornado pela API agora.\n';
    description += '\nAtualiza a cada 10 min.';
    return {
      description,
      worlds: 0,
      totalOnline: 0,
      ownWorldOnline: null,
      ownWorldLocked: null,
    };
  }

  description += `👥 Total online: [b]${formatNumberBR(totalOnline)}[/b]`;
  if (overallRecord > 0) {
    description += ` • 🏆 Recorde geral: [b]${formatNumberBR(overallRecord)}[/b]`;
    if (recordDateLabel) description += ` (${recordDateLabel})`;
  }
  description += '\n';
  if (ownWorld) {
    description += `⭐ [b]${sanitize(ownWorld.name)}[/b]: [b]${formatNumberBR(ownWorld.playersOnline)}[/b] online — ${ownWorldIndex + 1}º de ${worlds.length} mundos\n`;
  }
  description += '\n';

  for (const world of worlds) {
    const isOwnWorld = String(world.name).toLowerCase() === WORLD.toLowerCase();
    const pvpLabel = sanitize(world.pvpTypeLabel || world.pvpType || '');
    const lockedLabel = world.locked ? '🔒 locked' : '🔓 aberto';
    const nameLabel = isOwnWorld ? `⭐ [b]${sanitize(world.name)}[/b]` : `[b]${sanitize(world.name)}[/b]`;
    description += `• ${nameLabel} — ${formatNumberBR(world.playersOnline)} online${pvpLabel ? ' — ' + pvpLabel : ''} — ${lockedLabel}\n`;
  }

  description += '\nAtualiza a cada 10 min.';
  return {
    description,
    worlds: worlds.length,
    totalOnline,
    ownWorldOnline: ownWorld ? Number(ownWorld.playersOnline) || 0 : null,
    ownWorldLocked: ownWorld ? Boolean(ownWorld.locked) : null,
  };
};

const updateWorldsChannel = async (teamspeak, worldsResult) => {
  try {
    const built = buildWorldsDescription(worldsResult);
    let description = built.description;
    const apiError = Boolean(worldsResult && worldsResult.error);

    if (apiError) {
      if (worldsChannelState.lastSuccessfulDescription) {
        description = worldsChannelState.lastSuccessfulDescription;
      }
      if (!worldsChannelState.errorLogged) {
        worldsChannelState.errorLogged = true;
        console.log(worldsChannelState.lastSuccessfulDescription
          ? '[EXTRAS] Status dos Mundos: API sem resposta; mantendo a última descrição até a próxima tentativa.'
          : '[EXTRAS] Status dos Mundos: erro consultando a API; canal mostra aviso e tenta no próximo ciclo.');
      }
    } else {
      worldsChannelState.errorLogged = false;
      const ownLabel = built.ownWorldOnline === null
        ? `${WORLD} não veio na lista`
        : `${WORLD} ${formatNumberBR(built.ownWorldOnline)} online (${built.ownWorldLocked ? 'locked' : 'aberto'})`;
      console.log(`[EXTRAS] Status dos Mundos: ${built.worlds} mundos, total online ${formatNumberBR(built.totalOnline)}, ${ownLabel}.`);
    }

    const ensured = await ensureInfoChannel(teamspeak, {
      needle: 'status dos mundos',
      channelName: WORLDS_CHANNEL_NAME,
      label: 'Status dos Mundos',
      description,
      anchorNeedles: ['top players', 'bazaar', 'daily info'],
      anchorLabel: 'Top Players',
      state: worldsChannelState,
    });
    if (ensured && !apiError) {
      worldsChannelState.lastSuccessfulDescription = description;
    }
    return ensured && !apiError;
  } catch (error) {
    console.error('[EXTRAS] Erro atualizando o canal Status dos Mundos:', error.message || error);
    return false;
  }
};

/* ---------------- aviso de volta do server save ---------------- */

// Data BRT (AAAA-MM-DD) e minutos do dia, pra janela do aviso.
const saoPauloDateKey = (now = moment()) => {
  const parts = getSaoPauloParts(now.toDate());
  const pad = (value) => String(value).padStart(2, '0');
  return parts.year + '-' + pad(parts.month) + '-' + pad(parts.day);
};

// Decisão pura (simulável): avisa 1x por dia, só depois das 10:00,
// com o mundo online e tendo visto o offline pós-SS de hoje (ou
// pelo fallback das 10:15, pra boot/restart durante o SS). Antes
// das 10:00 nunca avisa: online ali é pré-fechamento, não volta.
const decideServerSaveAnnouncement = ({ onlineCount, now = moment(), announcedDate = null, offlineSeenDate = null }) => {
  const parts = getSaoPauloParts(now.toDate());
  const minutes = parts.hour * 60 + parts.minute;
  const dateKey = saoPauloDateKey(now);
  const inWindow = minutes >= SERVER_SAVE_ANNOUNCE_START_MINUTES
    && minutes <= SERVER_SAVE_ANNOUNCE_END_MINUTES;
  const online = Number(onlineCount) > 0;
  const sawOfflineAfterSave = offlineSeenDate === dateKey;
  const announce = online
    && minutes >= SERVER_SAVE_TIME_MINUTES
    && minutes <= SERVER_SAVE_ANNOUNCE_END_MINUTES
    && announcedDate !== dateKey
    && (sawOfflineAfterSave || minutes >= SERVER_SAVE_ANNOUNCE_FALLBACK_MINUTES);
  return {
    announce,
    online,
    inWindow,
    minutes,
    dateKey,
  };
};

const buildServerSaveReturnMessage = (onlineCount, now = moment()) => {
  const timeLabel = new Intl.DateTimeFormat('pt-BR', {
    timeZone: SERVER_SAVE_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now.toDate());
  return prefixoNatal(now.toDate())
    + '🟢 [b]' + sanitize(WORLD) + ' voltou do server save![/b] '
    + 'São ' + timeLabel + ' e já tem [b]' + formatNumberBR(onlineCount)
    + '[/b] online no mundo. Bom jogo! 🎮';
};

// Mensagem de texto no canal de entrada (RubinOT), sem poke em
// massa. TargetMode CHANNEL = 2 na ts3-nodejs-library.
const sendEntryChannelMessage = async (teamspeak, message) => {
  if (!teamspeak || typeof teamspeak.sendTextMessage !== 'function') return false;
  const channels = await teamspeak.channelList();
  const entryChannel = (channels || []).find(
    (channel) => getChannelName(channel).trim().toLowerCase() === 'rubinot'
  ) || findChannelInList(channels, 'rubinot');
  const cid = entryChannel ? getChannelCid(entryChannel) : 0;
  if (!cid) {
    console.log('[EXTRAS] Servidor voltou do server save, mas não achei o canal de entrada pra avisar.');
    return false;
  }
  await teamspeak.sendTextMessage(message, 2, cid);
  return true;
};

const checkServerSaveReturn = async (teamspeak, worlds, worldStatus, state, now = moment()) => {
  // Online do próprio mundo: lista de mundos primeiro, status do
  // Daily Info de reserva. API fora = desconhecido, não mexe.
  let onlineCount = null;
  if (worlds && !worlds.error && Array.isArray(worlds.worlds)) {
    const ownWorld = worlds.worlds.find(
      (world) => world && String(world.name).toLowerCase() === WORLD.toLowerCase()
    );
    if (ownWorld) onlineCount = Number(ownWorld.playersOnline) || 0;
  }
  if (onlineCount === null && isUsableWorldStatus(worldStatus)) {
    onlineCount = Number(worldStatus.playersOnline) || 0;
  }
  if (onlineCount === null) return state;

  const decision = decideServerSaveAnnouncement({
    onlineCount,
    now,
    announcedDate: state.serverSaveAnnouncedDate || null,
    offlineSeenDate: state.serverSaveOfflineDate || null,
  });

  if (!decision.online) {
    if (state.serverSaveWorldOnline !== false) {
      console.log('[EXTRAS] ' + WORLD + ' offline/fechado (server save ou manutenção).');
    }
    // Só o offline visto já depois das 10:00 conta como fechamento
    // do SS de hoje; offline antes disso não libera aviso nenhum.
    const offlineSeen = decision.minutes >= SERVER_SAVE_TIME_MINUTES
      && decision.minutes <= SERVER_SAVE_ANNOUNCE_END_MINUTES
      ? decision.dateKey
      : (state.serverSaveOfflineDate || null);
    return { ...state, serverSaveWorldOnline: false, serverSaveOfflineDate: offlineSeen };
  }

  if (!decision.announce) {
    return { ...state, serverSaveWorldOnline: true };
  }

  const message = buildServerSaveReturnMessage(onlineCount, now);
  let sent = false;
  try {
    // Igual SPK: PM em massa pra todo mundo online no TS (mensagem
    // só no canal de entrada passa despercebida). Canal de entrada
    // continua como registro visível pra quem entrar depois.
    await sendMassPrivateMessage(teamspeak, message);
    sent = true;
    await sendEntryChannelMessage(teamspeak, message);
  } catch (error) {
    console.error('[EXTRAS] Erro avisando volta do server save:', error.message || error);
  }
  if (!sent) {
    // Não marca como avisado: próximo ciclo dentro da janela tenta
    // de novo.
    return { ...state, serverSaveWorldOnline: true };
  }

  console.log('[EXTRAS] Servidor voltou do server save: ' + WORLD + ' com '
    + formatNumberBR(onlineCount) + ' online, aviso por PM em massa + canal de entrada.');
  return {
    ...state,
    serverSaveWorldOnline: true,
    serverSaveAnnouncedDate: decision.dateKey,
  };
};

/* ---------------- alertas ---------------- */

const sendAlert = async (teamspeak, poke, pm) => {
  console.log('[EXTRAS ALERTA] ' + poke);
  if (!teamspeak) return;
  await sendMassPoke(teamspeak, pokeText(poke));
  await sendMassPrivateMessage(teamspeak, pm);
};

const checkNewsAlerts = async (teamspeak, news, state) => {
  if (!news) return state;
  const items = [
    ...(news.tickers || []).map((item) => normalizeNewsItem(item, 't')),
    ...(news.articles || []).map((item) => normalizeNewsItem(item, 'a')),
  ].filter(Boolean);

  const seen = new Set(state.newsSeenIds || []);
  const fresh = items.filter((item) => !seen.has(item.key));

  if (state.newsSeenIds === undefined) {
    // Primeiro boot: só registra, sem avisar notícia antiga.
    console.log('[EXTRAS] Notícias: estado inicial registrado (' + items.length + ' itens), sem alerta retroativo.');
  } else {
    for (const item of fresh.slice(0, MAX_NEWS_ALERTS_PER_CYCLE)) {
      const isEvent = String(item.category).toLowerCase().includes('event');
      const icon = isEvent ? '🎉' : '📰';
      const dateLabel = formatDateBR(item.date);
      await sendAlert(
        teamspeak,
        `${icon} [${item.category}] ${item.title}`,
        `${icon} [b]${isEvent ? 'EVENTO NOVO' : 'NOTÍCIA NOVA'} — RUBINOT[/b]\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `[b][${item.category}][/b] ${item.title}` +
        (dateLabel ? `\n📅 ${dateLabel}` : '') +
        `\n\nDetalhes no canal Daily Info e no site do Rubinot.`
      );
    }
    if (fresh.length > MAX_NEWS_ALERTS_PER_CYCLE) {
      console.log('[EXTRAS] Notícias: ' + fresh.length + ' novas, avisei as ' + MAX_NEWS_ALERTS_PER_CYCLE + ' primeiras (resto só registrado).');
    }
  }

  const nextSeen = capKeys([...(state.newsSeenIds || []), ...items.map((item) => item.key)]);
  return { ...state, newsSeenIds: [...new Set(nextSeen)] };
};

const checkChangelogAlert = async (teamspeak, changelog, state) => {
  const versions = changelogVersions(changelog);
  if (!versions.serverId && !versions.clientId) return state;

  if (state.changelogServerId === undefined && state.changelogClientId === undefined) {
    console.log('[EXTRAS] Changelog: estado inicial registrado (servidor ' + (versions.server || '?') + ', cliente ' + (versions.client || '?') + '), sem alerta retroativo.');
    return { ...state, changelogServerId: versions.serverId, changelogClientId: versions.clientId };
  }

  const serverChanged = versions.serverId && state.changelogServerId && versions.serverId !== state.changelogServerId;
  const clientChanged = versions.clientId && state.changelogClientId && versions.clientId !== state.changelogClientId;

  if (serverChanged || clientChanged) {
    const parts = [];
    if (serverChanged) parts.push('Servidor v' + sanitize(versions.server || 'nova'));
    if (clientChanged) parts.push('Cliente v' + sanitize(versions.client || 'nova'));
    await sendAlert(
      teamspeak,
      '🛠️ Rubinot atualizado: ' + parts.join(' • '),
      `🛠️ [b]RUBINOT ATUALIZADO[/b]\n━━━━━━━━━━━━━━━━━━\n` +
      parts.map((part) => '• ' + part).join('\n') +
      `\n\nNotas completas no site do Rubinot.`
    );
  }

  return {
    ...state,
    changelogServerId: versions.serverId || state.changelogServerId,
    changelogClientId: versions.clientId || state.changelogClientId,
  };
};

const getMonitoredMap = async () => {
  const monitored = await Characters.find({ type: { $in: ['friend', 'enemy'] } }).lean();
  const map = new Map();
  for (const char of monitored || []) {
    if (char.characterName) map.set(char.characterName.toLowerCase(), char);
  }
  return map;
};

// Pro destaque no Top Players: sem Mongo conectado, devolve null
// (desconhecido) em vez de esperar o buffer do mongoose ou fingir
// que ninguém é monitorado. Erro de leitura também vira null —
// o canal sai sem destaque naquele ciclo, sem travar o resto.
const getMonitoredMapSafe = async () => {
  if (!mongoose.connection || mongoose.connection.readyState !== 1) return null;
  try {
    return await getMonitoredMap();
  } catch (error) {
    console.error('[EXTRAS] Erro lendo monitorados pro Top Players:', error.message || error);
    return null;
  }
};

const itemCharName = (item) => {
  const name = pick(item, ['name', 'characterName', 'character', 'playerName', 'mainCharacter', 'main_character']);
  return typeof name === 'string' ? name : null;
};

const checkBanAlerts = async (teamspeak, bans, state, monitoredMap) => {
  const seen = new Set(state.bansAlertedKeys || []);
  const keys = [];

  for (const ban of bans || []) {
    const name = itemCharName(ban);
    if (!name) continue;
    const reason = sanitize(pick(ban, ['reason', 'rule', 'description']) || '');
    const date = pick(ban, ['date', 'createdAt', 'bannedAt', 'time']);
    const key = name.toLowerCase() + '::' + String(date || '') + '::' + reason;
    keys.push(key);

    const monitored = monitoredMap.get(name.toLowerCase());
    if (!monitored || seen.has(key)) continue;
    if (state.bansAlertedKeys === undefined) continue; // baseline, sem retroativo

    const tag = monitored.type === 'enemy' ? 'HUNTED' : 'FRIEND';
    const permanent = Boolean(pick(ban, ['permanent', 'isPermanent']));
    const expires = pick(ban, ['expiresAt', 'expiration', 'endDate', 'until']);
    const expiresLabel = permanent ? 'PERMANENTE' : (formatDateBR(expires) ? 'até ' + formatDateBR(expires) : 'duração não informada');
    const dateLabel = formatDateBR(date);

    await sendAlert(
      teamspeak,
      `🚫 [BAN] [${tag}] ${name} foi banido!`,
      `🚫 [b]BAN DETECTADO[/b]\n━━━━━━━━━━━━━━━━━━\n` +
      `Personagem: [b]${sanitize(name)}[/b] ([b]${tag}[/b])\n` +
      (reason ? `Motivo/regra: [b]${reason}[/b]\n` : '') +
      `Duração: [b]${expiresLabel}[/b]` +
      (dateLabel ? `\n📅 ${dateLabel}` : '')
    );
  }

  if (state.bansAlertedKeys === undefined) {
    console.log('[EXTRAS] Bans: estado inicial registrado (' + keys.length + ' bans), sem alerta retroativo.');
  }
  const nextSeen = capKeys([...(state.bansAlertedKeys || []), ...keys]);
  return { ...state, bansAlertedKeys: [...new Set(nextSeen)] };
};

const checkTransferAlerts = async (teamspeak, transfers, state, monitoredMap) => {
  const seen = new Set(state.transfersAlertedKeys || []);
  const keys = [];

  for (const transfer of transfers || []) {
    const name = itemCharName(transfer);
    if (!name) continue;
    const fromWorld = pick(transfer, ['fromWorld', 'worldFrom', 'origin', 'sourceWorld', 'from']) || '';
    const toWorld = pick(transfer, ['toWorld', 'worldTo', 'destination', 'targetWorld', 'to']) || '';
    const date = pick(transfer, ['date', 'createdAt', 'time', 'transferredAt']);
    const key = name.toLowerCase() + '::' + String(fromWorld) + '->' + String(toWorld) + '::' + String(date || '');
    keys.push(key);

    const monitored = monitoredMap.get(name.toLowerCase());
    if (!monitored || seen.has(key)) continue;
    if (state.transfersAlertedKeys === undefined) continue; // baseline

    const entered = String(toWorld).toLowerCase() === WORLD.toLowerCase();
    const left = String(fromWorld).toLowerCase() === WORLD.toLowerCase();
    if (!entered && !left) continue;

    const tag = monitored.type === 'enemy' ? 'HUNTED' : 'FRIEND';
    const level = Number(transfer.level) || 0;
    const dateLabel = formatDateBR(date);
    const direction = entered
      ? `entrou no ${WORLD} (veio de ${sanitize(fromWorld) || 'outro mundo'})`
      : `saiu do ${WORLD} (foi pra ${sanitize(toWorld) || 'outro mundo'})`;

    await sendAlert(
      teamspeak,
      `🔀 [TRANSFER] [${tag}] ${name} ${entered ? 'ENTROU no' : 'SAIU do'} ${WORLD}!`,
      `🔀 [b]TRANSFER DETECTADO[/b]\n━━━━━━━━━━━━━━━━━━\n` +
      `Personagem: [b]${sanitize(name)}[/b] ([b]${tag}[/b])${level > 0 ? ' — level ' + level : ''}\n` +
      `Movimento: [b]${direction}[/b]` +
      (dateLabel ? `\n📅 ${dateLabel}` : '')
    );
  }

  if (state.transfersAlertedKeys === undefined) {
    console.log('[EXTRAS] Transfers: estado inicial registrado (' + keys.length + ' transfers), sem alerta retroativo.');
  }
  const nextSeen = capKeys([...(state.transfersAlertedKeys || []), ...keys]);
  return { ...state, transfersAlertedKeys: [...new Set(nextSeen)] };
};


/* ---------------- canais portados do SPK ---------------- */
// Last Deaths / Hunted / Transferências / Bans / War: mesmo desenho
// do SPK (canal, ícone no nome, subscribe 20 nos sensíveis), dados da
// API do Rubinot. Sem WhatsApp/portal.

const monitoredTag = (monitoredMap, name) => {
  const m = monitoredMap && monitoredMap.get(String(name || '').toLowerCase());
  return m ? (m.type === 'enemy' ? ' ⚔️' : ' 💚') : '';
};

export const formatCaptureLatency = (sec) => {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return '';
  const total = Math.max(0, Math.round(Number(sec)));
  if (total < 60) return '[' + total + 's] ';
  return '[' + Math.floor(total / 60) + 'min' + String(total % 60).padStart(2, '0') + 's] ';
};
const deathKey = (d) => [String(d.victim || '').toLowerCase(), String(d.time || ''), String(d.killed_by || '').toLowerCase(), String(d.level || '')].join('|');
// Carimba a PRIMEIRA vez que o bot viu cada morte (persistido no
// Mongo): [Xs] = morte -> captura, igual SPK. Mortes já existentes
// no primeiro boot são baseline e ficam sem colchete (não inventa).
const stampDeaths = async (deaths, now = moment()) => {
  const coll = getStateCollection();
  if (lastDeathsSeen === null) {
    lastDeathsSeen = new Map();
    if (coll) {
      try {
        const doc = await coll.findOne({ key: 'last-deaths-latency' });
        if (doc && doc.entries) {
          for (const [k, v] of Object.entries(doc.entries)) lastDeathsSeen.set(k, v);
          lastDeathsBaselineDone = true;
        }
      } catch (e) { console.error('[LAST DEATHS] Erro lendo latências:', e.message || e); }
    }
  }
  let changed = false;
  const enriched = (deaths || []).map((d) => {
    if (!d || !d.victim) return d;
    const key = deathKey(d);
    if (!lastDeathsSeen.has(key)) {
      const t = parseDateValue(d.time);
      const latencySec = lastDeathsBaselineDone && t
        ? Math.max(0, Math.round((now.valueOf() - t.valueOf()) / 1000)) : null;
      lastDeathsSeen.set(key, { detectedAt: now.toISOString(), latencySec });
      changed = true;
      if (latencySec !== null && latencySec <= 180) console.log('[LAST DEATHS] ' + formatCaptureLatency(latencySec).trim() + ' ' + d.victim + ' ' + (Number(d.level) || '?') + ' — ' + (d.killed_by || 'unknown'));
    }
    const seen = lastDeathsSeen.get(key);
    return { ...d, detectedAt: seen.detectedAt, latencySec: seen.latencySec };
  });
  if (!lastDeathsBaselineDone) { lastDeathsBaselineDone = true; changed = true; }
  if (changed && coll) {
    // Poda: só mortes de ~2 dias pra trás.
    const cutoff = now.clone().subtract(2, 'days').valueOf();
    for (const [k, v] of lastDeathsSeen) {
      const t = Number(k.split('|')[1]);
      if (Number.isFinite(t) && t > 0 && (t > 100000000000 ? t : t * 1000) < cutoff) lastDeathsSeen.delete(k);
    }
    try {
      await coll.updateOne({ key: 'last-deaths-latency' },
        { $set: { key: 'last-deaths-latency', entries: Object.fromEntries(lastDeathsSeen), updatedAt: new Date() } },
        { upsert: true });
    } catch (e) { console.error('[LAST DEATHS] Erro salvando latências:', e.message || e); }
  }
  return enriched;
};


// A API /api/deaths é GLOBAL (todos os mundos): a página 1 tem só
// as 50 mortes mais recentes de todos os servidores. Em 2026-12-14
// 09:15 só 1 era do Infernum, então filtrar só a página 1 fazia o
// canal mostrar 1 PvP / 0 PvE e perder as mortes anteriores.
// Correção: backfill das páginas disponíveis no boot + feed
// persistido no Mongo acumulando só mortes do mundo desde o SS.
// O ciclo de 15s lê a página 1 e mescla; nunca encolhe o feed.
const LAST_DEATHS_MAX_PAGES = 6;
const LAST_DEATHS_FEED_MAX = 1000;

const currentServerSaveStart = (now = moment()) => getNextServerSaveMoment(now).clone().subtract(1, 'day');

const isWorldDeath = (d) => {
  const w = pick(d, ['world', 'worldName', 'world_name']);
  return !w || String(w).toLowerCase() === WORLD.toLowerCase();
};

const loadLastDeathsFeed = async (now = moment()) => {
  const ssStart = currentServerSaveStart(now);
  const cycleStart = ssStart.toISOString();
  if (lastDeathsFeed !== null && lastDeathsFeedCycleStart === cycleStart) return ssStart;
  lastDeathsFeed = new Map();
  lastDeathsFeedCycleStart = cycleStart;
  lastDeathsBackfillDone = false;
  const coll = getStateCollection();
  if (coll) {
    try {
      const doc = await coll.findOne({ key: 'last-deaths-feed' });
      if (doc && doc.cycleStart === cycleStart && Array.isArray(doc.deaths)) {
        for (const d of doc.deaths) {
          if (d && d.victim && isWorldDeath(d)) lastDeathsFeed.set(deathKey(d), d);
        }
        lastDeathsBackfillDone = Boolean(doc.backfillDone);
      }
    } catch (e) { console.error('[LAST DEATHS] Erro lendo feed acumulado:', e.message || e); }
  }
  return ssStart;
};

const persistLastDeathsFeed = async () => {
  const coll = getStateCollection();
  if (!coll || lastDeathsFeed === null) return;
  const deaths = [...lastDeathsFeed.values()]
    .sort((a, b) => (parseDateValue(b.time)?.valueOf() || 0) - (parseDateValue(a.time)?.valueOf() || 0))
    .slice(0, LAST_DEATHS_FEED_MAX);
  lastDeathsFeed = new Map(deaths.map((d) => [deathKey(d), d]));
  try {
    await coll.updateOne({ key: 'last-deaths-feed' },
      { $set: { key: 'last-deaths-feed', cycleStart: lastDeathsFeedCycleStart, backfillDone: lastDeathsBackfillDone, deaths, updatedAt: new Date() } },
      { upsert: true });
  } catch (e) { console.error('[LAST DEATHS] Erro salvando feed acumulado:', e.message || e); }
};

const fetchLastDeathsFeed = async () => {
  if (lastDeathsFetchPromise) return lastDeathsFetchPromise;
  lastDeathsFetchPromise = (async () => {
    const now = moment();
    const ssStart = await loadLastDeathsFeed(now);
    const pagesToFetch = lastDeathsBackfillDone ? 1 : LAST_DEATHS_MAX_PAGES;
    let rawCount = 0;
    let worldCount = 0;
    let newCount = 0;
    let pagesFetched = 0;
    let apiFailed = false;

    for (let page = 1; page <= pagesToFetch; page++) {
      const deaths = await tibiaAPI.getGlobalDeaths(page);
      if (!Array.isArray(deaths) || deaths.length === 0) {
        if (page === 1) apiFailed = true;
        break;
      }
      pagesFetched += 1;
      rawCount += deaths.length;
      const worldDeaths = deaths.filter((d) => d && d.victim && isWorldDeath(d)
        && (!parseDateValue(d.time) || parseDateValue(d.time).isSameOrAfter(ssStart)));
      worldCount += worldDeaths.length;

      // Carimba só o que é novo. Backfill histórico entra sem [Xs]
      // (não inventa captura); morte fresca da página 1 carimba.
      const fresh = worldDeaths.filter((d) => !lastDeathsFeed.has(deathKey(d)));
      if (fresh.length) {
        const stamped = await stampDeaths(fresh, now);
        for (const d of stamped) {
          const t = parseDateValue(d.time);
          const ageSec = t ? Math.max(0, Math.round((now.valueOf() - t.valueOf()) / 1000)) : null;
          const latencySec = page === 1 && ageSec !== null && ageSec <= 180 ? d.latencySec : null;
          lastDeathsFeed.set(deathKey(d), { ...d, latencySec });
          newCount += 1;
        }
      }
      if (deaths.length < 50) break;
    }

    if (!apiFailed && pagesToFetch > 1) lastDeathsBackfillDone = true;
    // Poda só o que ficou antes do SS atual; nunca encolhe por
    // página global ter empurrado morte do Infernum pra fora.
    for (const [key, d] of lastDeathsFeed) {
      const t = parseDateValue(d.time);
      if (t && t.isBefore(ssStart)) lastDeathsFeed.delete(key);
    }
    await persistLastDeathsFeed();
    const feed = [...lastDeathsFeed.values()]
      .sort((a, b) => (parseDateValue(b.time)?.valueOf() || 0) - (parseDateValue(a.time)?.valueOf() || 0));
    const pvp = feed.filter((d) => d.is_player).length;
    console.log('[LAST DEATHS] API global: ' + rawCount + ' mortes em ' + pagesFetched + ' página(s), '
      + worldCount + ' do ' + WORLD + ' na leitura, +' + newCount + ' novas; feed desde o SS: '
      + feed.length + ' (PvP ' + pvp + ' / PvE ' + (feed.length - pvp) + ')'
      + (apiFailed ? ' — API falhou, mantendo feed acumulado' : '') + '.');
    return feed;
  })();
  try { return await lastDeathsFetchPromise; }
  finally { lastDeathsFetchPromise = null; }
};

const normalizeGuildName = (value) => {
  const raw = typeof value === 'string' ? value : (value && (value.name || value.guildName || value.guild_name)) || '';
  const clean = sanitize(raw).trim();
  if (!clean || /^(null|undefined|none|sem guild)$/i.test(clean)) return '';
  const ranked = clean.match(/^(?:leader|vice leader|member|recruit|elder|founder|owner) of the (.+)$/i);
  return ranked ? ranked[1].trim() : clean;
};

const deathVocation = (d, monitoredMap) => {
  const monitored = monitoredMap && monitoredMap.get(String(d.victim || '').toLowerCase());
  const raw = pick(d, ['vocation', 'victim_vocation', 'victimVocation', 'characterVocation', 'playerVocation'])
    || (monitored && monitored.vocation) || '';
  if (!raw || /^none$/i.test(String(raw).trim())) return '';
  const vocation = highscoreVocationName(raw);
  return vocation === 'Sem vocação' ? '' : vocation;
};

const deathGuild = (d, monitoredMap) => {
  const monitored = monitoredMap && monitoredMap.get(String(d.victim || '').toLowerCase());
  return normalizeGuildName(pick(d, ['guild', 'victim_guild', 'victimGuild', 'guildName', 'guild_name']))
    || normalizeGuildName(monitored && (monitored.actualGuild || monitored.guildName));
};

const deathResidence = (d, monitoredMap) => {
  const monitored = monitoredMap && monitoredMap.get(String(d.victim || '').toLowerCase());
  const raw = pick(d, ['residence', 'victim_residence', 'victimResidence', 'city'])
    || (monitored && monitored.residence) || '';
  const clean = sanitize(raw).trim();
  return /^(null|undefined|none|unknown|desconhecida)$/i.test(clean) ? '' : clean;
};

const selectDisplayedDeaths = (deaths, now = moment()) => {
  const ssStart = getNextServerSaveMoment(now).clone().subtract(1, 'day');
  const list = (deaths || []).filter((d) => {
    if (!d || !d.victim) return false;
    const w = pick(d, ['world', 'worldName', 'world_name']);
    if (w && String(w).toLowerCase() !== WORLD.toLowerCase()) return false;
    const t = parseDateValue(d.time);
    return !t || t.isSameOrAfter(ssStart);
  });
  list.sort((a, b) => (parseDateValue(b.time)?.valueOf() || 0) - (parseDateValue(a.time)?.valueOf() || 0));
  return {
    list,
    pvp: list.filter((d) => d.is_player),
    pve: list.filter((d) => !d.is_player),
  };
};

// A API de mortes traz vítima/level/killer, mas nem sempre vocação
// e guild. Completa SÓ as mortes exibidas (25 PvP + 25 PvE), com
// cache por personagem e teto de consultas por ciclo pra não
// segurar o ciclo de 15s nem a fila da API. O carimbo [Xs] já foi
// feito antes (stampDeaths), então enriquecer não mexe na latência.
export const enrichDeaths = async (deaths, monitoredMap, now = moment(), maxLookups = 4) => {
  const { pvp, pve } = selectDisplayedDeaths(deaths, now);
  const displayed = [...pvp.slice(0, LAST_DEATHS_PER_SECTION), ...pve.slice(0, LAST_DEATHS_PER_SECTION)];
  const infoByName = new Map();
  for (const d of displayed) {
    const key = String(d.victim).toLowerCase();
    const cached = deathCharacterCache.get(key);
    const current = infoByName.get(key) || { vocation: '', guild: '', residence: '', complete: false };
    infoByName.set(key, {
      vocation: current.vocation || deathVocation(d, monitoredMap) || (cached && cached.vocation) || '',
      guild: current.guild || deathGuild(d, monitoredMap) || (cached && cached.guild) || '',
      residence: current.residence || deathResidence(d, monitoredMap) || (cached && cached.residence) || '',
      complete: current.complete || Boolean(cached && cached.complete),
    });
  }

  let lookups = 0;
  for (const d of displayed) {
    if (lookups >= maxLookups) break;
    const key = String(d.victim).toLowerCase();
    const info = infoByName.get(key);
    if (!info || (info.vocation && (info.complete || (info.guild && info.residence)))) continue;
    const cached = deathCharacterCache.get(key);
    if (cached && !cached.complete && Date.now() - cached.checkedAt < 600000) continue;
    lookups += 1;
    let found = null;
    try {
      const result = typeof tibiaAPI.getCharacterInformation === 'function'
        ? await tibiaAPI.getCharacterInformation(d.victim)
        : null;
      const charInfo = (result && result.info) || result || {};
      const vocation = charInfo.vocation && !/^none$/i.test(String(charInfo.vocation).trim())
        ? highscoreVocationName(charInfo.vocation) : '';
      const world = String(charInfo.world || '').trim();
      if (Number(charInfo.level) > 0 && vocation && vocation !== 'Sem vocação'
        && (!world || world.toLowerCase() === WORLD.toLowerCase())) {
        found = { vocation, guild: normalizeGuildName(charInfo.guild), residence: sanitize(charInfo.residence || charInfo.city || '').trim(), complete: true, checkedAt: Date.now() };
      }
    } catch (e) { /* morte continua com o que já tinha; tenta de novo em 10 min */ }
    const entry = found || { vocation: info.vocation || '', guild: info.guild || '', residence: info.residence || '', complete: false, checkedAt: Date.now() };
    deathCharacterCache.set(key, entry);
    infoByName.set(key, {
      vocation: entry.vocation || info.vocation || '',
      guild: entry.guild || info.guild || '',
      residence: entry.residence || info.residence || '',
      complete: Boolean(entry.complete),
    });
  }
  while (deathCharacterCache.size > 500) {
    deathCharacterCache.delete(deathCharacterCache.keys().next().value);
  }

  return (deaths || []).map((d) => {
    if (!d || !d.victim) return d;
    const info = infoByName.get(String(d.victim).toLowerCase());
    return {
      ...d,
      vocation: (info && info.vocation) || deathVocation(d, monitoredMap) || d.vocation || '',
      guild: (info && info.guild) || deathGuild(d, monitoredMap) || d.guild || '',
      residence: (info && info.residence) || deathResidence(d, monitoredMap) || d.residence || '',
    };
  });
};

export const buildLastDeathsDescription = (deaths, monitoredMap, now = moment()) => {
  const { pvp, pve } = selectDisplayedDeaths(deaths, now);
  const line = (d) => {
    const t = parseDateValue(d.time);
    const hora = t ? t.format('HH:mm:ss') : '--:--:--';
    const killer = sanitize(d.killed_by || 'unknown');
    const extra = d.mostdamage_by && d.mostdamage_by !== d.killed_by ? ' + ' + sanitize(d.mostdamage_by) : '';
    const vocation = deathVocation(d, monitoredMap);
    const guild = deathGuild(d, monitoredMap);
    const residence = deathResidence(d, monitoredMap);
    return `• ${formatCaptureLatency(d.latencySec)}[${hora}] [b]${sanitize(d.victim)}[/b]${monitoredTag(monitoredMap, d.victim)} lvl ${Number(d.level) || '?'}${vocation ? ' ' + vocation : ''}${guild ? ' (' + guild + ')' : ''}${residence ? ' 🏰 ' + residence : ''} — ${killer}${extra}`;
  };
  // Últimas 25 de cada. Com 800 online a API traz morte sem parar,
  // mas a descrição fica limitada e segura: se nomes/guilds longos
  // passarem do teto, corta as mais antigas exibidas até caber.
  let pvpShown = pvp.slice(0, LAST_DEATHS_PER_SECTION);
  let pveShown = pve.slice(0, LAST_DEATHS_PER_SECTION);
  const build = () => {
    let desc = `${prefixoNatal()}💀 [b]LAST DEATHS — ${WORLD}[/b]\n━━━━━━━━━━━━━━━━━━\n`;
    desc += `⚔️ [b]PvP — últimas ${pvpShown.length} de ${pvp.length} desde o server save[/b]\n` + (pvpShown.map(line).join('\n') || 'Nenhuma morte PvP desde o server save.') + '\n\n';
    desc += `🐉 [b]PvE — últimas ${pveShown.length} de ${pve.length} desde o server save[/b]\n` + (pveShown.map(line).join('\n') || 'Nenhuma morte PvE desde o server save.');
    desc += `\n\n[Xs] = tempo de captura (morte → bot viu) • 💚 friend • ⚔️ hunted • reseta no server save (10:00)\nAtualizado ${now.format('DD/MM HH:mm:ss')} • a cada 15s`;
    return desc;
  };
  let desc = build();
  while (Buffer.byteLength(desc, 'utf8') > LAST_DEATHS_MAX_DESCRIPTION_BYTES && (pvpShown.length > 1 || pveShown.length > 1)) {
    if (pveShown.length >= pvpShown.length && pveShown.length > 1) pveShown = pveShown.slice(0, -1);
    else if (pvpShown.length > 1) pvpShown = pvpShown.slice(0, -1);
    else pveShown = pveShown.slice(0, -1);
    desc = build();
  }
  return desc;
};

export const buildTransfersDescription = (transfers, monitoredMap, now = moment()) => {
  const chegou = []; const saiu = [];
  for (const tr of transfers || []) {
    const name = itemCharName(tr); if (!name) continue;
    const from = pick(tr, ['fromWorld', 'worldFrom', 'origin', 'sourceWorld', 'from']) || '';
    const to = pick(tr, ['toWorld', 'worldTo', 'destination', 'targetWorld', 'to']) || '';
    const date = parseDateValue(pick(tr, ['date', 'createdAt', 'time', 'transferredAt']));
    if (date && now.diff(date, 'days') > 30) continue;
    const novo = date && now.diff(date, 'hours') < 48 ? ' 🆕' : '';
    const lvl = Number(tr.level) || 0;
    const base = `• [b]${sanitize(name)}[/b]${monitoredTag(monitoredMap, name)}${lvl ? ' ' + lvl : ''} — ${sanitize(from) || '?'} ➜ ${sanitize(to) || '?'}${date ? ' (' + date.format('DD/MM') + ')' : ''}${novo}`;
    if (String(to).toLowerCase() === WORLD.toLowerCase()) chegou.push(base);
    else if (String(from).toLowerCase() === WORLD.toLowerCase()) saiu.push(base);
  }
  let desc = `${prefixoNatal()}🌍 [b]TRANSFERÊNCIAS — ${WORLD} (30 dias)[/b]\n━━━━━━━━━━━━━━━━━━\n`;
  desc += `📥 [b]Chegaram (${chegou.length})[/b]\n` + (chegou.slice(0, 15).join('\n') || 'Ninguém nos últimos 30 dias.') + '\n\n';
  desc += `📤 [b]Saíram (${saiu.length})[/b]\n` + (saiu.slice(0, 15).join('\n') || 'Ninguém nos últimos 30 dias.');
  desc += `\n\n💚 friend • ⚔️ hunted • 🆕 últimas 48h\nAtualizado ${now.format('DD/MM HH:mm:ss')} • a cada 10 min`;
  return desc;
};

export const buildBansDescription = (bans, monitoredMap, now = moment()) => {
  const lines = [];
  for (const ban of bans || []) {
    const name = itemCharName(ban); if (!name) continue;
    const monitored = monitoredMap && monitoredMap.get(String(name).toLowerCase());
    const level = Number(pick(ban, ['level', 'characterLevel', 'playerLevel']) || (monitored && monitored.level)) || 0;
    const rawVocation = pick(ban, ['vocation', 'characterVocation', 'playerVocation']) || (monitored && monitored.vocation) || '';
    const vocation = rawVocation ? highscoreVocationName(rawVocation) : '';
    const charLabel = [level ? 'lvl ' + formatNumberBR(level) : '', vocation].filter(Boolean).join(' ');
    const reason = sanitize(pick(ban, ['reason', 'rule', 'description']) || '');
    const date = parseDateValue(pick(ban, ['date', 'createdAt', 'bannedAt', 'time']));
    const permanent = Boolean(pick(ban, ['permanent', 'isPermanent']));
    const expires = parseDateValue(pick(ban, ['expiresAt', 'expiration', 'endDate', 'until']));
    lines.push(`• [b]${sanitize(name)}[/b]${monitoredTag(monitoredMap, name)}${charLabel ? ' — ' + charLabel : ''}${date ? ' (' + date.format('DD/MM HH:mm') + ')' : ''} — ${permanent ? 'PERMANENTE' : expires ? 'até ' + expires.format('DD/MM HH:mm') : 'duração não informada'}${reason ? ' • ' + reason : ''}`);
    if (lines.length >= 25) break;
  }
  return `${prefixoNatal()}🚫 [b]BANS RECENTES — RUBINOT[/b]\n━━━━━━━━━━━━━━━━━━\n` +
    (lines.join('\n') || 'Nenhum ban recente na API.') +
    `\n\n💚 friend • ⚔️ hunted\nAtualizado ${now.format('DD/MM HH:mm:ss')} • a cada 10 min`;
};

// A API de bans nem sempre traz vocação/level: completa só os 25
// exibidos, sequencial e com cache no boot (1 consulta por nome).
const enrichBans = async (bans, monitoredMap) => {
  const enriched = [];
  for (const ban of (bans || []).slice(0, 25)) {
    const name = itemCharName(ban);
    if (!name) { enriched.push(ban); continue; }
    const monitored = monitoredMap && monitoredMap.get(String(name).toLowerCase());
    const hasLevel = Number(pick(ban, ['level', 'characterLevel', 'playerLevel']) || (monitored && monitored.level)) > 0;
    const hasVocation = Boolean(pick(ban, ['vocation', 'characterVocation', 'playerVocation']) || (monitored && monitored.vocation));
    if (hasLevel && hasVocation) { enriched.push(ban); continue; }
    const key = String(name).toLowerCase();
    if (!banCharacterCache.has(key)) {
      let found = null;
      try {
        const validation = await tibiaAPI.getCharacterValidation(name);
        if (validation && validation.exists) found = { level: validation.level, vocation: validation.vocation };
      } catch (e) { /* ban continua sem completar nesta rodada */ }
      banCharacterCache.set(key, found);
    }
    const found = banCharacterCache.get(key);
    enriched.push(found ? { ...ban, level: ban.level || found.level, vocation: ban.vocation || found.vocation } : ban);
  }
  return enriched;
};

export const buildHuntedDescription = (hunted, events, now = moment()) => {
  const list = hunted || [];
  const online = list.filter((h) => h.online);
  const offline = list.filter((h) => !h.online);
  let desc = `${prefixoNatal()}🎯 [b]HUNTED TRACKER — ${WORLD}[/b]\n━━━━━━━━━━━━━━━━━━\n`;
  desc += `[i]Hunteds monitorados: quem tá online, há quanto tempo, último visto, histórico e exiva.[/i]\n\n`;
  desc += `⚔️ [b]ONLINE AGORA (${online.length}/${list.length})[/b]\n`;
  desc += online.length ? online.map((h) =>
    `${h.isFocus ? '🎯' : '⚔️'} [b]${sanitize(h.name)}[/b] — ${Number(h.level) || '?'} ${sanitize(h.vocation || '')}${h.guild ? ' (' + sanitize(h.guild) + ')' : ''} • online há ${h.onlineLabel || '0m'} • 💀 ${h.deaths || 0} mortes / ⚔️ ${h.kills || 0} kills\n  exiva "${sanitize(h.name)}"`).join('\n')
    : 'Nenhum hunted online agora.';
  desc += `\n\n💤 [b]OFFLINE — ÚLTIMO VISTO[/b]\n`;
  desc += offline.length ? offline.slice(0, 15).map((h) =>
    `• ${sanitize(h.name)}${h.level ? ' — ' + h.level + ' ' + sanitize(h.vocation || '') : ''} • último visto ${h.lastSeenLabel || '—'}${h.lastDeathLabel ? ' • última morte ' + h.lastDeathLabel : ''}`).join('\n')
    : 'Todos os hunteds online.';
  if (events && events.length) {
    desc += `\n\n🕐 [b]ÚLTIMOS MOVIMENTOS[/b]\n` + events.slice(0, 10).map((e) =>
      `• ${e.atLabel} — ${sanitize(e.name)} ${e.kind === 'online' ? '🟢 logou' : e.kind === 'masslog' ? '🚨 MASSLOG' : '⚪ deslogou'}`).join('\n');
  }
  desc += `\n\nMasslog (5+ hunteds logando juntos) gera poke.\nAtualizado ${now.format('DD/MM HH:mm:ss')} • a cada 1 min`;
  return desc;
};

export const buildWarDescription = (events, now = moment()) => {
  const ssStart = getNextServerSaveMoment(now).clone().subtract(1, 'day');
  const monthStart = now.clone().startOf('month');
  const count = (from) => {
    let friend = 0; let enemy = 0;
    for (const e of events || []) {
      const t = moment(e.time); if (!t.isValid() || t.isBefore(from)) continue;
      if (e.type === 'friend') friend++; else if (e.type === 'enemy') enemy++;
    }
    return { friend, enemy };
  };
  const hoje = count(ssStart); const mes = count(monthStart);
  const ultimas = (events || []).slice(0, 10).map((e) => {
    const t = moment(e.time);
    const killers = (e.killers || []).map((k) => sanitize(k.name || k)).filter(Boolean).join(', ');
    return `• [${t.isValid() ? t.format('DD/MM HH:mm:ss') : '--'}] ${e.type === 'enemy' ? '⚔️' : '💚'} [b]${sanitize(e.characterName)}[/b] ${Number(e.level) || '?'}${killers ? ' — ' + killers : ''}`;
  });
  return `${prefixoNatal()}⚔️ [b]WAR — ${WORLD}[/b]\n━━━━━━━━━━━━━━━━━━\n` +
    `Hoje (desde o SS): 💚 friends mortos [b]${hoje.friend}[/b] • ⚔️ hunteds mortos [b]${hoje.enemy}[/b]\n` +
    `Este mês: 💚 [b]${mes.friend}[/b] • ⚔️ [b]${mes.enemy}[/b]\n\n` +
    `[b]Últimas mortes monitoradas[/b]\n` + (ultimas.join('\n') || 'Nenhuma ainda.') +
    `\n\nAtualizado ${now.format('DD/MM HH:mm:ss')} • a cada 10 min`;
};


/* ---------------- EXP de ontem (snapshot diário) ---------------- */
// Snapshot nosso (igual SPK): 1x por ciclo de server save, lê o
// highscores do Infernum até achar todos friend/enemy (páginas
// sequenciais, teto defensivo) e guarda no Mongo. Comparando o
// snapshot do ciclo atual com o anterior sai a EXP feita/perdida
// no dia anterior — alimenta o canal 📈 EXP de Ontem E o cache
// global.dailyExpCache que as listas Friends/Friends Makers/Hunteds já leem.
// Primeiro snapshot é baseline: sem anterior, não inventa diff.
const getExpCycleDateKey = (now = moment()) => {
  const parts = getSaoPauloParts(now.toDate());
  const base = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - (parts.hour < 10 ? 1 : 0)));
  return base.toISOString().slice(0, 10);
};

const formatExpDiffLabel = (diff) => {
  const value = Number(diff) || 0;
  return (value > 0 ? '+' : '') + formatExpShort(value);
};

export const buildExpDescription = (expState, monitoredMap, now = moment()) => {
  const days = (expState && expState.days) || {};
  const dateKeys = Object.keys(days).sort();
  const latestKey = dateKeys[dateKeys.length - 1] || null;
  const previousKey = dateKeys.length > 1 ? dateKeys[dateKeys.length - 2] : null;
  let desc = `${prefixoNatal()}📈 [b]EXP DE ONTEM — ${WORLD}[/b]\n━━━━━━━━━━━━━━━━━━\n`;
  if (!latestKey) {
    return desc + 'Coletando o primeiro snapshot de EXP dos friend/hunted…\n' +
      `\nAtualizado ${now.format('DD/MM HH:mm:ss')} • snapshot 1x/dia pós server save`;
  }
  const latest = days[latestKey] || {};
  const previous = previousKey ? (days[previousKey] || {}) : null;
  desc += previous
    ? `[i]EXP feita/perdida entre os snapshots de ${previousKey} e ${latestKey} (server save 10:00).[/i]\n\n`
    : `[i]Baseline de ${latestKey} coletada — a EXP de ontem aparece no próximo snapshot (amanhã pós server save).[/i]\n\n`;
  const rows = [];
  for (const [key, entry] of Object.entries(latest.entries || {})) {
    const monitored = monitoredMap && monitoredMap.get(key);
    const type = (monitored && monitored.type) || entry.type;
    if (type !== 'friend' && type !== 'enemy') continue;
    const prev = previous && previous.entries ? previous.entries[key] : null;
    rows.push({ ...entry, type, expDiff: prev ? Number(entry.experience || 0) - Number(prev.experience || 0) : null,
      levelDiff: prev ? Number(entry.level || 0) - Number(prev.level || 0) : null });
  }
  const section = (title, type) => {
    const list = rows.filter((r) => r.type === type)
      .sort((a, b) => (b.expDiff ?? -Infinity) - (a.expDiff ?? -Infinity) || (b.level || 0) - (a.level || 0));
    const total = list.reduce((sum, r) => sum + (r.expDiff || 0), 0);
    let text = `${title} (${list.length})${previous ? ' — total ' + formatExpDiffLabel(total) : ''}\n`;
    text += list.length ? list.map((r) => {
      const diffLabel = r.expDiff === null ? 'baseline'
        : `[color=${r.expDiff >= 0 ? 'green' : 'red'}]${formatExpDiffLabel(r.expDiff)}[/color]`;
      const levelLabel = r.levelDiff ? ` (${r.levelDiff > 0 ? '+' : ''}${r.levelDiff} lvl)` : '';
      return `• [b]${sanitize(r.name)}[/b] — lvl ${formatNumberBR(r.level)} ${sanitize(r.vocation || '')} • ${diffLabel}${levelLabel} • rank #${formatNumberBR(r.rank)} • exp ${formatExpShort(r.experience)}`;
    }).join('\n') : 'Ninguém no snapshot ainda.';
    return text;
  };
  desc += section('💚 [b]FRIENDS[/b]', 'friend') + '\n\n' + section('⚔️ [b]HUNTEDS[/b]', 'enemy');
  const missing = monitoredMap ? [...monitoredMap.values()].filter((c) =>
    (c.type === 'friend' || c.type === 'enemy') && c.characterName && !(latest.entries || {})[String(c.characterName).toLowerCase()]) : [];
  if (missing.length) desc += `\n\n⚠️ Fora do highscores coletado: ${missing.map((c) => sanitize(c.characterName)).join(', ')}`;
  desc += `\n\nSnapshot ${latestKey}${latest.capturedAt ? ' às ' + moment(latest.capturedAt).format('DD/MM HH:mm:ss') : ''} • próximo pós server save\nAtualizado ${now.format('DD/MM HH:mm:ss')}`;
  return desc;
};

const publishDailyExpCache = (expState) => {
  const days = (expState && expState.days) || {};
  const dateKeys = Object.keys(days).sort();
  if (dateKeys.length < 2) { global.dailyExpCache = global.dailyExpCache || {}; return; }
  const latestKey = dateKeys[dateKeys.length - 1];
  const previousKey = dateKeys[dateKeys.length - 2];
  const latest = days[latestKey] || {};
  const previous = days[previousKey] || {};
  const cache = {};
  for (const [key, entry] of Object.entries(latest.entries || {})) {
    const prev = previous.entries ? previous.entries[key] : null;
    if (!prev) continue;
    cache[key] = { name: entry.name, level: entry.level, rank: entry.rank, experience: entry.experience,
      expDiff: Number(entry.experience || 0) - Number(prev.experience || 0),
      rankDiff: Number(prev.rank || 0) - Number(entry.rank || 0),
      levelDiff: Number(entry.level || 0) - Number(prev.level || 0),
      dateKey: latestKey, comparedToDate: previousKey };
  }
  global.dailyExpCache = cache;
};

const updateExpSnapshot = async (monitoredMap) => {
  const coll = getStateCollection();
  if (!coll || !monitoredMap || expSnapshotRunning) return null;
  expSnapshotRunning = true;
  try {
    let doc = await coll.findOne({ key: 'exp-snapshots' }).catch(() => null);
    let expState = doc && doc.days ? { days: doc.days } : { days: {} };
    const cycleKey = getExpCycleDateKey();
    if (!expState.days[cycleKey]) {
      const wanted = new Map([...monitoredMap.entries()].filter(([, c]) => c.type === 'friend' || c.type === 'enemy'));
      const entries = {};
      let complete = false;
      for (let page = 1; page <= EXP_SNAPSHOT_MAX_PAGES; page++) {
        const result = await tibiaAPI.getHighscores(page, { filterWorld: true });
        if (!result || result.error) {
          console.error('[EXP] Snapshot ' + cycleKey + ': highscores falhou na página ' + page + ' — tento no próximo ciclo, sem gravar parcial.');
          return expState;
        }
        const list = (result.data && result.data.highscores && result.data.highscores.highscore_list) || [];
        for (const player of list) {
          if (!player || !player.name || !isWorldPlayer(player)) continue;
          const key = String(player.name).toLowerCase();
          const monitored = wanted.get(key);
          if (!monitored || entries[key]) continue;
          entries[key] = { name: player.name, type: monitored.type, level: Number(player.level) || 0,
            rank: Number(player.rank) || 0, experience: Number(player.value) || 0,
            vocation: highscoreVocationName(player.vocation) };
        }
        if (Object.keys(entries).length >= wanted.size) { complete = true; break; }
        if (list.length === 0 || (Number(result.totalCount) > 0 && page * list.length >= Number(result.totalCount))) { complete = true; break; }
        if (page === EXP_SNAPSHOT_MAX_PAGES) complete = true; // teto: grava o que achou, faltantes avisados no canal
      }
      if (!complete) return expState;
      expState.days[cycleKey] = { capturedAt: new Date().toISOString(), entries };
      // Guarda só os últimos 14 ciclos.
      for (const key of Object.keys(expState.days).sort().slice(0, -14)) delete expState.days[key];
      await coll.updateOne({ key: 'exp-snapshots' },
        { $set: { key: 'exp-snapshots', days: expState.days, updatedAt: new Date() } }, { upsert: true });
      console.log('[EXP] Snapshot ' + cycleKey + ' gravado: ' + Object.keys(entries).length + '/' + wanted.size + ' friend/enemy.');
    }
    publishDailyExpCache(expState);
    return expState;
  } catch (e) {
    console.error('[EXP] Erro no snapshot:', e.message || e);
    return null;
  } finally { expSnapshotRunning = false; }
};

const updateSpkPortChannels = async (teamspeak, { deaths, transfers, bans, monitoredMap, expState }) => {
  const jobs = [
    { needle: 'last deaths', channelName: LAST_DEATHS_CHANNEL_NAME, label: 'Last Deaths', description: buildLastDeathsDescription(await enrichDeaths(deaths, monitoredMap), monitoredMap), anchorExactNeedles: ['respawn'], anchorNeedles: ['imbuiment', 'status dos mundos', 'daily info'], anchorLabel: 'Respawn', state: lastDeathsChannelState, subscribePower: MEMBER_CHANNEL_SUBSCRIBE_POWER },
    { needle: 'transfer', channelName: TRANSFERS_CHANNEL_NAME, label: 'Transferências', description: buildTransfersDescription(transfers, monitoredMap), anchorNeedles: ['last deaths', 'status dos mundos', 'daily info'], anchorLabel: 'Last Deaths', state: transfersChannelState },
    { needle: 'bans', channelName: BANS_CHANNEL_NAME, label: 'Bans', description: buildBansDescription(await enrichBans(bans, monitoredMap), monitoredMap), anchorNeedles: ['transfer', 'last deaths', 'daily info'], anchorLabel: 'Transferências', state: bansChannelState },
  ];
  for (const job of jobs) {
    try { await ensureInfoChannel(teamspeak, job); }
    catch (e) { console.error('[EXTRAS] Canal ' + job.label + ':', e.message || e); }
  }
  // War: placar do Mongo (coleção war-events do lists.js).
  try {
    let events = [];
    if (mongoose.connection && mongoose.connection.readyState === 1) {
      events = await mongoose.connection.db.collection('warevents')
        .find({}).sort({ time: -1 }).limit(200).toArray().catch(() => []);
      if (!events.length) {
        events = await mongoose.connection.db.collection('war-events')
          .find({}).sort({ time: -1 }).limit(200).toArray().catch(() => []);
      }
    }
    await ensureInfoChannel(teamspeak, {
      needle: 'war', channelName: WAR_CHANNEL_NAME, label: 'War',
      description: buildWarDescription(events),
      anchorNeedles: ['bans', 'transfer', 'daily info'], anchorLabel: 'Bans',
      state: warChannelState, subscribePower: MEMBER_CHANNEL_SUBSCRIBE_POWER,
    });
  } catch (e) { console.error('[EXTRAS] Canal War:', e.message || e); }
  try {
    await ensureInfoChannel(teamspeak, {
      needle: 'exp de ontem', channelName: EXP_CHANNEL_NAME, label: 'EXP de Ontem',
      description: buildExpDescription(expState, monitoredMap),
      anchorNeedles: ['war', 'bans', 'daily info'], anchorLabel: 'War',
      state: expChannelState, subscribePower: MEMBER_CHANNEL_SUBSCRIBE_POWER,
    });
  } catch (e) { console.error('[EXTRAS] Canal EXP de Ontem:', e.message || e); }
};

// Hunted: ciclo próprio de 1 min (1 req online/min, reusando o cache
// de 2s da API). Masslog = 5+ hunteds que não estavam online no
// ciclo anterior; baseline no boot, cooldown de 30 min.
const durationLabelMs = (fromMs, nowMs) => {
  const minutes = Math.max(0, Math.floor((nowMs - fromMs) / 60000));
  if (minutes < 60) return minutes + 'm';
  return Math.floor(minutes / 60) + 'h' + String(minutes % 60).padStart(2, '0') + 'm';
};

// Hunted igual SPK: online há quanto tempo, guild, foco 🎯, histórico
// mortes/kills (warevents), offline com último visto, últimos
// movimentos (logou/deslogou) e exiva pronto. Estado persistido no
// Mongo (key hunted-state) pra restart não zerar último visto.
// Masslog = 5+ hunteds que não estavam online no ciclo anterior;
// baseline no boot, cooldown de 30 min, poke + PM.
const runHuntedCycle = async (teamspeak) => {
  if (huntedCycleRunning || !teamspeak) return;
  huntedCycleRunning = true;
  try {
    const monitoredMap = await getMonitoredMapSafe();
    if (!monitoredMap) return;
    const enemies = [...monitoredMap.values()].filter((c) => c.type === 'enemy' || c.isFocus);
    const online = await tibiaAPI.getWorldOnline();
    if (!Array.isArray(online) || online.length === 0) return; // leitura vazia não vira "todos deslogaram"
    const onlineByName = new Map(online.map((pl) => [String(pl.name).toLowerCase(), pl]));
    const coll = getStateCollection();
    if (!huntedStateLoaded) {
      huntedStateLoaded = true;
      if (coll) {
        try {
          const doc = await coll.findOne({ key: 'hunted-state' });
          if (doc) {
            huntedLastSeen = doc.lastSeen || {};
            huntedEvents = doc.events || [];
            huntedPrevOnlineSince = doc.onlineSince || {};
          }
        } catch (e) { console.error('[HUNTED] Erro lendo estado:', e.message || e); }
      }
    }
    // Histórico mortes/kills dos monitorados.
    let warevents = [];
    if (mongoose.connection && mongoose.connection.readyState === 1) {
      warevents = await mongoose.connection.db.collection('warevents')
        .find({}).sort({ time: -1 }).limit(500).toArray().catch(() => []);
    }
    const nowMs = Date.now();
    const nowLabel = moment().format('DD/MM HH:mm:ss');
    const transitions = [];
    const hunted = enemies.map((c) => {
      const key = String(c.characterName).toLowerCase();
      const pl = onlineByName.get(key);
      const isOnline = Boolean(pl);
      if (isOnline) {
        if (!huntedPrevOnlineSince[key]) {
          huntedPrevOnlineSince[key] = nowMs;
          if (huntedPrevOnline !== null) transitions.push({ kind: 'online', name: c.characterName, atLabel: nowLabel });
        }
        huntedLastSeen[key] = nowMs;
      } else if (huntedPrevOnline && huntedPrevOnline.has(key)) {
        transitions.push({ kind: 'offline', name: c.characterName, atLabel: nowLabel });
        huntedLastSeen[key] = nowMs;
        delete huntedPrevOnlineSince[key];
      }
      let deaths = 0; let kills = 0; let lastDeathAt = null;
      for (const e of warevents) {
        const victim = String(e.characterName || '').toLowerCase();
        const killerNames = (e.killers || []).map((k) => String((k && k.name) || k).toLowerCase());
        if (victim === key) { deaths++; if (!lastDeathAt) lastDeathAt = e.time; }
        const victimChar = monitoredMap.get(victim);
        if (victimChar && victimChar.type === 'friend' && killerNames.includes(key)) kills++;
      }
      return {
        name: c.characterName,
        level: Number(pl?.level) || Number(c.level) || null,
        vocation: (pl && pl.vocation) || c.vocation || '',
        guild: c.actualGuild || c.guildName || '',
        isFocus: Boolean(c.isFocus),
        online: isOnline,
        onlineLabel: isOnline ? durationLabelMs(huntedPrevOnlineSince[key] || nowMs, nowMs) : null,
        lastSeenLabel: huntedLastSeen[key] ? moment(huntedLastSeen[key]).format('DD/MM HH:mm:ss') : null,
        lastDeathLabel: lastDeathAt ? moment(lastDeathAt).format('DD/MM HH:mm:ss') : null,
        deaths, kills,
      };
    }).sort((a, b) => Number(b.online) - Number(a.online) || Number(b.isFocus) - Number(a.isFocus) || (b.level || 0) - (a.level || 0));
    const enemiesOnline = hunted.filter((h) => h.online);
    const novos = transitions.filter((t) => t.kind === 'online');
    if (novos.length >= 5) {
      huntedEvents = [{ kind: 'masslog', name: novos.length + ' hunteds', atLabel: nowLabel }, ...transitions, ...huntedEvents].slice(0, 50);
      if (Date.now() - huntedLastMasslogAt > 1800000) {
        huntedLastMasslogAt = Date.now();
        await sendAlert(teamspeak,
          `🎯 MASSLOG: ${novos.length} hunteds logaram!`,
          `🎯 [b]MASSLOG DE HUNTEDS — ${WORLD}[/b]\n━━━━━━━━━━━━━━━━━━\n` +
          novos.map((t) => `• [b]${sanitize(t.name)}[/b]`).join('\n'));
      }
    } else if (transitions.length) {
      huntedEvents = [...transitions, ...huntedEvents].slice(0, 50);
    }
    huntedPrevOnline = new Set(enemiesOnline.map((h) => String(h.name).toLowerCase()));
    if (coll) {
      coll.updateOne({ key: 'hunted-state' },
        { $set: { key: 'hunted-state', lastSeen: huntedLastSeen, events: huntedEvents, onlineSince: huntedPrevOnlineSince, updatedAt: new Date() } },
        { upsert: true }).catch(() => {});
    }
    // Needle completo de propósito: 'hunted' sozinho casa primeiro
    // com o canal Rubinot Hunteds (que vem antes na árvore) e a
    // descrição do tracker ia parar no canal errado, onde a lista
    // de online sobrescrevia — tracker congelado desde a renomeação
    // Enemys -> Hunteds em 2026-12-16 18:24:57.
    const huntedChannel = await ensureInfoChannel(teamspeak, {
      needle: 'hunted tracker', channelName: HUNTED_CHANNEL_NAME, label: 'Hunted Tracker',
      description: buildHuntedDescription(hunted, huntedEvents),
      anchorExactNeedles: ['rubinot hunteds', 'hunteds'],
      anchorNeedles: ['hunteds', 'enemys', 'daily info'], anchorLabel: 'Hunteds',
      state: huntedChannelState, subscribePower: MEMBER_CHANNEL_SUBSCRIBE_POWER,
    });
    if (huntedChannel && huntedChannel.cid) {
      console.log('[HUNTED] Tracker atualizado no canal cid ' + huntedChannel.cid
        + ': ' + enemiesOnline.length + '/' + hunted.length + ' online.');
    }
  } catch (e) {
    console.error('[HUNTED] Erro no ciclo:', e.message || e);
  } finally { huntedCycleRunning = false; }
};

// Last Deaths: ciclo próprio de 15s (API direta, sem Cloudflare) —
// é ele que carimba o [Xs] de captura; o ciclo de 10 min dos extras
// só repete a descrição já carimbada.
const runLastDeathsCycle = async (teamspeak) => {
  if (lastDeathsCycleRunning || !teamspeak) return;
  lastDeathsCycleRunning = true;
  try {
    const deaths = await fetchLastDeathsFeed();
    const monitoredMap = await getMonitoredMapSafe();
    const enrichedDeaths = await enrichDeaths(deaths, monitoredMap);
    const description = buildLastDeathsDescription(enrichedDeaths, monitoredMap);
    const displayedCounts = selectDisplayedDeaths(enrichedDeaths);
    const pvpCount = displayedCounts.pvp.length;
    // Log só DEPOIS do channelEdit: antes ele dizia "canal
    // atualizado" antes de editar, escondendo a recusa do TS3.
    const ensured = await ensureInfoChannel(teamspeak, {
      needle: 'last deaths', channelName: LAST_DEATHS_CHANNEL_NAME, label: 'Last Deaths',
      description,
      anchorExactNeedles: ['respawn'], anchorNeedles: ['imbuiment', 'status dos mundos', 'daily info'], anchorLabel: 'Respawn',
      state: lastDeathsChannelState, subscribePower: MEMBER_CHANNEL_SUBSCRIBE_POWER, forceDescriptionUpdate: true,
    });
    if (!ensured || !ensured.ok) {
      console.error('[LAST DEATHS] Ciclo capturou ' + enrichedDeaths.length + ' mortes, mas NÃO atualizou o canal (canal não encontrado/criação recusada).');
      return;
    }
    if (true) { // loga todo ciclo de 15s: prova que atualizou
      lastDeathsLastCycleCount = enrichedDeaths.length;
      lastDeathsLastCycleLogAt = Date.now();
      const displayed = selectDisplayedDeaths(enrichedDeaths);
      const shown = [...displayed.pvp.slice(0, LAST_DEATHS_PER_SECTION), ...displayed.pve.slice(0, LAST_DEATHS_PER_SECTION)];
      const withVocation = shown.filter((d) => deathVocation(d, monitoredMap)).length;
      console.log('[LAST DEATHS] ciclo ok ' + moment().format('HH:mm:ss') + ': feed ' + displayedCounts.list.length + ' mortes desde o SS (PvP ' + pvpCount + ' / PvE ' + displayedCounts.pve.length + '), vocação ' + withVocation + '/' + shown.length + ' exibidas, canal cid ' + ensured.cid + ' editado (' + ensured.descriptionBytes + ' bytes).');
    }
  } catch (e) {
    console.error('[LAST DEATHS] Erro no ciclo:', e.message || e);
  } finally { lastDeathsCycleRunning = false; }
};

/* ---------------- !guild (consulta) ---------------- */

export const formatGuildMessage = async (guildName) => {
  const name = String(guildName || '').trim();
  if (!name) return 'Use: !guild Nome da Guild';

  const detail = await tibiaAPI.getGuildDetail(name);
  if (!detail) return `❌ Guild não encontrada no Rubinot: [b]${sanitize(name)}[/b]`;

  const guild = detail.guild || detail;
  const guildDisplayName = sanitize(guild.name || name);
  const owner = pick(guild, ['owner', 'leader']);
  const ownerName = typeof owner === 'string' ? owner : (owner && owner.name) || null;
  const rawMembers = guild.members || guild.characters || detail.members || detail.characters || [];

  const members = (Array.isArray(rawMembers) ? rawMembers : [])
    .map((member) => {
      if (typeof member === 'string') return { name: member, level: 0, vocation: '', rank: '', isOnline: false };
      return {
        name: pick(member, ['name', 'characterName']) || '',
        level: Number(member.level) || 0,
        vocation: sanitize(member.vocation || ''),
        rank: sanitize(member.rank || ''),
        isOnline: Boolean(member.isOnline),
      };
    })
    .filter((member) => member.name);

  const onlineMembers = members
    .filter((member) => member.isOnline)
    .sort((a, b) => b.level - a.level);

  let response = `🛡️ [b]GUILD ${guildDisplayName}[/b]\n`;
  response += '━━━━━━━━━━━━━━━━━━\n';
  if (ownerName) response += `👑 Líder: [b]${sanitize(ownerName)}[/b]\n`;
  response += `👥 Membros: [b]${members.length}[/b] — online agora: [b]${onlineMembers.length}[/b]\n`;

  if (onlineMembers.length === 0) {
    response += '🟢 Ninguém da guild online agora.';
  } else {
    response += `\n🟢 [b]Online (${onlineMembers.length}):[/b]\n`;
    for (const member of onlineMembers.slice(0, 30)) {
      response += `• [b]${sanitize(member.name)}[/b] — ${member.level} ${member.vocation}${member.rank ? ' (' + member.rank + ')' : ''}\n`;
    }
    if (onlineMembers.length > 30) response += `\n… e mais ${onlineMembers.length - 30}`;
  }
  return response;
};

/* ---------------- ciclo principal ---------------- */

const runExtrasCycle = async (teamspeak, reason = 'normal') => {
  if (cycleRunning) {
    return { ok: false, skipped: true, reason };
  }
  cycleRunning = true;
  const isPostServerSave = reason === 'post-ss';
  if (isPostServerSave) {
    console.log('[EXTRAS] Atualização pós-SS iniciada (Daily Info + Bazaar).');
  }

  try {
    // Busca tudo sequencial (polido com a API e com o page lock).
    const boosted = await tibiaAPI.getBoosted();
    const worldStatus = await tibiaAPI.getWorldStatus();
    const news = await tibiaAPI.getNews();
    const changelog = await tibiaAPI.getChangelog();
    const bazaar = await tibiaAPI.getBazaar();
    const worlds = await tibiaAPI.getWorlds();
    // Top Players: 1 busca a cada 30 min (primeira rodada busca),
    // com paginação defensiva até fechar o top 10 por vocação.
    // Nos ciclos sem busca, highscores fica null e o canal só tem
    // posição/proteção conferidas. Erro não anda o relógio, então
    // a próxima tentativa é já no ciclo seguinte.
    let highscores = null;
    if (Date.now() - lastTopPlayersFetchAt >= TOP_PLAYERS_FETCH_INTERVAL_MS) {
      highscores = await fetchTopPlayersHighscores();
      if (highscores && !highscores.error) {
        lastTopPlayersFetchAt = Date.now();
      }
    }
    const bans = await tibiaAPI.getBans();
    const transfers = await tibiaAPI.getTransfers();
    const deaths = await fetchLastDeathsFeed();

    const dailyInfo = mergeDailyInfoData({ boosted, worldStatus, news, changelog });
    let dailyInfoUpdated = false;
    let bazaarUpdated = false;
    // Monitorados lidos 1x e reusados no Top Players e nos
    // alertas (null = Mongo fora; alertas relêem se precisar).
    const monitoredMapForChannels = await getMonitoredMapSafe();
    if (teamspeak) {
      dailyInfoUpdated = await updateDailyInfoChannel(teamspeak, dailyInfo.data, {
        hasFreshData: dailyInfo.hasFreshData,
      });
      bazaarUpdated = await updateBazaarChannel(teamspeak, bazaar);
      // Ordem importa: cada um ancora no canal de cima já criado/
      // movido nesta mesma rodada. Falha aqui dentro não derruba
      // o ciclo nem os alertas (try/catch próprio) e não segura o
      // retry pós-SS, que continua sendo Daily Info + Bazaar.
      await updateTopPlayersChannel(teamspeak, highscores, monitoredMapForChannels);
      await updateWorldsChannel(teamspeak, worlds);
      const expState = await updateExpSnapshot(monitoredMapForChannels);
      await updateSpkPortChannels(teamspeak, { deaths, transfers, bans, monitoredMap: monitoredMapForChannels, expState });
    }

    // Pra rodada pós-SS ser considerada concluída, o essencial do
    // novo dia precisa ter voltado: boosted, mundo com players e
    // Bazaar sem erro. Notícia/changelog podem vir do último dado
    // bom sem segurar retry.
    const channelsOk = dailyInfo.coreFresh
      && dailyInfoUpdated
      && bazaarUpdated
      && !(bazaar && bazaar.error);

    // Alertas dependem do estado no Mongo. Sem Mongo, pula o ciclo
    // de alertas (nunca avisa sem conseguir registrar o que avisou).
    let state = await loadState();
    if (state === null && !getStateCollection()) {
      console.log('[EXTRAS] Mongo ainda não conectado — alertas pulados neste ciclo.');
      if (isPostServerSave) {
        console.log(channelsOk
          ? '[EXTRAS] Atualização pós-SS concluída: Daily Info e Bazaar atualizados.'
          : '[EXTRAS] Atualização pós-SS ainda incompleta; vou tentar de novo em instantes.');
      }
      return { ok: channelsOk, skipped: false, reason };
    }
    state = state || {};

    const monitoredMap = monitoredMapForChannels || await getMonitoredMap();
    state = await checkServerSaveReturn(teamspeak, worlds, worldStatus, state);
    state = await checkNewsAlerts(teamspeak, news, state);
    state = await checkChangelogAlert(teamspeak, changelog, state);
    state = await checkBanAlerts(teamspeak, bans, state, monitoredMap);
    state = await checkTransferAlerts(teamspeak, transfers, state, monitoredMap);
    await saveState(state);

    if (isPostServerSave) {
      console.log(channelsOk
        ? '[EXTRAS] Atualização pós-SS concluída: Daily Info e Bazaar atualizados.'
        : '[EXTRAS] Atualização pós-SS ainda incompleta; vou tentar de novo em instantes.');
    }
    return { ok: channelsOk, skipped: false, reason };
  } catch (error) {
    console.error('[EXTRAS] Erro no ciclo:', error.message || error);
    return { ok: false, skipped: false, reason, error };
  } finally {
    cycleRunning = false;
  }
};

const schedulePostServerSaveCycle = (teamspeak, delayMs = null) => {
  if (postServerSaveTimer) clearTimeout(postServerSaveTimer);

  const delay = delayMs === null
    ? Math.max(1000, getNextPostServerSaveMoment().valueOf() - Date.now())
    : delayMs;

  postServerSaveTimer = setTimeout(async () => {
    postServerSaveTimer = null;
    postServerSaveAttempt += 1;
    const result = await runExtrasCycle(teamspeak, 'post-ss');

    if (result.ok) {
      postServerSaveAttempt = 0;
      schedulePostServerSaveCycle(teamspeak);
      return;
    }

    const retryDelayMs = getPostServerSaveRetryDelayMs(postServerSaveAttempt);
    if (retryDelayMs) {
      console.log(
        '[EXTRAS] Atualização pós-SS: nova tentativa em '
        + Math.round(retryDelayMs / 60000)
        + ' min (tentativa '
        + (postServerSaveAttempt + 1)
        + ').'
      );
      schedulePostServerSaveCycle(teamspeak, retryDelayMs);
      return;
    }

    console.log('[EXTRAS] Atualização pós-SS: retries esgotados; o ciclo normal de 10 min continua tentando.');
    postServerSaveAttempt = 0;
    schedulePostServerSaveCycle(teamspeak);
  }, delay);
};

export const startRubinotExtras = (teamspeak) => {
  if (started) return;
  started = true;
  console.log('[EXTRAS] Daily Info + Bazaar + Top Players + Status dos Mundos (canais), aviso de volta do server save e alertas (notícia/versão/ban/transfer) iniciados (ciclo de 10 min, Top Players a cada 30 min + rodada pós-SS às 10:02).');
  setTimeout(() => runExtrasCycle(teamspeak), FIRST_RUN_DELAY_MS);
  setInterval(() => runExtrasCycle(teamspeak), CYCLE_MS);
  // Volta do SS não espera o ciclo de 10 min: na janela do SS
  // (09:50-11:30) confere a cada 1 min só mundos/status.
  setInterval(async () => {
    try {
      const parts = getSaoPauloParts(new Date());
      const minutes = parts.hour * 60 + parts.minute;
      if (minutes < SERVER_SAVE_ANNOUNCE_START_MINUTES || minutes > SERVER_SAVE_ANNOUNCE_END_MINUTES) return;
      if (cycleRunning) return;
      const state = await loadState();
      if (state === null && !getStateCollection()) return;
      if ((state || {}).serverSaveAnnouncedDate === saoPauloDateKey()) return;
      const worlds = await tibiaAPI.getWorlds();
      const worldStatus = await tibiaAPI.getWorldStatus();
      // Relê o estado depois das buscas: se o ciclo de 10 min já
      // avisou nesse meio-tempo, não avisa de novo.
      const fresh = await loadState();
      if ((fresh || {}).serverSaveAnnouncedDate === saoPauloDateKey()) return;
      const next = await checkServerSaveReturn(teamspeak, worlds, worldStatus, fresh || state || {});
      await saveState(next);
    } catch (error) {
      console.error('[EXTRAS] Erro na checagem rápida da volta do SS:', error.message || error);
    }
  }, 60000);
  schedulePostServerSaveCycle(teamspeak);
  setTimeout(() => runChannelTreeCycle(teamspeak), 25000);
  setInterval(() => runChannelTreeCycle(teamspeak), 60000);
  setTimeout(() => runHuntedCycle(teamspeak), 20000);
  setInterval(() => runHuntedCycle(teamspeak), 60000);
  setTimeout(() => runLastDeathsCycle(teamspeak), 18000);
  setInterval(() => runLastDeathsCycle(teamspeak), 15000);
  try { startRespawnChecker(teamspeak); } catch (e) { console.error('[RESPAWN] Não iniciou:', e.message || e); }
};

// Exportados pra simulação/teste da formatação e do agendamento.
export {
  buildDailyInfoDescription,
  buildTopPlayersDescription,
  fetchTopPlayersHighscores,
  buildWorldsDescription,
  getNextPostServerSaveMoment,
  getPostServerSaveRetryDelayMs,
  decideServerSaveAnnouncement,
  buildServerSaveReturnMessage,
  getExpCycleDateKey,
};
