/**
 * Check of the providers themselves, outside the harness — the same code path `ctx.web` sees. The
 * providers are not exported (the plugin entry exports the Loader four and nothing else), so this
 * probe mounts the entry against a stub context, exactly as the loader would.
 *
 *   node test/provider-test.mjs [query] [--url https://…] [--fetch-only]
 */

import { apply } from '../packages/@rkfg/dsh-web-browser/index.js'
import { getBridge } from '../packages/@rkfg/dsh-web-browser/bridge.mjs'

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

const argv = process.argv.slice(2)
const query = argv.find((value) => !value.startsWith('--')) || 'what is the difference between cordis and dsh'
const urlIndex = argv.indexOf('--url')
const url = urlIndex === -1 ? (argv.includes('--fetch-only') ? 'https://example.com' : null) : argv[urlIndex + 1]

if (!argv.includes('--fetch-only')) {
  console.log(`\n=== search: ${query} ===`)
  console.log(`provider available: ${providers.search.available()}`)
  const started = Date.now()
  try {
    const result = await providers.search.search({ query, maxResults: 6 })
    console.log(`engine: ${result.engine} · sources: ${result.sources.length} · ${Date.now() - started} ms`)
    if (result.content) console.log('additional:', result.content)
    for (const source of result.sources) {
      console.log(`\n• ${source.title}\n  ${source.url}\n  ${(source.snippet || '').slice(0, 200)}`)
    }
  } catch (error) {
    console.log('SEARCH ERROR:', error.message)
  }
}

if (url) {
  console.log(`\n=== reading: ${url} ===`)
  const pageStarted = Date.now()
  try {
    const page = await providers.fetch.fetch({ url })
    const content = page.body.content
    console.log(`status ${page.statusCode} · kind ${page.body.kind} · ${content.length} chars · ${Date.now() - pageStarted} ms`)
    console.log(content.replace(/\s+/g, ' ').slice(0, 400))
  } catch (error) {
    console.log('READ ERROR:', error.message)
  }
}

console.log('\nbridge status:', JSON.stringify(getBridge({}).status()))
await getBridge({}).stop()
