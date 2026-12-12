/**
 * rawhints.js —— 原文层（raw）的「线索回指」扫描。
 *
 * 它回答的不是「库里有没有这条」，而是「提纯层没写、但原文可能在哪个文件的哪一节」。
 * 三条硬约束，决定了它和 corpus/engine 的分工：
 *   1. 只在提纯层 AND / OR / 覆盖率兜底**全落空**时调用 —— 低频路径，不进常规检索。
 *   2. 只回文件名 + 命中小节标题 + 命中次数，**不回正文、不进 hits、不改 coverage/status**。
 *      它是导航线索，不是命中：模型拿它去 `read` 原文核对，不能拿它当证据。
 *   3. 惰性同步扫描：不建常驻索引（本机 raw 层 364MB / 200 文件，常驻会拖垮冷启动）。
 *      代价是一次零命中查询多花 1～2 秒；换来加载零开销与不污染检索排序。
 *
 * 分节口径：按任意层级的 ATX 标题（# ~ ######）切，取当前最深层标题作节名。
 * 不用 corpus.splitSections —— 它固定按 ## 切，而 raw 层的书籍全文把每一章
 * 写成 ###（实测《细说三国》43 个 ### 章、只有 2 个 ##），按 ## 切会把整本书
 * 并成一个节，线索就退化成「在这本书里」——等于没指路。
 * 跳过「目录」节（全是 `- [章名](#锚点)`，词频虚高又不是正文），跳过代码围栏里的伪标题。
 */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** 最多回几个文件、每文件最多几个小节 —— 线索够指路就行，多了是噪音。 */
const MAX_FILES = 3
const MAX_SECTIONS = 3
/** 单文件超过 24MB 直接跳：这种往往是整部丛书，扫描收益低于成本，且命中节难定位。 */
const MAX_FILE_BYTES = 24 * 1024 * 1024

function collectFiles(root, out) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const abs = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.')) continue
      collectFiles(abs, out)
      continue
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    try {
      if (readFileSync(abs).length > MAX_FILE_BYTES) continue
    } catch {
      continue
    }
    out.push(abs)
  }
}

/** 子串计数（不重叠），大小写不敏感。token 已经是 tokenize 的产物，不含正则元字符顾虑。 */
function countOccurrences(haystack, needle) {
  if (needle === '' || haystack === '') return 0
  let count = 0
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    count += 1
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return count
}

/**
 * 按任意层级的 ATX 标题（# ~ ######）切节，每个标题开一个新节。
 * 不用 corpus.splitSections —— 它固定按 ## 切，而 raw 层的书籍全文把每一章
 * 写成 ###（实测《细说三国》43 个 ### 章、只有 2 个 ##），按 ## 切会把整本书
 * 并成一个节，线索退化成「在这本书里」——等于没指路。
 * 代码围栏里的 # 不算标题；目录节（标题含目录/contents/toc）由调用方跳过。
 */
function splitRawSections(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const sections = []
  let current = { title: '', lines: [] }
  let fence = ''
  const flush = () => {
    if (current.lines.length > 0 || current.title !== '') {
      sections.push({ title: current.title, text: current.lines.join('\n') })
    }
  }
  for (const line of lines) {
    const trimmed = line.trim()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (fence === '') fence = marker
      else if (fence === marker) fence = ''
      current.lines.push(line)
      continue
    }
    if (fence === '') {
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
      if (heading) {
        flush()
        current = { title: heading[2].trim(), lines: [] }
        continue
      }
    }
    current.lines.push(line)
  }
  flush()
  return sections
}

/**
 * 扫 raw 层，回命中最多的几个文件的线索。
 * @param {string} rawRoot 原文层目录；空串 = 未配置，直接回 []。
 * @param {string[]} tokens 检索词（来自 engine.tokenize）。
 * @returns {Array<{file:string,name:string,count:number,sections:Array<{title:string,count:number}>}>}
 */
export function collectRawHints(rawRoot, tokens, { limit = MAX_FILES } = {}) {
  if (typeof rawRoot !== 'string' || rawRoot === '' || !Array.isArray(tokens) || tokens.length === 0) return []
  const files = []
  collectFiles(rawRoot, files)
  if (files.length === 0) return []

  const needles = tokens.map((token) => String(token).toLowerCase()).filter((token) => token !== '')
  if (needles.length === 0) return []

  const candidates = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const sections = splitRawSections(text)
    const hits = []
    let total = 0
    for (const section of sections) {
      // 目录节/文首空标题里的锚点列表不是正文，跳过
      if (/目录|contents|^toc$/i.test(String(section.title ?? '').trim())) continue
      const body = String(section.text ?? '').toLowerCase()
      let count = 0
      for (const needle of needles) count += countOccurrences(body, needle)
      if (count === 0) continue
      hits.push({ title: section.title || '文首', count })
      total += count
    }
    if (total === 0) continue
    hits.sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, 'zh'))
    candidates.push({
      file: path.relative(rawRoot, file).split(path.sep).join('/'),
      name: path.basename(file, '.md'),
      count: total,
      sections: hits.slice(0, MAX_SECTIONS),
    })
  }

  candidates.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file, 'zh'))
  return candidates.slice(0, Math.max(1, Math.min(limit, 10)))
}
