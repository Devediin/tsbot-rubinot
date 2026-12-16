// Rubinot tsbot — respawns.js (portado do SPK)
// Fila de respawn, igual aos bots pagos: lista de spawns do mundo, um
// por pessoa por vez, fila de espera, aviso 15 min antes de acabar e
// liberação automática quando vence (o próximo da fila que estiver
// online no TS assume na hora). Os dados vivem no Mongo (coleção
// respawn_claims), então sobrevivem a reinício do bot.
// A lista abaixo é o ponto de partida — edite à vontade: o número de
// cada spawn é a posição dele na lista (1, 2, 3...), o código é o
// apelido curto pra digitar no !resp e minutes é por quanto tempo o
// respawn fica com quem pegou (padrão 2h).
// Quem é quem no TS3: claimedById é o client_unique_identifier da
// pessoa (o mesmo que o cooldown usa); o nome é o nick no TS.

import mongoose from 'mongoose';

export const RESPAWNS = [
  { code: 'falcon', name: 'Falcon Bastion', minutes: 120 },
  { code: 'cobra', name: 'Cobra Bastion', minutes: 120 },
  { code: 'issavi', name: 'Issavi', minutes: 120 },
  { code: 'kilmaresh', name: 'Kilmaresh', minutes: 120 },
  { code: 'roshamuul', name: 'Roshamuul', minutes: 120 },
  { code: 'glooth', name: 'Glooth Tower', minutes: 120 },
  { code: 'oramond', name: 'Oramond West', minutes: 120 },
  { code: 'library', name: 'Secret Library', minutes: 120 },
  { code: 'asura', name: 'Asura Palace', minutes: 120 },
  { code: 'catacombs', name: 'Catacombs', minutes: 120 },
  { code: 'wz4', name: 'Warzone 4', minutes: 120 },
  { code: 'wz5', name: 'Warzone 5', minutes: 120 },
  { code: 'wz6', name: 'Warzone 6', minutes: 120 },
  { code: 'soulwar', name: 'Soul War', minutes: 120 },
  { code: 'marapur', name: 'Marapur', minutes: 120 },
  { code: 'bounac', name: 'Bounac', minutes: 120 },
  { code: 'zarganash', name: 'Zarganash', minutes: 120 },
  { code: 'courts', name: 'Dream Courts', minutes: 120 },
  { code: 'ferumbras', name: "Ferumbras' Ascension", minutes: 120 },
  { code: 'demons', name: 'Demon Forge', minutes: 120 },
  { code: 'spectres', name: 'Spectres', minutes: 120 },
  { code: 'banuta', name: 'Deeper Banuta', minutes: 120 },
  { code: 'hero', name: 'Hero Fortress', minutes: 120 },
  { code: 'gnome', name: 'Gnomebase', minutes: 120 }
];

// Aviso de fim de tempo: 15 min antes de vencer.
export const RESPAWN_WARN_BEFORE_MS = 15 * 60 * 1000;

// Hora em BRT (mesma base do resto do bot).
export function formatTimeBRT(date) {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(date));
  } catch (_) {
    const d = new Date(date);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
}

// Coleção de claims (um documento por spawn), na conexão Mongoose
// já aberta do tsbot — mesmo padrão do whatsappOutbox.
export function getRespawnCollection() {
  try {
    if (!mongoose || mongoose.connection.readyState !== 1) {
      return null;
    }
    const db = mongoose.connection.db;
    if (!db) {
      return null;
    }
    return db.collection('respawn_claims');
  } catch (_) {
    return null;
  }
}

// Mapa id único -> cliente TS3 online (pra mandar PM e saber quem
// está online). Devolve Map vazio se a lista falhar.
export async function getOnlineTsIds(teamspeak) {
  const online = new Map();
  try {
    if (!teamspeak) return online;
    const clients = await teamspeak.clientList({ client_type: 0 });
    for (const client of clients || []) {
      const id = client?.propcache?.client_unique_identifier;
      if (id) online.set(id, client);
    }
  } catch (_) {}
  return online;
}

