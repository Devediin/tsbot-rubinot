// ts3-permissoes-rubinot.js — permissões do TS3 Rubinot iguais ao
// modelo fechado/hierarquia do SPK, resolvendo grupos POR NOME.
//
// MODOS:
//   --audit              (padrão) somente leitura. Lista grupos,
//                        membros, poderes-chave e canais; salva JSON
//                        de backup/auditoria. NÃO altera nada.
//   --apply              faz backup JSON, valida TODOS os papéis e
//                        só então aplica. Papéis são resolvidos só
//                        entre grupos regulares (type 1); templates
//                        e grupos query homônimos são ignorados e
//                        logados. Registrado e Registrada recebem
//                        o mesmo modelo. Também renomeia servidor e
//                        canal de entrada para RubinOT. Se faltar
//                        grupo regular ou restar ambiguidade entre
//                        grupos type 1, ABORTA sem alterar.
//   --restore [arquivo]  restaura permissões de grupos e poderes de
//                        canais do JSON de auditoria. Sem arquivo,
//                        usa ts3-rubinot-audit.json.
//
// HIERARQUIA:
//   grupo em branco = dono, poder total (100)
//   Server Admin    = 75, cria/edita/apaga canal, sem server/query
//   Admin ou Leader = 70/65/50, só administra membros, sem criar/
//                     apagar canal e sem server/query
//   Movedor         = mover 60, proteção 40
//   Registrado/a    = join/subscribe 10, sem mover/kickar/banir
//   guest padrão    = join/subscribe 0, vê só o canal de entrada
//   Sem Descricao   = marcador do description-checker, sem poder
//   Bot Admin/Mod.  = preserva moderação existente, sem server/query;
//                     só Server Admin/dono mexe nos membros (needed 75)
//
// Canais de informação (Daily Info, Bazaar, Help, Friends, Enemys,
// Neutrals e páginas etc.): subscribe 10 + join 99. Demais canais
// fora da entrada: subscribe pelo menos 10 (guest não vê), sem
// baixar subscribe maior já existente e sem mexer no join deles.
// Guest vê somente a entrada. Se não houver canal padrão marcado,
// a entrada é o canal de topo com menor channel_order; o apply
// marca esse canal com channel_flag_default=1 (é assim que o TS3
// define o canal padrão; não há serveredit de default channel).
//
// IMPORTANTE: o login ServerQuery "serveradmin" NÃO é o grupo de
// clientes "Server Admin". Este script nunca altera grupo do tipo
// query; quem perde permissões de servidor/query é o grupo de
// clientes Server Admin/Admin, igual ao SPK. O bot continua query.
//
// Rodar da raiz do projeto:
//   cd ~/spk-team-rubinot
//   npx babel-node -r ./node_modules/dotenv/config.js src/scripts/ts3-permissoes-rubinot.js --audit
// Aplicação só depois de conferir a auditoria:
//   npx babel-node -r ./node_modules/dotenv/config.js src/scripts/ts3-permissoes-rubinot.js --apply
// Restauração:
//   npx babel-node -r ./node_modules/dotenv/config.js src/scripts/ts3-permissoes-rubinot.js --restore ts3-rubinot-audit.json
//
// Lê TS3_HOST, TS3_QUERY_PORT, TS3_USERNAME, TS3_PASSWORD e
// TS3_SERVER_PORT do .env. Padrões Rubinot: 127.0.0.1, query 10101,
// usuário serveradmin, porta interna do servidor virtual 9987.
// Sem restart de serviço. Idempotente.
//
// ANTI-FLOOD: a versão anterior disparava ~175 queries em rajada,
// sem progresso, e derrubou o bot por ban de flood do ServerQuery.
// Esta versão serializa TODAS as queries dos três modos com pausa
// mínima de 500 ms entre inícios de comando (2/s, bem abaixo do
// padrão de 10 comandos em 3 s e com folga pro bot, que divide o
// mesmo IP de origem), timeout de 15 s por comando/conexão e log
// de progresso desde o primeiro segundo. Se tomar flood/timeout,
// para na hora e não continua mandando comando. Nada de getter de
// cache da biblioteca no caminho crítico: a descrição/flags do
// canal de entrada vêm de channelInfo(cid), query direta pelo
// mesmo portão (getter de cache pode depender de evento/cache e
// nunca resolver, como aconteceu em 2026-12-11).

import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { TeamSpeak } from 'ts3-nodejs-library';

const REGISTERED_POWER = 10;
const INFO_JOIN_POWER = 99;
const QUERY_MIN_INTERVAL_MS = 500;
const QUERY_TIMEOUT_MS = 15000;
const CONNECT_TIMEOUT_MS = 15000;
const QUERY_METHODS = [
  'useByPort',
  'whoami',
  'serverInfo',
  'permissionList',
  'serverGroupList',
  'serverGroupClientList',
  'serverGroupPermList',
  'channelList',
  'channelPermList',
  'channelInfo',
  'serverGroupDelPerm',
  'serverGroupAddPerm',
  'channelSetPerm',
  'channelEdit',
  'serverEdit',
  'serverGroupCreate',
  'serverGroupAddClient',
  'channelDelPerm',
];
const TARGET_SERVER_NAME = 'RubinOT';
const TARGET_ENTRY_CHANNEL_NAME = 'RubinOT';
const WELCOME_DESC = '[b]Bem-vindo ao TS do Rubinot![/b]\n\nEste é o canal de entrada. Pra ver o resto do servidor e entrar nos canais de voz, você precisa ser registrado.\n\nMande por PM pro SPK | RubinOT: [b]!desc NomeDoSeuChar[/b] (com makers: [b]!desc NomeDoChar, Maker1, Maker2[/b]). O bot valida no Rubinot e coloca a descrição pra você.\n\nDepois peça registro ou visitante a um Leader ou Admin.';

const MODIFY_SUFFIXES = [
  'modify_name', 'modify_welcomemessage', 'modify_maxclients',
  'modify_reserved_slots', 'modify_password', 'modify_default_servergroup',
  'modify_default_channelgroup', 'modify_default_channeladmingroup',
  'modify_channel_forced_silence', 'modify_complain', 'modify_antiflood',
  'modify_ft_settings', 'modify_ft_quotas', 'modify_hostmessage',
  'modify_hostbanner', 'modify_hostbutton', 'modify_port',
  'modify_autostart', 'modify_needed_identity_security_level',
  'modify_priority_speaker_dimm_modificator', 'modify_log_settings',
  'modify_min_client_version', 'modify_icon_id', 'modify_weblist',
  'modify_codec_encryption_mode', 'modify_temporary_passwords',
  'modify_channel_temp_delete_delay_default', 'modify_nickname',
  'modify_integrations',
];

// Mesma lista de servidor/query retirada no SPK, mais snapshot.
const STRIP_SERVER = [
  ...MODIFY_SUFFIXES.map((s) => 'b_virtualserver_' + s),
  'b_virtualserver_start',
  'b_virtualserver_stop',
  'b_virtualserver_apikey_add',
  'b_virtualserver_apikey_manage',
  'b_virtualserver_log_view',
  'b_virtualserver_log_add',
  'b_virtualserver_client_dblist',
  'b_virtualserver_client_dbsearch',
  'b_virtualserver_client_dbinfo',
  'b_virtualserver_permission_find',
  'b_virtualserver_servergroup_create',
  'b_virtualserver_servergroup_delete',
  'b_virtualserver_channelgroup_create',
  'b_virtualserver_channelgroup_delete',
  'b_virtualserver_channelclient_permission_list',
  'b_virtualserver_snapshot_create',
  'b_virtualserver_snapshot_deploy',
  'b_client_create_modify_serverquery_login',
  'i_permission_modify_power',
  'i_group_modify_power',
  'i_channel_permission_modify_power',
];

const CHANNEL_CREATE_DELETE = [
  'b_channel_create_child',
  'b_channel_create_permanent',
  'b_channel_create_semi_permanent',
  'b_channel_create_temporary',
  'b_channel_create_with_topic',
  'b_channel_create_with_description',
  'b_channel_create_with_password',
  'b_channel_create_with_banner',
  'b_channel_create_modify_with_codec_opusvoice',
  'b_channel_create_modify_with_codec_opusmusic',
  'b_channel_create_with_maxclients',
  'b_channel_create_with_maxfamilyclients',
  'b_channel_create_with_sortorder',
  'b_channel_create_with_default',
  'b_channel_create_with_needed_talk_power',
  'b_channel_delete_permanent',
  'b_channel_delete_semi_permanent',
  'b_channel_delete_temporary',
  'b_channel_delete_flag_force',
  'i_channel_delete_power',
];

const OWNER_SERVER_ADD = [
  ...MODIFY_SUFFIXES.map((s) => ['b_virtualserver_' + s, 1, 0]),
  ['b_virtualserver_info_view', 1, 0],
  ['b_virtualserver_connectioninfo_view', 1, 0],
  ['b_virtualserver_channel_list', 1, 0],
  ['b_virtualserver_channel_search', 1, 0],
  ['b_virtualserver_client_list', 1, 0],
  ['b_virtualserver_client_search', 1, 0],
  ['b_virtualserver_custom_search', 1, 0],
  ['b_virtualserver_client_dblist', 1, 0],
  ['b_virtualserver_client_dbsearch', 1, 0],
  ['b_virtualserver_client_dbinfo', 1, 0],
  ['b_virtualserver_permission_find', 1, 0],
  ['b_virtualserver_start', 1, 0],
  ['b_virtualserver_stop', 1, 0],
  ['b_virtualserver_token_list', 1, 0],
  ['b_virtualserver_token_add', 1, 0],
  ['b_virtualserver_token_use', 1, 0],
  ['b_virtualserver_token_delete', 1, 0],
  ['b_virtualserver_apikey_add', 1, 0],
  ['b_virtualserver_apikey_manage', 1, 0],
  ['b_virtualserver_log_view', 1, 0],
  ['b_virtualserver_log_add', 1, 0],
  ['b_virtualserver_join_ignore_password', 1, 0],
  ['b_virtualserver_notify_register', 1, 0],
  ['b_virtualserver_notify_unregister', 1, 0],
  ['b_virtualserver_servergroup_list', 1, 0],
  ['b_virtualserver_servergroup_permission_list', 1, 0],
  ['b_virtualserver_servergroup_client_list', 1, 0],
  ['b_virtualserver_channelgroup_list', 1, 0],
  ['b_virtualserver_channelgroup_permission_list', 1, 0],
  ['b_virtualserver_channelgroup_client_list', 1, 0],
  ['b_virtualserver_client_permission_list', 1, 0],
  ['b_virtualserver_channel_permission_list', 1, 0],
  ['b_virtualserver_channelclient_permission_list', 1, 0],
  ['b_virtualserver_servergroup_create', 1, 0],
  ['b_virtualserver_channelgroup_create', 1, 0],
  ['b_virtualserver_servergroup_delete', 1, 0],
  ['b_virtualserver_channelgroup_delete', 1, 0],
  ['b_virtualserver_snapshot_create', 1, 0],
  ['b_virtualserver_snapshot_deploy', 1, 0],
  ['b_client_create_modify_serverquery_login', 1, 0],
  ['b_channel_info_view', 1, 0],
  ['b_client_info_view', 1, 0],
  ['b_client_modify_description', 1, 0],
];

