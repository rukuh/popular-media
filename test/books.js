/* eslint-env mocha */
const expect = require('must')
const axios = require('axios')
const hardcover = require('../lib/books/hardcover')

describe('books - hardcover client', function () {
  this.timeout(10000)

  let originalPost

  beforeEach(function () {
    originalPost = axios.post
  })

  afterEach(function () {
    axios.post = originalPost
  })

  it('should return data on successful GraphQL response', async function () {
    axios.post = async () => ({
      data: {
        data: { lists: [{ id: 123, slug: 'trending' }] }
      }
    })

    const res = await hardcover.graphqlRequest('query { lists { id } }')
    expect(res).to.be.an.object()
    expect(res.lists[0].id).to.equal(123)
  })

  it('should throw immediately if GraphQL response contains errors array', async function () {
    axios.post = async () => ({
      data: {
        errors: [{ message: 'Field not found' }]
      }
    })

    let caught = null
    try {
      await hardcover.graphqlRequest('query { invalid }')
    } catch (err) {
      caught = err
    }
    expect(caught).to.not.be.null()
    expect(caught.message).to.contain('Field not found')
  })

  it('should retry and succeed after receiving HTTP 429 rate limit', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      if (callCount === 1) {
        const err = new Error('Request failed with status code 429')
        err.response = {
          status: 429,
          headers: { 'retry-after': '1' }
        }
        throw err
      }
      return {
        data: {
          data: { status: 'recovered_from_rate_limit' }
        }
      }
    }

    const res = await hardcover.graphqlRequest('query { test }', {}, 2, 50)
    expect(callCount).to.equal(2)
    expect(res.status).to.equal('recovered_from_rate_limit')
  })

  it('should handle non-integer HTTP-date retry-after header without NaN delay', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      if (callCount === 1) {
        const err = new Error('Rate limit')
        err.response = {
          status: 429,
          headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }
        }
        throw err
      }
      return {
        data: {
          data: { success: true }
        }
      }
    }

    const res = await hardcover.graphqlRequest('query { test }', {}, 2, 50)
    expect(callCount).to.equal(2)
    expect(res.success).to.be.true()
  })

  it('should retry on transient 502/503 errors and socket drops', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      if (callCount === 1) {
        const err = new Error('Bad Gateway')
        err.response = { status: 502, headers: {} }
        throw err
      }
      if (callCount === 2) {
        const err = new Error('socket hang up')
        err.code = 'ECONNRESET'
        throw err
      }
      return {
        data: {
          data: { recovered: true }
        }
      }
    }

    const res = await hardcover.graphqlRequest('query { test }', {}, 3, 50)
    expect(callCount).to.equal(3)
    expect(res.recovered).to.be.true()
  })

  it('should throw immediately without retrying on 400 Bad Request or 401 Unauthorized', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      const err = new Error('Unauthorized')
      err.response = { status: 401, headers: {} }
      throw err
    }

    let caught = null
    try {
      await hardcover.graphqlRequest('query { test }', {}, 3, 50)
    } catch (err) {
      caught = err
    }

    expect(caught).to.not.be.null()
    expect(callCount).to.equal(1) // No retries for 401
  })

  it('should throw immediately without retrying on 403 insufficient_scope', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      const err = new Error('Forbidden')
      err.response = {
        status: 403,
        headers: { 'www-authenticate': 'Bearer realm="hardcover", error="insufficient_scope"' },
        data: { error: 'insufficient_scope', error_description: 'Missing scopes: read:catalog' }
      }
      throw err
    }

    let caught = null
    try {
      await hardcover.graphqlRequest('query { test }', {}, 3, 50)
    } catch (err) {
      caught = err
    }

    expect(caught).to.not.be.null()
    expect(caught.isInsufficientScope).to.be.true()
    expect(callCount).to.equal(1) // No retries for insufficient_scope
  })

  it('should retry and succeed after receiving HTTP 403 rate limit / forbidden response', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      if (callCount === 1) {
        const err = new Error('Request failed with status code 403')
        err.response = { status: 403, headers: {} }
        throw err
      }
      return {
        data: {
          data: { status: 'recovered_from_403' }
        }
      }
    }

    const res = await hardcover.graphqlRequest('query { test }', {}, 2, 50)
    expect(callCount).to.equal(2)
    expect(res.status).to.equal('recovered_from_403')
  })

  it('should retry through consecutive 429 and 403 rate limit responses', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      if (callCount === 1) {
        const err = new Error('Request failed with status code 429')
        err.response = { status: 429, headers: { 'retry-after': '1' } }
        throw err
      }
      if (callCount === 2) {
        const err = new Error('Request failed with status code 403')
        err.response = { status: 403, headers: {} }
        throw err
      }
      return {
        data: {
          data: { status: 'recovered_from_consecutive_rate_limits' }
        }
      }
    }

    const res = await hardcover.graphqlRequest('query { test }', {}, 3, 50)
    expect(callCount).to.equal(3)
    expect(res.status).to.equal('recovered_from_consecutive_rate_limits')
  })

  it('should retry and succeed on transient Hasura webhook GraphQL errors', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      if (callCount === 1) {
        return {
          data: {
            errors: [{
              message: 'not a valid json response from webhook',
              extensions: { path: '$', code: 'unexpected' }
            }]
          }
        }
      }
      return {
        data: {
          data: { delete_list_book: { id: 10419177 } }
        }
      }
    }

    const res = await hardcover.graphqlRequest('mutation { delete_list_book(id: 10419177) { id } }', {}, 3, 25)
    expect(callCount).to.equal(2)
    expect(res.delete_list_book.id).to.equal(10419177)
  })

  it('should retry and succeed on non-JSON HTTP 200 responses', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      if (callCount === 1) {
        return { data: '<html>502 Bad Gateway</html>' }
      }
      return {
        data: {
          data: { ok: true }
        }
      }
    }

    const res = await hardcover.graphqlRequest('query { test }', {}, 2, 25)
    expect(callCount).to.equal(2)
    expect(res.ok).to.be.true()
  })

  it('should throw immediately without retrying on non-transient GraphQL error codes', async function () {
    let callCount = 0
    axios.post = async () => {
      callCount++
      return {
        data: {
          errors: [{
            message: 'webhook access denied timeout',
            extensions: { path: '$', code: 'access-denied' }
          }]
        }
      }
    }

    let caught = null
    try {
      await hardcover.graphqlRequest('query { test }', {}, 3, 25)
    } catch (err) {
      caught = err
    }

    expect(caught).to.not.be.null()
    expect(callCount).to.equal(1)
  })
})

