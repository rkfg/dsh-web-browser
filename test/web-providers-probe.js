/**
 * Contour probe: a loader entry inserted next to the plugin, which asks the `web` registry what
 * it actually holds and prints one line per outcome. It is the deterministic half of
 * `scripts/check.sh`: no browser, no network, no LLM — the assertions below are about activation,
 * registration and the kill switch, all of which the registry answers without leaving the
 * process.
 *
 * Registration order is not defined, so the probe waits for the plugin's providers to appear
 * before judging. A probe that judged instantly would be green or red depending on fiber order.
 *
 * @module dsh-web-browser/test/web-providers-probe
 */

import { readdirSync, readFileSync } from 'node:fs'

export const name = 'web-browser-probe'
export const inject = ['web']

const SEARCH_ID = 'browser-google'
const FETCH_ID = 'browser-rendered'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * How many playwright-mcp servers run under this harness process. With autostart switched off the
 * answer must be zero: the entry activated, but nothing was spawned and no browser was touched.
 */
function serverProcesses() {
  const childrenOf = new Map()
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
      const list = childrenOf.get(ppid) || []
      list.push(pid)
      childrenOf.set(ppid, list)
    } catch {}
  }
  const queue = [process.pid]
  let found = 0
  while (queue.length) {
    const pid = queue.shift()
    for (const child of childrenOf.get(pid) || []) {
      queue.push(child)
      try {
        const cmdline = readFileSync(`/proc/${child}/cmdline`, 'utf8').replace(/\0/g, ' ')
        if (cmdline.includes('@playwright/mcp/cli.js')) found += 1
      } catch {}
    }
  }
  return found
}

export async function apply(ctx) {
  const list = () => ctx.web.listProviders()

  let search = []
  let fetch = []
  for (let attempt = 0; attempt < 50; attempt++) {
    const snapshot = list()
    search = snapshot.search.map((provider) => provider.id)
    fetch = snapshot.fetch.map((provider) => provider.id)
    if (search.includes(SEARCH_ID) && fetch.includes(FETCH_ID)) break
    await sleep(100)
  }

  let spawned = -1
  try {
    spawned = serverProcesses()
  } catch {}

  // The bridge module the plugin created its singleton from, when the contour names it. Reading
  // that instance back is how the contour sees the resolved configuration — the port and the lane
  // count — without asking the plugin to log something the log level may swallow. The singleton
  // exists by now: the providers above only appear once the plugin has run.
  let endpoint = 'not probed'
  let lanes = 'not probed'
  let tokenSource = 'not probed'
  if (process.env.DSH_PROBE_BRIDGE) {
    try {
      const bridge = (await import(process.env.DSH_PROBE_BRIDGE)).getBridge({})
      endpoint = bridge.endpoint
      lanes = String(bridge.laneLimit)
      // Resolving the token exercises the credentials seam the plugin wired, and only the source
      // is reported — the value never leaves the store on its way into the contour output.
      if (process.env.DSH_PROBE_TOKEN) {
        await bridge.resolveToken()
        tokenSource = bridge.status().extensionToken
      }
    } catch (error) {
      endpoint = `unavailable: ${String(error?.message || error).slice(0, 80)}`
    }
  }

  // With the search provider switched off the registry must refuse the call before it reaches
  // anything that could touch the network or the browser: the error code says exactly that.
  let searchCall = 'not attempted'
  if (process.env.DSH_PROBE_EXPECT_UNAVAILABLE === '1') {
    try {
      await ctx.web.search({ query: 'contour probe', maxResults: 1 })
      searchCall = 'answered without an error'
    } catch (error) {
      searchCall = String(error?.code || error?.name || error?.message || error).split('\n')[0]
    }
  }

  console.log('\n==== RESULT ====')
  console.log('entry activated: true')
  console.log(`search providers: ${search.join(', ') || '(none)'}`)
  console.log(`fetch providers: ${fetch.join(', ') || '(none)'}`)
  console.log(`${SEARCH_ID} registered: ${search.filter((id) => id === SEARCH_ID).length === 1}`)
  console.log(`${FETCH_ID} registered: ${fetch.filter((id) => id === FETCH_ID).length === 1}`)
  console.log(`${SEARCH_ID} search call: ${searchCall}`)
  console.log(`endpoint: ${endpoint}`)
  console.log(`lanes: ${lanes}`)
  console.log(`extension token: ${tokenSource}`)
  console.log(`playwright-mcp servers under this harness: ${spawned}`)
  console.log('================')
  process.exit(0)
}
