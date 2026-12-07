/**
 * browser-bridge — the single owner of the connection to a real Chrome.
 *
 * It starts the official `@playwright/mcp` in `--extension` mode: the server launches a CDP
 * relay, the relay opens the `connect.html` page of the «Playwright Extension» extension in
 * Chrome, the extension connects, and from then on Playwright talks to your ordinary browser
 * (the main profile, your cookies, the captchas you have already passed). No separate profile
 * and no new extension appear.
 *
 * The interactive DSH tools (`@deepseek-ai/dsh-mcp-client`, transport: streamable-http) connect
 * to that same server over Streamable HTTP, so there is one browser: search and manual work
 * walk the same tabs.
 *
 * Navigations run in lanes: a lane is its own MCP connection with its own tab. `browser_navigate`
 * in playwright-mcp is bound to a session, so several queries of one web_search call (and
 * web_fetch next to them) travel in parallel, each in its own tab, and cannot abort each
 * other's navigation.
 *
 * Configuration: every value comes from the plugin `Config` (see index.js), which is passed to
 * the constructor as options. A value not given there falls back to its `DSH_BROWSER_*`
 * environment variable and then to the built-in default in `DEFAULTS`.
 *
 * @module dsh-web-browser/bridge
 */

import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { createRequire } from 'node:module'
import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The MCP client is imported where it is used, not at module scope: the heuristics below
// (needsBrowser, capHtml, the results parsing, the lane layout) are pure and are unit-tested
// without a dependency tree, and a top-level import would drag the whole MCP SDK into that.

/** The plugin directory — the bridge log and the playwright-mcp output live next to it. */
export const PLUGIN_DIR = fileURLToPath(new URL('.', import.meta.url))

/** Resolution context of the plugin itself, used to locate its own dependency. */
const requireFromPlugin = createRequire(import.meta.url)

/**
 * The credentials record that holds the extension authorization token. Records are addressed
 * `<owner>/<id>`; the token is a binding secret, so it lives in the credentials store rather than
 * in the plugin's configuration or in a file beside the installed package.
 */
export const TOKEN_RECORD = 'dsh-web-browser/extension-token'

/**
 * The playwright-mcp CLI to spawn. The package publishes `cli.js` as its bin but keeps it out
 * of its `exports` map, so the package is located through its manifest and the bin name is read
 * from there. Splicing a path inside the plugin directory instead only works for a flat install:
 * a profile installs this plugin with pnpm, where its dependencies are siblings of the package
 * rather than children of it, and the spliced path does not exist.
 * @returns the absolute path of the CLI.
 */
export function playwrightMcpCli() {
  const manifest = requireFromPlugin.resolve('@playwright/mcp/package.json')
  const bin = JSON.parse(readFileSync(manifest, 'utf8')).bin?.['playwright-mcp'] ?? 'cli.js'
  return join(dirname(manifest), bin)
}

/**
 * Built-in defaults, i.e. the third and last level of the priority chain
 * `Config` → `DSH_BROWSER_*` → `DEFAULTS`. `outputDir` is resolved against `PLUGIN_DIR` when
 * written as a relative name, so the default is `<plugin dir>/.output`.
 */
export const DEFAULTS = {
  port: 8931,
  hostName: 'localhost',
  outputDir: '.output',
  autostart: true,
  searchEnabled: true,
  debug: false,
  /** How many lanes (a session with its own tab) the bridge keeps. Parallel web_search queries
   * and web_fetch calls need one tab each. The primary lane (index 0) is the shared server
   * connection; extra lanes are started for competing calls and closed when idle. */
  lanes: 4,
  laneIdleMs: 120_000,
  /** Pause between the start of two lanes' navigations: a burst of simultaneous Google requests
   * looks like a bot and ends in a captcha (/sorry/index), while lanes taking turns are too
   * slow. A 300–500 ms offset keeps the parallelism and removes the peak. */
  laneStaggerMs: 400,
  /** How long to wait for the extension to attach to the browser: this is the first tool call
   * after a connection, and it carries the extension handshake. */
  connectTimeoutMs: 20_000,
  /** Ordinary budget of a quick call (evaluate and the like). */
  toolTimeoutMs: 10_000,
  /** Budget of one navigation attempt. A live Chrome behind the extension relay loads a results
   * page slower than 10 s; cutting such a navigation short leaves the tab mid-navigation, and the
   * next call then gets ERR_ABORTED because of it. */
  navigateTimeoutMs: 14_000,
  /** Total navigation budget including all retries. web_search lives inside the tool-call budget
   * (searchTimeoutMs): part of it goes to parsing the page and to the fallback engines, so
   * navigation must not eat all of it. */
  navigateTotalMs: 18_000,
  /** How many times to navigate to an address when the tab stayed on the previous one. */
  navigateAttempts: 3,
  /** Step and ceiling of waiting for «the tab has landed». */
  settleTimeoutMs: 4_000,
  /** `--timeout-navigation` for the server: a 60 s stub keeps the tab busy and breaks retries,
   * so the server should refuse the navigation before the bridge does. */
  serverNavigationTimeoutMs: 20_000,
  /** Timeout of the quick fetch() path. */
  fetchTimeoutMs: 8_000,
  /** How long a results page is kept, so the same query is not sent to Google twice a session. */
  searchCacheMs: 600_000,
  /** Ceiling of the page size handed to web_fetch. */
  maxHtmlBytes: 1_500_000,
  acceptLanguage: 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
  /** How many log lines to keep in memory for error messages. */
  logTailLines: 60,
}

/** Environment variable behind each option, kept for compatibility with the pre-Config installs. */
const ENV_KEYS = {
  port: 'DSH_BROWSER_MCP_PORT',
  hostName: 'DSH_BROWSER_MCP_HOSTNAME',
  outputDir: 'DSH_BROWSER_OUTPUT_DIR',
  autostart: 'DSH_BROWSER_AUTOSTART',
  searchEnabled: 'DSH_BROWSER_SEARCH',
  debug: 'DSH_BROWSER_DEBUG',
  lanes: 'DSH_BROWSER_LANES',
  laneIdleMs: 'DSH_BROWSER_LANE_IDLE_MS',
  laneStaggerMs: 'DSH_BROWSER_LANE_STAGGER_MS',
  connectTimeoutMs: 'DSH_BROWSER_CONNECT_TIMEOUT_MS',
  toolTimeoutMs: 'DSH_BROWSER_TOOL_TIMEOUT_MS',
  navigateTimeoutMs: 'DSH_BROWSER_NAVIGATE_TIMEOUT_MS',
  navigateTotalMs: 'DSH_BROWSER_NAVIGATE_TOTAL_MS',
  navigateAttempts: 'DSH_BROWSER_NAVIGATE_ATTEMPTS',
  settleTimeoutMs: 'DSH_BROWSER_SETTLE_TIMEOUT_MS',
  serverNavigationTimeoutMs: 'DSH_BROWSER_SERVER_NAVIGATION_TIMEOUT_MS',
  fetchTimeoutMs: 'DSH_BROWSER_FETCH_TIMEOUT_MS',
  searchCacheMs: 'DSH_BROWSER_SEARCH_CACHE_MS',
  maxHtmlBytes: 'DSH_BROWSER_MAX_HTML_BYTES',
  acceptLanguage: 'DSH_BROWSER_LANG',
}

