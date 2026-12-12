// rubinot-extras.js — Daily Info + Bazaar (canais) e alertas de
// notícia nova, versão nova, ban e transfer de monitorado.
//
// Desenho (pedido do Edson): informação estática mora em CANAL
// (Daily Info, Bazaar), evento vira ALERTA (poke + PM), e comando
// só pra consulta (!guild, em command.js). Nada de !boosted/!daily/
// !bazaar — ninguém precisa ficar dando comando pra ver boosted.
//
// Ciclo: a cada 10 min (polling moderado — o robots.txt do site
// bloqueia /api/ pra crawlers), chamadas sequenciais reusando o
// requestApi/pageLock que já existe. Primeira rodada ~30s depois
// do boot. Estado (notícias vistas, bans/transfers já avisados,
// versão do changelog) fica no Mongo, coleção rubinot_extras_state,
// pra restart não re-avisar coisa antiga. No primeiro boot só
// registra o estado atual, sem alerta retroativo.
//
// Ligado no init.js: startRubinotExtras(teamspeak).

import moment from 'moment';
import mongoose from 'mongoose';
import TibiaAPI from '../api/tibia/index.js';
import Characters from '../api/models/characters.js';
import { sendMassPoke, sendMassPrivateMessage } from './client.js';

const { WORLD_NAME } = process.env;
const WORLD = WORLD_NAME || 'Infernum';
const tibiaAPI = new TibiaAPI({ worldName: WORLD });

const CYCLE_MS = 600000; // 10 min
const FIRST_RUN_DELAY_MS = 30000;
const STATE_COLLECTION = 'rubinot_extras_state';
const MAX_SEEN_KEYS = 300;
const MAX_NEWS_ALERTS_PER_CYCLE = 3;
const BAZAAR_CHANNEL_NAME = '[cspacer]Bazaar';
const BAZAAR_TOP = 10;

let started = false;
let cycleRunning = false;
let bazaarCreateAttempted = false;
let bazaarMissingLogged = false;
let dailyInfoMissingLogged = false;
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

const formatTimeLeft = (endMoment) => {
  if (!endMoment) return '';
  const diffMinutes = endMoment.diff(moment(), 'minutes');
  if (diffMinutes < 0) return 'encerrado';
  if (diffMinutes < 60) return diffMinutes + 'm';
  const hours = Math.floor(diffMinutes / 60);
  if (hours < 24) return hours + 'h' + (diffMinutes % 60) + 'm';
  const days = Math.floor(hours / 24);
  return days + 'd ' + (hours % 24) + 'h';
};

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

