/**
 * web-browser — the host half: a real browser instead of scraped search results.
 *
 * The `ctx.web` registry gains two providers:
 *
 *   `browser-google`     — Google search through your ordinary Chrome (the same browser you work
 *                          in by hand: main-profile cookies, captchas you have already passed).
 *                          There is one engine: when the browser does not answer, the search ends
 *                          in an error carrying the bridge diagnostics (where the navigation went
 *                          and where the tab settled).
 *   `browser-rendered`   — page reading: a quick fetch() first, and when the page is assembled by
 *                          JavaScript or gated by an anti-bot check, the same Chrome with a fully
 *                          rendered DOM.
 *
 * bridge.mjs runs the browser: it starts `@playwright/mcp --extension` (the official bridge
 * through the «Playwright Extension» extension, no separate profile) and keeps the lane
 * connections, one tab each. The same server is connected by `@deepseek-ai/dsh-mcp-client` as the
 * interactive `mcp__browser__*` tools, which is why there is one browser.
 *
 * Wiring in ~/.dsh/profiles/<profile>/cordis.patch.yml — the bundle layer of this package
 * (`./cordis.patch.yml`) inserts the entry below; the profile supplies the values:
 *
 *   - id: web-browser
 *     name: '@rkfg/dsh-web-browser'
 *     config:
 *       port: 8931
 *
 * A test of this package reaches the helpers through a relative path into bridge.mjs, never
 * through an extra export of this entry.
 *
 * @module dsh-web-browser
 */

import z from '@deepseek-ai/schemastery'
import { getBridge, bridgeLogLines, needsBrowser, capHtml, resolveConfig, TOKEN_RECORD, SEARCH_PROVIDER_ID, FETCH_PROVIDER_ID } from './bridge.mjs'

/** Plugin name for the loader. */
export const name = 'web-browser'

const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0 Safari/537.36'

/**
 * Every field is optional on purpose: the priority chain is `Config` → `DSH_BROWSER_*` → the
 * built-in default in `bridge.mjs`, and a field with a schema default would always win, silently
 * ignoring the environment of an existing install.
 *
 * None of the fields is `.volatile()`: the MCP server is spawned once with the port, the output
 * directory and the navigation timeout, the lanes are a pool sized at startup, and the providers
 * are handed to `ctx.web` at activation. Changing any of them means restarting the profile.
 *
 * @typedef {Object} Config
 * @property {number} [port]
 * @property {string} [hostName]
 * @property {string} [outputDir]
 * @property {boolean} [autostart]
 * @property {boolean} [searchEnabled]
 * @property {boolean} [debug]
 * @property {number} [lanes]
 * @property {number} [laneIdleMs]
 * @property {number} [laneStaggerMs]
 * @property {number} [connectTimeoutMs]
 * @property {number} [toolTimeoutMs]
 * @property {number} [navigateTimeoutMs]
 * @property {number} [navigateTotalMs]
 * @property {number} [navigateAttempts]
 * @property {number} [settleTimeoutMs]
 * @property {number} [serverNavigationTimeoutMs]
 * @property {number} [fetchTimeoutMs]
 * @property {number} [searchCacheMs]
 * @property {number} [maxHtmlBytes]
 * @property {string} [acceptLanguage]
 */

