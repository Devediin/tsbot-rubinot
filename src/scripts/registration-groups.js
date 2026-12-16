import TibiaAPI from '../api/tibia';
import { getGroupId } from '../utils/ts3-resolver';

const { WORLD_NAME } = process.env;
const tibiaAPI = new TibiaAPI({ worldName: WORLD_NAME });

function normalizeDescription(description = '') {
  return String(description)
    .replace(/\\s/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// BUSCA PELA TAG "Main: NomeDoChar" (servidor Rubinot separado; tag Rubinot: não é mais necessária)
export function extractMain(description = '') {
  const normalized = normalizeDescription(description);
  const match = normalized.match(/Main\s*[:=-]\s*([^|\r\n#,]+)/i);
  return match ? match[1].trim() : null;
}

// BUSCA PELA TAG "Makers: Nome1, Nome2" (mesmo formato usado no SPK).
// A lista termina em |, # ou quebra de linha; vírgula separa os chars.
export function extractMakers(description = '') {
  const normalized = normalizeDescription(description);
  const match = normalized.match(/Makers?\s*[:=-]\s*([^|#\r\n]+)/i);
  if (!match) return [];
  const seen = new Set();
  return match[1]
    .split(',')
    .map((name) => name.trim())
    .filter((name) => {
      const key = name.toLowerCase();
      if (!name || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// Main + makers, sem repetir o mesmo char (comparação sem caixa).
export function extractDescriptionCharacters(description = '') {
  const names = [];
  const seen = new Set();
  for (const name of [extractMain(description), ...extractMakers(description)]) {
    if (!name) continue;
    const key = String(name).trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(String(name).trim());
  }
  return names;
}

function getVocationName(vocation = '') {
  if (vocation.includes('Elite Knight') || vocation === 'Knight') return 'EK';
  if (vocation.includes('Royal Paladin') || vocation === 'Paladin') return 'RP';
  if (vocation.includes('Elder Druid') || vocation === 'Druid') return 'ED';
  if (vocation.includes('Master Sorcerer') || vocation === 'Sorcerer') return 'MS';
  if (vocation.includes('Exalted Monk') || vocation === 'Monk') return 'EM';
  return null;
}

function getLevelGroupName(level = 0) {
  const thresholds = [
    2000,1900,1800,1700,1600,1500,1400,1300,1200,1100,1000,
    950,900,850,800,750,700,650,600,550,500,450,400,350,
    300,250,200,150,100,50,8
  ];

  for (const min of thresholds) {
    if (Number(level) >= min) return `${min}+`;
  }

  return null;
}

async function getCurrentGroups(teamspeak, clid) {
  let info = await teamspeak.clientInfo(clid);
  if (Array.isArray(info)) info = info[0];

  const raw = info.client_servergroups;

  if (Array.isArray(raw)) return raw.map(Number);
  if (typeof raw === 'string') return raw.split(',').filter(Boolean).map(Number);

  return [];
}

// Status igual ao SPK: main online = grupo Online; algum maker da
// descrição online = grupo Online Maker; nenhum dos dois = Offline.
// Lista online vazia/inválida (server save ou API fora) = null:
// não mexe em nenhum grupo de status nesse ciclo.
export function decideStatusGroups(isOnline, isMakerOnline, isOnlineListValid) {
  if (!isOnlineListValid) return null;
  return {
    online: Boolean(isOnline),
    onlineMaker: Boolean(isMakerOnline),
    offline: !isOnline && !isMakerOnline,
  };
}

let onlineMakerSgidCache = null;
let onlineMakerCreateTried = false;

// Grupo "Online Maker" (nome do SPK; aceita "Online Makers" se já
// existir assim no Rubinot). Se não existir, cria uma vez por processo.
async function resolveOnlineMakerSgid(teamspeak) {
  const existing = getGroupId('Online Maker') || getGroupId('Online Makers');
  if (existing) return Number(existing);
  if (onlineMakerSgidCache) return onlineMakerSgidCache;
  if (onlineMakerCreateTried) return null;
  onlineMakerCreateTried = true;
  try {
    const created = await teamspeak.serverGroupCreate('Online Maker', 1);
    const raw = Array.isArray(created) ? created[0] : created;
    const sgid = Number(raw && (raw.sgid || (raw.propcache && raw.propcache.sgid)));
    if (sgid) {
      onlineMakerSgidCache = sgid;
      console.log('[REGSYNC RUBINOT] Grupo "Online Maker" criado (sgid ' + sgid + ').');
      return sgid;
    }
    throw new Error('serverGroupCreate não devolveu sgid');
  } catch (err) {
    console.error('[REGSYNC RUBINOT] Não consegui criar o grupo "Online Maker" (' + err.message + ') — maker online ainda tira o Offline; crie o grupo no TS e reinicie o bot.');
  }
  return null;
}

export const syncRegistrationGroups = async (teamspeak) => {
  if (!teamspeak) return;

  const clients = await teamspeak.clientList({ client_type: 0 });

  let worldOnline = [];
  try {
    worldOnline = await tibiaAPI.getWorldOnline();
  } catch (e) {
    // segue sem online check
  }

  const isOnlineListValid = Array.isArray(worldOnline) && worldOnline.length > 0;
  const onlineNames = new Set(
    (isOnlineListValid ? worldOnline : []).map((p) => String(p.name || '').trim().toLowerCase())
  );

  for (const client of clients) {
    try {
      const clid = client.clid || (client.propcache && client.propcache.clid);
      if (!clid) continue;

      let info = await teamspeak.clientInfo(clid);
      if (Array.isArray(info)) info = info[0];

      const dbid = Number(info.client_database_id);
      const nick = info.client_nickname || 'unknown';
      const desc = info.client_description || '';

      const main = extractMain(desc);

      if (!dbid || !main) continue; // Ignora quem não tem Main: na descrição

      console.log(`[REGSYNC RUBINOT] Cliente: ${nick} | desc: "${desc}" | main Rubinot: "${main}"`);

      const char = await tibiaAPI.getCharacterInformation(main);
      if (!char || !char.info) continue;

      const { vocation, level } = char.info;
      const vocName = getVocationName(vocation);
      const lvlName = getLevelGroupName(level);
      const makers = extractMakers(desc);
      const isOnline = onlineNames.has(main.trim().toLowerCase());
      const isMakerOnline = makers.some((maker) => onlineNames.has(maker.trim().toLowerCase()));

      console.log(`[REGSYNC RUBINOT] ${main} | vocation: ${vocation} (${vocName}) | level: ${level} (${lvlName}) | online: ${isOnline} | makers: ${makers.join(', ') || '-'} | makerOnline: ${isMakerOnline}`);

      let currentGroups = await getCurrentGroups(teamspeak, clid);

      // Vocação
      for (const name of ['EK','RP','ED','MS','EM']) {
        const sgid = getGroupId(name);
        if (!sgid) continue;

        currentGroups = await getCurrentGroups(teamspeak, clid);

        if (name === vocName) {
          if (!currentGroups.includes(sgid)) {
            await teamspeak.serverGroupAddClient(dbid, sgid);
          }
        } else {
          if (currentGroups.includes(sgid)) {
            await teamspeak.serverGroupDelClient(dbid, sgid);
          }
        }
      }

      // Level
      const levelGroups = [
        '2000+','1900+','1800+','1700+','1600+','1500+','1400+','1300+','1200+',
        '1100+','1000+','950+','900+','850+','800+','750+','700+','650+','600+',
        '550+','500+','450+','400+','350+','300+','250+','200+','150+','100+','50+','8+'
      ];

      for (const name of levelGroups) {
        const sgid = getGroupId(name);
        if (!sgid) continue;

        currentGroups = await getCurrentGroups(teamspeak, clid);

        if (name === lvlName) {
          if (!currentGroups.includes(sgid)) {
            await teamspeak.serverGroupAddClient(dbid, sgid);
          }
        } else {
          if (currentGroups.includes(sgid)) {
            await teamspeak.serverGroupDelClient(dbid, sgid);
          }
        }
      }

      // Online / Online Maker / Offline (igual SPK)
      const statusGroups = decideStatusGroups(isOnline, isMakerOnline, isOnlineListValid);
      if (statusGroups) {
        const wanted = [
          [getGroupId('Online'), statusGroups.online],
          [await resolveOnlineMakerSgid(teamspeak), statusGroups.onlineMaker],
          [getGroupId('Offline'), statusGroups.offline],
        ];
        for (const [sgidRaw, shouldHave] of wanted) {
          const sgid = Number(sgidRaw);
          if (!sgid) continue;
          currentGroups = await getCurrentGroups(teamspeak, clid);
          if (shouldHave && !currentGroups.includes(sgid)) {
            await teamspeak.serverGroupAddClient(dbid, sgid);
          } else if (!shouldHave && currentGroups.includes(sgid)) {
            await teamspeak.serverGroupDelClient(dbid, sgid);
          }
        }
      }

    } catch (err) {
      console.error('[REGSYNC RUBINOT] Erro no cliente:', err.message);
    }
  }
};

export const syncClientLevelGroupByMainCharacter = async () => {
  return true;
};
