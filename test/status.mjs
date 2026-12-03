/**
 * Bridge diagnostics without entering the browser:
 *
 *   node test/status.mjs            — port, token, bridge log
 *   node test/status.mjs --connect  — plus a real MCP handshake and the tool list
 */

import { existsSync } from 'node:fs'
import { getBridge, bridgeLogLines, PLUGIN_DIR } from '../packages/@rkfg/dsh-web-browser/bridge.mjs'

const bridge = getBridge({ log: (line) => console.log('[bridge]', line) })

console.log('plugin:', PLUGIN_DIR)
console.log('endpoint:', bridge.endpoint)
console.log('extension token:', bridge.extensionToken() ? 'set' : 'missing — connecting needs a Connect click in Chrome')
console.log('bridge log:', existsSync(`${PLUGIN_DIR}.bridge.log`) ? 'present' : 'absent')
for (const line of bridgeLogLines(12)) console.log('  |', line)

if (process.argv.includes('--connect')) {
  await bridge.ensure()
  console.log('status:', JSON.stringify(bridge.status(), null, 1))
  console.log('tools:', [...bridge.toolSchemas.keys()].join(', '))
  if (!process.argv.includes('--keep')) await bridge.stop()
}
