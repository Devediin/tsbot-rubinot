// desc-command.js (Rubinot) — !desc pelo bot, sem portal.
//
// Guest não tem poder de colocar a própria descrição no TS3, então
// quem coloca é o bot: a pessoa manda "!desc NomeDoChar" por PM, o
// bot valida o char na API do Rubinot (existe + mundo Infernum),
// escreve "Main: NomeDoChar" na descrição dela e tira o grupo
// Sem Descricao. Com makers: "!desc Main, Maker1, Maker2" ou
// "!desc Main: X | Makers: Y, Z".
//
// Validação de DONO continua humana: se quem usou não é grupo de
// confiança, os Bot Admins online recebem PM pra conferir antes de
// registrar/dar visitante. Auto-add de friend continua só pra
// grupo de confiança (auto-registro.js), nada muda aqui.
//
// Sem dependência direta de API/TS3 além do que command.js injeta,
// pra dar pra simular isolado.

const TRUSTED_GROUP_NAMES = ['', 'Server Admin', 'Admin', 'Leader', 'Bot Admin', 'Bot Moderator', 'Movedor', 'Registrado', 'Registrada'];
const NO_DESC_GROUP_NAME = 'Sem Descricao';
const BOT_ADMIN_GROUP_NAME = 'Bot Admin';
const RATE_LIMIT_MS = 30000;
const VALIDATION_CACHE_MS = 5 * 60 * 1000;
const MAX_MAKERS = 10;

export const DESC_USAGE = [
  '📜 [b]DESCRIÇÃO PELO BOT[/b]',
  'Mande por PM pra mim:',
  '• [b]!desc NomeDoSeuChar[/b]',
  '• Com makers: [b]!desc NomeDoChar, Maker1, Maker2[/b]',
  'Eu valido no Rubinot e coloco a descrição pra você.',
].join('\n');

const normalizeSpaces = (value) => String(value || '').replace(/\s+/g, ' ').trim();

