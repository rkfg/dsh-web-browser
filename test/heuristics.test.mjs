/**
 * Deterministic unit checks of the heuristics: the browser decision, the page cap, the results
 * parsing helpers, the lane layout and the configuration chain. No browser, no network, no
 * harness — the module under test reaches none of them, and the whole file runs against a bare
 * working tree with no dependency install.
 *
 *   node test/heuristics.test.mjs
 *
 * @module dsh-web-browser/test/heuristics
 */

import { existsSync, rmSync } from 'node:fs'
import {
  BrowserBridge,
  DEFAULTS,
  PLUGIN_DIR,
  TOKEN_RECORD,
  capHtml,
  googleLocale,
  keepResult,
  laneAt,
  needsBrowser,
  parseTabLines,
  parseToolJson,
  playwrightMcpCli,
  resolveConfig,
  resolvePath,
  searchUrl,
  tabMarkerPid,
  unwrapRedirect,
} from '../packages/@rkfg/dsh-web-browser/bridge.mjs'

let failures = 0
let checks = 0
const check = (ok, line) => {
  checks += 1
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${line}`)
}
const equal = (actual, expected, line) => check(actual === expected, `${line} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`)

console.log('==== heuristics ====')

/* ─────────────────────────── needsBrowser ─────────────────────────── */

const filled = `<html><body><h1>Title</h1><p>${'Real prose. '.repeat(30)}</p></body></html>`
check(needsBrowser(filled, 200) === false, 'a finished page is read without the browser')
check(needsBrowser('<html><body><p>x</p></body></html>', 403) === true, 'an error status asks for the browser')
check(needsBrowser('<html><body><p>Just a moment… Checking your browser</p></body></html>', 200) === true, 'a Cloudflare stub asks for the browser')
check(needsBrowser('<html><body><div id="root"></div><script src="/a.js"></script></body></html>', 200) === true, 'an empty JS shell asks for the browser')
check(needsBrowser('<html><body>Enable JavaScript to continue</body></html>', 200) === true, 'an «enable javascript» gate asks for the browser')
check(needsBrowser('<html><body><p>Подключите JavaScript, чтобы продолжить</p></body></html>', 200) === true, 'the same gate in Russian asks for the browser') // i18n-data
check(needsBrowser('<html><body>Short</body></html>', 200) === true, 'a page with almost no text and no content tag asks for the browser')
check(needsBrowser('<html><body><p>Short</p></body></html>', 200) === false, 'a short page that does carry a content tag is left alone')
check(needsBrowser(filled, 500) === true, 'a server error asks for the browser even with content')
check(needsBrowser('', 200) === true, 'an empty body asks for the browser')
check(needsBrowser(filled, undefined) === false, 'a missing status is not treated as an error')

/* ───────────────────────────── capHtml ───────────────────────────── */

const small = capHtml('a'.repeat(100), 1_000)
check(small.html.length === 100 && small.truncated === false, 'a page under the cap is handed over whole')
const big = capHtml('a'.repeat(5_000), 1_000)
check(Buffer.byteLength(big.html, 'utf8') === 1_000 && big.truncated === true, 'a page over the cap is cut to the cap')
const multibyte = capHtml('привет '.repeat(2_000), 1_000) // i18n-data: the payload is deliberately non-ASCII
check(Buffer.byteLength(multibyte.html, 'utf8') <= 1_000 && multibyte.truncated === true, 'a multibyte page is cut within the cap')
check(!multibyte.html.includes('\uFFFD'), 'the cut never leaves a broken character behind')
equal(capHtml('x').truncated, false, 'the default cap does not touch a short page')
check(Buffer.byteLength('a'.repeat(DEFAULTS.maxHtmlBytes + 10), 'utf8') > DEFAULTS.maxHtmlBytes, 'the default cap is a byte budget, not a character count')

/* ─────────────────────── results parsing helpers ─────────────────────── */

equal(unwrapRedirect('https://www.google.com/url?q=https://example.com/a&sa=D'), 'https://example.com/a', 'a google /url redirect is unwrapped')
equal(unwrapRedirect('https://www.google.com/imgres?imgurl=https://example.com/i.png'), 'https://example.com/i.png', 'an image result is unwrapped to its file')
equal(unwrapRedirect('https://example.com/plain'), 'https://example.com/plain', 'a direct address is left alone')
equal(unwrapRedirect('not a url'), 'not a url', 'an unparseable value is returned unchanged')

check(keepResult('https://example.com/a') === true, 'an ordinary result is kept')
check(keepResult('https://www.google.com/search?q=x') === false, 'a google search link is not a result')
check(keepResult('https://www.google.com/url?q=https://example.com') === false, 'a google redirect is not a result')
check(keepResult('https://static.googleusercontent.com/x') === false, 'a googleusercontent asset is not a result')
check(keepResult('/search?q=x') === false, 'a relative address is not a result')
check(keepResult('#top') === false, 'a fragment link is not a result')
check(keepResult('') === false, 'an empty address is not a result')

const withResult = parseToolJson('### Result\n{"url":"https://example.com","results":[1]}\n### Ran Playwright code\nfoo')
check(withResult && withResult.url === 'https://example.com', 'the `### Result` section is parsed into a value')
const trailing = parseToolJson('### Result\n[1,2,3]')
check(Array.isArray(trailing) && trailing.length === 3, 'a result section without a following section is parsed')
check(parseToolJson('### Ran Playwright code\n{"a":1}').a === 1, 'a JSON body outside the section is still found')
equal(parseToolJson('plain text'), 'plain text', 'unparseable text is returned as it stands')
equal(parseToolJson(''), null, 'an empty answer parses to nothing')

/* ─────────────────────────── lane layout ─────────────────────────── */

const pid = 4242
const first = laneAt(0, pid)
const third = laneAt(2, pid)
equal(first.marker, 'dsh-tab=4242', 'the primary lane is marked with the bare pid')
equal(first.clientName, 'dsh-web-browser', 'the primary lane keeps the plain client name')
equal(third.marker, 'dsh-tab=4242-2', 'an extra lane appends its number to the pid')
equal(third.clientName, 'dsh-web-browser-3', 'an extra lane numbers its client name from one')
check(
  new Set(Array.from({ length: 4 }, (unused, index) => laneAt(index, pid).marker)).size === 4,
  'no two lanes share a tab marker',
)
equal(tabMarkerPid('4242-2'), 4242, 'the pid is read back out of a lane marker')
equal(tabMarkerPid('4242'), 4242, 'the pid is read back out of the primary marker')
equal(tabMarkerPid(''), 0, 'a tab without a marker has no pid')
equal(tabMarkerPid('abc'), 0, 'a broken marker yields no pid rather than NaN')

const tabs = parseTabLines('- 1: (current) [Results](https://www.google.com/search?q=x&dsh-tab=4242)\n- 3: [Other](https://example.com)\nno tab here')
check(tabs.length === 2, 'the tab list keeps only the tab lines')
check(tabs[0].index === 1 && tabs[0].current === true, 'the current tab is recognized')
check(tabs[1].index === 3 && tabs[1].url === 'https://example.com', 'a tab keeps its index and address')
check(tabs[0].url.includes('dsh-tab=4242'), 'the marker survives in the tab address')

/* ───────────────────────── configuration chain ───────────────────────── */

const defaults = resolveConfig({}, {})
equal(defaults.port, 8931, 'the default port is the documented 8931')
equal(defaults.hostName, 'localhost', 'the default host name is localhost')
equal(defaults.lanes, 4, 'the default number of lanes is 4')
equal(defaults.autostart, true, 'autostart is on by default')
equal(defaults.searchEnabled, true, 'the search provider is offered by default')
equal(defaults.navigateTimeoutMs, 14_000, 'the default navigation attempt budget is 14000 ms')
equal(defaults.navigateTotalMs, 18_000, 'the default navigation total budget is 18000 ms')
equal(defaults.settleTimeoutMs, 4_000, 'the default settle budget is 4000 ms')
equal(defaults.searchCacheMs, 600_000, 'the default results cache lives 10 minutes')
equal(defaults.maxHtmlBytes, 1_500_000, 'the default page cap is 1500000 bytes')
equal(defaults.fetchTimeoutMs, 8_000, 'the default quick-fetch timeout is 8000 ms')
equal(defaults.laneStaggerMs, 400, 'the default lane stagger is 400 ms')
equal(defaults.acceptLanguage, 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7', 'the default Accept-Language is the shipped one')
equal(TOKEN_RECORD, 'dsh-web-browser/extension-token', 'the plugin owns one named credentials record for the token')
equal(defaults.outputDir, '.output', 'the default output directory is the plugin-relative .output')

const fromEnv = resolveConfig({}, { DSH_BROWSER_MCP_PORT: '9010', DSH_BROWSER_AUTOSTART: '0', DSH_BROWSER_SEARCH: '0', DSH_BROWSER_LANES: '2' })
equal(fromEnv.port, 9010, 'the environment overrides the default port')
equal(fromEnv.autostart, false, 'DSH_BROWSER_AUTOSTART=0 switches autostart off')
equal(fromEnv.searchEnabled, false, 'DSH_BROWSER_SEARCH=0 switches the search provider off')
equal(fromEnv.lanes, 2, 'the environment sets the number of lanes')

const fromConfig = resolveConfig({ port: 8951, lanes: 2 }, { DSH_BROWSER_MCP_PORT: '9010', DSH_BROWSER_LANES: '7' })
equal(fromConfig.port, 8951, 'Config wins over the environment')
equal(fromConfig.lanes, 2, 'Config wins over the environment for every field')

equal(resolveConfig({}, { DSH_BROWSER_MCP_PORT: 'not a number' }).port, 8931, 'a broken number falls back to the default instead of NaN')
equal(resolveConfig({}, { DSH_BROWSER_LANES: '0' }).lanes, 1, 'the number of lanes is clamped to at least one')
equal(resolveConfig({}, { DSH_BROWSER_NAVIGATE_ATTEMPTS: '0' }).navigateAttempts, 1, 'the number of navigation attempts is clamped to at least one')
equal(resolveConfig({}, {}).acceptLanguage, DEFAULTS.acceptLanguage, 'an unset string keeps its default')

check(resolvePath('.output').endsWith('/.output') && resolvePath('.output').includes('dsh-web-browser'), 'a relative output directory resolves inside the plugin')
equal(resolvePath('/tmp/browser-out'), '/tmp/browser-out', 'an absolute output directory is used as given')
equal(resolvePath(''), '', 'an empty path stays empty rather than becoming the plugin directory')

/* ─────────────────────────── the search URL ─────────────────────────── */

const url = searchUrl('cordis vs dsh', 6, 'dsh-tab=4242', defaults.acceptLanguage)
check(url.includes('hl=ru') && url.includes('gl=ru'), 'the shipped default keeps the Russian Google interface')
check(url.includes('dsh-tab=4242'), 'the lane marker rides in the address')
check(url.includes('q=cordis%20vs%20dsh'), 'the query is percent-encoded')
check(url.includes('num=12'), 'twice as many results as asked for are requested')
check(searchUrl('q', 40, 'm', 'en-US,en;q=0.9').includes('num=30'), 'the requested count is capped at 30')
check(searchUrl('q', 1, 'm', 'en-US,en;q=0.9').includes('hl=en') && searchUrl('q', 1, 'm', 'en-US,en;q=0.9').includes('gl=us'), 'an English Accept-Language asks Google in English')
equal(googleLocale('de').gl, 'de', 'a language with no region becomes its own region')
equal(googleLocale('').hl, 'en', 'an empty Accept-Language falls back to English')

/* ───────────────────────── the bridge instance ───────────────────────── */

const bridge = new BrowserBridge({ port: 8977, hostName: 'localhost', log: () => {} })
equal(bridge.endpoint, 'http://localhost:8977/mcp', 'the endpoint carries the configured port')
equal(bridge.laneLimit, 4, 'the bridge sizes its lanes from the resolved configuration')
check(bridge.outputDir.endsWith('/.output'), 'the output directory is plugin-relative by default')

// The extension token is a credentials record rather than a file beside the installed package,
// so the installer layout cannot move it and a reinstall cannot lose it. The environment seeds
// the record once; after that the record alone answers.
const tokenKeys = ['DSH_BROWSER_EXTENSION_TOKEN', 'PLAYWRIGHT_MCP_EXTENSION_TOKEN']
const savedToken = tokenKeys.map((key) => [key, process.env[key]])
for (const key of tokenKeys) delete process.env[key]

const vault = { value: '' }
const seeded = new BrowserBridge({
  log: () => {},
  readToken: async () => vault.value,
  storeToken: async (value) => { vault.value = value },
})
process.env.DSH_BROWSER_EXTENSION_TOKEN = 'unit-token'
equal(await seeded.resolveToken(), 'unit-token', 'a token carried by the environment is used')
delete process.env.DSH_BROWSER_EXTENSION_TOKEN
equal(vault.value, 'unit-token', 'a token from the environment is written into the record')
equal(seeded.status().extensionToken, 'set (credentials)', 'status says where the token came from')

const fromRecord = new BrowserBridge({ log: () => {}, readToken: async () => 'from-record' })
equal(await fromRecord.resolveToken(), 'from-record', 'without the environment the record answers')
equal(fromRecord.status().extensionToken, 'set (credentials)', 'a stored token is reported as stored')

const withoutSource = new BrowserBridge({ log: () => {} })
equal(await withoutSource.resolveToken(), '', 'with neither source there is no token')
check(withoutSource.status().extensionToken.startsWith('missing'), 'status asks for a Connect click when no token exists')

for (const [key, value] of savedToken) {
  if (value !== undefined) process.env[key] = value
  else delete process.env[key]
}
check(bridge.status().lanes === '0/4', 'the status reports the lane pool as empty before any work')
check(bridge.recentNotes(2).length === 0, 'a fresh bridge has no events to report')
// A logged event reaches the error text, and the journal it writes next to the plugin is a
// debugging artifact: a unit run leaves one behind only if the tree already had it.
const journal = `${PLUGIN_DIR}.bridge.log`
const hadJournal = existsSync(journal)
bridge.log('one event')
check(bridge.recentNotes(1)[0].endsWith('one event'), 'a logged event is offered to the error text')
if (!hadJournal) rmSync(journal, { force: true })

// The server binary is located the way Node locates a dependency, because the profile installs
// this plugin with pnpm, where dependencies sit next to the package and not inside it — a path
// spliced onto the plugin directory resolves only in a flat install. Without an install in this
// working tree there is nothing to resolve, and that is reported rather than asserted.
let cli = null
try {
  cli = playwrightMcpCli()
} catch {
  console.log('note: @playwright/mcp is not installed here, the CLI location was not checked')
}
if (cli !== null) check(existsSync(cli), `the located playwright-mcp CLI exists: ${cli}`)

console.log(`==== unit: ${checks} checks, failures=${failures} ====`)
process.exit(failures ? 1 : 0)
