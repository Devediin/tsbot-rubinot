import axios from 'axios';

const MARKET_API = 'https://api.tibiamarket.top';
let itemCache = null;

const loadItemCache = async () => {
  if (itemCache) return itemCache;
  const { data } = await axios.get(`${MARKET_API}/item_metadata`);
  itemCache = data;
  return itemCache;
};

export const findItemByName = async (searchName) => {
  const items = await loadItemCache();
  const lower = searchName.toLowerCase().trim();

  // 1. match exato por name ou wiki_name
  const exact = items.find(item => {
    const itemName = item?.name ? item.name.toLowerCase() : '';
    const wikiName = item?.wiki_name ? item.wiki_name.toLowerCase() : '';
    return itemName === lower || wikiName === lower;
  });

  if (exact) return exact;

  // 2. fallback parcial
  return items.find(item => {
    const itemName = item?.name ? item.name.toLowerCase() : '';
    const wikiName = item?.wiki_name ? item.wiki_name.toLowerCase() : '';
    return itemName.includes(lower) || wikiName.includes(lower);
  });
};

export const getItemPrice = async (itemId, server = 'Antica') => {
  const { data } = await axios.get(`${MARKET_API}/market_values?server=${encodeURIComponent(server)}&item_ids=${itemId}`);
  return data[0] || null;
};