// Acha um spawn por número (1 = primeiro da lista), código ou parte
// do nome. Devolve { code, name, minutes, number } ou null.
export function findRespawn(query) {
  if (!query) return null;
  const q = String(query).trim().toLowerCase();
  if (!q) return null;
  if (/^\d+$/.test(q)) {
    const idx = Number(q) - 1;
    if (idx >= 0 && idx < RESPAWNS.length) return { ...RESPAWNS[idx], number: idx + 1 };
    return null;
  }
  const byCode = RESPAWNS.findIndex(s => s.code === q);
  if (byCode !== -1) return { ...RESPAWNS[byCode], number: byCode + 1 };
  const byName = RESPAWNS.findIndex(s => s.name.toLowerCase().includes(q));
  if (byName !== -1) return { ...RESPAWNS[byName], number: byName + 1 };
  return null;
}

export function spawnByCode(code) {
  const idx = RESPAWNS.findIndex(s => s.code === code);
  if (idx === -1) return null;
  return { ...RESPAWNS[idx], number: idx + 1 };
}

// Documento no Mongo (coleção respawn_claims, um por spawn):
// { spawnCode, claimedById, claimedByName, claimedAt, expiresAt,
//   warned, queue: [{ id, name, at }] }

// Quadro completo: cada spawn da lista com o claim atual (ou null).
export async function getRespawnBoard(coll) {
  const docs = await coll.find({}).toArray();
  const byCode = new Map(docs.map(d => [d.spawnCode, d]));
  return RESPAWNS.map((s, i) => ({ ...s, number: i + 1, claim: byCode.get(s.code) || null }));
}

// Pegar um respawn (ou entrar na fila se estiver ocupado).
// status: claimed | renewed | queued | already-queued | has-other
export async function claimRespawn(coll, spawn, senderId, senderName, nowMs) {
  const now = new Date(nowMs);
  const existing = await coll.findOne({ spawnCode: spawn.code });
  if (!existing) {
    // Uma pessoa segura um respawn por vez — solta o atual antes.
    const other = await coll.findOne({ claimedById: senderId });
    if (other) return { status: 'has-other', other: spawnByCode(other.spawnCode) };
    const claim = {
      spawnCode: spawn.code,
      claimedById: senderId,
      claimedByName: senderName,
      claimedAt: now,
      expiresAt: new Date(nowMs + spawn.minutes * 60 * 1000),
      warned: false,
      queue: []
    };
    await coll.insertOne(claim);
    return { status: 'claimed', spawn, claim };
  }
  if (existing.claimedById === senderId) {
    // Quem já segura e pede de novo renova por mais 2h.
    const expiresAt = new Date(nowMs + spawn.minutes * 60 * 1000);
    await coll.updateOne({ spawnCode: spawn.code }, { $set: { expiresAt, warned: false } });
    return { status: 'renewed', spawn, claim: { ...existing, expiresAt } };
  }
  const queue = Array.isArray(existing.queue) ? existing.queue : [];
  const pos = queue.findIndex(q => q.id === senderId);
  if (pos !== -1) return { status: 'already-queued', spawn, claim: existing, position: pos + 1 };
  queue.push({ id: senderId, name: senderName, at: now });
  await coll.updateOne({ spawnCode: spawn.code }, { $set: { queue } });
  return { status: 'queued', spawn, claim: existing, position: queue.length };
}

// Passa o respawn pro primeiro da fila que estiver online no TS.
// Quem está offline perde a vez (a fila é pra quem está aí pra
// caçar). Devolve { id, name, expiresAt } ou null (sem ninguém).
async function assignNextInQueue(coll, claim, nowMs, isOnline) {
  const queue = Array.isArray(claim.queue) ? [...claim.queue] : [];
  const online = typeof isOnline === 'function' ? isOnline : () => true;
  while (queue.length > 0) {
    const next = queue.shift();
    if (!online(next.id)) continue;
    const spawn = spawnByCode(claim.spawnCode);
    const minutes = spawn ? spawn.minutes : 120;
    const expiresAt = new Date(nowMs + minutes * 60 * 1000);
    await coll.updateOne(
      { spawnCode: claim.spawnCode },
      { $set: { claimedById: next.id, claimedByName: next.name, claimedAt: new Date(nowMs), expiresAt, warned: false, queue } }
    );
    return { id: next.id, name: next.name, expiresAt };
  }
  return null;
}