const SERVER_VIEW_ALLOW = [
  'b_virtualserver_info_view',
  'b_virtualserver_connectioninfo_view',
  'b_virtualserver_channel_list',
  'b_virtualserver_channel_search',
  'b_virtualserver_client_list',
  'b_virtualserver_client_search',
  'b_virtualserver_custom_search',
  'b_virtualserver_servergroup_list',
  'b_virtualserver_servergroup_permission_list',
  'b_virtualserver_servergroup_client_list',
  'b_virtualserver_channelgroup_list',
  'b_virtualserver_channelgroup_permission_list',
  'b_virtualserver_channelgroup_client_list',
  'b_virtualserver_client_permission_list',
  'b_virtualserver_channel_permission_list',
  'b_virtualserver_token_use',
];
const STAFF_SERVER_ALLOW = [
  ...SERVER_VIEW_ALLOW,
  'b_virtualserver_token_list',
  'b_virtualserver_token_add',
  'b_virtualserver_token_delete',
  'b_virtualserver_join_ignore_password',
  'b_virtualserver_notify_register',
  'b_virtualserver_notify_unregister',
];
const BASIC_SERVER_ALLOW = [
  'b_virtualserver_info_view',
  'b_virtualserver_channel_list',
  'b_virtualserver_client_list',
  'b_virtualserver_servergroup_list',
  'b_virtualserver_token_use',
];

const ROLE_DEFS = [
  { key: 'owner', label: 'Grupo em branco (dono)', names: [] },
  { key: 'serverAdmin', label: 'Server Admin', names: ['Server Admin'] },
  { key: 'admin', label: 'Admin/Leader', names: ['Admin', 'Leader'] },
  { key: 'movedor', label: 'Movedor', names: ['Movedor'] },
  { key: 'registered', label: 'Registrado/a', names: ['Registrado', 'Registrada'] },
  { key: 'semDescricao', label: 'Sem Descricao', names: ['Sem Descricao'] },
  { key: 'botAdmin', label: 'Bot Admin', names: ['Bot Admin'] },
  { key: 'botModerator', label: 'Bot Moderator', names: ['Bot Moderator'] },
];

const KEY_POWERS = [
  'i_channel_join_power',
  'i_channel_subscribe_power',
  'i_client_talk_power',
  'i_client_move_power',
  'i_client_needed_move_power',
  'i_client_kick_from_server_power',
  'i_client_needed_kick_from_server_power',
  'i_client_kick_from_channel_power',
  'i_client_needed_kick_from_channel_power',
  'i_client_ban_power',
  'i_client_needed_ban_power',
  'i_group_member_add_power',
  'i_group_member_remove_power',
  'i_group_needed_member_add_power',
  'i_group_needed_member_remove_power',
  'i_permission_modify_power',
  'i_group_modify_power',
  'i_channel_permission_modify_power',
  'i_channel_delete_power',
];

export const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function queryErrorText(error) {
  if (!error) return '';
  const parts = [
    error.id,
    error.code,
    error.errno,
    error.message,
    error.msg,
    error.extra_msg,
    String(error),
  ];
  return parts.filter((part) => part !== undefined && part !== null).join(' ');
}

export function isFloodError(error) {
  const id = num(error && (error.id !== undefined ? error.id : error.code));
  if (id === 524) return true;
  return /flood|flooding|too many commands|client is banned|query.*ban|ban.*query/i.test(queryErrorText(error));
}

export function isFatalQueryError(error) {
  if (!error) return false;
  if (error.fatalQueryError) return true;
  if (isFloodError(error)) return true;
  return /QUERY_TIMEOUT|timeout|timed out|ECONNREFUSED|ECONNRESET|EPIPE|socket.*(closed|hang up)|connection.*(closed|refused|reset)|not connected|disconnected/i.test(queryErrorText(error));
}

export function friendlyQueryError(error, label) {
  const action = label || 'consulta ServerQuery';
  if (error && error.friendlyQueryError) return error;

  let message = null;
  if (error && error.code === 'QUERY_TIMEOUT') {
    message = 'Timeout de ' + Math.round(QUERY_TIMEOUT_MS / 1000) + 's em "' + action + '": a chamada ficou sem resposta. Pode ser ban de flood do ServerQuery OU uma chamada específica travada/sem resposta — só pelo timeout não dá pra afirmar. Pare aqui e NÃO rode de novo em seguida. Primeiro confira se o SPK | RubinOT continua conectado e atualizando os canais: se o bot estiver normal, NÃO reinicie o container só por isso, me mande esta saída. Se o bot também caiu ou ficou mudo, aí sim trate como provável flood: aguarde o ban expirar ou reinicie o container ts3-rubinot, confira a allowlist do IP de origem e só depois tente outra vez.';
  } else if (isFloodError(error)) {
    message = 'Provável ban de flood do ServerQuery em "' + action + '" (' + queryErrorText(error) + '). Pare aqui: NÃO rode de novo em seguida. Aguarde o ban expirar ou reinicie o container ts3-rubinot, confira a allowlist do IP de origem e só depois tente outra vez.';
  } else if (/ECONNREFUSED|connection refused/i.test(queryErrorText(error))) {
    message = 'Conexão ServerQuery recusada em "' + action + '". Confira se o container ts3-rubinot está de pé e se a porta de query está certa; se acabou de tomar flood, pode ser ban temporário. NÃO fique repetindo a tentativa em seguida.';
  } else if (isFatalQueryError(error)) {
    message = 'Conexão ServerQuery caiu em "' + action + '" (' + queryErrorText(error) + '). Se foi logo depois de muitas consultas, trate como provável ban de flood: NÃO rode de novo em seguida; aguarde ou reinicie o container ts3-rubinot.';
  }

  if (!message) return error;
  const friendly = new Error(message);
  friendly.code = error && error.code ? error.code : 'QUERY_FATAL';
  friendly.cause = error;
  friendly.fatalQueryError = true;
  friendly.friendlyQueryError = true;
  return friendly;
}

export function withTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Timeout em ' + (label || 'consulta ServerQuery') + '.');
      error.code = 'QUERY_TIMEOUT';
      error.fatalQueryError = true;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Portão único de ritmo: serializa os comandos, espaça o início de
// cada um e trava de vez após flood/timeout/queda, pra nenhum catch
// continuar disparando query num servidor que já baniu o IP.
export function createQueryGate(options) {
  const opts = options || {};
  const minIntervalMs = opts.minIntervalMs === undefined ? QUERY_MIN_INTERVAL_MS : opts.minIntervalMs;
  const timeoutMs = opts.timeoutMs === undefined ? QUERY_TIMEOUT_MS : opts.timeoutMs;
  const now = opts.now || Date.now;
  const sleepFn = opts.sleepFn || sleep;
  let chain = Promise.resolve();
  let lastStartedAt = null;
  let commandCount = 0;
  let stoppedError = null;

  return {
    get commandCount() { return commandCount; },
    get stoppedError() { return stoppedError; },
    run(label, operation) {
      const task = chain.then(async () => {
        if (stoppedError) throw stoppedError;
        const waitMs = lastStartedAt === null ? 0 : Math.max(0, lastStartedAt + minIntervalMs - now());
        if (waitMs > 0) await sleepFn(waitMs);
        if (stoppedError) throw stoppedError;
        lastStartedAt = now();
        commandCount += 1;
        try {
          return await withTimeout(Promise.resolve().then(operation), timeoutMs, label);
        } catch (error) {
          const friendly = friendlyQueryError(error, label);
          if (isFatalQueryError(friendly)) stoppedError = friendly;
          throw friendly;
        }
      });
      chain = task.catch(() => {});
      return task;
    },
  };
}

export function wrapTeamSpeakQueries(teamspeak, gate) {
  for (const method of QUERY_METHODS) {
    if (!teamspeak || typeof teamspeak[method] !== 'function') continue;
    const original = teamspeak[method].bind(teamspeak);
    teamspeak[method] = (...args) => gate.run(method, () => original(...args));
  }
  if (teamspeak) teamspeak.queryGate = gate;
  return teamspeak;
}

function rethrowFatal(error) {
  if (isFatalQueryError(error)) throw friendlyQueryError(error);
}

export const normalizeGroup = (g) => ({
  sgid: num(g && (g.sgid !== undefined ? g.sgid : g.propcache && g.propcache.sgid)),
  name: String((g && (g.name !== undefined ? g.name : g.propcache && g.propcache.name)) || ''),
  type: num(g && (g.type !== undefined ? g.type : g.propcache && g.propcache.type)),
  iconid: num(g && (g.iconid !== undefined ? g.iconid : g.propcache && g.propcache.iconid)),
  members: Array.isArray(g && g.members) ? g.members : [],
  perms: Array.isArray(g && g.perms) ? g.perms : [],
});

