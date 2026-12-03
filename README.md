# @rkfg/dsh-web-browser

A web layer for [DeepSeek Harness](https://www.npmjs.com/package/@deepseek-ai/dsh) that runs on your real Chrome. `web_search` and `web_fetch` stop being an HTTP client pretending to be a browser, and the interactive browser tools drive the same window: one browser, one set of cookies, one set of tabs.

Two things change when the browser is the web layer:

- **Search works from your session.** Google answers the browser you already trust — the main profile, the cookies, the captchas you passed last week. There is no search API, no key, no per-query charge, and nothing new for the site to fingerprint.
- **Pages arrive rendered.** A quick `fetch()` handles the static web; when the page is assembled by JavaScript or gated behind an anti-bot check, the same Chrome hands over its rendered DOM instead of a stub that says «Just a moment».

The browser is Microsoft's official bridge — `@playwright/mcp` in `--extension` mode, talking to the «Playwright Extension» in your existing Chrome. No second profile, no custom browser build, nothing that hides a headless container from you.

## How it works

| Layer | Mechanism | What it buys |
|---|---|---|
| Search provider `browser-google` | navigates your Chrome to a Google results page and parses it | results that match what you would see by hand, no API key |
| Fetch provider `browser-rendered` | `fetch()` first, the rendered DOM when the quick path is not the real page | anti-bot gates and JS-only pages, at the cost of a tab |
| Interactive tools | `@deepseek-ai/dsh-mcp-client` connects to the same server as `mcp__browser__*` | navigation, snapshot, click, type, screenshot, console, network, tabs |
| Lanes | one MCP connection per tab, up to `lanes` at a time | several `web_search` queries and `web_fetch` calls in parallel, without aborting each other |
| Recovery | the bridge re-reads where the tab landed, retries, reconnects a dead lane, takes over a live server | a harness restart does not break the browser session |

One browser is the point and the constraint: search, reading and manual work see the same tabs, so a page the model opened by hand is a page `web_fetch` can read without a second login.

### Lanes and tabs

`browser_navigate` in playwright-mcp is bound to a session, and one session has one current page. A single `web_search` call with several queries, plus a `web_fetch` beside them, would otherwise interrupt each other's navigation mid-flight. So the bridge keeps **lanes**: each lane is its own MCP connection with its own tab, opened through `browser_tabs new` and marked in the address with `dsh-tab=<pid>` (extra lanes append the lane number). Lane starts are staggered, because a burst of simultaneous Google requests looks like a bot and ends in a captcha page.

Because several harness sessions and the interactive tools share one server, a newly connected MCP client can claim the pages of the shared context. The bridge notices that from the address it parsed, opens itself a new tab, and closes the marked tabs of processes that have died.

### A live tab is not a sandbox

A page on your real tab can take a navigation over: Google appends `sei=` and reloads itself while the tab is still travelling from the previous address. Playwright reports that as `net::ERR_ABORTED` both when the tab has already settled on the target and when the navigation never happened. The bridge waits for where the tab settles, compares it with the target, repeats the navigation on a mismatch, and as a last resort orders the page itself to go to the address. These events are written to the bridge log and appended to the error text the model sees.

## Requirements

- **Google Chrome** (or a Chromium-family browser the bridge can drive), running or runnable: if it is closed, the relay starts it.
- **The «Playwright Extension»** installed in that Chrome, with the connection approved once — see [Security](#security).
- **DeepSeek Harness `0.2.2-rc.5`** or a newer `0.2.x`. The dependency versions in the manifest are pinned to it on purpose: the `latest` dist-tag of the `@deepseek-ai/*` family points at an old release, and the plugin depends on the `ctx.web` provider contract as of that line.
- Node 20 or newer.

## Install

```bash
dsh plugin --profile web add @rkfg/dsh-web-browser
```

Then restart the profile. Adding an entry and changing module code always need a restart; so does every field of the plugin's `Config`, because the MCP server is spawned once with the port and the timeout it was given.

The bundle patch layer inserts both rows a working install needs — the plugin entry, and the `@deepseek-ai/dsh-mcp-client` row that hands the same server to the harness as the `mcp__browser__*` tools. On the default port there is nothing to write in `cordis.patch.yml`.

Two situations still need a row, and `scripts/install.sh` prints them with your values filled in:

```bash
./scripts/install.sh --port 9137        # the bridge answers on another port
./scripts/install.sh --keep-existing    # the profile already carries its own client row
```

**A profile that already carries its own client for this server has to drop it or switch the bundle's row off.** One `serverName` is reserved once per scope, so two rows naming `browser` fail at load rather than quietly shadowing each other.

**Why the provider choice is not written here.** The base profile registers its own search and fetch providers. Once this plugin adds two more, the registry holds several usable ones, and `dsh-tool-web` refuses to guess:

```text
multiple usable web providers are registered (deepseek-search-api, browser-google); configure one explicitly
```

That is `WEB_PROVIDER_AMBIGUOUS`, and it is deliberate: a silently chosen provider is a web layer nobody can predict. Naming `browser-google` and `browser-rendered` is what makes the browser answer. If the value names a provider that is registered but switched off, the error is `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` instead.

## Configuration

Every field is optional and every one needs a restart. A field set here wins over its environment variable, which wins over the built-in default — so an install that only exports `DSH_BROWSER_*` keeps working unchanged.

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

The defaults are the numbers this plugin had before it had a config, so an existing install does not change behaviour.

## Security

The extension token is what lets the bridge drive your browser without asking. It is the difference between «the agent can use my logged-in Chrome» and nothing at all, so treat it like a password.

The bridge reads it in this order:

1. `DSH_BROWSER_EXTENSION_TOKEN`,
2. `PLAYWRIGHT_MCP_EXTENSION_TOKEN` (the variable the extension itself documents),
3. the credentials record `dsh-web-browser/extension-token`, where the plugin keeps the token.

A token that arrived through the environment is written into that record, so pairing the browser
once with the variable set covers every later start.

Where it comes from: open the «Playwright Extension» popup in Chrome; it shows the token the server expects. Copy it once. When the token matches, the extension connects by itself; when it does not, the connection waits for a **Connect** click in that popup — which is also the safe fallback, and the reason a missing token is not fatal.

The token is never printed, never written to the bridge log, and never sent anywhere but to the local relay on `127.0.0.1`. It lives in the profile's credentials store rather than beside the installed package, so neither a reinstall nor a different installer layout moves it or loses it — and a copy of it in a repository is still a copy of your browser.

The server listens on `127.0.0.1` only and checks the `Host` header (`--allowed-hosts`), so another machine on your network cannot use the relay. Anything else on this machine that can reach the port can drive the browser — that is the trust model of a real browser, and it is why the port is configurable.

## Verifying

```bash
npm ci                 # the pinned harness CLI and dependency tree (package-lock.json)
bash scripts/lint.sh   # syntax, manifests, patch layer, secrets-in-tree, language
bash scripts/check.sh  # heuristics plus an isolated harness profile
```

Neither command opens a browser. `check.sh` runs the heuristic checks (the browser decision, the byte cap, the results-parsing helpers, the lane layout, the `Config` → environment → default chain), then boots throwaway profiles under `.dsh-test` with their own `DSH_HOME`: one without the plugin (the contour must be able to fail), one in the bundle form exactly as `dsh plugin add` installs it, and one where the values come from the patch while the environment names a different port. It asserts that the entry activates, that both providers appear in `ctx.web`, that the search kill switch answers `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`, that `autostart: false` really spawns nothing, and that the patch config wins over the environment. Every outcome is asserted in an expectations block, so a silent regression cannot pass by nobody noticing the output changed.

The checks that do need a real Chrome are separate and never run in CI:

```bash
node test/probe.mjs --search "a query"   # live search through your browser
node test/status.mjs --connect           # port, token, bridge log, tool list
node test/provider-test.mjs "a query" --url https://example.com
node test/navigate-abort.mjs             # ERR_ABORTED: settled on target vs stayed behind
node test/tab-isolation.mjs              # own tab against a client stealing it
node test/session-dead.mjs               # a lane reconnects after its session dies
node test/multi-probe.mjs "q1" "q2"      # the parallel fan a web_search call produces
node test/dom-probe.mjs "a query"        # what the results page actually contains
```

## Troubleshooting

| Symptom | What is happening |
|---|---|
| `the MCP client did not connect to http://localhost:8931/mcp` | the server never came up: no extension, no token, and nobody clicked Connect |
| `port 8931 is held by a process that is not playwright-mcp` | something else owns the port; move the bridge with `port` |
| `google-browser: no results parsed from …(signals: captcha)` | Google served a consent or captcha page; the signals name which |
| `configured web provider "browser-google" is registered but unavailable` | `searchEnabled` is off while the profile still selects the provider |
| `multiple usable web providers are registered (…)` | the `web` row does not name the providers |
| the browser opens a tab and nothing happens | the extension has not connected: check the popup, set the token |
| a search that used to work now shows a consent page | Google changed the page; `node test/dom-probe.mjs` shows the real markup |

The bridge journal is `.bridge.log` next to the installed plugin: the bridge's own events (navigation attempts, where the tab settled) plus the playwright-mcp output. Tool output — snapshots, consoles, `evaluate` files — goes to the output directory.

## Model Experience

This package changes what the model reads: it replaces the text `web_search` and `web_fetch` return.

### Web tool results through a real browser

#### What the model sees

`web_search` returns titles, URLs and snippets exactly as the browser page held them, and `web_fetch` returns the rendered page instead of the shell a plain client would receive. When the browser fails, the failure text is owned by this package: a search that parsed nothing says which page was parsed and which signals the page carried, and a search whose navigation failed carries the bridge's own last events. The verbatim shapes below are copied from the source; `<…>` marks the parts that vary per call.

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

Conditional and usually larger than the plain-HTTP layer's. A search result costs roughly what it costs anywhere — the same titles, URLs and snippets — but the snippets come from a rendered page, so they are present where an HTTP client would have got a stub. A fetch is capped at `maxHtmlBytes` (1.5 MB by default) before the harness converts HTML to text, so the ceiling is a byte budget rather than a character count. Failure text is a few hundred tokens at worst: the error plus up to four bridge lines.

#### KV Cache effect

Independent of the prefix: this package contributes tool results, which are appended to the conversation and never rewrite the system prefix. It changes nothing that earlier turns cached. Two package-owned values do change future text: `acceptLanguage` moves the Google interface language and therefore the boilerplate inside snippets, and `maxHtmlBytes` decides where a long page is cut, so raising it later makes previously truncated pages arrive longer.

## Known Limitations and Deferred Work

- **One browser, one point of failure.** Search, reading and the interactive tools share a single Chrome through a single extension connection. Close the browser mid-task and everything in this package fails at once; a second `@playwright/mcp` elsewhere (another agent, another editor) takes the browser away from this one, because the extension grants one connection.
- **Google can start answering with a captcha.** A long series of queries from one profile reaches `/sorry/index` regardless of how well the browser is dressed up. The bridge staggers lane starts and reports `captcha` / `unusual-traffic` signals rather than pretending, but there is no fix inside a browser: the account and the rate are the constraint.
- **Nothing works without the extension.** No «Playwright Extension», no token, no Connect click — no search, no rendered fetch. The quick `fetch()` path still serves static pages, which is why `web_fetch` sometimes appears to work while `web_search` does not.
- **A closed browser is started, not restored.** After a harness restart the live server is taken over and the browser session survives. If the browser itself was closed, the first action starts a fresh one: the tabs are gone and the extension may need a Connect click again.
- **The relay is localhost-only by design.** `hostName` changes the name in the URL, not the interface: the server binds `127.0.0.1`. Remote use needs a tunnel, and a tunnel in front of this port is a tunnel to your logged-in browser.
- **Results are read from the page, so a Google redesign is a code change.** The extractor trusts `h3` and its ancestor link, and takes the snippet from the document flow between neighbouring result links; the obfuscated Google classes are deliberately unused. When Google changes the markup, `test/dom-probe.mjs` shows what is actually there.
- **The quick path decides with a heuristic.** A page is handed to the browser when its status is an error, when it carries anti-bot wording, or when it is a shell with almost no text and no content tag. A page that renders its content into something the heuristic does not recognise is still possible; `debug: true` shows the decision per URL.
- **Tabs are visible.** Each lane opens a real tab in your real browser, one per lane per harness session. Extra lanes close after `laneIdleMs`, but while they live they are tabs you can see and accidentally click.
- **Search results carry no ranking guarantees.** What the model gets is what your browser was served today: your history, your region (from `acceptLanguage`) and your consent state all shape it.

## Repository

```text
packages/@rkfg/dsh-web-browser/   the published package: index.js (the loader entry), bridge.mjs (the bridge),
                                  the bundle layer, locale dictionaries, icon
scripts/                          lint.sh, check.sh, install.sh
test/                             the deterministic heuristics, the contour probe, the live probes
```

`index.js` exports the Loader four and nothing else. Everything a test or a probe needs lives in `bridge.mjs` and is reached by relative import, so a test convenience cannot freeze into the published API.

## License

MIT