const findChannelByName = async (teamspeak, needle) => {
  const channels = await teamspeak.channelList();
  const lowerNeedle = needle.toLowerCase();
  return (channels || []).find(({ propcache }) => {
    const name = (propcache && propcache.channel_name) || '';
    return name.toLowerCase().includes(lowerNeedle);
  }) || null;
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

const buildDailyInfoDescription = ({ boosted, worldStatus, news, changelog }) => {
  let description = `[b]📅 DAILY INFO — RUBINOT (${WORLD})[/b]\n`;
  description += '━━━━━━━━━━━━━━━━━━\n';

  const bossName = boosted && boosted.boss ? sanitize(boosted.boss.name || '') : '';
  const monsterName = boosted && boosted.monster ? sanitize(boosted.monster.name || '') : '';
  description += `🐲 Boosted Boss: [b]${bossName || '—'}[/b]\n`;
  description += `👹 Boosted Monster: [b]${monsterName || '—'}[/b]\n`;

  if (worldStatus) {
    description += `👥 Online no ${WORLD}: [b]${formatNumberBR(worldStatus.playersOnline)}[/b]`;
    if (worldStatus.record > 0) description += ` (recorde: ${formatNumberBR(worldStatus.record)})`;
    description += '\n';
  }

  const latest = latestNewsItem(news);
  if (latest) {
    const dateLabel = formatDateBR(latest.date);
    description += `📰 Última notícia: [b][${latest.category}][/b] ${latest.title}`;
    if (dateLabel) description += ` (${dateLabel})`;
    description += '\n';
  }

  const versions = changelogVersions(changelog);
  if (versions.server || versions.client) {
    const parts = [];
    if (versions.server) parts.push('Servidor v' + sanitize(versions.server));
    if (versions.client) parts.push('Cliente v' + sanitize(versions.client));
    description += `🛠️ ${parts.join(' • ')}\n`;
  }

  description += '🎁 Daily Reward: colete após o server save (10h)\n';
  return description;
};

const updateDailyInfoChannel = async (teamspeak, data) => {
  const channel = await findChannelByName(teamspeak, 'daily info');
  if (!channel) {
    if (!dailyInfoMissingLogged) {
      dailyInfoMissingLogged = true;
      console.log('[EXTRAS] Canal "Daily Info" não encontrado no TS3 — Daily Info pulado (crie o canal ou confira o nome).');
    }
    return;
  }
  dailyInfoMissingLogged = false;
  await setChannelDescription(teamspeak, channel, buildDailyInfoDescription(data));
};

/* ---------------- Bazaar (canal) ---------------- */

const normalizeAuction = (item) => {
  if (!item) return null;
  const name = pick(item, ['name', 'characterName']) || (item.character && item.character.name) || null;
  const endMoment = parseDateValue(item.auctionEnd);
  return {
    name: name ? sanitize(name) : 'Personagem',
    level: Number(item.level) || 0,
    vocation: sanitize(item.vocationName || item.vocation || ''),
    worldName: item.worldName || '',
    price: pick(item, ['currentValue', 'startingValue']),
    endMoment,
  };
};

const buildBazaarDescription = (auctions = []) => {
  const now = moment();
  const infernumAuctions = auctions
    .map(normalizeAuction)
    .filter(Boolean)
    .filter((auction) => String(auction.worldName).toLowerCase() === WORLD.toLowerCase())
    .filter((auction) => !auction.endMoment || auction.endMoment.isAfter(now))
    .sort((a, b) => {
      if (!a.endMoment) return 1;
      if (!b.endMoment) return -1;
      return a.endMoment.valueOf() - b.endMoment.valueOf();
    });

  let description = `[b]🏷️ BAZAAR — ${WORLD}[/b]\n`;
  description += '━━━━━━━━━━━━━━━━━━\n';

  if (infernumAuctions.length === 0) {
    description += `Nenhum leilão do ${WORLD} no momento.\n`;
    return description;
  }

  description += `Leilões encerrando em breve (${infernumAuctions.length} no ${WORLD}):\n\n`;
  for (const auction of infernumAuctions.slice(0, BAZAAR_TOP)) {
    const priceLabel = auction.price !== null ? '💰 ' + formatNumberBR(auction.price) : '💰 —';
    const timeLabel = auction.endMoment ? '⏳ ' + formatTimeLeft(auction.endMoment) : '';
    description += `• [b]${auction.name}[/b] — ${auction.level} ${auction.vocation} — ${priceLabel}${timeLabel ? ' — ' + timeLabel : ''}\n`;
  }
  if (infernumAuctions.length > BAZAAR_TOP) {
    description += `\n… e mais ${infernumAuctions.length - BAZAAR_TOP} leilões no site.\n`;
  }
  return description;
};

const updateBazaarChannel = async (teamspeak, auctions) => {
  const description = buildBazaarDescription(auctions);
  let channel = await findChannelByName(teamspeak, 'bazaar');

  if (!channel) {
    // Canal novo: cria 1x por boot, seguindo o padrão dos canais de
    // informação do bot (espaçador permanente, ninguém entra). Se a
    // criação falhar (permissão), loga e pula — tenta de novo no
    // próximo restart, sem spammar tentativa a cada ciclo.
    if (bazaarCreateAttempted) {
      if (!bazaarMissingLogged) {
        bazaarMissingLogged = true;
        console.log('[EXTRAS] Canal Bazaar não encontrado e criação já tentada neste boot — pulando até o próximo restart.');
      }
      return;
    }
    bazaarCreateAttempted = true;
    try {
      await teamspeak.channelCreate(BAZAAR_CHANNEL_NAME, {
        channel_flag_permanent: 1,
        channel_maxclients: 0,
        channel_flag_maxclients_unlimited: 0,
        channel_description: description,
      });
      console.log('[EXTRAS] Canal Bazaar criado: ' + BAZAAR_CHANNEL_NAME);
      channel = await findChannelByName(teamspeak, 'bazaar');
      if (channel && channel.propcache && channel.propcache.cid) {
        lastDescriptionByCid.set(String(channel.propcache.cid), description);
      }
      return;
    } catch (error) {
      console.error('[EXTRAS] Não consegui criar o canal Bazaar:', error.message || error);
      return;
    }
  }

  bazaarMissingLogged = false;
  await setChannelDescription(teamspeak, channel, description);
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

const runExtrasCycle = async (teamspeak) => {
  if (cycleRunning) return;
  cycleRunning = true;
  try {
    // Busca tudo sequencial (polido com a API e com o page lock).
    const boosted = await tibiaAPI.getBoosted();
    const worldStatus = await tibiaAPI.getWorldStatus();
    const news = await tibiaAPI.getNews();
    const changelog = await tibiaAPI.getChangelog();
    const bazaar = await tibiaAPI.getBazaar();
    const bans = await tibiaAPI.getBans();
    const transfers = await tibiaAPI.getTransfers();

    if (teamspeak) {
      await updateDailyInfoChannel(teamspeak, { boosted, worldStatus, news, changelog });
      await updateBazaarChannel(teamspeak, bazaar);
    }

    // Alertas dependem do estado no Mongo. Sem Mongo, pula o ciclo
    // de alertas (nunca avisa sem conseguir registrar o que avisou).
    let state = await loadState();
    if (state === null && !getStateCollection()) {
      console.log('[EXTRAS] Mongo ainda não conectado — alertas pulados neste ciclo.');
      return;
    }
    state = state || {};

    const monitoredMap = await getMonitoredMap();
    state = await checkNewsAlerts(teamspeak, news, state);
    state = await checkChangelogAlert(teamspeak, changelog, state);
    state = await checkBanAlerts(teamspeak, bans, state, monitoredMap);
    state = await checkTransferAlerts(teamspeak, transfers, state, monitoredMap);
    await saveState(state);
  } catch (error) {
    console.error('[EXTRAS] Erro no ciclo:', error.message || error);
  } finally {
    cycleRunning = false;
  }
};

export const startRubinotExtras = (teamspeak) => {
  if (started) return;
  started = true;
  console.log('[EXTRAS] Daily Info + Bazaar (canais) e alertas (notícia/versão/ban/transfer) iniciados (ciclo de 10 min).');
  setTimeout(() => runExtrasCycle(teamspeak), FIRST_RUN_DELAY_MS);
  setInterval(() => runExtrasCycle(teamspeak), CYCLE_MS);
};
