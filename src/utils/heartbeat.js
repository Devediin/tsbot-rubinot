// Heartbeat (sinal de vida) do bot Rubinot — versão mínima.
//
// O bot grava um "sinal" no Mongo a cada 1 min (coleção `heartbeats`,
// banco tsbot_rubinot_db): { service: 'tsbot-rubinot', lastBeat,
// startedAt, starts }. O contador `starts` mostra quantas vezes o
// bot reiniciou; o `startedAt` mostra quando foi o último boot.
//
// NÃO há alerta aqui de propósito: um bot caído não consegue se
// alertar sozinho. O alerta precisa de um observador externo — o
// bot SPK pode ser atualizado depois pra vigiar o sinal do
// 'tsbot-rubinot' e avisar os admins quando ele sumir (igual ele já
// faz com o bot do WhatsApp).
//
// Ligado no init.js (não precisa de teamspeak).
import mongoose from 'mongoose';

const HEARTBEAT_INTERVAL_MS = 60000;
const SERVICE_NAME = 'tsbot-rubinot';

let started = false;

function getHeartbeatsCollection() {
  if (!mongoose.connection || mongoose.connection.readyState !== 1) {
    return null;
  }
  return mongoose.connection.db.collection('heartbeats');
}

export function startHeartbeat() {
  if (started) {
    return;
  }
  started = true;
  console.log('[HEARTBEAT] Sinal de vida iniciado (a cada 1 min, service: ' + SERVICE_NAME + ').');

  // Marca o boot (hora + contador) pra mostrar quantas vezes reiniciou.
  try {
    const coll = getHeartbeatsCollection();
    if (coll) {
      coll.updateOne(
        { service: SERVICE_NAME },
        { $set: { startedAt: new Date() }, $inc: { starts: 1 } },
        { upsert: true }
      ).catch(() => {});
    }
  } catch (_) {}

  setInterval(async () => {
    const coll = getHeartbeatsCollection();
    if (!coll) {
      return;
    }
    try {
      await coll.updateOne(
        { service: SERVICE_NAME },
        { $set: { service: SERVICE_NAME, lastBeat: new Date() } },
        { upsert: true }
      );
    } catch (_) {}
  }, HEARTBEAT_INTERVAL_MS);
}
