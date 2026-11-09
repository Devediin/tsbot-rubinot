import express from 'express';
import axios from 'axios';
import mongoose from 'mongoose';
import Characters from '../../api/models/characters.js';
import WarEvent from '../../api/models/war-event.js';
import { getOnlineTrackerByName } from '../../api/models/online-tracker.js';
import { getDeathsCache } from '../../api/models/meta.js';
import moment from 'moment';
import { parseLootSession } from '../../utils/lootSplit.js';
import HuntLog from '../../api/models/hunt-log.js';
import ExpSnapshot from '../../api/models/exp-snapshot.js';

const router = express.Router();

/* DAILY */
router.get('/daily', (req, res) =>
  res.json(global.dailyInfoCachePortal || {})
);

router.get('/live', (req, res) =>
  res.json({
    live: global.isTwitchLive || false,
    data: global.twitchLiveData || null
  })
);

/* ONLINE */
router.get('/online', async (req, res) => {
  try {
    const characters = await Characters.find({ type: 'friend' });

    const grouped = {
      'Elite Knight': [],
      'Royal Paladin': [],
      'Master Sorcerer': [],
      'Elder Druid': [],
      'Exalted Monk': []
    };

    const getGroup = (voc) => {
      if (voc.includes('Elite Knight')) return 'Elite Knight';
      if (voc.includes('Royal Paladin')) return 'Royal Paladin';
      if (voc.includes('Master Sorcerer')) return 'Master Sorcerer';
      if (voc.includes('Elder Druid')) return 'Elder Druid';
      if (voc.includes('Exalted Monk')) return 'Exalted Monk';
      return null;
    };

    for (const char of characters) {
      const tracker = await getOnlineTrackerByName(char.characterName);

      if (tracker?.isOnline) {
        const resp = await axios.get(
          `https://api.tibiadata.com/v4/character/${encodeURIComponent(char.characterName)}`
        );

        const info = resp.data.character.character;
        const group = getGroup(info.vocation);

        if (group) {
          const diff = moment().diff(
            moment(tracker.firstSeenOnline),
            'minutes'
          );

          const time =
            Math.floor(diff / 60) > 0
              ? `${Math.floor(diff / 60)}h ${diff % 60}m`
              : `${diff % 60}m`;

          grouped[group].push({
            name: char.characterName,
            level: info.level,
            onlineTime: time
          });
        }
      }
    }

    res.json(grouped);
  } catch (e) {
    res.json({});
  }
});

 /* ------------------------
   DEATH ROUTE
   ---------------------- */

router.get('/deaths', async (req, res) => {
  try {
    const deaths = await WarEvent.find({})
      .sort({ time: -1 })
      .limit(10)
      .lean();

    const detailed = deaths.map(d => ({
      characterName: d.characterName,
      type: d.type,
      level: d.level || '???',
      time: d.time,
      killers: Array.isArray(d.killers) && d.killers.length > 0
        ? d.killers.map(k => k.name).join(', ')
        : 'Unknown'
    }));
    res.json({ deaths: detailed });
  } catch (e) {
    console.error('[DEATHS ROUTE ERROR]', e);
    res.json({ deaths: [] });
  }
});