describe('books - chaptarr client', function () {
  const chaptarr = require('../lib/books/chaptarr')

  it('should lookup a book and return candidate', async function () {
    const mockClient = {
      get: async (url, config) => {
        expect(url).to.equal('/book/lookup')
        expect(config.params.term).to.equal('isbn:9780593135204')
        return {
          data: [
            { id: 10, title: 'Project Hail Mary', foreignBookId: 'gr:79106958' }
          ]
        }
      }
    }

    const book = await chaptarr.lookupBook(mockClient, 'isbn:9780593135204')
    expect(book).to.not.be.null()
    expect(book.title).to.equal('Project Hail Mary')
  })

  it('should return null when lookup finds no books or errors', async function () {
    const mockClientEmpty = {
      get: async () => ({ data: [] })
    }
    const resEmpty = await chaptarr.lookupBook(mockClientEmpty, 'unknown')
    expect(resEmpty).to.be.null()

    const mockClientError = {
      get: async () => {
        throw new Error('Network timeout')
      }
    }
    const resError = await chaptarr.lookupBook(mockClientError, 'error')
    expect(resError).to.be.null()
  })

  it('should select authentic book candidate over summaries and discussion guides', async function () {
    const candidates = [
      {
        id: 1,
        title: 'Summary: "Verity" by Colleen Hoover | Discussion Prompts',
        author: { authorName: 'bestof.me' },
        ratings: { votes: 53 }
      },
      {
        id: 2,
        title: 'Compendium of Verity: By colleen Hoover',
        author: { authorName: 'marvel james' },
        ratings: { votes: 4 }
      },
      {
        id: 3,
        title: 'Verity',
        author: { authorName: 'Colleen Hoover' },
        ratings: { votes: 4277009 }
      }
    ]

    const mockClient = {
      get: async () => ({ data: candidates })
    }

    const selected = await chaptarr.lookupBook(mockClient, 'VERITY Colleen Hoover', {
      title: 'VERITY',
      author: 'Colleen Hoover'
    })

    expect(selected).to.not.be.null()
    expect(selected.id).to.equal(3)
    expect(selected.title).to.equal('Verity')
    expect(selected.author.authorName).to.equal('Colleen Hoover')
  })

  it('should select standalone book over omnibus collection or unknown author', async function () {
    const candidates = [
      {
        id: 10,
        title: 'The Empyrean Wing and Claw Series Standard Edition 4-Book Collection: Fourth Wing, Iron Flame, Onyx Storm, Threshing Day by Rebecca Yarros',
        author: { authorName: 'Rebecca Yarros' },
        ratings: { votes: 1174 }
      },
      {
        id: 11,
        title: 'Threshing Day (The Empyrean, #3.5)',
        author: { authorName: 'Rebecca Yarros' },
        ratings: { votes: 279803 }
      }
    ]

    const best = chaptarr.findBestCandidate(candidates, {
      title: 'THRESHING DAY',
      author: 'Rebecca Yarros'
    })

    expect(best).to.not.be.null()
    expect(best.id).to.equal(11)
    expect(best.title).to.equal('Threshing Day (The Empyrean, #3.5)')

    const unknownAuthorCandidates = [
      { id: 20, title: 'Theo of Golden by Allen Levi', author: { authorName: 'Unknown Author' }, ratings: { votes: 0 } },
      { id: 21, title: 'Theo of Golden', author: { authorName: 'Allen Levi' }, ratings: { votes: 683671 } }
    ]

    const bestTheo = chaptarr.findBestCandidate(unknownAuthorCandidates, {
      title: 'THEO OF GOLDEN',
      author: 'Allen Levi'
    })

    expect(bestTheo).to.not.be.null()
    expect(bestTheo.id).to.equal(21)
    expect(bestTheo.title).to.equal('Theo of Golden')
  })

  it('should post book with correct ebook payload to /book', async function () {
    let postedPayload = null
    const mockClient = {
      post: async (url, payload) => {
        expect(url).to.equal('/book')
        postedPayload = payload
        return {
          data: {
            id: 99,
            title: payload.title
          }
        }
      }
    }

    const candidate = {
      title: 'The Women',
      author: { authorName: 'Kristin Hannah' }
    }

    mockClient.put = async (url, payload) => ({ data: { id: 99, ...payload } })
    mockClient.post = async (url, payload) => {
      if (url === '/command') return { data: { status: 'queued' } }
      expect(url).to.equal('/book')
      postedPayload = payload
      return {
        data: {
          id: 99,
          title: payload.title,
          monitored: true,
          ebookMonitored: true
        }
      }
    }

    const added = await chaptarr.addBook(mockClient, candidate)
    expect(added.id).to.equal(99)
    expect(postedPayload.mediaType).to.equal('ebook')
    expect(postedPayload.ebookMonitored).to.be.true()
    expect(postedPayload.monitored).to.be.true()
    expect(postedPayload.audiobookMonitored).to.be.false()
    expect(postedPayload.author.ebookRootFolderPath).to.equal('/media/Books')
    expect(postedPayload.author.ebookQualityProfileId).to.equal(1)
    expect(postedPayload.author.ebookMetadataProfileId).to.equal(2)
    expect(postedPayload.author.ebookMonitorExisting).to.equal(2)
    expect(postedPayload.author.ebookMonitorFuture).to.be.false()
    expect(postedPayload.addOptions.searchForNewBook).to.be.true()
  })

  it('should post book with correct audiobook payload to /book when mediaType is audiobook', async function () {
    let postedPayload = null
    const mockClient = {
      get: async () => ({
        data: {
          id: 123,
          audiobookMonitorFuture: false,
          audiobookMonitorExisting: 2,
          ebookMonitorFuture: false,
          ebookMonitorExisting: 2
        }
      })
    }

    const candidate = {
      title: 'Project Hail Mary',
      author: { authorName: 'Andy Weir' }
    }

    mockClient.put = async (url, payload) => ({ data: { id: 101, ...payload } })
    mockClient.post = async (url, payload) => {
      if (url === '/command') return { data: { status: 'queued' } }
      expect(url).to.equal('/book')
      postedPayload = payload
      return {
        data: {
          id: 101,
          title: payload.title,
          monitored: true,
          audiobookMonitored: true
        }
      }
    }

    const added = await chaptarr.addBook(mockClient, candidate, 'audiobook')
    expect(added.id).to.equal(101)
    expect(postedPayload.mediaType).to.equal('audiobook')
    expect(postedPayload.audiobookMonitored).to.be.true()
    expect(postedPayload.monitored).to.be.true()
    expect(postedPayload.ebookMonitored).to.be.false()
    expect(postedPayload.author.audiobookRootFolderPath).to.equal('/media/Audiobooks')
    expect(postedPayload.author.audiobookQualityProfileId).to.equal(2)
    expect(postedPayload.author.audiobookMetadataProfileId).to.equal(1)
    expect(postedPayload.author.audiobookMonitorExisting).to.equal(2)
    expect(postedPayload.author.audiobookMonitorFuture).to.be.false()
    expect(postedPayload.addOptions.searchForNewBook).to.be.true()
  })

  it('should ensure author has future and existing book monitoring disabled', async function () {
    let authorUpdated = false
    const mockClient = {
      get: async (url) => {
        expect(url).to.equal('/author/123')
        return {
          data: {
            id: 123,
            authorName: 'Test Author',
            ebookMonitorFuture: true,
            ebookMonitorExisting: 0
          }
        }
      },
      put: async (url, payload) => {
        expect(url).to.equal('/author/123')
        expect(payload.ebookMonitorFuture).to.be.false()
        expect(payload.ebookMonitorExisting).to.equal(2)
        authorUpdated = true
        return { data: payload }
      }
    }

    await chaptarr.ensureAuthorUnmonitored(mockClient, 123)
    expect(authorUpdated).to.be.true()
  })

  it('should ensure author has audiobook monitoring disabled when mediaType is audiobook', async function () {
    let authorUpdated = false
    const mockClient = {
      get: async (url) => {
        expect(url).to.equal('/author/123')
        return {
          data: {
            id: 123,
            authorName: 'Test Author',
            ebookMonitorFuture: false,
            ebookMonitorExisting: 2,
            audiobookMonitorFuture: true,
            audiobookMonitorExisting: 0
          }
        }
      },
      put: async (url, payload) => {
        expect(url).to.equal('/author/123')
        expect(payload.audiobookMonitorFuture).to.be.false()
        expect(payload.audiobookMonitorExisting).to.equal(2)
        authorUpdated = true
        return { data: payload }
      }
    }

    await chaptarr.ensureAuthorUnmonitored(mockClient, 123, 'audiobook')
    expect(authorUpdated).to.be.true()
  })

  it('should skip updating author if already configured with monitoring disabled', async function () {
    let putCalled = false
    const mockClient = {
      get: async () => ({
        data: {
          id: 123,
          ebookMonitorFuture: false,
          ebookMonitorExisting: 2
        }
      }),
      put: async () => {
        putCalled = true
      }
    }

    await chaptarr.ensureAuthorUnmonitored(mockClient, 123)
    expect(putCalled).to.be.false()
  })

  it('should sync books list resolving by ISBN first then title', async function () {
    process.env.CHAPTARR_API_KEY = 'test_key'
    const nytBooks = [
      { title: 'Book 1', author: 'Author 1', isbn13: '1111111111111' },
      { title: 'Book 2', author: 'Author 2', isbn13: null, isbn10: null }
    ]

    const lookups = []
    const posts = []

    const origGetClient = chaptarr.getClient
    chaptarr.getClient = () => ({
      get: async (url, config) => {
        lookups.push(config.params.term)
        return {
          data: [{ title: config.params.term, author: { authorName: 'Author' } }]
        }
      },
      post: async (url, payload) => {
        posts.push(payload.title)
        return { data: { id: 100 + posts.length, title: payload.title, monitored: true, ebookMonitored: true } }
      },
      put: async (url, payload) => ({ data: payload })
    })

    try {
      const res = await chaptarr.syncBooks(nytBooks)
      expect(res.status).to.equal('success')
      expect(res.matched_count).to.equal(2)
      expect(res.synced_count).to.equal(2)
      expect(lookups[0]).to.equal('isbn:1111111111111')
      expect(lookups[1]).to.equal('Book 2 Author 2')
    } finally {
      chaptarr.getClient = origGetClient
    }
  })

  it('should sync books list as audiobooks when specified', async function () {
    process.env.CHAPTARR_API_KEY = 'test_key'
    const nytBooks = [
      { title: 'Audio Book 1', author: 'Author 1', isbn13: '9999999999999' }
    ]

    let postedPayload = null
    const origGetClient = chaptarr.getClient
    chaptarr.getClient = () => ({
      get: async (url) => {
        if (url.startsWith('/author/')) {
          return { data: { id: 50, audiobookMonitorFuture: false, audiobookMonitorExisting: 2 } }
        }
        return { data: [{ title: 'Audio Book 1', author: { authorName: 'Author 1' } }] }
      },
      post: async (url, payload) => {
        if (url === '/book') {
          postedPayload = payload
          return { data: { id: 500, title: payload.title, monitored: true, audiobookMonitored: true, authorId: 50 } }
        }
        return { data: { status: 'queued' } }
      },
      put: async (url, payload) => ({ data: payload })
    })

    try {
      const res = await chaptarr.syncBooks(nytBooks, { mediaType: 'audiobook' })
      expect(res.status).to.equal('success')
      expect(res.mediaType).to.equal('audiobook')
      expect(res.synced_count).to.equal(1)
      expect(postedPayload.mediaType).to.equal('audiobook')
      expect(postedPayload.audiobookMonitored).to.be.true()
    } finally {
      chaptarr.getClient = origGetClient
    }
  })

  it('should handle 400 Bad Request error from Chaptarr gracefully without failing overall sync', async function () {
    process.env.CHAPTARR_API_KEY = 'test_key'
    const nytBooks = [
      { title: 'Failing Book', author: 'Author 1', isbn13: '1111111111111' },
      { title: 'Working Book', author: 'Author 2', isbn13: '2222222222222' }
    ]

    const origGetClient = chaptarr.getClient
    chaptarr.getClient = () => ({
      get: async (url, config) => {
        if (url.startsWith('/author/')) {
          return { data: { id: 50, audiobookMonitorFuture: false, audiobookMonitorExisting: 2 } }
        }
        const term = config?.params?.term || ''
        if (term.includes('1111111111111') || term.includes('Failing Book')) {
          return { data: [{ title: 'Failing Book', author: { authorName: 'Author 1' } }] }
        }
        return { data: [{ title: 'Working Book', author: { authorName: 'Author 2' } }] }
      },
      post: async (url, payload) => {
        if (url === '/book') {
          if (payload.title === 'Failing Book') {
            const err = new Error('Request failed with status code 400')
            err.response = { status: 400, data: { message: 'No audiobook edition survived metadata profile filtering' } }
            throw err
          }
          return { data: { id: 501, title: payload.title, monitored: true, audiobookMonitored: true } }
        }
        return { data: { status: 'queued' } }
      },
      put: async (url, payload) => ({ data: payload })
    })

    try {
      const res = await chaptarr.syncBooks(nytBooks, { mediaType: 'audiobook' })
      expect(res.status).to.equal('success')
      expect(res.matched_count).to.equal(2)
      expect(res.synced_count).to.equal(1)
      expect(res.books[0].id).to.equal(501)
    } finally {
      chaptarr.getClient = origGetClient
    }
  })
})

