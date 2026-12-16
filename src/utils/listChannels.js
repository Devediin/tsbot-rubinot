// listChannels.js — Friends / Friends Makers / Hunteds.
// O type interno no Mongo continua 'enemy' (compatibilidade); toda
// exibição usa hunted/hunteds. Makers continuam type 'friend' no
// banco, então turbo, coletor, WhatsApp e portal seguem monitorando;
// a separação mains x makers é só nos canais do TS.

const cleanName = (name) => String(name || '').replace(/\s+/g, ' ').trim();
const lowerName = (name) => cleanName(name).toLowerCase();

export function extractMainFromDescription(description = '') {
  const normalized = String(description || '').replace(/\\s/g, ' ').replace(/\s+/g, ' ').trim();
  const match = normalized.match(/Main\s*[:=-]\s*([^|\r\n#,]+)/i);
  return match ? cleanName(match[1]) : null;
}

export function extractMakersFromDescription(description = '') {
  const normalized = String(description || '').replace(/\\s/g, ' ').replace(/\s+/g, ' ').trim();
  const match = normalized.match(/Makers?\s*[:=-]\s*([^|\r\n#]+)/i);
  if (!match) return [];
  const seen = new Set();
  return match[1].split(',').map(cleanName).filter((name) => {
    const key = lowerName(name);
    if (!name || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Classifica descrições de usuários do TS. Main manda no conflito:
// se um char é main de alguém e maker de outro, fica em Friends.
export function classifyDescriptions(descriptions = []) {
  const mains = new Set();
  const makers = new Set();
  for (const description of descriptions || []) {
    const main = extractMainFromDescription(description);
    if (main) mains.add(lowerName(main));
    for (const maker of extractMakersFromDescription(description)) makers.add(lowerName(maker));
  }
  for (const main of mains) makers.delete(main);
  return { mains, makers };
}

// Só move quem JÁ está na Friends. Maker fora da Friends não é
// inventado; nome exato (sem substring), comparação sem caixa.
export function splitFriendsByMakers(friendCharacters = [], classification = {}) {
  const mains = classification.mains || new Set();
  const makers = classification.makers || new Set();
  const mainFriends = [];
  const makerFriends = [];
  for (const character of friendCharacters || []) {
    const key = lowerName(character && character.characterName);
    if (key && makers.has(key) && !mains.has(key)) makerFriends.push(character);
    else mainFriends.push(character);
  }
  return { mainFriends, makerFriends };
}

const toArray = (value) => {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  return [value];
};

const prop = (obj, keys) => {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
    if (obj && obj.propcache && obj.propcache[key] !== undefined && obj.propcache[key] !== null) {
      return obj.propcache[key];
    }
  }
  return null;
};

const getChannelName = (channel) => String(prop(channel, ['channel_name', 'name']) || '');
const getChannelCid = (channel) => Number(prop(channel, ['cid']) || 0);
const getChannelPid = (channel) => Number(prop(channel, ['channel_pid', 'pid', 'cpid']) || 0);
const getChannelOrder = (channel) => Number(prop(channel, ['channel_order']) || 0);

// Nome normalizado pra reconhecer o canal: sem spacer, sem emoji,
// sem contagem (n/n). Mantém o prefixo "rubinot" quando existe.
export function normalizeListChannelName(name) {
  return String(name || '')
    .replace(/^\[[^\]]*spacer[^\]]*\]/i, '')
    .replace(/\s*\(\d+\s*\/\s*\d+\)\s*$/, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const stripRubinotPrefix = (normalized) => normalized.replace(/^rubinot\s+/, '');

export function listChannelKind(name) {
  const base = stripRubinotPrefix(normalizeListChannelName(name));
  if (base === 'friends') return 'friend';
  if (base === 'friends makers') return 'friend-makers';
  if (base === 'hunteds' || base === 'hunted') return 'hunted';
  if (base === 'enemys' || base === 'enemies' || base === 'enemy') return 'legacy-hunted';
  if (base === 'neutrals') return 'neutral';
  return null;
}

export function findListChannel(channels = [], type) {
  const list = channels || [];
  if (type === 'enemy' || type === 'hunted') {
    return list.find((c) => listChannelKind(getChannelName(c)) === 'hunted')
      || list.find((c) => listChannelKind(getChannelName(c)) === 'legacy-hunted')
      || null;
  }
  return list.find((c) => listChannelKind(getChannelName(c)) === type) || null;
}

export function desiredListChannelName(type, onlineCount, totalCount, useRubinotPrefix = false) {
  const prefix = useRubinotPrefix ? 'Rubinot ' : '';
  const label = type === 'friend'
    ? 'Friends'
    : type === 'friend-makers'
      ? 'Friends Makers'
      : 'Hunteds';
  return '[cspacer]' + prefix + label + ' (' + onlineCount + '/' + totalCount + ')';
}

async function applyListChannelPerms(teamspeak, cid) {
  if (!cid || typeof teamspeak.channelSetPerm !== 'function') return;
  try {
    await teamspeak.channelSetPerm(cid, 'i_channel_needed_subscribe_power', 20);
  } catch (error) {
    console.error('[LISTAS] Erro subscribe 20 cid=' + cid + ':', error.message || error);
  }
  try {
    await teamspeak.channelSetPerm(cid, 'i_channel_needed_join_power', 99);
  } catch (_) {
    // Spacer pode recusar join power; subscribe 20 é o que esconde
    // a lista do Visitante (subscribe 10).
  }
}

// Atualiza Friends / Friends Makers / Hunteds reaproveitando o canal
// existente (renomeia Enemys -> Hunteds no mesmo cid, sem duplicar).
// Friends Makers é criado logo abaixo de Friends se não existir;
// Hunteds fica logo abaixo de Friends Makers.
export async function ensureListChannel(teamspeak, type, onlineData = {}, options = {}) {
  if (!teamspeak || !['friend', 'friend-makers', 'enemy', 'hunted'].includes(type)) return false;
  const kind = type === 'enemy' ? 'hunted' : type;
  const channels = toArray(await teamspeak.channelList());
  const friendChannel = findListChannel(channels, 'friend');
  const makersChannel = findListChannel(channels, 'friend-makers');
  const useRubinotPrefix = Boolean(options.rubinotPrefix)
    || normalizeListChannelName(getChannelName(friendChannel)).startsWith('rubinot ');
  const onlineCount = onlineData.online ? onlineData.online.length : 0;
  const totalCount = onlineData.dbCharacters ? onlineData.dbCharacters.length : 0;
  const desiredName = desiredListChannelName(kind, onlineCount, totalCount, useRubinotPrefix);
  const description = onlineData.description || '';

  let anchor = null;
  if (kind === 'friend-makers') anchor = friendChannel;
  if (kind === 'hunted') anchor = makersChannel || friendChannel;

  const existing = findListChannel(channels, kind);
  if (kind === 'hunted') {
    const legacy = channels.find((c) => listChannelKind(getChannelName(c)) === 'legacy-hunted');
    const current = channels.find((c) => listChannelKind(getChannelName(c)) === 'hunted');
    if (legacy && current && getChannelCid(legacy) !== getChannelCid(current)) {
      console.log('[LISTAS] Hunteds e canal antigo coexistem; usando Hunteds (cid '
        + getChannelCid(current) + '), antigo cid ' + getChannelCid(legacy) + ' não foi apagado.');
    }
  }

  if (!existing) {
    if (kind !== 'friend-makers') {
      console.log('[LISTAS] Canal ' + desiredName + ' não encontrado; nada criado.');
      return false;
    }
    const created = await teamspeak.channelCreate(desiredName, {
      channel_description: description,
      channel_flag_permanent: 1,
      channel_flag_maxclients_unlimited: 0,
      channel_maxclients: 0,
      ...(anchor ? { cpid: getChannelPid(anchor), channel_order: getChannelCid(anchor) } : {}),
    });
    const createdCid = getChannelCid(toArray(created)[0] || created);
    await applyListChannelPerms(teamspeak, createdCid);
    console.log('[LISTAS] Canal Friends Makers criado abaixo de Friends (cid ' + createdCid + ').');
    return true;
  }

  const cid = getChannelCid(existing);
  if (!cid) return false;
  const editParams = {};
  if (getChannelName(existing) !== desiredName) editParams.channel_name = desiredName;
  const currentDescription = String(prop(existing, ['channel_description']) || '');
  if (currentDescription !== description) editParams.channel_description = description;
  if (anchor && getChannelCid(anchor) !== cid) {
    if (getChannelOrder(existing) !== getChannelCid(anchor) || getChannelPid(existing) !== getChannelPid(anchor)) {
      editParams.channel_order = getChannelCid(anchor);
      editParams.cpid = getChannelPid(anchor);
    }
  }
  if (Object.keys(editParams).length > 0) {
    if (typeof teamspeak.getChannelByID === 'function') {
      const channel = await teamspeak.getChannelByID(cid);
      if (channel && typeof channel.edit === 'function') await channel.edit(editParams);
      else await teamspeak.channelEdit(cid, editParams);
    } else {
      await teamspeak.channelEdit(cid, editParams);
    }
    if (editParams.channel_name) {
      console.log('[LISTAS] Canal renomeado/atualizado: ' + desiredName + ' (cid ' + cid + ').');
    }
  }
  await applyListChannelPerms(teamspeak, cid);
  return true;
}

// Descrições de TODOS os usuários do TS (banco de clients), não só
// quem está online agora: sem isso o maker voltava pra Friends
// quando o dono deslogava do TS. Cache de 10 min, sequencial, sem
// pedido ao tibia.com. Se o banco de clients falhar, cai pras
// descrições de quem está online e mantém o cache anterior.
let classificationCache = { at: 0, value: { mains: new Set(), makers: new Set() } };
let classificationInFlight = null;
const CLASSIFICATION_TTL_MS = 600000;

async function readClientDescription(teamspeak, cldbid) {
  let info = null;
  if (typeof teamspeak.execute === 'function') {
    info = await teamspeak.execute('clientdbinfo', { cldbid: Number(cldbid) });
  } else if (typeof teamspeak.clientDBInfo === 'function') {
    info = await teamspeak.clientDBInfo(Number(cldbid));
  } else if (typeof teamspeak.clientDbInfo === 'function') {
    info = await teamspeak.clientDbInfo(Number(cldbid));
  }
  const row = toArray(info)[0] || info || {};
  return String(prop(row, ['client_description', 'description']) || '');
}

async function fetchClassification(teamspeak) {
  const descriptions = [];
  let dbOk = false;
  try {
    if (typeof teamspeak.clientDBList === 'function') {
      let start = 0;
      const pageSize = 200;
      for (;;) {
        const page = toArray(await teamspeak.clientDBList(start, pageSize, false));
        for (const client of page) {
          const cldbid = prop(client, ['cldbid', 'client_database_id']);
          const direct = prop(client, ['client_description', 'description']);
          if (direct) descriptions.push(String(direct));
          else if (cldbid) {
            try {
              const description = await readClientDescription(teamspeak, cldbid);
              if (description) descriptions.push(description);
            } catch (_) {}
          }
        }
        dbOk = true;
        if (page.length < pageSize) break;
        start += pageSize;
        if (start > 2000) break;
      }
    }
  } catch (error) {
    console.error('[LISTAS] Banco de clients do TS falhou (' + (error.message || error) + '); usando descrições online.');
  }
  try {
    const clients = toArray(await teamspeak.clientList({ client_type: 0 }));
    for (const client of clients) {
      const clid = prop(client, ['clid']);
      if (!clid || typeof teamspeak.clientInfo !== 'function') continue;
      try {
        const info = toArray(await teamspeak.clientInfo(clid))[0] || {};
        const description = prop(info, ['client_description', 'description']);
        if (description) descriptions.push(String(description));
      } catch (_) {}
    }
  } catch (_) {}
  if (!dbOk && descriptions.length === 0 && classificationCache.at > 0) {
    return classificationCache.value;
  }
  return classifyDescriptions(descriptions);
}

export async function getDescriptionClassification(teamspeak) {
  if (!teamspeak) return classificationCache.value;
  if (Date.now() - classificationCache.at < CLASSIFICATION_TTL_MS) return classificationCache.value;
  if (!classificationInFlight) {
    classificationInFlight = fetchClassification(teamspeak)
      .then((value) => {
        classificationCache = { at: Date.now(), value };
        console.log('[LISTAS] Descrições TS: ' + value.mains.size + ' main(s), '
          + value.makers.size + ' maker(s) registrado(s).');
        return value;
      })
      .catch((error) => {
        console.error('[LISTAS] Erro lendo descrições do TS:', error.message || error);
        return classificationCache.value;
      })
      .finally(() => { classificationInFlight = null; });
  }
  return classificationInFlight;
}

// Só pra teste/simulação.
export function resetDescriptionClassificationCache() {
  classificationCache = { at: 0, value: { mains: new Set(), makers: new Set() } };
  classificationInFlight = null;
}

// Troca só o texto visível; type/comando interno continua enemy.
export function displayHuntedText(text) {
  return String(text || '')
    .replace(/!addEnemysByGuild/g, '!addHuntedsByGuild')
    .replace(/!removeEnemysByGuild/g, '!removeHuntedsByGuild')
    .replace(/!syncGuildEnemys/g, '!syncGuildHunteds')
    .replace(/!addEnemy/g, '!addHunted')
    .replace(/!removeEnemy/g, '!removeHunted')
    .replace(/!removeguildenemy/g, '!removeguildhunted')
    .replace(/!removeenemybyguild/g, '!removehuntedbyguild')
    .replace(/!cleannoguildenemy/g, '!cleannoguildhunted')
    .replace(/\bENEMYS\b/g, 'HUNTEDS')
    .replace(/\bENEMIES\b/g, 'HUNTEDS')
    .replace(/\bENEMY\b/g, 'HUNTED')
    .replace(/\bEnemys\b/g, 'Hunteds')
    .replace(/\bEnemies\b/g, 'Hunteds')
    .replace(/\bEnemy\b/g, 'Hunted')
    .replace(/\benemys\b/g, 'hunteds')
    .replace(/\benemies\b/g, 'hunteds')
    .replace(/\benemy\b/g, 'hunted')
    .replace(/\bINIMIGOS\b/g, 'HUNTEDS')
    .replace(/\bINIMIGO\b/g, 'HUNTED')
    .replace(/\bInimigos\b/g, 'Hunteds')
    .replace(/\bInimigo\b/g, 'Hunted')
    .replace(/\binimigos\b/g, 'hunteds')
    .replace(/\binimigo\b/g, 'hunted');
}