/** Parameter the bridge marks its own tab with: it is how the tab is found after a harness
 * restart, and how the tabs of dead processes are removed. */
export const TAB_MARKER_PARAM = 'dsh-tab'

/** Provider ids this plugin registers in the ctx.web registry. */
export const SEARCH_PROVIDER_ID = 'browser-google'
export const FETCH_PROVIDER_ID = 'browser-rendered'

/* ─────────────────────────── configuration ─────────────────────────── */

/** Turn one environment string into the type the option has. `0` switches a flag off. */
function coerce(key, raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const fallback = DEFAULTS[key]
  if (typeof fallback === 'boolean') return String(raw) !== '0'
  if (typeof fallback === 'number') {
    const value = Number(raw)
    return Number.isFinite(value) ? value : undefined
  }
  return String(raw)
}

/**
 * Resolve the bridge configuration: a value given in `options` wins, then the `DSH_BROWSER_*`
 * variable, then `DEFAULTS`. Only values actually present are resolved, so an unset `Config`
 * field still lets the environment speak.
 */
export function resolveConfig(options = {}, env = process.env) {
  const resolved = {}
  for (const key of Object.keys(DEFAULTS)) {
    const fromOptions = options?.[key]
    const value = fromOptions === undefined || fromOptions === null ? coerce(key, env[ENV_KEYS[key]]) : fromOptions
    resolved[key] = value === undefined ? DEFAULTS[key] : value
  }
  resolved.lanes = Math.max(1, Math.trunc(resolved.lanes))
  resolved.navigateAttempts = Math.max(1, Math.trunc(resolved.navigateAttempts))
  resolved.port = Math.max(1, Math.trunc(resolved.port))
  return resolved
}

/** Absolute path for a configured file or directory: relative names are plugin-relative. */
export function resolvePath(value) {
  const text = String(value || '')
  if (!text) return ''
  return text.startsWith('/') ? text : `${PLUGIN_DIR}${text}`
}

/* ─────────────────────────── small utilities ─────────────────────────── */

/** Is the port free? true when connect() was refused, i.e. nobody is listening. */
function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(400)
    socket.once('connect', () => done(false))
    socket.once('timeout', () => done(true))
    socket.once('error', () => done(true))
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** An error message as one short line — for the log and for the error text alike. */
function short(message, max = 160) {
  return String(message || '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/** Errors meaning «this MCP session is gone»: the server was restarted or the connection was
 * dropped. A lane reporting one is reconnected as a whole. */
function isDeadSession(error) {
  return /Session not found|Not connected|Connection (?:closed|refused)|transport is not|socket hang up|ECONNREFUSED/i.test(
    String((error && error.message) || error),
  )
}

/** A navigation error worth retrying: the page itself interrupted the navigation
 * (ERR_ABORTED), the server sometimes reads that same event as a download, or the attempt
 * budget ran out on the bridge side while the tab is still travelling. */
function isRetryableNavigation(error) {
  return Boolean(error?.timedOut) || /ERR_ABORTED|Download is starting|abort/i.test(String(error?.message || error))
}

/** Parse the `browser_tabs` answer: lines like `- 3: (current) [Title](url)`. */
export function parseTabLines(text) {
  const tabs = []
  for (const line of String(text || '').split('\n')) {
    const match = /^\s*-\s+(\d+):\s*(\(current\))?\s*\[[^\]]*\]\(([^)]*)\)/.exec(line)
    if (!match) continue
    tabs.push({ index: Number(match[1]), current: Boolean(match[2]), url: match[3] })
  }
  return tabs
}

/** Is the process alive: the bridge closes the tabs of bridges whose process already died. */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/** Expand a google redirect of the form /url?q=… into the real address. */
export function unwrapRedirect(url) {
  try {
    const parsed = new URL(url)
    if (parsed.pathname === '/url' && parsed.searchParams.get('q')) return parsed.searchParams.get('q')
    if (parsed.pathname === '/imgres') return parsed.searchParams.get('imgurl') || url
    return url
  } catch {
    return url
  }
}

/** Links of the Google page itself and of its service domains never become results. */
const INTERNAL_HOSTS = /(^|\.)(google\.[a-z.]+|gstatic\.com|googleusercontent\.com|youtube\.com\/redirect|policies\.google\.com)$/i

