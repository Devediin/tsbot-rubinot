import moment from 'moment';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { reportError, reportSuccess } from '../../utils/apiHealth.js';

puppeteer.use(StealthPlugin());

const RUBINOT_BASE_URL = 'https://rubinot.com.br';
const RECENT_DEATH_WINDOW_MINUTES = 30;

let browserInstance = null;
let activePage = null;
let isInitializing = false;

// Garante que o navegador seja iniciado e mantido em uma página estável
async function getStealthPage() {
  if (browserInstance && activePage && !activePage.isClosed()) {
    return activePage;
  }

  if (isInitializing) {
    while (isInitializing) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (activePage && !activePage.isClosed()) return activePage;
  }

  isInitializing = true;
  try {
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

    await activePage.goto(RUBINOT_BASE_URL, { waitUntil: 'networkidle2', timeout: 30000 });
  } catch (err) {
    console.error('[RUBINOT BROWSER INIT ERROR]', err.message);
  } finally {
    isInitializing = false;
  }

  return activePage;
}

export default class TibiaAPI {
  constructor({ worldName } = {}) {
    this.worldName = worldName || process.env.WORLD_NAME || 'Infernum I';
  }

  // Executa requisições via fetch interno SEM NUNCA usar page.goto()
  async fetchInternal(path) {
    try {
      const page = await getStealthPage();
      if (!page) throw new Error('Não foi possível obter a página do Puppeteer.');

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
      }, path);

      if (result.error || !result.status || result.status !== 200) {
        reportError();
        throw new Error(`HTTP ${result.status || 'ERROR'} ao buscar ${path}`);
      }

      reportSuccess();
      return result.text;
    } catch (error) {
      reportError();
      throw error;
    }
  }

  async requestApi(endpoint) {
    const rawText = await this.fetchInternal(endpoint);
    try {
      return JSON.parse(rawText);
    } catch (e) {
      throw new Error(`Resposta inválida da API Rubinot em ${endpoint}`);
    }
  }

  /* -------------------------------------
     PLAYERS ONLINE (EXCLUSIVO DO SEU MUNDO)
     ------------------------------------- */
  async getWorldOnline() {
    try {
      const worldPath = `/worlds/${encodeURIComponent(this.worldName)}`;
      const htmlText = await this.fetchInternal(worldPath);

      let players = [];

      // 1. Tenta extrair do objeto __NEXT_DATA__
      const nextDataMatch = htmlText.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s);
      if (nextDataMatch && nextDataMatch[1]) {
        try {
          const nextData = JSON.parse(nextDataMatch[1]);
          const pageProps = nextData?.props?.pageProps || {};
          const rawList = pageProps.world?.onlinePlayers || pageProps.onlinePlayers || pageProps.players || pageProps.online_players || [];

          if (Array.isArray(rawList) && rawList.length > 0) {
            players = rawList.map(p => ({
              name: p.name || p.characterName,
              level: Number(p.level || 0),
              vocation: p.vocation || 'None',
              world: this.worldName
            }));
          }
        } catch (e) {}
      }

      // 2. Se o __NEXT_DATA__ não tiver o array, faz a extração das linhas da tabela HTML
      if (!players.length) {
        const rowRegex = /<tr[^>]*>[\s\S]*?<a[^>]*href="\/characters\/search\?name=[^"]*"[^>]*>([^<]+)<\/a>[\s\S]*?<td[^>]*>(\d+)<\/td>[\s\S]*?<td[^>]*>([^<]+)<\/td>/gi;
        let match;

        while ((match = rowRegex.exec(htmlText)) !== null) {
          const name = match[1]?.trim();
          const level = parseInt(match[2]?.trim() || '0', 10);
          const vocation = match[3]?.trim() || 'None';

          if (name && !isNaN(level)) {
            players.push({
              name,
              level,
              vocation,
              world: this.worldName
            });
          }
        }
      }

      return players;

    } catch (error) {
      console.error(`[RUBINOT API ERROR] getWorldOnline (${this.worldName}):`, error.message);
      return [];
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
        // Ignora erros secundários em mortes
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
