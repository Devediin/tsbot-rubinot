import axios from 'axios';
import moment from 'moment';
import { reportError, reportSuccess } from '../../utils/apiHealth.js';

const TIBIA_DATA_API_URL = 'https://api.tibiadata.com/v4/';
const AXIOS_TIMEOUT = 10000; // 10 segundos
const RECENT_DEATH_WINDOW_MINUTES = 15;

export default class TibiaAPI {
  constructor({ worldName }) {
    this.worldName = worldName;
  }

  async getCharacterInformation(characterName) {
    try {
      const { data } = await axios.get(
        `${TIBIA_DATA_API_URL}character/${encodeURIComponent(characterName)}`,
        { timeout: AXIOS_TIMEOUT }
      );

      const characterRoot = data.character || {};
      const characterData = characterRoot.character || {};
      const allDeaths = characterRoot.deaths || [];
      const characters = characterRoot.other_characters || [];

      const selfCharacter =
        characters.find((c) => c.name === characterData.name) || null;

      const recentDeaths = allDeaths.filter(({ time }) => {
        if (!time) return false;
        const deathMoment = moment(time);
        if (!deathMoment.isValid()) return false;
        return moment().isBefore(deathMoment.clone().add(RECENT_DEATH_WINDOW_MINUTES, 'minutes'));
      });

      reportSuccess();

      return {
        info: {
          ...characterData,
          status: selfCharacter?.status || 'offline',
        },
        kills: recentDeaths,
        characters,
      };
    } catch (error) {
      reportError();
      throw error;
    }
  }

  /* -------------------
     GUILD INFORMATION
     ------------------- */

  async getGuildInformation(guildName) {
    try {
      const { data } = await axios.get(`${TIBIA_DATA_API_URL}guild/${encodeURIComponent(guildName)}`, { timeout: AXIOS_TIMEOUT });
      const members = data.guild?.members || [];
      const flatList = [];

      members.forEach(item => {
        if (item.name) { 
          flatList.push(item.name); 
        } else if (item.characters) { 
          item.characters.forEach(c => flatList.push(c.name)); 
        }
      });

      reportSuccess();
      return flatList;
    } catch (error) {
      reportError();
      console.error(`[GUILD API ERROR] ${guildName}:`, error.message);
      return [];
    }
  }

  /* ----------------------
     GET WORLD ONLINE
     ---------------------- */

  async getWorldOnline() {
    try {
      const { data } = await axios.get(
        `${TIBIA_DATA_API_URL}world/${encodeURIComponent(this.worldName)}`,
        { timeout: AXIOS_TIMEOUT }
      );

      const worldData = data.world || {};
      const onlinePlayers = worldData.online_players || [];

      reportSuccess();
      return onlinePlayers;
    } catch (error) {
      reportError();
      throw error;
    }
  }

  async getWorldOverview() {
    try {
      const { data } = await axios.get(
        `${TIBIA_DATA_API_URL}world/${encodeURIComponent(this.worldName)}`,
        { timeout: AXIOS_TIMEOUT }
      );

      const worldData = data.world || {};

      reportSuccess();

      return {
        name: worldData.name || this.worldName,
        onlinePlayers: worldData.online_players || [],
        boostedCreature: worldData.boosted_creature || null,
        boostedBoss: worldData.boosted_boss || null,
        recordOnline: worldData.record_online || null,
        location: worldData.location || null,
        pvpType: worldData.pvp_type || null,
        battleyeDate: worldData.battleye_date || null,
        tournamentWorldType: worldData.tournament_world_type || null,
        gameWorldType: worldData.game_world_type || null,
        creationDate: worldData.creation_date || null,
        transferType: worldData.transfer_type || null,
        onlineCount: Array.isArray(worldData.online_players) ? worldData.online_players.length : 0,
      };
    } catch (error) {
      reportError();
      throw error;
    }
  }

  // Busca Criatura Boostada + Imagem
  async getBoostedCreature() {
    try {
      const { data } = await axios.get(`${TIBIA_DATA_API_URL}creatures`, { timeout: AXIOS_TIMEOUT });
      const boosted = data.creatures?.boosted;
      reportSuccess();
      return {
        name: boosted?.name || 'Desconhecido',
        image: boosted?.image_url || ''
      };
    } catch (e) {
      reportError();
      return { name: 'Desconhecido', image: '' };
    }
  }

  // Busca Boss Boostado + Imagem
  async getBoostedBoss() {
    try {
      const { data } = await axios.get(`${TIBIA_DATA_API_URL}boostablebosses`, { timeout: AXIOS_TIMEOUT });
      const boosted = data.boostable_bosses?.boosted;
      reportSuccess();
      return {
        name: boosted?.name || 'Desconhecido',
        image: boosted?.image_url || ''
      };
    } catch (e) {
      reportError();
      return { name: 'Desconhecido', image: '' };
    }
    
  }
  // Busca Highscores de Experiência por página
  async getHighscores(page = 1) {
    try {
      const worldName = this.worldName || process.env.WORLD_NAME || 'Ourobra';

      const response = await axios.get(
        `${TIBIA_DATA_API_URL}highscores/${encodeURIComponent(worldName)}/experience/all/${page}`,
        { timeout: AXIOS_TIMEOUT }
      );

      reportSuccess();
      return response;
    } catch (error) {
      reportError();
      throw error;
    }
  }
  
}
