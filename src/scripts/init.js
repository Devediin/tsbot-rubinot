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
        // 1. Garante a seleção do Servidor Virtual no TS3
        try {
          await teamspeak.useByPort(serverport);
        } catch (e1) {
          console.log(`[TS3 WARN] useByPort(${serverport}) retornou avisos, tentando useBySid(1)...`);
          try {
            await teamspeak.useBySid(1);
          } catch (e2) {
            console.error('[TS3 ERROR] Falha ao selecionar servidor virtual:', e2.message || e2);
          }
        }

        // 2. Diagnóstico de escopo e usuário no TS3
        const who = await teamspeak.whoami();
        console.log(`[TS3 INFO] Conectado como: ${who.clientNickname} (Login: ${who.clientUseraccount}) | Server ID: ${who.virtualserverId}`);

        if (!who.virtualserverId || Number(who.virtualserverId) === 0) {
          throw new Error('O bot não conseguiu entrar no Servidor Virtual 1. Verifique as permissões de Query.');
        }

        // 3. Carrega o cache de grupos e canais
        await loadTS3Cache(teamspeak);

        // 4. Registra os eventos do TS3
        await teamspeak.registerEvent('textprivate');
        await teamspeak.registerEvent('server');
        await teamspeak.registerEvent('channel', 0);

        startTasks(teamspeak);

        if (typeof startTwitchTask === 'function') {
          startTwitchTask(teamspeak);
        }

        console.log('✅ TS3 cache e tarefas iniciados com sucesso!');
        resolve(teamspeak);
      } catch (error) {
        console.error('❌ Erro no ready do TS3:', error.message || error);
        reject(error);
      }
    });

    teamspeak.on('error', (error) => {
      console.error('TS3 connection error:', error.message || error);
      reject(error);
    });
  });
};
