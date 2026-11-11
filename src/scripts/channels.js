import { getChannelId } from '../utils/ts3-resolver';

// ═══════════════════════════════════════════════════════════════
// NOMES EXCLUSIVOS DO RUBINOT — NUNCA EDITAR OS CANAIS DO GLOBAL
// ═══════════════════════════════════════════════════════════════
const NEUTRAL_PARENT_NAME = '[cspacer]Rubinot Neutrals';
const FRIEND_CHANNEL_NAME = '[cspacer]Rubinot Friends';
const ENEMY_CHANNEL_NAME  = '[cspacer]Rubinot Enemys';
const NEUTRAL_PAGE_PREFIX = '[cspacer]Rubinot Neutrals Page ';

const getChannelNameByType = (type) => {
  if (type === 'friend') return FRIEND_CHANNEL_NAME;
  if (type === 'enemy') return ENEMY_CHANNEL_NAME;
  if (type === 'neutral') return NEUTRAL_PARENT_NAME;
  return null;
};

const getChannelEditPermissionsByType = (type) => {
  if (type === 'enemy') {
    return {
      channel_needed_join_power: 50,
      channel_needed_subscribe_power: 50,
    };
  }

  return {
    channel_needed_join_power: 2,
    channel_needed_subscribe_power: 2,
  };
};

const applyNeutralPagePermissions = async (teamspeak, cid) => {
  try {
    await teamspeak.channelSetPerm(Number(cid), 'i_channel_needed_subscribe_power', 2);
    await teamspeak.channelSetPerm(Number(cid), 'i_channel_needed_join_power', 99);
    await teamspeak.channelSetPerm(Number(cid), 144, 2);
  } catch (error) {
    console.error(`[CHANNELS RUBINOT] Erro aplicando perms na neutral page cid=${cid}:`, error.message || error);
  }
};

const findRubinotChannelByName = async (teamspeak, targetName) => {
  const channels = await teamspeak.channelList();
  return channels.find(({ propcache = {} }) => {
    const name = String(propcache.channel_name || '');
    // Busca exata ou com sufixo de contagem (X/Y)
    return name === targetName || name.startsWith(`${targetName} (`);
  }) || null;
};

/**
 * Atualiza canal Rubinot Friends, Rubinot Enemys ou Rubinot Neutrals (pai).
 */
export const updateChannel = async (teamspeak, type, onlineData = {}, channelListsName = []) => {
  try {
    const baseName = getChannelNameByType(type);
    if (!baseName) return false;

    // Tenta resolver pelo cache primeiro
    let cid = getChannelId(baseName);
    let channelFromTs = null;

    if (cid) {
      channelFromTs = await teamspeak.getChannelByID(cid);
    }

    // Fallback: busca pelo nome exato no TS3
    if (!channelFromTs) {
      const found = await findRubinotChannelByName(teamspeak, baseName);
      if (found) {
        cid = Number(found.propcache.cid);
        channelFromTs = await teamspeak.getChannelByID(cid);
      }
    }

    if (!channelFromTs) {
      console.log(`[CHANNELS RUBINOT] Canal "${baseName}" não encontrado. Crie manualmente no TS3.`);
      return false;
    }

    const { online, dbCharacters, description } = onlineData;
    const onlinePlayers = online ? online.length : 0;
    const charactersFromList = dbCharacters ? dbCharacters.length : 0;

    const newChannelName = `${baseName} (${onlinePlayers}/${charactersFromList})`;

    const extraEditParams = {};
    if (!channelListsName.includes(newChannelName)) {
      extraEditParams.channel_name = newChannelName;
    }

    await channelFromTs.edit({
      channel_description: description,
      ...getChannelEditPermissionsByType(type),
      ...extraEditParams,
    });

    return true;
  } catch (error) {
    console.error(`[CHANNELS RUBINOT] Erro atualizando canal ${type}:`, error.message || error);
    return false;
  }
};

/**
 * Cria/atualiza um Rubinot Neutrals Page como filho do canal Rubinot Neutrals.
 */
