/**
 * verify-all.mjs —— 一条命令跑完三层验证，把「agent 自己跑、自己看结果」变成默认动作。
 *
 * 三层：单元测试（npm test）→ 真桥体检（verify-bridge）→ 检索趋势（probe --no-save）。
 * 前两层证明「没坏」，第三层证明「没悄悄变差」。
 *
 * 验证查询词不硬编码：从人工确认的 tests/local/ab_baseline.json 取第一个词。
 * 换库时基线跟着换，不会拿咖啡词去问中文库然后误报引擎挂了。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function baselineQuery() {
  const file = path.join(ROOT, 'tests/local/ab_baseline.json')
  if (!existsSync(file)) return undefined
  try {
    const queries = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return Object.keys(queries)[0] || undefined
  } catch {
    return undefined
  }
}

function configuredRoot() {
  const file = path.join(ROOT, 'wiki-notes.config.json')
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')).root || undefined
  } catch {
    return undefined
  }
}

export function buildPlan({ bridgeQuery, wikiRoot } = {}) {
  const query = bridgeQuery ?? baselineQuery()
  const root = wikiRoot ?? configuredRoot()
  const bridgeArgs = ['tools/verify-bridge.mjs', '--json']
  if (query) bridgeArgs.push('--query', query)
  const probeArgs = ['tools/probe.mjs', '--no-save']
  if (root) probeArgs.push('--root', root)
  return [
    { name: '单元测试', command: 'npm', args: ['test'] },
    { name: '真桥体检', command: 'node', args: bridgeArgs },
    { name: '检索趋势', command: 'node', args: probeArgs },
  ]
}

export function summarize(results) {
  const failures = results.filter((r) => r.exitCode !== 0).map((r) => r.name)
  return {
    ok: failures.length === 0,
    passed: results.length - failures.length,
    failed: failures.length,
    failures,
  }
}

function isMain() {
  try {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
  } catch {
    return false
  }
}

if (isMain()) {
  const plan = buildPlan()
  const results = []
  for (const step of plan) {
    process.stdout.write(`\n▶ ${step.name}: ${step.command} ${step.args.join(' ')}\n`)
    const cmd = step.command === 'node' ? process.execPath : step.command
    const r = spawnSync(cmd, step.args, {
      cwd: ROOT,
      stdio: 'inherit',
      // Windows 上 npm 是 npm.cmd，必须走 shell；node 脚本直接起，避免中文参数被 shell 改写。
      shell: step.command === 'npm',
    })
    const exitCode = r.status ?? 1
    if (r.error) process.stderr.write(`  [启动失败] ${r.error.message}\n`)
    results.push({ name: step.name, exitCode })
  }
  const summary = summarize(results)
  const line = `自检：${summary.passed}/${results.length} 通过`
  console.log('\n' + '='.repeat(60))
  console.log(line + (summary.ok ? ' ✓' : ` ✗ 失败：${summary.failures.join('、')}`))
  process.exit(summary.ok ? 0 : 1)
}
