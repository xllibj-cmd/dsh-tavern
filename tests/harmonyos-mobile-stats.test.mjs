import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildMobileStatsFixture, mobileCss, nativeStatsFixture, statsHtml } from './fixtures/mobile-stats-build.mjs'

const built = await buildMobileStatsFixture()
const statsBlock = code => code.slice(code.indexOf('/* ---------- dsh-web-ui polish: conversation stats line'), code.indexOf('/* ---------- dsh-genui panel dock'))

test('managed mobile package patch builds 11px statistics with native and legacy anchors, leaving unrelated bundle bytes intact', async () => {
  assert.match(statsBlock(built.after), /font-size: 11px !important/)
  assert.match(statsBlock(built.after), /gap: 8px !important/)
  assert.match(statsBlock(built.after), /data-composer-stats/)
  assert.equal(built.after.replace(statsBlock(built.after), ''), built.before.replace(statsBlock(built.before), ''))
  assert.equal(await readFile(new URL('../node_modules/dsh-web-mobile/lib/client.js', import.meta.url), 'utf8'), built.installed)
})

test('managed patch SHA256 matches all pnpm patch-hash references', async () => {
  const digest = createHash('sha256').update(built.patch).digest('hex')
  const lock = await readFile(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8')
  assert.match(lock, new RegExp('dsh-web-mobile@2\\.4\\.1: ' + digest))
  assert.equal([...lock.matchAll(new RegExp(digest, 'g'))].length, 3)
})

test('built mobile statistics: 320/360/393/480 portrait/landscape, enlarged fonts, long tokens and scroll endpoints', {
  skip: !process.env.TAVERN_BROWSER_TESTS, timeout: 90000
}, async t => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {})
  t.after(() => browser.close())
  const native = await nativeStatsFixture()
  const page = await browser.newPage({ hasTouch: true, isMobile: true })
  const cdp = await page.context().newCDPSession(page)
  const output = process.env.TAVERN_STATS_OUTPUT || path.join(tmpdir(), 'dsh-mobile-stats-v26')
  await mkdir(output, { recursive: true })
  const measurements = []
  for (const width of [320, 360, 393, 480]) for (const landscape of [false, true]) for (const scale of [1, 1.5, 2]) {
    const viewport = landscape ? { width: 844, height: width } : { width, height: 844 }
    await page.setViewportSize(viewport)
    await cdp.send('Emulation.setEmulatedOSTextScale', { scale })
    await page.setContent(statsHtml(native))
    await page.evaluate(({ scale, css }) => {
      document.documentElement.style.fontSize = 16 * scale + 'px'
      document.documentElement.style.setProperty('--dsh-content-font-size-secondary', 13 * scale + 'px')
      document.documentElement.style.setProperty('--dsh-content-font-delta', 8 * (scale - 1) + 'px')
      document.querySelector('#mobile').textContent = css
    }, { scale, css: mobileCss(built.before) })
    const fonts = () => page.evaluate(() => ['#story p', 'textarea', '#outside'].map(selector => getComputedStyle(document.querySelector(selector)).fontSize))
    const beforeFonts = await fonts()
    await page.locator('#mobile').evaluate((style, css) => { style.textContent = css }, mobileCss(built.after))
    const afterFonts = await fonts()
    assert.deepEqual(afterFonts, beforeFonts, 'body/input/outside font sizes must be unchanged')
    const result = await page.evaluate(() => {
      const strip = document.querySelector('[data-composer-stats]'), style = getComputedStyle(strip)
      const groups = [...strip.children], rect = strip.getBoundingClientRect(), boxes = groups.map(group => group.getBoundingClientRect())
      const descendants = [...strip.querySelectorAll('*')].map(element => getComputedStyle(element).fontSize)
      strip.scrollLeft = 0
      const first = groups[0].getBoundingClientRect()
      const start = first.left >= rect.left - 1 && first.left < rect.right
      strip.scrollLeft = strip.scrollWidth
      const last = groups.at(-1).getBoundingClientRect()
      const end = last.right <= rect.right + 1 && last.right > rect.left
      return { fontSize: style.fontSize, gap: style.columnGap, wrap: style.flexWrap, overflowX: style.overflowX,
        boundary: style.overscrollBehaviorX, descendants, height: rect.height, clientWidth: strip.clientWidth,
        scrollWidth: strip.scrollWidth, scrollLeft: strip.scrollLeft, start, end,
        gaps: boxes.slice(1).map((box, index) => box.left - boxes[index].right),
        centers: boxes.map(box => box.top + box.height / 2),
        labelClipped: [...strip.querySelectorAll('[class*="_label"]')].some(label => label.clientWidth + 1 < label.scrollWidth),
        pageOverflow: document.documentElement.scrollWidth > innerWidth,
        verticalClipped: strip.scrollHeight > strip.clientHeight + 1 }
    })
    const name = `${width}-${landscape ? 'landscape' : 'portrait'}-font${scale}`
    measurements.push({ name, viewport, scale, beforeFonts, afterFonts, ...result })
    assert.equal(result.fontSize, '11px', name)
    assert.equal(result.gap, '8px', name)
    assert.ok(result.descendants.every(value => value === '11px'), name + ': descendant font inheritance')
    assert.equal(result.wrap, 'nowrap', name)
    assert.equal(result.overflowX, 'auto', name)
    assert.equal(result.boundary, 'contain', name)
    assert.ok(result.gaps.every(value => Math.abs(value - 8) < 1), name + ': group spacing')
    assert.ok(Math.max(...result.centers) - Math.min(...result.centers) < 1, name + ': one row')
    assert.ok(result.scrollWidth > result.clientWidth && result.scrollLeft > 0, name + ': long tokens really scroll')
    assert.ok(result.start && result.end, name + ': both scroll boundaries reachable')
    assert.equal(result.pageOverflow, false, name)
    assert.equal(result.verticalClipped, false, name)
    assert.equal(result.labelClipped, false, name + ': no native ellipsis clipping')
    await page.screenshot({ path: path.join(output, name + '-end.png') })
    await page.locator('[data-composer-stats]').evaluate(strip => { strip.scrollLeft = 0 })
    await page.screenshot({ path: path.join(output, name + '.png') })
  }
  await page.setContent(statsHtml(native, 'legacy'))
  await page.locator('#mobile').evaluate((style, css) => { style.textContent = css }, mobileCss(built.after))
  assert.equal(await page.locator('[data-mobile-nav="stats"]').evaluate(el => getComputedStyle(el).fontSize), '11px')
  await page.setViewportSize({ width: 1280, height: 844 })
  assert.notEqual(await page.locator('[data-mobile-nav="stats"]').evaluate(el => getComputedStyle(el).fontSize), '11px', 'wide touch layout restores upstream styles')
  const desktop = await browser.newPage({ viewport: { width: 393, height: 844 }, hasTouch: false })
  await desktop.setContent(statsHtml(native))
  await desktop.locator('#mobile').evaluate((style, css) => { style.textContent = css }, mobileCss(built.after))
  assert.notEqual(await desktop.locator('[data-composer-stats]').evaluate(el => getComputedStyle(el).fontSize), '11px', 'narrow mouse layout is not mobile')
  await writeFile(path.join(output, 'measurements.json'), JSON.stringify(measurements, null, 2) + '\n')
})
