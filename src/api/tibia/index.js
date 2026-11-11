import moment from 'moment';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { reportError, reportSuccess } from '../../utils/apiHealth.js';

puppeteer.use(StealthPlugin());

const RUBINOT_BASE_URL = 'https://rubinot.com.br';
const RECENT_DEATH_WINDOW_MINUTES = 30;

let browserInstance = null;
let activePage = null;

async function getStealthPage() {
  if (browserInstance && activePage && !activePage.isClosed()) {
    return activePage;
  }

  browserInstance = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  activePage = await browserInstance.newPage();
  await activePage.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );

  await activePage.goto(RUBINOT_BASE_URL, { waitUntil: 'networkidle2' });
  return activePage;
}

export default class TibiaAPI {
  constructor({ worldName } = {}) {
    this.worldName = worldName || process.env.WORLD_NAME || 'Infernum I';
  }

  async requestApi(endpoint) {
    try {
      const page = await getStealthPage();

      const result = await page.evaluate((path) => {
        return fetch(path)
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
        if (result.status === 403 || result.status === 401) {
          if (activePage) await activePage.goto(RUBINOT_BASE_URL, { waitUntil: 'networkidle2' });
        }
        reportError();
        throw new Error(`API Rubinot retornou status HTTP ${result.status || 'ERROR'}`);
      }

      reportSuccess();
      return JSON.parse(result.text);

    } catch (error) {
      reportError();
      throw error;
    }
  }

  /* -------------------------------------
     PLAYERS ONLINE (FILTRADO POR MUNDO)
     ------------------------------------- */
  async getWorldOnline() {
    try {
      const page = await getStealthPage();
      const worldUrl = `${RUBINOT_BASE_URL}/worlds/${encodeURIComponent(this.worldName)}`;

      // Navega até a página específica do mundo do .env (ex: Infernum I)
      await page.goto(worldUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

      // Extrai os dados dos jogadores online do estado do Next.js
      const onlinePlayers = await page.evaluate((targetWorld) => {
        let players = [];

        // 1. Tenta extrair do __NEXT_DATA__
        const nextDataEl = document.getElementById('__NEXT_DATA__');
        if (nextDataEl) {
          try {
            const parsed = JSON.parse(nextDataEl.textContent);
            const pageProps = parsed?.props?.pageProps || {};
            const rawList = pageProps.world?.onlinePlayers || pageProps.onlinePlayers || pageProps.players || [];

            if (Array.isArray(rawList)) {
              players = rawList.map(p => ({
                name: p.name || p.characterName,
                level: Number(p.level || 0),
                vocation: p.vocation || 'None',
                world: p.world || targetWorld
              }));
            }
          } catch (e) {}
        }

        // 2. Se não achou no __NEXT_DATA__, faz scraping da tabela do HTML
        if (!players.length) {
          const rows = document.querySelectorAll('table tbody tr');
          rows.forEach(row => {
            const cols = row.querySelectorAll('td');
            if (cols.length >= 2) {
              const name = cols[0]?.textContent?.trim();
              const level = parseInt(cols[1]?.textContent?.trim() || '0', 10);
              const vocation = cols[2]?.textContent?.trim() || 'None';

              if (name && !isNaN(level)) {
                players.push({
                  name,
                  level,
                  vocation,
                  world: targetWorld
                });
              }
            }
          });
        }

        return players;
      }, this.worldName);

      // Garante filtragem RÍGIDA pelo mundo do .env
      const filtered = onlinePlayers.filter(
        p => p && p.name && String(p.world || this.worldName).toLowerCase() === this.worldName.toLowerCase()
      );

      reportSuccess();
      return filtered;

    } catch (error) {
      console.error(`[RUBINOT API ERROR] getWorldOnline (${this.worldName}):`, error.message);
      reportError();
      return [];
    }
  }

  /* -------------------------------------
     INFORMATIVO E BUSCA DE PERSONAGEM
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
        // Falha silenciosa de mortes para não travar a busca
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
