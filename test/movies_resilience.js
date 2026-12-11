/* eslint-env mocha */
const expect = require('must')
const axios = require('axios')
const omdb = require('../lib/omdb')
const tmdb = require('../lib/tmdb')
const Index = require('../index')

describe('movies - upstream timeout, retry, and graceful degradation', function () {
  let originalGet

  beforeEach(function () {
    originalGet = axios.get
  })

  afterEach(function () {
    axios.get = originalGet
  })

  it('should use HTTPS, configure timeout, and retry transient ETIMEDOUT on OMDB', async function () {
    let calls = 0
    let capturedUrl = null
    let capturedConfig = null

    axios.get = async (url, config) => {
      calls++
      capturedUrl = url
      capturedConfig = config
      if (calls === 1) {
        const err = new Error('connect ETIMEDOUT 172.66.150.8:443')
        err.code = 'ETIMEDOUT'
        throw err
      }
      return {
        status: 200,
        data: {
          imdbRating: '7.8',
          imdbVotes: '12,345',
          Metascore: '81',
          Ratings: [{ Source: 'Rotten Tomatoes', Value: '92%' }]
        }
      }
    }

    const result = await omdb('tt1234567', 2, 10)
    expect(calls).to.equal(2)
    expect(capturedUrl).to.equal('https://www.omdbapi.com/')
    expect(capturedConfig.timeout).to.equal(omdb.OMDB_TIMEOUT_MS)
    expect(result).to.eql({
      imdb_rating: 7.8,
      imdb_votes: 12345,
      metacritic_score: 81,
      rt_score: 92
    })
  })

  it('should not retry 401 auth errors from OMDB and should preserve status code', async function () {
    let calls = 0
    axios.get = async () => {
      calls++
      const err = new Error('Request failed with status code 401')
      err.response = { status: 401, headers: {} }
      throw err
    }

    let caught = null
    try {
      await omdb('tt1234567', 2, 10)
    } catch (e) {
      caught = e
    }

    expect(calls).to.equal(1)
    expect(caught).to.not.be.null()
    expect(caught.status).to.equal(401)
    expect(caught.message).to.equal('OMDB responded with 401 instead of 200')
  })

  it('should skip HTTP requests when imdbId is missing and parse N/A ratings as null', async function () {
    let calls = 0
    axios.get = async () => {
      calls++
      return {
        status: 200,
        data: {
          imdbRating: 'N/A',
          imdbVotes: 'N/A',
          Metascore: 'N/A',
          Ratings: []
        }
      }
    }

    const emptyResult = await omdb(null)
    expect(calls).to.equal(0)
    expect(emptyResult).to.eql({
      imdb_rating: null,
      imdb_votes: null,
      metacritic_score: null,
      rt_score: null
    })

    const naResult = await omdb('tt0000001', 1, 10)
    expect(calls).to.equal(1)
    expect(naResult).to.eql({
      imdb_rating: null,
      imdb_votes: null,
      metacritic_score: null,
      rt_score: null
    })
  })

  it('should use HTTPS, configure timeout, and retry transient ETIMEDOUT on TMDB', async function () {
    let calls = 0
    let capturedUrl = null
    let capturedConfig = null

    axios.get = async (url, config) => {
      calls++
      capturedUrl = url
      capturedConfig = config
      if (calls === 1) {
        const err = new Error('connect ETIMEDOUT')
        err.code = 'ETIMEDOUT'
        throw err
      }
      return {
        status: 200,
        data: {
          id: 661374,
          imdb_id: 'tt11564570'
        }
      }
    }

    const movie = await tmdb.getMovie(661374)
    expect(calls).to.equal(2)
    expect(capturedUrl).to.equal('https://api.themoviedb.org/3/movie/661374')
    expect(capturedConfig.timeout).to.equal(tmdb.TMDB_TIMEOUT_MS)
    expect(movie.imdb_id).to.equal('tt11564570')
  })

  it('should constrain TMDB discover by primary_release_date.gte to exclude old re-releases', async function () {
    let capturedParams = null

    axios.get = async (url, config) => {
      capturedParams = config.params
      return {
        status: 200,
        data: {
          page: 1,
          total_pages: 1,
          results: []
        }
      }
    }

    await tmdb.getMovies()
    expect(capturedParams.region).to.equal('US')
    expect(capturedParams['release_date.gte']).to.match(/^\d{4}-\d{2}-\d{2}$/)
    expect(capturedParams['release_date.lte']).to.match(/^\d{4}-\d{2}-\d{2}$/)
    expect(capturedParams['primary_release_date.gte']).to.match(/^\d{4}-\d{2}-\d{2}$/)
    expect(capturedParams['primary_release_date.gte'] < capturedParams['release_date.gte']).to.be.true()
  })

  it('should continue enriching remaining movies when a single OMDB lookup times out', async function () {
    const movies = [
      { title: 'Movie A', imdb_id: 'tt0000001' },
      { title: 'Movie B', imdb_id: 'tt0000002' },
      { title: 'Movie C', imdb_id: 'tt0000003' }
    ]

    const mockOmdb = async (imdbId) => {
      if (imdbId === 'tt0000002') {
        const err = new Error('connect ETIMEDOUT 172.66.150.8:443')
        err.code = 'ETIMEDOUT'
        throw err
      }
      return { imdb_rating: 8.1, imdb_votes: 5000, metacritic_score: 75, rt_score: 88 }
    }

    const enriched = await Index._getOmdbRatings(movies, mockOmdb)
    expect(enriched.length).to.equal(3)
    expect(enriched[0].imdb_rating).to.equal(8.1)
    expect(enriched[1].imdb_rating).to.be.undefined()
    expect(enriched[2].imdb_rating).to.equal(8.1)
  })

  it('should open OMDB circuit breaker after 5 consecutive failures', async function () {
    const movies = Array.from({ length: 10 }, (_, idx) => ({
      title: `Movie ${idx + 1}`,
      imdb_id: `tt000000${idx + 1}`
    }))

    let calls = 0
    const failingOmdb = async () => {
      calls++
      const err = new Error('connect ETIMEDOUT 172.66.150.8:443')
      err.code = 'ETIMEDOUT'
      throw err
    }

    const result = await Index._getOmdbRatings(movies, failingOmdb)
    expect(calls).to.equal(5)
    expect(result.length).to.equal(10)
  })

  it('should propagate OMDB 401 auth errors rather than swallowing them', async function () {
    const movies = [{ title: 'Movie A', imdb_id: 'tt0000001' }]
    const authFailOmdb = async () => {
      const err = new Error('OMDB responded with 401 instead of 200')
      err.status = 401
      throw err
    }

    let caught = null
    try {
      await Index._getOmdbRatings(movies, authFailOmdb)
    } catch (e) {
      caught = e
    }

    expect(caught).to.not.be.null()
    expect(caught.status).to.equal(401)
  })

  it('should degrade gracefully when Metacritic lookup fails', async function () {
    const movies = [{ title: 'Movie A', imdb_id: 'tt0000001' }]
    const failingMetacritic = async () => {
      const err = new Error('connect ETIMEDOUT')
      err.code = 'ETIMEDOUT'
      throw err
    }

    const result = await Index._getMetacriticRatings(movies, failingMetacritic)
    expect(result).to.eql(movies)
  })
})
