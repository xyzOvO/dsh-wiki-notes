import './support/quiet-ledger.mjs'
import assert from 'node:assert/strict'
import { buildPlan, summarize } from '../tools/verify-all.mjs'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`  ✓ ${name}`)
}

ok('buildPlan 返回三步验证：单测 / 真桥 / 趋势', () => {
  const plan = buildPlan()
  assert.equal(plan.length, 3)
  assert.deepEqual(plan.map((s) => s.name), ['单元测试', '真桥体检', '检索趋势'])
  assert.match(plan[0].command + ' ' + plan[0].args.join(' '), /npm test/)
  assert.match(plan[1].command + ' ' + plan[1].args.join(' '), /verify-bridge/)
  assert.match(plan[2].command + ' ' + plan[2].args.join(' '), /probe.*--no-save/)
})

ok('buildPlan 给真桥步骤带上 --json（输出可机读，failure 判定有依据）', () => {
  const bridge = buildPlan()[1]
  assert.ok(bridge.args.includes('--json'), 'verify-bridge 步骤缺 --json')
})

ok('buildPlan 给趋势步骤带上库路径（probe 不从配置读 root）', () => {
  const plan = buildPlan({ wikiRoot: 'D:/fake/wiki' })
  const probe = plan[2]
  const at = probe.args.indexOf('--root')
  assert.ok(at !== -1, 'probe 步骤缺 --root')
  assert.equal(probe.args[at + 1], 'D:/fake/wiki')
})

ok('buildPlan 将 bridgeQuery 透传给真桥步骤', () => {
  const bridge = buildPlan({ bridgeQuery: '测试查询词' })[1]
  const at = bridge.args.indexOf('--query')
  assert.ok(at !== -1, 'verify-bridge 步骤缺 --query')
  assert.equal(bridge.args[at + 1], '测试查询词')
})

ok('summarize 全绿：ok=true，计数正确、失败列表为空', () => {
  const r = summarize([
    { name: '单测', exitCode: 0 },
    { name: '真桥', exitCode: 0 },
  ])
  assert.equal(r.ok, true)
  assert.equal(r.passed, 2)
  assert.equal(r.failed, 0)
  assert.deepEqual(r.failures, [])
})

ok('summarize 有红：ok=false，按顺序列出失败步骤名', () => {
  const r = summarize([
    { name: '单测', exitCode: 0 },
    { name: '真桥', exitCode: 3 },
    { name: '趋势', exitCode: 1 },
  ])
  assert.equal(r.ok, false)
  assert.equal(r.passed, 1)
  assert.equal(r.failed, 2)
  assert.deepEqual(r.failures, ['真桥', '趋势'])
})

ok('summarize 把启动失败（exitCode=null）算红', () => {
  const r = summarize([{ name: '真桥', exitCode: null }])
  assert.equal(r.ok, false)
  assert.deepEqual(r.failures, ['真桥'])
})

console.log(`\n${passed} passed`)
