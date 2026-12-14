const axios = require('axios');
const _ = require('lodash');

const MAL_API_URL = 'https://api.myanimelist.net/v2';
const MAL_TIMEOUT_MS = 8000;
const MAL_RANKING_LIMIT = 50;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const formatReason = (error) => {
  if (error?.response?.status) return `HTTP ${error.response.status}`;
  if (error?.code) return error.code;
  return 'unreachable';
};

const fetchRanking = async function (rankingType, retries = 1, backoffMs = 1000) {
  const clientId = process.env.MAL_CLIENT_ID;
  if (!clientId) {
    const err = new Error('MAL_CLIENT_ID is not configured');
    err.code = 'MISSING_CLIENT_ID';
    throw err;
  }

  try {
    const response = await axios.get(`${MAL_API_URL}/anime/ranking`, {
      params: {
        ranking_type: rankingType,
        limit: MAL_RANKING_LIMIT,
        fields: 'mean,popularity'
      },
      headers: {
        'X-MAL-CLIENT-ID': clientId
      },
      timeout: MAL_TIMEOUT_MS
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
      return fetchRanking(rankingType, retries - 1, backoffMs * 2);
    }

    throw error;
  }
};

module.exports.getAiring = async function (retries = 1, backoffMs = 1000) {
  try {
    const data = await fetchRanking('airing', retries, backoffMs);
    return data
      .filter(entry => entry && entry.node && entry.node.id)
      .map(entry => ({
        mal_id: entry.node.id,
        score: entry.node.mean,
        popularity: entry.node.popularity,
        source: 'MAL_AIRING'
      }));
  } catch (error) {
    console.warn(`MAL airing signal unavailable (${formatReason(error)}); continuing with primary AniList metadata.`);
    return [];
  }
};

module.exports.getUpcoming = async function (retries = 1, backoffMs = 1000) {
  try {
    const data = await fetchRanking('upcoming', retries, backoffMs);
    return data
      .filter(entry => entry && entry.node && entry.node.id)
      .map(entry => ({
        mal_id: entry.node.id,
        popularity: entry.node.popularity,
        source: 'MAL_UPCOMING'
      }));
  } catch (error) {
    console.warn(`MAL upcoming signal unavailable (${formatReason(error)}); continuing with primary AniList metadata.`);
    return [];
  }
};

module.exports.MAL_TIMEOUT_MS = MAL_TIMEOUT_MS;
