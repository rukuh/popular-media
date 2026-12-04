const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAPPING_URL = 'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json';
const MAPPING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const getUrl = () => process.env.SONARR_URL || 'http://sonarr:8989';
const getApiKey = () => process.env.SONARR_API_KEY;

const getDataDir = () => {
  if (process.env.CACHE_DIR) return process.env.CACHE_DIR;
  return fs.existsSync('/app/data') ? '/app/data' : os.tmpdir();
};
const getMappingPath = () => path.join(getDataDir(), 'anime_id_mapping.json');

const normalizeTitle = (title) => {
  if (!title) return '';
  return String(title)
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\(\d{4}\)/g, ' ') // Sonarr appends "(2012)" to disambiguate
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const readMappingFile = () => {
  try {
    return JSON.parse(fs.readFileSync(getMappingPath(), 'utf8'));
  } catch (e) {
    return null;
  }
};

/**
 * TVDB -> MAL/AniList crosswalk (Fribb/anime-lists), slimmed down and cached on disk.
 * Refreshed weekly; falls back to a stale copy if the download fails.
 * Returns an array of { t: tvdbId, m: malId, a: anilistId } (empty if unavailable).
 */
const getMapping = async () => {
  const cached = readMappingFile();
  if (cached && Array.isArray(cached.entries) && Date.now() - cached.fetchedAt < MAPPING_MAX_AGE_MS) {
    return cached.entries;
  }

  try {
    const res = await axios.get(MAPPING_URL, { timeout: 60000 });
    const entries = (Array.isArray(res.data) ? res.data : [])
      .filter(e => e && e.tvdb_id && (e.mal_id || e.anilist_id))
      .map(e => ({ t: e.tvdb_id, m: e.mal_id || null, a: e.anilist_id || null }));
    if (entries.length === 0) throw new Error('mapping file contained no usable entries');
    fs.writeFileSync(getMappingPath(), JSON.stringify({ fetchedAt: Date.now(), entries }));
    return entries;
  } catch (e) {
    console.warn(`TVDB mapping download failed (${e.message}); using ${cached ? 'stale cache' : 'no mapping'}.`);
    return cached && Array.isArray(cached.entries) ? cached.entries : [];
  }
};

/**
 * Fetch series-level exclusions from Sonarr (Settings > Import Lists > List Exclusions)
 * and expand each excluded tvdbId into all mapped MAL/AniList ids (one per season/entry).
 * Note: /api/v3/blocklist is per-release, not per-series, so it is NOT used here.
 * Fails open (returns empty sets) if Sonarr is not configured or unreachable.
 */
const getExclusions = async () => {
  const empty = { tvdbIds: new Set(), malIds: new Set(), anilistIds: new Set(), titles: new Set() };
  const apiKey = getApiKey();
  if (!apiKey) return empty;

  try {
    const res = await axios.get(`${getUrl()}/api/v3/importlistexclusion`, {
      headers: { 'X-Api-Key': apiKey },
      timeout: 10000
    });
    const tvdbIds = new Set();
    const titles = new Set();
    (res.data || []).forEach(e => {
      if (e.tvdbId) tvdbIds.add(parseInt(e.tvdbId, 10));
      const t = normalizeTitle(e.title);
      if (t) titles.add(t);
    });

    const malIds = new Set();
    const anilistIds = new Set();
    if (tvdbIds.size > 0) {
      const mapping = await getMapping();
      mapping.forEach(e => {
        if (!tvdbIds.has(parseInt(e.t, 10))) return;
        if (e.m) malIds.add(parseInt(e.m, 10));
        if (e.a) anilistIds.add(parseInt(e.a, 10));
      });
    }
    return { tvdbIds, malIds, anilistIds, titles };
  } catch (e) {
    console.warn(`Sonarr exclusion lookup failed, continuing without it: ${e.message}`);
    return empty;
  }
};

const isExcluded = (exclusions, { tvdbId, malId, anilistId, titles = [] }) => {
  if (tvdbId && exclusions.tvdbIds.has(parseInt(tvdbId, 10))) return true;
  if (malId && exclusions.malIds.has(parseInt(malId, 10))) return true;
  if (anilistId && exclusions.anilistIds.has(parseInt(anilistId, 10))) return true;
  return titles.some(t => {
    const n = normalizeTitle(t);
    return n && exclusions.titles.has(n);
  });
};

module.exports = { getExclusions, isExcluded, normalizeTitle };
