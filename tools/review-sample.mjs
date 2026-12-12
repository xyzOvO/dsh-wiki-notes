/**
 * review-sample.mjs —— 抽样收敛：把两本账本抽成人能扫的清单。
 *
 * 对应一条工作纪律：**不逐条 review 每个调用，只抽样看结果**。
 * 偶发错误放过；同一「异常类型 + 查询/上下文」在同一批样本里出现两次以上，
 * 才标成「复发」—— 复发的才是该回到代码库/lint 那两层去修的信号。
 *
 * 只读，不回写账本，不改任何规则。回写仍由人按开发约定里的五层阶梯决定。
 * 导出纯函数 buildReview / formatReview 供测试；直接执行时读插件根的两本账本。
 */
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_LIMIT = 50
// 与 lib/governance.js readPairs 的上限保持一致，别一个 500 一个 200。
const MAX_LIMIT = 200

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const raw = arg.slice(2)
    const eq = raw.indexOf('=')
    const key = eq === -1 ? raw : raw.slice(0, eq)
    if (eq !== -1) { out[key] = raw.slice(eq + 1); continue }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) { out[key] = next; i += 1 } else { out[key] = true }
  }
  return out
}

/** 命令行值回退：--calls 不给值会置 true，直接 path.resolve(ROOT,true) 会抛 TypeError。 */
function strArg(value, fallback) {
  return typeof value === 'string' && value !== '' ? value : fallback
}
function numArg(value, fallback) {
  if (typeof value === 'boolean' || value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

/** 读 JSONL；坏行不静默丢，返回计数让人看见。 */
function readJsonl(file) {
  if (!file || !existsSync(file)) return { rows: [], bad: 0 }
  let bad = 0
  const rows = readFileSync(file, 'utf8').split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try { return JSON.parse(line) } catch { bad += 1; return null }
    })
    .filter((row) => row && typeof row === 'object')
  return { rows, bad }
}

/** 从一批调用里挑出值得人看的异常；正常命中不占版面。 */
function classifyCall(row) {
  const out = []
  const status = typeof row.status === 'string' ? row.status : ''
  const hits = row.hits
  if (status === 'degraded') {
    out.push({ kind: 'degraded_as_ok', severity: 'high', query: row.query ?? '', status, hits,
      why: '引擎降级却记为成功，最容易把「库里没这主题」误判成「引擎坏了」' })
  }
  if (status === 'no_match' || (typeof hits === 'number' && hits === 0)) {
    out.push({ kind: 'zero_hit', severity: 'medium', query: row.query ?? '', status, hits,
      why: '零命中：查不出是该改查询词还是该补库内容' })
  }
  if (typeof row.fallback === 'string' && row.fallback !== '') {
    out.push({ kind: 'fallback_used', severity: 'low', query: row.query ?? '', fallback: row.fallback,
      why: `走了兜底层 ${row.fallback}，检索质量值得扫一眼` })
  }
  const warnings = Number(row.warnings)
  if (Number.isFinite(warnings) && warnings > 0) {
    out.push({ kind: 'warnings_raised', severity: 'low', query: row.query ?? '', warnings,
      why: `${warnings} 条告警伴随这次调用` })
  }
  return out
}

/** 配对账本里的违规族与未收敛。 */
function classifyPair(pair) {
  const out = []
  for (const round of Array.isArray(pair.verify_rounds) ? pair.verify_rounds : []) {
    const types = Array.isArray(round.violation_types) ? round.violation_types : []
    if (round.status === 'violations_found' || types.length > 0) {
      out.push({ kind: 'verify_violation', severity: 'high', context: pair.context_id,
        violation_types: types, status: round.status,
        why: '核验发现违规族：回答越过了证据允许的边界' })
    }
  }
  if (pair.converged === false) {
    out.push({ kind: 'verify_unconverged', severity: 'medium', context: pair.context_id,
      why: '核验链未收敛，仍带着违规收尾' })
  }
  return out
}

function targetOf(f) {
  if (typeof f.query === 'string' && f.query !== '') return f.query
  if (typeof f.context === 'string' && f.context !== '') return f.context
  return ''
}

/**
 * 纯函数：给两本账本的行，返回抽样清单。
 * { calls, pairs, limit, badCalls } → { sampled, findings, byKind, frequent, recurring, verdict }
 */