/* LOOT */
router.post('/loot', (req, res) => {
  try {
    const { text } = req.body;
    if (!text) {
      return res.status(400).json({ error: 'Texto não enviado.' });
    }
    const result = parseLootSession(text);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* RANKING */
router.get('/ranking-monthly', async (req, res) => {
  try {
    const monthKey = moment().format('YYYY-MM');
    const db = mongoose.connection.db;

    // 1. QUEM MAIS UPOU NO MÊS (Filtrado)
    const monthlyData = db ? await db.collection('monthlyLevelTrackers').find({ monthKey }).toArray() : [];
    const levelRanking = [];
    for (const entry of monthlyData) {
      const char = await Characters.findOne({ characterName: entry.name });
      if (!char) continue;

      const tracker = db ? await db.collection('levelTrackers').findOne({ name: entry.name }) : null;
      if (tracker) {
        const gain = tracker.lastLevel - entry.startLevel;
        if (gain > 0) {
          levelRanking.push({ name: entry.name, totalGain: gain, type: char.type });
        }
      }
    }
    levelRanking.sort((a, b) => b.totalGain - a.totalGain);

    // 2. MAIS MORTES NO MÊS (Filtrado)
    const deaths = await getDeathsCache();
    const startOfMonth = moment().startOf('month').toDate();
    const deathMap = {};
    for (const d of deaths) {
      if (new Date(d.time) >= startOfMonth) {
        const char = await Characters.findOne({ characterName: d.characterName });
        if (char) {
          deathMap[d.characterName] = {
            count: (deathMap[d.characterName]?.count || 0) + 1,
            type: char.type
          };
        }
      }
    }
    const deathRanking = Object.keys(deathMap).map(name => ({
      name,
      deaths: deathMap[name].count,
      type: deathMap[name].type
    })).sort((a, b) => b.deaths - a.deaths);

    // 3. ÚLTIMOS LEVEL UPS
    const recentHistory = db ? await db.collection('leveluphistories')
      .find({})
      .sort({ _id: -1 })
      .limit(50)
      .toArray() : [];

    const recentLevelUps = [];
    for (const h of recentHistory) {
      const char = await Characters.findOne({ characterName: h.name });
      if (!char) continue;

      recentLevelUps.push({
        name: h.name,
        level: h.currentLevel,
        type: char.type
      });

      if (recentLevelUps.length >= 10) break;
    }

    // 4. EXP DO DIA ANTERIOR (últimos 2 snapshots disponíveis)
    const snapshotDates = await ExpSnapshot.distinct('dateKey');
    snapshotDates.sort((a, b) => b.localeCompare(a));

    let expRanking = [];
    let expDates = null;

    if (snapshotDates.length >= 2) {
      const latestDate = snapshotDates[0];
      const previousDate = snapshotDates[1];

      const latestSnaps = await ExpSnapshot.find({ dateKey: latestDate }).lean();
      const previousSnaps = await ExpSnapshot.find({ dateKey: previousDate }).lean();

      const previousMap = new Map();
      previousSnaps.forEach(s => previousMap.set(String(s.name).toLowerCase(), s));

      for (const snap of latestSnaps) {
        const char = await Characters.findOne({ characterName: snap.name });
        if (!char) continue;

        const prev = previousMap.get(String(snap.name).toLowerCase());
        if (!prev) continue;

        const expDiff = snap.experience - prev.experience;
        const rankDiff = prev.rank - snap.rank; // positivo = subiu no ranking
        const levelDiff = snap.level - prev.level;

        expRanking.push({
          name: snap.name,
          type: char.type,
          expDiff,
          rankDiff,
          levelDiff,
          level: snap.level,
          rank: snap.rank
        });
      }

      expRanking.sort((a, b) => Math.abs(b.expDiff) - Math.abs(a.expDiff));

      expDates = {
        latest: latestDate,
        previous: previousDate
      };
    }

    res.json({
      levelRanking,
      deathRanking,
      recentLevelUps,
      expRanking,
      expDates
    });
  } catch (e) {
    console.error('[RANKING ERROR]', e);
    res.json({
      levelRanking: [],
      deathRanking: [],
      recentLevelUps: [],
      expRanking,
      expDates: null
    });
  }
});

/* =========================
   WAR (AGORA USANDO MONGO)
========================= */
router.get('/war', async (req, res) => {
  try {
    const fifteenMinutesAgo = moment().subtract(15, 'minutes').toDate();

    // 1. THREAT (somente se Friend morreu para Enemy PLAYER nos últimos 15 min)
    const recentFriendDeath = await WarEvent.findOne({ type: 'friend' }).sort({ time: -1 });
    let threat = null;

    if (recentFriendDeath && recentFriendDeath.time >= fifteenMinutesAgo) {
      const playerKiller = recentFriendDeath.killers?.find(k => k.isPlayer === true);

      if (playerKiller) {
        // Confirma se esse player está na enemy list
        const enemyChar = await Characters.findOne({
          characterName: playerKiller.name,
          type: 'enemy'
        });

        if (enemyChar) {
          const remaining = 15 - moment().diff(moment(recentFriendDeath.time), 'minutes');
          if (remaining > 0) {
            threat = {
              name: playerKiller.name,
              remaining
            };
          }
        }
      }
    }

    // 2. TOTAL KILLS (Enemy morto por Friend da lista)
    const totalKillsAgg = await WarEvent.aggregate([
      { $match: { type: 'enemy' } },
      { $unwind: "$killers" },
      { $lookup: { from: "characters", localField: "killers.name", foreignField: "characterName", as: "kData" }},
      { $match: { "kData.type": "friend" } },
      { $group: { _id: "$_id" } },
      { $count: "total" }
    ]);
    const totalKills = totalKillsAgg[0]?.total || 0;

    // 3. TOTAL DEATHS (Friend morto por Enemy da lista)
    const totalDeathsAgg = await WarEvent.aggregate([
      { $match: { type: 'friend' } },
      { $unwind: "$killers" },
      { $lookup: { from: "characters", localField: "killers.name", foreignField: "characterName", as: "kData" }},
      { $match: { "kData.type": "enemy" } },
      { $group: { _id: "$_id" } },
      { $count: "total" }
    ]);
    const totalDeaths = totalDeathsAgg[0]?.total || 0;

    // 4. TOP FRIEND
    const friendAgg = await WarEvent.aggregate([
      { $match: { type: 'enemy' } },
      { $unwind: "$killers" },
      { $lookup: { from: "characters", localField: "killers.name", foreignField: "characterName", as: "kData" }},
      { $match: { "kData.type": "friend" } },
      { $group: { _id: "$killers.name", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 }
    ]);

    // 5. TOP ENEMY
    const enemyAgg = await WarEvent.aggregate([
      { $match: { type: 'friend' } },
      { $unwind: "$killers" },
      { $lookup: { from: "characters", localField: "killers.name", foreignField: "characterName", as: "kData" }},
      { $match: { "kData.type": "enemy" } },
      { $group: { _id: "$killers.name", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 }
    ]);

    // 6. ÚLTIMAS BAIXAS (Feed geral de inimigos)
    const lastEnemys = await WarEvent
      .find({ type: 'enemy' })
      .sort({ time: -1 })
      .limit(10);

    res.json({
      threat,
      topEnemy: enemyAgg.length > 0 ? [enemyAgg[0]._id, enemyAgg[0].count] : null,
      topFriend: friendAgg.length > 0 ? [friendAgg[0]._id, friendAgg[0].count] : null,
      totalDeaths,
      totalKills,
      lastEnemys: lastEnemys.map(e => ({
        name: e.characterName,
        level: e.level,
        killers: e.killers.map(k => k.name).join(', '),
        time: e.time
      }))
    });
  } catch (e) {
    console.error('[WAR ROUTE ERROR]', e);
    res.json({});
  }
});

/* HUNTS */
router.get('/hunts', async (req, res) => {
  try {
    const hunts = await HuntLog.find({})
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    res.json({ hunts });
  } catch (e) {
    console.error('[HUNTS ERROR]', e);
    res.json({ hunts: [] });
  }
});

export default router;
