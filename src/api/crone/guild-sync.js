import Characters from '../models/characters.js';
import { sendMassPrivateMessage } from '../../scripts/client.js';
import TibiaAPI from '../tibia/index.js';

const { WORLD_NAME } = process.env;
const tibiaAPI = new TibiaAPI({ worldName: WORLD_NAME });

export const syncGuildsTask = async (teamspeak, guildName, type) => {
  try {
    if (!guildName) return;

    console.log(`[SYNC RUBINOT] Sincronizando guild ${type.toUpperCase()}: ${guildName}...`);

    const apiMembers = await tibiaAPI.getGuildInformation(guildName);

    // TRAVA 1: Se API retornar vazio, aborta para não apagar o banco
    if (!apiMembers || apiMembers.length === 0) {
      console.log(`[SYNC RUBINOT] ${guildName} retornou sem membros da API. Abortando sincronização por segurança.`);
      return;
    }

    const dbMembers = await Characters.find({ 
      type: type, 
      guildName: guildName, 
      characterName: { $exists: true, $ne: null } 
    });
    const dbNames = dbMembers.map(c => c.characterName);

    const joined = apiMembers.filter(name => name && !dbNames.includes(name));
    const left = dbNames.filter(name => name && !apiMembers.includes(name));

    // TRAVA 2: Se mais de 50% da guild "saiu", aborta por segurança
    const totalInDb = dbNames.length;
    if (totalInDb > 0 && left.length > totalInDb * 0.5) {
      console.log(`[SYNC RUBINOT] ${guildName}: muitas saídas detectadas (${left.length}/${totalInDb}). Possível instabilidade na API. Abortando.`);
      return;
    }

    const emoji = type === 'friend' ? '🟢' : '🔴';
    const typeLabel = type === 'friend' ? 'FRIEND' : 'ENEMY';

    // TRATAR ENTRADAS E RENAMES
    for (const name of joined) {
      if (!name) continue;

      let isRename = false;
      let oldName = null;

      try {
        const info = await tibiaAPI.getCharacterInformation(name);
        const former = info.info?.former_names || [];
        oldName = left.find(lName => former.includes(lName));

        if (oldName) {
          isRename = true;
          await Characters.deleteOne({ characterName: oldName });
          const idx = left.indexOf(oldName);
          if (idx > -1) left.splice(idx, 1);
        }
      } catch (e) {}

      // GRAVAÇÃO NO BANCO ISOLADO DO RUBINOT
      const exists = await Characters.findOne({ characterName: name, type: type });
      if (!exists) {
        await Characters.create({ characterName: name, type: type, guildName: guildName });
      }

      // NOTIFICAÇÃO NO TEAMSPEAK (Se o TS3 estiver ativo)
      if (teamspeak) {
        if (isRename) {
          await sendMassPrivateMessage(teamspeak, 
`${emoji} [b]GUILD ${typeLabel} - RENAME (RUBINOT)[/b]
[b]${name}[/b]
Antigo: [b]${oldName}[/b]
Guild: ${guildName}`
          );
        } else {
          await sendMassPrivateMessage(teamspeak, `${emoji} [b]GUILD ${typeLabel}:[/b] ${name} ENTROU na guild ${guildName}.`);
        }
      }

      console.log(`[SYNC RUBINOT] ${emoji} + Entrou: ${name} (${guildName})`);
    }

    // TRATAR SAÍDAS
    for (const name of left) {
      if (!name) continue;
      await Characters.deleteOne({ characterName: name, type: type });
      if (teamspeak) {
        await sendMassPrivateMessage(teamspeak, `${emoji} [b]GUILD ${typeLabel}:[/b] ${name} SAIU da guild ${guildName}.`);
      }
      console.log(`[SYNC RUBINOT] ${emoji} - Saiu: ${name} (${guildName})`);
    }

    console.log(`[SYNC RUBINOT] Guild ${guildName} concluída. (+${joined.length} entrou, -${left.length} saiu)`);

  } catch (error) {
    console.error(`[SYNC ERROR RUBINOT] ${guildName}:`, error.message);
  }
};
