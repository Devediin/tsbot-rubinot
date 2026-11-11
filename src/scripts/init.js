import { BOT_NAME } from '../utils/constants';
import { TeamSpeak } from 'ts3-nodejs-library';
import { startTasks } from '../api/crone/lists';
import { startTwitchTask } from '../api/crone/twitch';
import { proceesCommand } from '../scripts/command';
import { sendJoinMessage } from '../scripts/client';
import { loadTS3Cache } from '../utils/ts3-resolver';

const {
  HOST, TS3_HOST,
  QUERY_PORT, TS3_QUERY_PORT,
  PASSWORD, TS3_PASSWORD,
  SERVER_PORT, TS3_SERVER_PORT,
  LOGIN_NAME, TS3_USERNAME,
  TS3_NICKNAME,
} = process.env;

// Suporte tanto para o padrão antigo quanto para as variáveis isoladas do Rubinot
const host = TS3_HOST || HOST || '127.0.0.1';
const queryport = Number(TS3_QUERY_PORT || QUERY_PORT || 10011);
const serverport = Number(TS3_SERVER_PORT || SERVER_PORT || 9987);
const username = TS3_USERNAME || LOGIN_NAME || 'serveradmin';
const password = TS3_PASSWORD || PASSWORD;
const nickname = TS3_NICKNAME || BOT_NAME || 'RubinotBot';

export default async (props = {}) => {
  return new Promise((resolve, reject) => {
    const teamspeak = new TeamSpeak({
      host,
      username,
      password,
      nickname,
      protocol: 'raw',
      queryport,
      serverport,
      ...props,
    });

    teamspeak.on('textmessage', (event) => proceesCommand(event, teamspeak));
    teamspeak.on('clientconnect', (client) => sendJoinMessage(client, teamspeak));

    teamspeak.on('ready', async () => {
      try {
        await teamspeak.useByPort(serverport);
        await loadTS3Cache(teamspeak);

        await teamspeak.registerEvent('textprivate');
        await teamspeak.registerEvent('server');
        await teamspeak.registerEvent('channel', 0);

        startTasks(teamspeak);

        if (typeof startTwitchTask === 'function') {
          startTwitchTask(teamspeak);
        }

        console.log('TS3 cache carregado com sucesso.');
        resolve(teamspeak);
      } catch (error) {
        console.error('Erro no ready do TS3:', error);
        reject(error);
      }
    });

    teamspeak.on('error', (error) => {
      console.error('TS3 connection error:', error);
      reject(error);
    });
  });
};