const isValidCharacterName = (name) => {
  const clean = normalizeSpaces(name);
  if (clean.length < 2 || clean.length > 29) return false;
  // Nome de char: letras (com acento), espaço, apóstrofo e hífen.
  // Nada de BBCode, link, pipe ou vírgula dentro do nome.
  return /^[\p{L}][\p{L} '-]*$/u.test(clean);
};

const dedupeNames = (names) => {
  const seen = new Set();
  const result = [];
  for (const name of names) {
    const clean = normalizeSpaces(name);
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
  }
  return result;
};

// Aceita:
//   NomeDoChar
//   NomeDoChar, Maker1, Maker2
//   Main: X | Makers: Y, Z   (também Main = X, Maker: Y...)
//   Main: X, Maker1          (makers sem rótulo depois da vírgula)
//   X | Maker1, Maker2
export function parseDescInput(rawInput) {
  const input = normalizeSpaces(rawInput);
  if (!input) return { ok: false, reason: 'empty' };

  let mainPart = input;
  let makersPart = '';

  const makersLabel = input.match(/(?:^|\|)\s*makers?\s*[:=-]\s*(.+)$/i);
  if (makersLabel) {
    makersPart = makersLabel[1];
    mainPart = input.slice(0, makersLabel.index).replace(/\|\s*$/, '').trim();
  } else if (input.includes('|')) {
    const pieces = input.split('|');
    mainPart = pieces[0].trim();
    makersPart = pieces.slice(1).join(',').trim();
  }

  mainPart = mainPart.replace(/^main\s*[:=-]\s*/i, '').trim();
  makersPart = makersPart.replace(/^makers?\s*[:=-]\s*/i, '').trim();

  if (!mainPart) return { ok: false, reason: 'missing-main' };

  const mainPieces = mainPart.split(',').map(normalizeSpaces).filter(Boolean);
  const main = mainPieces[0] || '';
  const unlabeledMakers = mainPieces.slice(1);
  const labeledMakers = makersPart
    ? makersPart.split(',').map(normalizeSpaces).filter(Boolean)
    : [];

  const makers = dedupeNames([...unlabeledMakers, ...labeledMakers])
    .filter((name) => name.toLowerCase() !== main.toLowerCase());

  if (!isValidCharacterName(main)) {
    return { ok: false, reason: 'invalid-name', name: main };
  }
  for (const maker of makers) {
    if (!isValidCharacterName(maker)) {
      return { ok: false, reason: 'invalid-name', name: maker };
    }
  }
  if (makers.length > MAX_MAKERS) {
    return { ok: false, reason: 'too-many-makers', max: MAX_MAKERS };
  }

  return { ok: true, main, makers };
}

export function buildDescription(main, makers = []) {
  const cleanMakers = dedupeNames(makers)
    .filter((name) => name.toLowerCase() !== String(main).toLowerCase());
  return cleanMakers.length > 0
    ? 'Main: ' + main + ' | Makers: ' + cleanMakers.join(', ')
    : 'Main: ' + main;
}

const prop = (obj, names) => {
  const pc = (obj && obj.propcache) || {};
  for (const name of names) {
    if (obj && obj[name] !== undefined) return obj[name];
    if (pc[name] !== undefined) return pc[name];
  }
  return undefined;
};

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const parseGroups = (raw) => {
  if (Array.isArray(raw)) return raw.map(num).filter((n) => n !== null);
  return String(raw || '')
    .split(',')
    .map((part) => num(part.trim()))
    .filter((n) => n !== null);
};

const firstInfo = (res) => {
  if (Array.isArray(res)) return res[0] || {};
  return res || {};
};

export function createDescHandler({
  validateCharacter,
  getGroupId,
  worldName = 'Infernum',
  now = () => Date.now(),
  logger = console,
} = {}) {
  const lastUseByClient = new Map();
  const validationCache = new Map();

  async function validateOne(name) {
    const key = name.toLowerCase();
    const cached = validationCache.get(key);
    if (cached && now() - cached.at < VALIDATION_CACHE_MS) {
      return cached.result;
    }

    const raw = await validateCharacter(name);
    const info = raw && raw.info ? raw.info : (raw || {});
    const level = Number(info.level);
    const vocation = String(info.vocation || '').trim();
    const world = String(info.world || info.worldName || '').trim();
    const canonicalName = normalizeSpaces(info.name || name);
    const exists = info.exists !== false
      && Number.isFinite(level) && level > 0
      && vocation && vocation.toLowerCase() !== 'none';

    let result;
    if (!exists) {
      result = { ok: false, name, reason: 'not-found' };
    } else if (world && world.toLowerCase() !== String(worldName).toLowerCase()) {
      result = { ok: false, name, reason: 'other-world', world };
    } else if (!world) {
      result = { ok: false, name, reason: 'world-unconfirmed' };
    } else {
      result = { ok: true, name: canonicalName, world };
    }

    validationCache.set(key, { at: now(), result });
    return result;
  }

  async function resolveGroupIds(teamspeak) {
    const byName = new Map();

    if (teamspeak && typeof teamspeak.serverGroupList === 'function') {
      try {
        const groups = await teamspeak.serverGroupList();
        const list = Array.isArray(groups) ? groups : [];
        for (const group of list) {
          const type = num(prop(group, ['type']));
          if (type !== null && type !== 1) continue;
          const name = String(prop(group, ['name']) || '').trim().toLowerCase();
          const sgid = num(prop(group, ['sgid']));
          if (sgid !== null && !byName.has(name)) byName.set(name, sgid);
        }
      } catch (error) {
        logger.error('[DESC] Erro listando grupos pra resolver confiança:', error.message || error);
      }
    }

    if (typeof getGroupId === 'function') {
      for (const name of [...TRUSTED_GROUP_NAMES, NO_DESC_GROUP_NAME, BOT_ADMIN_GROUP_NAME]) {
        const key = name.trim().toLowerCase();
        if (byName.has(key)) continue;
        try {
          const sgid = num(getGroupId(name));
          if (sgid !== null) byName.set(key, sgid);
        } catch (_) {}
      }
    }

    return byName;
  }

  async function notifyBotAdmins(teamspeak, botAdminSgid, message) {
    if (!botAdminSgid || !teamspeak || typeof teamspeak.clientList !== 'function') return 0;
    let sent = 0;
    try {
      const clients = await teamspeak.clientList({ client_type: 0 });
      const list = Array.isArray(clients) ? clients : [];
      for (const client of list) {
        const groups = parseGroups(prop(client, ['client_servergroups', 'servergroups']));
        if (!groups.includes(botAdminSgid)) continue;
        try {
          await client.message(message);
          sent += 1;
        } catch (_) {}
      }
    } catch (error) {
      logger.error('[DESC] Erro avisando Bot Admins:', error.message || error);
    }
    return sent;
  }

  return async function handleDescCommand({
    teamspeak,
    invoker,
    propcache = {},
    parsedServerGroups = [],
    rawInput = '',
    targetmode,
  } = {}) {
    const reply = (message) => invoker.message(message);

    // Só por PM: em canal/servidor, orienta sem executar (sem spam
    // e sem expor char de ninguém). targetmode 1 = privado; se a
    // biblioteca não mandar o campo, mantém o comportamento atual.
    if (targetmode !== undefined && targetmode !== null && Number(targetmode) !== 1) {
      return reply('📜 O [b]!desc[/b] é por PM: clica no meu nome, manda [b]!desc NomeDoSeuChar[/b] no privado que eu coloco sua descrição.');
    }

    const parsed = parseDescInput(rawInput);
    if (!parsed.ok) {
      if (parsed.reason === 'invalid-name') {
        return reply('❌ Nome inválido: [b]' + parsed.name + '[/b]. Confira o nome exato do char.\n\n' + DESC_USAGE);
      }
      if (parsed.reason === 'too-many-makers') {
        return reply('❌ Makers demais (máximo ' + parsed.max + ').\n\n' + DESC_USAGE);
      }
      return reply(DESC_USAGE);
    }

    const clid = num(propcache.clid) || num(prop(invoker, ['clid']));
    let cldbid = num(propcache.client_database_id) || num(prop(invoker, ['client_database_id', 'cldbid']));
    const nickname = String(propcache.client_nickname || prop(invoker, ['client_nickname', 'nickname']) || 'alguém');
    let currentGroups = parseGroups(parsedServerGroups);

    if (!clid) {
      return reply('❌ Não consegui identificar seu cliente no TS3. Reconecta e tenta de novo.');
    }

    const rateKey = String(
      propcache.client_unique_identifier
      || cldbid
      || clid
      || nickname
    );
    const lastUse = lastUseByClient.get(rateKey);
    if (lastUse && now() - lastUse < RATE_LIMIT_MS) {
      const remaining = Math.ceil((RATE_LIMIT_MS - (now() - lastUse)) / 1000);
      return reply('⏳ Aguarde ' + remaining + 's pra usar o !desc de novo.');
    }
    lastUseByClient.set(rateKey, now());

    // Valida main + makers em sequência (pageLock da API, sem rajada).
    const validated = [];
    const failures = [];
    for (const name of [parsed.main, ...parsed.makers]) {
      let result;
      try {
        result = await validateOne(name);
      } catch (error) {
        logger.error('[DESC] API falhou validando "' + name + '" (!desc de "' + nickname + '"):', error.message || error);
        return reply('❌ A consulta ao Rubinot falhou agora. Sua descrição não foi alterada — tenta de novo em instantes.');
      }
      if (result.ok) validated.push(result.name);
      else failures.push(result);
    }

    if (failures.length > 0) {
      const lines = failures.map((failure) => {
        if (failure.reason === 'other-world') {
          return '• [b]' + failure.name + '[/b] é do mundo [b]' + failure.world + '[/b], não do ' + worldName + '.';
        }
        if (failure.reason === 'world-unconfirmed') {
          return '• [b]' + failure.name + '[/b]: não consegui confirmar o mundo dele no Rubinot.';
        }
        return '• [b]' + failure.name + '[/b] não foi encontrado no Rubinot.';
      });
      return reply(
        '❌ Não alterei sua descrição:\n' + lines.join('\n')
        + '\nConfira o nome exato e tenta de novo. Ex: [b]!desc NomeDoChar, Maker1[/b]'
      );
    }

    const canonicalMain = validated[0];
    const canonicalMakers = dedupeNames(validated.slice(1))
      .filter((name) => name.toLowerCase() !== canonicalMain.toLowerCase());
    const description = buildDescription(canonicalMain, canonicalMakers);

    // Grupos atuais frescos quando der (cldbid + Sem Descricao).
    if (teamspeak && typeof teamspeak.clientInfo === 'function') {
      try {
        const info = firstInfo(await teamspeak.clientInfo(clid));
        cldbid = num(prop(info, ['client_database_id', 'cldbid'])) || cldbid;
        const freshGroups = parseGroups(prop(info, ['client_servergroups', 'servergroups']));
        if (freshGroups.length > 0) currentGroups = freshGroups;
      } catch (_) {}
    }

    try {
      await teamspeak.clientEdit(clid, { client_description: description });
    } catch (error) {
      logger.error('[DESC] Erro colocando descrição de "' + nickname + '":', error.message || error);
      return reply('❌ Não consegui colocar sua descrição agora. Tenta de novo em instantes ou chama um Leader/Admin.');
    }

    const groupIds = await resolveGroupIds(teamspeak);
    const trustedSgids = new Set(
      TRUSTED_GROUP_NAMES
        .map((name) => groupIds.get(name.trim().toLowerCase()))
        .filter((sgid) => sgid !== undefined && sgid !== null)
    );
    const isTrusted = currentGroups.some((sgid) => trustedSgids.has(sgid));

    let removedNoDesc = false;
    const noDescSgid = groupIds.get(NO_DESC_GROUP_NAME.toLowerCase());
    if (noDescSgid && cldbid && currentGroups.includes(noDescSgid)) {
      try {
        await teamspeak.serverGroupDelClient(cldbid, noDescSgid);
        removedNoDesc = true;
      } catch (error) {
        // O checker tira no próximo ciclo ao ver a descrição.
        logger.error('[DESC] Descrição colocada, mas erro tirando Sem Descricao de "' + nickname + '":', error.message || error);
      }
    }

    logger.log(
      '[DESC] Descrição colocada pelo !desc: "' + nickname + '" (cldbid ' + (cldbid || '?') + ') -> "' + description + '"'
      + (removedNoDesc ? ' (Sem Descricao removido)' : '')
      + (isTrusted ? ' [confiança]' : ' [sem registro]')
    );

    if (!isTrusted) {
      await notifyBotAdmins(
        teamspeak,
        groupIds.get(BOT_ADMIN_GROUP_NAME.toLowerCase()),
        '📜 [b]' + nickname + '[/b] colocou a descrição pelo !desc: [b]' + description + '[/b]. Confira se o char é dele antes de registrar/dar visitante.'
      );
    }

    const nextStep = isTrusted
      ? 'Seus chars entram nos Friends pelo auto-registro no próximo ciclo, se ainda não estiverem lá.'
      : 'Agora peça registro ou visitante a um Leader/Admin pra liberar o servidor.';

    return reply(
      '✅ Descrição colocada: [b]' + description + '[/b]\n' + nextStep
    );
  };
}