export const normalizeChannel = (c) => {
  const pc = (c && c.propcache) || {};
  return {
    cid: num(c && (c.cid !== undefined ? c.cid : pc.cid)),
    pid: num(pc.channel_pid !== undefined ? pc.channel_pid : c && (c.pid !== undefined ? c.pid : c.cpid)),
    order: num(pc.channel_order !== undefined ? pc.channel_order : c && c.channel_order),
    name: String((c && (c.name !== undefined ? c.name : pc.channel_name)) || ''),
    description: c && c.description !== undefined ? String(c.description || '') : null,
    flagDefault: num(pc.channel_flag_default !== undefined ? pc.channel_flag_default : c && (c.channel_flag_default !== undefined ? c.channel_flag_default : c.flagDefault)),
    flagPermanent: num(pc.channel_flag_permanent !== undefined ? pc.channel_flag_permanent : c && (c.channel_flag_permanent !== undefined ? c.channel_flag_permanent : c.flagPermanent)),
    neededJoinPower: c && c.neededJoinPower !== undefined ? num(c.neededJoinPower) : null,
    neededSubscribePower: c && c.neededSubscribePower !== undefined ? num(c.neededSubscribePower) : null,
  };
};

export function resolveRoles(rawGroups, defaultServerGroup) {
  const groups = (rawGroups || []).map(normalizeGroup).filter((g) => g.sgid !== null);
  const roles = {};
  const roleGroups = {};
  const errors = [];
  const warnings = [];

  const typeLabel = (type) => {
    if (type === 0) return 'template';
    if (type === 2) return 'query';
    return 'type ' + String(type);
  };

  for (const def of ROLE_DEFS) {
    let allMatches;
    if (def.key === 'owner') {
      allMatches = groups.filter((g) => g.name.trim() === '');
    } else {
      allMatches = groups.filter((g) => def.names.includes(g.name.trim()));
    }

    // Só grupo regular de clientes (type 1) pode ocupar papel.
    // Template/query homônimo não gera ambiguidade nem é alterado.
    const ignored = allMatches.filter((g) => g.type !== 1);
    for (const group of ignored) {
      warnings.push('Ignorando homônimo de ' + def.label + ': "' + group.name + '" sgid ' + group.sgid + ' é ' + typeLabel(group.type) + ' (type ' + group.type + '); resolução usa somente grupos regulares type 1.');
    }
    const matches = allMatches.filter((g) => g.type === 1);

    if (matches.length === 0) {
      errors.push('Grupo regular obrigatório não encontrado: ' + def.label + (def.names.length ? ' (' + def.names.join(' ou ') + ')' : ' (nome em branco)') + ', type 1.');
      continue;
    }

    if (def.key === 'registered') {
      // Registrado e Registrada podem coexistir: o modelo vale pra
      // todos os grupos type 1 com esses nomes, sem apagar nenhum.
      // O primário (verificação/resumo) é o que tem mais membros;
      // em empate, Registrado vem antes de Registrada.
      const sorted = [...matches].sort((a, b) => {
        const byMembers = (b.members || []).length - (a.members || []).length;
        if (byMembers !== 0) return byMembers;
        const rank = (g) => (g.name.trim() === 'Registrado' ? 0 : 1);
        const byName = rank(a) - rank(b);
        if (byName !== 0) return byName;
        return a.sgid - b.sgid;
      });
      roles.registered = sorted[0];
      roleGroups.registered = sorted;
      if (sorted.length > 1) {
        warnings.push('Registrado/a: modelo será aplicado a todos os grupos regulares ' + sorted.map((g) => '"' + g.name + '" sgid ' + g.sgid + ' (' + (g.members || []).length + ' membro(s))').join(', ') + '; primário é "' + sorted[0].name + '" sgid ' + sorted[0].sgid + '. Nenhum grupo será apagado.');
      }
      continue;
    }

    if (matches.length > 1) {
      errors.push('Grupo regular ambíguo/duplicado para ' + def.label + ': ' + matches.map((g) => '"' + g.name + '" sgid ' + g.sgid + ' type 1').join(', ') + '.');
      continue;
    }
    roles[def.key] = matches[0];
    roleGroups[def.key] = [matches[0]];
  }

  const defaultSgid = num(defaultServerGroup);
  const guest = groups.find((g) => g.sgid === defaultSgid) || null;
  if (!guest) {
    errors.push('Grupo guest padrão não encontrado (defaultServerGroup=' + String(defaultServerGroup) + ').');
  } else if (guest.type !== 1) {
    errors.push('Grupo guest padrão "' + guest.name + '" sgid ' + guest.sgid + ' tem type ' + guest.type + ' (esperado 1).');
  } else {
    roles.guest = guest;
    roleGroups.guest = [guest];
    const spyAll = groups.filter((g) => g.name.trim() === 'Spy');
    for (const group of spyAll.filter((g) => g.type !== 1)) {
      warnings.push('Ignorando homônimo de Spy: sgid ' + group.sgid + ' é ' + typeLabel(group.type) + ' (type ' + group.type + '); guest é o grupo padrão regular sgid ' + guest.sgid + '.');
    }
    const spy = spyAll.filter((g) => g.type === 1);
    if (spy.length > 1) {
      errors.push('Há mais de um grupo regular chamado "Spy": ' + spy.map((g) => 'sgid ' + g.sgid).join(', ') + '.');
    } else if (spy.length === 1 && spy[0].sgid !== guest.sgid) {
      errors.push('Existe grupo regular "Spy" sgid ' + spy[0].sgid + ', mas o guest padrão é "' + guest.name + '" sgid ' + guest.sgid + '. Ambíguo: não vou adivinhar qual deve ser o guest.');
    }
  }

  const used = new Map();
  for (const [key, keyGroups] of Object.entries(roleGroups)) {
    for (const group of keyGroups) {
      if (used.has(group.sgid)) {
        errors.push('Grupo "' + group.name + '" sgid ' + group.sgid + ' foi resolvido para dois papéis: ' + used.get(group.sgid) + ' e ' + key + '.');
      } else {
        used.set(group.sgid, key);
      }
    }
  }

  if (roles.guest && roles.guest.name.trim() !== 'Spy') {
    warnings.push('Guest padrão é "' + roles.guest.name + '" sgid ' + roles.guest.sgid + ' (não se chama Spy); é nele que o modelo fechado será aplicado.');
  }

  return { roles, roleGroups, errors, warnings };
}

export function stripSpacer(name) {
  return String(name || '').replace(/^\[[^\]]*spacer\]/i, '').trim();
}

export function baseChannelName(name) {
  return stripSpacer(name).split(' (')[0].trim();
}

export function isInfoChannel(name) {
  const base = baseChannelName(name).toLowerCase();
  const exact = [
    'daily info',
    'bazaar',
    'help channel',
    'help',
    'imbuiments',
    'imbuments',
    'enemys',
    'enemies',
    'friends',
    'neutrals',
    'rubinot enemys',
    'rubinot enemies',
    'rubinot friends',
    'rubinot neutrals',
    'respawn list',
    'respawn',
    'boss check',
  ];
  if (exact.includes(base)) return true;
  return /^rubinot (friends|enemys|enemies|neutrals)\b/.test(base)
    || /^(rubinot )?neutrals page \d+$/.test(base)
    || /^neutrals page \d+$/.test(base)
    || base.includes('boss check');
}

export function planChannelPowers(channel, entryCid) {
  const normalized = normalizeChannel(channel);
  if (normalized.cid !== null && normalized.cid === num(entryCid)) {
    return { join: 0, subscribe: 0, kind: 'entrada' };
  }
  if (isInfoChannel(normalized.name)) {
    return { join: INFO_JOIN_POWER, subscribe: REGISTERED_POWER, kind: 'informação' };
  }
  const currentSubscribe = normalized.neededSubscribePower === null ? 0 : normalized.neededSubscribePower;
  return {
    join: normalized.neededJoinPower,
    subscribe: Math.max(REGISTERED_POWER, currentSubscribe),
    kind: 'demais canais',
  };
}

function allowListForRole(roleKey) {
  if (roleKey === 'serverAdmin' || roleKey === 'admin') return STAFF_SERVER_ALLOW;
  if (roleKey === 'botAdmin' || roleKey === 'botModerator') return SERVER_VIEW_ALLOW;
  return BASIC_SERVER_ALLOW;
}

export function shouldStripPerm(roleKey, permName) {
  if (roleKey === 'owner') return false;
  const perm = String(permName || '');
  if (!perm) return false;
  if (STRIP_SERVER.includes(perm)) return true;
  if (perm.startsWith('b_serverinstance_')) return true;
  if (perm.startsWith('b_virtualserver_') && !allowListForRole(roleKey).includes(perm)) return true;
  if (CHANNEL_CREATE_DELETE.includes(perm) && roleKey !== 'serverAdmin') return true;
  if (perm.startsWith('b_channel_modify_')) {
    if (roleKey === 'serverAdmin') return false;
    if (roleKey === 'admin' && ['b_channel_modify_name', 'b_channel_modify_description', 'b_channel_modify_topic'].includes(perm)) return false;
    return true;
  }
  if (perm === 'b_client_modify_description' && roleKey !== 'serverAdmin' && roleKey !== 'admin') return true;
  return false;
}

function coreSet(joinSubscribe, move, protection, member, neededMember) {
  return [
    ['i_channel_join_power', joinSubscribe, 0],
    ['i_channel_subscribe_power', joinSubscribe, 0],
    ['i_client_move_power', move, 0],
    ['i_client_kick_from_server_power', move, 0],
    ['i_client_kick_from_channel_power', move, 0],
    ['i_client_ban_power', move, 0],
    ['i_client_needed_move_power', protection, 1],
    ['i_client_needed_kick_from_server_power', protection, 1],
    ['i_client_needed_kick_from_channel_power', protection, 1],
    ['i_client_needed_ban_power', protection, 1],
    ['i_group_member_add_power', member, 0],
    ['i_group_member_remove_power', member, 0],
    ['i_group_needed_member_add_power', neededMember, 1],
    ['i_group_needed_member_remove_power', neededMember, 1],
  ];
}

