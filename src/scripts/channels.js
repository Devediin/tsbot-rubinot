import { getChannelId } from '../utils/ts3-resolver';

const NEUTRAL_PARENT_NAME = '[cspacer]Neutrals';
const FRIEND_CHANNEL_NAME = '[cspacer]Friends';
const ENEMY_CHANNEL_NAME = '[cspacer]Enemys';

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
    console.error(`[CHANNELS] Erro aplicando perms na neutral page cid=${cid}:`, error.message || error);
  }
};

const findChannelByExactName = async (teamspeak, channelName) => {
  const channels = await teamspeak.channelList();
  return channels.find(({ propcache = {} }) => (
    String(propcache.channel_name || '') === String(channelName)
  )) || null;
};

/**
 * Atualiza canal Friends, Enemys ou Neutrals (pai).
 * Resolve via nome com ts3-resolver, sem depender do Mongo.
 */
export const updateChannel = async (teamspeak, type, onlineData = {}, channelListsName = []) => {
  try {
    const baseName = getChannelNameByType(type);
    if (!baseName) return false;

    const cid = getChannelId(baseName);
    if (!cid) {
      console.log(`[CHANNELS] Canal base "${baseName}" não encontrado no cache.`);
      return false;
    }

    const channelFromTs = await teamspeak.getChannelByID(cid);
    if (!channelFromTs) {
      console.log(`[CHANNELS] Canal cid=${cid} não existe no TS3.`);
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
    console.error(`[CHANNELS] Erro atualizando canal ${type}:`, error.message || error);
    return false;
  }
};

/**
 * Cria/atualiza um Neutrals Page como filho do canal Neutrals (pai).
 * Resolve parent dinamicamente, sem depender do Mongo.
 */
export const upsertNeutralPageChannel = async (
  teamspeak,
  pageIndex = 0,
  rangeLabel = '',
  description = ''
) => {

  const baseName = `[cspacer]Neutrals Page ${pageIndex + 1}`;
  const finalDescription = `[b]Faixa: ${rangeLabel}[/b]\n\n${description}`;

  const neutralParentCid = getChannelId(NEUTRAL_PARENT_NAME);
  if (!neutralParentCid) {
    console.log('[CHANNELS] Canal pai Neutrals não encontrado no cache.');
    return false;
  }

  let existing = await findChannelByExactName(teamspeak, baseName);

  if (existing) {
    const existingCid = Number(existing.propcache.cid);
    const channelFromTs = await teamspeak.getChannelByID(existingCid);

    try {
      await channelFromTs.edit({
        channel_description: finalDescription,
        cpid: neutralParentCid,
      });
    } catch (e) {
      console.error(`[CHANNELS] Erro editando neutral page cid=${existingCid}:`, e.message || e);
    }

    await applyNeutralPagePermissions(teamspeak, existingCid);
    return true;
  }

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
    console.error('[CHANNELS] Erro criando neutral page:', e.message || e);
  }

  return true;
};

/**
 * Apaga páginas Neutrals que não estão mais sendo usadas.
 * Funciona escaneando o TS3, não o Mongo.
 */
export const deleteUnusedNeutralPageChannels = async (teamspeak, validPageIndexes = []) => {
  try {
    const channels = await teamspeak.channelList();

    const neutralPages = channels.filter(({ propcache = {} }) => {
      const name = String(propcache.channel_name || '');
      return name.startsWith('[cspacer]Neutrals Page ');
    });

    for (const ch of neutralPages) {
      const name = String(ch.propcache.channel_name || '');
      const match = name.match(/Neutrals Page (\d+)/);
      if (!match) continue;

      const pageNumber = Number(match[1]);
      const pageIndex = pageNumber - 1;

      if (validPageIndexes.includes(pageIndex)) continue;

      try {
        const cid = Number(ch.propcache.cid);
        const tsChannel = await teamspeak.getChannelByID(cid);
        if (tsChannel) {
          await tsChannel.del(true);
          console.log(`[CHANNELS] Página neutra removida: ${name} (cid=${cid})`);
        }
      } catch (e) {
        console.error(`[CHANNELS] Erro removendo neutral page ${name}:`, e.message || e);
      }
    }
  } catch (error) {
    console.error('[CHANNELS] Erro em deleteUnusedNeutralPageChannels:', error.message || error);
  }

  return true;
};

/**
 * Mantida por compatibilidade com lists.js / setup.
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
    console.error('[CHANNELS] createChannel error:', error.message || error);
  }
};
