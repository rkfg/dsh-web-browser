# @rkfg/dsh-web-browser

A web layer for [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) that runs on your real Chrome: `web_search` and `web_fetch` stop being an HTTP client pretending to be a browser, and the interactive browser tools drive the same window. One browser, one set of cookies, one set of tabs.

The browser is Microsoft's official bridge — `@playwright/mcp` in `--extension` mode, talking to the «Playwright Extension» in your existing Chrome. No second profile, no custom browser build. Russian copy: [README.ru.md](README.ru.md).

## Entries

The bundle layer (`cordis.patch.yml`) inserts exactly one entry. It deliberately does not insert the two rows that depend on the port you chose for the MCP server — the `@deepseek-ai/dsh-mcp-client` row (its `url` names that port) and the `web` row that selects the providers. Both belong to the profile, next to the port they must agree with; `scripts/install.sh` prints them.

| Entry | Module | Role |
|---|---|---|
| `web-browser` | `index.js` | the Loader four: builds the two `ctx.web` providers from the resolved configuration and mounts them |
| — | `bridge.mjs` | the single owner of the connection to Chrome: starts and supervises `@playwright/mcp --extension`, keeps the lanes, parses tool answers, owns the heuristics |

`index.js` exports `name`, `inject`, `Config` and `apply` and nothing else. A test or a probe reaches the helpers through a relative import of `bridge.mjs`, so a test convenience cannot freeze into the published API.

## How it works

| Layer | Mechanism | What it buys |
|---|---|---|
| `browser-google` | navigates your Chrome to a Google results page and parses it | results that match what you see by hand, no API key |
| `browser-rendered` | `fetch()` first, the rendered DOM when the quick path is not the real page | anti-bot gates and JS-only pages, at the cost of a tab |
| Interactive tools | `@deepseek-ai/dsh-mcp-client` on the same server as `mcp__browser__*` | navigation, snapshot, click, type, screenshot, console, network, tabs |
| Lanes | one MCP connection per tab, up to `lanes` at a time | several `web_search` queries and `web_fetch` calls in parallel, without aborting each other |
| Recovery | re-reads where the tab landed, retries, reconnects a dead lane, takes over a live server | a harness restart does not break the browser session |

`browser_navigate` in playwright-mcp is bound to a session, and one session has one current page, so a `web_search` call with several queries plus a neighbouring `web_fetch` would interrupt each other's navigation. Each lane is therefore its own MCP connection with its own tab, opened through `browser_tabs new` and marked in the address with `dsh-tab=<pid>` (extra lanes append the lane number). Lane starts are staggered, because a burst of simultaneous Google requests looks like a bot and ends in a captcha page.

A live tab is not a Playwright sandbox: Google appends `sei=` and reloads itself while the tab is still travelling from the previous address, which Playwright reports as `net::ERR_ABORTED` both when the tab has already settled on the target and when the navigation never happened. The bridge waits for where the tab settles, compares it with the target, repeats on a mismatch and, as a last resort, orders the page itself to navigate. Those events reach the bridge log and the error text the model sees.

## Requirements

