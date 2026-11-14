const axios = require('axios');
const _ = require('lodash');

const JIKAN_API_URL = 'https://api.jikan.moe/v4';
const JIKAN_TIMEOUT_MS = 8000;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const formatReason = (error) => {
  if (error?.response?.status) return `HTTP ${error.response.status}`;
  if (error?.code) return error.code;
  return 'unreachable';
};

const fetchTopAnime = async function (filter, retries = 1, backoffMs = 1000) {
  try {
    const response = await axios.get(`${JIKAN_API_URL}/top/anime`, {
      params: { filter, limit: 25 },
      timeout: JIKAN_TIMEOUT_MS
    });
    return _.get(response, 'data.data', []);
  } catch (error) {
    const status = error.response?.status;
    const isTransientHttp = status === 429 || (status >= 500 && status <= 504);
    const isSocketReset = !error.response && error.code === 'ECONNRESET';

    if ((isTransientHttp || isSocketReset) && retries > 0) {
      const retryAfter = error.response?.headers?.['retry-after'];
      const parsedSeconds = retryAfter ? parseInt(retryAfter, 10) : NaN;
      const delayMs = !isNaN(parsedSeconds) && parsedSeconds > 0 ? (parsedSeconds * 1000) : backoffMs;
      await sleep(delayMs);
      return fetchTopAnime(filter, retries - 1, backoffMs * 2);
    }

    throw error;
  }
};

module.exports.getAiring = async function (retries = 1, backoffMs = 1000) {
  try {
    const data = await fetchTopAnime('airing', retries, backoffMs);
    return data.map(m => ({ mal_id: m.mal_id, score: m.score, popularity: m.popularity, source: 'MAL_AIRING' }));
  } catch (error) {
    console.warn(`Jikan airing signal unavailable (${formatReason(error)}); continuing with primary AniList metadata.`);
    return [];
  }
};

module.exports.getUpcoming = async function (retries = 1, backoffMs = 1000) {
  try {
    const data = await fetchTopAnime('upcoming', retries, backoffMs);
    return data.map(m => ({ mal_id: m.mal_id, source: 'MAL_UPCOMING' }));
  } catch (error) {
    console.warn(`Jikan upcoming signal unavailable (${formatReason(error)}); continuing with primary AniList metadata.`);
    return [];
  }
};

module.exports.JIKAN_TIMEOUT_MS = JIKAN_TIMEOUT_MS;
