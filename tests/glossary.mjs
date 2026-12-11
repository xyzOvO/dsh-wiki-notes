import './support/quiet-ledger.mjs'
/**
 * glossary.mjs —— 大白话→术语映射。
 *
 * 钉四件事：
 *   1. 词表解析：两种箭头都认，注释/空行跳过，同一 from 冲突时不猜；
 *   2. 整句替换：只有整句精确命中才换术语，走正常精确通道；
 *   3. 可见映射：search 返回 translation，模型引用前能看见自己翻了什么；
 *   4. 零副作用：没进词表的查询照旧，_词表.md 自己不进检索结果。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_WIKI_CONFIG = join(mkdtempSync(join(tmpdir(), 'wiki-notes-gloss-cfg-')), 'wiki-notes.config.json')

import { parseGlossary, applyGlossary, loadGlossary } from '../lib/glossary.js'
const { loadCorpus } = await import('../lib/corpus.js')
const { run } = await import('../lib/engine.js')
const { apply } = await import('../lib/index.js')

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

/* ---------- 1. 解析 ---------- */
const parsed = parseGlossary([
  '# 词表：左边大白话，右边库内术语',
  '不要为了复杂而复杂，最简单的解释往往最好 → 奥卡姆剃刀',
  '钱生钱的那套 -> 剩余价值',
  '',
  '   ',
  '解释不清就别写 → 奥卡姆剃刀',
].join('\n'))

ok('解析：两种箭头都认，注释/空行跳过', () => {
  assert.equal(parsed.rules.length, 3)
  assert.deepEqual(parsed.rules[0], { from: '不要为了复杂而复杂，最简单的解释往往最好', to: '奥卡姆剃刀' })
  assert.deepEqual(parsed.rules[1], { from: '钱生钱的那套', to: '剩余价值' })
})

ok('解析：同一 from 指向不同 to 记为冲突，不猜', () => {
  const conflict = parseGlossary('同一句话 → 甲\n同一句话 → 乙')
  assert.equal(conflict.rules.length, 0)
  assert.ok(conflict.conflicts.length > 0)
})

/* ---------- 2. 整句替换 ---------- */
ok('替换：整句精确命中换成术语，返回可见映射', () => {
  const g = parseGlossary('不要为了复杂而复杂，最简单的解释往往最好 → 奥卡姆剃刀')
  const out = applyGlossary('不要为了复杂而复杂，最简单的解释往往最好', g)
  assert.equal(out.query, '奥卡姆剃刀')
  assert.equal(out.translation.applied, true)
  assert.equal(out.translation.from, '不要为了复杂而复杂，最简单的解释往往最好')
  assert.equal(out.translation.to, '奥卡姆剃刀')
})

ok('替换：没命中整句原样返回，translation 为 null', () => {
  const g = parseGlossary('大白话 → 术语')
  const out = applyGlossary('完全没登记过的问法', g)
  assert.equal(out.query, '完全没登记过的问法')
  assert.equal(out.translation, null)
})

ok('替换：NLFK 归一化——全角写法也能命中半角词条', () => {
  const g = parseGlossary('ＡＩ是什么 → 人工智能')
  const out = applyGlossary('ＡＩ是什么', g)
  assert.equal(out.translation.applied, true)
})

/* ---------- 3. 端到端 + 零副作用 ---------- */
const root = mkdtempSync(join(tmpdir(), 'wiki-notes-gloss-'))
const wiki = join(root, 'wiki')
mkdirSync(join(wiki, '概念-concepts'), { recursive: true })
writeFileSync(join(wiki, 'index.md'), '- [[奥卡姆剃刀]]：最简单的解释往往最好\n')
writeFileSync(
  join(wiki, '概念-concepts', '奥卡姆剃刀.md'),
  '---\n类型: 概念\n状态: 稳定\n标签: [方法]\n更新: 2026-01-01\n---\n\n# 奥卡姆剃刀\n\n## 结论\n\n如无必要，勿增实体。\n',
)
writeFileSync(
  join(wiki, '概念-concepts', '剩余价值.md'),
  '---\n类型: 概念\n状态: 稳定\n标签: [方法]\n更新: 2026-01-01\n---\n\n# 剩余价值\n\n## 结论\n\n劳动创造的超额价值。\n',
)
writeFileSync(
  join(wiki, '_词表.md'),
  '# 词表\n不要为了复杂而复杂，最简单的解释往往最好 → 奥卡姆剃刀\n钱生钱的那套 → 剩余价值\n',
)

const corpus = await loadCorpus(wiki)

ok('零副作用：_词表.md 不进检索页面集合', () => {
  assert.equal(corpus.pages.some((p) => p.name === '_词表'), false)
})

ok('加载：loadCorpus 挂出 glossary 规则', () => {
  assert.ok(Array.isArray(corpus.glossary), 'corpus.glossary 必须是数组')
  assert.equal(corpus.glossary.length, 2)
})

const hit = run(corpus, { mode: 'search', query: '不要为了复杂而复杂，最简单的解释往往最好', limit: 5 })
ok('端到端：大白话整句经词表命中精确页', () => {
  assert.ok(hit.hits.length > 0, '翻成术语后应当命中')
  assert.equal(hit.hits[0].name, '奥卡姆剃刀')
})

ok('可见映射：search 返回 translation，原句保留在 query', () => {
  assert.equal(hit.query, '不要为了复杂而复杂，最简单的解释往往最好')
  assert.ok(hit.translation, '命中词表时必须有 translation')
  assert.equal(hit.translation.applied, true)
  assert.equal(hit.translation.to, '奥卡姆剃刀')
  assert.deepEqual(hit.tokens, ['奥卡姆剃刀'])
})

const miss = run(corpus, { mode: 'search', query: '完全没登记过的问法', limit: 5 })
ok('零副作用：未命中词表的查询没有 translation 字段', () => {
  assert.equal(miss.translation, undefined)
})

ok('自保：翻了仍零命中时 suspicious 为真，提示核对词表', () => {
  const bad = parseGlossary('库里没有的说法 → 一个根本不存在的术语')
  const out = applyGlossary('库里没有的说法', bad)
  const g = { ...corpus, glossary: bad.rules }
  const r = run(g, { mode: 'search', query: '库里没有的说法', limit: 5 })
  assert.equal(r.translation.suspicious, true)
})

const bareGlossary = await loadGlossary(join(root, 'no-such-dir'))
ok('加载：没有 _词表.md 的库 glossary 为空数组，不报错', () => {
  assert.deepEqual(bareGlossary, [])
})

/* ---------- 4. 可见映射渲染进模型可读文本 ---------- */
const tools = new Map()
const ctx = {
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
}
apply(ctx, { root: wiki })
const recall = tools.get('wiki_recall')
const rendered = String(recall.output.render({}, { mode: 'search', query: '不要为了复杂而复杂，最简单的解释往往最好',
  tokens: ['奥卡姆剃刀'], translation: { applied: true, from: '不要为了复杂而复杂，最简单的解释往往最好', to: '奥卡姆剃刀', suspicious: false },
  total: 1, hits: [], status: 'ok' })[0].text ?? '')

ok('渲染：可见映射行进入模型可读文本', () => {
  assert.match(rendered, /词表映射/)
  assert.match(rendered, /奥卡姆剃刀/)
})

console.log(`glossary 全部通过（${passed} 项）`)