export function buildGroupSetList(roleKey, currentPerms) {
  const current = new Map((currentPerms || []).map((p) => [p.permname || p.permsid, p]));
  let list = [];

  if (roleKey === 'owner') {
    list = [
      ...coreSet(100, 100, 100, 100, 100),
      ['i_client_talk_power', 100, 0],
      ['i_permission_modify_power', 100, 0],
      ['i_group_modify_power', 100, 0],
      ['i_channel_permission_modify_power', 100, 0],
      ['i_channel_delete_power', 100, 0],
      ...CHANNEL_CREATE_DELETE.filter((p) => p.startsWith('b_')).map((p) => [p, 1, 0]),
      ...OWNER_SERVER_ADD,
    ];
  } else if (roleKey === 'serverAdmin') {
    list = [
      ...coreSet(75, 75, 75, 75, 100),
      ['i_channel_delete_power', 75, 0],
      ...CHANNEL_CREATE_DELETE.filter((p) => p.startsWith('b_')).map((p) => [p, 1, 0]),
      ['b_client_modify_description', 1, 0],
    ];
  } else if (roleKey === 'admin') {
    list = [
      ...coreSet(70, 70, 65, 50, 75),
      ['b_client_modify_description', 1, 0],
      ['b_channel_modify_name', 1, 0],
      ['b_channel_modify_description', 1, 0],
      ['b_channel_modify_topic', 1, 0],
    ];
  } else if (roleKey === 'movedor') {
    list = [
      ['i_channel_join_power', 10, 0],
      ['i_channel_subscribe_power', 10, 0],
      ['i_client_move_power', 60, 0],
      ['i_client_kick_from_server_power', 0, 0],
      ['i_client_kick_from_channel_power', 0, 0],
      ['i_client_ban_power', 0, 0],
      ['i_client_needed_move_power', 40, 1],
      ['i_client_needed_kick_from_server_power', 40, 1],
      ['i_client_needed_kick_from_channel_power', 40, 1],
      ['i_client_needed_ban_power', 40, 1],
      ['i_group_member_add_power', 0, 0],
      ['i_group_member_remove_power', 0, 0],
      ['i_group_needed_member_add_power', 50, 1],
      ['i_group_needed_member_remove_power', 50, 1],
    ];
  } else if (roleKey === 'registered') {
    list = [
      ['i_channel_join_power', 10, 0],
      ['i_channel_subscribe_power', 10, 0],
      ['i_client_move_power', 0, 0],
      ['i_client_kick_from_server_power', 0, 0],
      ['i_client_kick_from_channel_power', 0, 0],
      ['i_client_ban_power', 0, 0],
      ['i_client_needed_move_power', 10, 1],
      ['i_client_needed_kick_from_server_power', 10, 1],
      ['i_client_needed_kick_from_channel_power', 10, 1],
      ['i_client_needed_ban_power', 10, 1],
      ['i_group_member_add_power', 0, 0],
      ['i_group_member_remove_power', 0, 0],
      ['i_group_needed_member_add_power', 50, 1],
      ['i_group_needed_member_remove_power', 50, 1],
    ];
  } else if (roleKey === 'guest' || roleKey === 'semDescricao') {
    list = [
      ['i_channel_join_power', 0, 0],
      ['i_channel_subscribe_power', 0, 0],
      ['i_client_move_power', 0, 0],
      ['i_client_kick_from_server_power', 0, 0],
      ['i_client_kick_from_channel_power', 0, 0],
      ['i_client_ban_power', 0, 0],
      ['i_client_needed_move_power', 0, 1],
      ['i_client_needed_kick_from_server_power', 0, 1],
      ['i_client_needed_kick_from_channel_power', 0, 1],
      ['i_client_needed_ban_power', 0, 1],
      ['i_group_member_add_power', 0, 0],
      ['i_group_member_remove_power', 0, 0],
      ['i_group_needed_member_add_power', roleKey === 'semDescricao' ? 75 : 100, 1],
      ['i_group_needed_member_remove_power', roleKey === 'semDescricao' ? 75 : 100, 1],
    ];
  } else if (roleKey === 'botAdmin' || roleKey === 'botModerator') {
    const join = current.get('i_channel_join_power');
    const subscribe = current.get('i_channel_subscribe_power');
    list = [
      ['i_group_needed_member_add_power', 75, 1],
      ['i_group_needed_member_remove_power', 75, 1],
    ];
    if (!join || num(join.permvalue) < REGISTERED_POWER) list.push(['i_channel_join_power', REGISTERED_POWER, 0]);
    if (!subscribe || num(subscribe.permvalue) < REGISTERED_POWER) list.push(['i_channel_subscribe_power', REGISTERED_POWER, 0]);
  }

  // Remove duplicatas mantendo a última definição.
  const byName = new Map();
  for (const item of list) byName.set(item[0], item);
  return [...byName.values()];
}

export function resolveEntryChannel(state) {
  const channels = ((state && state.channels) || []).map(normalizeChannel).filter((c) => c.cid !== null);
  const errors = [];
  const warnings = [];
  const defaultCid = num(state && state.server && state.server.defaultChannel);

  if (defaultCid !== null) {
    const byDefault = channels.find((c) => c.cid === defaultCid) || null;
    if (byDefault) return { entry: byDefault, entrySource: 'defaultChannel', errors, warnings };
    warnings.push('defaultChannel=' + defaultCid + ' não existe na lista de canais; resolvendo a entrada pelo canal padrão marcado ou pelo topo da lista.');
  }

  const flagged = channels.filter((c) => c.flagDefault === 1);
  if (flagged.length === 1) {
    return { entry: flagged[0], entrySource: 'channel_flag_default', errors, warnings };
  }
  if (flagged.length > 1) {
    errors.push('Mais de um canal marcado como padrão (channel_flag_default=1): ' + flagged.map((c) => '"' + c.name + '" cid ' + c.cid).join(', ') + '.');
    return { entry: null, entrySource: null, errors, warnings };
  }

  const topChannels = channels
    .filter((c) => c.pid === 0)
    .sort((a, b) => {
      const orderA = a.order === null ? Number.MAX_SAFE_INTEGER : a.order;
      const orderB = b.order === null ? Number.MAX_SAFE_INTEGER : b.order;
      if (orderA !== orderB) return orderA - orderB;
      return a.cid - b.cid;
    });
  if (topChannels.length > 0) {
    return { entry: topChannels[0], entrySource: 'topo da lista (menor channel_order)', errors, warnings };
  }

  return { entry: null, entrySource: null, errors, warnings };
}

export function validateApplyPlan(state) {
  const resolved = resolveRoles(state.serverGroups || [], state.server && state.server.defaultServerGroup);
  const errors = [...resolved.errors];
  const warnings = [...resolved.warnings];
  const channels = (state.channels || []).map(normalizeChannel);
  const entryResolution = resolveEntryChannel(state);
  errors.push(...entryResolution.errors);
  warnings.push(...entryResolution.warnings);
  const entry = entryResolution.entry;

  if (!entry) {
    if (entryResolution.errors.length === 0) {
      errors.push('Canal de entrada não encontrado (defaultChannel=' + String(state.server && state.server.defaultChannel) + ', sem channel_flag_default e sem canal de topo).');
    }
  } else {
    if (entryResolution.entrySource !== 'defaultChannel') {
      warnings.push('Canal de entrada resolvido por ' + entryResolution.entrySource + ': "' + entry.name + '" cid ' + entry.cid + '. No --apply ele será marcado como padrão (channel_flag_default=1) e renomeado para "' + TARGET_ENTRY_CHANNEL_NAME + '".');
    }
    if (isInfoChannel(entry.name)) {
      errors.push('O canal de entrada resolvido "' + entry.name + '" cid ' + entry.cid + ' parece canal de informação; não vou tratá-lo como entrada.');
    }
  }

  const infoChannels = channels.filter((c) => isInfoChannel(c.name));
  if (infoChannels.length === 0) {
    warnings.push('Nenhum canal de informação reconhecido pelo nome; só os demais canais serão fechados para guest.');
  }
  for (const expected of ['daily info', 'bazaar']) {
    if (!channels.some((c) => baseChannelName(c.name).toLowerCase() === expected)) {
      warnings.push('Canal "' + expected + '" não encontrado pelo nome.');
    }
  }

  return {
    ...resolved,
    errors,
    warnings,
    entry,
    entryCid: entry ? entry.cid : null,
    entrySource: entryResolution.entrySource,
    infoChannels,
  };
}

function firstInfo(TeamSpeak, res) {
  const arr = TeamSpeak.toArray(res);
  return arr && arr[0] ? arr[0] : {};
}

function prop(obj, names) {
  const pc = (obj && obj.propcache) || {};
  for (const name of names) {
    if (obj && obj[name] !== undefined) return obj[name];
    if (pc[name] !== undefined) return pc[name];
  }
  return undefined;
}

function loadEnv() {
  const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const projectEnv = scriptPath ? path.resolve(path.dirname(scriptPath), '../../.env') : '';
  if (projectEnv && fs.existsSync(projectEnv)) dotenv.config({ path: projectEnv });
  dotenv.config();
}

function waitForReady(teamspeak) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (typeof teamspeak.removeListener === 'function') {
        teamspeak.removeListener('ready', onReady);
        teamspeak.removeListener('error', onError);
        teamspeak.removeListener('close', onClose);
      }
    };
    const onReady = () => { cleanup(); resolve(); };
    const onError = (error) => { cleanup(); reject(error); };
    const onClose = (error) => {
      cleanup();
      reject(error || new Error('Conexão ServerQuery fechou antes de ficar pronta.'));
    };
    teamspeak.once('ready', onReady);
    teamspeak.once('error', onError);
    teamspeak.once('close', onClose);
  });
}

async function connect() {
  loadEnv();
  const host = process.env.TS3_HOST || process.env.HOST || '127.0.0.1';
  const queryport = Number(process.env.TS3_QUERY_PORT || process.env.QUERY_PORT || 10101);
  const serverport = Number(process.env.TS3_SERVER_PORT || process.env.SERVER_PORT || 9987);
  const username = process.env.TS3_USERNAME || process.env.LOGIN_NAME || 'serveradmin';
  const password = process.env.TS3_PASSWORD || process.env.PASSWORD || '';

  if (!password) {
    throw new Error('TS3_PASSWORD vazio no .env. Não vou tentar conectar sem a senha do query.');
  }

  console.log('[PERMISSOES] Conectando ao ServerQuery em ' + host + ':' + queryport + ' (timeout ' + Math.round(CONNECT_TIMEOUT_MS / 1000) + 's, ritmo máximo de 2 comandos/s)...');
  const gate = createQueryGate();
  let teamspeak = null;
  try {
    teamspeak = new TeamSpeak({
      host,
      queryport,
      serverport,
      username,
      password,
      nickname: 'Rubinot Permissoes',
      readyTimeout: CONNECT_TIMEOUT_MS,
      keepAlive: false,
    });
    teamspeak.on('error', (e) => console.error('[PERMISSOES] Erro do TS3:', e.message || e));
    teamspeak.on('flooding', (e) => console.error('[PERMISSOES] O TS3 acusou flooding (erro 524):', e.message || e));

    await withTimeout(waitForReady(teamspeak), CONNECT_TIMEOUT_MS, 'conectar ao ServerQuery');
    console.log('[PERMISSOES] ServerQuery conectado. Selecionando o servidor virtual da porta ' + serverport + '...');

    wrapTeamSpeakQueries(teamspeak, gate);
    await teamspeak.useByPort(serverport);
    console.log('[PERMISSOES] Servidor virtual selecionado. Confirmando o login do query...');
    const me = firstInfo(TeamSpeak, await teamspeak.whoami());
    const loginName = String(prop(me, ['client_login_name', 'client_nickname']) || '');
    if (!loginName) {
      throw new Error('Login ServerQuery falhou (sem usuário autenticado). Confira TS3_USERNAME/TS3_PASSWORD no .env.');
    }
    console.log('[PERMISSOES] Login confirmado como "' + loginName + '".');

    return { teamspeak, TeamSpeak, loginName, host, queryport, serverport, username, gate };
  } catch (error) {
    if (teamspeak && typeof teamspeak.forceQuit === 'function') {
      try { teamspeak.forceQuit(); } catch (_) {}
    }
    throw friendlyQueryError(error, 'conectar ao ServerQuery');
  }
}

