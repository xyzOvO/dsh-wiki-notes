/**
 * api.mjs —— 设置页那几个 HTTP 路由的行为。
 *
 * 钉的是「配置被静默清掉」这一类：
 *   - /save 收到坏 JSON 或缺 root 时，不许把配置文件里的 root 删掉（曾经回 200 删掉）；
 *   - /prompt、/topics 只带一部分字段时，没提到的字段必须保持原值。
 * 「清空配置」这条路径仍然保留，但必须是显式传空字符串，不能靠缺字段撞上去。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { EventEmitter } from 'node:events'

const configFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'wiki-notes-api-cfg-')), 'wiki-notes.config.json')
process.env.DSH_WIKI_CONFIG = configFile
// 账本也指到临时目录：测试不许往插件目录里写调用记录
const callsProbe = path.join(path.dirname(configFile), 'calls.jsonl')
process.env.DSH_WIKI_CALLS_LOG = callsProbe
// 治理观察账本也指到临时目录：测试不许往插件目录里写事件
const governanceProbe = path.join(path.dirname(configFile), 'governance.jsonl')
process.env.DSH_WIKI_GOVERNANCE_LOG = governanceProbe

// 临时库：至少一页，否则 /save 的「先试扫再落盘」会拒绝保存
const wiki = mkdtempSync(path.join(os.tmpdir(), 'wiki-notes-api-wiki-'))
mkdirSync(path.join(wiki, '概念-concepts'), { recursive: true })
writeFileSync(
  path.join(wiki, '概念-concepts', '测试页.md'),
  ['---', '类型: 概念', '状态: 已提纯', '标签: [测试]', '更新: 2026-01-01', '---', '', '# 测试页', '', '正文。', ''].join('\n'),
  'utf8',
)

let failed = 0
let total = 0
function check(name, ok, detail = '') {
  total += 1
  if (ok) return
  failed += 1
  process.stderr.write(`  ✗ ${name}${detail ? ` — ${detail}` : ''}\n`)
}

let handler = null
const ctx = {
  logger: { info() {}, warn() {} },
  on() {},
  webServer: { register: (definition) => { handler = definition.handler; return () => {} } },
  tools: { register: () => () => {} },
}

const { apply } = await import('../lib/index.js')
apply(ctx, { root: wiki })

if (handler === null) throw new Error('没有捕获到 API handler')

/** 造一个最小 req/res，走一遍真正的 handler。 */
function call(method, route, rawBody, headers = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = `/api/wiki-notes${route}`
  req.headers = headers
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(key, value) { this.headers[key.toLowerCase()] = String(value) },
    end(body) { this.body = body },
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`超时：${method} ${route}`)), 20000)
    res.end = (body) => {
      clearTimeout(timer)
      res.body = body
      let json = null
      try { json = JSON.parse(body) } catch { /* 不是 JSON 就算了 */ }
      resolve({ status: res.statusCode, json, headers: res.headers })
    }
    handler(req, res).catch(reject)
    if (rawBody !== undefined) req.emit('data', Buffer.from(rawBody, 'utf8'))
    req.emit('end')
  })
}

const readCfg = () => JSON.parse(readFileSync(configFile, 'utf8'))
const lastCallFromProbe = () => {
  if (!existsSync(callsProbe)) return null
  const lines = readFileSync(callsProbe, 'utf8').split('\n').filter(Boolean)
  if (lines.length === 0) return null
  try { return JSON.parse(lines.at(-1)) } catch { return null }
}

// 0. 先把库路径保存进去（正常路径）
const saved = await call('POST', '/save', JSON.stringify({ root: wiki }))
check('/save 正常路径回 200', saved.status === 200, String(saved.status))
check('/save 正常路径写进配置', readCfg().root === wiki, readCfg().root)

