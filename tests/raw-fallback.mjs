import './support/quiet-ledger.mjs'
/**
 * raw-fallback.mjs —— 原文层线索回指。
 *
 * 钉的是这个事实：知识层（提纯后的 wiki 页）没写「刘禅」，但原文层
 * 《细说三国》里出现了几百次。插件不能因此说「你笔记里没有」，也不该
 * 把原文整篇塞进 hits 冒充命中 —— 它只该给一句「原文哪个文件的哪一节提到过」。
 *
 * 四条硬约束，缺一条这条通道就变质：
 *   1. 它是导航线索，不是命中：rawHints 不进 hits、不改 total/status/coverage；
 *   2. 只在提纯层全落空时才扫：有命中时绝不触发（低频路径）；
 *   3. 没配 rawRoot / 单字 / 短词都不扫（护栏，不能变成每次查询的常驻开销）；
 *   4. 线索要渲染进模型读得到的正文，且明说「不算命中、引用前读原文」。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_WIKI_CONFIG = join(mkdtempSync(join(tmpdir(), 'wiki-notes-raw-cfg-')), 'wiki-notes.config.json')

const { loadCorpus } = await import('../lib/corpus.js')
const { run } = await import('../lib/engine.js')
const { apply } = await import('../lib/index.js')
const { collectRawHints } = await import('../lib/rawhints.js')
const { readRawRootConfig, writeRawRootConfig } = await import('../lib/config.js')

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

const root = mkdtempSync(join(tmpdir(), 'wiki-notes-raw-'))
const wiki = join(root, 'wiki')
const raw = join(root, 'raw')
mkdirSync(join(wiki, '概念-concepts'), { recursive: true })
mkdirSync(raw, { recursive: true })

// 提纯层：只讲「刘备」，完全不提「刘禅」
writeFileSync(
  join(wiki, '概念-concepts', '刘备.md'),
  ['---', '类型: 概念', '状态: 已提纯', '标签: [三国]', '更新: 2026-01-01', '---', '', '# 刘备', '', '## 生平', '', '刘备字玄德。', ''].join('\n'),
  'utf8',
)
// 原文层：目录节里有「刘禅」两次（要被跳过），正文两节里共 4 次
writeFileSync(
  join(raw, '02_细说三国.md'),
  [
    '# 细说三国', '',
    '## 本册目录', '',
    '- [刘禅继位](#刘禅继位)', '- [刘禅降魏](#刘禅降魏)', '',
    '## 八、刘禅继位', '',
    '刘禅继位，刘禅昏庸。', '',
    '## 九、刘禅降魏', '',
    '刘禅降魏，刘禅安乐。', '',
  ].join('\n'),
  'utf8',
)
// 第二个原文文件：只提一次，用来验证排序（多的在前）
writeFileSync(
  join(raw, '03_旁证.md'),
  ['# 旁证', '', '## 附录', '', '刘禅。', ''].join('\n'),
  'utf8',
)

const corpus = await loadCorpus(wiki)
// 「刘禅」提纯层零命中（整句中文当一词），但原文层有 —— 正是线索通道的现场
const MISS_QUERY = '刘禅'
const withRaw = run(corpus, { mode: 'search', query: MISS_QUERY, rawRoot: raw })
const noRaw = run(corpus, { mode: 'search', query: MISS_QUERY })

ok('提纯层确实零命中（否则这条测试测的不是回指）', () => {
  assert.equal(withRaw.hits.length, 0, `提纯层居然命中 ${withRaw.hits.length} 条，换个更偏的词`)
  assert.equal(noRaw.hits.length, 0)
})

ok('零命中 + 配了原文层 → 回 rawHints，指向含原文的那一节', () => {
  assert.ok(Array.isArray(withRaw.rawHints), 'rawHints 必须是数组')
  assert.ok(withRaw.rawHints.length > 0, '原文层明明有，却没给线索')
  const top = withRaw.rawHints[0]
  assert.equal(top.file, '02_细说三国.md', `次数最多的应当排第一：${JSON.stringify(withRaw.rawHints)}`)
  assert.equal(top.count, 4, `词频应当只数正文 4 次、跳过目录节的 2 次：${top.count}`)
  const titles = top.sections.map((sec) => sec.title)
  assert.ok(titles.includes('八、刘禅继位') && titles.includes('九、刘禅降魏'), `小节标题没带出来：${JSON.stringify(titles)}`)
  assert.ok(!titles.includes('本册目录'), '目录节不该出现在命中节里')
})

ok('没配原文层 → 完全没有 rawHints 字段（默认不扫盘）', () => {
  assert.equal(noRaw.rawHints, undefined, '没配 rawRoot 却带了 rawHints')
})

ok('rawHints 是线索不是命中：不进 hits、不改 total/status/note 口径', () => {
  assert.equal(withRaw.hits.length, 0, '线索冒充命中了')
  assert.equal(withRaw.total, 0)
  assert.equal(withRaw.status, 'no_match', '原文层有线索不该把状态改成 hit')
  assert.match(withRaw.note, /定位线索|原文层/, 'note 应当说明这是原文层线索')
  // 原文层没有正文泄漏进来：rawHints 里只有 file/name/count/sections
  for (const hint of withRaw.rawHints) {
    assert.deepEqual(Object.keys(hint).sort(), ['count', 'file', 'name', 'sections'])
    for (const sec of hint.sections) assert.deepEqual(Object.keys(sec).sort(), ['count', 'title'])
  }
})

ok('有命中时不扫原文层：rawHints 不出现（低频路径护栏）', () => {
  const hit = run(corpus, { mode: 'search', query: '刘备', rawRoot: raw })
  assert.ok(hit.hits.length > 0, '「刘备」应当命中提纯层')
  assert.equal(hit.rawHints, undefined, '有命中却还扫了原文层')
})

ok('短词 / 单字不扫原文层：满地都是的词只产噪音', () => {
  const short = run(corpus, { mode: 'search', query: '刘', rawRoot: raw })
  assert.equal(short.rawHints, undefined, '单字查询不该扫原文层')
})

ok('collectRawHints 本身：目录不存在 / 空 tokens 都安全回空', () => {
  assert.deepEqual(collectRawHints('', ['刘禅']), [])
  assert.deepEqual(collectRawHints(join(root, '不存在'), ['刘禅']), [])
  assert.deepEqual(collectRawHints(raw, []), [])
})

ok('配置读写：写进去能读回，空串关闭，env 优先', () => {
  const cfg = process.env.DSH_WIKI_CONFIG
  const pluginRoot = ''
  const written = writeRawRootConfig(pluginRoot, raw)
  assert.equal(written.rawRoot, raw)
  assert.equal(readRawRootConfig(pluginRoot), raw)
  writeRawRootConfig(pluginRoot, '')
  assert.equal(readRawRootConfig(pluginRoot), '', '空串应当关闭')
  process.env.DSH_WIKI_RAW_ROOT = raw
  assert.equal(readRawRootConfig(pluginRoot), raw, 'env 应当压过配置文件')
  delete process.env.DSH_WIKI_RAW_ROOT
  assert.equal(cfg, process.env.DSH_WIKI_CONFIG, '测试配置路径不该被改')
})

// ---- 渲染：线索要进模型读得到的那段文字 ----
const tools = new Map()
apply(
  {
    logger: { info() {}, warn() {} },
    on() {},
    sessions: { scopeOf: () => 'test-session' },
    webServer: { register: () => () => {} },
    systemPrompt: { context: () => () => {} },
    tools: {
      register: (definition) => {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
  },
  { root: wiki },
)

const textOf = (value) => {
  const tool = tools.get('wiki_recall')
  assert.ok(tool, 'wiki_recall 没注册')
  return String(tool.output.render({}, value)[0].text ?? '')
}

ok('渲染：零命中时把原文层线索写进正文，并说明不是命中', () => {
  const text = textOf(Object.assign({}, withRaw, { scanned: corpus.stats.pages }))
  assert.match(text, /原文层/, `正文没提原文层：${text}`)
  assert.ok(text.includes('02_细说三国.md'), `正文漏了线索文件：${text}`)
  assert.match(text, /不算命中|只是定位线索/, `没说清线索不是命中：${text}`)
  assert.match(text, /读.*原文|核对/, `没提醒读原文核对：${text}`)
})

ok('渲染：没配原文层时不出现那一段', () => {
  const text = textOf(Object.assign({}, noRaw, { scanned: corpus.stats.pages }))
  assert.ok(!text.includes('原文层在'), `没配原文层却冒出线索段：${text}`)
})

console.log(`\n[raw-fallback] 全部通过（${passed} 项）`)
