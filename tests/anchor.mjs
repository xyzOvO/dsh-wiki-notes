import './support/quiet-ledger.mjs'
/**
 * anchor.mjs —— 节级定位锚点。
 *
 * 钉两件事：
 *   1. search 命中小节带源文件行号（lineStart），citation 里带 :L<n>；
 *   2. /open 接合法 line 时返回可跳行的 deepLink，非法 line 退回开整个文件。
 * 不开真编辑器：DSH_WIKI_OPEN_DRYRUN=1。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { EventEmitter } from 'node:events'

const { run } = await import('../lib/engine.js')
const { splitSections } = await import('../lib/corpus.js')

let passed = 0
function ok(name, fn) {
  try {
    fn()
  } catch (error) {
    console.error(`✗ ${name}`)
    throw error
  }
  passed += 1
  console.log(`✓ ${name}`)
}

const BODY = [
  '# 测试页', '', '文首前言正文。', '',
  '## 定义', '', '定义正文。', '',
  '## 细节', '', '细节正文里有玄德二字。', '',
].join('\n')

const PAGE = {
  name: '测试页',
  file: 'concepts/测试页.md',
  fields: { 类型: '概念', 状态: '稳定' },
  sections: splitSections(BODY),
  body: BODY,
  links: [],
  oversized: false,
}

function fakeCorpus(pages) {
  return {
    pages,
    byName: new Map(pages.map((p) => [p.name, p])),
    byAlias: new Map(),
    indexLines: [],
    log: [],
    brokenLinks: [],
    stats: {
      pages: pages.length, discovered: pages.length, skipped: 0, unreadable: 0,
      oversized: 0, walkFailures: 0, statFailures: 0, failuresTotal: 0, failures: [],
    },
  }
}

// —— 1. 引擎侧：行号带出 ——
ok('search 命中小节带 section.line = 源文件行号', () => {
  const value = run(fakeCorpus([PAGE]), { mode: 'search', query: '细节' })
  assert.equal(value.hits[0].section.line, 9, '命中「细节」节起始于第 9 行')
})

ok('citation 带 :L<line> 且保留节名可读', () => {
  const value = run(fakeCorpus([PAGE]), { mode: 'search', query: '细节' })
  const c = value.hits[0].citation
  assert.match(c, /:L9/, 'citation 应带 :L9')
  assert.match(c, /细节/, 'citation 保留节标题')
})

// —— 1b. frontmatter 偏移（真库）：section.line 必须是源文件真实行 ——
// 回归：splitSections 的 lineStart 相对剥离 frontmatter 后的 body；带 frontmatter 的真页
// 若不补偏移，deep link 会往上跳整个 frontmatter 的行数。这里走 loadCorpus 真读文件，
// 不手造 page —— 手造页会绕过 corpus 的偏移逻辑，正是先前测试漏掉 B1 的原因。
{
  const { loadCorpus: loadReal } = await import('../lib/corpus.js')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wiki-anchor-offset-'))
  const sub = path.join(dir, '概念-concepts')
  mkdirSync(sub, { recursive: true })
  const withFm = [
    '---', '类型: 概念', '状态: 稳定', '---', '',
    '# 偏移页', '', '## 定义', '', '定义正文里有玄德二字。', '',
  ].join('\n')
  writeFileSync(path.join(sub, '偏移页.md'), withFm, 'utf8')
  const corpus = await loadReal(dir)
  const page = corpus.pages.find((p) => p.name === '偏移页')
  const def = page.sections.find((s) => s.title === '定义')
  const value = run(corpus, { mode: 'search', query: '玄德' })
  // '## 定义' 在源文件是第 8 行（frontmatter 4 行 + 空行 + 标题 + 空行）
  assert.equal(def.lineStart, 8, 'section.lineStart 应含 frontmatter 偏移')
  assert.equal(value.hits[0].section.line, 8, 'search 命中行号应是源文件真实行')
  assert.match(value.hits[0].citation, /:L8/)
  console.log('✓ 带 frontmatter 的页 section.line = 源文件真实行（loadCorpus 真读）')
  passed += 1
  const { rmSync: rm } = await import('node:fs')
  rm(dir, { recursive: true, force: true })
}

// —— 2. HTTP 侧：/open 接 line ——
process.env.DSH_WIKI_OPEN_DRYRUN = '1'
const tmp = mkdtempSync(path.join(os.tmpdir(), 'wiki-notes-anchor-'))
const configFile = path.join(tmp, 'wiki-notes.config.json')
process.env.DSH_WIKI_CONFIG = configFile
process.env.DSH_WIKI_CALLS_LOG = path.join(tmp, 'calls.jsonl')
process.env.DSH_WIKI_GOVERNANCE_LOG = path.join(tmp, 'governance.jsonl')

const wiki = path.join(tmp, 'wiki')
mkdirSync(path.join(wiki, '概念-concepts'), { recursive: true })
writeFileSync(
  path.join(wiki, '概念-concepts', '测试页.md'),
  ['---', '类型: 概念', '状态: 稳定', '更新: 2026-01-01', '---', '', BODY].join('\n'),
  'utf8',
)

let handler = null
const ctx = {
  logger: { info() {}, warn() {} },
  on() {},
  webServer: { register: (definition) => { handler = definition.handler; return () => {} } },
  tools: { register: () => () => {} },
}
const { apply } = await import('../lib/index.js')
apply(ctx, { root: wiki })
if (handler === null) throw new Error('没有捕获到 API handler')

function call(method, route, rawBody) {
  const req = new EventEmitter()
  req.method = method
  req.url = `/api/wiki-notes${route}`
  req.headers = {}
  const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = String(v) } }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`超时 ${method} ${route}`)), 20000)
    res.end = (body) => {
      clearTimeout(timer)
      let json = null
      try { json = JSON.parse(body) } catch { /* ignore */ }
      resolve({ status: res.statusCode, json })
    }
    handler(req, res).catch(reject)
    if (rawBody !== undefined) req.emit('data', Buffer.from(rawBody, 'utf8'))
    req.emit('end')
  })
}