// 1. 坏 JSON：不许删 root，要回 400
const broken = await call('POST', '/save', '{"root": "C:\\坏掉了')
check('坏 JSON 回 400', broken.status === 400, JSON.stringify(broken.json))
check('坏 JSON 不动配置', readCfg().root === wiki, String(readCfg().root))

// 2. 合法 JSON 但没带 root：同样 400，不许当成「清空」
const missing = await call('POST', '/save', '{}')
check('缺 root 字段回 400', missing.status === 400, JSON.stringify(missing.json))
check('缺 root 字段不动配置', readCfg().root === wiki, String(readCfg().root))

// 3. 显式空串才是「清掉配置」，这条路必须还在
const cleared = await call('POST', '/save', JSON.stringify({ root: '' }))
check('显式空串回 200', cleared.status === 200, String(cleared.status))
check('显式空串清掉 root', readCfg().root === undefined, JSON.stringify(readCfg()))

// 4. /prompt 只带 enabled：override / extra 必须保住
await call('POST', '/save', JSON.stringify({ root: wiki }))
await call('POST', '/prompt', JSON.stringify({ enabled: true, override: '', extra: '保住这句' }))
const promptPartial = await call('POST', '/prompt', JSON.stringify({ enabled: false }))
check('/prompt 部分字段回 200', promptPartial.status === 200, String(promptPartial.status))
check('/prompt 只改 enabled 时 extra 还在', readCfg().prompt.extra === '保住这句', JSON.stringify(readCfg().prompt))
check('/prompt enabled 确实改了', readCfg().prompt.enabled === false, JSON.stringify(readCfg().prompt))

// 5. /prompt 坏 JSON：400 且不动配置
const promptBroken = await call('POST', '/prompt', '{"enabled":')
check('/prompt 坏 JSON 回 400', promptBroken.status === 400, String(promptBroken.status))
check('/prompt 坏 JSON 不动配置', readCfg().prompt.extra === '保住这句', JSON.stringify(readCfg().prompt))

// 6. /topics 只带 minCount：stopwords 必须保住
await call('POST', '/topics', JSON.stringify({ minCount: 1, stopwords: false }))
const topicPartial = await call('POST', '/topics', JSON.stringify({ minCount: 3 }))
check('/topics 部分字段回 200', topicPartial.status === 200, String(topicPartial.status))
const topics = readCfg().topics
check('/topics 只改 minCount 时 stopwords 还在', topics.stopwords === false, JSON.stringify(topics))
check('/topics minCount 生效', topics.minCount === 3, JSON.stringify(topics))

// 7. /topics 坏 JSON：400 且不动配置
const topicBroken = await call('POST', '/topics', 'nope')
check('/topics 坏 JSON 回 400', topicBroken.status === 400, String(topicBroken.status))
check('/topics 坏 JSON 不动配置', readCfg().topics.minCount === 3, JSON.stringify(readCfg().topics))

// 7. 跨源写配置：外站 Origin 一律 403，且配置一动不动
const snapshot = JSON.stringify(readCfg())
const crossOrigin = await call('POST', '/save', JSON.stringify({ root: wiki }), { origin: 'https://evil.example.com' })
check('跨源 POST 回 403', crossOrigin.status === 403, String(crossOrigin.status))
check('跨源 POST 不动配置', JSON.stringify(readCfg()) === snapshot)

// 本机页面照常放行（设置页就是从这个源发出来的）
const localOrigin = await call('POST', '/save', JSON.stringify({ root: wiki }), { origin: 'http://127.0.0.1:57808' })
check('本机 Origin 放行', localOrigin.status === 200, String(localOrigin.status))

// 沙箱 iframe / file:// 发的是字符串 'null'：放行，否则用户自己的保存按钮会被挡掉
const opaque = await call('POST', '/save', JSON.stringify({ root: wiki }), { origin: 'null' })
check('不透明来源 Origin: null 放行', opaque.status === 200, String(opaque.status))

