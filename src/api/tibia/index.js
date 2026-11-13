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
     INFORMAÇÕES DE GUILD
     ------------------------------------- */
  async getGuildInformation(guildName) {
    try {
      const data = await this.requestApi('/api/guilds');
      const guildsList = data.guilds || [];
      
      const targetGuild = guildsList.find(
        g => g.name && g.name.toLowerCase() === guildName.toLowerCase()
      );

      const members = targetGuild?.members || targetGuild?.characters || [];
      return members.map(m => (typeof m === 'string' ? m : m.name)).filter(Boolean);
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getGuildInformation (${guildName}):`, error.message);
      return [];
    }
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