- **Google Chrome** (or a Chromium-family browser the bridge can drive), running or runnable.
- **The «Playwright Extension»** installed in that Chrome, with the connection approved once — see [Security](#security).
- **DeepSeek Harness `0.2.2-rc.5`** or newer in `0.2.x`; Node 20 or newer. Dependency versions are pinned to that line: the `latest` dist-tag of the `@deepseek-ai/*` family points at an old release, and the plugin depends on the `ctx.web` provider contract as of `0.2.2-rc.5`.

## Install

```bash
dsh plugin --profile web add @rkfg/dsh-web-browser@0.1.0
```

Restart the profile. Adding an entry, changing module code and changing any field of `Config` all need a restart, because the MCP server is spawned once with the port and the timeout it was given.

Two rows belong in `~/.dsh/profiles/<profile>/cordis.patch.yml`, and both name the port:

```yaml
# The same browser server as interactive tools. failOnStartupError keeps the profile booting
# while the Chrome extension has not connected yet.
- insert:
    - id: mcp-playwright
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: browser
        transport: streamable-http
        url: http://localhost:8931/mcp
        failOnStartupError: false
        toolCallTimeoutMs: 180000

# Which provider answers web_search and web_fetch.
- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    searchProvider: browser-google
    fetchProvider: browser-rendered
```

`scripts/install.sh --port <port>` prints both rows with your port filled in.

**Why the choice has to be written down.** The base profile registers its own search and fetch providers. With this plugin's two more, several providers are usable, and `dsh-tool-web` refuses to guess:

```text
multiple usable web providers are registered (deepseek-search-api, browser-google); configure one explicitly
```

That is `WEB_PROVIDER_AMBIGUOUS`, and it is deliberate — a silently chosen provider is a web layer nobody can predict. A provider that is registered but switched off answers `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`.

## Configuration

Every field is optional, none is live-edited, and all of them need a restart. A value set here wins over its environment variable, which wins over the built-in default, so an install that only exports `DSH_BROWSER_*` keeps working unchanged.

| Field | Default | Environment | Meaning |
|---|---|---|---|
| `port` | `8931` | `DSH_BROWSER_MCP_PORT` | port of the playwright-mcp server the bridge owns |
| `hostName` | `localhost` | `DSH_BROWSER_MCP_HOSTNAME` | host name in the server URL; the server compares the `Host` header in full, port included |
| `outputDir` | `.output` (plugin-relative) | `DSH_BROWSER_OUTPUT_DIR` | where the server writes its tool files; point it elsewhere when the bridge takes over a server started from another directory |
| `autostart` | `true` | `DSH_BROWSER_AUTOSTART` | start the MCP server when the plugin is mounted. The browser itself is only touched by the first real action |
| `searchEnabled` | `true` | `DSH_BROWSER_SEARCH` | offer the `browser-google` search provider at all |
| `debug` | `false` | `DSH_BROWSER_DEBUG` | log the steps of reading a page |
| `lanes` | `4` | `DSH_BROWSER_LANES` | how many connections-with-a-tab the bridge keeps; `1` means one tab, strictly in turn |
| `laneIdleMs` | `120000` | `DSH_BROWSER_LANE_IDLE_MS` | after this much idling an extra lane closes its tab and connection |
| `laneStaggerMs` | `400` | `DSH_BROWSER_LANE_STAGGER_MS` | pause between the start of two lanes |
| `connectTimeoutMs` | `20000` | `DSH_BROWSER_CONNECT_TIMEOUT_MS` | budget of the first call after a connection; the extension handshake lives in it |
| `toolTimeoutMs` | `10000` | `DSH_BROWSER_TOOL_TIMEOUT_MS` | budget of an ordinary browser tool call |
| `navigateTimeoutMs` | `14000` | `DSH_BROWSER_NAVIGATE_TIMEOUT_MS` | budget of one navigation attempt |
| `navigateTotalMs` | `18000` | `DSH_BROWSER_NAVIGATE_TOTAL_MS` | navigation budget including all retries; `web_search` has its own `searchTimeoutMs` |
| `navigateAttempts` | `3` | `DSH_BROWSER_NAVIGATE_ATTEMPTS` | how many times to navigate when the tab stayed on the previous address |
| `settleTimeoutMs` | `4000` | `DSH_BROWSER_SETTLE_TIMEOUT_MS` | how long to wait for the tab to settle at a stable address |
| `serverNavigationTimeoutMs` | `20000` | `DSH_BROWSER_SERVER_NAVIGATION_TIMEOUT_MS` | `--timeout-navigation` of the server: after how long it gives up on a stuck navigation itself |
| `fetchTimeoutMs` | `8000` | `DSH_BROWSER_FETCH_TIMEOUT_MS` | timeout of the quick `fetch()` path |
| `searchCacheMs` | `600000` | `DSH_BROWSER_SEARCH_CACHE_MS` | how long a results page is cached, so one query is not sent to Google twice |
| `maxHtmlBytes` | `1500000` | `DSH_BROWSER_MAX_HTML_BYTES` | ceiling of the page handed to `web_fetch`, in UTF-8 bytes |
| `acceptLanguage` | `ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7` | `DSH_BROWSER_LANG` | `Accept-Language` of the quick path; also decides the `hl` and `gl` of the search URL |

The defaults are the numbers the plugin had before it had a configuration, so an existing install does not change behaviour.

## Security

The extension token is what lets the bridge drive your browser without asking. It is the difference between «the agent can use my logged-in Chrome» and nothing at all, so treat it like a password.

The bridge reads it in this order:

1. `DSH_BROWSER_EXTENSION_TOKEN`,
2. `PLAYWRIGHT_MCP_EXTENSION_TOKEN` (the variable the extension itself documents),
3. the credentials record `dsh-web-browser/extension-token`, where the plugin keeps the token.

A token that arrived through the environment is written into that record, so pairing the browser
once with the variable set covers every later start.

Where it comes from: open the «Playwright Extension» popup in Chrome; it shows the token the server expects. Copy it once. When the token matches, the extension connects by itself; when it does not, the connection waits for a **Connect** click in that popup — a safe fallback, and the reason a missing token is not fatal.

Which of the two it is, the bridge log says: the connect line names the server and where the token came from. `server spawned · token credentials` pairs without a click. `server took over` means the relay on that port was started by an earlier run — the relay outlives the harness on purpose, so this is the common case after a restart — and no token this bridge holds can pair it: the token is baked into the running server, so that process has to be stopped for the bridge to start its own.

The token is never printed, never written to the bridge log, and never sent anywhere but the local relay on `127.0.0.1`. It lives in the profile's credentials store rather than beside the installed package, so neither a reinstall nor a different installer layout moves it or loses it — and a copy of it in a repository is still a copy of your browser.

The server binds `127.0.0.1` only and checks the `Host` header (`--allowed-hosts`), so another machine cannot use the relay. Anything on this machine that can reach the port can drive the browser — that is the trust model of a real browser, and it is why the port is configurable.

## Verifying

```bash
npm ci                 # the pinned harness CLI and dependency tree (package-lock.json)
bash scripts/lint.sh   # syntax, manifests, patch layer, secrets-in-tree, language
bash scripts/check.sh  # heuristics plus an isolated harness profile
```

Neither opens a browser. `check.sh` asserts the heuristics (the browser decision, the byte cap, the results-parsing helpers, the lane layout, the `Config` → environment → default chain), then boots throwaway profiles under `.dsh-test` with their own `DSH_HOME`: one without the plugin (the contour must be able to fail), one in the bundle form as `dsh plugin add` installs it, and one where the values come from the patch while the environment names a different port. It asserts activation, that both providers appear in `ctx.web`, that the search kill switch answers `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`, that `autostart: false` spawns nothing, and that the patch config wins over the environment.

The checks that need a real Chrome are separate and never run in CI: `node test/probe.mjs --search "a query"`, `node test/status.mjs --connect`, `node test/provider-test.mjs`, `node test/navigate-abort.mjs`, `node test/tab-isolation.mjs`, `node test/session-dead.mjs`, `node test/multi-probe.mjs`, `node test/dom-probe.mjs`.

## Model Experience

This package changes what the model reads: it replaces the text `web_search` and `web_fetch` return.

### Web tool results through a real browser

#### What the model sees

`web_search` returns titles, URLs and snippets exactly as the browser page held them, and `web_fetch` returns the rendered page instead of the shell a plain client would receive. When the browser fails, the failure text is owned by this package: a search that parsed nothing names the page it parsed and the signals that page carried, and a search whose navigation failed carries the bridge's own last events. The blocks below are copied from the source; `<…>` marks what varies per call.

##### Search with no results, and the signals that explain it

```text
google-browser: no results parsed from <pageUrl> (signals: consent-wall, captcha)
```

##### Search failure carrying the bridge journal

```text
<bridge error> | bridge events: <hh:mm:ss navigate: attempt 1/3 — <short error>, the tab is at <landed>, retrying> | <hh:mm:ss browser_navigate: did not fit into <ms> ms, the browser is still working on the call>
```

##### A page the browser could not render

```text
the browser did not return the page <url>: HTTP <status>; bridge log: <hh:mm:ss starting playwright-mcp: --extension …> | <hh:mm:ss playwright-mcp exited (<code>)>
```

##### Page signals reported alongside a successful search

```text
google-browser: page signals — captcha, unusual-traffic
```

#### Token effect

Conditional and usually larger than the plain-HTTP layer's. A search result costs roughly what it costs anywhere — the same titles, URLs and snippets — but the snippets come from a rendered page, so they are present where an HTTP client would have received a stub. A fetch is capped at `maxHtmlBytes` (1.5 MB by default) before the harness converts HTML to text, so the ceiling is a byte budget rather than a character count. Failure text is a few hundred tokens at worst: the error plus up to four bridge lines.

#### KV Cache effect

Independent of the prefix: this package contributes tool results, which are appended to the conversation and never rewrite the system prefix, so nothing already cached is invalidated. Two package-owned values do change future text: `acceptLanguage` moves the Google interface language and therefore the boilerplate inside snippets, and `maxHtmlBytes` decides where a long page is cut, so raising it later makes previously truncated pages arrive longer.

## Known Limitations and Deferred Work

- **One browser, one point of failure.** Search, reading and the interactive tools share a single Chrome through a single extension connection. Close the browser mid-task and everything in this package fails at once; a second `@playwright/mcp` elsewhere takes the browser away, because the extension grants one connection.
- **Google can start answering with a captcha.** A long series of queries from one profile reaches `/sorry/index` however well the browser is dressed up. The bridge staggers lane starts and reports `captcha` / `unusual-traffic` signals instead of pretending, but there is no fix inside a browser: the account and the rate are the constraint.
- **Nothing works without the extension.** No extension, no token, no Connect click — no search and no rendered fetch. The quick `fetch()` path still serves static pages, which is why `web_fetch` can look alive while `web_search` is not.
- **A closed browser is started, not restored.** After a harness restart the live server is taken over and the browser session survives. If the browser itself was closed, the first action starts a fresh one: tabs are gone and the extension may ask for Connect again.
- **The relay is localhost-only by design.** `hostName` changes the name in the URL, not the interface: the server binds `127.0.0.1`. Remote use needs a tunnel, and a tunnel on this port is a tunnel to your logged-in browser.
- **Results are read from the page, so a Google redesign is a code change.** The extractor trusts `h3` and its ancestor link and takes the snippet from the document flow between neighbouring result links; the obfuscated Google classes are deliberately unused. When the markup changes, `test/dom-probe.mjs` shows what is actually there.
- **The quick path decides with a heuristic.** A page goes to the browser when its status is an error, when it carries anti-bot wording, or when it is a shell with almost no text and no content tag. A page that renders its content in a way the heuristic does not recognise is still possible; `debug: true` shows the decision per URL.
- **Tabs are visible.** Each lane opens a real tab in your real browser, one per lane per harness session. Extra lanes close after `laneIdleMs`, but while they live they are tabs you can see and click into.
- **Search results carry no ranking guarantees.** The model gets what your browser was served today: history, region (from `acceptLanguage`) and consent state all shape it.
- **The bridge does not expose its state to the model.** Status lives in `.bridge.log` and in `test/status.mjs`; a Remote service reporting lanes, token presence and the last connection error would make a stuck browser diagnosable from the chat, and is deferred.

## License

MIT
