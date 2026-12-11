/**
 * glossary.js —— 大白话→术语映射（确定性查表，运行时零 AI）。
 *
 * 为什么独立成模块：它只做三件事——读 `_词表.md`、整句匹配、替换查询。
 * 不碰 corpus 的索引结构，不碰 engine 的打分逻辑，塞进任何一个都会把那个文件
 * 的职责搅浑。词表是数据，这段代码只是数据的读取与查询侧改写。
 *
 * 三条纪律：
 *   1. 整句精确匹配（NFKC 归一化后）——不做子串、不做分词，猜错代价最小；
 *   2. 同一大白话指向不同术语 → 冲突，两边都不生效，不替用户猜；
 *   3. 词表文件缺失/坏掉 → 空规则，检索照旧，绝不因数据问题让工具消失。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

export const GLOSSARY_FILE = '_词表.md'

/** NFKC：全角「ＡＩ」与半角「AI」视为同一写法，和 engine tokenize 同一口径。 */
function norm(value) {
  return String(value ?? '').normalize('NFKC').trim()
}

/**
 * 解析词表文本。
 * 每行 `大白话 → 术语`，箭头 `→` 与 `->` 都认；`#` 开头与空行跳过。
 * 返回 { rules:[{from,to}], conflicts:[{from,tos}] }。
 */
export function parseGlossary(raw) {
  const entries = new Map()
  const conflicts = []

  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const match = trimmed.match(/^(.+?)\s*(?:→|->)\s*(.+)$/)
    if (match === null) continue
    const from = match[1].trim()
    const to = match[2].trim()
    if (from === '' || to === '') continue

    const key = norm(from)
    const prev = entries.get(key)
    if (prev !== undefined && prev.to !== to) {
      // 同一个大白话写了两个不同术语：不猜，两边都撤下，报冲突让人修。
      conflicts.push({ from: prev.from, tos: [prev.to, to] })
      entries.set(key, { from, to, conflict: true })
    } else if (prev === undefined) {
      entries.set(key, { from, to, conflict: false })
    }
    // prev.to === to 的重复行直接忽略。
  }

  const rules = []
  for (const entry of entries.values()) {
    if (entry.conflict === true) continue
    rules.push({ from: entry.from, to: entry.to })
  }
  return { rules, conflicts }
}

/**
 * 读库根目录的 `_词表.md`。文件不存在或读失败一律返回空数组。
 * 与 corpus 的结构性排除（`_` 前缀不进页面）配套：词表是配置，不是笔记。
 */
export async function loadGlossary(wikiDir) {
  if (typeof wikiDir !== 'string' || wikiDir === '') return []
  let raw
  try {
    raw = await readFile(path.join(wikiDir, GLOSSARY_FILE), 'utf8')
  } catch {
    return []
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
  return parseGlossary(raw).rules
}

/**
 * 把查询按词表整句替换。只认整句精确命中，未命中原样返回。
 * glossary 参数接受 `parseGlossary()` 的结果对象或裸 rules 数组。
 */
export function applyGlossary(query, glossary) {
  const rules = Array.isArray(glossary) ? glossary : (glossary?.rules ?? [])
  if (rules.length === 0 || typeof query !== 'string') return { query, translation: null }

  const q = norm(query)
  for (const rule of rules) {
    if (norm(rule.from) === q) {
      return {
        query: rule.to,
        translation: { applied: true, from: rule.from, to: rule.to },
      }
    }
  }
  return { query, translation: null }
}
