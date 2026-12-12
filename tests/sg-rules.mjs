import './support/quiet-ledger.mjs'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const ruleFile = 'sg-rules/no-hardcoded-verify-fixture.yml'

let passed = 0
function ok(name, fn) {
  fn()
  passed += 1
  console.log(`  ✓ ${name}`)
}

ok('仓库自带 ast-grep 规则文件（跟仓库走，不依赖本机全局）', () => {
  assert.equal(existsSync(join(root, ruleFile)), true, `缺 ${ruleFile}`)
})

ok('规则含 id / language / severity / rule 四要素', () => {
  const text = readFileSync(join(root, ruleFile), 'utf8')
  for (const field of ['id:', 'language:', 'severity:', 'rule:']) {
    assert.ok(text.includes(field), `${ruleFile} 缺 ${field}`)
  }
})

ok('规则抓住那串害人误报的咖啡查询词（字符串 regex 匹配）', () => {
  const text = readFileSync(join(root, ruleFile), 'utf8')
  assert.ok(/萃取率|研磨度/.test(text), '没把旧的硬编码查询词写进规则')
  assert.ok(/kind:\s*string/.test(text), '没限定 string 节点（否则多 AST 节点会被拒）')
})

ok('规则带 files 限定，只扫 tools/verify-*.mjs，不误报 tests 的 demo 断言', () => {
  const text = readFileSync(join(root, ruleFile), 'utf8')
  assert.match(text, /files:/, '规则缺 files 限定，会扫全项目误报 demo 断言')
  assert.match(text, /tools\/verify-\*\.mjs/, 'files 没限定到 tools/verify-*.mjs')
})

ok('sgconfig.yml 用 ruleDirs 把整个 sg-rules 目录纳入扫描', () => {
  const text = readFileSync(join(root, 'sgconfig.yml'), 'utf8')
  assert.ok(/ruleDirs:/.test(text), 'sgconfig.yml 缺 ruleDirs')
  assert.ok(/sg-rules/.test(text), 'ruleDirs 没指向 sg-rules')
})

// 真跑 ast-grep：光做 YAML 文本断言，YAML 结构写错也能过。本机有 ast-grep 就真扫一遍，
// 用临时 fixture 证明规则语义（抓 verify-*、放过 tests/examples.mjs）；没有则跳过，保持零外部依赖可移植。
function astGrepAvailable() {
  const r = spawnSync('ast-grep', ['--version'], { encoding: 'utf8' })
  return r.status === 0
}

if (astGrepAvailable()) {
  const fixture = join(root, 'tools', 'verify-sgtest-fixture.mjs')
  try {
    writeFileSync(fixture, "const q = '萃取率 研磨度'\n", 'utf8')
    const r = spawnSync('ast-grep', ['scan', '--config', 'sgconfig.yml'], {
      cwd: root, encoding: 'utf8',
    })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    assert.doesNotMatch(out, /\berror\b|invalid|failed to parse/i, `ast-grep 报了解析/配置错误：${out}`)
    assert.match(out, /verify-sgtest-fixture\.mjs/, `规则没抓到 tools/verify-*.mjs 的硬编码词：${out}`)
    assert.doesNotMatch(out, /tests[\\/]examples\.mjs/, `规则误报了 tests/examples.mjs 的 demo 断言：${out}`)
    passed += 1
    console.log('  ✓ 真跑 ast-grep：抓到 verify fixture、放过了 tests/examples.mjs')
  } finally {
    if (existsSync(fixture)) unlinkSync(fixture)
  }
} else {
  console.log('  ⊘ 真跑 ast-grep 跳过（本机无 ast-grep，靠上面的文本断言兜底）')
}

console.log(`\n${passed} passed`)