export function keepResult(url) {
  try {
    const host = new URL(url).hostname
    if (INTERNAL_HOSTS.test(host)) return false
    if (/^\/|\/search\?|^#/.test(url)) return false
    return true
  } catch {
    return false
  }
}

/**
 * Layout of one lane: a tab marker and an MCP client name, both unique per lane. The primary
 * lane is marked with the bare pid, extra lanes add the lane number — the same prefix is what
 * removes the tabs of dead processes.
 */
export function laneAt(index, pid = process.pid) {
  return {
    index,
    marker: index === 0 ? `${TAB_MARKER_PARAM}=${pid}` : `${TAB_MARKER_PARAM}=${pid}-${index}`,
    clientName: index === 0 ? 'dsh-web-browser' : `dsh-web-browser-${index + 1}`,
  }
}

/** The pid behind a tab marker: extra lanes append the lane number to the pid. */
export function tabMarkerPid(markerValue) {
  const value = String(markerValue || '')
  return Number(/^-?\d+/.exec(value)?.[0]) || 0
}

/**
 * Google UI language derived from `acceptLanguage`: `hl` is the primary subtag and `gl` the
 * region, falling back to the language when the tag carries no region. With the shipped default
 * (`ru-RU,…`) this is exactly the `hl=ru&gl=ru` pair the bridge has always used.
 */
export function googleLocale(acceptLanguage) {
  const first = String(acceptLanguage || '').split(',')[0].split(';')[0].trim()
  const [language, region = ''] = first.split('-')
  const hl = (language || 'en').toLowerCase()
  const gl = (region || language || 'en').toLowerCase()
  return { hl, gl }
}

/** Address of a results page: the lane marker is what identifies the tab afterwards. */
export function searchUrl(query, limit, marker, acceptLanguage) {
  const { hl, gl } = googleLocale(acceptLanguage)
  const num = Math.min(30, Math.max(1, limit) * 2)
  return `https://www.google.com/search?hl=${hl}&gl=${gl}&num=${num}&${marker}&q=${encodeURIComponent(query)}`
}

/**
 * Anti-bot and consent wording, as the page itself shows it. Stubs from Google and Cloudflare
 * arrive in the visitor's own UI language, so the Russian «enable javascript» variant is data the
 * page really contains, not a message this package writes.
 */
const ANTI_BOT_TEXT = /just a moment|enable javascript|are you a robot|captcha|подключите javascript|access denied/i // i18n-data

/**
 * Should this page be read through the browser: an empty JS shell, an anti-bot stub or an error
 * status. A short but finished page (a static stub, for instance) is NOT a reason to start the
 * browser: the browser is needed only when the content is genuinely assembled by scripts.
 */
export function needsBrowser(html, statusCode) {
  if (statusCode >= 400) return true
  const stripped = String(html).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
  const text = stripped.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  if (ANTI_BOT_TEXT.test(text.slice(0, 1500))) {
    return true
  }
  const emptyShell = /<div id="(root|app|main)">(\s|&nbsp;)*<\/div>/.test(stripped)
  if (emptyShell && text.length < 1500) return true
  // A shell without content: almost no text and not a single meaningful tag. The presence of a
  // <script> is not a reason on its own — finished pages load scripts too.
  const contentTags = (stripped.match(/<(p|h1|h2|h3|article|main|section|li|td|table|blockquote|pre|img)\b/gi) || []).length
  return text.length < 120 && contentTags === 0
}

/** Cut a page down to `maxBytes` of UTF-8 without splitting a character. */
export function capHtml(html, maxBytes = DEFAULTS.maxHtmlBytes) {
  const buffer = Buffer.from(String(html), 'utf8')
  if (buffer.byteLength <= maxBytes) return { html: String(html), truncated: false }
  return { html: buffer.subarray(0, maxBytes).toString('utf8'), truncated: true }
}

/**
 * Page function: collect the Google results into a compact JSON. It is handed over as
 * `(${fn})`, so it must be self-contained — no outer variables.
 *
 * The durable signs of a results page: the title of a result is an `h3`, and the result itself
 * is the closest ancestor link of that `h3`. Everything else (`tF2Cxc`, `yuRUbf`, `zReHs`) is a
 * temporary Google class, so the result container is never looked up by class here: the result's
 * own link is its boundary, and the snippet text is the document flow between that link and the
 * link of the next result.
 */
export function serpExtractor() {
  const out = { url: location.href, title: document.title, results: [], signals: [] }
  const bodyText = ((document.body && document.body.innerText) || '').slice(0, 3000)
  if (location.href.indexOf('consent.google.com') !== -1) out.signals.push('consent-wall')
  if (document.querySelector('#captcha-form, #captcha, form[action="/sorry"]')) out.signals.push('captcha')
  // The Russian phrase is Google's own «too many requests» banner; the signals are what the model
  // sees in the error text, and the page arrives in the visitor's UI language.
  if (/unusual traffic|not a robot|Слишком много запросов/i.test(bodyText)) out.signals.push('unusual-traffic') // i18n-data

  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim()
  const realUrl = (raw) => {
    try {
      const parsed = new URL(raw)
      if (parsed.pathname === '/url' && parsed.searchParams.get('q')) return parsed.searchParams.get('q')
      if (parsed.pathname === '/imgres' && parsed.searchParams.get('imgurl')) return parsed.searchParams.get('imgurl')
      return raw
    } catch {
      return raw
    }
  }
  const hostOf = (value) => {
    try {
      return new URL(value).hostname
    } catch {
      return ''
    }
  }
  const internal = (host) => /(^|\.)(google\.[a-z.]+|gstatic\.|googleusercontent\.|policies\.google\.|youtube\.)$/i.test(host)

  // 1) Results: h3 -> nearest link, in document order, with the junk filters applied.
  const items = []
  const seen = new Set()
  for (const heading of document.querySelectorAll('h3')) {
    const title = clean(heading.innerText || heading.textContent)
    if (!title || title.length < 4) continue
    const link = heading.closest('a[href]') || (heading.parentElement ? heading.parentElement.closest('a[href]') : null)
    if (!link) continue
    const url = realUrl(link.href)
    if (!/^https?:/.test(url) || seen.has(url)) continue
    const host = hostOf(url)
    if (!host || internal(host)) continue
    try {
      if (new URL(url).pathname === '/search') continue
    } catch {}
    seen.add(url)
    items.push({ link, title, url, host })
    if (items.length >= 30) break
  }
  if (items.length === 0) return out

  // 2) The shared results container: the tightest ancestor holding every link.
  let container = items[0].link
  while (container && !items.every((item) => container.contains(item.link))) {
    container = container.parentElement
  }
  if (!container) container = document.body

  // 3) A walk in document order: on meeting a result link, switch the «current result» over; its
  // own content (the title) is skipped; any other link, script or <cite> never reaches a snippet.
  const indexByLink = new Map(items.map((item, position) => [item.link, position]))
  const buffers = items.map(() => [])
  const skipTags = { A: 1, SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, CITE: 1, TEMPLATE: 1 }
  let current = -1
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        if (current >= 0 && buffers[current].length < 40) buffers[current].push(child.nodeValue)
        continue
      }
      if (child.nodeType !== 1) continue
      const position = indexByLink.get(child)
      if (position !== undefined) {
        current = position
        continue
      }
      if (skipTags[child.tagName]) continue
      walk(child)
    }
  }
  walk(container)

  // 4) The snippet is the text between the boundaries; interface boilerplate is cut off.
  // Google's own interface phrases inside a snippet, in the visitor's UI language.
  const interfaceJunk = /\s*(Перевести эту страницу|Сохранено\b|Другие результаты с сайта|Не найдено:|Нужно включить:)[\s\S]*$/i // i18n-data
  for (let position = 0; position < items.length; position++) {
    const item = items[position]
    let snippet = clean(buffers[position].join(' '))
    if (snippet && snippet.startsWith(item.title)) snippet = snippet.slice(item.title.length).trim()
    snippet = snippet.replace(interfaceJunk, '').slice(0, 600).trim()
    out.results.push({ url: item.url, title: item.title, snippet, host: item.host })
  }
  return out
}

