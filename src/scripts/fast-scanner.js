// Polyfill executado ANTES de qualquer require (evita erro 'File is not defined')
if (typeof globalThis.File === 'undefined') {
  class File extends Blob {
    constructor(fileBits, fileName, options = {}) {
      super(fileBits, options);
      this.name = fileName;
      this.lastModified = options.lastModified || Date.now();
    }
  }
  globalThis.File = File;
}

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const cheerio = require('cheerio');
const mongoose = require('mongoose');

const CharactersModule = require('../api/models/characters.js');
const Characters = CharactersModule.default || CharactersModule;

puppeteer.use(StealthPlugin());

const WORLD = 'Ourobra'; 
const INTERVAL = 10000; // 10 segundos
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/bot';

let lastTrackedOnlineList = new Map();

async function loadTrackedCharacters() {
  try {
    const chars = await Characters.find({ type: { $in: ['friend', 'enemy'] } }).lean();
    const map = new Map();
    let friendCount = 0;
    let enemyCount = 0;

    chars.forEach(c => {
      if (c.type === 'friend') friendCount++;
      if (c.type === 'enemy') enemyCount++;
      map.set(c.characterName.toLowerCase(), {
        originalName: c.characterName,
        type: c.type
      });
    });

    return { map, friendCount, enemyCount };
  } catch (err) {
    console.error('❌ Erro ao buscar lista no banco de dados:', err.message);
    return { map: new Map(), friendCount: 0, enemyCount: 0 };
  }
}

async function scan() {
  console.log(`🚀 Conectando ao Banco de Dados e iniciando Fast Scanner em ${WORLD}...`);

  try {
    await mongoose.connect(MONGO_URI, {
      useNewUrlParser: true,
      useUnifiedTopology: true
    });
    console.log('✅ Conectado ao MongoDB com sucesso!');

    const initialData = await loadTrackedCharacters();
    console.log(`📋 Personagens cadastrados no Banco -> Friends: ${initialData.friendCount} | Enemys: ${initialData.enemyCount}`);

    const browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu'
      ]
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });

    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
    );

    setInterval(async () => {
      try {
        const { map: trackedMap } = await loadTrackedCharacters();

        const targetUrl = `https://www.tibia.com/community/?subtopic=worlds&world=${WORLD}`;

        await page.goto(targetUrl, {
          waitUntil: 'networkidle2',
          timeout: 30000
        });

        // Aguarda a tabela de personagens carregar na página
        await page.waitForSelector('.TableContent', { timeout: 10000 }).catch(() => {});

        const html = await page.content();
        const $ = cheerio.load(html);

        const currentTrackedOnline = new Map();
        let totalWorldOnline = 0;

        $('tr.Odd, tr.Even').each((i, el) => {
          const name = $(el).find('td a').first().text().trim();
          if (name) {
            totalWorldOnline++;
            const lowerName = name.toLowerCase();

            if (trackedMap.has(lowerName)) {
              const info = trackedMap.get(lowerName);
              currentTrackedOnline.set(lowerName, {
                name: info.originalName,
                type: info.type
              });
            }
          }
        });

        if (totalWorldOnline === 0) {
          console.log('⚠️ Nenhum jogador encontrado. Possível checagem do Cloudflare.');
          return;
        }

        // DETECÇÃO DE MUDANÇAS (DIFF)
        if (lastTrackedOnlineList.size >= 0) {
          // LOGINS
          for (let [lowerName, info] of currentTrackedOnline.entries()) {
            if (!lastTrackedOnlineList.has(lowerName)) {
              if (info.type === 'friend') {
                console.log(`🟢 [FRIEND LOGIN] ${info.name} entrou no jogo!`);
              } else if (info.type === 'enemy') {
                console.log(`🔴 [ENEMY LOGIN] ⚠️ ${info.name} (INIMIGO) ENTROU NO JOGO!`);
              }
            }
          }

          // LOGOUTS / MORTES
          for (let [lowerName, info] of lastTrackedOnlineList.entries()) {
            if (!currentTrackedOnline.has(lowerName)) {
              if (info.type === 'friend') {
                console.log(`⚪ [FRIEND LOGOUT] ${info.name} deslogou ou morreu.`);
              } else if (info.type === 'enemy') {
                console.log(`💀 [ENEMY LOGOUT] ${info.name} (INIMIGO) deslogou ou MORREU!`);
              }
            }
          }
        }

        let friendsOnline = 0;
        let enemysOnline = 0;
        currentTrackedOnline.forEach(item => {
          if (item.type === 'friend') friendsOnline++;
          if (item.type === 'enemy') enemysOnline++;
        });

        console.log(
          `📊 [${new Date().toLocaleTimeString('pt-BR')}] ${WORLD} Total: ${totalWorldOnline} online | Friends: ${friendsOnline} | Enemys: ${enemysOnline}`
        );

        lastTrackedOnlineList = currentTrackedOnline;

      } catch (err) {
        console.error('❌ Erro no ciclo de varredura:', err.message);
      }
    }, INTERVAL);

  } catch (error) {
    console.error('❌ Erro de inicialização:', error.message);
  }
}

scan();