export function buildReview({ calls = [], pairs = [], limit = DEFAULT_LIMIT, badCalls = 0 } = {}) {
  const n = numArg(limit, DEFAULT_LIMIT) <= 0 ? DEFAULT_LIMIT : Math.min(MAX_LIMIT, numArg(limit, DEFAULT_LIMIT))
  const sampledCalls = calls.slice(-n)
  const sampledPairs = pairs.slice(0, n)
  const findings = [
    ...sampledCalls.flatMap(classifyCall),
    ...sampledPairs.flatMap(classifyPair),
  ]

  // byKind 是「频度」视图：同类异常出现几次（不同查询也算）。
  const byKind = {}
  // byTarget 是「复发」视图：同一个查询/上下文的同一类异常重复出现才算真复发。
  const byTarget = {}
  for (const f of findings) {
    const target = targetOf(f)
    if (!byKind[f.kind]) byKind[f.kind] = { count: 0, severity: f.severity, examples: [], targets: new Set() }
    byKind[f.kind].count += 1
    byKind[f.kind].targets.add(target)
    if (byKind[f.kind].examples.length < 3 && target !== '') byKind[f.kind].examples.push(target)

    const key = `${f.kind}\u0000${target}`
    if (!byTarget[key]) byTarget[key] = { kind: f.kind, severity: f.severity, target, count: 0 }
    byTarget[key].count += 1
  }
  // 频度：同类 ≥2 但都落在不同目标上 —— 值得看，但不是「同一个问题反复犯」。
  const frequent = Object.entries(byKind)
    .filter(([, info]) => info.count >= 2 && info.targets.size >= 2)
    .map(([kind, info]) => ({ kind, count: info.count, distinctTargets: info.targets.size, severity: info.severity }))
    .sort((a, b) => b.count - a.count)

  // 同一 kind + 同一目标出现两次以上 = 复发 = 该回写环境的信号；偶放过。
  const recurring = Object.values(byTarget)
    .filter((info) => info.count >= 2 && info.target !== '')
    .map((info) => ({ kind: info.kind, target: info.target, count: info.count, severity: info.severity }))
    .sort((a, b) => b.count - a.count)

  const total = sampledCalls.length + sampledPairs.length
  const badNote = Number(badCalls) > 0 ? `（另有 ${badCalls} 行坏 JSON 已跳过）` : ''
  const verdict = recurring.length > 0
    ? `抽查 ${total} 条${badNote}：发现复发 ${recurring.map((r) => `${r.kind}「${r.target}」×${r.count}`).join('、')} —— 这些该回到代码库/lint 层去修。`
    : (frequent.length > 0
      ? `抽查 ${total} 条${badNote}：有 ${frequent.map((f) => `${f.kind}×${f.count}(${f.distinctTargets} 个不同目标)`).join('、')} 的高频异常，但同一问题未复发，暂放过。`
      : (findings.length > 0
        ? `抽查 ${total} 条${badNote}：有 ${findings.length} 处偶发异常，未发现复发，放过。`
        : `抽查 ${total} 条${badNote}：未发现异常。`))
  const sampled = total
  return { sampled, badCalls, findings, byKind, frequent, recurring, verdict }
}

/** 把清单渲染成人能扫的文本。 */
export function formatReview(review, { callsFile, govFile } = {}) {
  const lines = [
    '# 抽样质检报告',
    '',
    `调用账本：${callsFile ?? '（未提供）'}`,
    `治理账本：${govFile ?? '（未提供）'}`,
    `抽查条数：${review.sampled}`,
    '',
  ]
  if (Number(review.badCalls) > 0) {
    lines.push(`> 调用账本有 ${review.badCalls} 行坏 JSON 已跳过，未计入上面的统计。`)
    lines.push('')
  }
  lines.push(review.verdict, '')
  if (review.findings.length > 0) {
    lines.push('## 异常明细')
    lines.push('')
    for (const f of review.findings) {
      const target = targetOf(f)
      const head = `- [${f.severity}] ${f.kind}`
      lines.push(target !== '' ? `${head} · ${target} · ${f.why}` : `${head} · ${f.why}`)
    }
    lines.push('')
  }
  if (review.recurring.length > 0) {
    lines.push('## 复发（同一问题重复出现，优先回写环境）')
    lines.push('')
    for (const r of review.recurring) {
      lines.push(`- ${r.kind}「${r.target}」×${r.count}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

// 直接执行：读插件根的两本账本
const isDirect = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (isDirect) {
  const args = parseArgs(process.argv.slice(2))
  const callsFile = path.resolve(ROOT, strArg(args.calls, 'calls.jsonl'))
  const govFile = path.resolve(ROOT, strArg(args.gov, 'governance.jsonl'))
  const limit = numArg(args.limit, DEFAULT_LIMIT)
  // 治理账本经 governance 的配对视图读；这里只做抽样，直接用 createGovernance。
  let pairs = []
  try {
    const { createGovernance } = await import('../lib/governance.js')
    const gov = createGovernance({ file: govFile })
    pairs = gov.readPairs({ limit })
  } catch (error) {
    console.error(`治理账本读取失败（跳过治理部分）：${error?.message ?? error}`)
  }
  const { rows, bad } = readJsonl(callsFile)
  const review = buildReview({ calls: rows, pairs, limit, badCalls: bad })
  console.log(formatReview(review, { callsFile, govFile }))
}
