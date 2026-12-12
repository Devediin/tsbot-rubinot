import mongoose from 'mongoose';
import TibiaAPI from '../tibia';
import { registerSyncGuild, unregisterSyncGuild } from './sync-guild.js';

const { WORLD_NAME } = process.env;

const tibiaAPI = new TibiaAPI({ worldName: WORLD_NAME });

const characterSchema = new mongoose.Schema({
  type: {
    type: String,
  },
  characterName: {
    type: String,
  },
  guildName: {
    type: String,
    default: null,
  },
  isFocus: {
    type: Boolean,
    default: false,
  },
  // Origem do cadastro (ex: 'auto-registro-descricao'). Registros
  // antigos/manuais ficam null — o campo é só auditoria.
  source: {
    type: String,
    default: null,
  },
  // cldbid do cliente TS3 cuja descrição originou o auto-registro.
  sourceTsCldbid: {
    type: Number,
    default: null,
  },
});

const Characters = mongoose.model('Characters', characterSchema, 'characters');

export const removeCharacter = async (character) => (
  new Promise(async (resolve, reject) => {
    try {
      const removed = await Characters.findOneAndDelete(character);

      if (!removed) {
        resolve({ removed: false });
        return;
      }

      resolve({ removed: true });
    } catch (error) {
      reject(error);
    }
  })
);

export const addCharactersByGuildName = async (guildName, type) => (
  new Promise(async (resolve, reject) => {
    try {
      const members = await tibiaAPI.getGuildInformation(guildName);

      const characters = members.map((name) => ({
        characterName: name,
        type,
        guildName,
      }));

      const results = await Promise.all(characters.map(insertCharacter));

      const added = results.filter((result) => result && result.added).length;
      const alreadyExists = results.filter((result) => result && result.alreadyExists).length;

      // Registra a guild no sync horário (registro sync_guilds). Uma guild
      // real que aparece no cadastro de um amigo NUNCA vira alvo do sync
      // por acidente — só entra aqui quem foi adicionado por guild.
      try {
        await registerSyncGuild(guildName, type);
      } catch (_) {}

      resolve({
        added,
        alreadyExists,
        total: characters.length,
      });
    } catch (error) {
      reject(error);
    }
  })
);

export const removeCharactersByGuildName = async (guildName, type) => {
  try {
    const trimmedGuild = (guildName || '').trim();
    if (!trimmedGuild) return { removed: 0, guildName: '' };

    const escapeRegex = (str) => str.replace(/[-[\]{}()*+?%\\^$|#\s]/g, '\\$&');

    // 1. Remove registros diretamente marcados com essa guildName no banco
    const guildRegex = new RegExp(`^${escapeRegex(trimmedGuild)}$`, 'i');
    const deleteByGuildResult = await Characters.deleteMany({
      type,
      guildName: { $regex: guildRegex }
    });

    let removedCount = deleteByGuildResult.deletedCount || 0;

    // 2. Busca a lista de membros no Rubinot e apaga individualmente qualquer integrante
    try {
      const members = await tibiaAPI.getGuildInformation(trimmedGuild);
      if (members && members.length > 0) {
        for (const name of members) {
          const res = await Characters.deleteMany({
            type,
            characterName: { $regex: new RegExp(`^${escapeRegex(String(name))}$`, 'i') }
          });
          removedCount += (res.deletedCount || 0);
        }
      }
    } catch (e) {
      console.error(`[CHARACTERS] Erro buscando membros para remoção da guild '${trimmedGuild}':`, e.message);
    }

    // Tira a guild do sync horário (registro sync_guilds).
    try {
      await unregisterSyncGuild(trimmedGuild, type);
    } catch (_) {}

    return {
      removed: removedCount,
      guildName: trimmedGuild,
    };
  } catch (error) {
    throw error;
  }
};

export const removeCharactersWithoutGuild = async (type = null) => {
  try {
    const query = {
      $or: [
        { guildName: null },
        { guildName: '' },
        { guildName: { $exists: false } },
        { guildName: 'null' },
        { guildName: 'undefined' },
      ],
    };

    if (type) {
      query.type = type;
    }

    const result = await Characters.deleteMany(query);
    return {
      deletedCount: result.deletedCount || 0,
      type: type || 'all',
    };
  } catch (error) {
    console.error('[REMOVE NO GUILD ERROR]:', error);
    throw error;
  }
};

export const syncCharactersByGuildName = async (guildName, type) => {
  try {
    const members = await tibiaAPI.getGuildInformation(guildName);
    const currentMemberNames = new Set(members);

    const dbCharacters = await Characters.find({ type, guildName });

    let removed = 0;
    for (const doc of dbCharacters) {
      if (!currentMemberNames.has(doc.characterName)) {
        await Characters.findOneAndDelete({
          characterName: doc.characterName,
          type,
          guildName,
        });
        removed++;
      }
    }

    const dbNames = new Set(dbCharacters.map(({ characterName }) => characterName));
    let added = 0;
    for (const name of members) {
      if (!dbNames.has(name)) {
        const newChar = new Characters({
          characterName: name,
          type,
          guildName,
        });
        await newChar.save();
        added++;
      }
    }

    return {
      added,
      removed,
      total: members.length,
      currentInDb: members.length - removed + added,
    };
  } catch (error) {
    throw error;
  }
};

export const insertCharacter = async (character) => (
  new Promise(async (resolve, reject) => {
    try {
      const { characterName } = character;

      const query = await Characters.findOne({ characterName });

      if (query) {
        resolve({
          added: false,
          alreadyExists: true,
        });
        return;
      }

      const newCharacter = new Characters(character);

      await newCharacter.save();

      resolve({
        added: true,
        alreadyExists: false,
      });
    } catch (error) {
      reject(error);
    }
  })
);

export default Characters;