// Soltar um respawn. Quem solta é o dono ou um admin do TS.
// status: released | not-holder | not-found. next é quem assumiu
// (ou null — aí o spawn fica livre).
export async function releaseRespawn(coll, spawnCode, senderId, isAdmin, isOnline) {
  const claim = await coll.findOne({ spawnCode });
  if (!claim) return { status: 'not-found' };
  if (claim.claimedById !== senderId && !isAdmin) return { status: 'not-holder', claim };
  const next = await assignNextInQueue(coll, claim, Date.now(), isOnline);
  if (!next) await coll.deleteOne({ spawnCode });
  return { status: 'released', spawn: spawnByCode(spawnCode), claim, next };
}

// Soltar o respawn que o remetente está segurando (qualquer um).
export async function releaseOwnRespawn(coll, senderId, isOnline) {
  const claim = await coll.findOne({ claimedById: senderId });
  if (!claim) return { status: 'none' };
  return releaseRespawn(coll, claim.spawnCode, senderId, false, isOnline);
}

// Varredura de 1 min (o verificador chama de minuto em minuto):
// avisa 15 min antes de acabar e libera os vencidos. Devolve
// { warnings, assigned, freed } — quem chama manda as PMs.
export async function checkRespawnClaims(coll, nowMs, isOnline) {
  const docs = await coll.find({}).toArray();
  const warnings = [];
  const assigned = [];
  const freed = [];
  for (const claim of docs) {
    const spawn = spawnByCode(claim.spawnCode);
    if (!spawn) continue;
    const expiresMs = new Date(claim.expiresAt).getTime();
    if (nowMs >= expiresMs) {
      const next = await assignNextInQueue(coll, claim, nowMs, isOnline);
      if (next) assigned.push({ spawn, next });
      else {
        await coll.deleteOne({ spawnCode: claim.spawnCode });
        freed.push({ spawn });
      }
    } else if (!claim.warned && expiresMs - nowMs <= RESPAWN_WARN_BEFORE_MS) {
      await coll.updateOne({ spawnCode: claim.spawnCode }, { $set: { warned: true } });
      warnings.push({ spawn, claim });
    }
  }
  return { warnings, assigned, freed };
}

// --- Formatação das respostas no TS3 (BBCode) ---

export function formatRespawnBoard(board, nowMs = Date.now()) {
  const lines = ['🎯 [b]RESPAWNS — INFERNUM[/b]', ''];
  for (const item of board) {
    if (item.claim) {
      const remaining = formatRemaining(new Date(item.claim.expiresAt).getTime() - nowMs);
      lines.push(item.number + '. 🔴 [b]' + item.name + '[/b] — ' + item.claim.claimedByName + ' • até ' + formatTimeBRT(item.claim.expiresAt) + ' (falta ' + remaining + ')' + formatQueueText(item.claim.queue));
    } else {
      lines.push(item.number + '. 🟢 [b]' + item.name + '[/b] — livre');
    }
  }
  lines.push('');
  lines.push('💡 !resp <nº> pega o respawn por 2h (ou entra na fila) • !resp sair solta o seu');
  return lines.join('\n');
}

// " • fila: 2 (Fulano, Beltrano)" ou "" se não há fila.
function formatQueueText(queue) {
  if (!queue || queue.length === 0) return '';
  const names = queue.slice(0, 2).map((q) => q.name).filter(Boolean);
  const extra = queue.length > names.length ? ' e mais ' + (queue.length - names.length) : '';
  return ' • fila: ' + queue.length + (names.length > 0 ? ' (' + names.join(', ') + extra + ')' : '');
}

export function formatRespawnClaimed(spawn, claim, name) {
  return '✅ [b]' + spawn.name + '[/b] é seu por 2h, ' + name + '!\n⏰ Até ' + formatTimeBRT(claim.expiresAt) + ' • pra renovar, !resp ' + spawn.number + ' de novo.';
}

export function formatRespawnRenewed(spawn, claim, name) {
  return '🔄 [b]' + spawn.name + '[/b] renovado, ' + name + '!\n⏰ Agora até ' + formatTimeBRT(claim.expiresAt) + '.';
}

