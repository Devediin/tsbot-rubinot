import moment from 'moment';
import { canDo } from '../utils/permissions';
import { formatHelpMessage } from '../utils/help';
import { isUserServerAdmin } from './server-groups';
import { BOT_NAME, COMMANDS_MAP } from '../utils/constants';
import { parseLootSession } from '../utils/lootSplit';
import { lastDeathKillers } from '../api/crone/lists.js';
import { getOnlineTrackerByName } from '../api/models/online-tracker.js';
import { checkCooldown } from '../utils/cooldown';
import { getGroupId } from '../utils/ts3-resolver';
import TibiaAPI from '../api/tibia/index.js';

const tibiaAPI = new TibiaAPI();

if (!global.currentFocus) {
  global.currentFocus = null;
}

const executeCommand = async (command, teamspeak, msgAsList, cid) => (
  new Promise(async (resolve, reject) => {
    const { exec } = COMMANDS_MAP[command];
    const response = await exec(teamspeak, msgAsList, cid);

    if (!response || !response.ok) {
      reject(response?.message || 'Command failed');
      return;
    }

    resolve(response);
  })
);

const buildUserGroupsFromCache = (parsedServerGroups = []) => {
  const result = [];

  const botAdminSgid = getGroupId('Bot Admin');
  const botModSgid = getGroupId('Bot Moderator');

  if (botAdminSgid && parsedServerGroups.includes(Number(botAdminSgid))) {
    result.push({ sgid: Number(botAdminSgid), name: 'Bot Admin' });
  }

  if (botModSgid && parsedServerGroups.includes(Number(botModSgid))) {
    result.push({ sgid: Number(botModSgid), name: 'Bot Moderator' });
  }

  return result;
};

export const proceesCommand = async (event = {}, teamspeak) => {
  const { msg, invoker } = event;
  const { propcache } = invoker;

  const { cid, client_nickname, client_servergroups } = propcache;

  try {
    if (client_nickname === BOT_NAME) return;

    const msgAsList = msg.split(' ');
    const command = msgAsList[0];

    const clientUniqueId = propcache.client_unique_identifier || propcache.clid || client_nickname;
    const cooldownCheck = checkCooldown(command, clientUniqueId);

    if (cooldownCheck.blocked) {
      return invoker.message(`⏳ Aguarde ${cooldownCheck.remaining}s para usar esse comando novamente.`);
    }

    const parsedServerGroups = Array.isArray(client_servergroups)
      ? client_servergroups.map((group) => Number(group))
      : String(client_servergroups || '')
          .split(',')
          .map((group) => Number(group.trim()))
          .filter((group) => !Number.isNaN(group));

    const dbUserGroups = buildUserGroupsFromCache(parsedServerGroups);

    /* HELP */
    if (command === '!help') {
      return invoker.message(formatHelpMessage(dbUserGroups));
    }

    /* FOCO */
    if (command === '!foco') {
      msgAsList.shift();
      const name = msgAsList.join(' ').trim();

      if (!name) {
        return invoker.message('Use: !foco Nome');
      }

      if (global.currentFocus && global.currentFocus.toLowerCase() === name.toLowerCase()) {
        global.currentFocus = null;
        return invoker.message(`🎯 Foco removido: ${name}`);
      }

      global.currentFocus = name;
      return invoker.message(`🎯 Foco ativado: ${name}`);
    }

    /* LK */
    if (command === '!lk') {
      msgAsList.shift();
      const name = msgAsList.join(' ').trim().toLowerCase();

      if (!name) {
        return invoker.message('Use: !lk Nome');
      }

      const killers = lastDeathKillers.get(name);

      if (!killers || killers.length === 0) {
        return invoker.message('Nenhuma morte recente encontrada.');
      }

      return invoker.message(
`💀 Matadores de ${name}:

${killers.map(k => `• ${k}`).join('\n')}`
      );
    }

    /* LOOT */
    if (command === '!loot') {
      msgAsList.shift();
      const text = msgAsList.join(' ').trim();

      if (!text || text.length < 20) {
        return invoker.message(
`[b]LOOT SPLIT[/b]
Log inválido ou incompleto.`
        );
      }

      try {
        const result = parseLootSession(text);
        global.lastLootResult = result;

        let response = '💰 [b]RESULTADO DO LOOT[/b]\n';
        response += '━━━━━━━━━━━━━━━━━━\n';

        result.transfers.forEach(t => {
          const roundedK = Math.round(t.amount / 1000);
          const bankValue = t.amount - 1;

          response += `• ${t.from} paga [b]${roundedK}k[/b] para ${t.to}\n`;
          response += `  transfer ${bankValue} to ${t.to}\n\n`;
        });

        const totalKK = (result.totalProfit / 1000000).toFixed(2);
        const perPlayerK = Math.round(result.perPlayer / 1000);

        response += '━━━━━━━━━━━━━━━━━━\n';
        response += `Total: [b]${totalKK}kk[/b]\n`;
        response += `Cada jogador: [b]${perPlayerK}k[/b]\n`;

        return invoker.message(response);

      } catch {
        return invoker.message('❌ Erro ao processar loot.');
      }
    }

    /* CHAR (RUBINOT NATIVO) */
    if (command === '!char') {
      msgAsList.shift();
      const name = msgAsList.join(' ').trim();

      if (!name) {
        return invoker.message('Use: !char Nome');
      }

      try {
        const charData = await tibiaAPI.getCharacterInformation(name);
        const info = charData.info;

        if (!info || !info.name) {
          return invoker.message('❌ Personagem não encontrado no Rubinot.');
        }

        const tracker = await getOnlineTrackerByName(name);

        let status = 'Offline';
        let onlineTime = 'Offline';

        if (tracker?.isOnline) {
          status = 'Online';

          const diff = moment().diff(
            moment(tracker.firstSeenOnline),
            'minutes'
          );

          onlineTime =
            Math.floor(diff / 60) > 0
              ? `${Math.floor(diff / 60)}h ${diff % 60}m`
              : `${diff}m`;
        }

        return invoker.message(
`👤 [b]${info.name}[/b] (Rubinot)
📊 Level: ${info.level}
🛡 Vocação: ${info.vocation}
🏰 Cidade: ${info.residence || 'Desconhecida'}
🟢 Status: ${status}
⏱ Online hoje: ${onlineTime}`
        );

      } catch (error) {
        return invoker.message('❌ Erro ao consultar personagem no Rubinot.');
      }
    }

    const { ok, message } = await canDo(command, dbUserGroups);
    const isServerAdmin = await isUserServerAdmin(teamspeak, parsedServerGroups);

    const continueWithAddingAdmins =
      (command === '!addNewAdmin' || command === '!addNewModerator') && isServerAdmin;

    if (!continueWithAddingAdmins && !ok) {
      return invoker.message(message);
    }

    const response = await executeCommand(command, teamspeak, msgAsList, cid);

    if (response.message) {
      invoker.message(response.message);
    }

    return true;

  } catch (error) {
    invoker.message(String(error));
  }
};
