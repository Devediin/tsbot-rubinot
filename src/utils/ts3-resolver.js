let GROUP_CACHE = {};
let CHANNEL_CACHE = {};

function normalize(name) {
  if (!name) return null;
  return String(name)
    .replace(/\\s/g, ' ')
    .replace(/\(\d+\/\d+\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function loadTS3Cache(teamspeak) {
  const groups = await teamspeak.serverGroupList();
  const channels = await teamspeak.channelList();

  GROUP_CACHE = {};
  CHANNEL_CACHE = {};

  for (const g of groups) {
    const raw =
      g.name ||
      (g.propcache && g.propcache.name) ||
      null;

    if (!raw) continue;

    GROUP_CACHE[normalize(raw)] = Number(g.sgid);
  }

  for (const c of channels) {
    const raw =
      c.channel_name ||
      (c.propcache && c.propcache.channel_name) ||
      null;

    if (!raw) continue;

    CHANNEL_CACHE[normalize(raw)] = Number(
      c.cid || (c.propcache && c.propcache.cid)
    );
  }

  console.log('TS3 GROUP CACHE:', GROUP_CACHE);
  console.log('TS3 CHANNEL CACHE:', CHANNEL_CACHE);
}

export function getGroupId(name) {
  return GROUP_CACHE[name] || null;
}

export function getChannelId(name) {
  return CHANNEL_CACHE[name] || null;
}

export function getGroupCache() {
  return GROUP_CACHE;
}

export function getChannelCache() {
  return CHANNEL_CACHE;
}
