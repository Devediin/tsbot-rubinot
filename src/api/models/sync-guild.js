// Guilds configuradas para o sync horário (o "GUILDFRIEND" / "GUILDENEMY").
// É ESTA coleção que diz quais guilds o sync re-sincroniza — e não mais
// o guildName dos personagens.
//
// Por quê: guildName no cadastro do char tinha dois sentidos (a guild
// pela qual o char entrou no monitoramento E a guild real do char, que
// o backfill do turbo passou a escrever). Em 2026-12-07 o backfill
// escreveu "Bombro" em guildName e o sync tratou Bombro como guild
// amiga configurada, adicionando ~25 membros como friends — duas vezes.
// Com o registro separado, uma guild real que aparece no cadastro de
// um amigo NUNCA vira alvo do sync: só entra aqui quem foi adicionado
// pelo comando de adicionar por guild (!addFriendsByGuild /
// !addEnemysByGuild) e só sai daqui pelo comando de remover por guild.
import mongoose from 'mongoose';

const syncGuildSchema = new mongoose.Schema({
  guildName: {
    type: String,
    required: true,
    trim: true,
  },
  type: {
    type: String,
    required: true,
    enum: ['friend', 'enemy'],
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

syncGuildSchema.index({ guildName: 1, type: 1 }, { unique: true });

const SyncGuild = mongoose.model('SyncGuild', syncGuildSchema, 'sync_guilds');

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').trim();

// Registra a guild como sincronizável (chamado pelo adicionar por guild).
// Idempotente: rodar de novo não duplica.
export const registerSyncGuild = async (guildName, type) => (
  new Promise(async (resolve, reject) => {
    try {
      const name = String(guildName || '').trim();
      if (!name || (type !== 'friend' && type !== 'enemy')) {
        resolve(null);
        return;
      }
      const existing = await SyncGuild.findOne({
        type,
        guildName: { $regex: '^' + escapeRegex(name) + '$', $options: 'i' },
      });
      if (existing) {
        resolve(existing);
        return;
      }
      const created = await SyncGuild.create({ guildName: name, type });
      resolve(created);
    } catch (error) {
      reject(error);
    }
  })
);

// Tira a guild do sync (chamado pelo remover por guild).
export const unregisterSyncGuild = async (guildName, type) => (
  new Promise(async (resolve, reject) => {
    try {
      const name = String(guildName || '').trim();
      if (!name || (type !== 'friend' && type !== 'enemy')) {
        resolve(0);
        return;
      }
      const result = await SyncGuild.deleteOne({
        type,
        guildName: { $regex: '^' + escapeRegex(name) + '$', $options: 'i' },
      });
      resolve(result.deletedCount || 0);
    } catch (error) {
      reject(error);
    }
  })
);

// Nomes das guilds configuradas de um tipo, na ordem em que foram
// registradas. É só isso que o sync horário lê.
export const getSyncGuilds = async (type) => (
  new Promise(async (resolve, reject) => {
    try {
      const docs = await SyncGuild.find({ type }).sort({ createdAt: 1 }).lean();
      resolve((docs || []).map((d) => d.guildName).filter(Boolean));
    } catch (error) {
      reject(error);
    }
  })
);

export default SyncGuild;
