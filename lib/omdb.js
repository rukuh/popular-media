const axios = require('axios')
const _ = require('lodash')
const config = require('../config')

const OMDB_API_URL = 'https://www.omdbapi.com/'
const OMDB_TIMEOUT_MS = 8000

const TRANSIENT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ECONNREFUSED'
])

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

const parseIntValue = function (str) {
  if (!str || str === 'N/A') {
    return null
  }

  const parsed = _.parseInt(String(str).replace(/[^0-9]/ig, ''))
  return Number.isNaN(parsed) ? null : parsed
}

const parseFloatValue = function (str) {
  if (!str || str === 'N/A') {
    return null
  }

  const parsed = parseFloat(str)
  return Number.isNaN(parsed) ? null : parsed
}

const fetchOmdb = async function (imdbId, retries = 2, backoffMs = 500) {
  try {
    const resp = await axios.get(OMDB_API_URL, {
      params: {
        i: imdbId,
        apikey: config.OMDB_KEY
      },
      timeout: OMDB_TIMEOUT_MS
    })

    if (resp.status !== 200) {
      const err = new Error('OMDB responded with ' + resp.status + ' instead of 200')
      err.status = resp.status
      throw err
    }

    const body = resp.data || {}
    const voteCount = _.get(body, 'imdbVotes')
    const rtScore = _.chain(body)
      .get('Ratings', [])
      .find({ Source: 'Rotten Tomatoes' })
      .get('Value')
      .value()

    return {
      imdb_rating: parseFloatValue(_.get(body, 'imdbRating')),
      imdb_votes: parseIntValue(voteCount),
      metacritic_score: parseIntValue(_.get(body, 'Metascore')),
      rt_score: parseIntValue(rtScore)
    }
  } catch (error) {
    const status = error.status || error.response?.status
    const isTransientHttp = status === 429 || (status >= 500 && status <= 504)
    const isTransientNetwork = !status && TRANSIENT_ERROR_CODES.has(error.code)

    if ((isTransientHttp || isTransientNetwork) && retries > 0) {
      const retryAfter = error.response?.headers?.['retry-after']
      const parsedSeconds = retryAfter ? parseInt(retryAfter, 10) : NaN
      const delayMs = !Number.isNaN(parsedSeconds) && parsedSeconds > 0 ? (parsedSeconds * 1000) : backoffMs
      await sleep(delayMs)
      return fetchOmdb(imdbId, retries - 1, backoffMs * 2)
    }

    if (status && status !== 200 && !error.status) {
      const statusErr = new Error('OMDB responded with ' + status + ' instead of 200')
      statusErr.status = status
      throw statusErr
    }

    throw error
  }
}

const getOmdb = function (imdbId, retries = 2, backoffMs = 500) {
  if (!imdbId) {
    return Promise.resolve({
      imdb_rating: null,
      imdb_votes: null,
      metacritic_score: null,
      rt_score: null
    })
  }

  return fetchOmdb(imdbId, retries, backoffMs)
}

getOmdb.OMDB_API_URL = OMDB_API_URL
getOmdb.OMDB_TIMEOUT_MS = OMDB_TIMEOUT_MS

module.exports = getOmdb