// 8. 超大请求体：回 413 说清楚，而不是把连接直接掐掉
const beforeHuge = JSON.stringify(readCfg())
const huge = await call('POST', '/save', 'x'.repeat(70 * 1024))
check('超大 body 回 413', huge.status === 413, String(huge.status))
check('超大 body 不动配置', JSON.stringify(readCfg()) === beforeHuge)

// 9. /search：面板用的只读查询。必须和模型走同一个 run()，explain 只在服务端打开
const found = await call('GET', `/search?q=${encodeURIComponent('测试')}`)
check('/search 回 200', found.status === 200, String(found.status))
check('/search 命中这一页', found.json?.hits?.length === 1, JSON.stringify(found.json?.hits?.length))
check('/search 带命中理由', Array.isArray(found.json?.hits?.[0]?.termHits), JSON.stringify(found.json?.hits?.[0]?.termHits))
check('/search 理由是页名通道', found.json?.hits?.[0]?.termHits?.[0]?.parts?.[0]?.via === 'name',
  JSON.stringify(found.json?.hits?.[0]?.termHits?.[0]))
check('/search 带扫描分母', typeof found.json?.scanned === 'number' && found.json.scanned >= 1, String(found.json?.scanned))
check('/search 带耗时', typeof found.json?.elapsedMs === 'number', String(found.json?.elapsedMs))

const noQuery = await call('GET', '/search')
check('/search 缺 q 回 400', noQuery.status === 400, String(noQuery.status))

const emptyQuery = await call('GET', '/search?q=%20%20')
check('/search 空白 q 回 400', emptyQuery.status === 400, String(emptyQuery.status))

const badLimit = await call('GET', `/search?q=${encodeURIComponent('测试')}&limit=abc`)
check('/search 坏 limit 退回默认而不是报错', badLimit.status === 200 && badLimit.json?.hits?.length === 1, String(badLimit.status))

const hugeLimit = await call('GET', `/search?q=${encodeURIComponent('测试')}&limit=999`)
check('/search limit 超上限不报错', hugeLimit.status === 200 && hugeLimit.json?.hits?.length === 1, String(hugeLimit.status))

const noHit = await call('GET', `/search?q=${encodeURIComponent('这一页里没有的词')}`)
check('/search 无命中时 total=0 且 hits 为空',
  noHit.json?.total === 0 && noHit.json?.hits?.length === 0, JSON.stringify(noHit.json?.total))

// 覆盖诊断：/state 得说清「发现多少、读到多少、漏在哪」，面板才有东西可显示
const state = await call('GET', '/state')
const cov = state.json?.stats ?? {}
check('/state 带 discovered', Number.isInteger(cov.discovered) && cov.discovered > 0, JSON.stringify(cov.discovered))
check('/state 带 sections（可定位到多细）', Number.isInteger(cov.sections) && cov.sections > 0, JSON.stringify(cov.sections))
check('/state 带 bytes', Number.isInteger(cov.bytes) && cov.bytes > 0, JSON.stringify(cov.bytes))
check('/state 带 oversized / unreadable / skipped',
  Number.isInteger(cov.oversized) && Number.isInteger(cov.unreadable) && Number.isInteger(cov.skipped),
  JSON.stringify({ oversized: cov.oversized, unreadable: cov.unreadable, skipped: cov.skipped }))
check('/state 带 newestMtime / scannedAt（ISO 字符串）',
  typeof cov.newestMtime === 'string' && cov.newestMtime !== '' && typeof cov.scannedAt === 'string' && cov.scannedAt !== '',
  JSON.stringify({ newestMtime: cov.newestMtime, scannedAt: cov.scannedAt }))
check('/state 的 discovered = pages + unreadable + skipped',
  cov.discovered === cov.pages + cov.unreadable + cov.skipped, JSON.stringify(cov))
check('/state 带 failuresTotal（覆盖诊断不再读死字段）',
  Number.isInteger(cov.failuresTotal), JSON.stringify(cov.failuresTotal))

