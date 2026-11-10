import moment from 'moment';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { reportError, reportSuccess } from '../../utils/apiHealth.js';

puppeteer.use(StealthPlugin());

const RUBINOT_BASE_URL = 'https://rubinot.com.br';
const RECENT_DEATH_WINDOW_MINUTES = 30;

// Singleton do Navegador Stealth para alta performance (não abre um Chrome novo a cada chamada)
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

  // Navega até a home para obter os cookies de autorização do Cloudflare
  await activePage.goto(RUBINOT_BASE_URL, { waitUntil: 'networkidle2' });
  return activePage;
}

export default class TibiaAPI {
  constructor({ worldName } = {}) {
    this.worldName = worldName || process.env.WORLD_NAME || '';
  }

  // Requisição interna via navegador autenticado pelo Cloudflare
  async requestApi(endpoint) {
    try {
      const page = await getStealthPage();

      const result = await page.evaluate(async (path) => {
        try {
          const res = await fetch(path);
          const text = await res.text();
          return { status: res.status, text };
        } catch (err) {
          return { error: err.message };
        }
      }, endpoint);

      if (result.error || result.status !== 200) {
        // Se a sessão expirou por 403/401, força a renovação da página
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
        // Falha silenciosa de mortes para não travar a busca do char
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

  /* -------------------------------------
     MUNDOS E PLAYERS ONLINE
     ------------------------------------- */
  async getWorldOnline() {
    try {
      const data = await this.requestApi('/api/worlds');
      const worlds = data.worlds || [];
      
      const currentWorld = worlds.find(
        w => w.name && w.name.toLowerCase() === this.worldName.toLowerCase()
      );

      return Array.isArray(currentWorld?.online_players) ? currentWorld.online_players : [];
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getWorldOnline (${this.worldName}):`, error.message);
      throw error;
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
        onlinePlayers: currentWorld.online_players || [],
        pvpType: currentWorld.pvpTypeLabel || currentWorld.pvpType || 'Open PvP',
        worldType: currentWorld.worldType || 'green',
        creationDate: currentWorld.creationDate ? moment.unix(Number(currentWorld.creationDate)).format('YYYY-MM-DD') : null,
        locked: Boolean(currentWorld.locked)
      };
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getWorldOverview (${this.worldName}):`, error.message);
      throw error;
    }
  }

  /* -------------------------------------
     CRIATURAS E BOSSES BOOSTADOS
     ------------------------------------- */
  async getBoostedCreature() {
    try {
      const data = await this.requestApi('/api/boosted');
      const creature = data.creature || data.boosted_creature || {};
      return {
        name: creature.name || 'Desconhecido',
        image: creature.image_url || creature.image || ''
      };
    } catch (e) {
      return { name: 'Desconhecido', image: '' };
    }
  }

  async getBoostedBoss() {
    try {
      const data = await this.requestApi('/api/boosted');
      const boss = data.boss || data.boosted_boss || {};
      return {
        name: boss.name || 'Desconhecido',
        image: boss.image_url || boss.image || ''
      };
    } catch (e) {
      return { name: 'Desconhecido', image: '' };
    }
  }

  /* -------------------------------------
     HIGHSCORES / RANKING
     ------------------------------------- */
  async getHighscores(page = 1) {
    try {
      const data = await this.requestApi(`/api/highscores?page=${page}`);
      const players = data.players || [];

      const filteredPlayers = this.worldName
        ? players.filter(p => p.worldName && p.worldName.toLowerCase() === this.worldName.toLowerCase())
        : players;

      return {
        data: {
          highscores: {
            highscores_list: filteredPlayers.map(p => ({
              rank: p.rank,
              name: p.name,
              vocation: p.vocation,
              world: p.worldName,
              level: p.level,
              value: p.value
            }))
          }
        }
      };
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getHighscores (Página ${page}):`, error.message);
      throw error;
    }
  }

  /* -------------------------------------
     MORTES EM TEMPO REAL (NATIVO RUBINOT)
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