async function safeQuit(connection) {
  const teamspeak = connection && connection.teamspeak;
  if (!teamspeak) return;
  const gate = connection.gate || teamspeak.queryGate;
  if (gate && gate.stoppedError) {
    if (typeof teamspeak.forceQuit === 'function') {
      try { teamspeak.forceQuit(); } catch (_) {}
    }
    return;
  }
  try {
    await sleep(QUERY_MIN_INTERVAL_MS);
    await withTimeout(Promise.resolve().then(() => teamspeak.quit()), 3000, 'encerrar conexão ServerQuery');
  } catch (_) {
    if (typeof teamspeak.forceQuit === 'function') {
      try { teamspeak.forceQuit(); } catch (_) {}
    }
  }
}

export async function collectState(teamspeak, TeamSpeak, context) {
  const label = context || 'coleta de estado';
  const startedAt = Date.now();
  const gate = teamspeak.queryGate;
  const commandsBefore = gate ? gate.commandCount : 0;
  console.log('[PERMISSOES] ' + label + ': coletando informações do servidor...');
  const serverInfo = firstInfo(TeamSpeak, await teamspeak.serverInfo());
  const server = {
    name: String(prop(serverInfo, ['virtualserver_name']) || ''),
    port: num(prop(serverInfo, ['virtualserver_port'])),
    maxclients: num(prop(serverInfo, ['virtualserver_maxclients'])),
    version: String(prop(serverInfo, ['virtualserver_version']) || ''),
    defaultServerGroup: num(prop(serverInfo, ['virtualserver_default_server_group'])),
    defaultChannel: num(prop(serverInfo, ['virtualserver_default_channel'])),
    defaultChannelGroup: num(prop(serverInfo, ['virtualserver_default_channel_group'])),
    defaultChannelAdminGroup: num(prop(serverInfo, ['virtualserver_default_channel_admin_group'])),
  };

  console.log('[PERMISSOES] ' + label + ': servidor "' + server.name + '". Coletando a lista de permissões disponíveis...');
  let availablePerms = [];
  try {
    const perms = TeamSpeak.toArray(await teamspeak.permissionList());
    availablePerms = perms
      .map((p) => p.permname || p.permsid || prop(p, ['permname', 'permsid']))
      .filter(Boolean)
      .map(String);
  } catch (error) {
    rethrowFatal(error);
    console.log('[PERMISSOES] AVISO: não consegui listar as permissões disponíveis (' + (error.message || error) + '); seguindo com a coleta completa de grupos/canais.');
    availablePerms = [];
  }

  console.log('[PERMISSOES] ' + label + ': listando grupos...');
  const rawGroups = await teamspeak.serverGroupList();
  const serverGroups = [];
  console.log('[PERMISSOES] ' + label + ': coletando membros e permissões de ' + rawGroups.length + ' grupo(s), sem rajada...');
  for (let groupIndex = 0; groupIndex < rawGroups.length; groupIndex += 1) {
    const rawGroup = rawGroups[groupIndex];
    const group = normalizeGroup(rawGroup);
    if (group.sgid === null) continue;

    let members = [];
    try {
      members = TeamSpeak.toArray(await teamspeak.serverGroupClientList(group.sgid)).map((m) => ({
        cldbid: num(m.cldbid),
        nickname: String(m.client_nickname || m.nickname || ''),
      }));
    } catch (error) {
      rethrowFatal(error);
      members = [];
    }

    let perms = [];
    try {
      // true é obrigatório pra vir permname, não só permid.
      perms = TeamSpeak.toArray(await teamspeak.serverGroupPermList(group.sgid, true)).map((p) => ({
        permname: String(p.permname || p.permsid || ''),
        permvalue: num(p.permvalue),
        permskip: num(p.permskip) || 0,
        permnegated: num(p.permnegated) || 0,
      })).filter((p) => p.permname);
    } catch (error) {
      rethrowFatal(error);
      perms = [];
    }

    serverGroups.push({ ...group, members, perms });
    if ((groupIndex + 1) % 10 === 0 || groupIndex + 1 === rawGroups.length) {
      console.log('[PERMISSOES] ' + label + ': grupos ' + (groupIndex + 1) + '/' + rawGroups.length + ' coletados.');
    }
  }

  console.log('[PERMISSOES] ' + label + ': listando canais...');
  const rawChannels = await teamspeak.channelList();
  const channels = [];
  console.log('[PERMISSOES] ' + label + ': coletando poderes de ' + rawChannels.length + ' canal(is), sem rajada...');
  for (let channelIndex = 0; channelIndex < rawChannels.length; channelIndex += 1) {
    const rawChannel = rawChannels[channelIndex];
    const channel = normalizeChannel(rawChannel);
    if (channel.cid === null) continue;
    try {
      const perms = TeamSpeak.toArray(await teamspeak.channelPermList(channel.cid, true));
      const find = (name) => {
        const found = perms.find((p) => p.permsid === name || p.permname === name);
        return found ? num(found.permvalue) : null;
      };
      channel.neededJoinPower = find('i_channel_needed_join_power');
      channel.neededSubscribePower = find('i_channel_needed_subscribe_power');
    } catch (error) {
      rethrowFatal(error);
      channel.neededJoinPower = null;
      channel.neededSubscribePower = null;
    }
    channels.push(channel);
    if ((channelIndex + 1) % 10 === 0 || channelIndex + 1 === rawChannels.length) {
      console.log('[PERMISSOES] ' + label + ': canais ' + (channelIndex + 1) + '/' + rawChannels.length + ' coletados.');
    }
  }

  const entry = resolveEntryChannel({ server, channels }).entry;
  if (entry) {
    const collectedEntry = channels.find((c) => c.cid === entry.cid) || entry;
    try {
      // Query direta e determinística (channelinfo), pelo portão
      // anti-flood com timeout. NÃO usar getter de cache da
      // biblioteca aqui: ele pode depender de cache/evento (ou
      // disparar outra query interna que fica atrás deste mesmo
      // portão serial) e nunca resolver.
      console.log('[PERMISSOES] ' + label + ': lendo descrição/flags do canal de entrada cid ' + collectedEntry.cid + ' via channelInfo...');
      const full = firstInfo(TeamSpeak, await teamspeak.channelInfo(collectedEntry.cid));
      collectedEntry.description = String(prop(full, ['channel_description', 'description']) || '');
      const flagDefault = num(prop(full, ['channel_flag_default', 'flagDefault']));
      if (flagDefault !== null) collectedEntry.flagDefault = flagDefault;
      const flagPermanent = num(prop(full, ['channel_flag_permanent', 'flagPermanent']));
      if (flagPermanent !== null) collectedEntry.flagPermanent = flagPermanent;
    } catch (error) {
      rethrowFatal(error);
      collectedEntry.description = null;
    }
  }

  const elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
  const commandsUsed = gate ? gate.commandCount - commandsBefore : 0;
  console.log('[PERMISSOES] ' + label + ': coleta pronta em ~' + elapsedSeconds + 's (' + commandsUsed + ' comando(s) ServerQuery neste trecho).');

  return {
    version: 1,
    kind: 'ts3-rubinot-audit',
    generatedAt: new Date().toISOString(),
    server,
    availablePerms,
    serverGroups,
    channels,
  };
}

function timestampName(prefix) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return prefix + '-' + stamp + '.json';
}

function writeAudit(state, alsoLatest) {
  const file = timestampName('ts3-rubinot-audit');
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
  if (alsoLatest) {
    fs.writeFileSync('ts3-rubinot-audit.json', JSON.stringify(state, null, 2) + '\n', 'utf8');
  }
  return file;
}

function permMap(group) {
  return new Map((group.perms || []).map((p) => [p.permname, p]));
}

function keyPowersText(group) {
  const map = permMap(group);
  return KEY_POWERS.map((name) => {
    const short = name
      .replace('i_channel_', '')
      .replace('i_client_', '')
      .replace('i_group_', '')
      .replace('i_permission_', 'perm-');
    const perm = map.get(name);
    return short + '=' + (perm ? perm.permvalue : 'n/d');
  }).join(' ');
}

