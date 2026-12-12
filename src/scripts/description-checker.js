// description-checker.js (Rubinot) — cobra descrição de quem está sem ela.
//
// REGRA: quem está no TS3 sem descrição (na prática, quem ainda não
// se registrou) recebe um poke + uma PM ensinando o !desc pelo bot
// (guest não tem poder de colocar a própria descrição), e se
// continuar sem descrição depois de KICK_AFTER_MINUTES é kickado do
// servidor. Ao voltar sem descrição, o ciclo recomeça (aviso de
// novo, kick de novo).
//
// O grupo "Sem Descricao" é o marcador: o bot coloca nele quem está
// sem descrição e tira quando a pessoa coloca. O grupo em si não dá
// nem tira poder nenhum — é só o rótulo.
//
// QUEM NÃO É COBRADO: ServerQuery, e quem está num grupo de staff
// ("Server Admin", "Admin", "Leader", "Bot Admin", "Bot Moderator" e
// o grupo em branco). Os grupos de staff são resolvidos POR NOME
// pelo cache do TS3 (getGroupId) — nada de sgid hardcoded. Se um nome
// não existir no cache, ele simplesmente não isenta ninguém.
//
// O grupo "Sem Descricao" precisa existir no TS Rubinot. Se não
// existir, o verificador loga o erro e fica desligado.
//
// Pra mudar o tempo, edite KICK_AFTER_MINUTES (15) aqui em cima.
// Ligado no init.js, DEPOIS do loadTS3Cache (o cache precisa estar
// carregado pra resolver os grupos por nome).

import { TeamSpeak } from 'ts3-nodejs-library';
import { getGroupId } from '../utils/ts3-resolver.js';

const CHECK_EVERY_MS = 60000;
const KICK_AFTER_MINUTES = 15;
const NO_DESC_GROUP_NAME = 'Sem Descricao';
// Nomes dos grupos de staff (o '' é o grupo em branco). Resolvidos
// por nome no cache do TS3 — se algum não existir, não isenta ninguém.
const STAFF_GROUP_NAMES = ['Server Admin', 'Admin', 'Leader', 'Bot Admin', 'Bot Moderator', ''];

const POKE_MSG = '⚠️ Sem descrição! Mande !desc NomeDoChar por PM pro bot ou kick em 15 min.';
const PM_MSG = `⚠️ Você está sem descrição no TS3!

Pra continuar no servidor, mande por PM pra mim (RubinotBot):
• !desc NomeDoSeuChar
• Com makers: !desc NomeDoChar, Maker1, Maker2

Eu valido seu char no Rubinot e coloco a descrição pra você — guest não tem poder de colocar a própria descrição.

Sem descrição você será kickado em 15 minutos. Depois do !desc, peça registro ou visitante a um Leader ou Admin.`;
const KICK_REASON = 'Sem descrição no TS3 — entre de novo e mande !desc NomeDoChar por PM pro bot.';

let checkerStarted = false;
let noDescSgid = null;
// sgids de staff resolvidos por nome no startup (vazio = ninguém isento).
const staffSgids = new Set();
// cldbid -> timestamp do aviso (pra kickar só depois do prazo).
const warnedAt = new Map();

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function firstInfo(res) {
  const arr = TeamSpeak.toArray(res);
  return arr && arr[0] ? arr[0] : {};
}

function getDesc(info) {
  return String((info && (info.client_description || (info.propcache && info.propcache.client_description))) || '').trim();
}

function getServerGroups(info) {
  const raw = String((info && (info.client_servergroups || (info.propcache && info.propcache.client_servergroups))) || '');
  return raw.split(',').map((s) => num(s)).filter((n) => n !== null);
}

