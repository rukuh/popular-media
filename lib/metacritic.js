const cheerio = require('cheerio')
const axios = require('axios')
const _ = require('lodash')
const moment = require('moment')

const METACRITIC_URL = 'https://www.metacritic.com/browse/movie/all/all/all-time/new/'
const METACRITIC_TIMEOUT_MS = 10000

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

async function metacriticRequest (page = 1, retries = 1, backoffMs = 1000) {
  try {
    const resp = await axios.get(METACRITIC_URL, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
      },
      params: {
        releaseType: 'in-theaters',
        releaseYearMin: moment().subtract(12, 'months').year(),
        page
      },
      timeout: METACRITIC_TIMEOUT_MS
    })

    if (resp.status !== 200) {
      const err = new Error('got an incorrect status code: ' + resp.status)
      err.status = resp.status
      throw err
    }

    return resp
  } catch (error) {
    const status = error.status || error.response?.status
    const isTransientHttp = status === 429 || (status >= 500 && status <= 504)
    const isTransientNetwork = !status && TRANSIENT_ERROR_CODES.has(error.code)

    if ((isTransientHttp || isTransientNetwork) && retries > 0) {
      const retryAfter = error.response?.headers?.['retry-after']
      const parsedSeconds = retryAfter ? parseInt(retryAfter, 10) : NaN
      const delayMs = !Number.isNaN(parsedSeconds) && parsedSeconds > 0 ? (parsedSeconds * 1000) : backoffMs
      await sleep(delayMs)
      return metacriticRequest(page, retries - 1, backoffMs * 2)
    }

    if (status && status !== 200 && !error.status) {
      const statusErr = new Error('got an incorrect status code: ' + status)
      statusErr.status = status
      throw statusErr
    }

    throw error
  }
}

async function getMovies (page = 1) {
  const resp = await metacriticRequest(page)
  const $ = cheerio.load(resp.data)
  const cards = $('[data-testid="filter-results"], .c-finderProductCard').toArray()

  const movies = cards.map(function (movie) {
    const $movie = cheerio.load(movie)

    return {
      title: $movie('[data-testid="product-title"], .c-finderProductCard_title').first().text().trim(),
      score: _.parseInt($movie('.c-siteReviewScore').first().text().trim())
    }
  })

  return _.reject(movies, function (movie) {
    return movie.title.length === 0 || _.isNaN(movie.score)
  })
}

const getAllMetacriticMovies = async function () {
  const movies = []
  let page = 1
  let movieResults = await getMovies(page)
  while (movieResults.length > 0 && page < 20) {
    movies.push(...movieResults)
    page++
    movieResults = await getMovies(page)
  }

  return movies
}

getAllMetacriticMovies.METACRITIC_TIMEOUT_MS = METACRITIC_TIMEOUT_MS

module.exports = getAllMetacriticMovies
