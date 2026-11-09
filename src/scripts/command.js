import axios from 'axios';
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

/**
 * Constrói a lista de grupos do usuário no formato esperado pelo canDo()
 * resolvendo Bot Admin / Bot Moderator dinamicamente pelo ts3-resolver.
 */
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

    // Cooldown por usuário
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

    // Resolve grupos do usuário sem depender do Mongo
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

    /* DESC */
    if (command === '!desc') {
      return invoker.message(
`📜 Gere sua descrição no portal:
https://spkteam.duckdns.org`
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
        response += `Cada jogador: [b]${perPlayerK}k[/b]\n\n`;
        response += `📌 [color=#00AAFF]Quer registrar essa hunt no portal?[/color]\n`;
        response += `Use: [b]!hunt nome da hunt[/b]`;

        return invoker.message(response);

      } catch {
        return invoker.message('❌ Erro ao processar loot.');
      }
    }

    /* HUNT */
    if (command === '!hunt') {
      msgAsList.shift();
      const huntName = msgAsList.join(' ').trim() || 'Hunt';

      if (!global.lastLootResult) {
        return invoker.message('❌ Nenhum loot processado. Use !loot antes de !hunt.');
      }

      try {
        const HuntLog = require('../api/models/hunt-log').default;

        await HuntLog.create({
          name: huntName,
          participants: global.lastLootResult.players || [],
          totalProfit: global.lastLootResult.totalProfit || 0,
          perPlayer: global.lastLootResult.perPlayer || 0,
          duration: global.lastLootResult.duration || '00:00h',
          profitPerHour: global.lastLootResult.profitPerHour || 0,
          submittedBy: client_nickname,
        });

        return invoker.message(`✅ Hunt [b]${huntName}[/b] salva com sucesso! Acesse no portal: /hunts`);
      } catch (error) {
        console.error('[HUNT ERROR]', error);
        return invoker.message('❌ Erro ao salvar a hunt.');
      }
    }

    /* SPY */
    if (command === '!spy') {
      msgAsList.shift();
      const name = msgAsList.join(' ').trim();

      if (!name) {
        return invoker.message('Use: !spy Nome');
      }

      try {
        const response = await axios.get(
          `https://api.tibiastalker.pl/api/tibia-stalker/v1/characters/${encodeURIComponent(name)}`
        );

        const data = response.data;

        if (!data.possibleInvisibleCharacters ||
            data.possibleInvisibleCharacters.length === 0) {
          return invoker.message(`🔎 Nenhum secundário encontrado para ${name}.`);
        }

        const sorted = data.possibleInvisibleCharacters
          .sort((a,b) => b.numberOfMatches - a.numberOfMatches)
          .slice(0, 5);

        return invoker.message(
`🕵️ Possíveis personagens de [b]${name}[/b]:

${sorted.map((p, i) =>
  `${i === 0 ? '👑' : '•'} ${p.otherCharacterName} — ${p.numberOfMatches} registros`
).join('\n')}`
        );

      } catch {
        return invoker.message('❌ Erro ao consultar TibiaStalker.');
      }
    }

    /* CHAR */
    if (command === '!char') {
      msgAsList.shift();
      const name = msgAsList.join(' ').trim();

      if (!name) {
        return invoker.message('Use: !char Nome');
      }

      try {
        const resp = await axios.get(
          `https://api.tibiadata.com/v4/character/${encodeURIComponent(name)}`
        );

        const info = resp.data.character.character;

        if (!info) {
          return invoker.message('❌ Personagem não encontrado.');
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
`👤 [b]${name}[/b]
📊 Level: ${info.level}
🛡 Vocação: ${info.vocation}
🟢 Status: ${status}
⏱ Online hoje: ${onlineTime}`
        );

      } catch (error) {
        return invoker.message('❌ Erro ao consultar personagem.');
      }
    }

    /* CHECKPRICE */
    if (command === '!checkprice') {
      msgAsList.shift();
      const fullInput = msgAsList.join(' ').trim();

      if (!fullInput) {
        return invoker.message('Use: !checkprice Nome do Item\nOu: !checkprice Nome do Item, Mundo');
      }

      try {
        const { findItemByName, getItemPrice } = require('../api/data/tibiaMarket');

        const parts = fullInput.split(',');
        const itemName = parts[0].trim();
        const server = parts[1] ? parts[1].trim() : 'Antica';

        const item = await findItemByName(itemName);

        if (!item) {
          return invoker.message(`❌ Item não encontrado: ${itemName}`);
        }

        const price = await getItemPrice(item.id, server);

        if (!price) {
          return invoker.message(`❌ Sem dados de preço para: ${item.wiki_name} em ${server}`);
        }

        const formatK = (val) => {
          if (!val || val === 0) return 'N/A';
          if (val >= 1000000) return `${(val / 1000000).toFixed(2)}kk`;
          if (val >= 1000) return `${(val / 1000).toFixed(1)}k`;
          return `${val} gp`;
        };

        return invoker.message(
`💰 [b]${item.wiki_name}[/b] (${server})
━━━━━━━━━━━━━━━━━━
📤 Venda: [b]${formatK(price.sell_offer)}[/b] (${price.sell_offers} ofertas)
📥 Compra: [b]${formatK(price.buy_offer)}[/b] (${price.buy_offers} ofertas)
📊 Média mensal venda: ${formatK(price.month_average_sell)}
📊 Média mensal compra: ${formatK(price.month_average_buy)}`
        );

      } catch (error) {
        console.error('[CHECKPRICE ERROR]', error.message || error);
        return invoker.message('❌ Erro ao consultar preço.');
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
