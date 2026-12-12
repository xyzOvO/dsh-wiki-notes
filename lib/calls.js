/**
 * calls.js —— 调用审计的账本。
 *
 * 为什么单独一个文件：这是插件里唯一会「每调用一次就写一行」的东西。
 * 放进 index.js 会把宿主那半撑得更长，而它需要守的纪律（字段白名单、
 * 坏行跳过、写失败不抛）跟检索逻辑一点关系都没有。
 *
 * 三条铁律：
 *   1. 只记白名单里的 13 个字段 —— 页面路径、正文、答案一律不进账本。
 *   2. 记账是旁路 —— 写文件失败只 warn，绝不改变工具返回值。
 *   3. 读的时候只认尾部 —— 账本会长到几千行，没人需要为了看一眼今天的调用
 *      把整个文件解析一遍。
 */
import { createJsonlStore } from './jsonl-store.js'

export { MAX_LINES, KEEP_LINES, TAIL_BYTES, lineCountOf } from './jsonl-store.js'
import { MAX_LINES, KEEP_LINES } from './jsonl-store.js'
import { clipChars } from './text.js'

/** 账本只认这 13 个字段。顺序就是表头顺序。 */
export const CALL_FIELDS = [
  'ts', 'source', 'tool', 'mode', 'query', 'hits', 'ms', 'ok',
  // 后加的五项只为回答一个问题：这次为什么没命中（或命中得勉强）。
  // 前 8 项能数出「命中率 27%」，但说不出那 27% 该怪词、怪库，还是怪过滤。
  'status', 'fallback', 'considered', 'warnings', 'topScore',
]

/** status / fallback 截断长度。它们是短枚举，不该出现长文本。 */
const STATUS_MAX = 24
const FALLBACK_MAX = 12
/** query 截断长度。一条记录撑到几十 KB 只会有害。 */
export const QUERY_MAX = 120
/** 内存里留最近多少条 —— 文件读不出来时的兜底。 */
export const BUFFER_MAX = 500
const DEFAULT_LIMIT = 200
const LIMIT_MAX = 500
/** totals 最多扫这么多行 —— 再老的不值得为「今日」统计去解析。 */
const TOTALS_MAX = 2000

function pad(value) {
  return String(value).padStart(2, '0')
}

