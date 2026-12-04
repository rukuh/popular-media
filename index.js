const Promise = require('bluebird')
const moment = require('moment')
const _ = require('lodash')
const tmdb = require('./lib/tmdb')
const omdb = require('./lib/omdb')
const metacritic = require('./lib/metacritic')
const ai = require('./lib/ai')

const getTmdb = function (tmdbId) {
  return tmdb.getMovie(tmdbId)
}

const getTmdbDetails = function (movies) {
  return Promise
    .resolve(movies)
    .mapSeries(function (movie) {
      return getTmdb(movie.id)
        .then(function (tmdbMovie) {
          return _.assign(movie, {
            tmdb_id: tmdbMovie.id,
            imdb_id: tmdbMovie.imdb_id,
            budget: tmdbMovie.budget === 0 ? null : tmdbMovie.budget,
            revenue: tmdbMovie.revenue === 0 ? null : tmdbMovie.revenue,
            top_actors: _.chain(tmdbMovie.credits.cast)
              .take(3)
              .map('name')
              .value(),
            director: tmdbMovie.credits.crew.find(c => c.job === 'Director')?.name,
            production_companies: _.map(tmdbMovie.production_companies, 'name'),
            genres: _.chain(tmdbMovie.genres)
              .map('name')
              .map(name => _.snakeCase(name).toLowerCase())
              .value()
          })
        })
    })
}

const OMDB_CONSECUTIVE_FAILURE_LIMIT = 5

const isAuthError = function (error) {
  const status = error?.status || error?.response?.status
  return status === 401 || status === 403
}

const getOmdbRatings = async function (movies, omdbClient = omdb) {
  let consecutiveFailures = 0
  let circuitOpen = false

  for (const movie of movies) {
    if (circuitOpen || !movie.imdb_id) {
      continue
    }

    try {
      const ratings = await omdbClient(movie.imdb_id)
      _.defaults(movie, ratings)
      consecutiveFailures = 0
    } catch (error) {
      if (isAuthError(error)) {
        throw error
      }
      consecutiveFailures++
      const reason = error?.code || (error?.status ? `HTTP ${error.status}` : error?.message || 'unknown error')
      console.warn(`OMDB lookup failed for ${movie.imdb_id} (${movie.title}): ${reason}`)
      if (consecutiveFailures >= OMDB_CONSECUTIVE_FAILURE_LIMIT) {
        circuitOpen = true
        console.warn(`OMDB unavailable after ${OMDB_CONSECUTIVE_FAILURE_LIMIT} consecutive failures; continuing with TMDB/Metacritic metadata.`)
      }
    }
  }

  return movies
}

const normalizeTitle = function (title) {
  return title.replace(/[^\w]/gi, '').toLowerCase()
}

const getMetacriticRatings = async function (movies, metacriticClient = metacritic) {
  try {
    const metacriticMovies = await metacriticClient()

    const mappedMovies = _.chain(metacriticMovies)
      .keyBy(m => normalizeTitle(m.title))
      .mapValues('score')
      .value()

    return movies.map(function (movie) {
      return _.assign(movie, {
        metacritic_score: mappedMovies[normalizeTitle(movie.title)]
      })
    })
  } catch (error) {
    const reason = error?.code || (error?.status ? `HTTP ${error.status}` : error?.message || 'unknown error')
    console.warn(`Metacritic lookup unavailable (${reason}); continuing with TMDB/OMDB metadata.`)
    return movies
  }
}

const evaluateMovies = async function (movies, disliked_genres = []) {
  const system = `
You are a movie critic that is given a list of movies released in the last 4 months. Your goal is to suggest and sort order the most popular movies.

You will be given a list of movies with the following details:

- Title
- Production Companies
- Release Date
- Genres
- Budget
- Revenue
- Metacritic Score (0-100)
- Rotten Tomatoes Score (0-100)
- IMDb Rating (0-10)
- IMDb Vote Count
- TMDB Score (0-10)
- TMDB Vote Count
- Top 3 actors in the movie
- Director
- Writer

When evaluating the popularity of a movie, consider:

- The budget of the movie and and how much revenue it made. Don't consider ROI, just consider how large the spend or revenue is.
- The number of votes the movie received and the rating of the movie. Be sure to consider the number of votes so that one vote does not skew the results.
- The production companies of the movie and the quality of the movies they have produced, and how well known the companies are.
- The actors & directors in the movie and how well known they are.
${!_.isEmpty(disliked_genres) ? `- I strongly dislike the following genres: ${disliked_genres.join(', ')}. You MUST be extremely aggressive in weighing these negatively. DO NOT include them unless they are generational masterpieces or once-in-a-decade standouts (e.g., Metacritic > 85, Rotten Tomatoes > 95%, or overwhelming critical consensus). If a movie is just "popular" but within these genres, exclude it.` : ''}

A null value means that the data could not be found or isn't publicly available.

Explain your reasoning first, then return the IDs of the most popular movies, in sorted order, in a JSON array. Do not use comments in the JSON.

Include, at most, 15 movies.

Your response should look similar to:
\`\`\`json
[
  123,
  456,
  789
]
\`\`\`
`

  const moviesData = movies.map(function (movie) {
    return _.pick(movie, [
      'id',
      'title',
      'production_companies',
      'release_date',
      'genres',
      'budget',
      'revenue',
      'metacritic_score',
      'imdb_rating',
      'imdb_votes',
      'rt_score',
      'vote_average',
      'vote_count',
      'top_actors',
      'director'
    ])
  })

  try {
    const response = await ai.prompt(system, JSON.stringify(moviesData))
    return _.map(response, id => movies.find(movie => movie.id === id))
  } catch (e) {
    console.error('AI movie evaluation failed, fallback to raw popularity.', e.message)
    return _.chain(movies)
      .filter(m => !!m.title)
      .orderBy(['vote_count', 'popularity'], ['desc', 'desc'])
      .take(15)
      .value()
  }
}

