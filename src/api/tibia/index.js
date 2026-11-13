import moment from 'moment';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { reportError, reportSuccess } from '../../utils/apiHealth.js';

puppeteer.use(StealthPlugin());

const RUBINOT_BASE_URL = 'https://rubinot.com.br';
const RECENT_DEATH_WINDOW_MINUTES = 30;

let browserInstance = null;
let activePage = null;

// Fila Mutex para garantir que apenas uma requisição acesse a página por vez
let pageLock = Promise.resolve();

function withPageLock(fn) {
  const result = pageLock.then(() => fn());
  pageLock = result.catch(() => {});
  return result;
}

let onlineCache = {
  timestamp: 0,
  players: []
};

async function getStealthPage() {
  if (browserInstance && activePage && !activePage.isClosed()) {
    return activePage;
  }

  if (browserInstance) {
    try { await browserInstance.close(); } catch (e) {}
  }

  browserInstance = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  activePage = await browserInstance.newPage();
  await activePage.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );

  await activePage.goto(RUBINOT_BASE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  return activePage;
}

export default class TibiaAPI {
  constructor({ worldName } = {}) {
    this.worldName = worldName || process.env.WORLD_NAME || 'Infernum I';
  }

  async requestApi(endpoint) {
    return withPageLock(async () => {
      try {
        const page = await getStealthPage();

        const result = await page.evaluate((targetPath) => {
          return fetch(targetPath)
            .then(function (res) {
              return res.text().then(function (text) {
                return { status: res.status, text: text };
              });
            })
            .catch(function (err) {
              return { error: err.message };
            });
        }, endpoint);

        if (result.error || result.status !== 200) {
          reportError();
          throw new Error(`API Rubinot retornou status HTTP ${result.status || 'ERROR'}`);
        }

        reportSuccess();
        return JSON.parse(result.text);

      } catch (error) {
        reportError();
        throw error;
      }
    });
  }

  /* -------------------------------------
     PLAYERS ONLINE (EXCLUSIVO DO SEU MUNDO)
     ------------------------------------- */
  async getWorldOnline() {
    return withPageLock(async () => {
      const now = Date.now();

      if (onlineCache.players.length > 0 && (now - onlineCache.timestamp) < 30000) {
        return onlineCache.players;
      }

      try {
        const page = await getStealthPage();
        const worldUrl = `${RUBINOT_BASE_URL}/worlds/${encodeURIComponent(this.worldName)}`;

        await page.goto(worldUrl, { waitUntil: 'networkidle0', timeout: 30000 });

        const players = await page.evaluate((targetWorld) => {
          const rows = Array.from(document.querySelectorAll('table tbody tr, tr'));
          const onlineList = [];

          for (const row of rows) {
            const cells = Array.from(row.querySelectorAll('td'));
            if (cells.length >= 3) {
              const name = cells[0]?.innerText?.trim();
              const levelStr = cells[1]?.innerText?.trim() || '0';
              const vocation = cells[2]?.innerText?.trim();

              const level = parseInt(levelStr.replace(/\D/g, ''), 10);

              if (name && !isNaN(level) && level > 0 && vocation) {
                onlineList.push({
                  name,
                  level,
                  vocation,
                  world: targetWorld
                });
              }
            }
          }

          return onlineList;
        }, this.worldName);

        if (players.length > 0) {
          onlineCache = {
            timestamp: now,
            players
          };
          console.log(`[RUBINOT API] ${players.length} jogadores online capturados em ${this.worldName}`);
          reportSuccess();
        }

        return onlineCache.players;

      } catch (error) {
        console.error(`[RUBINOT API ERROR] getWorldOnline (${this.worldName}):`, error.message);
        reportError();
        return onlineCache.players;
      }
    });
  }

