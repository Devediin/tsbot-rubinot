// auto-registro.js (Rubinot) — grupo Visitante temporário (24h) e
// auto-add de friends a partir da descrição de membro de confiança.
//
// Regras (decisão do Edson):
// - Visitante: acesso temporário por 24h. Vê Daily Info/Bazaar/Top
//   Players/Status/Help e entra em voz, mas NÃO vê as listas
//   Friends/Friends Makers/Hunteds/Neutrals (subscribe 20 nesses canais; Visitante
//   tem subscribe 10) e nunca entra na lista de friends.
// - Membro de confiança (Registrado/Registrada ou staff: branco,
//   Server Admin, Admin, Leader, Bot Admin, Bot Moderator, Movedor):
//   o bot lê Main:/Makers: da descrição, valida cada char no
//   Rubinot (existe + mundo Infernum) e adiciona aos friends
//   sozinho. Spy, Visitante e Sem Descricao sozinhos NÃO entram;
//   vocação/level sozinhos também não (o bot dá esses grupos pra
//   qualquer um com Main: na descrição, inclusive spy).
// - Hunted/type bot nunca vira friend sozinho: alerta Bot Admin.
// - Sem auto-remoção de friend, nunca.
// - Expiração do Visitante fica no Mongo (visitor_expiry), então o
//   relógio sobrevive a restart do bot. Renovar = admin tira e
//   recoloca o grupo (o prazo recomeça da nova concessão).
//
// Ligado no init.js: startAutoRegistro(teamspeak), depois do
// loadTS3Cache. Ciclo de 1 min, queries TS3 espaçadas e sequenciais
// (lição do flood: nada de rajada, mesmo com allowlist).

import { TeamSpeak } from 'ts3-nodejs-library';
import mongoose from 'mongoose';
import TibiaAPI from '../api/tibia/index.js';
import Characters from '../api/models/characters.js';
import { extractDescriptionCharacters } from './registration-groups.js';

const { WORLD_NAME } = process.env;
const WORLD = WORLD_NAME || 'Infernum';
const tibiaAPI = new TibiaAPI({ worldName: WORLD });

const CYCLE_MS = 60000;
const FIRST_RUN_DELAY_MS = 3000;
const QUERY_GAP_MS = 220;
const VISITOR_GROUP_NAME = 'Visitante';
// Grupos de confiança: quem tem qualquer um deles auto-adiciona
// Main/Makers aos friends e cancela expiração de Visitante.
// O '' é o grupo em branco (dono). Spy/Visitante/Sem Descricao e
// vocação/level NÃO entram aqui de propósito.
const TRUSTED_GROUP_NAMES = ['', 'Server Admin', 'Admin', 'Leader', 'Bot Admin', 'Bot Moderator', 'Movedor', 'Registrado', 'Registrada'];
const VISITOR_DURATION_MS = 24 * 60 * 60 * 1000;
const VISITOR_WARN_BEFORE_MS = 60 * 60 * 1000;
const VISITOR_COLLECTION = 'visitor_expiry';
const LIST_CHANNEL_SUBSCRIBE_POWER = 20;
const LIST_CHANNEL_JOIN_POWER = 99;
const API_ERROR_RETRY_MS = 10 * 60 * 1000;

let started = false;
let cycleRunning = false;
let visitorDisabled = false;
let visitorCreateFailureLogged = false;
let mongoUnavailableLogged = false;
let lastQueryStartedAt = 0;
let queryChain = Promise.resolve();
let protectChain = Promise.resolve();
const protectErrorLogged = new Set();

// cldbid|descrição|char -> { status: 'invalid'|'error', at }
// Typo não repete API nem PM enquanto a descrição não mudar.
const validationCache = new Map();
// cldbid|descrição|char|tipo já alertado pros admins (conflito).
const conflictAlerted = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const prop = (obj, names) => {
  const pc = (obj && obj.propcache) || {};
  for (const name of names) {
    if (obj && obj[name] !== undefined) return obj[name];
    if (pc[name] !== undefined) return pc[name];
  }
  return undefined;
};

