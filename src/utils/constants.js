import { promoteUser } from '../scripts/server-groups';
import { massKick, massMove, sendMassPoke } from '../scripts/client';
import {
  insertCharacter,
  removeCharacter,
  addCharactersByGuildName,
  removeCharactersByGuildName,
  removeCharactersWithoutGuild,
  syncCharactersByGuildName,
} from '../api/models/characters';

export const ADMIN_GROUP_NAME = 'Bot Admin';
export const MODERATOR_GROUP_NAME = 'Bot Moderator';

export const BOT_NAME = 'Rubinot TS BOT';

export const VOCATIONS_ICONS = {
  'http://forums.xenobot.net/images/icons/icon4.png': 'None',
  'http://i.imgur.com/qAXsL2J.png': 'Druid',
  'http://i.imgur.com/rYWmtmw.png': 'Paladin',
  'http://i.imgur.com/jMWSztQ.png': 'Sorcerer',
  'http://i.imgur.com/sKqEwqU.png': 'Knight',
};

export const INITIAL_CHANNELS = [{
  type: 'spacer',
  name: '[*cspacer]▂',
}, {
  type: 'spacer',
  name: '[cspacer]* * * Rubinot TS BOT * * *',
}, {
  type: 'spacer',
  name: '[*cspacer]▂▂',
}, {
  type: 'help',
  name: '[cspacer]Help channel',
  description: 'Send !help to see all the availables commands',
}, {
  type: 'dailyInfo',
  name: '[cspacer]Daily Info',
}, {
  type: 'spacer',
  name: '[*cspacer]▂▂▂▂▂▂',
},{
  type: 'enemy',
  name: '[cspacer]Rubinot Hunteds (0/0)',
}, {
  type: 'friend',
  name: '[cspacer]Rubinot Friends (0/0)',
}, {
  type: 'neutral',
  name: '[cspacer]Rubinot Neutrals (0/0)',
}, {
  type: 'spacer',
  name: '[*cspacer]▂▂▂▂',
}];

export const VOCATIONS = [
  'Master Sorcerer',
  'Sorcerer',
  'Elite Knight',
  'Knight',
  'Elder Druid',
  'Druid',
  'Royal Paladin',
  'Paladin',
  'None',
];