  /* -------------------------------------
     HIGHSCORES / RANKING
     ------------------------------------- */
  async getHighscores(page = 1) {
    try {
      const data = await this.requestApi(`/api/highscores?page=${page}`);
      const players = data.players || [];

      return {
        data: {
          highscores: {
            highscore_list: players.map((p, idx) => ({
              rank: p.rank || (idx + 1 + (page - 1) * 50),
              name: p.name,
              vocation: p.vocation,
              world: p.worldName || this.worldName,
              level: p.level,
              value: Number(p.value || p.experience || 0)
            }))
          }
        }
      };
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getHighscores (Página ${page}):`, error.message);
      return { data: { highscores: { highscore_list: [] } } };
    }
  }

  /* -------------------------------------
     BUSCA DE PERSONAGEM
     ------------------------------------- */
  async getCharacterInformation(characterName) {
    try {
      const encodedName = encodeURIComponent(characterName);
      const data = await this.requestApi(`/api/characters/search?name=${encodedName}`);
      
      const player = data.player || {};
      let recentDeaths = [];

      try {
        const deathsData = await this.requestApi('/api/deaths?page=1');
        const allDeaths = deathsData.deaths || [];

        recentDeaths = allDeaths
          .filter(d => d.victim && d.victim.toLowerCase() === characterName.toLowerCase())
          .map(d => {
            const timeMoment = d.time ? moment.unix(Number(d.time)) : moment();
            return {
              time: timeMoment.toISOString(),
              level: d.level,
              killed_by: [{ name: d.killed_by, player: Boolean(d.is_player) }],
              mostdamage_by: d.mostdamage_by ? [{ name: d.mostdamage_by, player: Boolean(d.mostdamage_is_player) }] : [],
              unjustified: false
            };
          })
          .filter(d => moment().diff(moment(d.time), 'minutes') <= RECENT_DEATH_WINDOW_MINUTES);
      } catch (err) {
        // Ignora erros secundarios
      }

      return {
        info: {
          name: player.name || characterName,
          level: player.level || 0,
          vocation: player.vocation || 'None',
          world: player.world || this.worldName,
          residence: player.residence || '',
          sex: player.sex || '',
          last_login: player.lastlogin ? moment.unix(Number(player.lastlogin)).toISOString() : null,
          guild: player.guild || null,
          status: 'offline',
        },
        kills: recentDeaths,
        characters: [],
      };
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getCharacterInformation (${characterName}):`, error.message);
      throw error;
    }
  }

  /* -------------------------------------
     INFORMAÇÕES DE GUILD (API + DOM SCRAPING MULTI-ROTA)
     ------------------------------------- */
  async getGuildInformation(guildName) {
    const trimmedGuild = (guildName || '').trim();
    if (!trimmedGuild) return [];

    console.log(`[RUBINOT API] Buscando informações da guilda: '${trimmedGuild}'...`);

    // 1. Tentar via endpoints de API do Rubinot
    try {
      const allGuildsData = await this.requestApi('/api/guilds');
      const guildsList = Array.isArray(allGuildsData)
        ? allGuildsData
        : (allGuildsData.guilds || []);

      const foundGuild = guildsList.find(
        g => g.name && g.name.toLowerCase() === trimmedGuild.toLowerCase()
      );

      if (foundGuild) {
        // Se a guild tem membros inline
        let rawMembers = foundGuild.members || foundGuild.characters || [];
        
        // Se a lista de membros veio vazia mas a guilda tem ID ou Slug, busca os detalhes
        if (rawMembers.length === 0 && (foundGuild.id || foundGuild.slug)) {
          const guildIdOrSlug = foundGuild.id || foundGuild.slug;
          try {
            const detailData = await this.requestApi(`/api/guilds/${guildIdOrSlug}`);
            rawMembers = detailData.members || detailData.characters || detailData.guild?.members || [];
          } catch (e) {
            // Segue para fallback
          }
        }

        if (rawMembers.length > 0) {
          const parsed = rawMembers
            .map(m => (typeof m === 'string' ? m : (m.name || m.characterName)))
            .filter(Boolean);
          if (parsed.length > 0) {
            console.log(`[RUBINOT API] Guild '${trimmedGuild}' encontrada via API Rubinot: ${parsed.length} membros.`);
            return parsed;
          }
        }
      }
    } catch (e) {
      // Ignora e vai para o fallback de navegacao DOM
    }

    // 2. Fallback: Navegação e Raspagem DOM via Puppeteer
    return withPageLock(async () => {
      try {
        const page = await getStealthPage();
        
        // Tenta diferentes formatos de URL de Guilda comuns em AACs
        const possibleUrls = [
          `${RUBINOT_BASE_URL}/guilds/${encodeURIComponent(trimmedGuild)}`,
          `${RUBINOT_BASE_URL}/guild/${encodeURIComponent(trimmedGuild)}`,
          `${RUBINOT_BASE_URL}/community/guilds/${encodeURIComponent(trimmedGuild)}`
        ];

        let scrapedMembers = [];

        for (const targetUrl of possibleUrls) {
          try {
            await page.goto(targetUrl, { waitUntil: 'networkidle0', timeout: 20000 });

            scrapedMembers = await page.evaluate(() => {
              const memberSet = new Set();

              // Busca links para personagens (suporta /character/, /characters/, etc.)
              const charLinks = Array.from(document.querySelectorAll('a[href*="character"]'));
              for (const a of charLinks) {
                const href = a.getAttribute('href') || '';
                const name = a.innerText?.trim();
                if (
                  name &&
                  name.length >= 2 &&
                  !name.toLowerCase().includes('search') &&
                  !href.toLowerCase().includes('search')
                ) {
                  memberSet.add(name);
                }
              }

              // Se não encontrou por links, busca nas tabelas da página
              if (memberSet.size === 0) {
                const rows = Array.from(document.querySelectorAll('table tbody tr, tr'));
                for (const row of rows) {
                  const cells = Array.from(row.querySelectorAll('td'));
                  if (cells.length >= 2) {
                    for (const cell of cells) {
                      const text = cell.innerText?.trim();
                      const aLink = cell.querySelector('a');
                      const charName = aLink ? aLink.innerText?.trim() : text;
                      const ignoredWords = ['rank', 'name', 'level', 'vocation', 'status', 'joined', 'nick', 'title', 'leader', 'vice', 'member'];
                      if (
                        charName &&
                        charName.length >= 3 &&
                        !/^\d+$/.test(charName) &&
                        !ignoredWords.includes(charName.toLowerCase())
                      ) {
                        memberSet.add(charName);
                        break;
                      }
                    }
                  }
                }
              }

              return Array.from(memberSet);
            });

            if (scrapedMembers.length > 0) {
              console.log(`[RUBINOT API] Guild '${trimmedGuild}' raspada via DOM em (${targetUrl}): ${scrapedMembers.length} membros.`);
              break;
            }
          } catch (urlErr) {
            // Tenta a proxima URL
          }
        }

        return scrapedMembers;

      } catch (error) {
        console.error(`[RUBINOT API ERROR] getGuildInformation (${trimmedGuild}):`, error.message);
        return [];
      }
    });
  }

  async getWorldOverview() {
    try {
      const data = await this.requestApi('/api/worlds');
      const worlds = data.worlds || [];
      
      const currentWorld = worlds.find(
        w => w.name && w.name.toLowerCase() === this.worldName.toLowerCase()
      ) || worlds[0] || {};

      return {
        name: currentWorld.name || this.worldName,
        onlineCount: currentWorld.playersOnline || 0,
        onlinePlayers: [],
        pvpType: currentWorld.pvpTypeLabel || currentWorld.pvpType || 'Open PvP',
        worldType: currentWorld.worldType || 'yellow',
        creationDate: currentWorld.creationDate ? moment.unix(Number(currentWorld.creationDate)).format('YYYY-MM-DD') : null,
        locked: Boolean(currentWorld.locked)
      };
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getWorldOverview (${this.worldName}):`, error.message);
      throw error;
    }
  }

  /* -------------------------------------
     MORTES EM TEMPO REAL
     ------------------------------------- */
  async getGlobalDeaths(page = 1) {
    try {
      const data = await this.requestApi(`/api/deaths?page=${page}`);
      return data.deaths || [];
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getGlobalDeaths:`, error.message);
      return [];
    }
  }
}
