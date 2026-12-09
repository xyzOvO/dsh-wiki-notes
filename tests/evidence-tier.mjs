/**
 * evidence-tier.mjs —— 证据层级优先于分数（B04）。
 *
 * 钉的是 2026-12-09 的一个真实排序分歧：查「毛选」时，
 * 【毛选与党史】标题包含 + 别名包含 + 正文高频 = 146 分，
 * 【毛泽东选集】别名精确 + 正文低频 = 59 分，旧的纯分数排序把前者排第一。
 * 但别名精确是比标题包含更硬的证据（search.py 的 tier2 < tier3），
 * 用户要的是「查毛选第一个就是毛泽东选集」。
 *
 * 造合成库把它钉住：alias 精确页即便总分低，也必须排在 title 包含的高分页之前。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_WIKI_CONFIG = join(mkdtempSync(join(tmpdir(), 'wiki-notes-evidence-cfg-')), 'wiki-notes.config.json')

const { loadCorpus } = await import('../lib/corpus.js')
const { search } = await import('../lib/engine.js')

let failed = 0
let total = 0
function check(name, ok, detail = '') {
  total += 1
  if (ok) {
    console.log(`✓ ${name}`)
    return
  }
  failed += 1
  process.stderr.write(`  ✗ ${name}${detail ? ` — ${detail}` : ''}\n`)
}

const wiki = mkdtempSync(join(tmpdir(), 'wiki-notes-evidence-wiki-'))
for (const dir of ['综合-syntheses', '实体-entities']) mkdirSync(join(wiki, dir), { recursive: true })

function page({ rel, name, type, aliases, bodyCount }) {
  const lines = [
    '---',
    `类型: ${type}`,
    `别名: [${aliases.join(', ')}]`,
    '标签: []',
    '来源数量: 1',
    '状态: 演进中',
    '创建: 2026-10-01',
    '更新: 2026-11-01',
    '---',
    '',
    `# ${name}`,
    '',
  ]
  for (let i = 0; i < bodyCount; i += 1) lines.push(`第 ${i + 1} 段：毛选是这里的正文埋点。`)
  lines.push('')
  writeFileSync(join(wiki, rel, `${name}.md`), lines.join('\n'), 'utf8')
}

// 页A：标题包含「毛选」(60) + 别名包含「毛选党史」(50) + 正文 12 次(36) = 146 分，但证据层级是「标题包含」
page({ rel: '综合-syntheses', name: '毛选与党史', type: '综合', aliases: ['毛选党史'], bodyCount: 12 })
// 页B：别名精确「毛选」(50) + 正文 3 次(9) = 59 分，证据层级是更硬的「别名精确」
page({ rel: '实体-entities', name: '毛泽东选集', type: '实体', aliases: ['毛选', 'Selected Works'], bodyCount: 3 })

writeFileSync(join(wiki, 'index.md'), '# 总览\n\n- [[毛选与党史]]：合成库（仅供证据层级测试）\n', 'utf8')

const corpus = await loadCorpus(wiki)
const result = search(corpus, '毛选', { limit: 5 })
const order = result.hits.map((hit) => hit.name)
const byName = Object.fromEntries(result.hits.map((hit) => [hit.name, hit]))

check('别名精确页排在标题包含的高分页之前（B04）',
  order[0] === '毛泽东选集', order.join(' → '))
check('tier 只改次序不改分数：两页分数仍按通道累加',
  byName['毛泽东选集']?.score === 59 && byName['毛选与党史']?.score === 146,
  JSON.stringify(result.hits.map((h) => [h.name, h.score])))

rmSync(wiki, { recursive: true, force: true })

if (failed > 0) {
  console.error(`evidence-tier 测试失败 ${failed} 项 / 共 ${total} 项`)
  process.exit(1)
}
console.log(`evidence-tier smoke 全部通过（${total} 项）`)
