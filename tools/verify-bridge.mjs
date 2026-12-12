/**
 * verify-bridge.mjs —— 真跑一次 Python 桥，看两个引擎是不是都活着。
 *
 * 为什么需要它：`npm test` 里的 bridge 测试全用「假 python」（拿 node 冒充），
 * 证明的是「通路坏了会报哪个码」，证明不了「真管线跑起来时两个引擎都在」。
 * 2026-11-17 就是靠它发现真管线的 `wiki_recall` 引擎一直是死的：
 * Python 那边回头调 `node bin/cli.mjs search`，插件没给 `WIKI_PLUGIN_DIR`，
 * cwd 落到工具目录、`bin/cli.mjs` 不存在，stdout 空 → `json.loads('')` 抛
 * 「Expecting value: line 1 column 1 (char 0)」，于是每次 context 都挂
 * `degraded:true / degraded_sources:["wiki_recall"]`。
 *
 * 所以这里量的是「降级标记」和「引擎状态」，不是「有没有返回内容」——
 * 返回内容少可能只是库里没写，引擎死掉才是 bug。
 * 因此「带回证据」是软提示（warning），不进 PASS/FAIL：异库、空库、冷库
 * 查不到内容是正常现象，把它当硬门禁会误报 FAIL。
 *
 * 查询词不写死任何主题（早先写死咖啡主题词，异库必然查不到）：
 *   1) --query "..."       显式指定，最高优先
 *   2) bridge.verifyQuery  仓库配置里为该库指定的探针词
 *   3) ''                  不预置探针，交给引擎返回全库概览
 *
 * 用法：
 *   node tools/verify-bridge.mjs                 # 用仓库里的 wiki-notes.config.json
 *   node tools/verify-bridge.mjs --query "..."   # 换一条查询
 *   node tools/verify-bridge.mjs --json          # 只要机器可读的结论
 *
 * 注意：默认不传 WIKI_OBSERVE_LOG，所以这次调用不会往治理账本里写任何东西
 * （context 会落一条 pending 事件）。要连观察一起验就加 --observe-log。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { runBridge, isObserveResult } from '../lib/bridge.js'

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function argOf(name, fallback) {
  const argv = process.argv.slice(2)
  const at = argv.indexOf('--' + name)
  if (at === -1) return fallback
  const next = argv[at + 1]
  return next === undefined || next.startsWith('--') ? true : next
}

function readConfig() {
  const file = path.join(pluginRoot, 'wiki-notes.config.json')
  let raw = {}
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error('读不到 wiki-notes.config.json：' + (error?.message ?? error))
  }
  const bridge = raw?.bridge ?? {}
  if (!bridge.python) throw new Error('wiki-notes.config.json 里没有 bridge.python')
  if (!bridge.toolsRoot) throw new Error('wiki-notes.config.json 里没有 bridge.toolsRoot')
  return {
    bridge,
    verifyQuery: typeof raw?.verifyQuery === 'string' ? raw.verifyQuery : '',
  }
}

/** 查询词来源，方便测试和 JSON 输出自证：不藏魔数。 */
export function resolveQuery({ cli, config }) {
  if (typeof cli === 'string' && cli !== '') return { query: cli, source: 'cli' }
  if (typeof config === 'string' && config !== '') return { query: config, source: 'config' }
  return { query: '', source: 'none' }
}

/**
 * 纯函数：把一次 context 结果判成 checks + warnings。
 * 只判引擎存活 / 降级标记；证据条数只作软提示，不进 failed。
 * @param {{ok:boolean, ms?:number, data?:object, error?:object}} context
 */
