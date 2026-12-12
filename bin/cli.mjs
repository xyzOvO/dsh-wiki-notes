#!/usr/bin/env node
/**
 * cli.mjs —— 本地验证用：不开 DSH 也能看见工具会返回什么。
 *
 *   node bin/cli.mjs search "上下文 预算"
 *   node bin/cli.mjs search "记忆 系统" --limit 3
 *   node bin/cli.mjs page 上下文
 *   node bin/cli.mjs list --type 资料
 *   node bin/cli.mjs overview
 *   node bin/cli.mjs bench          # 批量跑一组查询，看耗时与命中
 */

import { fileURLToPath } from 'node:url'

import { loadCorpus } from '../lib/corpus.js'
import { run } from '../lib/engine.js'
import { resolveWikiRoot, readRawRootConfig } from '../lib/config.js'

const argv = process.argv.slice(2)
const command = argv[0] ?? 'search'
const rest = argv.slice(1)

const flags = {}
const positional = []
// 两种写法都收：`--limit=3` 和 `--limit 3`。
// 只认等号那版曾让 `--limit 3` 变成 flags.limit === true，Number(true) === 1，
// 于是「要 3 条」安静地只返回 1 条；`--root 路径` 同样被整个忽略，实际读的还是默认库。
for (let i = 0; i < rest.length; i += 1) {
  const item = rest[i]
  if (!item.startsWith('--')) {
    positional.push(item)
    continue
  }
  const eq = item.indexOf('=')
  if (eq !== -1) {
    flags[item.slice(2, eq)] = item.slice(eq + 1)
    continue
  }
  const next = rest[i + 1]
  if (next !== undefined && !next.startsWith('--')) {
    flags[item.slice(2)] = next
    i += 1
  } else {
    flags[item.slice(2)] = true
  }
}

// fileURLToPath 会处理百分号编码（路径里有空格或中文时 pathname 是 %E4%B8%AD 这种）
const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const root = resolveWikiRoot(pluginRoot, flags.root)
// raw 全文层线索：只在提纯层零命中时扫，CLI 默认跟随插件配置；显式 `--raw-root` 覆盖，`--no-raw` 关掉。
// 不传时读配置意味着 CLI 与 DSH 工具看到同一行为，本地验证才有意义。
const rawRoot = flags['no-raw'] ? '' : (typeof flags['raw-root'] === 'string'
  ? flags['raw-root']
  : readRawRootConfig(pluginRoot))

function fmtNumber(value) {
  return value === null || value === undefined ? '-' : String(value)
}

async function main() {
  const t0 = Date.now()
  const corpus = await loadCorpus(root)
  const loadMs = Date.now() - t0
  process.stderr.write(`[扫描] ${corpus.stats.pages} 页 / 其中资料页 ${corpus.stats.resources} 个 / ${corpus.stats.brokenPages} 页有断链 / ${loadMs}ms / root=${root}\n`)

  if (command === 'bench') {
    const queries = ['上下文 工程', '记忆 系统', '检索 增强', '微调', '证据 分级', '窗口']
    for (const query of queries) {
      const started = Date.now()
      const result = run(corpus, { mode: 'search', query, limit: 3, rawRoot })
      const names = result.hits.map((hit) => `${hit.name}(${hit.score})`).join('、')
      console.log(`${query.padEnd(14, ' ')} ${String(Date.now() - started).padStart(3)}ms  ${result.hits.length} 命中  ${names}`)
    }
    return
  }

  const started = Date.now()
  const result = run(corpus, { mode: command, query: positional[0], name: positional[0], type: flags.type, tags: flags.tags, status: flags.status, section: flags.section, limit: flags.limit, pageChars: flags.chars, rawRoot })
  const queryMs = Date.now() - started
  process.stderr.write(`[查询] ${queryMs}ms\n`)
  console.log(JSON.stringify(result, null, 2))
  // 参数写错（非法 mode / 空 query / 缺 name）必须让调用方看见非零退出码。
  // 以前只输出 invalid_input JSON 却 exit 0，脚本和门禁会把「参数错」当成成功。
  if (result && result.status === 'invalid_input') process.exitCode = 1
}

main().catch((error) => {
  console.error(`失败：${String(error && error.stack || error)}`)
  process.exitCode = 1
})
