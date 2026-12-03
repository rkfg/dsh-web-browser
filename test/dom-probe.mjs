/**
 * Diagnostics of a Google results page: prints what actually sits in the DOM after the load, so
 * the extractor rests on the real markup rather than on guesses.
 *
 *   node test/dom-probe.mjs ["query"]
 */

import { getBridge, searchUrl } from '../packages/@rkfg/dsh-web-browser/bridge.mjs'

const query = process.argv[2] || 'deepseek harness plugin playwright'
const bridge = getBridge({ log: (line) => console.log('[bridge]', line) })

await bridge.withPage(async (lane) => {
  await bridge.navigate(lane, searchUrl(query, 10, 'dom-probe', bridge.acceptLanguage))

  const diagnostic = `(() => {
  const q = (sel) => document.querySelectorAll(sel).length
  const counts = {}
  for (const sel of ['h3', 'a h3', 'div.g', 'li.g', 'div.MjjYud', 'div.tF2Cxc', 'div.yuQzg', 'a[href^="/url"]', 'a[href^="http"]', '#search a', '#rso a', 'main', 'c-wiz']) counts[sel] = q(sel)

  // Every h3: where it leads and how its ancestor is built.
  const headings = Array.from(document.querySelectorAll('h3')).slice(0, 12).map((h) => {
    const link = h.closest('a[href]') || (h.parentElement ? h.parentElement.closest('a[href]') : null)
    const chain = []
    let node = h
    for (let i = 0; i < 5 && node; i++) {
      chain.push(node.tagName + (node.className ? '.' + String(node.className).split(/\\s+/).slice(0, 3).join('.') : ''))
      node = node.parentElement
    }
    return {
      text: (h.innerText || '').replace(/\\s+/g, ' ').slice(0, 60),
      href: link ? link.href.slice(0, 120) : null,
      chain: chain.join(' < '),
    }
  })

  // Links out (not google.com) — what the extractor has to count as results.
  const external = Array.from(document.querySelectorAll('a[href]'))
    .filter((a) => /^https?:/.test(a.href) && !/google\\.|gstatic\\.|youtube\\.com/.test(new URL(a.href).hostname))
    .slice(0, 12)
    .map((a) => ({
      href: a.href.slice(0, 120),
      text: (a.innerText || '').replace(/\\s+/g, ' ').slice(0, 60),
      hasH3: !!a.querySelector('h3'),
      aCls: String(a.className).slice(0, 60),
      box: (() => { const b = a.closest('div.g, div.MjjYud, li.g, div.tF2Cxc'); return b ? b.tagName + '.' + String(b.className).split(/\\s+/).slice(0,3).join('.') : null })(),
    }))
  return { ready: document.readyState, title: document.title, url: location.href, counts, headings, external, body: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 200) }
})()`

  for (let attempt = 0; attempt < 12; attempt++) {
    const info = await bridge.evaluate(lane, diagnostic)
    console.log(`attempt ${attempt + 1}: ${JSON.stringify(info.counts)}`)
    if (info.counts['h3'] > 0 || info.external.length > 0 || attempt === 9) {
      console.log('\ntitle:', info.title)
      console.log('url:', info.url)
      console.log('body:', info.body)
      console.log('\nh3 (the result headings):')
      for (const heading of info.headings) {
        console.log(`  "${heading.text}"\n    href=${heading.href}\n    ${heading.chain}`)
      }
      console.log('\nexternal links:')
      for (const anchor of info.external) {
        console.log(`  hasH3=${anchor.hasH3 ? 'Y' : '.'} aCls="${anchor.aCls}" box=${anchor.box}\n    ${anchor.href}\n    text="${anchor.text}"`)
      }
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
})

if (process.env.DSH_BROWSER_PROBE_KEEP !== '1') await bridge.stop()
