// Rubinot tsbot — respawn-checker.js (portado do SPK)
// Verificador de respawn: de minuto em minuto avisa quem está com o
// tempo acabando (15 min antes, por PM) e libera os vencidos — o
// próximo da fila que estiver online no TS assume na hora e recebe
// uma PM. Claims sem fila liberam em silêncio (sem spam).
// Também mantém os dois canais no TS3: "Respawn List" (spawns +
// comandos) e "Respawn" (quem está em qual hunt e quanto tempo
// falta). Os canais são criados sozinhos na primeira vez e a
// descrição só é reescrita quando muda.
// Ligado no init.js, junto com o turbo scanner.

import { checkRespawnClaims, formatRespawnListChannelDesc, formatRespawnStatusChannelDesc, formatTimeBRT, getOnlineTsIds, getRespawnBoard, getRespawnCollection, RESPAWN_LIST_CHANNEL_NAME, RESPAWN_STATUS_CHANNEL_NAME, RESPAWNS } from '../utils/respawns.js';

let respawnCheckerStarted = false;
// Últimas descrições enviadas pros canais — evita reescrever a
// descrição todo minuto quando nada mudou (o canal da lista, por
// exemplo, quase nunca muda).
let lastListDesc = null;
let lastStatusDesc = null;

// Os canais ficam no bloco abaixo do Daily Info (pedido do
// Edson 2026-12-14: Friends/Enemys/Hunted/Neutrals juntos na
// seção RubinOT, o restante abaixo do Daily Info): ... ->
// Imbuiments -> Respawn List -> Respawn -> Last Deaths. Sem
// Imbuiments, cai pro canal de informação anterior que existir.
// A posição é conferida a cada minuto e corrigida se alguém
// arrastar o canal.
const RESPAWN_ANCHOR_NAME_PARTS = ['imbuiment', 'status dos mundos', 'top players', 'bazaar', 'daily info'];

const getChannelCid = (c) => Number(c.cid ?? c.propcache?.cid ?? 0);
const getChannelPid = (c) => Number(c.propcache?.channel_pid ?? 0);
const getChannelOrder = (c) => Number(c.propcache?.channel_order ?? 0);
const getChannelName = (c) => String(c.name || c.propcache?.channel_name || '');
// Nome normalizado — acha o canal com ou sem [cspacer]/ícone
// ("Respawn List" antigo ou "📋 Respawn List" novo), sem duplicar.
const stripSpacer = (n) => String(n || '')
  .replace(/^\[\*?[clr]spacer\d*\]/i, '')
  .replace(/^[^a-z0-9]+/i, '')
  .trim()
  .toLowerCase();

// Permissões dos canais de respawn (modelo fechado): só membro
// (20+) vê o canal — Visitante (10) não vê Respawn — e ninguém
// entra nele (é spacer, só leitura).
async function applyRespawnChannelPerms(teamspeak, cid) {
  try {
    await teamspeak.channelSetPerm(Number(cid), 'i_channel_needed_subscribe_power', 20);
    await teamspeak.channelSetPerm(Number(cid), 'i_channel_needed_join_power', 99);
  } catch (error) {
    console.error(`[RESPAWN] Erro aplicando perms cid=${cid}:`, error.message || error);
  }
}

// Acha o canal pelo nome ou cria (permanente), já no lugar certo:
// logo abaixo do canal com o cid orderAfterCid (0 = sem âncora,
// cria na raiz como antes). Devolve o cid do canal.
async function upsertRespawnChannel(teamspeak, channels, name, description, key, orderAfterCid, parentCid) {
  const last = key === 'list' ? lastListDesc : lastStatusDesc;
  const found = channels.find((c) => stripSpacer(getChannelName(c)) === stripSpacer(name));
  if (found) {
    const editParams = {};
    if (getChannelName(found) !== name) editParams.channel_name = name;
    if (last !== description) editParams.channel_description = description;
    // Posição NÃO mexe aqui: quem manda é o organizador da árvore
    // (rubinot-extras.js). Reposicionar em cada ciclo fazia os
    // canais brigarem e a árvore mudar sozinha (2026-12-14).
    if (Object.keys(editParams).length > 0) {
      await found.edit(editParams);
    }
    if (last !== description) {
      if (key === 'list') lastListDesc = description;
      else lastStatusDesc = description;
    }
    await applyRespawnChannelPerms(teamspeak, getChannelCid(found));
    return getChannelCid(found);
  }
  const created = await teamspeak.channelCreate(name, {
    channel_description: description,
    channel_flag_permanent: 1,
    ...(orderAfterCid ? { cpid: parentCid, channel_order: orderAfterCid } : {}),
  });
  if (key === 'list') lastListDesc = description;
  else lastStatusDesc = description;
  const createdCid = getChannelCid(created);
  if (createdCid) await applyRespawnChannelPerms(teamspeak, createdCid);
  return createdCid;
}

