// description-checker.js (Rubinot) — cobra descrição de quem está sem ela.
//
// REGRA igual ao SPK: quem está no TS3 sem descrição recebe poke + PM
// ensinando o !desc pelo bot (guest não coloca a própria descrição
// no Rubinot) e, se continuar sem descrição depois de
// KICK_AFTER_MINUTES, é kickado. Ao voltar sem descrição, o ciclo
// recomeça do aviso, nunca do kick direto.
//
// O grupo "Sem Descricao" é o marcador (join/subscribe 1, sem ver
// listas). Se o grupo sumir ou o cache falhar no boot, o verificador
// NÃO desliga pra sempre: resolve de novo a cada ciclo e recria o
// grupo marcador quando ele não existir.
//
// TODOS são cobrados, sem exceção: staff e dono (grupo em branco,
// Server Admin, Admin, Leader, Bot Admin, Bot Moderator) também são
// marcados, avisados e kickados se continuarem sem descrição.
// Só ServerQuery não entra (client_type != 0 nem aparece na lista —
// é a conexão do próprio bot, não uma pessoa no servidor).
// Quem coloca a descrição sai do marcador no mesmo ciclo.
//
// Ligado no init.js depois do loadTS3Cache. Ciclo de 1 min,
// sequencial, fail-safe: erro aqui nunca derruba o tsbot-rubinot.

import { TeamSpeak } from 'ts3-nodejs-library';

const CHECK_EVERY_MS = 60000;
const KICK_AFTER_MINUTES = 15;
const NO_DESC_GROUP_NAME = 'Sem Descricao';

const POKE_MSG = '⚠️ Sem descrição! Mande !desc NomeDoChar por PM pro bot ou kick em 15 min.';
const PM_MSG = `⚠️ Você está sem descrição no TS3!

Pra continuar no servidor, mande por PM pra mim (SPK | RubinOT):
• !desc NomeDoSeuChar
• Com makers: !desc NomeDoChar, Maker1, Maker2

Eu valido seu char no Rubinot e coloco a descrição pra você — guest não tem poder de colocar a própria descrição.

Sem descrição você será kickado em 15 minutos. Depois do !desc, peça registro ou visitante a um Leader ou Admin.`;
const KICK_REASON = 'Sem descrição no TS3 — entre de novo e mande !desc NomeDoChar por PM pro bot.';

let checkerStarted = false;
let cycleRunning = false;
let groupStateLogged = '';
const warnedAt = new Map();
const errorLogged = new Set();

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function normalizeGroupName(name) {
  return String(name || '').trim().toLowerCase();
}

// Staff/dono NÃO é isento: a decisão nem olha grupo/cargo, só se
// tem descrição e há quanto tempo foi avisado.
export function decideDescriptionAction({ hasDescription, warnedSince, now }) {
  if (hasDescription) return 'described';
  if (!warnedSince) return 'warn';
  if (now - warnedSince >= KICK_AFTER_MINUTES * 60 * 1000) return 'kick';
  return 'wait';
}

function prop(obj, names) {
  const pc = (obj && obj.propcache) || {};
  for (const name of names) {
    if (obj && obj[name] !== undefined) return obj[name];
    if (pc[name] !== undefined) return pc[name];
  }
  return undefined;
}

function firstInfo(res) {
  const arr = TeamSpeak.toArray(res);
  return arr && arr[0] ? arr[0] : {};
}

function getDesc(info) {
  return String(prop(info, ['client_description']) || '').trim();
}

function logOnce(key, message) {
  if (errorLogged.has(key)) return;
  errorLogged.add(key);
  console.error(message);
}

async function ensureMarkerPowers(teamspeak, sgid) {
  const wanted = {
    i_channel_join_power: 1,
    i_channel_subscribe_power: 1,
  };
  try {
    const perms = TeamSpeak.toArray(await teamspeak.serverGroupPermList(sgid, true));
    const current = new Map();
    for (const perm of perms) {
      const name = String(perm.permname || perm.permsid || '');
      if (name) current.set(name, num(perm.permvalue));
    }
    for (const [name, value] of Object.entries(wanted)) {
      if (current.get(name) !== value) {
        await teamspeak.serverGroupAddPerm(sgid, name, value, 0, 0);
      }
    }
    errorLogged.delete('marker-powers');
  } catch (error) {
    logOnce('marker-powers', '[DESC] Erro garantindo poderes do grupo Sem Descricao: ' + (error.message || error));
  }
}

