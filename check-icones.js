import { TeamSpeak } from 'ts3-nodejs-library';
import { readFileSync } from 'fs';
const env = readFileSync('.env', 'utf8');
const get = (k) => (env.match(new RegExp('^' + k + '="?([^"\\n]*)"?', 'm')) || [])[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = new TeamSpeak({ host: '127.0.0.1', queryport: 10101, serverport: 9987, username: get('TS3_USERNAME'), password: get('TS3_PASSWORD'), nickname: 'CheckIcones' });
ts.on('ready', async () => {
  const groups = await ts.serverGroupList();
  let comIcone = 0;
  for (const g of groups) {
    await sleep(220);
    const perms = await ts.serverGroupPermList(g.sgid).catch(() => []);
    const icon = perms.find((p) => p.permsid === 'i_icon_id' || p.permname === 'i_icon_id');
    if (icon && Number(icon.permvalue) !== 0) {
      comIcone += 1;
      console.log(g.name, '-> icon', Number(icon.permvalue) >>> 0);
    }
  }
  console.log('grupos:', groups.length, 'com icone:', comIcone);
  process.exit(0);
});
