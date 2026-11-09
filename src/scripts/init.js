import { BOT_NAME } from '../utils/constants';
import { TeamSpeak } from 'ts3-nodejs-library';
import { startTasks } from '../api/crone/lists';
import { startTwitchTask } from '../api/crone/twitch';
import { proceesCommand } from '../scripts/command';
import { sendJoinMessage } from '../scripts/client';
import { loadTS3Cache } from '../utils/ts3-resolver';

const { HOST, QUERY_PORT, PASSWORD, SERVER_PORT, LOGIN_NAME } = process.env;

export default async (props = {}) => {
  return new Promise((resolve, reject) => {

    const teamspeak = new TeamSpeak({
      host: HOST,
      username: LOGIN_NAME,
      password: PASSWORD,
      nickname: BOT_NAME,
      protocol: 'raw',
      queryport: Number(QUERY_PORT),
      serverport: Number(SERVER_PORT),
      ...props,
    });

    teamspeak.on('textmessage', event => proceesCommand(event, teamspeak));
    teamspeak.on('clientconnect', sendJoinMessage);

    teamspeak.on('ready', async () => {
      try {

        await teamspeak.useByPort(Number(SERVER_PORT));

        await loadTS3Cache(teamspeak);

        await teamspeak.registerEvent('textprivate');
        await teamspeak.registerEvent('server');
        await teamspeak.registerEvent('channel', 0);

        startTasks(teamspeak);
        startTwitchTask(teamspeak);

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
