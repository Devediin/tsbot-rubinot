import axios from 'axios';
import moment from 'moment';
import { reportError, reportSuccess } from '../../utils/apiHealth.js';

const RUBINOT_BASE_URL = 'https://rubinot.com.br';
const AXIOS_TIMEOUT = 10000; // 10 segundos
const RECENT_DEATH_WINDOW_MINUTES = 30;

// Cabeçalhos HTTP para emular um navegador comum e evitar bloqueios do Cloudflare
const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Referer': 'https://rubinot.com.br/',
  'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7'
};

export default class TibiaAPI {
  constructor({ worldName } = {}) {
    this.worldName = worldName || process.env.WORLD_NAME || '';
  }

  // Método auxiliar para realizar requisições à API do Rubinot
  async requestApi(endpoint) {
    const url = `${RUBINOT_BASE_URL}${endpoint}`;
    try {
      const response = await axios.get(url, {
        headers: DEFAULT_HEADERS,
        timeout: AXIOS_TIMEOUT
      });
      reportSuccess();
      return response.data;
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
      // 1. Busca os dados do personagem no endpoint do Rubinot
      const encodedName = encodeURIComponent(characterName);
      const data = await this.requestApi(`/api/characters/search?name=${encodedName}`);
      
      const player = data.player || {};
      
      // 2. Busca a lista de mortes globais para filtrar as mortes do personagem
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
        console.warn(`[RUBINOT API] Não foi possível buscar mortes recentes para ${characterName}:`, err.message);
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
          status: 'offline', // O Rubinot atualiza status via world online list
        },
        kills: recentDeaths,
        characters: [], // Lista de alts se disponível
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

      // Se a lista de membros estiver embutida na guilda encontrada
      const members = targetGuild?.members || targetGuild?.characters || [];
      const flatList = members.map(m => (typeof m === 'string' ? m : m.name)).filter(Boolean);

      return flatList;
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

      // Se a API retornar uma lista de jogadores online no mundo
      if (Array.isArray(currentWorld?.online_players)) {
        return currentWorld.online_players;
      }

      return [];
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

      // Filtra por mundo se o parâmetro worldName estiver configurado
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
     MÓDULO EXCLUSIVO RUBINOT: MORTES EM TEMPO REAL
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
