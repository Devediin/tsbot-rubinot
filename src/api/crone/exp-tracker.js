import TibiaAPI from '../tibia';
import Characters from '../models/characters';
import ExpSnapshot from '../models/exp-snapshot';
import momentTimezone from 'moment-timezone';

const { WORLD_NAME } = process.env;
const tibiaAPI = new TibiaAPI({ worldName: WORLD_NAME || 'Infernum I' });

// Cache em memória para consulta rápida na montagem das descrições dos canais
global.dailyExpCache = {};

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export const collectExpSnapshots = async () => {
  try {
    const today = momentTimezone.tz('America/Sao_Paulo').format('YYYY-MM-DD');

    console.log(`[EXP TRACKER RUBINOT] Verificando snapshot de experiência para: ${today}`);

    // Busca amigos e inimigos cadastrados no banco do Rubinot
    const friends = await Characters.find({ type: 'friend', characterName: { $exists: true, $ne: null } });
    const enemies = await Characters.find({ type: 'enemy', characterName: { $exists: true, $ne: null } });

    const monitoredNames = {};
    friends.forEach(c => { if (c.characterName) monitoredNames[c.characterName.toLowerCase()] = 'friend'; });
    enemies.forEach(c => { if (c.characterName) monitoredNames[c.characterName.toLowerCase()] = 'enemy'; });

    const monitoredCount = Object.keys(monitoredNames).length;
    if (monitoredCount === 0) {
      console.log('[EXP TRACKER RUBINOT] Nenhum personagem monitorado cadastrado.');
      await buildDailyExpCache(today);
      return;
    }

    console.log(`[EXP TRACKER RUBINOT] Monitorando ${monitoredCount} personagens. Coletando ranking de EXP...`);

    const snapshots = [];

    // Coleta até 15 páginas do ranking do Rubinot
    for (let page = 1; page <= 15; page++) {
      try {
        const response = await tibiaAPI.getHighscores(page);
        const list = response?.data?.highscores?.highscore_list || response?.data?.highscores?.highscores_list || [];

        if (!list || list.length === 0) break;

        for (const entry of list) {
          if (!entry || !entry.name) continue;

          const nameLower = entry.name.toLowerCase();

          if (monitoredNames[nameLower]) {
            snapshots.push({
              name: entry.name,
              dateKey: today,
              rank: Number(entry.rank || 0),
              level: Number(entry.level || 0),
              experience: Number(entry.value || entry.experience || 0),
              type: monitoredNames[nameLower],
            });
          }
        }
      } catch (e) {
        console.error(`[EXP TRACKER RUBINOT] Erro na página ${page}:`, e.message || e);
      }

      await delay(800);
    }

    // Salva ou atualiza os snapshots no banco MongoDB do Rubinot
    for (const snap of snapshots) {
      try {
        await ExpSnapshot.findOneAndUpdate(
          { name: snap.name, dateKey: snap.dateKey },
          snap,
          { upsert: true, new: true }
        );
      } catch (e) {
        console.error(`[EXP TRACKER RUBINOT] Erro salvando snapshot (${snap.name}):`, e.message);
      }
    }

    console.log(`[EXP TRACKER RUBINOT] Coleta finalizada. ${snapshots.length} personagens salvos.`);

    await buildDailyExpCache(today);

  } catch (error) {
    console.error('[EXP TRACKER RUBINOT ERROR]', error.message || error);
  }
};

export const buildDailyExpCache = async (todayStr) => {
  try {
    const today = todayStr || momentTimezone.tz('America/Sao_Paulo').format('YYYY-MM-DD');
    const yesterday = momentTimezone.tz('America/Sao_Paulo').subtract(1, 'day').format('YYYY-MM-DD');

    const todaySnaps = await ExpSnapshot.find({ dateKey: today });
    const yesterdaySnaps = await ExpSnapshot.find({ dateKey: yesterday });

    const yesterdayMap = {};
    yesterdaySnaps.forEach(s => { if (s.name) yesterdayMap[s.name.toLowerCase()] = s; });

    const cache = {};

    for (const snap of todaySnaps) {
      if (!snap.name) continue;
      const key = snap.name.toLowerCase();
      const prev = yesterdayMap[key];

      if (prev && prev.experience > 0) {
        cache[key] = {
          expDiff: Number(snap.experience) - Number(prev.experience),
          rankDiff: Number(prev.rank) - Number(snap.rank),
          levelDiff: Number(snap.level) - Number(prev.level),
        };
      } else {
        cache[key] = {
          expDiff: 0,
          rankDiff: 0,
          levelDiff: 0,
        };
      }
    }

    global.dailyExpCache = cache;
    console.log(`[EXP TRACKER RUBINOT] Cache de EXP montado com sucesso! (${Object.keys(cache).length} registros)`);

  } catch (error) {
    console.error('[EXP TRACKER CACHE ERROR]', error.message || error);
  }
};