// Atualiza os dois canais com o quadro atual. Não quebra o
// verificador se o TS3 falhar aqui.
export async function updateRespawnChannels(teamspeak) {
  try {
    if (!teamspeak) return;
    const coll = getRespawnCollection();
    // Sem banco, o quadro é a lista inteira livre (nunca um quadro
    // vazio — o total de spawns vem da lista).
    const board = coll
      ? await getRespawnBoard(coll)
      : RESPAWNS.map((s, i) => ({ ...s, number: i + 1, claim: null }));
    const listDesc = formatRespawnListChannelDesc(board);
    const statusDesc = formatRespawnStatusChannelDesc(board, Date.now());
    const channels = await teamspeak.channelList();
    let anchor = null;
    for (const part of RESPAWN_ANCHOR_NAME_PARTS) {
      anchor = channels.find((c) => getChannelName(c).toLowerCase().includes(part));
      if (anchor) break;
    }
    const anchorCid = anchor ? getChannelCid(anchor) : 0;
    const anchorParent = anchor ? getChannelPid(anchor) : 0;
    const listCid = await upsertRespawnChannel(teamspeak, channels, RESPAWN_LIST_CHANNEL_NAME, listDesc, 'list', anchorCid, anchorParent);
    await upsertRespawnChannel(teamspeak, channels, RESPAWN_STATUS_CHANNEL_NAME, statusDesc, 'status', listCid, anchorParent);
  } catch (error) {
    console.error('[RESPAWN CHANNEL ERROR]', error.message || error);
  }
}

export function startRespawnChecker(teamspeak) {
  if (respawnCheckerStarted || !teamspeak) return;
  respawnCheckerStarted = true;

  // Canais já aparecem no primeiro minuto (sem esperar o intervalo).
  updateRespawnChannels(teamspeak);

  setInterval(async () => {
    try {
      const coll = getRespawnCollection();
      if (!coll) return;
      const online = await getOnlineTsIds(teamspeak);
      const result = await checkRespawnClaims(coll, Date.now(), (id) => online.has(id));

      for (const warning of result.warnings) {
        const client = online.get(warning.claim.claimedById);
        if (!client) continue;
        try {
          await client.message(`⏰ Seu respawn [b]${warning.spawn.name}[/b] acaba em 15 min (${formatTimeBRT(warning.claim.expiresAt)}). Pra renovar, !resp ${warning.spawn.number} de novo.`);
        } catch (_) {}
      }

      for (const item of result.assigned) {
        const client = online.get(item.next.id);
        if (!client) continue;
        try {
          await client.message(`🎯 Sua vez no [b]${item.spawn.name}[/b]! O respawn é seu por 2h (até ${formatTimeBRT(item.next.expiresAt)}).`);
        } catch (_) {}
      }

      if (result.freed.length > 0 || result.assigned.length > 0 || result.warnings.length > 0) {
        console.log(`[RESPAWN] ${result.warnings.length} aviso(s), ${result.assigned.length} vez(es) passada(s), ${result.freed.length} liberado(s).`);
      }

      await updateRespawnChannels(teamspeak);
    } catch (error) {
      console.error('[RESPAWN CHECK ERROR]', error.message || error);
    }
  }, 60000);

  console.log('[RESPAWN] Verificador de respawn iniciado (a cada 1 min).');
}