/** 本地时间戳，和「今日」用的是同一套时区。 */
function stampNow(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function localDayOf(ts) {
  return typeof ts === 'string' ? ts.slice(0, 10) : ''
}

function clipQuery(value) {
  if (typeof value !== 'string') return ''
  // 走 clipChars：账本里若留下半个表情，读回来是 \ud83d，设置页显示「�」
  return value.length > QUERY_MAX ? clipChars(value, QUERY_MAX) + '…' : value
}

/**
 * 只留白名单字段。输入不是对象就返回 null —— 调用方据此决定「这条不记」，
 * 而不是记一条全是 undefined 的空壳。
 */
export function normalizeEntry(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  // null 与 0 是两件事：`Number(null)` 是 0，直接转会把「不产生命中的工具」
  // 混进命中率的分母里，命中率被系统性地压低。
  const hits = raw.hits === null || raw.hits === undefined ? Number.NaN : Number(raw.hits)
  const ms = raw.ms === null || raw.ms === undefined ? Number.NaN : Number(raw.ms)
  // 诊断字段与 hits 同一口径：拿不到就是 null，不拿 0 冒充。
  // 「0 页参与检索」和「不知道几页参与」在复盘时是完全不同的两句话。
  const considered = raw.considered === null || raw.considered === undefined ? Number.NaN : Number(raw.considered)
  const warnings = raw.warnings === null || raw.warnings === undefined ? Number.NaN : Number(raw.warnings)
  const topScore = raw.topScore === null || raw.topScore === undefined ? Number.NaN : Number(raw.topScore)
  return {
    ts: typeof raw.ts === 'string' && raw.ts !== '' ? raw.ts : stampNow(),
    source: raw.source === 'panel' ? 'panel' : 'model',
    tool: typeof raw.tool === 'string' ? raw.tool : '',
    mode: typeof raw.mode === 'string' ? raw.mode : '',
    query: clipQuery(raw.query),
    hits: Number.isFinite(hits) ? Math.max(0, Math.trunc(hits)) : null,
    ms: Number.isFinite(ms) ? Math.max(0, Math.trunc(ms)) : null,
    ok: raw.ok !== false,
    // status 是引擎给出的「这次能不能用」，fallback 是「用到哪一层兜底」。
    // 两者合起来才回答「为什么零命中」——只有 hits=0 时，没人知道该改什么。
    status: typeof raw.status === 'string' ? clipChars(raw.status, STATUS_MAX) : '',
    fallback: typeof raw.fallback === 'string' ? clipChars(raw.fallback, FALLBACK_MAX) : '',
    considered: Number.isFinite(considered) ? Math.max(0, Math.trunc(considered)) : null,
    warnings: Number.isFinite(warnings) ? Math.max(0, Math.trunc(warnings)) : null,
    topScore: Number.isFinite(topScore) ? Math.round(topScore) : null,
  }
}

/**
 * 建一个账本。同一个文件可以有多个实例（宿主一个、测试一个），
 * 它们各记各的内存缓冲，文件是共享的。
 */
export function createCallLog({ file, enabled = true, maxLines = MAX_LINES, keepLines = KEEP_LINES, snapshotFile = null, snapshotKeep = 5 } = {}) {
  const buffer = []
  const store = createJsonlStore({
    file, maxLines, keepLines, snapshotFile, snapshotKeep,
    // 轮转后文件里只剩最后 keepLines 条；内存缓冲若还留着被裁掉的那些，
    // read() 会把它们当「文件缺的行」补回去 —— 窗口越读越长，而且补的是已经不存在的历史。
    onRotate: ({ kept }) => {
      while (buffer.length > kept) buffer.shift()
    },
  })
  let on = enabled !== false
  let warned = false

  function warnOnce(error) {
    if (warned) return
    warned = true
    console.warn('[wiki-notes] 调用记录写不进文件，只保留在内存里：', error?.message ?? error)
  }

  function append(entry) {
    if (file === undefined || file === null || file === '') return
    try {
      store.append(entry)
      warned = false
    } catch (error) {
      // 目录被删、只读、被别的进程占住 —— 都只影响账本，不影响检索。
      // 下次还会再试：用户可能只是临时删掉了文件。
      warnOnce(error)
      store.invalidate()
    }
  }

  function record(raw) {
    // 关闭观察就是明确放弃这段历史：先阻断新事件进入，连内存缓冲也不收。
    // 否则关闭后旧周期仍会有一行「没落盘但留在内存里」的残留，重新打开时又浮出来。
    if (!on) return null
    const entry = normalizeEntry(raw)
    if (entry === null) return null
    buffer.push(entry)
    while (buffer.length > BUFFER_MAX) buffer.shift()
    append(entry)
    return entry
  }

  function read({ limit = DEFAULT_LIMIT, source = 'all', only = 'all' } = {}) {
    const fileRows = store.readRows()
    const keyOf = (row) => `${row.ts}|${row.tool}|${row.query}|${row.hits}|${row.ms}`
    // buffer 是按写入顺序排的，用它的下标当稳定序号：同一秒里谁先写谁后写，
    // 靠这个序号定，而不是靠「文件行 / 内存补行」拼在哪一段。键带 hits/ms，
    // 所以同一秒里两次不同查询不会被当成一条。
    const bufferIndex = new Map()
    for (let i = 0; i < buffer.length; i += 1) {
      const k = keyOf(buffer[i])
      if (!bufferIndex.has(k)) bufferIndex.set(k, i)
    }

    // 合并文件行与「写盘失败只留在内存」的补行。文件里已经有的以文件为准，
    // buffer 里同键的跳过 —— 别把一条记两次。
    const seen = new Set()
    const merged = []
    for (let i = 0; i < fileRows.length; i += 1) {
      const row = fileRows[i]
      const k = keyOf(row)
      if (seen.has(k)) continue
      seen.add(k)
      // 在 buffer 里的行用 buffer 序号；只在文件里的历史行（buffer 已淘汰）
      // 给一个负序号，保证排在所有 buffer 行之前，且它们之间保持文件顺序。
      const seq = bufferIndex.has(k) ? bufferIndex.get(k) : i - buffer.length - 1
      merged.push({ row, seq })
    }
    for (const row of buffer) {
      const k = keyOf(row)
      if (seen.has(k)) continue
      seen.add(k)
      merged.push({ row, seq: bufferIndex.get(k) ?? 0 })
    }

    // ts 只到秒，同秒一律用 seq 定序。这样无论文件被外部裁掉哪几行、是不是写盘失败补的，
    // 同一秒内的相对顺序都跟写入时一致 —— 不会「读两次顺序反过来」。
    merged.sort((a, b) => {
      const tsDiff = String(a.row.ts ?? '').localeCompare(String(b.row.ts ?? ''))
      if (tsDiff !== 0) return tsDiff
      return a.seq - b.seq
    })
    if (merged.length > maxLines) merged.splice(0, merged.length - maxLines)
    const ordered = merged.map((m) => m.row)

    const scanned = ordered.slice(-TOTALS_MAX)
    const today = localDayOf(stampNow())
    const todayRows = scanned.filter((row) => localDayOf(row.ts) === today)
    const denom = todayRows.filter((row) => typeof row.hits === 'number')
    const scored = denom.filter((row) => row.hits > 0)
    const totals = {
      today,
      calls: todayRows.length,
      hits: scored.length,
      misses: denom.filter((row) => row.hits === 0).length,
      hitRate: denom.length === 0 ? null : scored.length / denom.length,
    }

    const filtered = ordered.filter((row) => {
      if (source !== 'all' && row.source !== source) return false
      if (only === 'miss' && row.hits !== 0) return false
      return true
    })
    const size = Math.max(1, Math.min(Math.trunc(Number(limit) || DEFAULT_LIMIT), LIMIT_MAX))
    const rows = filtered.slice(-size).reverse() // 新的在前：表头下面第一行就该是刚才那次
    return { rows, totals, enabled: on, window: ordered.length }
  }

  function clear() {
    buffer.length = 0
    if (file === undefined || file === null || file === '') return
    try {
      store.clear()
      warned = false
    } catch (error) {
      warnOnce(error)
      store.invalidate()
    }
  }

  function setEnabled(next) {
    on = next !== false
  }

  return { record, read, clear, setEnabled, enabled: () => on, buffer: () => buffer.slice() }
}
