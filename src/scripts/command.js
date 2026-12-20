import moment from 'moment';
import { canDo } from '../utils/permissions';
import { formatHelpMessage } from '../utils/help';
import { buildDeclaredScan, displayHuntedText, getDescriptionOwners } from '../utils/listChannels.js';
import { isUserServerAdmin } from './server-groups';
import { BOT_NAME, COMMANDS_MAP } from '../utils/constants';
import { parseLootSession } from '../utils/lootSplit';
import { lastDeathKillers } from '../api/crone/lists.js';
import { getOnlineTrackerByName } from '../api/models/online-tracker.js';
import Characters, { removeCharactersByGuildName, removeCharactersWithoutGuild } from '../api/models/characters.js';
import HuntLog from '../api/models/hunt-log.js';
import { findItemByName, getItemPrice } from '../api/data/tibiaMarket';
import { checkCooldown } from '../utils/cooldown';
import { getGroupId } from '../utils/ts3-resolver';
import { formatGuildMessage } from './rubinot-extras.js';
import { createDescHandler } from './desc-command.js';
import TibiaAPI from '../api/tibia/index.js';
import { claimRespawn, findRespawn, formatRespawnBoard, formatRespawnClaimed, formatRespawnQueued, formatRespawnReleased, formatRespawnRenewed, formatTimeBRT, getOnlineTsIds, getRespawnBoard, getRespawnCollection, releaseOwnRespawn, releaseRespawn } from '../utils/respawns.js';
import { updateRespawnChannels } from './respawn-checker.js';

// --- TEMPO ONLINE RESETA NO SERVER SAVE (10:00 America/Sao_Paulo) ---
// O Rubinot desconecta todo mundo no server save. Sessão que começou
// antes das 10:00 NÃO pode atravessar: quem continua online depois
// conta a partir das 10:00, nunca da sessão anterior. Isso vale na
// exibição (cap defensivo) e na persistência (syncOnlineTrackers
// corrige o firstSeenOnline gravado). Restart do bot não inventa
// tempo: firstSeenOnline persistido depois das 10:00 é mantido;
// anterior às 10:00 é limitado às 10:00.
const SERVER_SAVE_HOUR_SP = 10;

const getServerSaveStart = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  // Horário de parede em SP tratado como UTC só pra medir o offset.
  const wallAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  const offsetMs = wallAsUtc - Math.floor(now.getTime() / 1000) * 1000;
  let saveWall = Date.UTC(get('year'), get('month') - 1, get('day'), SERVER_SAVE_HOUR_SP, 0, 0);
  if (wallAsUtc < saveWall) saveWall -= 24 * 60 * 60 * 1000;
  return new Date(saveWall - offsetMs);
};

const getEffectiveOnlineStart = (firstSeenOnline, now = new Date()) => {
  if (!firstSeenOnline) return null;
  const firstSeen = new Date(firstSeenOnline);
  if (Number.isNaN(firstSeen.getTime())) return null;
  const saveStart = getServerSaveStart(now);
  const effective = firstSeen > saveStart ? firstSeen : saveStart;
  return effective > now ? now : effective;
};

const getOnlineMinutes = (firstSeenOnline, now = new Date()) => {
  const start = getEffectiveOnlineStart(firstSeenOnline, now);
  if (!start) return 0;
  return Math.max(0, Math.floor((now.getTime() - start.getTime()) / 60000));
};

const tibiaAPI = new TibiaAPI();

// !desc pelo bot (sem portal): guest não tem poder de colocar a
// própria descrição, então o bot valida no Rubinot e coloca.
const handleDescCommand = createDescHandler({
  validateCharacter: async (name) => {
    if (typeof tibiaAPI.getCharacterValidation === 'function') {
      return tibiaAPI.getCharacterValidation(name);
    }
    return tibiaAPI.getCharacterInformation(name);
  },
  getGroupId,
  worldName: process.env.WORLD_NAME || 'Infernum',
});

if (!global.currentFocus) {
  global.currentFocus = null;
}

const executeCommand = async (command, teamspeak, msgAsList, cid) => (
  new Promise(async (resolve, reject) => {
    const commandConfig = COMMANDS_MAP[command];
    if (!commandConfig || !commandConfig.exec) {
      return resolve({ ok: true });
    }
    const response = await commandConfig.exec(teamspeak, msgAsList, cid);

    if (!response || !response.ok) {
      reject(response?.message || 'Command failed');
      return;
    }

    resolve(response);
  })
);

const buildUserGroupsFromCache = (parsedServerGroups = []) => {
  const result = [];

  const botAdminSgid = getGroupId('Bot Admin');
  const botModSgid = getGroupId('Bot Moderator');

  if (botAdminSgid && parsedServerGroups.includes(Number(botAdminSgid))) {
    result.push({ sgid: Number(botAdminSgid), name: 'Bot Admin' });
  }

  if (botModSgid && parsedServerGroups.includes(Number(botModSgid))) {
    result.push({ sgid: Number(botModSgid), name: 'Bot Moderator' });
  }

  return result;
};

