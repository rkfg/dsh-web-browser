/**
 * Live check of the bridge: starts playwright-mcp --extension, connects, prints the tool list and
 * (with --search) runs one Google query.
 *
 *   node test/probe.mjs                      — connection and tool list only
 *   node test/probe.mjs --search "something"  — Google search through your browser
 *   node test/probe.mjs --url https://…       — render one page
 *   DSH_BROWSER_PROBE_KEEP=1 …               — leave the server running on exit
 */

import { getBridge } from '../packages/@rkfg/dsh-web-browser/bridge.mjs'

const argv = process.argv.slice(2)
const flag = (name) => {
  const index = argv.indexOf(`--${name}`)
  return index === -1 ? null : argv[index + 1]
}

const bridge = getBridge({ log: (line) => console.log('[bridge]', line) })

console.log('endpoint:', bridge.endpoint)
await bridge.ensure()
const tools = [...bridge.toolSchemas.keys()]
console.log(`tools: ${tools.length}`)
console.log(tools.slice(0, 40).join(', '))
for (const name of ['browser_navigate', 'browser_evaluate', 'browser_tabs']) {
  const schema = bridge.toolSchemas.get(name)?.inputSchema
  console.log(`\n--- ${name} ---\n${JSON.stringify(schema, null, 1).slice(0, 900)}`)
}

const query = flag('search')
if (query) {
  console.log('\n>>> The Playwright extension tab opens in Chrome first — press Connect in it if the request does not pass on its own.')
  const started = Date.now()
  const result = await bridge.googleSearch(query, 8)
  console.log(`\npage: ${result.pageUrl}`)
  console.log(`signals: ${result.signals.join(', ') || 'none'}`)
  console.log(`found: ${result.sources.length} in ${Date.now() - started} ms`)
  for (const source of result.sources) {
    console.log(`\n• ${source.title}\n  ${source.url}\n  ${(source.snippet || '').slice(0, 220)}`)
  }
}

const url = flag('url')
if (url) {
  const page = await bridge.renderHtml(url)
  console.log(`\nurl: ${page.url}\nhtml: ${(page.html || '').length} bytes\ntext: ${(page.text || '').slice(0, 400)}`)
}

console.log('\nstatus:', JSON.stringify(bridge.status()))
if (process.env.DSH_BROWSER_PROBE_KEEP !== '1') {
  await bridge.stop()
  console.log('server stopped')
} else {
  console.log('server left running (DSH_BROWSER_PROBE_KEEP=1)')
}
process.exit(0)
