import TibiaAPI from '../tibia';
import Characters from '../models/characters';
import ExpSnapshot from '../models/exp-snapshot';
import momentTimezone from 'moment-timezone';

const { WORLD_NAME } = process.env;
const tibiaAPI = new TibiaAPI({ worldName: WORLD_NAME });

// Cache em memória para consulta rápida na montagem do canal
global.dailyExpCache = {};

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export const collectExpSnapshots = async () => {
  try {
    const today = momentTimezone.tz('America/Sao_Paulo').format('YYYY-MM-DD');

    // Verifica se já coletou hoje
    const alreadyCollected = await ExpSnapshot.findOne({ dateKey: today });
    if (alreadyCollected) {
      console.log(`[EXP TRACKER] Snapshot de ${today} já existe. Pulando coleta.`);
      await buildDailyExpCache(today);
      return;
    }

    console.log('[EXP TRACKER] Iniciando coleta de highscores...');

    // Busca friends e enemies do banco
    const friends = await Characters.find({ type: 'friend', characterName: { $exists: true, $ne: null } });
    const enemies = await Characters.find({ type: 'enemy', characterName: { $exists: true, $ne: null } });

    const monitoredNames = {};
    friends.forEach(c => { monitoredNames[c.characterName.toLowerCase()] = 'friend'; });
    enemies.forEach(c => { monitoredNames[c.characterName.toLowerCase()] = 'enemy'; });

    // Percorre as 20 páginas do highscore
    const snapshots = [];

    for (let page = 1; page <= 20; page++) {
      try {
        const { data } = await tibiaAPI.getHighscores(page);
        const list = data?.highscores?.highscore_list || [];

        for (const entry of list) {
          const nameLower = entry.name.toLowerCase();

          if (monitoredNames[nameLower]) {
            snapshots.push({
              name: entry.name,
              dateKey: today,
              rank: entry.rank,
              level: entry.level,
              experience: entry.value,
              type: monitoredNames[nameLower],
            });
          }
        }

        console.log(`[EXP TRACKER] Página ${page}/20 processada. Encontrados até agora: ${snapshots.length}`);
      } catch (e) {
        console.error(`[EXP TRACKER] Erro na página ${page}:`, e.message || e);
      }

      // Delay entre páginas pra não tomar rate limit
      await delay(1500);
    }

    // Salva no banco
    for (const snap of snapshots) {
      try {
        await ExpSnapshot.findOneAndUpdate(
          { name: snap.name, dateKey: snap.dateKey },
          snap,
          { upsert: true }
        );
      } catch (e) {}
    }

    console.log(`[EXP TRACKER] Coleta finalizada. ${snapshots.length} personagens salvos.`);

    // Gera o cache de diferenças
    await buildDailyExpCache(today);

  } catch (error) {
    console.error('[EXP TRACKER ERROR]', error);
  }
};

const buildDailyExpCache = async (today) => {
  try {
    const yesterday = momentTimezone.tz('America/Sao_Paulo').subtract(1, 'day').format('YYYY-MM-DD');

    const todaySnaps = await ExpSnapshot.find({ dateKey: today });
    const yesterdaySnaps = await ExpSnapshot.find({ dateKey: yesterday });

    const yesterdayMap = {};
    yesterdaySnaps.forEach(s => { yesterdayMap[s.name.toLowerCase()] = s; });

    const cache = {};

    for (const snap of todaySnaps) {
      const prev = yesterdayMap[snap.name.toLowerCase()];

      if (prev) {
        cache[snap.name.toLowerCase()] = {
          expDiff: snap.experience - prev.experience,
          rankDiff: prev.rank - snap.rank, // positivo = subiu no rank
          levelDiff: snap.level - prev.level,
        };
      }
    }

    global.dailyExpCache = cache;
    console.log(`[EXP TRACKER] Cache de exp diária montado. ${Object.keys(cache).length} personagens com dados.`);

  } catch (error) {
    console.error('[EXP TRACKER CACHE ERROR]', error);
  }
};
