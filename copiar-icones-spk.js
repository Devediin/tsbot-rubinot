// copiar-icones-spk.js — copia a atribuição de ícones (i_icon_id)
// dos grupos do SPK pros grupos de mesmo nome no Rubinot.
// Os arquivos de ícone já são idênticos nos dois servidores.
// Fonte SPK: query com SPK_ADMIN_PASSWORD, ou cópia do banco
// /tmp/spk-ts3.db (sudo cp /opt/teamspeak3/ts3server.sqlitedb /tmp/spk-ts3.db).
// Uso: node copiar-icones-spk.js          (só mostra, não altera)
//      node copiar-icones-spk.js --apply  (aplica)
import { TeamSpeak } from 'ts3-nodejs-library';
import { readFileSync, existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';

const APPLY = process.argv.includes('--apply');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readEnv(path) {
  const text = readFileSync(path, 'utf8');
  return (k) => (text.match(new RegExp('^' + k + '="?([^"\\n]*)"?', 'm')) || [])[1];
}

async function connect(envPath, queryport, serverport, nickname, adminPassword) {
  const get = readEnv(envPath);
  const ts = new TeamSpeak({
    host: '127.0.0.1',
    queryport,
    serverport,
    username: adminPassword ? 'serveradmin' : get('TS3_USERNAME'),
    password: adminPassword || get('TS3_PASSWORD'),
    nickname,
  });
  await new Promise((resolve, reject) => {
    ts.on('ready', resolve);
    ts.on('error', reject);
  });
  return ts;
}

async function groupIcons(ts) {
  const groups = await ts.serverGroupList();
  const result = new Map();
  for (const g of groups) {
    const type = Number(g.type !== undefined ? g.type : (g.propcache || {}).type);
    if (type !== 1) continue;
    await sleep(220);
    const perms = await ts.serverGroupPermList(g.sgid, true).catch(() => []);
    const icon = perms.find((p) => p.permsid === 'i_icon_id' || p.permname === 'i_icon_id');
    result.set(g.name.trim().toLowerCase(), {
      name: g.name,
      sgid: g.sgid,
      icon: icon ? Number(icon.permvalue) : null,
    });
  }
  return result;
}

// Lê grupo -> icon_id direto da cópia do banco do SPK, sem senha.
// O ícone fica em perm_server_group; o perm_id do i_icon_id é
// identificado cruzando os valores com os CRCs dos 42 arquivos.
const KNOWN_ICON_CRCS = [354144484,683861616,781779887,834887711,863980094,879029866,1139494353,1229368046,1388628310,1441656659,1460465138,1468083882,1486759870,1685466944,1704678054,1776678942,2045443230,2127865028,2416547076,2572660953,2907658960,2992217402,3006395492,3079559496,3251143878,3418997974,3514138676,3555362015,3653136009,3658004987,3686312829,3690489825,3714605769,3806881105,3820836867,3861698264,3948253367,3988866428,4140041878,4205443210,4249601601,4252988796];

function spkIconsFromDb() {
  const py = [
    'import sqlite3, json',
    "con = sqlite3.connect('file:/tmp/spk-ts3.db?mode=ro', uri=True)",
    'cur = con.cursor()',
    'known = set(' + JSON.stringify(KNOWN_ICON_CRCS) + ')',
    "rows = list(cur.execute('SELECT id1, perm_id, perm_value FROM perm_server_group'))",
    'matches = {}',
    'for gid, perm_id, value in rows:',
    '    if value is not None and (value & 0xffffffff) in known:',
    '        matches[perm_id] = matches.get(perm_id, 0) + 1',
    "out = {'groups': [], 'debug': {'perm_matches': matches}}",
    'if matches:',
    '    icon_perm = max(matches, key=matches.get)',
    "    out['debug']['icon_perm_id'] = icon_perm",
    '    icon_by_group = {gid: value for gid, perm_id, value in rows if perm_id == icon_perm}',
    "    for gid, name, typ in cur.execute('SELECT group_id, name, type FROM groups_server'):",
    "        out['groups'].append({'name': name, 'icon': icon_by_group.get(gid), 'type': typ})",
    'print(json.dumps(out))',
  ].join('\n');
  const raw = execFileSync('python3', ['-c', py], { encoding: 'utf8' });
  const data = JSON.parse(raw);
  const result = new Map();
  for (const g of data.groups) {
    if (Number(g.type) !== 1) continue;
    result.set(String(g.name).trim().toLowerCase(), {
      name: g.name,
      sgid: null,
      icon: g.icon ? Number(g.icon) : null,
    });
  }
  if (result.size === 0 || ![...result.values()].some((g) => g.icon)) {
    console.log('Nao achei icon_id no banco. Tabelas/colunas encontradas:');
    console.log(JSON.stringify(data.debug, null, 2));
    console.log('Cola essa saida pro Muse ajustar a leitura.');
    process.exit(1);
  }
  return result;
}

let spkGroups;
if (process.env.SPK_ADMIN_PASSWORD) {
  const spk = await connect(join(homedir(), 'spk-team', '.env'), 10011, 9987, 'CopiarIcones', process.env.SPK_ADMIN_PASSWORD);
  spkGroups = await groupIcons(spk);
} else if (existsSync('/tmp/spk-ts3.db')) {
  console.log('Lendo icones do SPK da copia do banco (/tmp/spk-ts3.db)...');
  spkGroups = spkIconsFromDb();
} else {
  console.log('Sem SPK_ADMIN_PASSWORD e sem /tmp/spk-ts3.db.');
  console.log('Rode antes: sudo cp /opt/teamspeak3/ts3server.sqlitedb /tmp/spk-ts3.db && sudo chmod 644 /tmp/spk-ts3.db');
  process.exit(1);
}

const rubinot = await connect(join(homedir(), 'spk-team-rubinot', '.env'), 10101, 9987, 'CopiarIcones');
const rubinotGroups = await groupIcons(rubinot);

const spkComIcone = [...spkGroups.values()].filter((g) => g.icon);
console.log('SPK: ' + spkGroups.size + ' grupos, ' + spkComIcone.length + ' com icone.');
console.log('Rubinot: ' + rubinotGroups.size + ' grupos, ' + [...rubinotGroups.values()].filter((g) => g.icon).length + ' com icone.');

let mudancas = 0;
for (const [key, rub] of rubinotGroups) {
  const origem = spkGroups.get(key);
  if (!origem || !origem.icon) continue;
  if (rub.icon === origem.icon) continue;
  mudancas += 1;
  console.log((APPLY ? 'APLICANDO ' : 'MUDARIA ') + '"' + rub.name + '": icone ' + (rub.icon === null ? '(nenhum)' : (rub.icon >>> 0)) + ' -> ' + (origem.icon >>> 0));
  if (APPLY) {
    await sleep(220);
    await rubinot.serverGroupAddPerm(rub.sgid, 'i_icon_id', origem.icon, 0, 0);
  }
}

console.log(mudancas === 0
  ? 'Nenhuma mudanca necessaria.'
  : (APPLY ? mudancas + ' grupo(s) atualizado(s). Reconecta no TS pra baixar os icones.' : mudancas + ' grupo(s) mudariam. Rode com --apply pra aplicar.'));
process.exit(0);