export const COMMANDS_MAP = {
  '!mk': {
    groups: [MODERATOR_GROUP_NAME, ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const message = msgAsList.join(' ') || 'Removido pelo administrador.';
        const affected = await massKick(teamspeak, message);
        return {
          ok: true,
          message: `✅ Kick em massa executado com sucesso. Usuários removidos: ${affected}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao executar o kick em massa.',
        };
      }
    },
    howToUse: '!mk ${mensagem} - expulsa todos os usuários conectados com uma mensagem opcional',
  },

  '!mp': {
    groups: [MODERATOR_GROUP_NAME, ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const message = msgAsList.join(' ');

        if (!message) {
          return {
            ok: false,
            message: '❌ Você precisa informar a mensagem do mass poke.',
          };
        }

        const affected = await sendMassPoke(teamspeak, message);
        return {
          ok: true,
          message: `✅ Mass poke enviado com sucesso para ${affected} usuário(s).`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao enviar o mass poke.',
        };
      }
    },
    howToUse: '!mp ${mensagem} - envia um poke para todos os usuários conectados',
  },

  '!mmove': {
    groups: [MODERATOR_GROUP_NAME, ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList, cid) => {
      try {
        const affected = await massMove(teamspeak, cid, msgAsList[1]);
        return {
          ok: true,
          message: `✅ Mass move executado com sucesso. Usuários movidos: ${affected}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao executar o mass move.',
        };
      }
    },
    howToUse: '!mmove ${senhaDoCanal} - move todos para o canal onde você está',
  },

  '!addHunted': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const characterName = msgAsList.join(' ');

        if (!characterName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome do personagem hunted.',
          };
        }

        const result = await insertCharacter({ characterName, type: 'enemy' }, teamspeak);

        if (result?.alreadyExists) {
          return {
            ok: true,
            message: `ℹ️ O hunted ${characterName} já estava cadastrado.`,
          };
        }

        return {
          ok: true,
          message: `✅ Hunted adicionado com sucesso: ${characterName}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao adicionar o hunted.',
        };
      }
    },
    howToUse: '!addHunted ${nome} - adiciona um personagem na lista de hunteds',
  },

  '!addHuntedsByGuild': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (_, msgAsList) => {
      try {
        msgAsList.shift();
        const guildName = msgAsList.join(' ');

        if (!guildName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome da guild.',
          };
        }

        const result = await addCharactersByGuildName(guildName, 'enemy');

        return {
          ok: true,
          message: `✅ Guild de hunteds processada: ${guildName}. Adicionados: ${result.added}. Já existentes: ${result.alreadyExists}. Total encontrado: ${result.total}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao adicionar a guild de hunteds.',
        };
      }
    },
    howToUse: '!addHuntedsByGuild ${guild} - adiciona todos os membros da guild como hunteds',
  },

  '!removeHuntedsByGuild': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (_, msgAsList) => {
      try {
        msgAsList.shift();
        const guildName = msgAsList.join(' ');

        if (!guildName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome da guild.',
          };
        }

        const result = await removeCharactersByGuildName(guildName, 'enemy');

        return {
          ok: true,
          message: `✅ Guild de hunteds removida: ${guildName}. Removidos: ${result.removed} personagem(ns).`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao remover a guild de hunteds.',
        };
      }
    },
    howToUse: '!removeHuntedsByGuild ${guild} - remove todos os membros da guild da lista de hunteds',
  },

  '!removeHunted': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const characterName = msgAsList.join(' ');

        if (!characterName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome do personagem hunted.',
          };
        }

        const result = await removeCharacter({ characterName, type: 'enemy' });

        if (!result?.removed) {
          return {
            ok: true,
            message: `ℹ️ O hunted ${characterName} não estava cadastrado.`,
          };
        }

        return {
          ok: true,
          message: `✅ Hunted removido com sucesso: ${characterName}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao remover o hunted.',
        };
      }
    },
    howToUse: '!removeHunted ${nome} - remove um personagem da lista de hunteds',
  },

  '!addFriend': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const characterName = msgAsList.join(' ');

        if (!characterName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome do personagem amigo.',
          };
        }

        const result = await insertCharacter({ characterName, type: 'friend' }, teamspeak);

        if (result?.alreadyExists) {
          return {
            ok: true,
            message: `ℹ️ O friend ${characterName} já estava cadastrado.`,
          };
        }

        return {
          ok: true,
          message: `✅ Friend adicionado com sucesso: ${characterName}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao adicionar o friend.',
        };
      }
    },
    howToUse: '!addFriend ${nome} - adiciona um personagem na lista de friends',
  },

  '!addFriendsByGuild': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const guildName = msgAsList.join(' ');

        if (!guildName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome da guild.',
          };
        }

        const result = await addCharactersByGuildName(guildName, 'friend');

        return {
          ok: true,
          message: `✅ Guild de friends processada: ${guildName}. Adicionados: ${result.added}. Já existentes: ${result.alreadyExists}. Total encontrado: ${result.total}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao adicionar a guild de friends.',
        };
      }
    },
    howToUse: '!addFriendsByGuild ${guild} - adiciona todos os membros da guild como friends',
  },

  '!removeFriendsByGuild': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (_, msgAsList) => {
      try {
        msgAsList.shift();
        const guildName = msgAsList.join(' ');

        if (!guildName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome da guild.',
          };
        }

        const result = await removeCharactersByGuildName(guildName, 'friend');

        return {
          ok: true,
          message: `✅ Guild de friends removida: ${guildName}. Removidos: ${result.removed} personagem(ns).`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao remover a guild de friends.',
        };
      }
    },
    howToUse: '!removeFriendsByGuild ${guild} - remove todos os membros da guild da lista de friends',
  },

  '!syncGuildFriends': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const guildName = msgAsList.join(' ');

        if (!guildName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome da guild.',
          };
        }

        const result = await syncCharactersByGuildName(guildName, 'friend');

        return {
          ok: true,
          message: `✅ Sync de friends da guild ${guildName} concluído. Adicionados: ${result.added}. Removidos: ${result.removed}. Total na guild: ${result.total}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao sincronizar a guild de friends.',
        };
      }
    },
    howToUse: '!syncGuildFriends ${guild} - sincroniza friends com a guild atual, removendo quem saiu e adicionando quem entrou',
  },

  '!syncGuildHunteds': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const guildName = msgAsList.join(' ');

        if (!guildName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome da guild.',
          };
        }

        const result = await syncCharactersByGuildName(guildName, 'enemy');

        return {
          ok: true,
          message: `✅ Sync de hunteds da guild ${guildName} concluído. Adicionados: ${result.added}. Removidos: ${result.removed}. Total na guild: ${result.total}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao sincronizar a guild de hunteds.',
        };
      }
    },
    howToUse: '!syncGuildHunteds ${guild} - sincroniza hunteds com a guild atual, removendo quem saiu e adicionando quem entrou',
  },

  '!cleannoguild': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (_, msgAsList) => {
      try {
        msgAsList.shift();
        const subType = (msgAsList[0] || '').toLowerCase();
        if (subType === 'friend' || subType === 'friends') {
          const res = await removeCharactersWithoutGuild('friend');
          return {
            ok: true,
            message: `🧹 Limpeza concluída: ${res.deletedCount} friends avulsos removidos.`,
          };
        }
        if (subType === 'enemy' || subType === 'enemies' || subType === 'hunted' || subType === 'hunteds') {
          const res = await removeCharactersWithoutGuild('enemy');
          return {
            ok: true,
            message: `🧹 Limpeza concluída: ${res.deletedCount} hunteds avulsos removidos.`,
          };
        }
        const resFriend = await removeCharactersWithoutGuild('friend');
        const resHunted = await removeCharactersWithoutGuild('enemy');
        return {
          ok: true,
          message: `🧹 Limpeza concluída: ${resFriend.deletedCount} friends e ${resHunted.deletedCount} hunteds avulsos removidos.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao executar a limpeza de avulsos.',
        };
      }
    },
    howToUse: '!cleannoguild [friend|hunted] - Limpa cadastros avulsos sem guild (sem argumento limpa os dois)',
  },

  '!removeFriend': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const characterName = msgAsList.join(' ');

        if (!characterName) {
          return {
            ok: false,
            message: '❌ Você precisa informar o nome do personagem friend.',
          };
        }

        const result = await removeCharacter({ characterName, type: 'friend' });

        if (!result?.removed) {
          return {
            ok: true,
            message: `ℹ️ O friend ${characterName} não estava cadastrado.`,
          };
        }

        return {
          ok: true,
          message: `✅ Friend removido com sucesso: ${characterName}.`,
        };
      } catch (error) {
        console.error(error);
        return {
          ok: false,
          message: '❌ Erro ao remover o friend.',
        };
      }
    },
    howToUse: '!removeFriend ${nome} - remove um personagem da lista de friends',
  },

  '!addNeutral': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const characterName = msgAsList.join(' ');

        await insertCharacter({ characterName, type: 'neutral' }, teamspeak);

        return {
          ok: true,
        };
      } catch (error) {
        console.error(error);
      }
    },
    howToUse: '!addNeutral ${enemyName}',
  },

  '!removeNeutral': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const characterName = msgAsList.join(' ');

        await removeCharacter({ characterName, type: 'neutral' });

        return {
          ok: true,
        };
      } catch (error) {
        console.error(error);
      }
    },
    howToUse: '!removeNeutral ${enemyName}',
  },

  '!addNewAdmin': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const username = msgAsList.join(' ');

        await promoteUser(teamspeak, username, 'Bot Admin');

        return {
          ok: true,
        };
      } catch (error) {
        console.error(error);
      }
    },
    howToUse: '!addNewAdmin ${username}',
  },

  '!removeAdmin': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const username = msgAsList.join(' ');

        await promoteUser(teamspeak, username, 'Bot Admin', 'remove');

        return {
          ok: true,
        };
      } catch (error) {
        console.error(error);
      }
    },
    howToUse: '!removeAdmin ${username}',
  },

  '!addNewModerator': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const username = msgAsList.join(' ');

        await promoteUser(teamspeak, username, 'Bot Moderator');

        return {
          ok: true,
        };
      } catch (error) {
        console.error(error);
      }
    },
    howToUse: '!addNewModerator ${username}',
  },

  '!removeModerator': {
    groups: [ADMIN_GROUP_NAME],
    exec: async (teamspeak, msgAsList) => {
      try {
        msgAsList.shift();
        const username = msgAsList.join(' ');

        await promoteUser(teamspeak, username, 'Bot Moderator', 'remove');

        return {
          ok: true,
        };
      } catch (error) {
        console.error(error);
      }
    },
    howToUse: '!removeModerator ${username}',
  },
};

// Aliases antigos (enemy) continuam funcionando, mas não aparecem
// no help: o nome visível agora é hunted/hunteds.
for (const [alias, target] of Object.entries({
  '!addEnemy': '!addHunted',
  '!addEnemysByGuild': '!addHuntedsByGuild',
  '!removeEnemysByGuild': '!removeHuntedsByGuild',
  '!removeEnemy': '!removeHunted',
  '!syncGuildEnemys': '!syncGuildHunteds',
})) {
  if (COMMANDS_MAP[target] && !COMMANDS_MAP[alias]) {
    COMMANDS_MAP[alias] = { ...COMMANDS_MAP[target], howToUse: '' };
  }
}
