import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveQuery, evaluateContext } from '../tools/verify-bridge.mjs'

function okContext(evidenceCount) {
  return {
    ok: true,
    ms: 42,
    data: {
      engines: {
        search: { status: 'ok' },
        wiki_recall: { status: 'ok' },
      },
      status: { degraded: false, degraded_sources: [] },
      evidence: evidenceCount === null ? undefined : Array.from({ length: evidenceCount }, (_, i) => ({ id: i })),
    },
  }
}

// 1. 查询词来源：cli > config > 空，绝不写死主题词
test('resolveQuery: cli 显式指定最优先', () => {
  assert.deepEqual(
    resolveQuery({ cli: '行测 利润问题', config: '某个配置词' }),
    { query: '行测 利润问题', source: 'cli' },
  )
})

test('resolveQuery: 无 cli 时用配置里的 verifyQuery', () => {
  assert.deepEqual(
    resolveQuery({ cli: '', config: '资料检索' }),
    { query: '资料检索', source: 'config' },
  )
})

test('resolveQuery: 都没有就空查询，不预置任何主题词', () => {
  assert.deepEqual(resolveQuery({ cli: '', config: '' }), { query: '', source: 'none' })
  assert.deepEqual(resolveQuery({ cli: undefined, config: undefined }), { query: '', source: 'none' })
})

// 2. 空证据是软提示，不再是 FAIL
test('evaluateContext: 引擎活着但 0 条证据 → 全 PASS + 一条 WARN', () => {
  const { checks, warnings } = evaluateContext(okContext(0))
  assert.ok(checks.every((item) => item.ok), '不该有 FAIL：异库空证据是正常的')
  assert.equal(checks.find((item) => item.name === '带回了证据'), undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0].name, /软提示/)
})

test('evaluateContext: 有证据 → PASS 且无 WARN', () => {
  const { checks, warnings } = evaluateContext(okContext(3))
  const evidence = checks.find((item) => item.name === '带回了证据')
  assert.ok(evidence?.ok)
  assert.equal(evidence.detail, '3 条')
  assert.equal(warnings.length, 0)
})

// 3. 真正的引擎故障仍然 FAIL
test('evaluateContext: wiki_recall 挂了照样 FAIL（回归：桥死掉不能被软提示盖过去）', () => {
  const ctx = okContext(5)
  ctx.data.engines.wiki_recall.status = 'dead'
  const { checks } = evaluateContext(ctx)
  const recall = checks.find((item) => item.name.includes('wiki_recall'))
  assert.equal(recall.ok, false)
})

test('evaluateContext: degraded=true 照样 FAIL', () => {
  const ctx = okContext(5)
  ctx.data.status.degraded = true
  const { checks } = evaluateContext(ctx)
  const degraded = checks.find((item) => item.name === '没有被标降级')
  assert.equal(degraded.ok, false)
})

test('evaluateContext: context 调用失败 → 每项都 FAIL 且不抛', () => {
  const { checks, warnings } = evaluateContext({ ok: false, error: { error: { code: 'E_TIMEOUT', message: '慢' } } })
  assert.equal(checks.length, 4)
  assert.ok(checks.every((item) => !item.ok))
  assert.equal(warnings.length, 1, '失败时证据缺失也只给软提示')
})