/** Page function: the rendered HTML and the visible text. */
export function pageExtractor() {
  return {
    url: location.href,
    title: document.title,
    html: document.documentElement ? document.documentElement.outerHTML : '',
    text: document.body ? document.body.innerText.slice(0, 200_000) : '',
  }
}

/* ───────────────────────────── the bridge ───────────────────────────── */

export class BrowserBridge {
  /**
   * @param options - resolved configuration; see `resolveConfig` and `DEFAULTS`. Besides the
   *   config, two callbacks reach the credentials store: `readToken` resolves the stored token or
   *   an empty string, `storeToken` writes one. `log` is a sink for bridge events.
   */
  constructor(options = {}) {
    const config = resolveConfig(options)
    this.config = config
    this.port = config.port
    this.hostName = config.hostName
    this.laneLimit = config.lanes
    this.connectTimeoutMs = config.connectTimeoutMs
    this.toolTimeoutMs = config.toolTimeoutMs
    this.navigateTimeoutMs = config.navigateTimeoutMs
    this.navigateTotalMs = config.navigateTotalMs
    this.navigateAttempts = config.navigateAttempts
    this.settleTimeoutMs = config.settleTimeoutMs
    this.serverNavigationTimeoutMs = config.serverNavigationTimeoutMs
    this.laneIdleMs = config.laneIdleMs
    this.laneStaggerMs = config.laneStaggerMs
    this.logTailLines = config.logTailLines
    this.acceptLanguage = config.acceptLanguage
    this.child = null
    this.toolSchemas = new Map()
    this.starting = null
    this.searchCache = new Map()
    this.searchCacheTtlMs = config.searchCacheMs
    /**
     * Lanes: an MCP connection with its own tab. The primary one (index 0) is always present —
     * it holds the shared connection to the server, and while it is alive the server treats the
     * browser as shared and does not close it. The others are started for a competing call and
     * closed after idling.
     */
    this.lanes = [this.#newLane(0)]
    /** Who is waiting for a free lane. */
    this.laneWaiters = []
    /** Counter for the names of the files the server writes for the `filename` tool argument. */
    this.fileSeq = 0
    /** When the last navigation slot was taken: lanes do not start as a burst. */
    this.lastLaneAt = 0
    this.logsPath = `${PLUGIN_DIR}.bridge.log`
    /** Where the server writes its tool files (snapshots, evaluate results). */
    this.outputDir = resolvePath(config.outputDir)
    /** The credentials store, reached through the plugin: reading and writing the one record. */
    this.readToken = options.readToken ?? null
    this.storeToken = options.storeToken ?? null
    /** Where the token came from, reported by `status()`; unknown until `resolveToken` runs. */
    this.tokenSource = null
    /** Whether this bridge started the server it talks to, or found one already listening. */
    this.serverOwner = null
    this.logTail = []
    this.lastConnectError = null
    try {
      mkdirSync(PLUGIN_DIR, { recursive: true })
    } catch {}
    const outerLog = options.log || (() => {})
    /**
     * A bridge event: into the harness log, into the tail and into the file. The tail is printed
     * into error messages («bridge log»), so it must hold the bridge's own events, not only what
     * playwright-mcp printed at startup.
     */
    this.log = (line) => {
      const stamped = `${new Date().toISOString().slice(11, 19)} ${line}`
      this.logTail.push(stamped)
      while (this.logTail.length > this.logTailLines) this.logTail.shift()
      try {
        appendFileSync(this.logsPath, stamped + '\n')
      } catch {}
      try {
        outerLog(line)
      } catch {}
    }
  }

  /** The last lines of the bridge's own journal — for the error text. */
  recentNotes(count = 4) {
    return this.logTail.slice(-count)
  }

  /* ───────────────────── lanes: one tab per call ───────────────────── */

  /**
   * A lane is an MCP connection with its own tab. The «current page» in playwright-mcp belongs
   * to a session, so parallel navigations only exist across sessions: one session, one tab, one
   * navigation in flight. web_search calls with several queries and web_fetch calls arrive at
   * the same time, and on a single tab they would interrupt each other's navigation.
   */
  #newLane(index) {
    const { marker, clientName } = laneAt(index)
    return {
      index,
      /** Tab marker: a parameter in the address. Extra lanes add the lane number to the pid —
       * the same prefix is what removes the tabs of dead processes. */
      marker,
      clientName,
      client: null,
      callsSinceConnect: 0,
      tabClaimed: false,
      busy: false,
      idleSince: Date.now(),
    }
  }

