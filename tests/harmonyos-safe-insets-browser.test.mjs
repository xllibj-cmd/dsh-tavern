import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

function resolveLayoutCss() {
  const candidates = []
  if (process.env.DSH_BOOT_MODULE) {
    try {
      const req = createRequire(process.env.DSH_BOOT_MODULE)
      candidates.push(req.resolve('@deepseek-ai/dsh-client-ui-layout/lib/client.js'))
    } catch {}
  }
  try {
    const req = createRequire(import.meta.url)
    candidates.push(req.resolve('@deepseek-ai/dsh-client-ui-layout/lib/client.js'))
  } catch {}
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return ''
}

test('真实pinned布局CSS：背景边界铺满、内容避让，旋转/键盘尺寸不双重扣除', { skip: !process.env.TAVERN_BROWSER_TESTS }, async t => {
  const { chromium } = await import('playwright')
  const layoutFile = resolveLayoutCss()
  let baseCss = '.pI_x6G_frame{display:grid;width:100%;height:100%;box-sizing:border-box;}'
  if (layoutFile) {
    const sdk = await readFile(layoutFile, 'utf8')
    const match = sdk.match(/const css = ("(?:[^"\\]|\\.)*");/)
    assert.ok(match)
    baseCss = JSON.parse(match[1])
  }
  const css = baseCss + await readFile(new URL('../tavern-plugin/lib/client-assets/tavern.css', import.meta.url), 'utf8')
  const b = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE })
  t.after(() => b.close())
  const p = await b.newPage()
  for (const { width, height, top, bottom, left, right } of [
    { width: 440, height: 720, top: 24, bottom: 20, left: 0, right: 0 },
    { width: 720, height: 440, top: 12, bottom: 12, left: 20, right: 24 },
    { width: 440, height: 410, top: 24, bottom: 0, left: 0, right: 0 }
  ]) {
    await p.setViewportSize({ width, height })
    await p.setContent('<style>html,body{margin:0;height:100%;width:100%}</style><div class="pI_x6G_frame" style="grid-template-columns:0 1fr 0;background-image:linear-gradient(red,blue)"><aside></aside><main id="content"></main><aside></aside></div>')
    await p.addStyleTag({ content: css })
    await p.evaluate(({ top, bottom, left, right }) => {
      const r = document.documentElement
      r.dataset.dshHostEdgeToEdge = 'true'
      for (const [k, v] of Object.entries({ top, bottom, left, right })) {
        r.style.setProperty('--dsh-host-safe-' + k, v + 'px')
      }
    }, { top, bottom, left, right })
    const box = await p.locator('.pI_x6G_frame').boundingBox()
    const content = await p.locator('#content').boundingBox()
    assert.equal(box.y, 0)
    assert.equal(box.height, height)
    assert.equal(content.y, top)
    assert.equal(content.height, height - top - bottom)
    assert.equal(content.x, left)
    assert.equal(content.width, width - left - right)
  }
})
