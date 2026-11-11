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

const host = TS3_HOST || HOST || '127.0.0.1';
const queryport = Number(TS3_QUERY_PORT || QUERY_PORT || 10011);
const serverport = Number(TS3_SERVER_PORT || SERVER_PORT || 9987);
const username = TS3_USERNAME || LOGIN_NAME || 'serveradmin';
const password = TS3_PASSWORD || PASSWORD;
const nickname = TS3_NICKNAME || BOT_NAME || 'RubinotBot';

export default async (props = {}) => {
  return new Promise((resolve, reject) => {
    console.log(`[TS3 CONNECT] Conectando a ${host}:${queryport} como "${nickname}" (User: ${username})...`);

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
        console.log(`[TS3 READY] Conexão estabelecida e autenticada com sucesso!`);

        // Carrega o cache de grupos e canais do TS3
        await loadTS3Cache(teamspeak);

        // Registra os eventos de escuta do TS3
        await teamspeak.registerEvent('textprivate');
        await teamspeak.registerEvent('server');
        await teamspeak.registerEvent('channel', 0);

        // Inicia as tarefas de sincronização em segundo plano
        startTasks(teamspeak);

        if (typeof startTwitchTask === 'function') {
          startTwitchTask(teamspeak);
        }

        console.log('✅ TS3 cache e crons iniciados com sucesso!');
        resolve(teamspeak);
      } catch (error) {
        console.error('❌ Erro durante a inicialização no ready:', error.message || error);
        reject(error);
      }
    });

    teamspeak.on('error', (error) => {
      console.error('❌ TS3 connection error:', error.message || error);
      reject(error);
    });
  });
};