export const upsertNeutralPageChannel = async (
  teamspeak,
  pageIndex = 0,
  rangeLabel = '',
  description = ''
) => {
  const baseName = `${NEUTRAL_PAGE_PREFIX}${pageIndex + 1}`;
  const finalDescription = `[b]Faixa: ${rangeLabel}[/b]\n\n${description}`;

  // Resolve o canal pai Rubinot Neutrals
  let neutralParentCid = getChannelId(NEUTRAL_PARENT_NAME);

  if (!neutralParentCid) {
    const parentChannel = await findRubinotChannelByName(teamspeak, NEUTRAL_PARENT_NAME);
    if (parentChannel) {
      neutralParentCid = Number(parentChannel.propcache.cid);
    }
  }

  if (!neutralParentCid) {
    console.log('[CHANNELS RUBINOT] Canal pai "Rubinot Neutrals" não encontrado.');
    return false;
  }

  // Verifica se a página já existe
  let existing = await findRubinotChannelByName(teamspeak, baseName);

  if (existing) {
    const existingCid = Number(existing.propcache.cid);
    const channelFromTs = await teamspeak.getChannelByID(existingCid);

    try {
      await channelFromTs.edit({
        channel_description: finalDescription,
        cpid: neutralParentCid,
      });
    } catch (e) {
      console.error(`[CHANNELS RUBINOT] Erro editando neutral page cid=${existingCid}:`, e.message || e);
    }

    await applyNeutralPagePermissions(teamspeak, existingCid);
    return true;
  }

  // Cria nova página
  try {
    const created = await teamspeak.channelCreate(baseName, {
      channel_description: finalDescription,
      channel_flag_permanent: 1,
      cpid: neutralParentCid,
    });

    const createdCid = Number(created.cid || (created.propcache && created.propcache.cid));

    if (createdCid) {
      await applyNeutralPagePermissions(teamspeak, createdCid);
    }
  } catch (e) {
    console.error('[CHANNELS RUBINOT] Erro criando neutral page:', e.message || e);
  }

  return true;
};

/**
 * Apaga páginas Rubinot Neutrals Page que não estão mais sendo usadas.
 * Só toca em canais com prefixo "Rubinot Neutrals Page".
 */
export const deleteUnusedNeutralPageChannels = async (teamspeak, validPageIndexes = []) => {
  try {
    const channels = await teamspeak.channelList();

    // Filtra SOMENTE páginas do Rubinot
    const neutralPages = channels.filter(({ propcache = {} }) => {
      const name = String(propcache.channel_name || '');
      return name.startsWith(NEUTRAL_PAGE_PREFIX);
    });

    for (const ch of neutralPages) {
      const name = String(ch.propcache.channel_name || '');
      const match = name.match(/Rubinot Neutrals Page (\d+)/);
      if (!match) continue;

      const pageNumber = Number(match[1]);
      const pageIndex = pageNumber - 1;

      if (validPageIndexes.includes(pageIndex)) continue;

      try {
        const cid = Number(ch.propcache.cid);
        const tsChannel = await teamspeak.getChannelByID(cid);
        if (tsChannel) {
          await tsChannel.del(true);
          console.log(`[CHANNELS RUBINOT] Página neutra removida: ${name} (cid=${cid})`);
        }
      } catch (e) {
        console.error(`[CHANNELS RUBINOT] Erro removendo neutral page ${name}:`, e.message || e);
      }
    }
  } catch (error) {
    console.error('[CHANNELS RUBINOT] Erro em deleteUnusedNeutralPageChannels:', error.message || error);
  }

  return true;
};

/**
 * Mantida por compatibilidade com create-channels / setup.
 */
export const createChannel = async (teamspeak, { name, type, description }, data = {}) => {
  try {
    const channel = await teamspeak.channelCreate(name, {
      ...data,
      channel_description: description,
      ...getChannelEditPermissionsByType(type),
      channel_flag_permanent: 1,
    });

    return channel;
  } catch (error) {
    console.error('[CHANNELS RUBINOT] createChannel error:', error.message || error);
  }
};