  /**
   * Take a lane: a free one, a new one (while the limit is not reached) or wait for one. The
   * lane is marked busy before the first `await` — otherwise two parallel calls (and several
   * arrive at once) would take the same tab.
   */
  async #acquireLane(signal) {
    for (;;) {
      if (signal?.aborted) throw new Error('bridge: waiting for a lane was cancelled')
      this.#dropIdleLanes()
      const free = this.lanes.find((lane) => !lane.busy)
      if (free) {
        free.busy = true
        if (!free.client) {
          try {
            // The primary lane comes up through the single-flight `ensure()`: otherwise two
            // parallel calls would connect it twice and one of the sessions would be left hanging.
            await this.ensure()
            if (!free.client) await this.#connectLane(free)
          } catch (error) {
            this.#releaseLane(free)
            throw error
          }
        }
        await this.#staggerLane()
        return free
      }
      if (this.lanes.length < this.laneLimit) {
        const lane = this.#newLane(this.lanes.length)
        lane.busy = true
        this.lanes.push(lane)
        try {
          await this.ensure()
          await this.#connectLane(lane)
        } catch (error) {
          this.lanes.splice(this.lanes.indexOf(lane), 1)
          throw error
        }
        this.log(`bridge: lane ${lane.index + 1} — its own tab for a parallel call`)
        await this.#staggerLane()
        return lane
      }
      await this.#waitForLane(signal)
    }
  }

  /** Take a start slot: the lanes' navigations are spread out so Google does not see a burst. */
  async #staggerLane() {
    if (this.laneStaggerMs <= 0) return
    const slot = Math.max(Date.now(), this.lastLaneAt + this.laneStaggerMs)
    this.lastLaneAt = slot
    const wait = slot - Date.now()
    if (wait > 0) await sleep(wait)
  }

  /** The lane is free: wake one of those waiting. */
  #releaseLane(lane) {
    lane.busy = false
    lane.idleSince = Date.now()
    const waiter = this.laneWaiters.shift()
    if (waiter) waiter()
  }

  #waitForLane(signal) {
    return new Promise((resolve) => {
      this.laneWaiters.push(resolve)
      // Insurance against a lost wake-up: while the lane is still busy, choosing again breaks
      // nothing.
      const timer = setTimeout(resolve, 250)
      timer.unref()
    })
  }

  /** Close the lanes that have idled for a long time: no spare tabs should sit in the browser. */
  #dropIdleLanes() {
    const now = Date.now()
    for (const lane of this.lanes.slice(1)) {
      if (lane.busy || !lane.client || now - lane.idleSince < this.laneIdleMs) continue
      this.#retireLane(lane)
      this.log(`bridge: lane ${lane.index + 1} idled — its tab was removed`)
    }
  }

  /** Remove a lane's tab and connection; the lane itself leaves the pool. */
  #retireLane(lane) {
    const position = this.lanes.indexOf(lane)
    if (position > 0) this.lanes.splice(position, 1)
    const client = lane.client
    lane.client = null
    lane.tabClaimed = false
    if (!client) return
    const signal = AbortSignal.timeout(5_000)
    this.callToolOn(lane, 'browser_tabs', { action: 'close' }, signal, 5_000)
      .catch(() => {})
      .then(() => client.close())
      .catch(() => {})
  }

  /**
   * «Navigate and parse» on one lane. The lane is held for the duration of the call: parallel
   * requests travel in different tabs and cannot interrupt each other's navigation, while
   * sequential ones reuse the tab already open.
   */
  async #withLane(task) {
    const lane = await this.#acquireLane()
    try {
      return await task(lane)
    } finally {
      this.#releaseLane(lane)
    }
  }

  /** Path of the playwright-mcp CLI, located the way Node locates a dependency. */
  get cliPath() {
    return playwrightMcpCli()
  }

  get endpoint() {
    // playwright-mcp checks the Host header: the URL must carry the name it considers its own
    // (localhost by default), otherwise it answers «Access is only allowed at …».
    return `http://${this.hostName}:${this.port}/mcp`
  }

  /**
   * The extension authorization token: `DSH_BROWSER_EXTENSION_TOKEN` /
   * `PLAYWRIGHT_MCP_EXTENSION_TOKEN` first, then the credentials record this plugin owns. A token
   * that came from the environment is written into that record, so an operator sets it once and
   * the profile keeps working after the variable is gone.
   * @returns the token, or an empty string when the extension has to be connected by hand.
   */
  async resolveToken() {
    if (this.token !== undefined) return this.token
    const fromEnvironment = process.env.DSH_BROWSER_EXTENSION_TOKEN || process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN || ''
    if (fromEnvironment) {
      this.token = fromEnvironment
      this.tokenSource = 'environment'
      if (this.storeToken !== null) {
        try {
          await this.storeToken(fromEnvironment)
          this.tokenSource = 'credentials'
        } catch (error) {
          this.log(`could not store the extension token: ${error.message}`)
        }
      }
      return this.token
    }
    this.token = ''
    this.tokenSource = 'none'
    if (this.readToken !== null) {
      try {
        this.token = (await this.readToken()) || ''
        if (this.token) this.tokenSource = 'credentials'
      } catch (error) {
        this.log(`could not read the extension token: ${error.message}`)
      }
    }
    return this.token
  }

  /** Status for diagnostics and for error messages. */
  status() {
    return {
      running: Boolean(this.child && this.child.exitCode === null),
      connected: Boolean(this.lanes[0].client),
      lanes: `${this.lanes.filter((lane) => lane.client).length}/${this.laneLimit}`,
      endpoint: this.endpoint,
      tools: this.toolSchemas.size,
      // Which server the numbers above describe: one this bridge started, or one it found
      // listening — only the first carries a token this bridge resolved.
      server: this.serverOwner ?? 'not started',
      extensionToken: this.token === undefined ? 'not read yet'
        : this.token ? `set (${this.tokenSource})` : 'missing (a Connect click in Chrome is required)',
      lastConnectError: this.lastConnectError,
      logFile: this.logsPath,
    }
  }

  /** Start the server (when it is not up) and connect. Repeated calls are idempotent. */
  async ensure() {
    if (this.lanes[0].client) return this
    if (this.starting) return this.starting
    this.starting = this.#start().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  async #start() {
    if (!this.child || this.child.exitCode !== null) {
      // The log describes one server relationship, so it is cut where a new one begins — and that
      // cut has to come before anything is said: resolving the token writes a notice here, and a
      // cut further down used to erase exactly the line that explained a missing pairing. A
      // reconnect to a live child keeps that child's history.
      try {
        rmSync(`${this.logsPath}`, { force: true })
      } catch {}
      // The token is resolved on every relationship, not only on the branch that spawns a server:
      // the credentials record is read and an environment token is stored here, and the branch
      // that takes over a live server — the common one after a harness restart, since the relay
      // outlives the harness on purpose — used to return without ever reaching that code.
      const token = await this.resolveToken()
      if (!(await portFree(this.port))) {
        // The port is taken: most likely this is a live playwright-mcp of a previous run. Take it
        // over — the connection to the browser then survives a harness restart. The pairing token
        // is baked into that server, so this bridge cannot supply it and the extension waits for
        // a Connect click: say so before attaching, as nothing else here can tell the two apart.
        this.serverOwner = 'took over'
        this.log(
          `a playwright-mcp is already listening on ${this.endpoint}, attaching to it; it was not started` +
          ` by this bridge, so its pairing token is not the ${
            token ? `one this bridge holds (${this.tokenSource})` : 'one this bridge is missing'
          }`,
        )
        await this.#waitListening(5_000)
        try {
          await this.#connectClient()
          if (this.toolSchemas.has('browser_navigate')) return this
        } catch {}
        throw new Error(
          `port ${this.port} is held by a process that is not playwright-mcp; free it or set the bridge port`,
        )
      }
      await this.#spawnServer()
    }
    await this.#waitListening()
    // A server this bridge started can still lose the race for the port: the child exits with
    // EADDRINUSE and the client below then attaches to whoever is listening. That is a takeover.
    if (this.child && this.child.exitCode !== null) this.serverOwner = 'took over'
    else if (this.child) this.serverOwner = 'spawned'
    await this.#connectClient()
    return this
  }

  async #spawnServer() {
    // Resolved by #start() before the branches; this returns the memo, so the two paths cannot
    // disagree about which token the server is handed.
    const token = await this.resolveToken()
    const args = [
      this.cliPath,
      '--extension',
      '--browser=chrome',
      '--shared-browser-context',
      `--port=${this.port}`,
      '--host=127.0.0.1',
      `--output-dir=${this.outputDir}`,
      // By default the server waits 60 s for a navigation: in that time the bridge would have
      // retried several times while the tab stayed busy the whole way.
      `--timeout-navigation=${this.serverNavigationTimeoutMs}`,
      // playwright-mcp compares the Host header in full, port included: the list has to contain
      // host:port, otherwise it answers 403 «Access is only allowed at …».
      `--allowed-hosts=localhost:${this.port},127.0.0.1:${this.port}`,
    ]
    this.log(`starting playwright-mcp: ${args.slice(1).join(' ')}`)
    const child = spawn(process.execPath, args, {
      cwd: PLUGIN_DIR,
      env: {
        ...process.env,
        // The token from the extension popup: when the server sends the same token, the extension
        // connects by itself, without a Connect click.
        ...(token ? { PLAYWRIGHT_MCP_EXTENSION_TOKEN: token } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child
    const sink = (chunk) => {
      for (const line of String(chunk).split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        this.logTail.push(trimmed)
        while (this.logTail.length > this.logTailLines) this.logTail.shift()
        try {
          appendFileSync(this.logsPath, trimmed + '\n')
        } catch {}
      }
    }
    child.stdout.on('data', sink)
    child.stderr.on('data', sink)
    child.on('exit', (code, signal) => {
      for (const lane of this.lanes) {
        lane.client = null
        lane.tabClaimed = false
      }
      this.toolSchemas.clear()
      this.child = null
      this.log(`playwright-mcp exited (${code ?? signal})`)
    })
    child.on('error', (error) => {
      this.lastConnectError = error.message
      this.log(`could not start playwright-mcp: ${error.message}`)
    })
  }

  async #waitListening(timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.child && this.child.exitCode !== null) {
        throw new Error(`playwright-mcp died at startup: ${this.logTail.slice(-6).join(' | ')}`)
      }
      const free = await portFree(this.port)
      if (!free) return
      await sleep(250)
    }
    throw new Error(`playwright-mcp did not take port ${this.port} within ${timeoutMs} ms`)
  }

  /** Primary lane: connection, tool list, ready for work. */
  async #connectClient() {
    await this.#connectLane(this.lanes[0], { listTools: true })
  }

  /**
   * Connect a lane. Retried: the transport and the client are created afresh for every attempt,
   * because connect() starts the transport and a transport cannot be started twice. Only the
   * primary lane fetches the tool list — it is the same for all lanes.
   */
  async #connectLane(lane, { listTools = false } = {}) {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
    let lastError = null
    for (let attempt = 0; attempt < 8; attempt++) {
      const client = new Client({ name: lane.clientName, version: '0.1.0' })
      const transport = new StreamableHTTPClientTransport(new URL(this.endpoint))
      try {
        await client.connect(transport)
        lane.client = client
        lane.callsSinceConnect = 0
        lane.idleSince = Date.now()
        if (listTools) {
          const tools = await client.listTools()
          this.toolSchemas.clear()
          for (const tool of tools.tools) this.toolSchemas.set(tool.name, tool)
          this.log(
            `connected: ${this.toolSchemas.size} browser tools on ${this.endpoint}` +
            ` · server ${this.serverOwner ?? 'unknown'} · token ${this.tokenSource ?? 'not resolved'}`,
          )
        }
        this.lastConnectError = null
        return
      } catch (error) {
        lastError = error
        try {
          await client.close()
        } catch {}
        await sleep(500)
      }
    }
    this.lastConnectError = lastError?.message || String(lastError)
    throw new Error(`the MCP client did not connect to ${this.endpoint}: ${this.lastConnectError}`)
  }

  /** Name of the JavaScript-function parameter of browser_evaluate (it changed across versions). */
  #evalParam() {
    const schema = this.toolSchemas.get('browser_evaluate')?.inputSchema?.properties || {}
    for (const candidate of ['function', 'javascript', 'code', 'expression']) {
      if (schema[candidate]) return candidate
    }
    return 'function'
  }

  /**
   * One tool call on any free lane — for probes and diagnostics, which do not care which tab
   * they work in.
   */
  async callTool(name, args = {}, signal, budgetOverride) {
    return this.#withLane((lane) => this.#callTool(lane, name, args, signal, budgetOverride))
  }

  /**
   * Work on one lane as a whole: the callback receives the lane and keeps its tab until it
   * returns. Probes that take several steps on one page — navigate, then parse — need this.
   */
  withPage(task) {
    return this.#withLane(task)
  }

  /**
   * A call on its lane, recovering from a dead session. Only the lanes whose connection is still
   * alive survive the server: after a server restart (or a dropped link) its MCP session no
   * longer exists and every call answers «Session not found». Such a lane is reconnected as a
   * whole — connection anew, tab anew — and the call is retried once.
   */
  async #callTool(lane, name, args = {}, signal, budgetOverride) {
    try {
      return await this.callToolOn(lane, name, args, signal, budgetOverride)
    } catch (error) {
      if (!isDeadSession(error)) throw error
      this.log(`${name}: the session of lane ${lane.index + 1} died (${short(error.message)}) — reconnecting the lane`)
      this.#dropLaneConnection(lane)
      await this.ensure()
      await this.#connectLane(lane, { listTools: lane.index === 0 })
      return this.callToolOn(lane, name, args, signal, budgetOverride)
    }
  }

  /** The lane's connection is no longer usable: drop it, the lane will open a fresh tab. */
  #dropLaneConnection(lane) {
    const client = lane.client
    lane.client = null
    lane.tabClaimed = false
    lane.callsSinceConnect = 0
    if (!client) return
    client.close().catch(() => {})
  }

  /**
   * One tool call on its own lane. Returns the text of the answer, assembled. This is the hook
   * where the checks that replace the browser's answer attach.
   * @param lane - the lane: its MCP connection and its tab.
   * @param name - the playwright-mcp tool name.
   * @param args - tool arguments.
   * @param signal - cancellation.
   * @param budgetOverride - this call's budget; by default the first call after a connection
   *   tolerates more (the extension handshake lives in it), the rest get the ordinary quick-call
   *   budget.
   */
  async callToolOn(lane, name, args = {}, signal, budgetOverride) {
    await this.ensure()
    const handshake = lane.callsSinceConnect === 0 ? this.connectTimeoutMs : 0
    const budget = Math.max(budgetOverride ?? this.toolTimeoutMs, handshake)
    lane.callsSinceConnect += 1
    const timeout = AbortSignal.timeout(budget)
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout
    let result
    try {
      result = await lane.client.callTool({ name, arguments: args }, { signal: active, timeout: budget })
    } catch (error) {
      // The bridge budget ran out while the browser had not: this is not a failed navigation,
      // the navigation is still going in the tab. Mark it so the caller waits and retries.
      if (timeout.timedOut && !signal?.aborted) {
        error.timedOut = true
        this.log(`${name}: did not fit into ${budget} ms, the browser is still working on the call`)
      }
      throw error
    }
    const text = (result.content || [])
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n')
    if (result.isError) {
      throw new Error(`${name}: ${text.slice(0, 800) || 'tool error'}`)
    }
    return text
  }

  /**
   * The same evaluate, but the result is written as a file into the server's output directory:
   * large pages do not fit into a tool answer. The file name is unique per call: parallel lanes
   * write into one server directory.
   */
  async evaluateToFile(lane, functionSource, baseName, signal) {
    await this.ensure()
    const filename = `dsh-${baseName}-${process.pid}-${lane.index}-${++this.fileSeq}.json`
    const text = await this.#callTool(lane, 'browser_evaluate', { [this.#evalParam()]: functionSource, filename }, signal)
    const candidates = [`${this.outputDir}/${filename}`, `${PLUGIN_DIR}.output/${filename}`, `${PLUGIN_DIR}${filename}`]
    const mentioned = /([\/A-Za-z0-9._-]+\.json)/.exec(text)
    if (mentioned) {
      const path = mentioned[1]
      candidates.unshift(path.startsWith('/') ? path : `${this.outputDir}/${path.replace(/^.\//, '')}`)
    }
    const paths = [...new Set(candidates)]
    for (const candidate of paths) {
      try {
        const raw = readFileSync(candidate, 'utf8')
        const parsed = safeJson(raw)
        return parsed === null ? raw : parsed
      } catch {}
    }
    // The file lands in the output directory of the server that started it: when the bridge
    // connected to somebody else's server (the port was taken), it does not know that directory.
    // Then take the content straight from the tool answer.
    this.log(`evaluate: file ${filename} not found among ${paths.join(', ')} — taking the content from the answer`)
    return await this.evaluate(lane, functionSource, signal)
  }

  /**
   * The lane's own tab. There is one server for all connections (`--shared-browser-context`),
   * and a new MCP client claims the pages of the shared context for itself on connect, picking
   * the first one: without its own tab a lane would travel on somebody else's page, and another
   * session would overwrite the results page mid-request. A page opened through `browser_tabs
   * new` is claimed by nobody else.
   */
  async #claimTab(lane, signal) {
    await this.#callTool(lane, 'browser_tabs', { action: 'new' }, signal, 5_000)
    lane.tabClaimed = true
    this.log(`bridge: lane ${lane.index + 1} — a separate tab was opened`)
    await this.#closeStaleTabs(lane, signal)
  }

  /** Close the marked tabs of bridges whose process has already died. */
  async #closeStaleTabs(lane, signal) {
    const list = await this.#callTool(lane, 'browser_tabs', { action: 'list' }, signal, 5_000).catch(() => '')
    const mine = this.lanes.map((own) => own.marker)
    const stale = parseTabLines(list)
      .filter((tab) => !tab.current && !mine.some((marker) => tab.url.includes(marker)))
      .map((tab) => {
        // The marker starts with the process pid; extra lanes append the lane number to it.
        let pid = 0
        try {
          pid = tabMarkerPid(new URL(tab.url).searchParams.get(TAB_MARKER_PARAM))
        } catch {}
        return { ...tab, pid }
      })
      .filter((tab) => tab.pid > 0 && !pidAlive(tab.pid))
      .sort((a, b) => b.index - a.index)
    for (const tab of stale) {
      await this.#callTool(lane, 'browser_tabs', { action: 'close', index: tab.index }, signal, 5_000).catch(() => {})
      this.log(`bridge: removed tab #${tab.index} of the bridge of process ${tab.pid}`)
    }
  }

  /**
   * Open a URL in the lane's own tab.
   *
   * A live tab is not a Playwright sandbox: a page on it can take the navigation over (Google
   * appends sei= and reloads itself, while the tab is still travelling from the old address).
   * Playwright rejects such a call with ERR_ABORTED although the tab has already settled on the
   * wanted results page — and the other way round: the address stayed old, which only means the
   * navigation never happened. So: wait for where the tab settles, compare with the target,
   * repeat the navigation on a mismatch; if the retries stall, go to the address through the page
   * itself, bypassing Playwright's goto.
   *
   * @param lane - the lane whose tab navigates.
   * @param url - the target address.
   * @param signal - cancellation of the tool call.
   * @param totalBudgetMs - total budget including all retries.
   */
  async navigate(lane, url, signal, totalBudgetMs = this.navigateTotalMs) {
    if (!lane.tabClaimed) await this.#claimTab(lane, signal)
    const deadline = Date.now() + Math.max(this.navigateTimeoutMs, totalBudgetMs)
    const left = () => deadline - Date.now()
    let lastError = null
    let landed = ''
    for (let attempt = 1; attempt <= this.navigateAttempts; attempt++) {
      if (signal?.aborted) throw new Error(`navigate: the navigation was cancelled (${url})`)
      if (left() < 1_000) break
      try {
        await this.#callTool(lane, 'browser_navigate', { url }, signal, Math.min(this.navigateTimeoutMs, left()))
        return
      } catch (error) {
        if (signal?.aborted) throw error
        if (!isRetryableNavigation(error)) throw error
        lastError = error
        // Let the tab land first: often it is already travelling to the target and no retry is
        // needed.
        landed = await this.settledHref(lane, signal, Math.min(this.settleTimeoutMs, Math.max(0, left())))
        if (this.#landedOn(landed, url)) {
          this.log(`navigate: ${short(error.message)} — the tab settled on the target, continuing`)
          return
        }
        if (attempt < this.navigateAttempts && left() > 2_000) {
          this.log(
            `navigate: attempt ${attempt}/${this.navigateAttempts} — ${short(error.message)}, the tab is at ${landed || 'an unknown address'}, retrying`,
          )
          await sleep(500 * attempt)
        }
      }
    }
    if (left() > 3_000) {
      this.log(`navigate: browser_navigate is stalling, going to the address through the page itself`)
      landed = await this.#forceNavigate(lane, url, signal, Math.max(0, left()))
      if (this.#landedOn(landed, url)) return
    }
    throw new Error(
      `navigate: ${lastError ? short(lastError.message) : 'could not navigate'}; the tab is at ${landed || 'an unknown address'}, ${url} is required`,
    )
  }

  /**
   * The address the tab has calmed down at: two identical samples in a row while the document is
   * no longer loading. During a navigation evaluate may fail — that is part of waiting, not an
   * error.
   */
  async settledHref(lane, signal, budgetMs = this.settleTimeoutMs) {
    const deadline = Date.now() + Math.max(0, budgetMs)
    let last = ''
    while (Date.now() < deadline) {
      const sample = await this.evaluate(lane, '() => [location.href, document.readyState]', signal, 3_000).catch(() => null)
      const href = Array.isArray(sample) ? String(sample[0] || '') : ''
      const ready = Array.isArray(sample) ? String(sample[1] || '') : ''
      if (href) {
        const settled = href === last && ready !== 'loading'
        last = href
        if (settled) return last
      }
      await sleep(SETTLE_POLL_MS)
    }
    return last
  }

  /**
   * The last resort for changing the address: order the page itself to navigate. The navigation
   * is deferred by a tick so that evaluate returns its result before the navigation destroys the
   * execution context.
   */
  async #forceNavigate(lane, url, signal, budgetMs = this.settleTimeoutMs * 2) {
    const script = `() => { window.setTimeout(() => { location.assign(${JSON.stringify(url)}) }, 0); return location.href }`
    await this.#callTool(lane, 'browser_evaluate', { [this.#evalParam()]: script }, signal, 4_000).catch((error) => {
      this.log(`navigate: the forced navigation answered with ${short(error.message)} — that is expected, the context is changing`)
    })
    const landed = await this.settledHref(lane, signal, Math.max(1_000, Math.min(this.settleTimeoutMs * 2, budgetMs)))
    return landed
  }

  /** Does the final address match the target: host + path + query (for a results page — q). */
  #landedOn(landed, target) {
    try {
      const a = new URL(String(landed))
      const b = new URL(String(target))
      if (a.host !== b.host || a.pathname !== b.pathname) return false
      const qa = a.searchParams.get('q')
      const qb = b.searchParams.get('q')
      if (qa !== null || qb !== null) return qa === qb
      return a.search === b.search
    } catch {
      return false
    }
  }

  /** Run JavaScript in the lane's current page and return the serializable value. */
  async evaluate(lane, functionSource, signal, budgetOverride) {
    const param = this.#evalParam()
    const text = await this.#callTool(lane, 'browser_evaluate', { [param]: functionSource }, signal, budgetOverride)
    return parseToolJson(text)
  }

  /**
   * Google search through your browser. A repeated query comes from the cache so the same results
   * page is not requested from Google twice in a session.
   * @returns {{sources: Array<{url:string,title:string,snippet:string}>, signals: string[], pageUrl: string}}
   */
  async googleSearch(query, limit, signal) {
    const cacheKey = `${query}\u0000${limit}`
    const cached = this.searchCache.get(cacheKey)
    if (cached && Date.now() - cached.at < this.searchCacheTtlMs) return cached.value
    const value = await this.#withLane((lane) => this.#googleSearch(lane, query, limit, signal))
    this.searchCache.set(cacheKey, { at: Date.now(), value })
    return value
  }

  async #googleSearch(lane, query, limit, signal) {
    const url = searchUrl(query, limit, lane.marker, this.acceptLanguage)
    await this.navigate(lane, url, signal)
    let payload = await this.evaluate(lane, `(${serpExtractor})`, signal)
    // The parse may have landed on a tab that another session took over at that moment: a
    // different MCP client can claim the lane's page. Compare the parsed address with the target
    // and, when the tab was stolen, open a new one for the lane.
    if (!this.#landedOn(payload?.url || '', url)) {
      this.log(`search: the results were parsed at ${short(payload?.url || 'an unknown address')}, the tab was stolen — opening my own`)
      lane.tabClaimed = false
      await this.navigate(lane, url, signal)
      payload = await this.evaluate(lane, `(${serpExtractor})`, signal).catch(() => payload)
    }
    // A results page is sometimes still drawn after domcontentloaded: when there are no headings
    // and the page is not a stub at the same time (no signals), give it a second.
    if (!(payload?.results || []).length && !(payload?.signals || []).length) {
      await sleep(1_000)
      const again = await this.evaluate(lane, `(${serpExtractor})`, signal).catch(() => null)
      if (again && (again.results || []).length) payload = again
    }
    const sources = (payload?.results || [])
      .filter((item) => item?.url && keepResult(item.url))
      .map((item) => ({
        url: unwrapRedirect(item.url),
        title: item.title || '',
        snippet: item.snippet || '',
      }))
      .filter((item) => keepResult(item.url))
      .slice(0, limit)
    return { sources, signals: payload?.signals || [], pageUrl: payload?.url || url }
  }

  /** The rendered HTML of a page. */
  async renderHtml(url, signal) {
    return this.#withLane(async (lane) => {
      // Foreign pages load slower than a results page: the navigation budget is wider, still
      // inside the web_fetch budget.
      await this.navigate(lane, url, signal, this.navigateTotalMs + 6_000)
      const payload = await this.evaluateToFile(lane, `(${pageExtractor})`, 'page', signal)
      return payload || { url, html: '', text: '' }
    })
  }

  /** Close the connections of all lanes and stop the server. */
  async stop() {
    for (const lane of this.lanes.slice()) {
      const client = lane.client
      lane.client = null
      lane.tabClaimed = false
      if (client) {
        try {
          await client.close()
        } catch {}
      }
    }
    const child = this.child
    this.child = null
    if (child && child.exitCode === null) {
      try {
        child.kill('SIGTERM')
      } catch {}
    }
  }
}