async function resolveGroups(teamspeak) {
  const rawGroups = TeamSpeak.toArray(await teamspeak.serverGroupList());
  const groups = rawGroups
    .map((g) => ({
      sgid: num(prop(g, ['sgid'])),
      name: String(prop(g, ['name']) || ''),
      type: num(prop(g, ['type'])),
    }))
    .filter((g) => g.sgid !== null && (g.type === 1 || g.type === null));

  const byName = new Map();
  for (const group of groups) {
    const key = normalizeGroupName(group.name);
    if (!byName.has(key)) byName.set(key, group);
  }

  let marker = byName.get(normalizeGroupName(NO_DESC_GROUP_NAME)) || null;
  if (!marker) {
    const created = await teamspeak.serverGroupCreate(NO_DESC_GROUP_NAME, 1);
    const sgid = num(prop(created, ['sgid']));
    if (!sgid) throw new Error('serverGroupCreate não devolveu sgid');
    marker = { sgid, name: NO_DESC_GROUP_NAME, type: 1 };
    console.log('[DESC] Grupo "' + NO_DESC_GROUP_NAME + '" recriado (sgid ' + sgid + ').');
  }
  await ensureMarkerPowers(teamspeak, marker.sgid);

  const state = String(marker.sgid);
  if (state !== groupStateLogged) {
    groupStateLogged = state;
    console.log('[DESC] Grupos resolvidos: Sem Descricao sgid ' + marker.sgid
      + ' (todos cobrados, staff/dono sem isenção).');
  }
  return { markerSgid: marker.sgid };
}

async function checkDescriptions(teamspeak) {
  if (cycleRunning) return;
  cycleRunning = true;
  try {
    const { markerSgid } = await resolveGroups(teamspeak);
    const clients = TeamSpeak.toArray(await teamspeak.clientList({ client_type: 0 }));
    const onlineDbids = new Set();
    let markerMembers = new Set();
    try {
      const members = TeamSpeak.toArray(await teamspeak.serverGroupClientList(markerSgid));
      markerMembers = new Set(members.map((m) => num(prop(m, ['cldbid', 'client_database_id']))).filter((n) => n !== null));
    } catch (error) {
      logOnce('marker-members', '[DESC] Erro lendo membros do Sem Descricao: ' + (error.message || error));
    }

    for (const client of clients) {
      const clid = num(prop(client, ['clid']));
      const cldbid = num(prop(client, ['client_database_id', 'cldbid']));
      const nickname = String(prop(client, ['client_nickname', 'nickname']) || 'alguém');
      if (!clid || !cldbid) continue;
      onlineDbids.add(cldbid);

      let info;
      try {
        info = firstInfo(await teamspeak.clientInfo(clid));
      } catch (_) {
        continue;
      }
      const action = decideDescriptionAction({
        hasDescription: Boolean(getDesc(info)),
        warnedSince: warnedAt.get(cldbid),
        now: Date.now(),
      });

      if (action === 'described') {
        if (markerMembers.has(cldbid)) {
          try {
            await teamspeak.serverGroupDelClient(cldbid, markerSgid);
            console.log('[DESC] Tirei "' + nickname + '" do grupo Sem Descricao (descrição criada).');
            errorLogged.delete('del-' + cldbid);
          } catch (error) {
            logOnce('del-' + cldbid, '[DESC] Erro tirando "' + nickname + '" do Sem Descricao: ' + (error.message || error));
          }
        }
        warnedAt.delete(cldbid);
        continue;
      }

      if (!markerMembers.has(cldbid)) {
        try {
          await teamspeak.serverGroupAddClient(cldbid, markerSgid);
          errorLogged.delete('add-' + cldbid);
        } catch (error) {
          logOnce('add-' + cldbid, '[DESC] Erro colocando "' + nickname + '" no Sem Descricao: ' + (error.message || error));
        }
      }

      if (action === 'warn') {
        let delivered = false;
        try { await client.poke(POKE_MSG); delivered = true; } catch (_) {}
        try { await client.message(PM_MSG); delivered = true; } catch (_) {}
        if (delivered) {
          warnedAt.set(cldbid, Date.now());
          console.log('[DESC] Avisei "' + nickname + '" (cldbid ' + cldbid + ') que está sem descrição.');
        } else {
          logOnce('warn-' + cldbid, '[DESC] Não consegui avisar "' + nickname + '" (poke e PM falharam) — tento no próximo ciclo, sem kickar sem aviso.');
        }
        continue;
      }

      if (action === 'kick') {
        try {
          await teamspeak.clientKick(clid, 5, KICK_REASON);
          console.log('[DESC] Kickei "' + nickname + '" (cldbid ' + cldbid + ') — ' + KICK_AFTER_MINUTES + ' min sem descrição.');
          warnedAt.delete(cldbid);
          errorLogged.delete('kick-' + cldbid);
        } catch (error) {
          logOnce('kick-' + cldbid, '[DESC] Erro kickando "' + nickname + '": ' + (error.message || error));
        }
      }
    }

    for (const cldbid of [...warnedAt.keys()]) {
      if (!onlineDbids.has(cldbid)) warnedAt.delete(cldbid);
    }
  } catch (error) {
    console.error('[DESC] Erro no verificador (tento de novo no próximo ciclo):', error.message || error);
  } finally {
    cycleRunning = false;
  }
}

export function startDescriptionChecker(teamspeak) {
  if (checkerStarted || !teamspeak) return;
  checkerStarted = true;
  console.log('[DESC] Verificador de descrição iniciado (aviso + kick após ' + KICK_AFTER_MINUTES + ' min, a cada 1 min).');
  checkDescriptions(teamspeak);
  setInterval(() => checkDescriptions(teamspeak), CHECK_EVERY_MS);
}