// 查询诊断：面板要看每个词在多少页上有分
const diag = await call('GET', `/search?q=${encodeURIComponent('测试 不存在的词')}`)
check('/search 带 termPages（explain 开着）',
  Array.isArray(diag.json?.termPages) && diag.json.termPages.length === 2, JSON.stringify(diag.json?.termPages))
check('/search 的 missedTerms 指出没用上的词',
  JSON.stringify(diag.json?.missedTerms) === JSON.stringify(['不存在的词']), JSON.stringify(diag.json?.missedTerms))
check('/search 的 matchMode 与 orFallback 一致',
  diag.json?.matchMode === (diag.json?.orFallback === true ? 'or' : 'and'), String(diag.json?.matchMode))

// 调用审计：面板手查要留痕，/calls 要读得回，清空与开关要走写闸
const callsEmpty = await call('GET', '/calls')
check('/calls 返回 rows 数组', Array.isArray(callsEmpty.json?.rows), JSON.stringify(callsEmpty.json)?.slice(0, 80))
check('/calls 返回 totals.calls', typeof callsEmpty.json?.totals?.calls === 'number', JSON.stringify(callsEmpty.json?.totals))
check('/calls 返回 enabled 布尔', callsEmpty.json?.enabled === true, String(callsEmpty.json?.enabled))
check('/calls 返回同一个 governance 报表', callsEmpty.json?.governance
  && callsEmpty.json.governance.observe_enabled === true
  && typeof callsEmpty.json.governance.metrics?.required_check_verification_trigger_rate === 'object'
  && typeof callsEmpty.json.governance.metrics?.effective_verify_violation_discovery_rate === 'object'
  && typeof callsEmpty.json.governance.metrics?.observation_coverage === 'object',
JSON.stringify(callsEmpty.json?.governance)?.slice(0, 160))
check('/calls 的 governance 不把断言数量写成 0', callsEmpty.json?.governance?.assertion_measurement?.state === 'unavailable'
  && callsEmpty.json.governance.assertion_measurement.assertion_count === null,
JSON.stringify(callsEmpty.json?.governance?.assertion_measurement))
check('/calls?days=3 窗口可覆盖', (await call('GET', '/calls?days=3')).json?.governance?.window?.days === 3,
  JSON.stringify((await call('GET', '/calls?days=3')).json?.governance?.window))

// Context↔Verify 链配对：路由要能返回 pairs 数组，并回显 limit
const pairsRoute = await call('GET', '/governance/pairs')
check('/governance/pairs 回 200 且 pairs 是数组', pairsRoute.status === 200 && Array.isArray(pairsRoute.json?.pairs),
  JSON.stringify(pairsRoute.json)?.slice(0, 80))
const pairsLimited = await call('GET', '/governance/pairs?limit=1')
check('/governance/pairs?limit=1 回显 limit 且截断', pairsLimited.json?.limit === 1
  && (pairsLimited.json?.pairs ?? []).length <= 1, JSON.stringify(pairsLimited.json)?.slice(0, 80))
// 回显的 limit 必须与 readPairs 实际采用的上限一致，不能报 1000 却只给 200
const pairsOverLimit = await call('GET', '/governance/pairs?limit=1000')
check('/governance/pairs?limit=1000 回显夹紧到 200', pairsOverLimit.json?.limit === 200,
  JSON.stringify(pairsOverLimit.json)?.slice(0, 80))
check('/governance/pairs?limit=1000 返回条数不超过 200',
  (pairsOverLimit.json?.pairs ?? []).length <= 200,
  String((pairsOverLimit.json?.pairs ?? []).length))
check('/governance/pairs 不泄漏页面路径/引文', (pairsRoute.json?.pairs ?? []).every((p) =>
  JSON.stringify(p).indexOf('.md') === -1 && p.page === undefined && p.quote === undefined),
  JSON.stringify(pairsRoute.json?.pairs)?.slice(0, 80))

