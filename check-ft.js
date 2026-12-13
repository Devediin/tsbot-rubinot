import { TeamSpeak } from 'ts3-nodejs-library';
import { readFileSync } from 'fs';
const env = readFileSync('.env', 'utf8');
const get = (k) => (env.match(new RegExp('^' + k + '="?([^"\\n]*)"?', 'm')) || [])[1];
const ts = new TeamSpeak({ host: '127.0.0.1', queryport: 10101, serverport: 9987, username: get('TS3_USERNAME'), password: get('TS3_PASSWORD'), nickname: 'CheckFT' });
ts.on('ready', async () => {
  const info = await ts.serverInfo();
  const p = info.propcache || info;
  for (const k of Object.keys(p)) if (/filetransfer|port/i.test(k)) console.log(k, '=', p[k]);
  process.exit(0);
});