const extractMainFromDescription = (description = '') => {
  const normalized = String(description)
    .replace(/\\s/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const match = normalized.match(/Main\s*[:=-]\s*([^|\r\n#,]+)/i);
  return match ? match[1].trim() : null;
};

const getShareRange = (level) => {
  const lvl = Number(level);
  const min = Math.floor((lvl * 2) / 3);
  const max = Math.floor((lvl * 3) / 2);
  return { min, max };
};

const getVocEmoji = (vocation = '') => {
  if (vocation.includes('Royal Paladin') || vocation === 'Paladin') return '🏹';
  if (vocation.includes('Master Sorcerer') || vocation === 'Sorcerer') return '🔥';
  if (vocation.includes('Elder Druid') || vocation === 'Druid') return '🌿';
  if (vocation.includes('Elite Knight') || vocation === 'Knight') return '🛡️';
  if (vocation.includes('Exalted Monk') || vocation === 'Monk') return '🥋';
  return '❔';
};

/* SCAN (staff, só PM) */
// Tipo "quem é quem" só com o que dá pra provar: Main/Makers que o
// próprio cliente declarou no TS (todos os clients, não só online)
// + cadastro/histórico que o bot já tem + confirmação do char.
// Sem declaração = "sem vínculo confirmado". Possível só aparece
// com evidência forte de cadastro antigo, rotulado NÃO CONFIRMADO,
// e nada aqui afirma mesma conta nem infere por guild/nick/horário.
export const SCAN_USAGE = '🔎 Uso: [b]!scan NomeDoChar[/b] (staff, só por PM)';

const scanDisplay = (value) => String(value || '')
  .replace(/[\[\]]/g, '')
  .replace(/\s+/g, ' ')
  .trim();

export function parseScanInput(rawInput) {
  const name = String(rawInput || '').replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, reason: 'empty' };
  if (name.length < 2 || name.length > 29 || !/^[\p{L}][\p{L} '-]*$/u.test(name)) {
    return { ok: false, reason: 'invalid', name };
  }
  return { ok: true, name };
}

// Staff do !scan = mesmo critério dos comandos admin deste arquivo:
// Server Admin ou Bot Admin/Bot Moderator. Leader/Movedor não entram.
export function isScanStaff({ dbUserGroups = [], isServerAdmin = false } = {}) {
  if (isServerAdmin) return true;
  return (dbUserGroups || []).some(
    (group) => group && (group.name === 'Bot Admin' || group.name === 'Bot Moderator')
  );
}

const scanListLabel = (type) => {
  if (type === 'friend') return 'Friend';
  if (type === 'enemy') return 'Hunted';
  return type ? scanDisplay(type) : null;
};

const scanOnlineLabel = (isOnline) => {
  if (isOnline === true) return '🟢 online';
  if (isOnline === false) return '⚫ offline';
  return '❔ online desconhecido';
};

export function formatScanReport(report = {}) {
  const name = scanDisplay(report.canonicalName || report.query || '');
  const lines = [`🔎 [b]SCAN — ${name}[/b] [staff]`];

  if (report.charStatus === 'confirmed' && report.info) {
    const parts = [`Level ${report.info.level}`, scanDisplay(report.info.vocation)];
    if (report.info.residence) parts.push(`🏰 ${scanDisplay(report.info.residence)}`);
    if (report.info.guild) parts.push(`Guild: ${scanDisplay(report.info.guild)}`);
    lines.push(`👤 ${parts.filter(Boolean).join(' • ')}`);
  } else if (report.charStatus === 'not-found') {
    lines.push('❌ Char não encontrado na consulta agora — declaração abaixo, se houver, pode ser antiga ou nome errado.');
  } else {
    lines.push('❔ Não consegui confirmar o char agora — o resto é só o que o bot já tinha registrado.');
  }

  if (report.trackerKnown && report.tracker) {
    if (report.tracker.isOnline) {
      const minutes = Number(report.tracker.onlineMinutes) || 0;
      const today = Math.floor(minutes / 60) > 0
        ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
        : `${minutes}m`;
      lines.push(`🟢 Online agora • hoje: ${today}`);
    } else {
      lines.push('⚫ Offline');
    }
  } else {
    lines.push('❔ Sem registro de online no bot');
  }

  if (!report.dbKnown) {
    lines.push('📋 Lista do bot: não consegui consultar agora');
  } else if (report.listType) {
    lines.push(`📋 Lista do bot: [b]${scanListLabel(report.listType)}[/b]`);
  } else {
    lines.push('📋 Lista do bot: não cadastrado');
  }

  const declaredOwners = report.declaredOwners || [];
  lines.push('');
  if (!report.declaredKnown) {
    lines.push('⚠️ Não consegui ler as declarações agora — vínculo não confirmado nem descartado.');
  } else if (declaredOwners.length === 0) {
    lines.push(report.declaredComplete
      ? 'Sem vínculo confirmado.'
      : 'Sem vínculo confirmado no que consegui ler (leitura parcial — pode existir declaração que não li).');
  } else {
    lines.push('[b]Vínculo declarado[/b] [confiança: o que está declarado]');
    for (const owner of declaredOwners.slice(0, 5)) {
      const roleLabel = owner.role === 'main' ? 'Main' : 'Maker';
      lines.push(`• Cliente [b]${scanDisplay(owner.nickname)}[/b]${owner.onlineTs ? ' (online no TS)' : ''} — ${name} é o ${roleLabel} declarado`);
      if (owner.main) lines.push(`  Main: ${scanDisplay(owner.main)}`);
      if (owner.makers && owner.makers.length > 0) {
        lines.push(`  Makers: ${owner.makers.slice(0, 20).map(scanDisplay).join(', ')}${owner.makers.length > 20 ? ` … e mais ${owner.makers.length - 20}` : ''}`);
      }
    }
    if (declaredOwners.length > 5) lines.push(`… e mais ${declaredOwners.length - 5} cliente(s) declarando esse char.`);
    if (declaredOwners.length > 1) {
      lines.push('⚠️ Mais de um cliente declarou esse char — conferir; não dá pra afirmar quem é o dono.');
    }
    if (report.corroborated) {
      lines.push('✅ O cadastro do bot confere com essa declaração.');
    }
    const linked = report.linked || [];
    if (linked.length === 0) {
      lines.push('Nenhum outro char na mesma declaração.');
    } else {
      lines.push('[b]Chars da mesma declaração[/b]');
      for (const char of linked.slice(0, 20)) {
        const bits = [char.role === 'main' ? 'Main' : 'Maker'];
        const listLabel = scanListLabel(char.listType);
        if (listLabel) bits.push(listLabel);
        bits.push(scanOnlineLabel(char.isOnline));
        lines.push(`• ${scanDisplay(char.name)} — ${bits.join(' • ')}`);
      }
      if (linked.length > 20) lines.push(`… e mais ${linked.length - 20} char(s) na declaração.`);
    }
  }

  const possibleNames = report.possibleNames || [];
  if (possibleNames.length > 0) {
    lines.push('');
    lines.push('[b]Possível vínculo[/b] [NÃO CONFIRMADO]');
    lines.push(`• ${possibleNames.slice(0, 20).map(scanDisplay).join(', ')}${possibleNames.length > 20 ? ` … e mais ${possibleNames.length - 20}` : ''}`);
    lines.push('Já estiveram no mesmo cadastro que esse char; pode estar desatualizado e não prova mesma conta.');
  }

  lines.push('');
  lines.push('ℹ️ Declaração não prova posse nem mesma conta. Nada aqui é inferido por guild, nick ou horário.');
  return lines.join('\n');
}

export function createScanHandler({
  getOwners,
  getCharacterInfo,
  findDbByNames,
  findDbBySourceCldbid,
  getTracker,
  checkServerAdmin,
  logger = console,
} = {}) {
  return async function handleScanCommand({
    teamspeak,
    reply,
    rawInput = '',
    targetmode,
    dbUserGroups = [],
    parsedServerGroups = [],
  } = {}) {
    // Só por PM: em canal/servidor, orienta sem mostrar dado nenhum.
    // A resposta sai sempre pelo reply privado do invoker.
    if (targetmode !== undefined && targetmode !== null && Number(targetmode) !== 1) {
      return reply('🔎 O [b]!scan[/b] é só por PM: clica no meu nome e manda [b]!scan NomeDoChar[/b] no privado.');
    }

    let isServerAdmin = false;
    try {
      isServerAdmin = checkServerAdmin
        ? Boolean(await checkServerAdmin(teamspeak, parsedServerGroups))
        : false;
    } catch (error) {
      logger.error('[SCAN] Erro checando Server Admin:', error.message || error);
    }
    if (!isScanStaff({ dbUserGroups, isServerAdmin })) {
      return reply('❌ Só staff pode usar o !scan.');
    }

    const parsed = parseScanInput(rawInput);
    if (!parsed.ok) {
      return reply(parsed.reason === 'invalid'
        ? `❌ Nome inválido. Confira o nome exato do char.\n${SCAN_USAGE}`
        : SCAN_USAGE);
    }

    // Confirma o char; falha de consulta não vira "não existe".
    let charStatus = 'unconfirmed';
    let canonicalName = parsed.name;
    let info = null;
    try {
      const raw = await getCharacterInfo(parsed.name);
      const rawInfo = (raw && raw.info) || raw || {};
      const level = Number(rawInfo.level);
      const vocation = String(rawInfo.vocation || '').trim();
      const exists = Number.isFinite(level) && level > 0
        && vocation && vocation.toLowerCase() !== 'none';
      const exactName = String(rawInfo.name || '').trim().toLowerCase() === parsed.name.toLowerCase();
      if (exists && exactName) {
        charStatus = 'confirmed';
        canonicalName = String(rawInfo.name).trim();
        info = {
          level,
          vocation,
          residence: String(rawInfo.residence || '').trim(),
          guild: typeof rawInfo.guild === 'string'
            ? rawInfo.guild
            : (rawInfo.guild && rawInfo.guild.name ? String(rawInfo.guild.name) : ''),
        };
      } else if (!exists) {
        charStatus = 'not-found';
      }
    } catch (error) {
      logger.error('[SCAN] Consulta do char falhou:', error.message || error);
    }

    // Declarações de todos os clients do TS.
    let declaredKnown = false;
    let declaredComplete = false;
    let declaredOwners = [];
    let linkedNames = [];
    try {
      const result = await getOwners(teamspeak);
      declaredKnown = true;
      declaredComplete = Boolean(result && result.complete);
      const scan = buildDeclaredScan((result && result.owners) || [], canonicalName);
      declaredOwners = scan.declaredOwners;
      linkedNames = scan.linkedNames;
    } catch (error) {
      logger.error('[SCAN] Leitura das declarações falhou:', error.message || error);
    }

    // Cadastro que o bot já tem (lista + origem do auto-registro).
    let dbKnown = false;
    const dbByLowerName = new Map();
    try {
      const records = await findDbByNames([canonicalName, ...linkedNames]);
      dbKnown = true;
      for (const record of records || []) {
        const key = String(record.characterName || '').trim().toLowerCase();
        if (key && !dbByLowerName.has(key)) dbByLowerName.set(key, record);
      }
    } catch (error) {
      logger.error('[SCAN] Consulta ao cadastro falhou:', error.message || error);
    }
    const scannedRecord = dbByLowerName.get(canonicalName.toLowerCase()) || null;

    // Possível só com evidência forte: chars que já estiveram no
    // mesmo cadastro (mesma origem de auto-registro) e hoje não
    // estão na declaração. Rotulado, nunca afirmado.
    const possibleByKey = new Map();
    let corroborated = false;
    if (dbKnown && typeof findDbBySourceCldbid === 'function') {
      const cldbids = new Set();
      if (scannedRecord && scannedRecord.sourceTsCldbid) {
        cldbids.add(Number(scannedRecord.sourceTsCldbid));
      }
      for (const owner of declaredOwners.slice(0, 5)) {
        if (owner.cldbid) cldbids.add(Number(owner.cldbid));
      }
      if (scannedRecord && scannedRecord.sourceTsCldbid
        && declaredOwners.some((owner) => owner.cldbid === Number(scannedRecord.sourceTsCldbid))) {
        corroborated = true;
      }
      const excluded = new Set([
        canonicalName.toLowerCase(),
        ...linkedNames.map((name) => name.toLowerCase()),
      ]);
      for (const cldbid of cldbids) {
        try {
          const records = await findDbBySourceCldbid(cldbid);
          for (const record of records || []) {
            const recordName = String(record.characterName || '').trim();
            const key = recordName.toLowerCase();
            if (recordName && !excluded.has(key) && !possibleByKey.has(key)) {
              possibleByKey.set(key, recordName);
            }
          }
        } catch (error) {
          logger.error('[SCAN] Consulta ao histórico de cadastro falhou:', error.message || error);
        }
      }
    }

    // Online pelo tracker que o bot já mantém; sem registro não é
    // "offline", é desconhecido.
    const readTracker = async (name) => {
      try {
        const tracker = await getTracker(name);
        if (!tracker) return null;
        return {
          isOnline: Boolean(tracker.isOnline),
          onlineMinutes: tracker.isOnline ? getOnlineMinutes(tracker.firstSeenOnline) : 0,
        };
      } catch (error) {
        logger.error('[SCAN] Tracker falhou pra "' + name + '":', error.message || error);
        return null;
      }
    };
    const tracker = await readTracker(canonicalName);

    const roleByLowerName = new Map();
    for (const owner of declaredOwners) {
      if (owner.main && !roleByLowerName.has(owner.main.toLowerCase())) {
        roleByLowerName.set(owner.main.toLowerCase(), 'main');
      }
      for (const maker of owner.makers || []) {
        if (!roleByLowerName.has(maker.toLowerCase())) {
          roleByLowerName.set(maker.toLowerCase(), 'maker');
        }
      }
    }
    const linked = [];
    for (const name of linkedNames.slice(0, 20)) {
      const record = dbByLowerName.get(name.toLowerCase()) || null;
      const linkedTracker = await readTracker(name);
      linked.push({
        name,
        role: roleByLowerName.get(name.toLowerCase()) || 'maker',
        listType: record ? record.type : null,
        isOnline: linkedTracker ? linkedTracker.isOnline : null,
      });
    }
    // Acima do teto de leitura, entra sem status em vez de sumir.
    for (const name of linkedNames.slice(20)) {
      const record = dbByLowerName.get(name.toLowerCase()) || null;
      linked.push({
        name,
        role: roleByLowerName.get(name.toLowerCase()) || 'maker',
        listType: record ? record.type : null,
        isOnline: null,
      });
    }

    return reply(formatScanReport({
      query: parsed.name,
      canonicalName,
      charStatus,
      info,
      trackerKnown: tracker !== null,
      tracker,
      dbKnown,
      listType: scannedRecord ? scannedRecord.type : null,
      declaredKnown,
      declaredComplete,
      declaredOwners,
      linked,
      possibleNames: [...possibleByKey.values()],
      corroborated,
    }));
  };
}

const escapeScanRegex = (str) => String(str).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');

const findDbCharactersByNames = async (names = []) => {
  const clean = [...new Set((names || []).map((name) => String(name || '').trim()).filter(Boolean))];
  if (clean.length === 0) return [];
  const regex = new RegExp('^(' + clean.map(escapeScanRegex).join('|') + ')$', 'i');
  return Characters.find({ characterName: regex }).lean();
};

const findDbCharactersBySourceCldbid = async (cldbid) => {
  if (!cldbid) return [];
  return Characters.find({ sourceTsCldbid: Number(cldbid) }).lean();
};

const handleScanCommand = createScanHandler({
  getOwners: (teamspeak) => getDescriptionOwners(teamspeak),
  getCharacterInfo: (name) => tibiaAPI.getCharacterInformation(name),
  findDbByNames: findDbCharactersByNames,
  findDbBySourceCldbid: findDbCharactersBySourceCldbid,
  getTracker: (name) => getOnlineTrackerByName(name),
  checkServerAdmin: (teamspeak, groups) => isUserServerAdmin(teamspeak, groups),
});

export const proceesCommand = async (event = {}, teamspeak) => {
  const { msg, invoker, targetmode } = event;
  const { propcache } = invoker;

  const { cid, client_nickname, client_servergroups } = propcache;

  try {
    if (client_nickname === BOT_NAME) return;

    const msgAsList = msg.split(' ');
    const command = msgAsList[0];

    const clientUniqueId = propcache.client_unique_identifier || propcache.clid || client_nickname;
    const cooldownCheck = checkCooldown(command, clientUniqueId);

    if (cooldownCheck.blocked) {
      return invoker.message(`⏳ Aguarde ${cooldownCheck.remaining}s para usar esse comando novamente.`);
    }

    const parsedServerGroups = Array.isArray(client_servergroups)
      ? client_servergroups.map((group) => Number(group))
      : String(client_servergroups || '')
          .split(',')
          .map((group) => Number(group.trim()))
          .filter((group) => !Number.isNaN(group));

    const dbUserGroups = buildUserGroupsFromCache(parsedServerGroups);

    /* HELP */
    if (command === '!help') {
      return invoker.message(formatHelpMessage(dbUserGroups));
    }

    /* FOCO */
    if (command === '!foco') {
      msgAsList.shift();
      const name = msgAsList.join(' ').trim();

      if (!name) {
        return invoker.message('Use: !foco Nome');
      }

      if (global.currentFocus && global.currentFocus.toLowerCase() === name.toLowerCase()) {
        global.currentFocus = null;
        return invoker.message(`🎯 Foco removido: ${name}`);
      }

      global.currentFocus = name;
      return invoker.message(`🎯 Foco ativado: ${name}`);
    }

    /* LK */
    if (command === '!lk') {
      msgAsList.shift();
      const name = msgAsList.join(' ').trim().toLowerCase();

      if (!name) {
        return invoker.message('Use: !lk Nome');
      }

      const killers = lastDeathKillers.get(name);

      if (!killers || killers.length === 0) {
        return invoker.message('Nenhuma morte recente encontrada.');
      }

      return invoker.message(
`💀 Matadores de ${name}:

${killers.map(k => `• ${k}`).join('\n')}`
      );
    }

    /* DESC (pelo bot, sem portal) */
    if (command.toLowerCase() === '!desc') {
      const rawInput = String(msg || '').trim().replace(/^!desc\b/i, '').trim();
      return handleDescCommand({
        teamspeak,
        invoker,
        propcache,
        parsedServerGroups,
        rawInput,
        targetmode,
      });
    }

    /* SCAN (staff, só PM) */
    if (command.toLowerCase() === '!scan') {
      const rawInput = String(msg || '').trim().replace(/^!scan\b/i, '').trim();
      return handleScanCommand({
        teamspeak,
        reply: (message) => invoker.message(message),
        rawInput,
        targetmode,
        dbUserGroups,
        parsedServerGroups,
      });
    }

    /* SHARE */
    if (command === '!share') {
      msgAsList.shift();
      const arg = msgAsList.join(' ').trim();
      try {
        let level = null;
        let label = null;
        if (arg && /^\d{1,4}$/.test(arg)) {
          level = Number(arg);
          label = `Level ${level}`;
        } else {
          let charName = arg || null;
          if (!charName) {
            const clid = propcache.clid;
            let info = await teamspeak.clientInfo(clid);
            if (Array.isArray(info)) info = info[0];
            const desc = info?.client_description || propcache.client_description || '';
            charName = extractMainFromDescription(desc);
          }
          if (!charName) {
            return invoker.message(
`🤝 [b]SHARE[/b]
Use: [b]!share[/b] (lê o Main da sua descrição)
Ou: [b]!share 400[/b]
Ou: [b]!share Nome Do Char[/b]`
            );
          }
          label = charName;

          let playersOnline = [];
          try {
            playersOnline = await tibiaAPI.getWorldOnline();
          } catch (_) {}
          const onlineHit = playersOnline.find(
            (p) => p.name.toLowerCase() === charName.toLowerCase()
          );
          if (onlineHit) {
            level = Number(onlineHit.level);
          } else {
            try {
              const charData = await tibiaAPI.getCharacterInformation(charName);
              level = Number(charData?.info?.level);
            } catch (_) {}
          }
          if (!Number.isFinite(level) || level <= 0) {
            return invoker.message(`❌ Não consegui obter o level de [b]${charName}[/b].`);
          }
        }

        const { min, max } = getShareRange(level);

        const friendCharacters = await Characters.find({ type: 'friend' }).lean();
        const friendNameSet = new Set(
          friendCharacters.map((f) => String(f.characterName).toLowerCase())
        );

        let playersOnline = [];
        try {
          playersOnline = await tibiaAPI.getWorldOnline();
        } catch (_) {}

        const inRange = playersOnline
          .filter((p) => {
            const lvl = Number(p.level);
            return (
              friendNameSet.has(String(p.name).toLowerCase()) &&
              lvl >= min &&
              lvl <= max
            );
          })
          .sort((a, b) => Number(b.level) - Number(a.level));

        let response = `🤝 [b]SHARE RANGE[/b] — ${label}\n`;
        response += `📊 Level base: [b]${level}[/b]\n`;
        response += `📐 Faixa: [b]${min}[/b] ➜ [b]${max}[/b]\n`;
        response += `━━━━━━━━━━━━━━━━━━\n`;
        if (inRange.length === 0) {
          response += `🟢 Nenhum [b]friend online[/b] no seu share agora.`;
        } else {
          response += `🟢 [b]Friends online no share (${inRange.length}):[/b]\n`;
          for (const p of inRange.slice(0, 25)) {
            response += `${getVocEmoji(p.vocation)} ${p.name} — [b]${p.level}[/b]\n`;
          }
          if (inRange.length > 25) {
            response += `\n… e mais ${inRange.length - 25}`;
          }
        }
        return invoker.message(response);
      } catch (error) {
        console.error('[SHARE ERROR]', error.message || error);
        return invoker.message('❌ Erro ao calcular share.');
      }
    }

    /* LOOT */
    if (command === '!loot') {
      msgAsList.shift();
      const text = msgAsList.join(' ').trim();

      if (!text || text.length < 20) {
        return invoker.message(
`[b]LOOT SPLIT[/b]
Log inválido ou incompleto.`
        );
      }

      try {
        const result = parseLootSession(text);
        global.lastLootResult = result;

        let response = '💰 [b]RESULTADO DO LOOT[/b]\n';
        response += '━━━━━━━━━━━━━━━━━━\n';

        result.transfers.forEach(t => {
          const roundedK = Math.round(t.amount / 1000);
          const bankValue = t.amount - 1;

          response += `• ${t.from} paga [b]${roundedK}k[/b] para ${t.to}\n`;
          response += `  transfer ${bankValue} to ${t.to}\n\n`;
        });

        const totalKK = (result.totalProfit / 1000000).toFixed(2);
        const perPlayerK = Math.round(result.perPlayer / 1000);

        response += '━━━━━━━━━━━━━━━━━━\n';
        response += `Total: [b]${totalKK}kk[/b]\n`;
        response += `Cada jogador: [b]${perPlayerK}k[/b]\n\n`;
        response += `📌 Quer registrar essa hunt? Use: [b]!hunt nome da hunt[/b]`;

        return invoker.message(response);

      } catch {
        return invoker.message('❌ Erro ao processar loot.');
      }
    }

    /* HUNT */
    if (command === '!hunt') {
      msgAsList.shift();
      const huntName = msgAsList.join(' ').trim() || 'Hunt';
      if (!global.lastLootResult) {
        return invoker.message('❌ Nenhum loot processado. Use !loot antes de !hunt.');
      }
      try {
        await HuntLog.create({
          name: huntName,
          participants: global.lastLootResult.players || [],
          totalProfit: global.lastLootResult.totalProfit || 0,
          perPlayer: global.lastLootResult.perPlayer || 0,
          duration: global.lastLootResult.duration || '00:00h',
          profitPerHour: global.lastLootResult.profitPerHour || 0,
          submittedBy: client_nickname,
        });
        return invoker.message(`✅ Hunt [b]${huntName}[/b] salva com sucesso!`);
      } catch (error) {
        console.error('[HUNT ERROR]', error);
        return invoker.message('❌ Erro ao salvar a hunt.');
      }
    }

    /* CHAR (RUBINOT NATIVO) */
    if (command === '!char') {
      msgAsList.shift();
      const name = msgAsList.join(' ').trim();

      if (!name) {
        return invoker.message('Use: !char Nome');
      }

      try {
        const charData = await tibiaAPI.getCharacterInformation(name);
        const info = charData.info;

        if (!info || !info.name) {
          return invoker.message('❌ Personagem não encontrado no Rubinot.');
        }

        const tracker = await getOnlineTrackerByName(name);

        let status = 'Offline';
        let onlineTime = 'Offline';

        if (tracker?.isOnline) {
          status = 'Online';

          const diff = getOnlineMinutes(tracker.firstSeenOnline);

          onlineTime =
            Math.floor(diff / 60) > 0
              ? `${Math.floor(diff / 60)}h ${diff % 60}m`
              : `${diff}m`;
        }

        return invoker.message(
`👤 [b]${info.name}[/b] (Rubinot)
📊 Level: ${info.level}
🛡 Vocação: ${info.vocation}
🏰 Cidade: ${info.residence || 'Desconhecida'}
🟢 Status: ${status}
⏱ Online hoje: ${onlineTime}`
        );

      } catch (error) {
        return invoker.message('❌ Erro ao consultar personagem no Rubinot.');
      }
    }


    /* RESP (fila de respawn, portado do SPK) */
    if (command === '!resp') {
      msgAsList.shift();
      const arg = msgAsList.join(' ').trim();
      try {
        const coll = getRespawnCollection();
        if (!coll) return invoker.message('❌ Não consegui falar com o banco agora, tenta de novo em instantes.');
        if (!arg || arg.toLowerCase() === 'lista') {
          return invoker.message(formatRespawnBoard(await getRespawnBoard(coll)));
        }
        const low = arg.toLowerCase();
        if (low === 'sair' || low === 'leave' || low === 'soltar') {
          const online = await getOnlineTsIds(teamspeak);
          const result = await releaseOwnRespawn(coll, clientUniqueId, (id) => online.has(id));
          if (result.status === 'none') return invoker.message('❌ Você não está segurando nenhum respawn.');
          if (result.next) {
            const nextClient = online.get(result.next.id);
            if (nextClient) { try { await nextClient.message(`🎯 Sua vez no [b]${result.spawn.name}[/b]! O respawn é seu por 2h (até ${formatTimeBRT(result.next.expiresAt)}).`); } catch (_) {} }
          }
          await updateRespawnChannels(teamspeak);
          return invoker.message(formatRespawnReleased(result.spawn, result.next, false));
        }
        if (low.startsWith('liberar ')) {
          const isServerAdmin = await isUserServerAdmin(teamspeak, parsedServerGroups);
          const hasBotPerm = dbUserGroups.some((g) => g.name === 'Bot Admin' || g.name === 'Bot Moderator');
          if (!isServerAdmin && !hasBotPerm) return invoker.message('❌ Você não tem permissão para liberar o respawn de outra pessoa.');
          const spawn = findRespawn(low.slice('liberar '.length).trim());
          if (!spawn) return invoker.message('❌ Respawn não encontrado. Use !resp pra ver a lista.');
          const online = await getOnlineTsIds(teamspeak);
          const result = await releaseRespawn(coll, spawn.code, clientUniqueId, true, (id) => online.has(id));
          if (result.status === 'not-found') return invoker.message(`ℹ️ ${spawn.name} já está livre.`);
          if (result.next) {
            const nextClient = online.get(result.next.id);
            if (nextClient) { try { await nextClient.message(`🎯 Sua vez no [b]${result.spawn.name}[/b]! O respawn é seu por 2h (até ${formatTimeBRT(result.next.expiresAt)}).`); } catch (_) {} }
          }
          await updateRespawnChannels(teamspeak);
          return invoker.message(formatRespawnReleased(result.spawn, result.next, true));
        }
        const spawn = findRespawn(arg);
        if (!spawn) return invoker.message('❌ Respawn não encontrado. Use !resp pra ver a lista.');
        const result = await claimRespawn(coll, spawn, clientUniqueId, client_nickname, Date.now());
        if (['claimed', 'renewed', 'queued'].includes(result.status)) await updateRespawnChannels(teamspeak);
        if (result.status === 'claimed') return invoker.message(formatRespawnClaimed(result.spawn, result.claim, client_nickname));
        if (result.status === 'renewed') return invoker.message(formatRespawnRenewed(result.spawn, result.claim, client_nickname));
        if (result.status === 'queued') return invoker.message(formatRespawnQueued(result.spawn, result.claim, result.position, client_nickname));
        if (result.status === 'already-queued') return invoker.message(`ℹ️ Você já está na fila do [b]${result.spawn.name}[/b] (nº ${result.position}).`);
        if (result.status === 'has-other') return invoker.message(`❌ Você já está segurando [b]${result.other ? result.other.name : 'outro respawn'}[/b]. Solta ele com !resp sair antes de pegar outro.`);
        return invoker.message('❌ Não consegui processar o !resp.');
      } catch (error) {
        console.error('[RESP ERROR]', error.message || error);
        return invoker.message('❌ Erro no !resp.');
      }
    }

    /* GUILD (consulta: membros online da guild) */
    if (command === '!guild') {
      msgAsList.shift();
      const guildName = msgAsList.join(' ').trim();
      if (!guildName) {
        return invoker.message('Use: !guild Nome da Guild');
      }
      try {
        return invoker.message(await formatGuildMessage(guildName));
      } catch (error) {
        console.error('[GUILD ERROR]', error.message || error);
        return invoker.message('❌ Erro ao consultar a guild no Rubinot.');
      }
    }

    /* CHECKPRICE */
    if (command === '!checkprice') {
      msgAsList.shift();
      const fullInput = msgAsList.join(' ').trim();
      if (!fullInput) {
        return invoker.message('Use: !checkprice Nome do Item\nOu: !checkprice Nome do Item, Mundo');
      }
      try {
        const parts = fullInput.split(',');
        const itemName = parts[0].trim();
        const server = parts[1] ? parts[1].trim() : 'Antica';
        const item = await findItemByName(itemName);
        if (!item) {
          return invoker.message(`❌ Item não encontrado: ${itemName}`);
        }
        const price = await getItemPrice(item.id, server);
        if (!price) {
          return invoker.message(`❌ Sem dados de preço para: ${item.wiki_name} em ${server}`);
        }
        const formatK = (val) => {
          if (!val || val === 0) return 'N/A';
          if (val >= 1000000) return `${(val / 1000000).toFixed(2)}kk`;
          if (val >= 1000) return `${(val / 1000).toFixed(1)}k`;
          return `${val} gp`;
        };
        return invoker.message(
`💰 [b]${item.wiki_name}[/b] (${server})
━━━━━━━━━━━━━━━━━━
📤 Venda: [b]${formatK(price.sell_offer)}[/b] (${price.sell_offers} ofertas)
📥 Compra: [b]${formatK(price.buy_offer)}[/b] (${price.buy_offers} ofertas)
📊 Média mensal venda: ${formatK(price.month_average_sell)}
📊 Média mensal compra: ${formatK(price.month_average_buy)}`
        );
      } catch (error) {
        console.error('[CHECKPRICE ERROR]', error.message || error);
        return invoker.message('❌ Erro ao consultar preço.');
      }
    }

    /* REMOVE GUILD FRIEND */
    if (command === '!removeguildfriend' || command === '!removefriendbyguild') {
      msgAsList.shift();
      const guildName = msgAsList.join(' ').trim();
      if (!guildName) {
        return invoker.message('Use: [b]!removeguildfriend Nome da Guild[/b]');
      }
      const isServerAdmin = await isUserServerAdmin(teamspeak, parsedServerGroups);
      const hasBotPerm = dbUserGroups.some((g) => g.name === 'Bot Admin' || g.name === 'Bot Moderator');
      if (!isServerAdmin && !hasBotPerm) {
        return invoker.message('❌ Você não tem permissão para remover guilds.');
      }
      try {
        invoker.message(`⏳ Removendo membros da guild [b]${guildName}[/b] dos Friends...`);
        const result = await removeCharactersByGuildName(guildName, 'friend');
        return invoker.message(
          `✅ [b]GUILD REMOVIDA (FRIENDS)[/b]\n` +
          `🛡️ Guild: [b]${guildName}[/b]\n` +
          `🟢 Friends removidos: [b]${result.removed}[/b]`
        );
      } catch (error) {
        console.error('[REMOVEGUILDFRIEND ERROR]', error);
        return invoker.message(`❌ Erro ao remover guild dos Friends: ${error.message || error}`);
      }
    }

    /* REMOVE GUILD HUNTED */
    if (command === '!removeguildhunted' || command === '!removehuntedbyguild' || command === '!removeguildenemy' || command === '!removeenemybyguild') {
      msgAsList.shift();
      const guildName = msgAsList.join(' ').trim();
      if (!guildName) {
        return invoker.message('Use: [b]!removeguildhunted Nome da Guild[/b]');
      }
      const isServerAdmin = await isUserServerAdmin(teamspeak, parsedServerGroups);
      const hasBotPerm = dbUserGroups.some((g) => g.name === 'Bot Admin' || g.name === 'Bot Moderator');
      if (!isServerAdmin && !hasBotPerm) {
        return invoker.message('❌ Você não tem permissão para remover guilds.');
      }
      try {
        invoker.message(`⏳ Removendo membros da guild [b]${guildName}[/b] dos Hunteds...`);
        const result = await removeCharactersByGuildName(guildName, 'enemy');
        return invoker.message(
          `✅ [b]GUILD REMOVIDA (HUNTEDS)[/b]\n` +
          `🛡️ Guild: [b]${guildName}[/b]\n` +
          `🔴 Hunteds removidos: [b]${result.removed}[/b]`
        );
      } catch (error) {
        console.error('[REMOVEGUILDHUNTED ERROR]', error);
        return invoker.message(`❌ Erro ao remover guild dos Hunteds: ${error.message || error}`);
      }
    }

    /* CLEAN NO GUILD (FRIENDS / HUNTEDS / ALL) */
    if (command === '!cleannoguildfriend' || command === '!cleannoguildhunted' || command === '!cleannoguildenemy' || command === '!cleannoguild') {
      const isServerAdmin = await isUserServerAdmin(teamspeak, parsedServerGroups);
      const hasBotPerm = dbUserGroups.some((g) => g.name === 'Bot Admin' || g.name === 'Bot Moderator');
      if (!isServerAdmin && !hasBotPerm) {
        return invoker.message('❌ Você não tem permissão para executar esta limpeza.');
      }
      try {
        if (command === '!cleannoguildfriend') {
          const result = await removeCharactersWithoutGuild('friend');
          return invoker.message(`🧹 [b]Limpeza Concluída[/b]: [b]${result.deletedCount}[/b] Friends sem guild vinculada foram removidos.`);
        } else if (command === '!cleannoguildhunted' || command === '!cleannoguildenemy') {
          const result = await removeCharactersWithoutGuild('enemy');
          return invoker.message(`🧹 [b]Limpeza Concluída[/b]: [b]${result.deletedCount}[/b] Hunteds sem guild vinculada foram removidos.`);
        } else {
          msgAsList.shift();
          const subType = (msgAsList[0] || '').toLowerCase();
          if (subType === 'friend' || subType === 'friends') {
            const res = await removeCharactersWithoutGuild('friend');
            return invoker.message(`🧹 [b]Limpeza Concluída[/b]: [b]${res.deletedCount}[/b] Friends sem guild vinculada foram removidos.`);
          } else if (subType === 'enemy' || subType === 'enemies' || subType === 'hunted' || subType === 'hunteds') {
            const res = await removeCharactersWithoutGuild('enemy');
            return invoker.message(`🧹 [b]Limpeza Concluída[/b]: [b]${res.deletedCount}[/b] Hunteds sem guild vinculada foram removidos.`);
          } else {
            const resFriend = await removeCharactersWithoutGuild('friend');
            const resHunted = await removeCharactersWithoutGuild('enemy');
            return invoker.message(
              `🧹 [b]LIMPEZA GERAL DE AVULSOS[/b]\n` +
              `━━━━━━━━━━━━━━━━━━\n` +
              `🟢 Friends avulsos removidos: [b]${resFriend.deletedCount}[/b]\n` +
              `🔴 Hunteds avulsos removidos: [b]${resHunted.deletedCount}[/b]\n` +
              `Total: [b]${resFriend.deletedCount + resHunted.deletedCount}[/b] registros limpos.`
            );
          }
        }
      } catch (error) {
        console.error('[CLEANNOGUILD ERROR]', error);
        return invoker.message(`❌ Erro ao limpar personagens sem guild: ${error.message || error}`);
      }
    }

    const { ok, message } = await canDo(command, dbUserGroups);
    const isServerAdmin = await isUserServerAdmin(teamspeak, parsedServerGroups);

    const continueWithAddingAdmins =
      (command === '!addNewAdmin' || command === '!addNewModerator') && isServerAdmin;

    if (!continueWithAddingAdmins && !ok) {
      return invoker.message(message);
    }

    const response = await executeCommand(command, teamspeak, msgAsList, cid);

    if (response.message) {
      invoker.message(displayHuntedText(response.message));
    }

    return true;

  } catch (error) {
    invoker.message(String(error));
  }
};
