import './support/quiet-ledger.mjs'
/**
 * section-locate.mjs —— 命中稳定序号与无标题文首节的可定位性。
 * 不开 DSH，不依赖本地知识库。
 */

import assert from 'node:assert/strict'
import { run, page } from '../lib/engine.js'
import { splitSections } from '../lib/corpus.js'

let passed = 0
const ONLY = process.env.ONLY ?? ''
function ok(name, fn) {
  if (ONLY !== '' && !name.includes(ONLY)) return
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
  '# 测试页',
  '',
  '文首前言正文。',
  '',
  '## 定义',
  '',
  '定义正文。',
  '',
  '## 细节',
  '',
  '细节正文。',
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

ok('splitSections 每节带 1-based 稳定序号与起始行号，按文内顺序', () => {
  const sections = splitSections(BODY)
  assert.deepEqual(sections.map((s) => s.index), [1, 2, 3])
  assert.deepEqual(sections.map((s) => s.title), ['', '定义', '细节'])
  assert.deepEqual(sections.map((s) => s.lineStart), [1, 5, 9])
})

ok('search 命中小节带稳定序号，citation 指向同一序号', () => {
  const value = run(fakeCorpus([PAGE]), { mode: 'search', query: '细节' })
  const hit = value.hits[0]
  assert.equal(hit.section.number, 3, '命中「细节」应显示 §3')
  assert.match(hit.citation, /§3/, 'citation 应带稳定序号 §3')
  assert.match(hit.citation, /细节/, 'citation 保留标题，序号不该挤掉可读性')
})

ok('page(section=序号) 按文内稳定序号取节，含无标题文首节', () => {
  const corpus = fakeCorpus([PAGE])
  const head = page(corpus, '测试页', { section: '1' })
  assert.equal(head.found.sectionTitle, '', '§1 应取到无标题文首节')
  assert.match(head.found.body, /文首前言正文/)
  const detail = page(corpus, '测试页', { section: '3' })
  assert.equal(detail.found.sectionTitle, '细节')
  assert.match(detail.found.body, /细节正文/)
})

console.log(`section-locate 全部通过（${passed} 项）`)