export function formatRespawnQueued(spawn, claim, position, name) {
  return '⏳ [b]' + spawn.name + '[/b] está com ' + claim.claimedByName + ' até ' + formatTimeBRT(claim.expiresAt) + '.\n' + name + ', você é o nº ' + position + ' na fila — aviso no privado quando chegar sua vez.';
}

export function formatRespawnReleased(spawn, next, byAdmin) {
  let text = '🚪 [b]' + spawn.name + '[/b] liberado' + (byAdmin ? ' (admin)' : '') + '.';
  if (next) text += '\n🎯 ' + next.name + ', sua vez! O respawn é seu por 2h (até ' + formatTimeBRT(next.expiresAt) + ').';
  return text;
}

// --- Canais no TS3 (igual aos bots pagos) ---

// Nome exato dos dois canais. O [cspacer] deixa o nome centralizado
// na árvore do TS3 e ninguém consegue entrar no canal — só clicar
// e ler a descrição. É o mesmo padrão do canal "Level Ups".
export const RESPAWN_LIST_CHANNEL_NAME = '[cspacer]📋 Respawn List';
export const RESPAWN_STATUS_CHANNEL_NAME = '[cspacer]⏳ Respawn';

// Tempo restante curto: "1h23m" ou "45m".
export function formatRemaining(ms) {
  if (!ms || ms <= 0) return '0m';
  const totalMin = Math.floor(ms / 60000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours > 0) return hours + 'h' + String(mins).padStart(2, '0') + 'm';
  return mins + 'm';
}

// Descrição do canal "Respawn List": os spawns com número e código
// + os comandos. É estática (só muda se a lista mudar).
export function formatRespawnListChannelDesc(board) {
  const lines = [
    '[center][b]🎯 RESPAWN LIST — INFERNUM[/b][/center]',
    '[hr]',
    '[b]Comandos (no privado do bot):[/b]',
    '[b]!resp[/b] — quadro com todos os respawns',
    '[b]!resp número[/b] — pegar o respawn por 2h (ou entrar na fila)',
    '[b]!resp sair[/b] — soltar o seu respawn',
    '[hr]',
    '[b]Respawns:[/b]'
  ];
  for (let i = 0; i < RESPAWNS.length; i++) {
    const spawn = RESPAWNS[i];
    const claim = board && board[i] ? board[i].claim : null;
    if (claim) {
      lines.push((i + 1) + '. 🔴 [b]' + spawn.name + '[/b] (' + spawn.code + ') — ' + claim.claimedByName + ' (até ' + formatTimeBRT(claim.expiresAt) + ')');
    } else {
      lines.push((i + 1) + '. 🟢 [b]' + spawn.name + '[/b] (' + spawn.code + ') — livre');
    }
  }
  lines.push('[hr]');
  lines.push('Um respawn por pessoa por vez • quem segura e pede de novo renova por mais 2h');
  return lines.join('\n');
}

// Descrição do canal "Respawn": quem está em qual hunt e quanto
// tempo falta. Atualizada de minuto em minuto pelo verificador.
export function formatRespawnStatusChannelDesc(board, nowMs) {
  const lines = [
    '[center][b]🎯 RESPAWNS — INFERNUM[/b][/center]',
    '[hr]'
  ];
  const occupied = board.filter(b => b.claim);
  if (occupied.length === 0) {
    lines.push('🟢 Todos os ' + board.length + ' respawns livres no momento.');
  } else {
    lines.push('[b]OCUPADOS (' + occupied.length + '):[/b]');
    for (const item of occupied) {
      const remaining = formatRemaining(new Date(item.claim.expiresAt).getTime() - nowMs);
      lines.push('🔴 ' + item.number + '. [b]' + item.name + '[/b]');
      lines.push(item.claim.claimedByName + ' • até ' + formatTimeBRT(item.claim.expiresAt) + ' • falta ' + remaining + formatQueueText(item.claim.queue));
    }
    lines.push('');
    lines.push('🟢 ' + (board.length - occupied.length) + ' de ' + board.length + ' livres');
  }
  lines.push('[hr]');
  lines.push('Atualizado ' + formatTimeBRT(new Date(nowMs)) + ' • !resp <nº> no privado do bot pega o respawn por 2h (ou entra na fila)');
  return lines.join('\n');
}
