const axios = require('axios')
const Promise = require('bluebird')

const HARDCOVER_API_TOKEN = process.env.HARDCOVER_API_TOKEN
const GRAPHQL_ENDPOINT = 'https://api.hardcover.app/v1/graphql'

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

const TRANSIENT_GRAPHQL_PATTERNS = [
  /not a valid json response from webhook/i,
  /http exception when calling webhook/i,
  /connection error/i,
  /timeout/i,
  /rate limit/i
]

const NON_TRANSIENT_GRAPHQL_CODES = new Set([
  'validation-failed',
  'access-denied',
  'invalid-jwt',
  'parse-failed',
  'constraint-violation'
])

const isTransientGraphQLError = (errors) => {
  if (!Array.isArray(errors) || errors.length === 0) return false
  return errors.every(err => {
    const msg = typeof err?.message === 'string' ? err.message : ''
    const code = err?.extensions?.code || ''
    if (NON_TRANSIENT_GRAPHQL_CODES.has(code)) {
      return false
    }
    return TRANSIENT_GRAPHQL_PATTERNS.some(pattern => pattern.test(msg))
  })
}

const graphqlRequest = async (query, variables = {}, retries = 4, backoffMs = 2000) => {
  try {
    const response = await axios.post(
      GRAPHQL_ENDPOINT,
      { query, variables },
      {
        timeout: 30000,
        headers: {
          Authorization: `Bearer ${HARDCOVER_API_TOKEN}`,
          'Content-Type': 'application/json',
          'User-Agent': 'popular-media/1.0'
        }
      }
    )

    if (!response.data || typeof response.data !== 'object') {
      const invalidRespErr = new Error('Hardcover API returned a non-JSON response')
      invalidRespErr.isTransientGraphQLError = true
      throw invalidRespErr
    }

    if (response.data.errors) {
      const gqlErr = new Error(JSON.stringify(response.data.errors))
      gqlErr.graphqlErrors = response.data.errors
      gqlErr.isTransientGraphQLError = isTransientGraphQLError(response.data.errors)
      throw gqlErr
    }

    return response.data.data
  } catch (error) {
    const status = error.response?.status
    const isTransient5xx = status >= 500 && status <= 504
    const isNetworkError = !error.response && (
      error.code === 'ECONNRESET' ||
      error.code === 'ETIMEDOUT' ||
      error.code === 'ENOTFOUND' ||
      error.code === 'ECONNABORTED' ||
      error.code === 'EAI_AGAIN'
    )
    const isTransientGraphQL = Boolean(error.isTransientGraphQLError)
    const isInsufficientScope = error.response?.data?.error === 'insufficient_scope' ||
                                (error.response?.headers?.['www-authenticate'] || '').includes('insufficient_scope')

    if (isInsufficientScope) {
      const scope = error.response?.data?.scope || error.response?.data?.error_description || ''
      const scopeErr = new Error(`Hardcover API token lacks required scope: ${scope}`)
      scopeErr.isInsufficientScope = true
      throw scopeErr
    }

    const isRateLimitedOrForbidden = status === 429 || status === 403

    if ((isRateLimitedOrForbidden || isTransient5xx || isNetworkError || isTransientGraphQL) && retries > 0) {
      const retryAfter = error.response?.headers?.['retry-after']
      const parsedSeconds = retryAfter ? parseInt(retryAfter, 10) : NaN
      const delayMs = !isNaN(parsedSeconds) && parsedSeconds > 0 ? (parsedSeconds * 1000) : backoffMs
      let reason = 'Network error'
      if (status === 429) {
        reason = 'Rate limit (429)'
      } else if (status === 403) {
        reason = 'Access forbidden / rate limited (403)'
      } else if (status) {
        reason = `HTTP ${status}`
      } else if (isTransientGraphQL) {
        reason = 'Transient GraphQL/webhook error'
      } else if (error.code) {
        reason = error.code
      }
      console.warn(`Hardcover API ${reason}. Waiting ${delayMs}ms before retry (${retries} attempts left)...`)
      await sleep(delayMs)
      return graphqlRequest(query, variables, retries - 1, backoffMs * 2)
    }

    console.error('Hardcover GraphQL Error:', error.message)
    throw error
  }
}

