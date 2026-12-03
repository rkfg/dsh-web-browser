/**
 * Load shaped like a web_search call with several queries: the provider is called in parallel once
 * per query — exactly what the tool does.
 *
 *   node test/multi-probe.mjs "query 1" "query 2" [...]
 */

import { apply } from '../packages/@rkfg/dsh-web-browser/index.js'

const providers = {}
apply(
  {
    web: {
      registerSearchProvider: (provider) => (providers.search = provider),
      registerFetchProvider: (provider) => (providers.fetch = provider),
    },
    logger: () => ({}),
  },
  {},
)

const queries = process.argv.slice(2)
if (!queries.length) {
  console.log('usage: node test/multi-probe.mjs "query" [...]')
  process.exit(1)
}
const started = Date.now()
const settled = queries.map(async (query) => {
  const at = Date.now()
  try {
    const result = await providers.search.search({ query, maxResults: 8 })
    return { query, ms: Date.now() - at, sources: result.sources.length }
  } catch (error) {
    return { query, ms: Date.now() - at, error: String(error.message).slice(0, 160) }
  }
})
const results = await Promise.all(settled)
console.log(`\n=== ${queries.length} queries in parallel, all of them ${Date.now() - started} ms ===`)
for (const item of results) console.log(JSON.stringify(item))
process.exit(results.some((item) => item.error) ? 1 : 0)
