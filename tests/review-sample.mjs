import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { buildReview, formatReview } from '../tools/review-sample.mjs'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`  ✓ ${name}`)
}

const row = (over = {}) => ({
  ts: '2026-12-12T00:00:00', source: 'model', tool: 'wiki_recall', mode: 'search',
  query: 'q', hits: 3, ms: 100, ok: true, status: 'ok', fallback: '', warnings: 0,
  ...over,
})

ok('空输入给出 clean verdict，不误报', () => {
  const r = buildReview({})
  assert.equal(r.findings.length, 0)
  assert.equal(r.recurring.length, 0)
  assert.match(r.verdict, /未发现/)
})

ok('degraded 被当成成功 → high finding', () => {
  const r = buildReview({ calls: [row({ status: 'degraded' })] })
  assert.equal(r.findings.length, 1)
  assert.equal(r.findings[0].kind, 'degraded_as_ok')
  assert.equal(r.findings[0].severity, 'high')
})

ok('不同查询的同类异常只算高频、不算复发（复发必须是同一问题重复）', () => {
  const r = buildReview({ calls: [
    row({ query: 'a', status: 'no_match', hits: 0 }),
    row({ query: 'b', status: 'no_match', hits: 0 }),
  ] })
  assert.equal(r.findings.filter((f) => f.kind === 'zero_hit').length, 2)
  assert.equal(r.recurring.length, 0, '不同查询不算复发')
  assert.ok(r.frequent.some((f) => f.kind === 'zero_hit' && f.distinctTargets === 2), '应记为高频')
  assert.match(r.verdict, /高频/)
})

ok('同一查询重复两次才标复发', () => {
  const r = buildReview({ calls: [
    row({ query: 'a', status: 'no_match', hits: 0 }),
    row({ query: 'a', status: 'no_match', hits: 0 }),
  ] })
  assert.equal(r.recurring.length, 1)
  assert.equal(r.recurring[0].target, 'a')
  assert.equal(r.recurring[0].count, 2)
  assert.match(r.verdict, /复发/)
})

ok('fallback 与 warnings 各自识别，不混算', () => {
  const r = buildReview({ calls: [
    row({ status: 'or_fallback', fallback: 'or', query: 'x' }),
    row({ warnings: 2, query: 'y' }),
  ] })
  const kinds = r.findings.map((f) => f.kind).sort()
  assert.deepEqual(kinds, ['fallback_used', 'warnings_raised'])
})

ok('偶发（只一次）不进 recurring', () => {
  const r = buildReview({ calls: [row({ status: 'no_match', hits: 0 })] })
  assert.equal(r.byKind.zero_hit.count, 1)
  assert.equal(r.recurring.length, 0)
  assert.match(r.verdict, /未发现复发/)
})

ok('governance 违规与未收敛都进 finding', () => {
  const pairs = [
    { context_id: 'ctx1', converged: false, verify_rounds: [
      { status: 'violations_found', violation_types: ['fabricated_quote'] },
      { status: 'ok', violation_types: [] },
    ] },
  ]
  const r = buildReview({ pairs })
  const kinds = r.findings.map((f) => f.kind).sort()
  assert.deepEqual(kinds, ['verify_unconverged', 'verify_violation'])
  assert.ok(r.findings.some((f) => f.violation_types && f.violation_types.includes('fabricated_quote')))
})

ok('limit 截断抽样，verdict 说明抽了几条', () => {
  const calls = Array.from({ length: 8 }, (_, i) => row({ query: `q${i}` }))
  const r = buildReview({ calls, limit: 3 })
  assert.equal(r.sampled, 3)
  assert.match(r.verdict, /3 条/)
})

ok('limit 上限与 governance 对齐（200），非法值回退默认', () => {
  const calls = Array.from({ length: 300 }, (_, i) => row({ query: `q${i}` }))
  assert.equal(buildReview({ calls, limit: 999 }).sampled, 200)
  assert.equal(buildReview({ calls, limit: 0 }).sampled, 50)
  assert.equal(buildReview({ calls, limit: true }).sampled, 50)
})

ok('坏行计数进入 verdict 与报告，不再静默丢', () => {
  const r = buildReview({ calls: [row({ status: 'degraded' })], badCalls: 3 })
  assert.match(r.verdict, /3 行坏 JSON/)
  const text = formatReview(r)
  assert.match(text, /3 行坏 JSON 已跳过/)
})

ok('空目标 finding 渲染出双分隔符（回归：曾渲染成 `·  ·`）', () => {
  const r = buildReview({ pairs: [{ context_id: '', converged: false }] })
  const text = formatReview(r)
  assert.ok(!text.includes('·  ·'), '空目标不该留下双分隔符')
  assert.match(text, /verify_unconverged/)
})

ok('formatReview 输出人可读清单，含复发块', () => {
  const r = buildReview({ calls: [
    row({ status: 'no_match', hits: 0, query: 'a' }),
    row({ status: 'no_match', hits: 0, query: 'a' }),
  ] })
  const text = formatReview(r, { callsFile: 'calls.jsonl', govFile: 'governance.jsonl' })
  assert.match(text, /零命中/)
  assert.match(text, /复发/)
  assert.match(text, /calls\.jsonl/)
})

ok('直接执行：--calls 不给值回退默认文件，不再抛 TypeError', () => {
  const r = spawnSync(process.execPath, ['tools/review-sample.mjs', '--calls'], {
    cwd: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), encoding: 'utf8',
  })
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr ?? ''}`)
  assert.match(r.stdout, /抽查条数/)
})

console.log(`\n${passed} passed`)