const escapeRegex = (str) => String(str).replace(/[-[\]{}()*+?%\\^$|#\s]/g, '\\$&');

const formatDateTime = (date) => new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
}).format(date);

// Todas as queries TS3 deste módulo passam por aqui: sequenciais e
// com respiro entre inícios, pra nunca virar rajada.
function query(fn) {
  const run = async () => {
    const wait = lastQueryStartedAt + QUERY_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastQueryStartedAt = Date.now();
    return fn();
  };
  const result = queryChain.then(run, run);
  queryChain = result.catch(() => {});
  return result;
}

function getVisitorCollection() {
  if (!mongoose.connection || mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    if (!mongoUnavailableLogged) {
      mongoUnavailableLogged = true;
      console.error('[AUTO-REGISTRO] Mongo indisponível — expiração de Visitante e auto-add pausados neste ciclo.');
    }
    return null;
  }
  mongoUnavailableLogged = false;
  return mongoose.connection.db.collection(VISITOR_COLLECTION);
}

const normalizeGroup = (g) => ({
  sgid: num(prop(g, ['sgid'])),
  name: String(prop(g, ['name']) || ''),
  type: num(prop(g, ['type'])),
});

async function resolveGroups(teamspeak) {
  const rawGroups = TeamSpeak.toArray(await query(() => teamspeak.serverGroupList()));
  const groups = rawGroups.map(normalizeGroup).filter((g) => g.sgid !== null && (g.type === 1 || g.type === null));
  const byName = new Map();
  for (const group of groups) {
    const key = group.name.trim().toLowerCase();
    if (!byName.has(key)) byName.set(key, group);
  }

  let visitor = byName.get(VISITOR_GROUP_NAME.toLowerCase()) || null;
  if (!visitor && !visitorDisabled) {
    try {
      const created = await query(() => teamspeak.serverGroupCreate(VISITOR_GROUP_NAME, 1));
      const sgid = num(prop(created, ['sgid']));
      if (!sgid) throw new Error('serverGroupCreate não devolveu sgid');
      visitor = { sgid, name: VISITOR_GROUP_NAME, type: 1 };
      byName.set(VISITOR_GROUP_NAME.toLowerCase(), visitor);
      console.log('[AUTO-REGISTRO] Grupo "' + VISITOR_GROUP_NAME + '" criado (sgid ' + sgid + ').');
    } catch (error) {
      visitorDisabled = true;
      if (!visitorCreateFailureLogged) {
        visitorCreateFailureLogged = true;
        console.error('[AUTO-REGISTRO] Não consegui criar o grupo "' + VISITOR_GROUP_NAME + '" (' + (error.message || error) + ') — parte de Visitante desligada até o próximo restart; auto-add e proteção das listas continuam.');
      }
    }
  }

  return {
    visitor,
    registered: ['Registrado', 'Registrada'].map((name) => byName.get(name.toLowerCase())).filter(Boolean),
    trusted: TRUSTED_GROUP_NAMES.map((name) => byName.get(name.toLowerCase())).filter(Boolean),
    movedor: byName.get('movedor') || null,
    botAdmin: byName.get('bot admin') || null,
    botModerator: byName.get('bot moderator') || null,
  };
}

// spec: { group, exact: {perm: [valor, skip]}, minimum: {perm: valor} }
async function ensureGroupPowers(teamspeak, specs) {
  for (const spec of specs) {
    if (!spec.group) continue;
    try {
      const perms = TeamSpeak.toArray(await query(() => teamspeak.serverGroupPermList(spec.group.sgid, true)));
      const current = new Map();
      for (const perm of perms) {
        const name = String(perm.permname || perm.permsid || '');
        if (name) current.set(name, num(perm.permvalue));
      }

      const changes = [];
      for (const [name, pair] of Object.entries(spec.exact || {})) {
        const value = pair[0];
        const skip = pair[1] || 0;
        if (current.get(name) !== value) changes.push([name, value, skip]);
      }
      for (const [name, minimum] of Object.entries(spec.minimum || {})) {
        const value = current.get(name);
        if (value === undefined || value === null || value < minimum) changes.push([name, minimum, 0]);
      }

      for (const [name, value, skip] of changes) {
        await query(() => teamspeak.serverGroupAddPerm(spec.group.sgid, name, value, skip, 0));
      }
      if (changes.length > 0) {
        console.log('[AUTO-REGISTRO] Poderes do grupo "' + spec.group.name + '" ajustados: ' + changes.map(([name, value]) => name + '=' + value).join(', ') + '.');
      }
    } catch (error) {
      console.error('[AUTO-REGISTRO] Erro ajustando poderes do grupo "' + spec.group.name + '":', error.message || error);
    }
  }
}