// Bridge 成功分支（HTTP/exit=0）也可能吐出错误信封；不许把它当正常结果往下传。
// 用一个「假 Python」脚本让 bridge.js 的 stdout 解析成功分支原样拿到错误信封。
{
  const fakeTools = mkdtempSync(path.join(os.tmpdir(), 'api-bridge-envelope-'))
  writeFileSync(
    path.join(fakeTools, 'wiki_bridge.py'),
    'process.stdin.resume();process.stdout.write(JSON.stringify({ok:false,error:{code:"E_INTERNAL",message:"网关内部错误"}}))',
    'utf8',
  )
  const envelopeConfigFile = path.join(fakeTools, 'wiki-notes.config.json')
  writeFileSync(envelopeConfigFile, JSON.stringify({
    root: wiki,
    bridge: { python: process.execPath, toolsRoot: fakeTools, timeoutMs: 15000 },
  }), 'utf8')

  const registered = new Map()
  const envelopeCtx = {
    logger: { info() {}, warn() {} },
    on() {},
    webServer: { register: () => () => {} },
    tools: {
      register: (definition) => {
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
  }
  const prevConfig = process.env.DSH_WIKI_CONFIG
  process.env.DSH_WIKI_CONFIG = envelopeConfigFile
  let envelopeApply
  try {
    envelopeApply = (await import(`../lib/index.js?envelope=${Date.now()}`)).apply
    envelopeApply(envelopeCtx, {})
    const observeResult = await registered.get('wiki_observe').execute({ days: 7 })
    check('错误信封（ok:false）走拒绝路径而不是成功统计',
      observeResult?.kind === 'error' && observeResult?.error?.code === 'E_INTERNAL',
      JSON.stringify(observeResult)?.slice(0, 160))
    const envelopeCall = lastCallFromProbe()
    check('错误信封路径记账标为失败',
      envelopeCall?.tool === 'wiki_observe' && envelopeCall?.ok === false,
      JSON.stringify(envelopeCall)?.slice(0, 160))
  } finally {
    if (prevConfig === undefined) delete process.env.DSH_WIKI_CONFIG
    else process.env.DSH_WIKI_CONFIG = prevConfig
  }
  rmSync(fakeTools, { recursive: true, force: true })
}

// 上面那一串 /search 已经在记账了：面板手查的 source 必须是 panel
const callsAfter = await call('GET', '/calls')
const panelRows = (callsAfter.json?.rows ?? []).filter((row) => row.source === 'panel')
check('面板手查留痕了', panelRows.length > 0, String(panelRows.length))
check('记录里没有页面路径这类私货', (callsAfter.json?.rows ?? []).every((row) => row.file === undefined && row.text === undefined))

const filtered = await call('GET', '/calls?only=miss')
check('only=miss 只留零命中', (filtered.json?.rows ?? []).every((row) => row.hits === 0), JSON.stringify(filtered.json?.rows?.length))
const limited = await call('GET', '/calls?limit=2')
check('/calls?limit=2 最多两条', (limited.json?.rows ?? []).length <= 2, String(limited.json?.rows?.length))

const offCalls = await call('POST', '/calls/config', JSON.stringify({ enabled: false }))
check('/calls/config 关掉后回 enabled=false', offCalls.json?.enabled === false, JSON.stringify(offCalls.json))
check('/calls/config 关闭是破坏性清空', offCalls.json?.cleared === true && offCalls.json?.governance_state === 'disabled', JSON.stringify(offCalls.json))
const afterOff = await call('GET', '/calls')
check('关掉后 /calls 的 enabled 是 false', afterOff.json?.enabled === false, String(afterOff.json?.enabled))
check('关掉后 governance 没有伪装成零', afterOff.json?.governance?.state === 'disabled'
  && afterOff.json.governance.observe_enabled === false
  && afterOff.json.governance.metrics?.required_check_verification_trigger_rate?.value === null
  && afterOff.json.governance.metrics?.effective_verify_violation_discovery_rate?.value === null,
JSON.stringify(afterOff.json?.governance)?.slice(0, 160))
check('关掉后旧观察周期无记录落盘', (afterOff.json?.rows ?? []).length === 0, String((afterOff.json?.rows ?? []).length))
check('治理账本文件确实被清空', !existsSync(governanceProbe) || readFileSync(governanceProbe, 'utf8').trim() === '',
  existsSync(governanceProbe) ? readFileSync(governanceProbe, 'utf8').slice(0, 80) : '(不存在)')
await call('POST', '/calls/config', JSON.stringify({ enabled: true }))

const badCfg = await call('POST', '/calls/config', '{"enabled":')
check('/calls/config 坏 JSON 回 400', badCfg.status === 400, String(badCfg.status))

const clearedCalls = await call('POST', '/calls/clear')
check('/calls/clear 回 200', clearedCalls.status === 200, String(clearedCalls.status))
const afterClear = await call('GET', '/calls')
check('清空后 rows 为空', (afterClear.json?.rows ?? []).length === 0, String(afterClear.json?.rows?.length))

const crossClear = await call('POST', '/calls/clear', '', { origin: 'https://evil.example' })
check('/calls/clear 拒绝跨源写入', crossClear.status === 403, String(crossClear.status))
const crossCfg = await call('POST', '/calls/config', JSON.stringify({ enabled: false }), { origin: 'https://evil.example' })
check('/calls/config 拒绝跨源写入', crossCfg.status === 403, String(crossCfg.status))

// enabled 收到的字符串不能被读反：`"false"` 是真值，读成 true 就成了
// 「想关掉观察，结果把它打开了」，而且打开之后再往账本里记东西。
const strOff = await call('POST', '/calls/config', JSON.stringify({ enabled: 'false' }))
check('/calls/config enabled="false" 回 enabled:false', strOff.json?.enabled === false, JSON.stringify(strOff.json))
check('/calls/config enabled="false" 落盘也是 false', readCfg().calls?.enabled === false, String(readCfg().calls?.enabled))
const strOn = await call('POST', '/calls/config', JSON.stringify({ enabled: 'yes' }))
check('/calls/config enabled="yes" 回 enabled:true', strOn.json?.enabled === true, JSON.stringify(strOn.json))

// /check 的两种「参数不对」：坏 JSON 不许退化成「测当前库」，指到文件要说清不是目录
const checkBad = await call('POST', '/check', '{"root":')
check('/check 坏 JSON 回 400', checkBad.status === 400, String(checkBad.status))
const notDir = await call('POST', '/check', JSON.stringify({ root: path.join(wiki, '概念-concepts', '测试页.md') }))
check('/check 指到文件时 ok:false', notDir.json?.ok === false, JSON.stringify(notDir.json))
check('/check 指到文件时说清「不是目录」', String(notDir.json?.error ?? '').includes('不是一个目录'), String(notDir.json?.error))

// 没配库时检索：是「请求缺配置」（400），不是「插件坏了」（500）。
// 另起一个实例测：上面那个 apply 显式传了 root，走不到这条路径。
{
  let handler2 = null
  const ctx2 = {
    logger: { info() {}, warn() {} },
    on() {},
    webServer: { register: (definition) => { handler2 = definition.handler; return () => {} } },
    tools: { register: () => () => {} },
  }
  // 先把配置文件删掉：上面 /save 已经写进 root，不然这个实例照样「已配置」
  if (existsSync(configFile)) rmSync(configFile, { force: true })
  apply(ctx2, {})
  const ask = (route) => new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.method = 'GET'
    req.url = `/api/wiki-notes${route}`
    req.headers = {}
    const timer = setTimeout(() => reject(new Error('超时')), 20000)
    const res = { statusCode: 0, setHeader() {}, end(body) {
      clearTimeout(timer)
      let json = null
      try { json = JSON.parse(body) } catch { /* 非 JSON */ }
      resolve({ status: res.statusCode, json })
    } }
    handler2(req, res).catch(reject)
    req.emit('end')
  })
  const unconfigured = await ask('/search?q=' + encodeURIComponent('上下文'))
  check('未配置库时 /search 回 400（不是 500）', unconfigured.status === 400, String(unconfigured.status))
  check('未配置库时给出配置指引', /还没配置知识库路径/.test(String(unconfigured.json?.error ?? '')), String(unconfigured.json?.error))
}