describe('books - BooksIndex', function () {
  const BooksIndex = require('../lib/books/index')
  const nyt = require('../lib/books/nyt')
  const chaptarr = require('../lib/books/chaptarr')

  let origGetBestSellers
  let origToken
  let origListId

  beforeEach(function () {
    origGetBestSellers = nyt.getBestSellers
    origToken = process.env.HARDCOVER_API_TOKEN
    origListId = process.env.HARDCOVER_LIST_ID
    process.env.HARDCOVER_API_TOKEN = 'mock_hc_token'
    process.env.HARDCOVER_LIST_ID = 'mock_list_slug'
  })

  afterEach(function () {
    nyt.getBestSellers = origGetBestSellers
    process.env.HARDCOVER_API_TOKEN = origToken
    process.env.HARDCOVER_LIST_ID = origListId
  })

  it('should evaluate books using NYT best sellers list', async function () {
    const mockBooks = [
      { title: 'The Women', author: 'Kristin Hannah' },
      { title: 'Fourth Wing', author: 'Rebecca Yarros' }
    ]
    nyt.getBestSellers = async (list) => {
      expect(list).to.equal('combined-print-and-e-book-fiction')
      return mockBooks
    }

    const booksIndex = new BooksIndex()
    const result = await booksIndex.evaluate()
    expect(result).to.eql(mockBooks)
  })

  it('should allow custom list in evaluate', async function () {
    nyt.getBestSellers = async (list) => {
      expect(list).to.equal('hardcover-fiction')
      return [{ title: 'Custom Book', author: 'Author' }]
    }

    const booksIndex = new BooksIndex()
    const result = await booksIndex.evaluate({ list: 'hardcover-fiction' })
    expect(result).to.have.length(1)
    expect(result[0].title).to.equal('Custom Book')
  })

  it('should run sync successfully orchestrating NYT, Hardcover, and Chaptarr', async function () {
    const mockBooks = [{ title: 'Book 1', author: 'Author 1' }]
    nyt.getBestSellers = async () => mockBooks

    const booksIndex = new BooksIndex()
    booksIndex.syncHardcover = async (books) => {
      expect(books).to.eql(mockBooks)
      return { status: 'success', matched_count: 1 }
    }

    const origSyncBooks = chaptarr.syncBooks
    chaptarr.syncBooks = async (books) => {
      expect(books).to.eql(mockBooks)
      return { status: 'success', matched_count: 1, synced_count: 1 }
    }

    try {
      const result = await booksIndex.sync()
      expect(result.status).to.equal('success')
      expect(result.nyt_count).to.equal(1)
      expect(result.books).to.eql(mockBooks)
      expect(result.hardcover.status).to.equal('success')
      expect(result.chaptarr.status).to.equal('success')
    } finally {
      chaptarr.syncBooks = origSyncBooks
    }
  })

  it('should perform dual sync with distinct fiction and audio lists', async function () {
    const fictionBooks = [{ title: 'Fiction Book', author: 'Author 1' }]
    const audioBooks = [{ title: 'Audio Book', author: 'Author 2' }]

    nyt.getBestSellers = async (list) => {
      if (list === 'combined-print-and-e-book-fiction') return fictionBooks
      if (list === 'audio-fiction') return audioBooks
      return []
    }

    const booksIndex = new BooksIndex()
    let hardcoverListCalled = null
    booksIndex.syncHardcover = async (books, slug) => {
      hardcoverListCalled = slug
      return { status: 'success', matched_count: books.length }
    }

    const syncCalls = []
    const origSyncBooks = chaptarr.syncBooks
    chaptarr.syncBooks = async (books, options) => {
      syncCalls.push({ books, options })
      return { status: 'success', matched_count: books.length, synced_count: books.length }
    }

    try {
      const result = await booksIndex.sync()
      expect(result.status).to.equal('success')
      expect(result.fiction.count).to.equal(1)
      expect(result.fiction.books).to.eql(fictionBooks)
      expect(result.audio.count).to.equal(1)
      expect(result.audio.books).to.eql(audioBooks)
      expect(syncCalls).to.have.length(2)
      expect(syncCalls[0].options.mediaType).to.equal('ebook')
      expect(syncCalls[1].options.mediaType).to.equal('audiobook')
    } finally {
      chaptarr.syncBooks = origSyncBooks
    }
  })

  it('should abort and return skipped status when Hardcover token encounters insufficient_scope without processing remaining books', async function () {
    const origGetList = hardcover.getListIdAndBooks
    const origGetISBN = hardcover.getBookByISBN
    const origReplace = hardcover.replaceBooksInList

    let isbnCalls = 0
    let replaceCalled = false

    hardcover.getListIdAndBooks = async () => ({ id: 555, listBooks: [{ id: 1 }, { id: 2 }] })
    hardcover.getBookByISBN = async () => {
      isbnCalls++
      const err = new Error('Hardcover API token lacks required scope: Missing scopes: read:catalog')
      err.isInsufficientScope = true
      throw err
    }
    hardcover.replaceBooksInList = async () => {
      replaceCalled = true
      return { status: 'success' }
    }

    try {
      const booksIndex = new BooksIndex()
      const nytBooks = [
        { title: 'Book 1', author: 'Author 1', isbn13: '111' },
        { title: 'Book 2', author: 'Author 2', isbn13: '222' }
      ]
      const res = await booksIndex.syncHardcover(nytBooks)
      expect(res.status).to.equal('skipped')
      expect(res.reason).to.equal('insufficient_scope')
      expect(isbnCalls).to.equal(1)
      expect(replaceCalled).to.be.false()
    } finally {
      hardcover.getListIdAndBooks = origGetList
      hardcover.getBookByISBN = origGetISBN
      hardcover.replaceBooksInList = origReplace
    }
  })

  it('should abort Hardcover list replacement if zero books matched from non-empty NYT list (safety threshold safeguard)', async function () {
    const origGetList = hardcover.getListIdAndBooks
    const origGetISBN = hardcover.getBookByISBN
    const origSearch = hardcover.searchBookByTitleAuthor
    const origReplace = hardcover.replaceBooksInList

    let replaceCalled = false

    hardcover.getListIdAndBooks = async () => ({ id: 555, listBooks: [{ id: 1 }, { id: 2 }] })
    hardcover.getBookByISBN = async () => null
    hardcover.searchBookByTitleAuthor = async () => null
    hardcover.replaceBooksInList = async () => {
      replaceCalled = true
      return { status: 'success' }
    }

    try {
      const booksIndex = new BooksIndex()
      const nytBooks = [
        { title: 'Book 1', author: 'Author 1', isbn13: '111' }
      ]
      const res = await booksIndex.syncHardcover(nytBooks)
      expect(res.status).to.equal('skipped')
      expect(res.reason).to.equal('zero_matches_safety_abort')
      expect(replaceCalled).to.be.false()
    } finally {
      hardcover.getListIdAndBooks = origGetList
      hardcover.getBookByISBN = origGetISBN
      hardcover.searchBookByTitleAuthor = origSearch
      hardcover.replaceBooksInList = origReplace
    }
  })
})