export function isListChannelName(name) {
  const clean = String(name || '').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return /(^|\s)(rubinot\s+)?(friends makers|friends|hunteds|enemys|enemies|neutrals)(\s|\(|$)/.test(clean)
    || /(^|\s)(rubinot\s+)?neutrals page \d+/.test(clean);
}

// Listas (Friends/Friends Makers/Hunteds/Neutrals+páginas) ficam subscribe 20 +
// join 99: Registrado (subscribe 20) vê, Visitante (10) não vê,
// ninguém entra. Autocura se alguém baixar; só edita se diferente.
export function protectListChannels(teamspeak) {
  const run = async () => {
    if (!teamspeak) return;
    const channels = TeamSpeak.toArray(await query(() => teamspeak.channelList()));
    for (const channel of channels) {
      const cid = num(prop(channel, ['cid']));
      const name = String(prop(channel, ['channel_name', 'name']) || '');
      if (!cid || !isListChannelName(name)) continue;

      let subscribe = num(prop(channel, ['channel_needed_subscribe_power']));
      let join = num(prop(channel, ['channel_needed_join_power']));
      if (subscribe === null || join === null) {
        try {
          const perms = TeamSpeak.toArray(await query(() => teamspeak.channelPermList(cid, true)));
          const find = (permName) => {
            const found = perms.find((p) => p.permsid === permName || p.permname === permName);
            return found ? num(found.permvalue) : null;
          };
          if (subscribe === null) subscribe = find('i_channel_needed_subscribe_power');
          if (join === null) join = find('i_channel_needed_join_power');
        } catch (error) {
          console.error('[AUTO-REGISTRO] Erro lendo poderes do canal "' + name + '":', error.message || error);
          continue;
        }
      }

      const editParams = {};
      if (subscribe !== LIST_CHANNEL_SUBSCRIBE_POWER) {
        editParams.channel_needed_subscribe_power = LIST_CHANNEL_SUBSCRIBE_POWER;
      }
      // Spacer não aceita join power (invalid parameter) e ninguém
      // entra num spacer mesmo: só subscribe protege a página.
      const isSpacer = /^\[(c|l|r)spacer\]/i.test(name.trim());
      if (!isSpacer && join !== LIST_CHANNEL_JOIN_POWER) {
        editParams.channel_needed_join_power = LIST_CHANNEL_JOIN_POWER;
      }
      if (Object.keys(editParams).length > 0) {
        try {
          await query(() => teamspeak.channelEdit(cid, editParams));
          console.log('[AUTO-REGISTRO] Canal de lista "' + name + '" protegido (subscribe ' + LIST_CHANNEL_SUBSCRIBE_POWER + (isSpacer ? ', spacer' : ', join ' + LIST_CHANNEL_JOIN_POWER) + ').');
        } catch (error) {
          // Se o servidor recusar o pacote, tenta só o subscribe,
          // que é o que esconde a lista do Visitante.
          let recovered = false;
          if (editParams.channel_needed_subscribe_power !== undefined && editParams.channel_needed_join_power !== undefined) {
            try {
              await query(() => teamspeak.channelEdit(cid, { channel_needed_subscribe_power: LIST_CHANNEL_SUBSCRIBE_POWER }));
              recovered = true;
              console.log('[AUTO-REGISTRO] Canal de lista "' + name + '" protegido só no subscribe ' + LIST_CHANNEL_SUBSCRIBE_POWER + ' (servidor recusou join power).');
            } catch (_) {}
          }
          if (!recovered && !protectErrorLogged.has(cid)) {
            protectErrorLogged.add(cid);
            console.error('[AUTO-REGISTRO] Erro protegendo canal "' + name + '":', error.message || error);
          }
        }
      }
    }
  };
  const result = protectChain.then(run, run);
  protectChain = result.catch(() => {});
  return result;
}

function normalizeClient(client) {
  const groupsRaw = prop(client, ['client_servergroups']);
  let groups = [];
  if (Array.isArray(groupsRaw)) groups = groupsRaw.map(num).filter((n) => n !== null);
  else if (typeof groupsRaw === 'string') groups = groupsRaw.split(',').map(num).filter((n) => n !== null);
  return {
    raw: client,
    clid: num(prop(client, ['clid'])),
    cldbid: num(prop(client, ['client_database_id', 'cldbid'])),
    nickname: String(prop(client, ['client_nickname', 'nickname']) || 'alguém'),
    groups,
  };
}

async function getOnlineClients(teamspeak) {
  const rawClients = TeamSpeak.toArray(await query(() => teamspeak.clientList({ client_type: 0 })));
  const clients = [];
  for (const rawClient of rawClients) {
    const client = normalizeClient(rawClient);
    if (!client.clid || !client.cldbid) continue;
    if (!client.groups.length) {
      try {
        const info = TeamSpeak.toArray(await query(() => teamspeak.clientInfo(client.clid)))[0] || {};
        const enriched = normalizeClient({ ...info, propcache: info });
        client.groups = enriched.groups;
        if (enriched.nickname && enriched.nickname !== 'alguém') client.nickname = enriched.nickname;
      } catch (_) {}
    }
    clients.push(client);
  }
  return clients;
}

async function pmClient(client, message) {
  if (!client || !client.raw || typeof client.raw.message !== 'function') return false;
  try {
    await query(() => client.raw.message(message));
    return true;
  } catch (_) {
    return false;
  }
}

async function pmBotAdmins(onlineClients, botAdminSgid, message) {
  if (!botAdminSgid) return 0;
  let sent = 0;
  for (const client of onlineClients) {
    if (!client.groups.includes(botAdminSgid)) continue;
    if (await pmClient(client, message)) sent += 1;
  }
  return sent;
}

async function getGroupMembers(teamspeak, group) {
  if (!group) return [];
  const members = TeamSpeak.toArray(await query(() => teamspeak.serverGroupClientList(group.sgid)));
  return members
    .map((member) => ({
      cldbid: num(prop(member, ['cldbid', 'client_database_id'])),
      nickname: String(prop(member, ['client_nickname', 'nickname']) || ''),
    }))
    .filter((member) => member.cldbid !== null);
}

export function visitorDecision({ now, record, isMember, isTrusted }) {
  if (isMember && isTrusted) return 'cancel-trusted';
  if (!isMember) return record ? 'cleanup-removed' : 'none';
  if (!record) return 'grant';
  const expiresAt = new Date(record.expiresAt).getTime();
  if (!Number.isFinite(expiresAt)) return 'grant';
  if (now >= expiresAt) return 'expire';
  if (!record.warned && expiresAt - now <= VISITOR_WARN_BEFORE_MS) return 'warn';
  return 'keep';
}

async function processVisitors(teamspeak, groups, onlineClients) {
  if (!groups.visitor || visitorDisabled) return;
  const collection = getVisitorCollection();
  if (!collection) return;

  const visitorMembers = await getGroupMembers(teamspeak, groups.visitor);
  const trustedIds = new Set();
  for (const group of groups.trusted) {
    const members = await getGroupMembers(teamspeak, group);
    for (const member of members) trustedIds.add(member.cldbid);
  }

  const records = await collection.find({}).toArray();
  const recordByCldbid = new Map(records.map((record) => [Number(record.cldbid), record]));
  const memberByCldbid = new Map(visitorMembers.map((member) => [member.cldbid, member]));
  const onlineByCldbid = new Map(onlineClients.map((client) => [client.cldbid, client]));
  const botAdminSgid = groups.botAdmin ? groups.botAdmin.sgid : null;
  const now = Date.now();

  const allCldbid = new Set([...recordByCldbid.keys(), ...memberByCldbid.keys()]);
  for (const cldbid of allCldbid) {
    const record = recordByCldbid.get(cldbid) || null;
    const member = memberByCldbid.get(cldbid) || null;
    const onlineClient = onlineByCldbid.get(cldbid) || null;
    const nickname = (member && member.nickname) || (onlineClient && onlineClient.nickname) || (record && record.nickname) || ('cldbid ' + cldbid);
    const decision = visitorDecision({
      now,
      record,
      isMember: Boolean(member),
      isTrusted: trustedIds.has(cldbid),
    });

    try {
      if (decision === 'cleanup-removed') {
        await collection.deleteOne({ cldbid });
        console.log('[AUTO-REGISTRO] Visitante "' + nickname + '" saiu do grupo antes do prazo — relógio limpo sem aviso de expiração.');
      } else if (decision === 'cancel-trusted') {
        await query(() => teamspeak.serverGroupDelClient(cldbid, groups.visitor.sgid));
        await collection.deleteOne({ cldbid });
        console.log('[AUTO-REGISTRO] "' + nickname + '" virou membro de confiança — grupo Visitante removido e expiração cancelada.');
        await pmBotAdmins(onlineClients, botAdminSgid, '✅ [b]' + nickname + '[/b] virou membro: grupo Visitante removido e prazo de 24h cancelado.');
        if (onlineClient) await pmClient(onlineClient, '✅ Você agora é membro do servidor — o acesso temporário de Visitante foi encerrado.');
      } else if (decision === 'grant') {
        const grantedAt = new Date(now);
        const expiresAt = new Date(now + VISITOR_DURATION_MS);
        await collection.updateOne(
          { cldbid },
          { $set: { cldbid, nickname, grantedAt, expiresAt, warned: false } },
          { upsert: true }
        );
        console.log('[AUTO-REGISTRO] Visitante "' + nickname + '" concedido até ' + formatDateTime(expiresAt) + ' (24h).');
        await pmBotAdmins(onlineClients, botAdminSgid, '👤 Visitante [b]' + nickname + '[/b] até [b]' + formatDateTime(expiresAt) + '[/b] (24h, sem ver Friends/Friends Makers/Hunteds/Neutrals).');
        if (onlineClient) {
          await pmClient(onlineClient, '👤 Você está como [b]Visitante[/b] até [b]' + formatDateTime(expiresAt) + '[/b]. Nesse período você não vê as listas Friends/Friends Makers/Hunteds/Neutrals. Pra continuar depois, peça registro a um Leader ou Admin.');
        }
      } else if (decision === 'warn') {
        if (onlineClient) {
          const sent = await pmClient(onlineClient, '⏳ Seu acesso de [b]Visitante[/b] expira em [b]' + formatDateTime(new Date(record.expiresAt)) + '[/b] (menos de 1h). Pra continuar no servidor, peça registro a um Leader ou Admin.');
          if (sent) await collection.updateOne({ cldbid }, { $set: { warned: true, nickname } });
        }
      } else if (decision === 'expire') {
        await query(() => teamspeak.serverGroupDelClient(cldbid, groups.visitor.sgid));
        await collection.deleteOne({ cldbid });
        console.log('[AUTO-REGISTRO] Visitante "' + nickname + '" expirou (24h) — grupo removido.');
        await pmBotAdmins(onlineClients, botAdminSgid, '⏳ Visitante [b]' + nickname + '[/b] expirou (24h) e voltou pra Spy.');
        if (onlineClient) await pmClient(onlineClient, '⏳ Seu acesso de [b]Visitante[/b] expirou. Pra voltar a ver os canais e entrar em voz, peça registro a um Leader ou Admin.');
      } else if (decision === 'keep' && record && nickname && record.nickname !== nickname) {
        await collection.updateOne({ cldbid }, { $set: { nickname } });
      }
    } catch (error) {
      console.error('[AUTO-REGISTRO] Erro processando Visitante "' + nickname + '":', error.message || error);
    }
  }
}

async function processAutoAdd(teamspeak, groups, onlineClients) {
  if (!getVisitorCollection()) return;
  const trustedSgids = new Set(groups.trusted.map((group) => group.sgid));
  if (trustedSgids.size === 0) return;
  const botAdminSgid = groups.botAdmin ? groups.botAdmin.sgid : null;

  for (const client of onlineClients) {
    // Trava principal: só membro de confiança auto-adiciona
    // (Registrado ou staff). Spy, Visitante, Sem Descricao e
    // vocação/level sozinhos ficam fora.
    if (!client.groups.some((sgid) => trustedSgids.has(sgid))) continue;

    let description = '';
    try {
      const info = TeamSpeak.toArray(await query(() => teamspeak.clientInfo(client.clid)))[0] || {};
      description = String(prop(info, ['client_description', 'description']) || '').trim();
    } catch (error) {
      console.error('[AUTO-REGISTRO] Erro lendo descrição de "' + client.nickname + '":', error.message || error);
      continue;
    }
    if (!description) continue;

    const names = extractDescriptionCharacters(description);
    if (names.length === 0) continue;

    const added = [];
    const conflicts = [];
    const invalid = [];

    for (const name of names) {
      try {
        const existing = await Characters.findOne({
          characterName: { $regex: new RegExp('^' + escapeRegex(name) + '$', 'i') },
        }).lean();

        if (existing) {
          if (existing.type === 'friend') continue;
          const conflictKey = client.cldbid + '|' + description + '|' + name.toLowerCase() + '|' + existing.type;
          if (!conflictAlerted.has(conflictKey)) {
            conflictAlerted.add(conflictKey);
            conflicts.push(name + ' (hoje: ' + existing.type + ')');
          }
          continue;
        }

        const cacheKey = client.cldbid + '|' + description + '|' + name.toLowerCase();
        const cached = validationCache.get(cacheKey);
        if (cached && cached.status === 'invalid') continue;
        if (cached && cached.status === 'error' && Date.now() - cached.at < API_ERROR_RETRY_MS) continue;

        let info = null;
        try {
          const result = await tibiaAPI.getCharacterInformation(name);
          info = result && result.info ? result.info : null;
        } catch (error) {
          validationCache.set(cacheKey, { status: 'error', at: Date.now() });
          console.error('[AUTO-REGISTRO] API falhou validando "' + name + '" (descrição de "' + client.nickname + '") — tento de novo depois:', error.message || error);
          continue;
        }

        const level = Number(info && info.level);
        const vocation = String((info && info.vocation) || '');
        const world = String((info && info.world) || '');
        const isValid = info && level > 0 && vocation && vocation !== 'None'
          && world.toLowerCase() === WORLD.toLowerCase();

        if (!isValid) {
          validationCache.set(cacheKey, { status: 'invalid', at: Date.now() });
          invalid.push(name);
          console.log('[AUTO-REGISTRO] "' + name + '" da descrição de "' + client.nickname + '" não validou no ' + WORLD + ' (level ' + (level || 0) + ', vocação ' + (vocation || '—') + ', mundo ' + (world || '—') + ') — não adicionei.');
          continue;
        }

        const guildName = typeof info.guild === 'string'
          ? info.guild
          : (info.guild && info.guild.name ? String(info.guild.name) : null);
        const canonicalName = String(info.name || name).trim();
        try {
          await new Characters({
            characterName: canonicalName,
            type: 'friend',
            guildName: guildName || null,
            isFocus: false,
            source: 'auto-registro-descricao',
            sourceTsCldbid: client.cldbid,
          }).save();
          added.push(canonicalName);
          console.log('[AUTO-REGISTRO] Friend auto-adicionado: "' + canonicalName + '" (descrição de "' + client.nickname + '", cldbid ' + client.cldbid + ').');
        } catch (error) {
          // Corrida com outro cadastro: se agora existe como friend, ok.
          const raced = await Characters.findOne({
            characterName: { $regex: new RegExp('^' + escapeRegex(canonicalName) + '$', 'i') },
          }).lean();
          if (!raced || raced.type !== 'friend') throw error;
        }
      } catch (error) {
        console.error('[AUTO-REGISTRO] Erro no auto-add de "' + name + '" (descrição de "' + client.nickname + '"):', error.message || error);
      }
    }

    if (added.length > 0) {
      await pmBotAdmins(
        onlineClients,
        botAdminSgid,
        '✅ Auto-registro: [b]' + added.join(', ') + '[/b] adicionado aos Friends pela descrição de [b]' + client.nickname + '[/b].'
      );
    }
    if (conflicts.length > 0) {
      await pmBotAdmins(
        onlineClients,
        botAdminSgid,
        '⚠️ Auto-registro NÃO virou pra friend: [b]' + conflicts.join(', ') + '[/b] está na descrição de [b]' + client.nickname + '[/b], mas já está cadastrado em outra lista. Um admin precisa decidir.'
      );
    }
    if (invalid.length > 0) {
      await pmClient(
        client,
        '⚠️ Não consegui validar na sua descrição: [b]' + invalid.join(', ') + '[/b]. Confira se o nome está exato e se o char é do ' + WORLD + '. Formato: [b]Main: NomeDoChar[/b] e [b]Makers: Nome1, Nome2[/b].'
      );
    }
  }
}

async function runCycle(teamspeak) {
  if (cycleRunning) return;
  cycleRunning = true;
  try {
    const groups = await resolveGroups(teamspeak);

    try {
      await ensureGroupPowers(teamspeak, [
        {
          group: groups.visitor,
          exact: {
            i_channel_join_power: [10, 0],
            i_channel_subscribe_power: [10, 0],
            i_client_talk_power: [10, 0],
            i_client_move_power: [0, 0],
            i_client_kick_from_server_power: [0, 0],
            i_client_kick_from_channel_power: [0, 0],
            i_client_ban_power: [0, 0],
            i_client_needed_move_power: [10, 1],
            i_client_needed_kick_from_server_power: [10, 1],
            i_client_needed_kick_from_channel_power: [10, 1],
            i_client_needed_ban_power: [10, 1],
          },
        },
        ...groups.registered.map((group) => ({
          group,
          minimum: {
            i_channel_join_power: 10,
            i_channel_subscribe_power: LIST_CHANNEL_SUBSCRIBE_POWER,
          },
        })),
        { group: groups.movedor, minimum: { i_channel_subscribe_power: LIST_CHANNEL_SUBSCRIBE_POWER } },
        { group: groups.botAdmin, minimum: { i_channel_subscribe_power: LIST_CHANNEL_SUBSCRIBE_POWER } },
        { group: groups.botModerator, minimum: { i_channel_subscribe_power: LIST_CHANNEL_SUBSCRIBE_POWER } },
      ]);
    } catch (error) {
      console.error('[AUTO-REGISTRO] Erro garantindo poderes dos grupos:', error.message || error);
    }

    try {
      await protectListChannels(teamspeak);
    } catch (error) {
      console.error('[AUTO-REGISTRO] Erro protegendo canais de lista:', error.message || error);
    }

    const onlineClients = await getOnlineClients(teamspeak);

    try {
      await processVisitors(teamspeak, groups, onlineClients);
    } catch (error) {
      console.error('[AUTO-REGISTRO] Erro no ciclo de Visitante:', error.message || error);
    }

    try {
      await processAutoAdd(teamspeak, groups, onlineClients);
    } catch (error) {
      console.error('[AUTO-REGISTRO] Erro no ciclo de auto-add:', error.message || error);
    }
  } catch (error) {
    console.error('[AUTO-REGISTRO] Erro no ciclo:', error.message || error);
  } finally {
    cycleRunning = false;
  }
}

export function startAutoRegistro(teamspeak) {
  if (started || !teamspeak) return;
  started = true;
  console.log('[AUTO-REGISTRO] Visitante 24h + auto-add de membro de confiança (Main/Makers) iniciado (ciclo de 1 min).');
  console.log('[AUTO-REGISTRO] Primeiro ciclo pode auto-adicionar membros online que ainda não estavam nos Friends — esperado, com PM pros Bot Admins.');
  setTimeout(() => runCycle(teamspeak), FIRST_RUN_DELAY_MS);
  setInterval(() => runCycle(teamspeak), CYCLE_MS);
}