const getListIdAndBooks = async (slug) => {
  const query = `
    query GetListAndBooks($slug: String!) {
      lists(where: { slug: { _eq: $slug } }) {
        id
        list_books {
          id
        }
      }
    }
  `
  const data = await graphqlRequest(query, { slug })
  if (!data.lists[0]) return null
  return {
    id: data.lists[0].id,
    listBooks: data.lists[0].list_books
  }
}

const getBookByISBN = async (isbn) => {
  const query = `
    query GetBookByISBN($isbn: String!) {
      editions(where: {
        _or: [
          { isbn_10: { _eq: $isbn } },
          { isbn_13: { _eq: $isbn } }
        ]
      }) {
        book {
          id
          title
        }
      }
    }
  `
  const data = await graphqlRequest(query, { isbn })
  return data.editions[0]?.book
}

const searchBookByTitleAuthor = async (title, author) => {
  const query = `
    query SearchBooks($query: String!) {
      search(query: $query, per_page: 10) {
        results
      }
    }
  `
  const data = await graphqlRequest(query, { query: title })
  const results = data?.search?.results?.hits || []

  // Try to find a result where the author names match
  const normalizedAuthor = author.toLowerCase().trim()
  const matchedResult = results.find(r => {
    const doc = r.document
    if (!doc) return false

    if (doc.author_names && Array.isArray(doc.author_names)) {
      return doc.author_names.some(name =>
        name.toLowerCase().includes(normalizedAuthor) ||
        normalizedAuthor.includes(name.toLowerCase())
      )
    }
    return false
  })

  if (matchedResult && matchedResult.document) {
    return {
      id: parseInt(matchedResult.document.id, 10),
      title: matchedResult.document.title
    }
  }

  // Fallback to the first search result if no author match was found but we have results
  if (results[0] && results[0].document) {
    return {
      id: parseInt(results[0].document.id, 10),
      title: results[0].document.title
    }
  }

  return null
}

const replaceBooksInList = async (listId, existingListBookIds, newBookIds) => {
  if (existingListBookIds.length === 0 && newBookIds.length === 0) {
    console.log('No existing books to delete and no new books to insert.')
    return { status: 'no_change' }
  }

  const BATCH_SIZE = 1;

  // 1. Delete existing in batches
  const deleteBatches = [];
  for (let i = 0; i < existingListBookIds.length; i += BATCH_SIZE) {
    deleteBatches.push(existingListBookIds.slice(i, i + BATCH_SIZE));
  }

  await Promise.mapSeries(deleteBatches, async (batch, bIndex) => {
    let mutation = 'mutation DeleteBooksInListBatch {\n';
    batch.forEach((id, index) => {
      mutation += `  del_${index}: delete_list_book(id: ${id}) {\n    id\n  }\n`;
    });
    mutation += '}';
    console.log(`Deleting batch ${bIndex + 1}/${deleteBatches.length}...`);
    const res = await graphqlRequest(mutation);
    await sleep(1000);
    return res;
  });

  // 2. Insert new in batches
  const insertBatches = [];
  for (let i = 0; i < newBookIds.length; i += BATCH_SIZE) {
    insertBatches.push(newBookIds.slice(i, i + BATCH_SIZE));
  }

  await Promise.mapSeries(insertBatches, async (batch, bIndex) => {
    let mutation = 'mutation InsertBooksInListBatch {\n';
    batch.forEach((bookId, index) => {
      const position = (bIndex * BATCH_SIZE) + index + 1;
      mutation += `  ins_${index}: insert_list_book(object: {\n    list_id: ${listId},\n    book_id: ${bookId},\n    position: ${position}\n  }) {\n    id\n  }\n`;
    });
    mutation += '}';
    console.log(`Inserting batch ${bIndex + 1}/${insertBatches.length}...`);
    const res = await graphqlRequest(mutation);
    await sleep(1000);
    return res;
  });

  return { status: 'success' };
}

module.exports = {
  getListIdAndBooks,
  getBookByISBN,
  searchBookByTitleAuthor,
  replaceBooksInList,
  graphqlRequest,
  isTransientGraphQLError
}
