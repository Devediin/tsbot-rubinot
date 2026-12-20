import { BOT_NAME } from '../utils/constants';
import { TeamSpeak } from 'ts3-nodejs-library';
import { startTasks } from '../api/crone/lists';
import { startTwitchTask } from '../api/crone/twitch';
import { proceesCommand } from '../scripts/command';
import { sendJoinMessage } from '../scripts/client';
import { loadTS3Cache } from '../utils/ts3-resolver';
import { startDescriptionChecker } from '../scripts/description-checker';
import { startAutoRegistro } from './auto-registro.js';
import { startRubinotExtras } from './rubinot-extras.js';
import { startHeartbeat } from '../utils/heartbeat';

export default async (props = {}) => {
  const host = process.env.TS3_HOST || process.env.HOST || '127.0.0.1';
  const queryport = Number(process.env.TS3_QUERY_PORT || process.env.QUERY_PORT || 10011);
  const serverport = Number(process.env.TS3_SERVER_PORT || process.env.SERVER_PORT || 9987);
  const username = process.env.TS3_USERNAME || process.env.LOGIN_NAME || 'serveradmin';
  const password = process.env.TS3_PASSWORD || process.env.PASSWORD;
  const nickname = process.env.TS3_NICKNAME || BOT_NAME || 'SPK | RubinOT';

  console.log(`[TS3 CONFIG] Host: ${host}:${queryport} | ServerPort: ${serverport} | User: ${username} | PassPresente: ${!!password} | Nick: ${nickname}`);

  if (!password) {
    throw new Error('TS3_PASSWORD (ou PASSWORD) não foi encontrada no arquivo .env!');
  }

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
        console.log('[TS3 READY] Conexão Query estabelecida.');

        // Força a seleção do servidor virtual 1 / porta 9987
        try {
          await teamspeak.useByPort(serverport);
        } catch (e) {
          // Ignora se já estiver na porta correta
        }

        const who = await teamspeak.whoami();
        const serverId = who.virtualserver_id || who.virtualserverId;
        const loginUser = who.client_login_name || who.clientLoginName || 'Desconhecido';
        
        console.log(`[TS3 WHOAMI] Conectado no Server Virtual ID: ${serverId} como usuario "${loginUser}"`);

        // Carrega o cache de grupos e canais do TS3
        await loadTS3Cache(teamspeak);

        // Registra os eventos do TS3
        await teamspeak.registerEvent('textprivate');
        await teamspeak.registerEvent('server');
        await teamspeak.registerEvent('channel', 0);

        startTasks(teamspeak);
        startDescriptionChecker(teamspeak);
        startAutoRegistro(teamspeak);
        startRubinotExtras(teamspeak);
        startHeartbeat();

        if (typeof startTwitchTask === 'function') {
          startTwitchTask(teamspeak);
        }

        console.log('✅ TS3 cache e crons iniciados com sucesso!');
        resolve(teamspeak);
      } catch (error) {
        console.error('❌ Erro no ready do TS3:', error.message || error);
        reject(error);
      }
    });

    teamspeak.on('error', (error) => {
      console.error('❌ TS3 connection error:', error.message || error);
      reject(error);
    });
  });
};