// 协议探测用环境变量锁定，让三条分支在任意机器上都能复现（不依赖真实注册表）。
process.env.DSH_WIKI_PROTOCOLS = 'obsidian'
const opened = await call('POST', '/open', JSON.stringify({
  path: '概念-concepts/测试页.md', line: 9, heading: '细节',
}))
ok('/open obsidian 已注册时主链接是 obsidian://（按标题跳节优先）', () => {
  assert.equal(opened.status, 200)
  assert.equal(opened.json.ok, true)
  assert.equal(opened.json.line, 9)
  assert.match(opened.json.deepLink, /^obsidian:\/\/open\?/, '主链接应是 obsidian://')
  assert.match(opened.json.deepLink, /heading=/)
})
ok('/open 返回有序 openLinks + primary（可用性按本机注册情况）', () => {
  assert.ok(Array.isArray(opened.json.openLinks), '应返回 openLinks 数组')
  assert.equal(opened.json.openLinks[0].id, 'obsidian', 'obsidian 排第一')
  assert.equal(opened.json.openLinks[0].available, true)
  assert.equal(opened.json.openLinks[1].id, 'vscode')
  assert.equal(opened.json.openLinks[1].available, false, 'override 里只有 obsidian')
  assert.equal(opened.json.primary.label, 'Obsidian')
  assert.equal(opened.json.primary.url, opened.json.deepLink)
})
ok('/open obsidianLink 旧字段仍带 heading（向后兼容）', () => {
  assert.match(opened.json.obsidianLink, /^obsidian:\/\/open\?/)
  assert.match(opened.json.obsidianLink, /heading=/)
})

// vscode 回退：没装 obsidian、装了 vscode 时主链接切到 vscode://:L9。
process.env.DSH_WIKI_PROTOCOLS = 'vscode'
const onlyVscode = await call('POST', '/open', JSON.stringify({
  path: '概念-concepts/测试页.md', line: 9, heading: '细节',
}))
ok('/open 只有 vscode 注册时主链接回退到 vscode://file/:L9', () => {
  assert.equal(onlyVscode.json.ok, true)
  assert.match(onlyVscode.json.deepLink, /^vscode:\/\/file\//)
  assert.match(onlyVscode.json.deepLink, /:9$/, 'vscode 链接应以 :9 结尾')
  assert.equal(onlyVscode.json.primary.label, 'VS Code')
  assert.equal(onlyVscode.json.openLinks[0].available, false)
  assert.equal(onlyVscode.json.openLinks[1].available, true)
})

// 都没注册：primary 缺省，前端不亮废链接，仍开文件本体（下一节 probe 验证）。
process.env.DSH_WIKI_PROTOCOLS = ''
const noProtocol = await call('POST', '/open', JSON.stringify({
  path: '概念-concepts/测试页.md', line: 9, heading: '细节',
}))
ok('/open 没注册任何协议时 primary 缺省、openLinks 全不可用', () => {
  assert.equal(noProtocol.json.ok, true)
  assert.equal(noProtocol.json.primary, undefined)
  assert.ok(noProtocol.json.openLinks.every((l) => l.available === false))
  assert.equal(noProtocol.json.deepLink, undefined, '没主链接就不亮废 deepLink')
})
process.env.DSH_WIKI_PROTOCOLS = 'obsidian'

for (const bad of [0, -1, 1.5, 'x']) {
  const res = await call('POST', '/open', JSON.stringify({ path: '概念-concepts/测试页.md', line: bad }))
  ok(`/open 非法 line=${JSON.stringify(bad)} 被忽略（无 deepLink，仍开文件）`, () => {
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.deepLink, undefined, '非法 line 不该产生 deepLink')
    assert.equal(res.json.obsidianLink, undefined)
  })
}

