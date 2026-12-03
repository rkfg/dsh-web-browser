/**
 * Live check that a lane survives the death of its own MCP session. A session lives exactly as
 * long as its connection: once the server is restarted (or the link drops), the old session id is
 * unknown to the server and every call answers «Session not found». The bridge must reconnect the
 * lane by itself — connection anew, tab anew — rather than die until the harness restarts.
 *
 * The test is surgical: only the bridge's own connections are dropped, the live server and the
 * other clients (the interactive browser tools) are untouched.
 *
 *   node test/session-dead.mjs
 */

import { getBridge } from '../packages/@rkfg/dsh-web-browser/bridge.mjs'

const bridge = getBridge({ log: (m) => console.error('[bridge]', m) })
await bridge.ensure()

let failures = 0
const check = (ok, line) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${line}`)
  if (!ok) failures += 1
}

// ── step 1: a search, so the lane opens its connection and tab ───────────
const before = await bridge.googleSearch('playwright mcp shared browser context reconnect', 5)
check(before.sources.length > 0, `step 1: a search before the drop → ${before.sources.length} sources`)

// ── step 2: close our own connections (the server stays alive) ───────────
for (const lane of bridge.lanes) {
  if (lane.client) await lane.client.close().catch(() => {})
}
console.log('step 2: the lane connections are closed, the server is alive')

// ── step 3: a search must restore the lane by itself ─────────────────────
bridge.searchCache.clear()
const started = Date.now()
let after = null
let failure = ''
try {
  after = await bridge.googleSearch('playwright mcp extension relay reconnect after disconnect', 5)
} catch (error) {
  failure = String(error.message || error)
}
check(
  Boolean(after) && after.sources.length > 0,
  `step 3: a search after the drop → ${after ? `${after.sources.length} sources` : `error: ${failure.slice(0, 160)}`} in ${Date.now() - started} ms`,
)
check(
  String(after?.pageUrl || '').includes(`dsh-tab=${process.pid}`),
  'step 4: the tab is marked by this process again',
)

process.exit(failures ? 1 : 0)
