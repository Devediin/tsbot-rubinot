import { getChannelId } from '../../utils/ts3-resolver';

// NOMES DE CANAIS DEDICADOS AO RUBINOT (ISOLADOS DO GLOBAL)
const NEUTRAL_PARENT_NAME = '[cspacer]Rubinot Neutrals';
const FRIEND_CHANNEL_NAME = '[cspacer]Rubinot Friends';
const ENEMY_CHANNEL_NAME = '[cspacer]Rubinot Enemys';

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

const findChannelByExactName = async (teamspeak, channelName) => {
  const channels = await teamspeak.channelList();
  return channels.find(({ propcache = {} }) => (
    String(propcache.channel_name || '') === String(channelName)
  )) || null;
};

export const updateChannel = async (teamspeak, type, onlineData = {}, channelListsName = []) => {
  try {
    const baseName = getChannelNameByType(type);
    if (!baseName) return false;

    let cid = getChannelId(baseName);
    let channelFromTs = null;

    if (cid) {
      channelFromTs = await teamspeak.getChannelByID(cid);
    }

    if (!channelFromTs) {
      channelFromTs = await findChannelByExactName(teamspeak, baseName);
    }

    if (!channelFromTs) {
      console.log(`[CHANNELS RUBINOT] Canal base "${baseName}" ainda não criado.`);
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

export const upsertNeutralPageChannel = async (
  teamspeak,
  pageIndex = 0,
  rangeLabel = '',
  description = ''
) => {
  const baseName = `[cspacer]Rubinot Neutrals Page ${pageIndex + 1}`;
  const finalDescription = `[b]Faixa: ${rangeLabel}[/b]\n\n${description}`;

  let neutralParent = await findChannelByExactName(teamspeak, NEUTRAL_PARENT_NAME);
  const neutralParentCid = neutralParent ? Number(neutralParent.propcache.cid) : getChannelId(NEUTRAL_PARENT_NAME);

  if (!neutralParentCid) {
    console.log('[CHANNELS RUBINOT] Canal pai Rubinot Neutrals não encontrado.');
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
      console.error(`[CHANNELS RUBINOT] Erro editando neutral page cid=${existingCid}:`, e.message || e);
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
    console.error('[CHANNELS RUBINOT] Erro criando neutral page:', e.message || e);
  }

  return true;
};

export const deleteUnusedNeutralPageChannels = async (teamspeak, validPageIndexes = []) => {
  try {
    const channels = await teamspeak.channelList();

    const neutralPages = channels.filter(({ propcache = {} }) => {
      const name = String(propcache.channel_name || '');
      return name.startsWith('[cspacer]Rubinot Neutrals Page ');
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