function printAudit(state, connection) {
  const plan = validateApplyPlan(state);
  console.log('[PERMISSOES] Conectado como ServerQuery "' + connection.loginName + '" em ' + connection.host + ':' + connection.queryport + ' (servidor virtual porta ' + connection.serverport + ').');
  console.log('[PERMISSOES] Servidor: "' + state.server.name + '" | guest padrão sgid ' + state.server.defaultServerGroup + ' | canal padrão cid ' + state.server.defaultChannel + ' | maxclients ' + state.server.maxclients + '.');
  if (state.server.name !== TARGET_SERVER_NAME) {
    console.log('[PERMISSOES] Nome do servidor: no --apply, "' + state.server.name + '" será renomeado para "' + TARGET_SERVER_NAME + '" (nome antigo fica no backup).');
  }
  if (plan.entry) {
    console.log('[PERMISSOES] Canal de entrada resolvido: "' + plan.entry.name + '" cid ' + plan.entry.cid + ' via ' + plan.entrySource + ' | channel_flag_default=' + plan.entry.flagDefault + (plan.entry.name !== TARGET_ENTRY_CHANNEL_NAME ? ' | no --apply será renomeado para "' + TARGET_ENTRY_CHANNEL_NAME + '" (nome antigo fica no backup)' : '') + '.');
  }
  console.log('[PERMISSOES] --- PAPÉIS RESOLVIDOS POR NOME ---');
  const labels = {
    owner: 'Dono (em branco)',
    serverAdmin: 'Server Admin',
    admin: 'Admin/Leader',
    movedor: 'Movedor',
    registered: 'Registrado/a',
    guest: 'Guest padrão',
    semDescricao: 'Sem Descricao',
    botAdmin: 'Bot Admin',
    botModerator: 'Bot Moderator',
  };
  for (const [key, label] of Object.entries(labels)) {
    const group = plan.roles[key];
    if (group) {
      const full = state.serverGroups.find((g) => g.sgid === group.sgid) || group;
      console.log('[PERMISSOES] ' + label + ': "' + group.name + '" sgid ' + group.sgid + ' type ' + group.type + ' membros ' + (full.members || []).length + '.');
    } else {
      console.log('[PERMISSOES] ' + label + ': NÃO RESOLVIDO.');
    }
  }
  const registeredGroups = (plan.roleGroups && plan.roleGroups.registered) || [];
  if (registeredGroups.length > 1) {
    for (const group of registeredGroups.slice(1)) {
      const full = state.serverGroups.find((g) => g.sgid === group.sgid) || group;
      console.log('[PERMISSOES] Registrado/a adicional (mesmo modelo): "' + group.name + '" sgid ' + group.sgid + ' type ' + group.type + ' membros ' + (full.members || []).length + '.');
    }
  }
  for (const warning of plan.warnings) console.log('[PERMISSOES] AVISO: ' + warning);
  for (const error of plan.errors) console.log('[PERMISSOES] ERRO: ' + error);

  console.log('[PERMISSOES] --- GRUPOS (' + state.serverGroups.length + ') ---');
  for (const group of state.serverGroups) {
    console.log('[PERMISSOES] sgid ' + group.sgid + ' type ' + group.type + ' membros ' + group.members.length + ' nome ' + JSON.stringify(group.name) + ' | ' + keyPowersText(group));
  }

  console.log('[PERMISSOES] --- CANAIS (' + state.channels.length + ') ---');
  for (const channel of state.channels) {
    const planned = planChannelPowers(channel, plan.entryCid);
    const marker = channel.cid === plan.entryCid ? 'ENTRADA' : planned.kind;
    console.log('[PERMISSOES] cid ' + channel.cid + ' pid ' + channel.pid + ' order ' + channel.order + ' join ' + channel.neededJoinPower + ' subscribe ' + channel.neededSubscribePower + ' [' + marker + '] ' + JSON.stringify(channel.name));
  }

  const visible = state.channels.filter((c) => (c.neededSubscribePower === null ? 0 : c.neededSubscribePower) <= 0);
  console.log('[PERMISSOES] Guest vê hoje ' + visible.length + ' canal(is): ' + (visible.map((c) => c.name).join(', ') || 'nenhum') + '.');
  console.log('[PERMISSOES] Canais de informação reconhecidos: ' + plan.infoChannels.length + '.');
  return plan;
}

async function applyPermissions(teamspeak, TeamSpeak, connection) {
  console.log('[PERMISSOES] Aplicação: primeiro coletando o estado atual e salvando backup. Nada muda nesta etapa.');
  const before = await collectState(teamspeak, TeamSpeak, 'aplicação/pré');
  const plan = printAudit(before, connection);
  const backupFile = writeAudit(before, true);
  console.log('[PERMISSOES] Backup/auditoria salvo em ' + backupFile + ' e ts3-rubinot-audit.json.');

  if (plan.errors.length > 0) {
    console.error('[PERMISSOES] APLICAÇÃO ABORTADA sem alterar nada. Corrija os erros acima e rode --audit de novo.');
    return 1;
  }

  const available = new Set(before.availablePerms || []);
  const failures = [];
  let removedTotal = 0;
  let setTotal = 0;
  let skippedUnknown = 0;

  const roleEntries = Object.entries(plan.roleGroups || {}).flatMap(([roleKey, keyGroups]) => keyGroups.map((group) => [roleKey, group]));
  console.log('[PERMISSOES] Aplicação validada. Ajustando ' + roleEntries.length + ' grupo(s), um comando a cada 500 ms...');
  for (let roleIndex = 0; roleIndex < roleEntries.length; roleIndex += 1) {
    const [roleKey, resolvedGroup] = roleEntries[roleIndex];
    const group = before.serverGroups.find((g) => g.sgid === resolvedGroup.sgid);
    const current = permMap(group);
    const label = roleKey + ' "' + group.name + '" sgid ' + group.sgid;
    console.log('[PERMISSOES] Aplicando grupo ' + (roleIndex + 1) + '/' + roleEntries.length + ': ' + label + '...');

    let removed = 0;
    let removeAttempts = 0;
    for (const permName of [...current.keys()]) {
      if (!shouldStripPerm(roleKey, permName)) continue;
      removeAttempts += 1;
      try {
        await teamspeak.serverGroupDelPerm(group.sgid, permName);
        removed += 1;
        if (removeAttempts % 25 === 0) console.log('[PERMISSOES] ' + label + ': ' + removeAttempts + ' remoção(ões) tentada(s)...');
      } catch (e) {
        rethrowFatal(e);
        failures.push('tirar ' + permName + ' de ' + label + ': ' + (e.message || e));
      }
    }
    removedTotal += removed;

    let changed = 0;
    let setAttempts = 0;
    for (const [permName, value, skip] of buildGroupSetList(roleKey, group.perms)) {
      if (available.size > 0 && !available.has(permName)) {
        skippedUnknown += 1;
        continue;
      }
      const existing = current.get(permName);
      if (existing && num(existing.permvalue) === value && (num(existing.permskip) || 0) === (skip || 0) && (num(existing.permnegated) || 0) === 0) {
        continue;
      }
      setAttempts += 1;
      try {
        await teamspeak.serverGroupAddPerm(group.sgid, permName, value, skip || 0, 0);
        changed += 1;
        if (setAttempts % 25 === 0) console.log('[PERMISSOES] ' + label + ': ' + setAttempts + ' ajuste(s) tentado(s)...');
      } catch (e) {
        rethrowFatal(e);
        failures.push('por ' + permName + '=' + value + ' em ' + label + ': ' + (e.message || e));
      }
    }
    setTotal += changed;
    console.log('[PERMISSOES] ' + label + ': ' + removed + ' permissão(ões) removida(s), ' + changed + ' valor(es) ajustado(s).');
  }
  if (skippedUnknown > 0) {
    console.log('[PERMISSOES] AVISO: ' + skippedUnknown + ' permissão(ões) do plano não existem neste servidor e foram puladas.');
  }

  let channelChanges = 0;
  console.log('[PERMISSOES] Grupos ajustados. Conferindo poderes de ' + before.channels.length + ' canal(is)...');
  for (let channelIndex = 0; channelIndex < before.channels.length; channelIndex += 1) {
    const channel = before.channels[channelIndex];
    const planned = planChannelPowers(channel, plan.entryCid);
    const changes = [
      ['i_channel_needed_join_power', channel.neededJoinPower, planned.join],
      ['i_channel_needed_subscribe_power', channel.neededSubscribePower, planned.subscribe],
    ];
    for (const [permName, currentValue, targetValue] of changes) {
      if (targetValue === null || targetValue === undefined || currentValue === targetValue) continue;
      try {
        await teamspeak.channelSetPerm(channel.cid, permName, targetValue);
        channelChanges += 1;
      } catch (e) {
        rethrowFatal(e);
        failures.push('por ' + permName + '=' + targetValue + ' no canal "' + channel.name + '": ' + (e.message || e));
      }
    }
    if ((channelIndex + 1) % 10 === 0 || channelIndex + 1 === before.channels.length) {
      console.log('[PERMISSOES] Canais conferidos: ' + (channelIndex + 1) + '/' + before.channels.length + '.');
    }
  }
  console.log('[PERMISSOES] Canais: ' + channelChanges + ' poder(es) de join/subscribe ajustado(s).');

  if (plan.entry) {
    const entryChanges = {};
    const entryChangeLabels = [];
    if (plan.entry.name !== TARGET_ENTRY_CHANNEL_NAME) {
      entryChanges.channel_name = TARGET_ENTRY_CHANNEL_NAME;
      entryChangeLabels.push('renomeado de "' + plan.entry.name + '" para "' + TARGET_ENTRY_CHANNEL_NAME + '"');
    }
    if (plan.entry.flagPermanent !== 1) {
      entryChanges.channel_flag_permanent = 1;
      entryChangeLabels.push('marcado como permanente (necessário pro canal padrão)');
    }
    if (plan.entry.flagDefault !== 1) {
      entryChanges.channel_flag_default = 1;
      entryChangeLabels.push('marcado como canal padrão (channel_flag_default=1)');
    }
    if (!(plan.entry.description || '').trim()) {
      entryChanges.channel_description = WELCOME_DESC;
      entryChangeLabels.push('descrição de boas-vindas escrita');
    }
    if (Object.keys(entryChanges).length > 0) {
      try {
        await teamspeak.channelEdit(plan.entry.cid, entryChanges);
        console.log('[PERMISSOES] Canal de entrada cid ' + plan.entry.cid + ': ' + entryChangeLabels.join('; ') + '.');
      } catch (e) {
        rethrowFatal(e);
        failures.push('ajustar canal de entrada cid ' + plan.entry.cid + ' (' + entryChangeLabels.join('; ') + '): ' + (e.message || e));
      }
    } else {
      console.log('[PERMISSOES] Canal de entrada já está como "' + TARGET_ENTRY_CHANNEL_NAME + '", padrão e com descrição; não mexi.');
    }
  }

  if (before.server.name !== TARGET_SERVER_NAME) {
    try {
      await teamspeak.serverEdit({ virtualserver_name: TARGET_SERVER_NAME });
      console.log('[PERMISSOES] Servidor renomeado de "' + before.server.name + '" para "' + TARGET_SERVER_NAME + '".');
    } catch (e) {
      rethrowFatal(e);
      failures.push('renomear servidor de "' + before.server.name + '" para "' + TARGET_SERVER_NAME + '": ' + (e.message || e));
    }
  } else {
    console.log('[PERMISSOES] Servidor já se chama "' + TARGET_SERVER_NAME + '"; nome não mexido.');
  }

  console.log('[PERMISSOES] Total grupos: ' + removedTotal + ' removida(s), ' + setTotal + ' ajustada(s).');

  console.log('[PERMISSOES] Aplicação feita. Coletando de novo pra verificar, no mesmo ritmo...');
  const after = await collectState(teamspeak, TeamSpeak, 'aplicação/verificação');
  const afterPlan = validateApplyPlan(after);
  const verifyErrors = [...afterPlan.errors];

  const afterRoleEntries = Object.entries(afterPlan.roleGroups || {}).flatMap(([roleKey, keyGroups]) => keyGroups.map((group) => [roleKey, group]));
  for (const [roleKey, resolvedGroup] of afterRoleEntries) {
    const group = after.serverGroups.find((g) => g.sgid === resolvedGroup.sgid);
    const current = permMap(group);
    const leftovers = [...current.keys()].filter((permName) => shouldStripPerm(roleKey, permName));
    if (leftovers.length > 0) {
      verifyErrors.push(roleKey + ' ainda tem permissões que deviam sair: ' + leftovers.join(', '));
    }
    for (const [permName, value, skip] of buildGroupSetList(roleKey, group.perms)) {
      if (available.size > 0 && !available.has(permName)) continue;
      const existing = current.get(permName);
      if (!existing || num(existing.permvalue) !== value || (num(existing.permskip) || 0) !== (skip || 0) || (num(existing.permnegated) || 0) !== 0) {
        verifyErrors.push(roleKey + ' "' + group.name + '": ' + permName + ' esperado ' + value + ' skip ' + (skip || 0) + ', achei ' + (existing ? existing.permvalue + ' skip ' + existing.permskip + ' negated ' + existing.permnegated : 'ausente') + '.');
      }
    }
    console.log('[PERMISSOES] Verificação ' + roleKey + ' "' + group.name + '" sgid ' + group.sgid + ': ' + keyPowersText(group));
  }

  for (const channel of after.channels) {
    const planned = planChannelPowers(channel, afterPlan.entryCid);
    if (planned.join !== null && planned.join !== undefined && channel.neededJoinPower !== planned.join) {
      verifyErrors.push('Canal "' + channel.name + '" join esperado ' + planned.join + ', achei ' + channel.neededJoinPower + '.');
    }
    if (channel.neededSubscribePower !== planned.subscribe) {
      verifyErrors.push('Canal "' + channel.name + '" subscribe esperado ' + planned.subscribe + ', achei ' + channel.neededSubscribePower + '.');
    }
  }

  const visible = after.channels.filter((c) => (c.neededSubscribePower === null ? 0 : c.neededSubscribePower) <= 0);
  console.log('[PERMISSOES] Guest vê agora ' + visible.length + ' canal(is): ' + (visible.map((c) => c.name).join(', ') || 'nenhum') + '.');
  if (!(visible.length === 1 && visible[0].cid === afterPlan.entryCid)) {
    verifyErrors.push('Guest deveria ver somente o canal de entrada cid ' + afterPlan.entryCid + '.');
  }
  console.log('[PERMISSOES] Nome do servidor agora: "' + after.server.name + '".');
  if (after.server.name !== TARGET_SERVER_NAME) {
    verifyErrors.push('Nome do servidor esperado "' + TARGET_SERVER_NAME + '", achei "' + after.server.name + '".');
  }
  if (!afterPlan.entry) {
    verifyErrors.push('Canal de entrada não resolvido na verificação.');
  } else {
    console.log('[PERMISSOES] Canal de entrada agora: "' + afterPlan.entry.name + '" cid ' + afterPlan.entry.cid + ' channel_flag_default=' + afterPlan.entry.flagDefault + '.');
    if (afterPlan.entry.name !== TARGET_ENTRY_CHANNEL_NAME) {
      verifyErrors.push('Nome do canal de entrada esperado "' + TARGET_ENTRY_CHANNEL_NAME + '", achei "' + afterPlan.entry.name + '".');
    }
    if (afterPlan.entry.flagDefault !== 1) {
      verifyErrors.push('Canal de entrada cid ' + afterPlan.entry.cid + ' deveria estar marcado como padrão (channel_flag_default=1), achei ' + afterPlan.entry.flagDefault + '.');
    }
    const flaggedAfter = after.channels.filter((c) => c.flagDefault === 1);
    if (!(flaggedAfter.length === 1 && flaggedAfter[0].cid === afterPlan.entry.cid)) {
      verifyErrors.push('Deveria haver exatamente um canal padrão, o de entrada cid ' + afterPlan.entry.cid + '; achei ' + flaggedAfter.map((c) => '"' + c.name + '" cid ' + c.cid).join(', ') + '.');
    }
  }

  try {
    const me = firstInfo(TeamSpeak, await teamspeak.whoami());
    const loginName = String(prop(me, ['client_login_name', 'client_nickname']) || '');
    await teamspeak.serverGroupList();
    console.log('[PERMISSOES] Query continua funcionando como "' + loginName + '".');
    if (!loginName) verifyErrors.push('Query perdeu o login depois da aplicação.');
  } catch (e) {
    rethrowFatal(e);
    verifyErrors.push('Query falhou na verificação final: ' + (e.message || e));
  }

  for (const failure of failures) console.error('[PERMISSOES] FALHOU: ' + failure);
  for (const error of verifyErrors) console.error('[PERMISSOES] VERIFICAÇÃO FALHOU: ' + error);

  if (failures.length > 0 || verifyErrors.length > 0) {
    console.error('[PERMISSOES] Aplicação terminou com falhas. Backup pré-aplicação: ' + backupFile + '. Pra desfazer: --restore ' + backupFile);
    return 2;
  }

  console.log('[PERMISSOES] Pronto: hierarquia SPK aplicada e verificada no Rubinot. Backup pré-aplicação: ' + backupFile + '.');
  return 0;
}

