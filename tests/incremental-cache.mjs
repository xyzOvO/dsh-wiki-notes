import './support/quiet-ledger.mjs'
/**
 * incremental-cache.mjs —— 真增量索引自检。
 *
 * 钉五件事（对应 spec 的"缓存正确性"）：
 *   1. 首扫写 manifest，二扫未变页复用（篡改 manifest 里的正文能带出来 = 证明真复用了缓存）；
 *   2. 页正文变了 + mtime 变了 → 二扫读到新正文（不假命中）；
 *   3. 删页 → 二扫页数正确下降；
 *   4. index.md 摘要变了 → 二扫 indexLines 反映新摘要（结构文件变化触发重读）；
 *   5. manifest 写坏 → 二扫不抛、全量回退、结果正确。
 *
 * 临时库 + 临时 cacheFile，跑完全 cleanup。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const { loadCorpus } = await import('../lib/corpus.js')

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

const tmp = mkdtempSync(path.join(os.tmpdir(), 'wiki-incr-'))
const wiki = path.join(tmp, '知识层-wiki')
const concepts = path.join(wiki, '概念-concepts')
mkdirSync(concepts, { recursive: true })

function page(file, name, body) {
  writeFileSync(path.join(wiki, file), `---\n类型: 概念\n状态: 稳定\n---\n${body}\n`, 'utf8')
}
function touch(file) {
  // 把 mtime 推到未来，确保和首扫不同（有些文件系统 mtime 精度粗）。
  const p = path.join(wiki, file)
  const t = Date.now() + 5000
  utimesSync(p, t / 1000, t / 1000)
}

const cacheFile = path.join(tmp, 'cache', 'manifest.json')
const load = () => loadCorpus(wiki, { cacheFile })

page('概念-concepts/甲.md', '甲', '甲页原始正文 ALPHA')
page('概念-concepts/乙.md', '乙', '乙页原始正文 BETA')
page('概念-concepts/丙.md', '丙', '丙页原始正文 GAMMA')
writeFileSync(path.join(wiki, 'index.md'), '- [[甲]] — 旧摘要\n', 'utf8')
writeFileSync(path.join(wiki, 'log.md'), '## [2026-01-01] init | 建库\n', 'utf8')

const first = await load()
assert.equal(first.pages.length, 3, '首扫 3 页')
ok('首扫写 manifest', () => {
  const m = JSON.parse(readFileSync(cacheFile, 'utf8'))
  assert.equal(m.version, 1)
  assert.equal(Object.keys(m.pages).length, 3)
})

// 1. 未变页复用：篡改 manifest 中甲页的 body 塞入 SENTINEL，二扫应带出它。
{
  const m = JSON.parse(readFileSync(cacheFile, 'utf8'))
  m.pages['概念-concepts/甲.md'].page.body = '甲页被缓存篡改 SENTINEL'
  writeFileSync(cacheFile, JSON.stringify(m), 'utf8')
  const second = await load()
  const jia = second.pages.find((p) => p.name === '甲')
  ok('未变页复用缓存（SENTINEL 带出）', () => {
    assert.match(jia.body, /SENTINEL/)
  })
}

// 还原 manifest（去掉 SENTINEL，恢复真实正文），再做后续测试。
{
  const m = JSON.parse(readFileSync(cacheFile, 'utf8'))
  m.pages['概念-concepts/甲.md'].page.body = '甲页原始正文 ALPHA'
  writeFileSync(cacheFile, JSON.stringify(m), 'utf8')
}

// 2. 变页重读：改乙页正文并推 mtime。
page('概念-concepts/乙.md', '乙', '乙页改后正文 BETA2')
touch('概念-concepts/乙.md')
{
  const third = await load()
  const yi = third.pages.find((p) => p.name === '乙')
  ok('变页重读（size/mtime 变了）', () => {
    assert.match(yi.body, /BETA2/)
    assert.doesNotMatch(yi.body, /BETA$/m)
  })
}

// 3. 删页：删掉丙，二扫不重现。
rmSync(path.join(wiki, '概念-concepts/丙.md'))
{
  const fourth = await load()
  ok('删页后不再出现', () => {
    assert.equal(fourth.pages.length, 2)
    assert.equal(fourth.pages.find((p) => p.name === '丙'), undefined)
  })
}

// 4. 结构文件变化：改 index.md 摘要，二扫 indexLines 反映新摘要。
writeFileSync(path.join(wiki, 'index.md'), '- [[甲]] — 全新摘要\n', 'utf8')
touch('index.md')
{
  const fifth = await load()
  ok('结构文件变化触发重读（index 摘要更新）', () => {
    assert.match(JSON.stringify(fifth.indexLines), /全新摘要/)
  })
}

// 5. manifest 写坏 → 全量回退，不抛，结果仍正确。
writeFileSync(cacheFile, '{ 这不是 JSON', 'utf8')
{
  const sixth = await load()
  ok('manifest 损坏全量回退', () => {
    assert.equal(sixth.pages.length, 2)
    assert.match(sixth.pages.find((p) => p.name === '甲').body, /ALPHA/)
  })
}

rmSync(tmp, { recursive: true, force: true })
if (!process.exitCode) console.log(`[incremental-cache] 全部通过（${passed} 项）`)