// —— 3. 链接越权：库内指向库外的符号链接 / junction 必须被拒（评审 B2）——
{
  const { symlinkSync } = await import('node:fs')
  // Windows 无需开发者模式就能建 junction（只能指目录），因此优先用 junction：
  // wiki/概念-concepts/外链目录 -> tmp/outside（库外），再 /open 外链目录/库外.md。
  const outsideDir = path.join(tmp, 'outside')
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(path.join(outsideDir, '库外.md'), '库外内容', 'utf8')
  const linkDirRel = '概念-concepts/外链目录'
  let linked = false
  try {
    symlinkSync(outsideDir, path.join(wiki, linkDirRel), 'junction')
    linked = true
  } catch (error) {
    console.log(`  · junction 测试跳过（本机建不了：${error.code}）`)
  }
  if (linked) {
    const res = await call('POST', '/open', JSON.stringify({ path: linkDirRel + '/库外.md' }))
    ok('/open 拒绝库内 junction 指向库外的文件（400）', () => {
      assert.equal(res.status, 400, 'realpath 落在库外必须 400')
    })
    const okRes = await call('POST', '/open', JSON.stringify({ path: '概念-concepts/测试页.md' }))
    ok('/open 正常库内页仍可打开（链接拒绝未误伤）', () => {
      assert.equal(okRes.status, 200)
      assert.equal(okRes.json.ok, true)
    })
  }
}

// —— 4. deepLink 双发兜底：装了编辑器跳行、没装也能开文件本体（评审 B3）——
{
  // 关掉 dryrun、打开 probe，让 openNative 只记录不弹窗。
  delete process.env.DSH_WIKI_OPEN_DRYRUN
  const probeFile = path.join(tmp, 'open-probe.log')
  process.env.DSH_WIKI_OPEN_PROBE = probeFile
  const res = await call('POST', '/open', JSON.stringify({
    path: '概念-concepts/测试页.md', line: 9, heading: '细节',
  }))
  const probes = existsSync(probeFile)
    ? readFileSync(probeFile, 'utf8').trim().split('\n').filter(Boolean)
    : []
  ok('/open 带 line 时主 deepLink + 文件本体都发（没注册协议也能开文件）', () => {
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.ok(probes.some((p) => p.startsWith('obsidian://open?')), '应发主链接 obsidian://')
    assert.ok(probes.some((p) => p.endsWith('测试页.md')), '应发文件本体作兜底')
  })
  // 都没注册协议时：只发文件本体，不发任何 scheme。
  const noneProbe = path.join(tmp, 'open-probe-none.log')
  process.env.DSH_WIKI_OPEN_PROBE = noneProbe
  process.env.DSH_WIKI_PROTOCOLS = ''
  await call('POST', '/open', JSON.stringify({ path: '概念-concepts/测试页.md', line: 9 }))
  const noneProbes = existsSync(noneProbe)
    ? readFileSync(noneProbe, 'utf8').trim().split('\n').filter(Boolean)
    : []
  ok('/open 无任何注册协议时只发文件本体（不弹选程序窗口）', () => {
    assert.ok(noneProbes.some((p) => p.endsWith('测试页.md')), '仍要开文件本体')
    assert.ok(!noneProbes.some((p) => /^[a-z]+:\/\//.test(p)), '不该发任何 scheme deep link')
  })
  process.env.DSH_WIKI_OPEN_DRYRUN = '1'
  delete process.env.DSH_WIKI_OPEN_PROBE
  delete process.env.DSH_WIKI_PROTOCOLS
}

console.log(`anchor 全部通过（${passed} 项）`)