export const Config = z.object({
  port: z.natural().description('Port of the playwright-mcp server the bridge owns.'),
  hostName: z.string().description('Host name in the server URL; the server compares the Host header in full.'),
  outputDir: z.string().description('Where the server writes its tool files, relative to the plugin when not absolute.'),
  autostart: z.boolean().description('Start the MCP server when the plugin is mounted; the browser itself is only touched by the first action.'),
  searchEnabled: z.boolean().description('Offer the browser-google search provider at all.'),
  debug: z.boolean().description('Log the steps of reading a page.'),
  lanes: z.natural().description('How many lanes — an MCP connection with its own tab — the bridge keeps.'),
  laneIdleMs: z.natural().description('After this much idling an extra lane closes its tab and connection.'),
  laneStaggerMs: z.natural().description('Pause between the start of two lanes, so Google does not see a burst.'),
  connectTimeoutMs: z.natural().description('Budget of the first call after a connection; the extension handshake lives in it.'),
  toolTimeoutMs: z.natural().description('Budget of an ordinary browser tool call.'),
  navigateTimeoutMs: z.natural().description('Budget of one navigation attempt.'),
  navigateTotalMs: z.natural().description('Navigation budget including all retries.'),
  navigateAttempts: z.natural().description('How many times to navigate when the tab stayed on the previous address.'),
  settleTimeoutMs: z.natural().description('How long to wait for the tab to settle at a stable address.'),
  serverNavigationTimeoutMs: z.natural().description('--timeout-navigation of the server: after how long it gives up on a stuck navigation itself.'),
  fetchTimeoutMs: z.natural().description('Timeout of the quick fetch() path of web_fetch.'),
  searchCacheMs: z.natural().description('How long a results page is cached, so one query is not sent to Google twice.'),
  maxHtmlBytes: z.natural().description('Ceiling of the page size handed to web_fetch, in UTF-8 bytes.'),
  acceptLanguage: z.string().description('Accept-Language of the quick path; also decides the hl and gl of the Google search URL.'),
})

export const inject = ['web']

/** Tail of the bridge journal for the error text. The bridge's own events (navigation attempts,
 * what happened to the tab) are what matters; the playwright-mcp startup banner is useless in a
 * search error. */
function bridgeNotes(bridge, count = 4) {
  try {
    const live = bridge.recentNotes(count)
    if (live.length) return live
  } catch {}
  return bridgeLogLines(count)
}

