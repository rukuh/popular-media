const axios = require('axios')
const _ = require('lodash')
const moment = require('moment')
const config = require('../config')

const TMDB_API_URL = 'https://api.themoviedb.org/3'
const TMDB_TIMEOUT_MS = 10000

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

const makeRequest = async function (url, data, retries = 2, backoffMs = 500) {
  const params = _.defaults({}, data || {}, {
    api_key: config.TMDB_KEY
  })

  try {
    const resp = await axios.get(`${TMDB_API_URL}${url}`, {
      params,
      timeout: TMDB_TIMEOUT_MS
    })

    if (resp.status !== 200) {
      const err = new Error('TMDB responded with ' + resp.status + ' instead of 200')
      err.status = resp.status
      throw err
    }

    return resp.data
  } catch (error) {
    const status = error.status || error.response?.status
    const isTransientHttp = status === 429 || (status >= 500 && status <= 504)
    const isTransientNetwork = !status && TRANSIENT_ERROR_CODES.has(error.code)

    if ((isTransientHttp || isTransientNetwork) && retries > 0) {
      const retryAfter = error.response?.headers?.['retry-after']
      const parsedSeconds = retryAfter ? parseInt(retryAfter, 10) : NaN
      const delayMs = !Number.isNaN(parsedSeconds) && parsedSeconds > 0 ? (parsedSeconds * 1100) : backoffMs
      await sleep(delayMs)
      return makeRequest(url, data, retries - 1, backoffMs * 2)
    }

    if (status && status !== 200 && !error.status) {
      const statusErr = new Error('TMDB responded with ' + status + ' instead of 200')
      statusErr.status = status
      throw statusErr
    }

    throw error
  }
}

const formatMovie = function (movie) {
  const details = _.pick(movie, [
    'id',
    'title',
    'release_date',
    'popularity',
    'vote_average',
    'vote_count',
    'poster_path',
    'genre_ids'
  ])
  details.poster_url = config.TMDB_POSTER_URL + details.poster_path
  return details
}

const getMovies = function (page) {
  return makeRequest('/discover/movie', {
    sort_by: 'popularity.desc',
    'vote_count.gte': 100,
    'vote_average.gte': 4,
    page: page || 1,
    language: 'en-US',
    region: 'US',
    'primary_release_date.gte': moment().subtract(12, 'months').format('YYYY-MM-DD'),
    'release_date.gte': moment().subtract(4, 'months').format('YYYY-MM-DD'),
    'release_date.lte': moment().format('YYYY-MM-DD')
  })
}

module.exports.getGenres = function () {
  return makeRequest('/genre/movie/list', { language: 'en' })
}

module.exports.getMovies = async function () {
  const firstResponse = await getMovies()
  let allMovies = [...firstResponse.results]

  // Fetch remaining pages
  const remainingPages = _.range(firstResponse.page + 1, firstResponse.total_pages + 1)
  for (const page of remainingPages) {
    const response = await getMovies(page)
    allMovies.push(...response.results)
  }

  // Clean and format movies
  allMovies = _.compact(allMovies)
  return allMovies.map(movie => formatMovie(movie))
}

module.exports.getMovie = function (id) {
  return makeRequest('/movie/' + id, {
    append_to_response: 'credits'
  })
}

module.exports.searchMovie = function (title, year) {
  const query = {
    query: title.replace(/[^\w\s]/gi, '')
  }

  if (year) {
    query.year = year
  }

  return makeRequest('/search/movie', query)
    .then(function (results) {
      return _.first(results.results)
    })
    .then(function (movie) {
      return formatMovie(movie)
    })
}

module.exports.TMDB_API_URL = TMDB_API_URL
module.exports.TMDB_TIMEOUT_MS = TMDB_TIMEOUT_MS