/** Step of waiting for «the tab has landed»; only the ceiling is configurable. */
const SETTLE_POLL_MS = 300

/**
 * playwright-mcp tools answer with Markdown holding a `### Result` section, where the JSON value
 * sits. Extract it; when there is nothing to parse, return the text as it is.
 */
export function parseToolJson(text) {
  if (!text) return null
  const marker = /### Result\n([\s\S]*?)(?=\n### |$)/.exec(text)
  const body = (marker ? marker[1] : text).trim()
  const direct = safeJson(body)
  if (direct !== null) return direct
  const start = body.search(/[[{"]/)
  if (start !== -1) {
    const parsed = safeJson(body.slice(start))
    if (parsed !== null) return parsed
  }
  return body
}

function safeJson(value) {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

/**
 * The one instance per process: both the providers and the probes go through it. The
 * configuration is fixed by the FIRST creation — later calls return the same bridge and ignore
 * the options they pass, because the server has already been spawned with those values.
 */
let singleton = null
export function getBridge(options) {
  if (!singleton) singleton = new BrowserBridge(options)
  return singleton
}

/** Read the last lines of the bridge log (for diagnostics from the chat). */
export function bridgeLogLines(count = 20) {
  try {
    return readFileSync(`${PLUGIN_DIR}.bridge.log`, 'utf8').trim().split('\n').slice(-count)
  } catch {
    return []
  }
}