export function apply(ctx, config = {}) {
  // Resolved once: Config wins, then DSH_BROWSER_*, then the defaults in bridge.mjs. The bridge
  // singleton is created from these values, and everything below reads the same object.
  const options = resolveConfig(config)
  // The extension token is a binding secret, so it is not a field of this row: it lives in the
  // credentials record this plugin owns, read before the server is spawned. The seam is optional
  // — a composition without a credentials store keeps the environment as its only source — so it
  // is taken with `ctx.get` rather than declared in `inject`, which would hold the whole entry
  // back and take the web providers with it.
  const store = ctx.get('credentials')
  const bridgeOptions = {
    ...options,
    readToken: store ? async () => (await store.readRecord(TOKEN_RECORD))?.payload?.token ?? '' : null,
    storeToken: store
      ? (value) => store.modifyRecord(TOKEN_RECORD, (current) =>
        current?.payload?.token === value ? undefined : { kind: 'grant', payload: { token: value } })
      : null,
  }
  let log = () => {}
  const debug = options.debug
    ? (line, at) => console.error(`  [plainFetch] ${line} · ${Date.now() - at} ms`)
    : () => {}

  const searchProvider = {
    id: SEARCH_PROVIDER_ID,
    title: 'Google through your Chrome',
    description: {
      en: 'Searches Google in your own browser: main-profile cookies, no API key, one tab per request.',
      zh: '在你的浏览器中搜索 Google：主配置文件 Cookie，无需 API 密钥，每个请求一个标签页。',
    },
    /** Cheap local check with no network: the browser connects lazily, so a try is always allowed. */
    available() {
      return options.searchEnabled
    },
    async search(request, signal) {
      const limit = Math.max(1, Math.min(request.maxResults ?? 10, 20))
      const bridge = getBridge({ ...bridgeOptions, log })
      let result
      try {
        result = await bridge.googleSearch(request.query, limit, signal)
      } catch (error) {
        if (signal?.aborted) throw error
        // One engine, so a failed search is exactly a failed browser: the bridge's latest events
        // (where the navigation went, what the tab did) are appended to the bridge error.
        const notes = bridgeNotes(bridge, 4)
        throw new Error(`${error.message}${notes.length ? ` | bridge events: ${notes.join(' | ')}` : ''}`)
      }
      const { sources, signals, pageUrl } = result
      if (!sources.length) {
        throw new Error(
          `google-browser: no results parsed from ${pageUrl}${signals.length ? ` (signals: ${signals.join(', ')})` : ''}`,
        )
      }
      return {
        sources,
        truncated: false,
        engine: 'google-browser',
        content: signals.length ? `google-browser: page signals — ${signals.join(', ')}` : undefined,
      }
    },
  }

  const startedAt = Date.now()

  async function plainFetch(url, signal) {
    debug(`start ${url}`, startedAt)
    const timeout = AbortSignal.timeout(options.fetchTimeoutMs)
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout
    const response = await fetch(url, {
      signal: active,
      redirect: 'follow',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': options.acceptLanguage,
      },
    })
    debug(`answer ${response.status} ${response.headers.get('content-type')}`, startedAt)
    const contentType = response.headers.get('content-type') || ''
    const body = await response.text()
    debug(`body ${body.length} bytes`, startedAt)
    return { url: response.url || url, statusCode: response.status, contentType, body }
  }

  const fetchProvider = {
    id: FETCH_PROVIDER_ID,
    title: 'Rendered pages through your Chrome',
    description: {
      en: 'Quick fetch first; pages assembled by JavaScript or gated by an anti-bot check are read from a rendered Chrome instead.',
      zh: '先快速抓取；由 JavaScript 组装或被反机器人检查拦截的页面改为从渲染后的 Chrome 读取。',
    },
    available() {
      return true
    },
    async fetch(request, signal) {
      const { url } = request
      if (options.debug) console.error('  [fetchProvider] enter', url)
      let fast = null
      try {
        fast = await plainFetch(url, signal)
        const isHtml = /text\/html|application\/xhtml/.test(fast.contentType)
        if (!isHtml) {
          const capped = capHtml(fast.body, options.maxHtmlBytes)
          return {
            url: fast.url,
            statusCode: fast.statusCode,
            body: { kind: 'text', content: capped.html },
            truncated: capped.truncated,
          }
        }
        if (options.debug) console.error('  [fetchProvider] needsBrowser =', needsBrowser(fast.body, fast.statusCode))
        if (!needsBrowser(fast.body, fast.statusCode)) {
          const capped = capHtml(fast.body, options.maxHtmlBytes)
          return {
            url: fast.url,
            statusCode: fast.statusCode,
            body: { kind: 'html', content: capped.html },
            truncated: capped.truncated,
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error
        log(`the plain fetch did not do (${url}): ${error.message}`)
      }

      const bridge = getBridge({ ...bridgeOptions, log })
      const page = await bridge.renderHtml(url, signal)
      const capped = capHtml(page.html || '', options.maxHtmlBytes)
      if (!capped.html && !page.text) {
        throw new Error(
          `the browser did not return the page ${url}: ${fast ? `HTTP ${fast.statusCode}` : 'an empty DOM'}; bridge log: ${bridgeLogLines(4).join(' | ')}`,
        )
      }
      // Once the browser has given content, the page is reachable: 200. The status of the quick
      // path (often 403/429 behind an anti-bot) stays in the log.
      if (fast && fast.statusCode >= 400) {
        log(`the plain fetch answered HTTP ${fast.statusCode} for ${url}, the content was taken from the browser`)
      }
      return {
        url: page.url || url,
        statusCode: 200,
        body: capped.html ? { kind: 'html', content: capped.html } : { kind: 'text', content: page.text },
        truncated: capped.truncated,
      }
    },
  }

  log = (line) => {
    try {
      ctx.logger?.('web-browser')?.info?.(line)
    } catch {
      /* logging must never bring the plugin down */
    }
  }
  ctx.web.registerSearchProvider(searchProvider)
  ctx.web.registerFetchProvider(fetchProvider)
  // The server comes up right away: the interactive tools connect to it when the profile starts,
  // while the browser (the extension) is only touched by the first real action. On a harness
  // restart the live server is taken over, so the browser session is not broken.
  if (options.autostart) {
    getBridge({ ...bridgeOptions, log })
      .ensure()
      .catch((error) => log(`the browser server did not start: ${error.message}`))
  }
  log(
    `browser web layer: search ${SEARCH_PROVIDER_ID} (Google through your Chrome), reading ${FETCH_PROVIDER_ID}; the interactive tools are the same server on ${getBridge({ ...bridgeOptions }).endpoint}`,
  )
}
