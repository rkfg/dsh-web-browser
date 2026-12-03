/**
 * Live check of the navigation hop. A real tab answers browser_navigate in two ways that
 * Playwright both count as errors:
 *   1) ERR_ABORTED, but the tab has already settled on the target address (Google appended sei=
 *      itself) — the search must continue without repeating the navigation;
 *   2) ERR_ABORTED, and the tab stayed on the PREVIOUS address (the navigation never happened) —
 *      the search must repeat the navigation and take the results of the new query.
 * Also checks the lanes: several queries of one web_search call arrive at once and must travel in
 * different tabs, otherwise they interrupt each other's navigation.
 * The bridge connects to an already running playwright-mcp (the port is taken → reuse).
 *
 *   node test/navigate-abort.mjs
 */

import { getBridge } from '../packages/@rkfg/dsh-web-browser/bridge.mjs'

const QUERY_A = 'npm granular access token bypass 2fa publish scoped package'
const QUERY_B = 'Qwen3-Next Engram module architecture'
const serp = (query, num = 12) =>
  `https://www.google.com/search?hl=ru&gl=ru&num=${num}&q=${encodeURIComponent(query)}`

const bridge = getBridge({ log: (m) => console.error('[bridge]', m) })
await bridge.ensure()

const realCallToolOn = bridge.callToolOn.bind(bridge)
const abortError = (url) =>
  new Error(`browser_navigate: ### Error\nError: browserBackend.callTool: net::ERR_ABORTED at ${url}`)

/** Replacement for browser_navigate: `stub(url)` returns the tool text or throws. */
function stubNavigate(stub) {
  bridge.callToolOn = async (lane, name, args = {}, signal, budget) => {
    if (name === 'browser_navigate') return stub(args.url, lane)
    return realCallToolOn(lane, name, args, signal, budget)
  }
}
const restore = () => {
  bridge.callToolOn = realCallToolOn
}

let failures = 0
const check = (ok, line) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${line}`)
  if (!ok) failures += 1
}
/** The marker of the lane whose tab really produced this results page. */
const markerOf = (pageUrl) => {
  try {
    return new URL(String(pageUrl)).searchParams.get('dsh-tab') || ''
  } catch {
    return ''
  }
}

// ── step 1: a real navigation to the results of A ────────────────────────
await bridge.withPage((lane) => bridge.navigate(lane, serp(QUERY_A)))
console.log('step 1: a real navigation is fine')

// ── step 2: ERR_ABORTED, the tab is already on the target → continue without a retry ──
bridge.searchCache.clear()
let navigations = 0
stubNavigate((url) => {
  navigations += 1
  throw abortError(url)
})
let value = await bridge.googleSearch(QUERY_A, 6)
restore()
check(value.sources.length > 0, `step 2: settled on the target → sources=${value.sources.length}, navigations=${navigations}`)

// ── step 3: ERR_ABORTED, the tab stayed on A → the retry brings the results of B ──────
bridge.searchCache.clear()
navigations = 0
stubNavigate((url, lane) => {
  navigations += 1
  if (navigations === 1) throw abortError(url) // the first navigation was interrupted, the tab is on A
  return realCallToolOn(lane, 'browser_navigate', { url }) // the retry goes through
})
value = await bridge.googleSearch(QUERY_B, 6)
restore()
const onB = decodeURIComponent(String(value.pageUrl || '')).includes(QUERY_B)
check(
  value.sources.length > 0 && onB,
  `step 3: a repeated navigation → sources=${value.sources.length}, navigations=${navigations}, the page answers query B=${onB}`,
)
for (const source of value.sources.slice(0, 3)) console.log('  •', (source.title || '').slice(0, 80))

// ── step 4: the bridge log tail holds the bridge's own events ────────────
check(/navigate/.test(bridge.recentNotes(8).join('\n')), 'step 4: the log tail holds bridge events')

// ── step 5: two parallel searches do not fight over one tab ──────────────
// Several queries in one web_search call arrive at the same time; on a single tab each one
// aborts the neighbour's navigation and ends up with its results.
bridge.searchCache.clear()
const started = Date.now()
const pair = await Promise.all([bridge.googleSearch(QUERY_A, 5), bridge.googleSearch(QUERY_B, 5)])
const own = pair.every((value, index) =>
  decodeURIComponent(String(value.pageUrl || '')).includes([QUERY_A, QUERY_B][index]),
)
const markers = pair.map((value) => markerOf(value.pageUrl))
check(
  own && pair.every((value) => value.sources.length > 0),
  `step 5: two parallel searches → each on its own results page (${pair.map((value) => value.sources.length).join(' + ')} sources, ${Date.now() - started} ms)`,
)
check(
  markers[0] && markers[0] !== markers[1],
  `step 5b: the searches went over different lanes (${markers.join(' / ') || 'no markers'})`,
)

// ── step 6: searching and reading a page at the same time ────────────────
// web_fetch and web_search arrive out of step: on a single tab the fetch would lead the tab away
// from the results page, and the search would parse somebody else's page.
bridge.searchCache.clear()
const mixed = await Promise.all([
  bridge.googleSearch(QUERY_A, 5),
  bridge.renderHtml('https://example.com/'),
])
const searchOk = decodeURIComponent(String(mixed[0].pageUrl || '')).includes(QUERY_A) && mixed[0].sources.length > 0
const pageOk = String(mixed[1].url || '').includes('example.com')
check(searchOk && pageOk, `step 6: search and reading in parallel → own results page=${searchOk}, own page=${pageOk}`)

process.exit(failures ? 1 : 0)