export function evaluateContext(context) {
  const checks = []
  const warnings = []
  const check = (name, ok, detail) => checks.push({ name, ok: ok === true, detail: detail ?? '' })

  check(
    'context 调用成功',
    context?.ok === true,
    context?.ok
      ? String(context.ms ?? '') + 'ms'
      : (context?.error?.error?.code ?? '') + ' ' + (context?.error?.error?.message ?? ''),
  )

  const data = context?.ok ? (context.data ?? {}) : {}
  const engines = data.engines ?? {}
  check('engines.search 活着', engines?.search?.status === 'ok',
    engines?.search ? JSON.stringify(engines.search) : '没有 engines')
  check(
    'engines.wiki_recall 活着（这条挂了就是 WIKI_PLUGIN_DIR 没传）',
    engines?.wiki_recall?.status === 'ok',
    engines?.wiki_recall ? JSON.stringify(engines.wiki_recall) : '没有 engines.wiki_recall',
  )
  check(
    '没有被标降级',
    data?.status?.degraded === false,
    'degraded=' + String(data?.status?.degraded) + ' sources=' + JSON.stringify(data?.status?.degraded_sources ?? []),
  )

  // 软提示：证据条数取决于库里有没有写这个主题，与引擎是否存活无关。
  const evidenceCount = Array.isArray(data.evidence) ? data.evidence.length : 0
  if (evidenceCount === 0) {
    warnings.push({
      name: '带回证据（软提示，不计 PASS/FAIL）',
      detail: '0 条；异库/空库查不到内容是正常的，引擎状态正常即算通过',
    })
  } else {
    check('带回了证据', true, String(evidenceCount) + ' 条')
  }

  return { checks, warnings }
}

const asJson = argOf('json', false) === true
const withObserveLog = argOf('observe-log', false) === true
const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isMain) {
  const config = readConfig()
  const { bridge, verifyQuery } = config
  const { query, source: querySource } = resolveQuery({
    cli: argOf('query', ''),
    config: verifyQuery,
  })
  const env = { WIKI_PLUGIN_DIR: pluginRoot }
  if (withObserveLog && bridge.observeLog) env.WIKI_OBSERVE_LOG = bridge.observeLog

  const checks = []
  const context = await runBridge({
    command: 'context',
    payload: { query, engine: 'both' },
    python: bridge.python,
    toolsRoot: bridge.toolsRoot,
    timeoutMs: bridge.timeoutMs ?? 120000,
    env,
    pluginVersion: 'verify-bridge',
  })

  const contextResult = evaluateContext(context)
  checks.push(...contextResult.checks)

  // observe 只读，不会污染账本；顺带验证 isObserveResult 这道闸门还认得真返回值。
  const observe = await runBridge({
    command: 'observe',
    payload: { days: 7 },
    python: bridge.python,
    toolsRoot: bridge.toolsRoot,
    timeoutMs: bridge.timeoutMs ?? 120000,
    env,
    pluginVersion: 'verify-bridge',
  })
  const observeOk = observe.ok === true
  checks.push({
    name: 'observe 调用成功',
    ok: observeOk,
    detail: observeOk ? String(observe.ms ?? '') + 'ms' : (observe.error?.error?.code ?? ''),
  })
  const isObserve = isObserveResult(observe.data) === true
  checks.push({
    name: 'observe 回的是观察统计（isObserveResult 认）',
    ok: isObserve,
    detail: isObserve ? '' : JSON.stringify(observe.data)?.slice(0, 160) ?? '',
  })

  const passed = checks.filter((item) => item.ok).length
  const failed = checks.length - passed

  if (asJson) {
    console.log(JSON.stringify({
      query,
      query_source: querySource,
      env: Object.keys(env),
      passed,
      failed,
      checks,
      warnings: contextResult.warnings,
    }, null, 2))
  } else {
    console.log('[verify-bridge] 查询：' + (query === '' ? '（未指定，交给引擎返回全库概览）' : query) + '  来源：' + querySource)
    console.log('[verify-bridge] 插件目录：' + pluginRoot)
    console.log('[verify-bridge] 传给桥的 env：' + Object.keys(env).join(', '))
    for (const item of checks) {
      console.log((item.ok ? '  PASS ' : '  FAIL ') + item.name + (item.detail === '' ? '' : '  (' + item.detail + ')'))
    }
    for (const warning of contextResult.warnings) {
      console.log('  WARN ' + warning.name + (warning.detail === '' ? '' : '  (' + warning.detail + ')'))
    }
    console.log('[verify-bridge] ' + passed + '/' + checks.length + ' 通过' + (failed === 0 ? '' : '，' + failed + ' 项失败'))
  }

  process.exit(failed === 0 ? 0 : 1)
}
