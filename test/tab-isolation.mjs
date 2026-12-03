/**
 * Live check of tab isolation. There is one server for all connections
 * (--shared-browser-context), and a new MCP client claims the pages of the shared context
 * (browserContext.pages()) on connect, picking the first one: without its own tab a lane would
 * travel on somebody else's page, and another session would overwrite the results page mid
 * request. The lane opens its own page, marks its address with dsh-tab=<pid>[-<number>] and takes
 * it back when it is stolen.
 *
 *   node test/tab-isolation.mjs
 */

import { getBridge } from '../packages/@rkfg/dsh-web-browser/bridge.mjs'
import { Client } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const MARKER = `dsh-tab=${process.pid}`

const bridge = getBridge({ log: (m) => console.error('[bridge]', m) })
await bridge.ensure()

let failures = 0
const check = (ok, line) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${line}`)
  if (!ok) failures += 1
}
/** The address of the tab that ran the last search. */
const ourHref = async () => {
  const lane = bridge.lanes.find((candidate) => candidate.tabClaimed && candidate.client)
  if (!lane) return ''
  return String((await bridge.evaluate(lane, '() => location.href').catch(() => '')) || '')
}

// ── step 1: the bridge opens its own tab by itself ───────────────────────
const first = await bridge.googleSearch('playwright mcp shared browser context tab isolation', 5)
check(first.sources.length > 0, `step 1: a search through its own tab → ${first.sources.length} sources`)

// ── step 2: the tab address carries the process pid ──────────────────────
check(String(first.pageUrl || '').includes(MARKER), `step 2: the tab address is marked (${MARKER})`)

// ── step 3: a foreign session (a second MCP client) runs its own errands ─
const other = new Client({ name: 'dsh-other-session', version: '0.1.0' })
await other.connect(new StreamableHTTPClientTransport(new URL(bridge.endpoint)))
const callOther = async (name, args) => {
  const result = await other.callTool({ name, arguments: args }, { timeout: 20_000 })
  return (result.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n')
}
await callOther('browser_navigate', { url: 'https://example.com/' })
check((await ourHref()).includes('google.com/search'), 'step 3: the foreign session did not move our tab')

// ── step 4: the foreign session steals OUR tab ──────────────────────────
const list = String(await callOther('browser_tabs', { action: 'list' }))
const line = list.split('\n').find((value) => value.includes(MARKER))
const index = line ? Number(/-\s+(\d+):/.exec(line)?.[1]) : -1
if (index >= 0) {
  await callOther('browser_tabs', { action: 'select', index })
  await callOther('browser_navigate', { url: 'https://example.org/' })
  check((await ourHref()).includes('example.org'), `step 4: the foreign session led tab #${index} to example.org`)
} else {
  check(false, 'step 4: the foreign session did not see our marked tab')
}

// ── step 5: the search takes the tab back and delivers results ───────────
bridge.searchCache.clear()
const after = await bridge.googleSearch('playwright mcp browser_tabs select steal tab', 5)
check(after.sources.length > 0, `step 5: after the theft the search produced ${after.sources.length} sources`)
check(String(after.pageUrl || '').includes(MARKER), 'step 6: the tab is marked by this session again')

await other.close().catch(() => {})
process.exit(failures ? 1 : 0)
