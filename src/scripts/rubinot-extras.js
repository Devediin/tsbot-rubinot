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
const BAZAAR_CHANNEL_NAME = '[cspacer]Bazaar';
const BAZAAR_TOP_PER_VOCATION = 10;
const TOP_PLAYERS_CHANNEL_NAME = '[cspacer]Top Players';
const WORLDS_CHANNEL_NAME = '[cspacer]Status dos Mundos';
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
// Aviso de volta do server save: janela BRT em que a transição
// offline -> online (ou boot já online) gera aviso no canal de
// entrada, 1x por dia. Fora da janela, transição comum não avisa.
const SERVER_SAVE_ANNOUNCE_START_MINUTES = 590; // 09:50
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

const findChannelByName = async (teamspeak, needle) => {
  const channels = await teamspeak.channelList();
  return findChannelInList(channels, needle);
};

// Edita a descrição só se mudou (não spamma o log do TS3 à toa).
const setChannelDescription = async (teamspeak, channel, description) => {
  const cid = channel && channel.propcache && channel.propcache.cid;
  if (!cid) return false;
  if (lastDescriptionByCid.get(String(cid)) === description) return true;
  await teamspeak.channelEdit(cid, { channel_description: description });
  lastDescriptionByCid.set(String(cid), description);
  return true;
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
  // pra afirmar que termina antes do SS, então o leilão fica fora
  // do recorte do canal (mas continua contado nos recebidos).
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

// Ordem fixa das seções no canal. Vocação fora da lista (ou sem
// vocação na API) vai pro fim, na ordem em que aparece entre os
// leilões que terminam primeiro.
const BAZAAR_VOCATION_ORDER = [
  'Elite Knight',
  'Knight',
  'Royal Paladin',
  'Paladin',
  'Elder Druid',
  'Druid',
  'Master Sorcerer',
  'Sorcerer',
  'Exalted Monk',
  'Monk',
];

const BAZAAR_VOCATION_ICONS = {
  'Elite Knight': '⚔️',
  Knight: '⚔️',
  'Royal Paladin': '🏹',
  Paladin: '🏹',
  'Elder Druid': '🌿',
  Druid: '🌿',
  'Master Sorcerer': '🔮',
  Sorcerer: '🔮',
  'Exalted Monk': '👊',
  Monk: '👊',
};

const bazaarVocationOrderIndex = (vocation) => {
  const index = BAZAAR_VOCATION_ORDER.indexOf(vocation);
  return index === -1 ? BAZAAR_VOCATION_ORDER.length : index;
};

// Agrupa mantendo, dentro de cada vocação, a ordem de encerramento
// (a lista de entrada já vem ordenada por auctionEnd).
const groupBazaarAuctionsByVocation = (auctions) => {
  const groupsByVocation = new Map();
  for (const auction of auctions) {
    const vocation = auction.vocation || 'Sem vocação';
    if (!groupsByVocation.has(vocation)) {
      groupsByVocation.set(vocation, { vocation, auctions: [] });
    }
    groupsByVocation.get(vocation).auctions.push(auction);
  }
  return [...groupsByVocation.values()]
    .sort((a, b) => bazaarVocationOrderIndex(a.vocation) - bazaarVocationOrderIndex(b.vocation));
};

const buildBazaarDescription = (bazaarResult = {}) => {
  const result = Array.isArray(bazaarResult) ? { auctions: bazaarResult } : (bazaarResult || {});
  const auctions = unwrapAuctions(result.auctions || result);
  const now = moment();
  const nextServerSave = getNextServerSaveMoment(now);
  const serverSaveLabel = formatServerSaveLabel(nextServerSave);
  const normalized = auctions.map(normalizeAuction).filter(Boolean);
  const worldAuctions = normalized.filter(
    (auction) => auction.worldName.toLowerCase() === WORLD.toLowerCase()
  );
  // Recorte pedido: só o que termina antes do próximo SS, agrupado
  // por vocação, no máximo BAZAAR_TOP_PER_VOCATION por vocação e
  // quem termina primeiro na frente dentro de cada seção.
  const endingBeforeServerSave = worldAuctions
    .filter((auction) => auction.endMoment
      && auction.endMoment.isAfter(now)
      && auction.endMoment.isBefore(nextServerSave))
    .sort((a, b) => a.endMoment.valueOf() - b.endMoment.valueOf());
  const totalFiltered = Number(result.total) || worldAuctions.length;
  const pagesConsulted = Number(result.pagesConsulted) || 1;

  let description = `[b]${prefixoNatal()}🏷️ BAZAAR — ${WORLD}[/b]\n`;
  description += '━━━━━━━━━━━━━━━━━━\n';
  description += `Leilões terminando antes do próximo SS (${serverSaveLabel}), por vocação (até ${BAZAAR_TOP_PER_VOCATION} por vocação):\n\n`;

  if (result.error) {
    description += 'Não consegui consultar os leilões agora. Tento de novo no próximo ciclo.\n';
    description += '\nAtualiza a cada 10 min.';
    return {
      description,
      received: 0,
      active: 0,
      endingBeforeServerSave: 0,
      shown: 0,
      vocationGroups: 0,
      totalFiltered: 0,
      pagesConsulted: 0,
      normalized,
      nextServerSave,
    };
  }

  if (endingBeforeServerSave.length === 0) {
    description += `Nenhum leilão do ${WORLD} termina antes do próximo SS (${serverSaveLabel}).\n`;
    if (totalFiltered > 0) {
      description += `Há ${formatNumberBR(totalFiltered)} leilões ativos do ${WORLD} no total.\n`;
    }
    description += '\nAtualiza a cada 10 min.';
    return {
      description,
      received: normalized.length,
      active: worldAuctions.length,
      endingBeforeServerSave: 0,
      shown: 0,
      vocationGroups: 0,
      totalFiltered,
      pagesConsulted,
      normalized,
      nextServerSave,
    };
  }

  const vocationGroups = groupBazaarAuctionsByVocation(endingBeforeServerSave);
  let shown = 0;

  for (let groupIndex = 0; groupIndex < vocationGroups.length; groupIndex++) {
    const group = vocationGroups[groupIndex];
    const groupShown = group.auctions.slice(0, BAZAAR_TOP_PER_VOCATION);
    shown += groupShown.length;

    if (groupIndex > 0) description += '\n';
    const icon = BAZAAR_VOCATION_ICONS[group.vocation] || '🔹';
    const countLabel = group.auctions.length > groupShown.length
      ? `${groupShown.length} de ${group.auctions.length}`
      : String(groupShown.length);
    description += `[b]${icon} ${group.vocation}[/b] (${countLabel})\n`;

    for (const auction of groupShown) {
      const priceLabel = auction.price !== null && auction.price !== undefined
        ? '💰 ' + formatNumberBR(auction.price)
        : '💰 —';
      const timeLabel = '⏳ ' + formatTimeLeft(auction.endMoment);
      const levelLabel = auction.level > 0 ? `lvl ${auction.level}` : 'lvl —';
      description += `• [b]${auction.name}[/b] — ${levelLabel} — ${priceLabel} — ${timeLabel}\n`;
    }

    if (group.auctions.length > groupShown.length) {
      description += `… e mais ${group.auctions.length - groupShown.length} ${group.vocation} terminando antes do SS.\n`;
    }
  }

  description += '\nAtualiza a cada 10 min.';
  return {
    description,
    received: normalized.length,
    active: worldAuctions.length,
    endingBeforeServerSave: endingBeforeServerSave.length,
    shown,
    vocationGroups: vocationGroups.length,
    totalFiltered,
    pagesConsulted,
    normalized,
    nextServerSave,
  };
};

const updateBazaarChannel = async (teamspeak, bazaarResult) => {
  let {
    description,
    received,
    active,
    endingBeforeServerSave,
    shown,
    vocationGroups,
    totalFiltered,
    pagesConsulted,
    normalized,
  } = buildBazaarDescription(bazaarResult);

  // Diagnóstico no log: recebidos na página filtrada, ativos do
  // mundo nela, quantos terminam antes do SS, quantos foram
  // exibidos por vocação e o total filtrado.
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
    console.log(`[EXTRAS] Bazaar: ${received} leilões recebidos, ${active} ativos no ${WORLD}, ${endingBeforeServerSave} terminando antes do próximo SS, ${shown} exibidos em ${vocationGroups} vocações (até ${BAZAAR_TOP_PER_VOCATION} por vocação; total filtrado: ${totalFiltered}, páginas consultadas: ${pagesConsulted}).`);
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

  // Canal já existe: atualiza a descrição se mudou E corrige a
  // posição se não estiver logo abaixo do Daily Info (era o caso:
  // nasceu abaixo do AFK). Um channelEdit só com tudo junto.
  const cid = getChannelCid(channel);
  if (!cid) return false;
  const editParams = {};
  if (lastDescriptionByCid.get(String(cid)) !== description) {
    editParams.channel_description = description;
  }
  const needsMove = anchorCid > 0 && (getChannelOrder(channel) !== anchorCid || getChannelPid(channel) !== anchorPid);
  if (needsMove) {
    editParams.channel_order = anchorCid;
    editParams.cpid = anchorPid;
  }
  if (Object.keys(editParams).length > 0) {
    await teamspeak.channelEdit(cid, editParams);
    if (editParams.channel_description) lastDescriptionByCid.set(String(cid), description);
    if (needsMove) console.log('[EXTRAS] Canal Bazaar movido pra logo abaixo do Daily Info.');
  }
  if (!bazaarApiError) {
    lastSuccessfulBazaarDescription = description;
    bazaarErrorLogged = false;
  }
  return !bazaarApiError;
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
    anchorLabel,
    state,
  } = options;

  const channels = await teamspeak.channelList();
  let anchorChannel = null;
  for (const anchorNeedle of anchorNeedles) {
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

  let channel = findChannelInList(channels, needle);

  if (!channel) {
    // Cria 1x por boot, já na posição certa e com a proteção dos
    // canais de informação (subscribe 10 + join 99). Se falhar
    // (permissão), loga e só tenta de novo no próximo restart.
    if (state.createAttempted) {
      if (!state.missingLogged) {
        state.missingLogged = true;
        console.log(`[EXTRAS] Canal ${label} não encontrado e criação já tentada neste boot — pulando até o próximo restart.`);
      }
      return false;
    }
    state.createAttempted = true;
    try {
      await teamspeak.channelCreate(channelName, {
        channel_flag_permanent: 1,
        channel_maxclients: 0,
        channel_flag_maxclients_unlimited: 0,
        channel_needed_subscribe_power: INFO_CHANNEL_SUBSCRIBE_POWER,
        channel_needed_join_power: INFO_CHANNEL_JOIN_POWER,
        channel_description: description,
        ...(anchorCid ? { cpid: anchorPid, channel_order: anchorCid } : {}),
      });
      console.log('[EXTRAS] Canal ' + label + ' criado: ' + channelName + (anchorCid ? ' (logo abaixo do ' + anchorLabel + ')' : ''));
      channel = await findChannelByName(teamspeak, needle);
      if (channel && getChannelCid(channel)) {
        lastDescriptionByCid.set(String(getChannelCid(channel)), description);
      }
      return true;
    } catch (error) {
      console.error(`[EXTRAS] Não consegui criar o canal ${label}:`, error.message || error);
      return false;
    }
  }

  state.missingLogged = false;

  const cid = getChannelCid(channel);
  if (!cid) return false;
  const editParams = {};
  if (lastDescriptionByCid.get(String(cid)) !== description) {
    editParams.channel_description = description;
  }
  const needsMove = anchorCid > 0 && (getChannelOrder(channel) !== anchorCid || getChannelPid(channel) !== anchorPid);
  if (needsMove) {
    editParams.channel_order = anchorCid;
    editParams.cpid = anchorPid;
  }
  // Proteção: só corrige se o TS3 expôs os valores atuais e eles
  // estão diferentes — sem leitura confiável, não edita no escuro
  // a cada ciclo. Canal criado pelo bot já nasce certo.
  const propcache = channel.propcache || {};
  const currentSubscribe = Number(propcache.channel_needed_subscribe_power);
  const currentJoin = Number(propcache.channel_needed_join_power);
  if (Number.isFinite(currentSubscribe) && currentSubscribe !== INFO_CHANNEL_SUBSCRIBE_POWER) {
    editParams.channel_needed_subscribe_power = INFO_CHANNEL_SUBSCRIBE_POWER;
  }
  if (Number.isFinite(currentJoin) && currentJoin !== INFO_CHANNEL_JOIN_POWER) {
    editParams.channel_needed_join_power = INFO_CHANNEL_JOIN_POWER;
  }
  if (Object.keys(editParams).length > 0) {
    await teamspeak.channelEdit(cid, editParams);
    if (editParams.channel_description) lastDescriptionByCid.set(String(cid), description);
    if (needsMove) console.log(`[EXTRAS] Canal ${label} movido pra logo abaixo do ${anchorLabel}.`);
    if (editParams.channel_needed_subscribe_power !== undefined || editParams.channel_needed_join_power !== undefined) {
      console.log(`[EXTRAS] Canal ${label}: proteção ajustada (subscribe ${INFO_CHANNEL_SUBSCRIBE_POWER}, join ${INFO_CHANNEL_JOIN_POWER}).`);
    }
  }
  return true;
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
      sections += `${index + 1}. ${medal}[b]${sanitize(player.name)}[/b]${marker} — ${levelLabel}${vocationLabel} — exp ${formatNumberBR(player.value)}${rankLabel}\n`;
    });
  }

  description += `Exibindo ${shown} jogadores • 💚 ${friends} friend(s) • ⚔️ ${enemies} enemy(s) • atualizado às ${formatSaoPauloTimeLabel()}\n\n`;
  description += sections;

  if (friends > 0 || enemies > 0) {
    description += '\n💚 friend monitorado • ⚔️ enemy monitorado\n';
  } else if (monitoredMap) {
    description += '\nNenhum friend/enemy monitorado no top por vocação agora.\n';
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
        console.log(`[EXTRAS] Top Players: ${built.shown} exibidos do ${WORLD} (${built.perVocation}; ${built.received} recebidos em ${built.pagesRead} página(s), filtro world=${built.worldId || 'sem filtro'}${built.scopePartial ? ', escopo parcial' : ''}${built.partial ? ', ranking parcial' : ''}; ${built.friends} friend(s), ${built.enemies} enemy(s) no top).`);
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

// Decisão pura (simulável): avisa se o mundo está online, dentro
// da janela do SS e ainda não avisou hoje. Locked não impede —
// playersOnline > 0 é o sinal de que voltou. Boot já online na
// janela também avisa (cobre restart durante o SS).
const decideServerSaveAnnouncement = ({ onlineCount, now = moment(), announcedDate = null }) => {
  const parts = getSaoPauloParts(now.toDate());
  const minutes = parts.hour * 60 + parts.minute;
  const dateKey = saoPauloDateKey(now);
  const inWindow = minutes >= SERVER_SAVE_ANNOUNCE_START_MINUTES
    && minutes <= SERVER_SAVE_ANNOUNCE_END_MINUTES;
  const online = Number(onlineCount) > 0;
  return {
    announce: online && inWindow && announcedDate !== dateKey,
    online,
    inWindow,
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
  });

  if (!decision.online) {
    if (state.serverSaveWorldOnline !== false) {
      console.log('[EXTRAS] ' + WORLD + ' offline/fechado (server save ou manutenção).');
    }
    return { ...state, serverSaveWorldOnline: false };
  }

  if (!decision.announce) {
    return { ...state, serverSaveWorldOnline: true };
  }

  const message = buildServerSaveReturnMessage(onlineCount, now);
  let sent = false;
  try {
    sent = await sendEntryChannelMessage(teamspeak, message);
  } catch (error) {
    console.error('[EXTRAS] Erro avisando volta do server save:', error.message || error);
  }
  if (!sent) {
    // Não marca como avisado: próximo ciclo dentro da janela tenta
    // de novo.
    return { ...state, serverSaveWorldOnline: true };
  }

  console.log('[EXTRAS] Servidor voltou do server save: ' + WORLD + ' com '
    + formatNumberBR(onlineCount) + ' online, aviso no canal de entrada.');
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

    const tag = monitored.type === 'enemy' ? 'ENEMY' : 'FRIEND';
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

    const tag = monitored.type === 'enemy' ? 'ENEMY' : 'FRIEND';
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
  schedulePostServerSaveCycle(teamspeak);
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
};