// 只读模式：配置写一律 403；只读查询与账本操作照常。
// 独立实例 + 独立配置文件，避免污染上面的主实例。
{
  const roConfig = path.join(mkdtempSync(path.join(os.tmpdir(), 'wiki-notes-ro-')), 'wiki-notes.config.json')
  writeFileSync(roConfig, JSON.stringify({ root: wiki }), 'utf8')
  const prevCfg = process.env.DSH_WIKI_CONFIG
  const prevRo = process.env.DSH_WIKI_READONLY
  process.env.DSH_WIKI_CONFIG = roConfig
  process.env.DSH_WIKI_READONLY = '1'
  let roHandler = null
  const roCtx = {
    logger: { info() {}, warn() {} },
    on() {},
    webServer: { register: (definition) => { roHandler = definition.handler; return () => {} } },
    tools: { register: () => () => {} },
  }
  try {
    ;(await import(`../lib/index.js?ro=${Date.now()}`)).apply(roCtx, {})
    const roCall = (method, route, rawBody) => new Promise((resolve, reject) => {
      const req = new EventEmitter()
      req.method = method
      req.url = `/api/wiki-notes${route}`
      req.headers = {}
      const res = { statusCode: 0, setHeader() {}, end(body) {
        let json = null
        try { json = JSON.parse(body) } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json })
      } }
      roHandler(req, res).catch(reject)
      if (rawBody !== undefined) req.emit('data', Buffer.from(rawBody, 'utf8'))
      req.emit('end')
    })
    const before = readFileSync(roConfig, 'utf8')
    for (const [label, route, body] of [
      ['/save', '/save', JSON.stringify({ root: wiki })],
      ['/prompt', '/prompt', JSON.stringify({ enabled: false })],
      ['/topics', '/topics', JSON.stringify({ minCount: 9 })],
      ['/calls/config', '/calls/config', JSON.stringify({ enabled: false })],
    ]) {
      const r = await roCall('POST', route, body)
      check(`只读模式挡住 ${label} 的配置写`, r.status === 403, `status=${r.status} body=${JSON.stringify(r.json)}`)
    }
    check('只读模式写路由不动配置文件', readFileSync(roConfig, 'utf8') === before)
    const roState = await roCall('GET', '/state')
    check('只读模式下只读查询照常', roState.status === 200, String(roState.status))
    check('/state 暴露只读状态', roState.json?.readOnly === true, JSON.stringify(roState.json?.readOnly))
    const roSearch = await roCall('GET', `/search?q=${encodeURIComponent('测试')}`)
    check('只读模式下检索照常', roSearch.status === 200, String(roSearch.status))
    const roClear = await roCall('POST', '/calls/clear')
    check('只读模式不挡账本清空', roClear.status === 200, String(roClear.status))
  } finally {
    if (prevCfg === undefined) delete process.env.DSH_WIKI_CONFIG
    else process.env.DSH_WIKI_CONFIG = prevCfg
    if (prevRo === undefined) delete process.env.DSH_WIKI_READONLY
    else process.env.DSH_WIKI_READONLY = prevRo
  }
}

rmSync(wiki, { recursive: true, force: true })
if (existsSync(configFile)) rmSync(configFile, { force: true })

if (failed > 0) {
  process.stderr.write(`api smoke 失败 ${failed} 项\n`)
  process.exit(1)
}
console.log(`api smoke 全部通过（${total} 项）`)