async function restorePermissions(teamspeak, TeamSpeak, connection, auditPath) {
  if (!fs.existsSync(auditPath)) {
    console.error('[PERMISSOES] Arquivo de auditoria não achado: ' + auditPath);
    return 1;
  }
  const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
  if (!audit || audit.kind !== 'ts3-rubinot-audit' || !Array.isArray(audit.serverGroups) || !Array.isArray(audit.channels)) {
    console.error('[PERMISSOES] Arquivo inválido: não é uma auditoria ts3-rubinot-audit.');
    return 1;
  }

  console.log('[PERMISSOES] Restauração: coletando o estado atual antes de mexer...');
  const current = await collectState(teamspeak, TeamSpeak, 'restauração/pré');
  const currentBySgid = new Map(current.serverGroups.map((g) => [g.sgid, g]));
  const currentChannelsByCid = new Map(current.channels.map((c) => [c.cid, c]));
  const errors = [];

  for (const audited of audit.serverGroups) {
    const existing = currentBySgid.get(num(audited.sgid));
    if (existing && (existing.name !== audited.name || existing.type !== audited.type)) {
      errors.push('Grupo sgid ' + audited.sgid + ' mudou de identidade: auditoria "' + audited.name + '" type ' + audited.type + ', atual "' + existing.name + '" type ' + existing.type + '.');
    }
  }
  const auditedEntryResolution = resolveEntryChannel(audit);
  const auditedEntry = auditedEntryResolution.entry;
  for (const audited of audit.channels) {
    const existing = currentChannelsByCid.get(num(audited.cid));
    const isAuditedEntry = auditedEntry && num(audited.cid) === auditedEntry.cid;
    if (existing && existing.name !== audited.name && !isAuditedEntry) {
      errors.push('Canal cid ' + audited.cid + ' mudou de nome: auditoria "' + audited.name + '", atual "' + existing.name + '".');
    }
  }
  if (errors.length > 0) {
    for (const error of errors) console.error('[PERMISSOES] RESTAURAÇÃO ABORTADA: ' + error);
    return 1;
  }

  const preRestoreFile = timestampName('ts3-rubinot-pre-restore');
  fs.writeFileSync(preRestoreFile, JSON.stringify(current, null, 2) + '\n', 'utf8');
  console.log('[PERMISSOES] Conectado como ServerQuery "' + connection.loginName + '". Estado atual salvo em ' + preRestoreFile + ' antes de restaurar ' + auditPath + ' (' + (audit.generatedAt || 'data desconhecida') + ').');

  const failures = [];
  console.log('[PERMISSOES] Restaurando ' + audit.serverGroups.length + ' grupo(s), um comando a cada 500 ms...');
  for (let groupIndex = 0; groupIndex < audit.serverGroups.length; groupIndex += 1) {
    const audited = audit.serverGroups[groupIndex];
    console.log('[PERMISSOES] Restaurando grupo ' + (groupIndex + 1) + '/' + audit.serverGroups.length + ': "' + audited.name + '"...');
    let sgid = num(audited.sgid);
    let existing = currentBySgid.get(sgid);
    let recreated = false;
    if (!existing) {
      try {
        const created = await teamspeak.serverGroupCreate(audited.name, audited.type === undefined ? 1 : audited.type);
        sgid = num(prop(created, ['sgid']));
        recreated = true;
        existing = { sgid, name: audited.name, type: audited.type, members: [], perms: [] };
        console.log('[PERMISSOES] Grupo "' + audited.name + '" recriado com sgid ' + sgid + ' (auditoria era ' + audited.sgid + ').');
      } catch (e) {
        rethrowFatal(e);
        failures.push('recriar grupo "' + audited.name + '": ' + (e.message || e));
        continue;
      }
    }

    let currentPerms = [];
    try {
      currentPerms = TeamSpeak.toArray(await teamspeak.serverGroupPermList(sgid, true));
    } catch (e) {
      rethrowFatal(e);
      failures.push('ler permissões atuais de "' + audited.name + '": ' + (e.message || e));
      continue;
    }
    let removed = 0;
    let removeAttempts = 0;
    for (const perm of currentPerms) {
      const name = perm.permname || perm.permsid;
      if (!name) continue;
      removeAttempts += 1;
      try {
        await teamspeak.serverGroupDelPerm(sgid, name);
        removed += 1;
        if (removeAttempts % 50 === 0) console.log('[PERMISSOES] Grupo "' + audited.name + '": ' + removeAttempts + ' remoção(ões) tentada(s)...');
      } catch (e) {
        rethrowFatal(e);
        failures.push('tirar ' + name + ' de "' + audited.name + '": ' + (e.message || e));
      }
    }
    let added = 0;
    let addAttempts = 0;
    for (const perm of audited.perms || []) {
      addAttempts += 1;
      try {
        await teamspeak.serverGroupAddPerm(sgid, perm.permname, perm.permvalue, perm.permskip ? 1 : 0, perm.permnegated ? 1 : 0);
        added += 1;
        if (addAttempts % 50 === 0) console.log('[PERMISSOES] Grupo "' + audited.name + '": ' + addAttempts + ' permissão(ões) recolocada(s)/tentada(s)...');
      } catch (e) {
        rethrowFatal(e);
        failures.push('recolocar ' + perm.permname + ' em "' + audited.name + '": ' + (e.message || e));
      }
    }
    console.log('[PERMISSOES] Grupo "' + audited.name + '" sgid ' + sgid + ': ' + removed + ' permissão(ões) removida(s), ' + added + ' recolocada(s).');

    // Membros só são restaurados em grupo recriado. A aplicação não
    // muda membros de grupos existentes, então sincronizar membros
    // aqui só removeria gente adicionada depois da auditoria.
    if (recreated) {
      for (const member of audited.members || []) {
        const cldbid = num(member.cldbid);
        if (cldbid === null) continue;
        try {
          await teamspeak.serverGroupAddClient(cldbid, sgid);
        } catch (e) {
          rethrowFatal(e);
          failures.push('recolocar membro cldbid ' + cldbid + ' em "' + audited.name + '": ' + (e.message || e));
        }
      }
    }
  }

  let channelChanges = 0;
  let missingChannels = 0;
  console.log('[PERMISSOES] Grupos restaurados. Conferindo ' + audit.channels.length + ' canal(is)...');
  for (let channelIndex = 0; channelIndex < audit.channels.length; channelIndex += 1) {
    const audited = audit.channels[channelIndex];
    const cid = num(audited.cid);
    const existing = currentChannelsByCid.get(cid);
    if (!existing) {
      missingChannels += 1;
      continue;
    }
    for (const [permName, currentValue, targetValue] of [
      ['i_channel_needed_join_power', existing.neededJoinPower, audited.neededJoinPower],
      ['i_channel_needed_subscribe_power', existing.neededSubscribePower, audited.neededSubscribePower],
    ]) {
      if (currentValue === targetValue) continue;
      try {
        if (targetValue === null || targetValue === undefined) {
          await teamspeak.channelDelPerm(cid, permName);
        } else {
          await teamspeak.channelSetPerm(cid, permName, targetValue);
        }
        channelChanges += 1;
      } catch (e) {
        rethrowFatal(e);
        failures.push('restaurar ' + permName + ' no canal "' + audited.name + '": ' + (e.message || e));
      }
    }
    if ((channelIndex + 1) % 10 === 0 || channelIndex + 1 === audit.channels.length) {
      console.log('[PERMISSOES] Canais conferidos: ' + (channelIndex + 1) + '/' + audit.channels.length + '.');
    }
  }
  console.log('[PERMISSOES] Canais: ' + channelChanges + ' poder(es) restaurado(s), ' + missingChannels + ' canal(is) da auditoria não existe(m) mais e foi/foram pulado(s).');

  if (audit.server && audit.server.name && current.server.name !== audit.server.name) {
    try {
      await teamspeak.serverEdit({ virtualserver_name: audit.server.name });
      console.log('[PERMISSOES] Nome do servidor restaurado de "' + current.server.name + '" para "' + audit.server.name + '".');
    } catch (e) {
      rethrowFatal(e);
      failures.push('restaurar nome do servidor para "' + audit.server.name + '": ' + (e.message || e));
    }
  }

  const currentEntry = auditedEntry ? currentChannelsByCid.get(auditedEntry.cid) : null;
  if (auditedEntry && currentEntry) {
    const entryChanges = {};
    const entryChangeLabels = [];
    if (currentEntry.name !== auditedEntry.name) {
      entryChanges.channel_name = auditedEntry.name;
      entryChangeLabels.push('nome restaurado de "' + currentEntry.name + '" para "' + auditedEntry.name + '"');
    }
    if (auditedEntry.flagDefault === 1 && currentEntry.flagDefault !== 1) {
      entryChanges.channel_flag_default = 1;
      entryChangeLabels.push('marcado novamente como canal padrão');
    }
    if (auditedEntry.description !== null && auditedEntry.description !== undefined
      && String(currentEntry.description || '') !== String(auditedEntry.description || '')) {
      entryChanges.channel_description = String(auditedEntry.description || '');
      entryChangeLabels.push('descrição restaurada');
    }
    if (Object.keys(entryChanges).length > 0) {
      try {
        await teamspeak.channelEdit(currentEntry.cid, entryChanges);
        console.log('[PERMISSOES] Canal de entrada cid ' + currentEntry.cid + ': ' + entryChangeLabels.join('; ') + '.');
      } catch (e) {
        rethrowFatal(e);
        failures.push('restaurar canal de entrada cid ' + currentEntry.cid + ' (' + entryChangeLabels.join('; ') + '): ' + (e.message || e));
      }
    }
    if (auditedEntry.flagDefault !== 1 && currentEntry.flagDefault === 1) {
      console.log('[PERMISSOES] Canal de entrada continua marcado como padrão; a auditoria não tinha canal padrão marcado e a restauração não remove o único padrão.');
    }
  }

  const auditedFlagged = audit.channels.map(normalizeChannel).filter((c) => c.flagDefault === 1);
  if (auditedFlagged.length === 1 && (!auditedEntry || auditedFlagged[0].cid !== auditedEntry.cid)) {
    const currentFlaggedTarget = currentChannelsByCid.get(auditedFlagged[0].cid);
    if (currentFlaggedTarget && currentFlaggedTarget.flagDefault !== 1) {
      try {
        await teamspeak.channelEdit(currentFlaggedTarget.cid, { channel_flag_default: 1 });
        console.log('[PERMISSOES] Canal padrão restaurado para "' + auditedFlagged[0].name + '" cid ' + auditedFlagged[0].cid + '.');
      } catch (e) {
        rethrowFatal(e);
        failures.push('restaurar canal padrão cid ' + auditedFlagged[0].cid + ': ' + (e.message || e));
      }
    }
  }

  console.log('[PERMISSOES] Restauração feita. Coletando de novo pra verificar, no mesmo ritmo...');
  const after = await collectState(teamspeak, TeamSpeak, 'restauração/verificação');
  const visible = after.channels.filter((c) => (c.neededSubscribePower === null ? 0 : c.neededSubscribePower) <= 0);
  console.log('[PERMISSOES] Guest vê agora ' + visible.length + ' canal(is): ' + (visible.map((c) => c.name).join(', ') || 'nenhum') + '.');
  console.log('[PERMISSOES] Nome do servidor após restauração: "' + after.server.name + '".');
  if (audit.server && audit.server.name && after.server.name !== audit.server.name) {
    failures.push('nome do servidor esperado "' + audit.server.name + '" após restauração, achei "' + after.server.name + '".');
  }
  if (auditedEntry) {
    const restoredEntry = after.channels.find((c) => c.cid === auditedEntry.cid);
    console.log('[PERMISSOES] Canal de entrada após restauração: ' + (restoredEntry ? '"' + restoredEntry.name + '" cid ' + restoredEntry.cid : 'não encontrado') + '.');
    if (!restoredEntry || restoredEntry.name !== auditedEntry.name) {
      failures.push('nome do canal de entrada esperado "' + auditedEntry.name + '" após restauração, achei ' + (restoredEntry ? '"' + restoredEntry.name + '"' : 'canal ausente') + '.');
    }
  }
  for (const failure of failures) console.error('[PERMISSOES] FALHOU: ' + failure);
  if (failures.length > 0) {
    console.error('[PERMISSOES] Restauração terminou com falhas. Estado pré-restauração: ' + preRestoreFile + '.');
    return 2;
  }
  console.log('[PERMISSOES] Restauração pronta a partir de ' + auditPath + '.');
  return 0;
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0] || '--audit';
  if (!['--audit', '--apply', '--restore'].includes(mode)) {
    console.error('[PERMISSOES] Uso: ts3-permissoes-rubinot.js [--audit|--apply|--restore arquivo.json]');
    process.exit(1);
  }

  console.log('[PERMISSOES] Modo ' + mode + '. Ritmo anti-flood ligado: no máximo 2 comandos ServerQuery/s, timeout de 15s por comando.');
  let connection = null;
  let code = 1;
  try {
    connection = await connect();
    const { teamspeak, TeamSpeak } = connection;
    if (mode === '--audit') {
      console.log('[PERMISSOES] Auditoria somente leitura: coletando estado sem alterar nada...');
      const state = await collectState(teamspeak, TeamSpeak, 'auditoria');
      const plan = printAudit(state, connection);
      const file = writeAudit(state, true);
      console.log('[PERMISSOES] Auditoria salva em ' + file + ' e ts3-rubinot-audit.json. NADA foi alterado.');
      if (plan.errors.length > 0) {
        console.log('[PERMISSOES] NÃO rode --apply ainda: corrija os erros acima ou me mande esta saída.');
        code = 1;
      } else {
        console.log('[PERMISSOES] Auditoria sem erro de resolução. Confira a saída antes de rodar --apply.');
        code = 0;
      }
    } else if (mode === '--apply') {
      code = await applyPermissions(teamspeak, TeamSpeak, connection);
    } else {
      code = await restorePermissions(teamspeak, TeamSpeak, connection, args[1] || 'ts3-rubinot-audit.json');
    }
  } catch (e) {
    console.error('[PERMISSOES] Falhou:', e.message || e);
    code = 1;
  } finally {
    await safeQuit(connection);
  }
  process.exit(code);
}

const isMain = process.argv[1] && path.basename(process.argv[1]) === 'ts3-permissoes-rubinot.js';
if (isMain) {
  main().catch((e) => {
    console.error('[PERMISSOES] Falhou:', e.message || e);
    process.exit(1);
  });
}