const sanatizeForResponse = function (movies) {
  return Promise
    .resolve(movies)
    .map(function (movie) {
      return _.pick(movie, [
        'title',
        'tmdb_id',
        'imdb_id',
        'poster_url',
        'genres'
      ])
    })
}

const filterByMinValue = function (key, value = 0) {
  return function (movies) {
    return _.filter(movies, function (movie) {
      return _.get(movie, key, 0) >= value
    })
  }
}

const filterByMaxValue = function (key, value = 0) {
  return function (movies) {
    return _.filter(movies, function (movie) {
      return _.get(movie, key, 0) <= value
    })
  }
}

const rejectArrayValues = function (key, values) {
  return function (movies) {
    if (_.isNil(values)) {
      return movies
    }

    return _.reject(movies, function (movie) {
      return values.some(value => _.get(movie, key, []).includes(value))
    })
  }
}

const calculateMovieAge = function (movies) {
  return _.map(movies, function (movie) {
    movie.age = moment().diff(movie.release_date, 'days')
    return movie
  })
}

const logger = function (movies) {
  console.table(movies, [
    'id',
    'imdb_id',
    'tmdb_id',
    'title',
    'release_date',
    'age',
    'metacritic_score',
    'imdb_rating',
    'imdb_votes',
    'rt_score',
    'popularity',
    'vote_average',
    'vote_count',
    'genre_ids',
    'genres',
    'budget',
    'revenue',
    'production_companies',
    'top_actors',
    'director',
    'writer'
  ])
}

const deduplicateMovies = function (movies) {
  return _.uniqBy(movies, 'tmdb_id')
}

module.exports = (function () {
  //
  // Class builder functions to help cache content but be
  // able to filter after the fact with options
  //
  let allMovies = null
  let cacheTime = null
  const CACHE_TTL = 12 * 60 * 60 * 1000 // 12 Hours

  const getMovies = function (clearCache = false) {
    const now = Date.now()
    if (clearCache || !cacheTime || (now - cacheTime) > CACHE_TTL) {
      allMovies = null
      cacheTime = null
    }

    if (allMovies) {
      return allMovies
    }

    return Promise
      .resolve(tmdb.getMovies())
      .then(calculateMovieAge)
      .then(filterByMaxValue('age', 120))
      .then(filterByMinValue('age', 0))
      .then(getTmdbDetails)
      .then(getMetacriticRatings)
      .then(getOmdbRatings)
      .tap(logger)
      .tap(function (movies) {
        allMovies = movies
        cacheTime = Date.now()
      })
  }

  const parseArrayOrString = function (val) {
    if (!val) return []
    if (Array.isArray(val)) {
      return val.flatMap(v => typeof v === 'string' ? v.split(',') : []).map(s => s.trim().toLowerCase())
    }
    if (typeof val === 'string') {
      return val.split(',').map(s => s.trim().toLowerCase())
    }
    return []
  }

  const ListBuilder = function () {}

  ListBuilder.prototype.filter = function (opts = {}) {
    const clearCache = opts.clear_cache === 'true'
    const excludeGenres = parseArrayOrString(opts.exclude_genres)
    return Promise
      .resolve(getMovies(clearCache))
      .then(deduplicateMovies)
      .then(filterByMinValue('metacritic_score', opts.min_metacritic_score))
      .then(filterByMinValue('rt_score', opts.min_rt_score))
      .then(filterByMinValue('imdb_rating', opts.min_imdb_rating))
      .then(rejectArrayValues('genres', excludeGenres.length > 0 ? excludeGenres : undefined))
      .then(sanatizeForResponse)
  }

  ListBuilder.prototype.evaluate = function (opts = {}) {
    const clearCache = opts.clear_cache === 'true'
    const limit = opts.limit ? parseInt(opts.limit, 10) : undefined
    const excludeGenres = parseArrayOrString(opts.exclude_genres)
    const disliked_genres = parseArrayOrString(opts.disliked_genres)

    return Promise
      .resolve(getMovies(clearCache))
      .then(deduplicateMovies)
      .then(rejectArrayValues('genres', excludeGenres.length > 0 ? excludeGenres : undefined))
      .then(movies => evaluateMovies(movies, disliked_genres))
      .then(function (movies) {
        return limit ? _.take(movies, limit) : movies
      })
      .then(sanatizeForResponse)
  }

  ListBuilder.prototype.dump = function () {
    return allMovies
  }

  ListBuilder._getOmdbRatings = getOmdbRatings
  ListBuilder._getMetacriticRatings = getMetacriticRatings

  return ListBuilder
})()