async function checkDescriptions(teamspeak) {
  try {
    if (!noDescSgid) return;

    const clients = await teamspeak.clientList({ client_type: 0 });
    const onlineDbids = new Set();
    let noDescMembers = new Set();
    try {
      const members = TeamSpeak.toArray(await teamspeak.serverGroupClientList(noDescSgid));
      noDescMembers = new Set(members.map((m) => num(m.cldbid)).filter((n) => n !== null));
    } catch (_) {}

    for (const client of clients) {
      const pc = client.propcache || {};
      const clid = num(pc.clid);
      const cldbid = num(pc.client_database_id);
      const nickname = String(pc.client_nickname || 'alguém');
      if (!clid || !cldbid) continue;
      onlineDbids.add(cldbid);

      let groups = getServerGroups(pc);
      if (!groups.length) {
        try {
          const info = firstInfo(await teamspeak.clientInfo(clid));
          groups = getServerGroups(info);
        } catch (_) {}
      }
      if (groups.some((sgid) => staffSgids.has(sgid))) {
        // Staff não é cobrado. Se carrega o marcador Sem Descricao
        // (de uma época sem descrição ou antes de virar staff),
        // tira agora — senão o grupo fica grudado pra sempre.
        if (noDescMembers.has(cldbid)) {
          try {
            await teamspeak.serverGroupDelClient(cldbid, noDescSgid);
            console.log('[DESC] Tirei "' + nickname + '" (staff) do grupo Sem Descricao.');
          } catch (_) {}
        }
        warnedAt.delete(cldbid);
        continue;
      }

      let desc = '';
      try {
        const info = firstInfo(await teamspeak.clientInfo(clid));
        desc = getDesc(info);
      } catch (e) {
        continue;
      }

      if (desc) {
        if (noDescMembers.has(cldbid)) {
          try {
            await teamspeak.serverGroupDelClient(cldbid, noDescSgid);
            console.log('[DESC] Descrição criada — tirei "' + nickname + '" do grupo Sem Descricao.');
          } catch (_) {}
        }
        warnedAt.delete(cldbid);
        continue;
      }

      // Sem descrição: marca no grupo.
      if (!noDescMembers.has(cldbid)) {
        try {
          await teamspeak.serverGroupAddClient(cldbid, noDescSgid);
        } catch (_) {}
      }

      const since = warnedAt.get(cldbid);
      if (!since) {
        try {
          await client.poke(POKE_MSG);
        } catch (_) {}
        try {
          await client.message(PM_MSG);
        } catch (_) {}
        warnedAt.set(cldbid, Date.now());
        console.log('[DESC] Avisei "' + nickname + '" (cldbid ' + cldbid + ') que está sem descrição.');
        continue;
      }

      if (Date.now() - since >= KICK_AFTER_MINUTES * 60 * 1000) {
        try {
          await teamspeak.clientKick(clid, 5, KICK_REASON);
          console.log('[DESC] Kickei "' + nickname + '" (cldbid ' + cldbid + ') — ' + KICK_AFTER_MINUTES + ' min sem descrição.');
        } catch (e) {
          console.error('[DESC] Erro kickando cldbid ' + cldbid + ':', e.message || e);
        }
        warnedAt.delete(cldbid);
      }
    }

    // Limpa avisos de quem saiu do servidor — ao voltar, o ciclo
    // recomeça do aviso, nunca do kick direto.
    for (const cldbid of [...warnedAt.keys()]) {
      if (!onlineDbids.has(cldbid)) warnedAt.delete(cldbid);
    }
  } catch (error) {
    console.error('[DESC] Erro no verificador:', error.message || error);
  }
}

export function startDescriptionChecker(teamspeak) {
  if (checkerStarted || !teamspeak) return;
  checkerStarted = true;

  // Resolve os grupos de staff por nome no cache do TS3.
  for (const name of STAFF_GROUP_NAMES) {
    try {
      const id = getGroupId(name);
      if (id != null) staffSgids.add(Number(id));
    } catch (_) {}
  }
  if (staffSgids.size === 0) {
    console.log('[DESC] Aviso: nenhum grupo de staff resolvido por nome — ninguém será isento. Confira os nomes dos grupos no TS Rubinot.');
  } else {
    console.log('[DESC] Grupos de staff resolvidos (sgids isentos): ' + [...staffSgids].join(', '));
  }

  // Grupo marcador "Sem Descricao" (também pelo cache, por nome).
  try {
    noDescSgid = getGroupId(NO_DESC_GROUP_NAME);
  } catch (_) {
    noDescSgid = null;
  }
  if (!noDescSgid) {
    console.error('[DESC] Grupo "' + NO_DESC_GROUP_NAME + '" não achado — verificador desligado. Crie o grupo no TS Rubinot e reinicie o bot.');
    return;
  }
  console.log('[DESC] Verificador de descrição iniciado (aviso + kick após ' + KICK_AFTER_MINUTES + ' min, a cada 1 min).');
  checkDescriptions(teamspeak);
  setInterval(() => checkDescriptions(teamspeak), CHECK_EVERY_MS);
}
