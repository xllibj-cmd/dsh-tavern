import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'

// Exercise the managed package patch without installing or modifying dependencies.
// Both an old-patched checkout and a freshly installed new patch are supported.
export async function buildMobileStatsFixture() {
  const patch = await readFile(new URL('../../patches/dsh-web-mobile@2.4.1.patch', import.meta.url), 'utf8')
  const source = await readFile(new URL('../../node_modules/dsh-web-mobile/lib/client.js', import.meta.url), 'utf8')
  const root = await mkdtemp(path.join(tmpdir(), 'mobile-stats-build-'))
  const filename = path.join(root, 'lib/client.js')
  await mkdir(path.dirname(filename))
  await writeFile(filename, source)
  const hunks = patch.split(/(?=^@@ )/m)
  const legacy = hunks.filter(hunk => !hunk.startsWith('@@ ') || !hunk.includes('[data-mobile-nav="stats"]')).join('')
  const apply = (text, reverse = false) => execFileSync('git', ['apply', ...(reverse ? ['--reverse'] : []), '-'], {
    cwd: root, input: text, stdio: ['pipe', 'pipe', 'pipe']
  })
  try {
    try { apply(patch, true) }
    catch {
      if (source.includes('// (0, session_menu_ts_1.installSessionMenuDelete)(ctx)')) apply(legacy, true)
    }
    apply(legacy)
    const before = await readFile(filename, 'utf8')
    apply(legacy, true)
    apply(patch)
    const after = await readFile(filename, 'utf8')
    return { before, after, patch, installed: source }
  } finally { await rm(root, { recursive: true, force: true }) }
}

export function mobileCss(code) {
  return ['BASE_CSS', 'LAYOUT_CSS', 'COMPAT_CSS', 'MISC_CSS'].map(name => {
    const template = code.match(new RegExp('exports\\.' + name + ' = (`[\\s\\S]*?`);'))?.[1]
    if (!template) throw Error('Locked mobile CSS export missing: ' + name)
    return vm.runInNewContext(template)
  }).join('\n')
}

export async function nativeStatsFixture() {
  if (!process.env.DSH_BOOT_MODULE) throw Error('DSH_BOOT_MODULE must identify the pinned native host')
  const client = new URL('../../dsh-client-ui-chat/lib/client.js', pathToFileURL(process.env.DSH_BOOT_MODULE))
  const code = await readFile(client, 'utf8')
  const object = code.match(/var StatsPills_module_css_default = (\{[\s\S]*?\});/)?.[1]
  if (!object) throw Error('Pinned StatsPills class contract changed')
  const classes = vm.runInNewContext('(' + object + ')')
  const css = [...code.matchAll(/const css(?:\$\d+)? = ("(?:[^"\\]|\\.)*");/g)]
    .map(match => JSON.parse(match[1])).find(text => text.includes('.' + classes.root + '{'))
  if (!css || !code.includes('"data-composer-stats": true')) throw Error('Pinned StatsPills CSS/DOM contract changed')
  return { classes, css }
}

export function statsHtml(native, kind = 'native') {
  const c = native.classes
  const metrics = ['999999 轮 999999 步 · TPS 123456.78 tok/s',
    '输入 Token 999,999,999,999,999,999 · 输出 Token 888,888,888,888,888,888 · 缓存命中 99.99%',
    'LLM 123456.7s · TTFT 12345.6ms · TPS 123456.78 tok/s']
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>html,body{margin:0;height:100%;font:16px/1.5 system-ui}*{box-sizing:border-box}
    #shell{height:100%;display:flex;min-width:0}main{flex:1;min-width:0;display:flex;flex-direction:column}
    #story{flex:1;min-height:0;overflow:auto;font-size:calc(16px + var(--dsh-content-font-delta,0px))}
    footer{min-width:0;padding:8px 16px;display:flex;flex-direction:column}textarea{width:100%;font:16px/1.5 system-ui}
    .stress-value{font-size:19px}#outside{font-size:17px}</style><style>${native.css}</style>
    <style id="mobile"></style></head><body><div id="shell"><main><article id="story"><p>正文与输入框字号不应由统计栏补丁改变。</p><span id="outside">非统计区域</span></article>
    <footer class="fixture_composerStack"><textarea aria-label="输入">固定输入</textarea>
    <div class="${c.root}" ${kind === 'native' ? 'data-composer-stats' : 'data-mobile-nav="stats"'}>
    ${metrics.map((text, index) => `<span class="${c.anchor}" data-group><button class="${c.pill}" aria-label="metric-${index}"><span class="${c.label}"><span class="stress-value">${text}</span></span></button></span>`).join('')}
    </div></footer></main></div></body></html>`
}
