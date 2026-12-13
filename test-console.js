import mongoose from 'mongoose';
import TibiaAPI from './src/api/tibia/index.js';

const WORLD_NAME = process.env.WORLD_NAME || 'Infernum I';
const MONGO_URL = process.env.MONGO_URL || 'mongodb://127.0.0.1:27017';
const MONGO_DB_NAME = process.env.MONGO_DB_NAME || 'tsbot_rubinot_db';

const tibiaApi = new TibiaAPI({ worldName: WORLD_NAME });
const knownDeathTimes = new Set();

console.log('\n======================================================');
console.log(`🚀 INICIANDO TESTE EM CONSOLE (RUBINOT BOT)`);
console.log(`🌍 MUNDO ALVO: ${WORLD_NAME}`);
console.log(`🛡️ BANCO DE DADOS ISOLADO: ${MONGO_DB_NAME}`);
console.log('======================================================\n');

async function connectDb() {
  try {
    await mongoose.connect(`${MONGO_URL}/${MONGO_DB_NAME}`, {
      useNewUrlParser: true,
      useUnifiedTopology: true,
    });
    console.log(`✅ [MongoDB] Conectado com sucesso ao banco isolado: ${MONGO_DB_NAME}\n`);
  } catch (err) {
    console.error(`❌ [MongoDB Error] Não foi possível conectar ao banco:`, err.message);
  }
}

async function testWorldOverview() {
  console.log('📡 [1/3] Testando Overview do Mundo & Online List...');
  try {
    const overview = await tibiaApi.getWorldOverview();
    console.log(`   ▸ Nome do Mundo: ${overview.name}`);
    console.log(`   ▸ Tipo PvP: ${overview.pvpType}`);
    console.log(`   ▸ Players Online Agora: ${overview.onlineCount}\n`);
  } catch (err) {
    console.error(`   ❌ Erro ao buscar mundo:`, err.message);
  }
}

async function testCharacterSearch(charName) {
  console.log(`📡 [2/3] Testando busca do personagem '${charName}'...`);
  try {
    const charData = await tibiaApi.getCharacterInformation(charName);
    console.log(`   ▸ Nome: ${charData.info.name}`);
    console.log(`   ▸ Level: ${charData.info.level}`);
    console.log(`   ▸ Vocação: ${charData.info.vocation}`);
    console.log(`   ▸ Mundo: ${charData.info.world}`);
    console.log(`   ▸ Cidade: ${charData.info.residence}\n`);
  } catch (err) {
    console.error(`   ❌ Erro ao buscar char ${charName}:`, err.message);
  }
}

async function monitorDeathsLoop() {
  try {
    const deaths = await tibiaApi.getGlobalDeaths(1);
    
    // Filtra mortes que pertençam ao mundo alvo (Infernum I)
    const worldDeaths = deaths.filter(d => 
      !d.worldName || d.worldName.toLowerCase() === WORLD_NAME.toLowerCase()
    );

    let newDeathsFound = 0;

    worldDeaths.forEach(d => {
      const deathId = `${d.victim}-${d.time}`;
      if (!knownDeathTimes.has(deathId)) {
        knownDeathTimes.add(deathId);
        newDeathsFound++;

        const pvpTag = d.is_player ? '⚔️ [PVP KILL]' : '☠️ [PVE DEATH]';
        const dateStr = new Date(Number(d.time) * 1000).toLocaleTimeString('pt-BR');

        console.log(`------------------------------------------------------`);
        console.log(`${pvpTag} [${dateStr}]`);
        console.log(` 👤 Vítima: ${d.victim} (Level ${d.level})`);
        console.log(` 🗡️ Morto por: ${d.killed_by}`);
        if (d.mostdamage_by && d.mostdamage_by !== d.killed_by) {
          console.log(` 💥 Maior dano: ${d.mostdamage_by}`);
        }
        console.log(`------------------------------------------------------`);
      }
    });

    if (newDeathsFound > 0) {
      console.log(`ℹ️ [${new Date().toLocaleTimeString('pt-BR')}] ${newDeathsFound} nova(s) morte(s) registrada(s) em ${WORLD_NAME}.`);
    }

  } catch (err) {
    console.error(`⚠️ Erro ao checar mortes:`, err.message);
  }
}

async function run() {
  await connectDb();
  await testWorldOverview();
  await testCharacterSearch('Alto Labs');

  console.log('📡 [3/3] Iniciando Monitor de Mortes em Tempo Real no Console (Atualizando a cada 15s)...');
  console.log('💡 Pressione Ctrl + C a qualquer momento para parar.\n');

  await monitorDeathsLoop();
  setInterval(monitorDeathsLoop, 15000);
}

run();
