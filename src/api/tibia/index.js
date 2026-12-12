import moment from 'moment';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { reportError, reportSuccess } from '../../utils/apiHealth.js';

puppeteer.use(StealthPlugin());

const RUBINOT_BASE_URL = 'https://rubinot.com.br';
const RECENT_DEATH_WINDOW_MINUTES = 30;

let browserInstance = null;
let activePage = null;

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

// ID confirmado na resposta de filtros do /api/bazaar e reusado no
// filtro world=<id> do /api/highscores (confirmado 2026-12-12).
// O cache evita
// uma requisição extra de descoberta no mundo principal do bot; para
// outro mundo, o ID é descoberto em filters.worlds e reutilizado.
const bazaarWorldIdCache = new Map([
  ['infernum', 38]
]);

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
    this.worldName = worldName || process.env.WORLD_NAME || 'Infernum';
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
     PLAYERS ONLINE (API JSON - RAPIDO)
     /api/worlds/<mundo> devolve players[] com name/level/vocation.
     Sem scrape de pagina: era o gargalo do level-up (goto + tabela).
     Se a API falhar, cai pro scrape antigo como reserva.
     ------------------------------------- */
  async getWorldOnline() {
    const now = Date.now();

    if (onlineCache.players.length > 0 && (now - onlineCache.timestamp) < 2000) {
      return onlineCache.players;
    }

    try {
      const data = await this.requestApi('/api/worlds/' + encodeURIComponent(this.worldName));
      const rawPlayers = Array.isArray(data.players) ? data.players : [];

      const players = rawPlayers
        .filter(function (pl) { return pl && pl.name && Number(pl.level) > 0; })
        .map((pl) => ({
          name: pl.name,
          level: Number(pl.level),
          vocation: pl.vocation || '',
          world: this.worldName
        }));

      if (players.length > 0) {
        onlineCache = { timestamp: now, players };
        return players;
      }

      console.error('[RUBINOT API] getWorldOnline: API retornou lista vazia, usando scrape de reserva.');
    } catch (error) {
      console.error('[RUBINOT API ERROR] getWorldOnline via API (' + this.worldName + '):', error.message, '- usando scrape de reserva.');
    }

    return this.getWorldOnlineScrape();
  }

  async getWorldOnlineScrape() {
    return withPageLock(async () => {
      const now = Date.now();

      if (onlineCache.players.length > 0 && (now - onlineCache.timestamp) < 2000) {
        return onlineCache.players;
      }

      try {
        const page = await getStealthPage();
        const worldUrl = `${RUBINOT_BASE_URL}/worlds/${encodeURIComponent(this.worldName)}`;

        await page.goto(worldUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
        await page.waitForSelector('table', { timeout: 5000 }).catch(() => {});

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
          reportSuccess();
        }

        return onlineCache.players;

      } catch (error) {
        console.error(`[RUBINOT API ERROR] getWorldOnline scrape (${this.worldName}):`, error.message);
        reportError();
        return onlineCache.players;
      }
    });
  }

  /* -------------------------------------
     HIGHSCORES / RANKING
     Confirmado na API em 2026-12-12: o filtro de mundo é o mesmo
     do bazaar, world=<id numérico> (world=38 devolve só Infernum,
     com rank renumerado a partir de 1; world=Infernum devolve
     vazio). Sem filtro, a página 1 é o ranking global. A página
     vem com até 1000 jogadores, então 1 requisição cobre o top
     inteiro que o canal Top Players mostra. A vocação vem
     NUMÉRICA (5 Master Sorcerer, 6 Elder Druid, 7 Royal Paladin,
     8 Elite Knight, 10 Exalted Monk — cruzado com
     /api/characters/search); quem exibe traduz o número.
     Uso: getHighscores(1) = global (comportamento antigo);
     getHighscores(1, { filterWorld: true }) = só o mundo do bot.
     O retorno mantém o formato antigo e ganha error/totalCount/
     worldId pra quem chama distinguir erro de ranking vazio.
     ------------------------------------- */
  async getHighscores(page = 1, options = {}) {
    try {
      let worldId = Number(options.worldId) || null;
      if (!worldId && options.filterWorld) {
        // Infernum (38) já está no cache: no uso normal isto não
        // faz requisição extra. Outro mundo paga 1 descoberta.
        worldId = await this.resolveBazaarWorldId();
      }
      const endpoint = worldId
        ? `/api/highscores?page=${page}&world=${worldId}`
        : `/api/highscores?page=${page}`;
      const data = await this.requestApi(endpoint);
      const players = Array.isArray(data.players) ? data.players : [];

      return {
        data: {
          highscores: {
            highscore_list: players.map((p, idx) => ({
              rank: Number(p.rank) || (idx + 1),
              name: p.name,
              vocation: p.vocation,
              world: p.worldName || p.world || this.worldName,
              level: Number(p.level) || 0,
              value: Number(p.value || p.experience || 0)
            }))
          }
        },
        totalCount: Number(data.totalCount) || players.length,
        cachedAt: data.cachedAt || null,
        filtered: Boolean(worldId),
        worldId: worldId || null,
        error: false
      };
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getHighscores (Página ${page}):`, error.message);
      return {
        data: { highscores: { highscore_list: [] } },
        totalCount: 0,
        cachedAt: null,
        filtered: false,
        worldId: null,
        error: true
      };
    }
  }

  /* -------------------------------------
     LEVEL DO PERSONAGEM (1 chamada só)
     Pra detecção rápida de level-up: a lista online
     (/api/worlds/<mundo>) só refresca a cada ~2min no
     servidor, então o level dela vem defasado. A busca
     individual pode ser mais fresca — é o que estamos
     testando. Diferente do getCharacterInformation, NÃO
     busca mortes junto (seria 1 chamada extra por char).
     Retorna null em erro/char inexistente — nunca joga
     exceção, pra quem chama cair pra lista online.
     ------------------------------------- */
  async getCharacterLevel(characterName) {
    try {
      const encodedName = encodeURIComponent(characterName);
      const data = await this.requestApi(`/api/characters/search?name=${encodedName}`);
      const player = (data && data.player) || {};
      const level = Number(player.level);
      if (!Number.isFinite(level) || level <= 0) return null;
      return {
        name: player.name || characterName,
        level,
        vocation: player.vocation || '',
        world: player.world || this.worldName,
      };
    } catch (error) {
      console.error(`[RUBINOT API ERROR] getCharacterLevel (${characterName}):`, error.message);
      return null;
    }
  }

  /* -------------------------------------
     VALIDAÇÃO LEVE DE PERSONAGEM (!desc)
     Só a busca individual, sem mortes junto: existe, level,
     vocação e mundo CRU da API (sem fallback pro mundo do bot,
     pra quem chama distinguir "outro mundo" de "sem mundo").
     Joga exceção em falha de API — quem chama trata como
     temporário e não altera nada.
     ------------------------------------- */
  async getCharacterValidation(characterName) {
    const encodedName = encodeURIComponent(characterName);
    const data = await this.requestApi(`/api/characters/search?name=${encodedName}`);
    const player = (data && data.player) || {};
    const level = Number(player.level);
    const vocation = String(player.vocation || '').trim();
    return {
      exists: Boolean(player.name || level > 0) && level > 0
        && vocation !== '' && vocation.toLowerCase() !== 'none',
      name: player.name || characterName,
      level: Number.isFinite(level) ? level : 0,
      vocation,
      world: String(player.world || player.worldName || '').trim(),
    };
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
     INFORMAÇÕES DE GUILD (API + DOM SCRAPING)
     ------------------------------------- */
  async getGuildInformation(guildName) {
    const trimmedGuild = (guildName || '').trim();
    if (!trimmedGuild) return [];

    try {
      const allGuildsData = await this.requestApi('/api/guilds');
      const guildsList = Array.isArray(allGuildsData)
        ? allGuildsData
        : (allGuildsData.guilds || []);

      const foundGuild = guildsList.find(
        g => g.name && g.name.toLowerCase() === trimmedGuild.toLowerCase()
      );

      if (foundGuild) {
        let rawMembers = foundGuild.members || foundGuild.characters || [];
        
        if (rawMembers.length === 0 && (foundGuild.id || foundGuild.slug)) {
          const guildIdOrSlug = foundGuild.id || foundGuild.slug;
          try {
            const detailData = await this.requestApi(`/api/guilds/${guildIdOrSlug}`);
            rawMembers = detailData.members || detailData.characters || detailData.guild?.members || [];
          } catch (e) {}
        }

        if (rawMembers.length > 0) {
          const parsed = rawMembers
            .map(m => (typeof m === 'string' ? m : (m.name || m.characterName)))
            .filter(Boolean);
          if (parsed.length > 0) return parsed;
        }
      }
    } catch (e) {}

    return withPageLock(async () => {
      try {
        const page = await getStealthPage();
        const possibleUrls = [
          `${RUBINOT_BASE_URL}/guilds/${encodeURIComponent(trimmedGuild)}`,
          `${RUBINOT_BASE_URL}/guild/${encodeURIComponent(trimmedGuild)}`
        ];

        let scrapedMembers = [];

        for (const targetUrl of possibleUrls) {
          try {
            await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await page.waitForSelector('table, a[href*="character"]', { timeout: 5000 }).catch(() => {});

            scrapedMembers = await page.evaluate(() => {
              const memberSet = new Set();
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

            if (scrapedMembers.length > 0) break;
          } catch (urlErr) {}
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

  /* -------------------------------------
     EXTRAS (Daily Info, watchers e comandos)
     Todos retornam null/[] em erro — nunca jogam exceção,
     pra um endpoint fora do ar não derrubar o ciclo.
     ------------------------------------- */

  // Status do mundo (online + recorde) pro Daily Info.
  async getWorldStatus() {
    try {
      const data = await this.requestApi('/api/worlds/' + encodeURIComponent(this.worldName));
      return {
        name: (data.world && data.world.name) || this.worldName,
        playersOnline: Number(data.playersOnline) || 0,
        record: Number(data.record) || 0,
      };
    } catch (error) {
      console.error('[RUBINOT API ERROR] getWorldStatus:', error.message);
      return null;
    }
  }

  // Todos os mundos (canal Status dos Mundos). Confirmado na API
  // em 2026-12-12: /api/worlds devolve worlds[] (name, pvpType,
  // pvpTypeLabel, worldType, locked, creationDate, instanced,
  // playersOnline) + totalOnline + overallRecord +
  // overallRecordTime. Erro vira { worlds: [], error: true } pra
  // quem chama preservar a última descrição boa do canal.
  async getWorlds() {
    try {
      const data = await this.requestApi('/api/worlds');
      const rawWorlds = Array.isArray(data.worlds) ? data.worlds : [];
      return {
        worlds: rawWorlds
          .filter((world) => world && world.name)
          .map((world) => ({
            name: world.name,
            pvpType: world.pvpType || '',
            pvpTypeLabel: world.pvpTypeLabel || world.pvpType || '',
            worldType: world.worldType || '',
            locked: Boolean(world.locked),
            creationDate: world.creationDate || null,
            instanced: Boolean(world.instanced),
            playersOnline: Number(world.playersOnline) || 0,
          })),
        totalOnline: Number(data.totalOnline) || 0,
        overallRecord: Number(data.overallRecord) || 0,
        overallRecordTime: data.overallRecordTime || null,
        error: false,
      };
    } catch (error) {
      console.error('[RUBINOT API ERROR] getWorlds:', error.message);
      return {
        worlds: [],
        totalOnline: 0,
        overallRecord: 0,
        overallRecordTime: null,
        error: true,
      };
    }
  }

  // Boosted boss + boosted monster do dia.
  async getBoosted() {
    try {
      const data = await this.requestApi('/api/boosted');
      return {
        boss: data.boss || null,
        monster: data.monster || null,
      };
    } catch (error) {
      console.error('[RUBINOT API ERROR] getBoosted:', error.message);
      return null;
    }
  }

  // Notícias (tickers + artigos).
  async getNews() {
    try {
      const data = await this.requestApi('/api/news');
      return {
        tickers: Array.isArray(data.tickers) ? data.tickers : [],
        articles: Array.isArray(data.articles) ? data.articles : [],
      };
    } catch (error) {
      console.error('[RUBINOT API ERROR] getNews:', error.message);
      return null;
    }
  }

  // Changelog (entradas + latest.client / latest.server).
  async getChangelog() {
    try {
      return await this.requestApi('/api/changelog');
    } catch (error) {
      console.error('[RUBINOT API ERROR] getChangelog:', error.message);
      return null;
    }
  }

  // Descobre o ID numérico do mundo na lista de filtros do bazaar.
  // Infernum já vem no cache acima, então no uso normal isto não faz
  // requisição nenhuma; só mundos diferentes pagam 1 descoberta.
  async resolveBazaarWorldId() {
    const cacheKey = String(this.worldName || '').trim().toLowerCase();
    if (bazaarWorldIdCache.has(cacheKey)) return bazaarWorldIdCache.get(cacheKey);

    const data = await this.requestApi('/api/bazaar?page=1');
    const worlds = data && data.filters && Array.isArray(data.filters.worlds)
      ? data.filters.worlds
      : [];
    const found = worlds.find(
      (world) => world && String(world.name || '').trim().toLowerCase() === cacheKey
    );
    const worldId = found ? Number(found.id) : null;
    if (Number.isFinite(worldId) && worldId > 0) {
      bazaarWorldIdCache.set(cacheKey, worldId);
      return worldId;
    }
    return null;
  }

  // Leilões de personagens (bazaar), já filtrados pelo mundo do bot.
  // Confirmado na API: o parâmetro é world=<id numérico> (ex.:
  // /api/bazaar?world=38 retorna só Infernum, com pagination.total
  // bem menor que o total geral). Sem o filtro, a API devolve só a
  // página 1 de todos os mundos (25 de 800+), o que fazia o canal
  // mostrar falso vazio. Uma requisição por ciclo é suficiente: a
  // página filtrada vem ordenada por encerramento, e quem chama só
  // mostra os que terminam antes do próximo server save.
  async getBazaar() {
    try {
      const worldId = await this.resolveBazaarWorldId();
      const endpoint = worldId ? `/api/bazaar?world=${worldId}` : '/api/bazaar';
      const data = await this.requestApi(endpoint);
      const auctions = Array.isArray(data)
        ? data
        : (data.auctions || data.bazaar || data.items || data.data || []);
      const pagination = (!Array.isArray(data) && data.pagination) || {};
      return {
        auctions: Array.isArray(auctions) ? auctions : [],
        total: Number(pagination.total) || (Array.isArray(auctions) ? auctions.length : 0),
        totalPages: Number(pagination.totalPages) || 1,
        page: Number(pagination.page) || 1,
        pagesConsulted: 1,
        filtered: Boolean(worldId),
        worldId: worldId || null,
        error: false,
      };
    } catch (error) {
      console.error('[RUBINOT API ERROR] getBazaar:', error.message);
      return {
        auctions: [],
        total: 0,
        totalPages: 0,
        page: 0,
        pagesConsulted: 0,
        filtered: false,
        worldId: null,
        error: true,
      };
    }
  }

  // Bans recentes.
  async getBans() {
    try {
      const data = await this.requestApi('/api/bans');
      if (Array.isArray(data)) return data;
      return data.bans || data.items || data.data || [];
    } catch (error) {
      console.error('[RUBINOT API ERROR] getBans:', error.message);
      return [];
    }
  }

  // Transferências recentes entre mundos.
  async getTransfers() {
    try {
      const data = await this.requestApi('/api/transfers');
      if (Array.isArray(data)) return data;
      return data.transfers || data.items || data.data || [];
    } catch (error) {
      console.error('[RUBINOT API ERROR] getTransfers:', error.message);
      return [];
    }
  }

  // Detalhe da guild (membros com isOnline) pro comando !guild.
  // Diferente do getGuildInformation (que só devolve nomes, pro sync).
  async getGuildDetail(guildName) {
    const trimmedGuild = (guildName || '').trim();
    if (!trimmedGuild) return null;
    try {
      return await this.requestApi('/api/guilds/' + encodeURIComponent(trimmedGuild));
    } catch (error) {
      console.error('[RUBINOT API ERROR] getGuildDetail (' + trimmedGuild + '):', error.message);
      return null;
    }
  }
}
