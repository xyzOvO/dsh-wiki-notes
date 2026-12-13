/**
 * scan-cache.js —— 库扫描的"上一份指纹账本"，让没变的页在下次扫描时不再重读。
 *
 * 只做三件事：
 *   1. 把一次扫描用到的页内容 + 结构文件内容，连同每页的 size/mtime，写成一份 manifest；
 *   2. 下次扫描前拿当前 entries 和 manifest 比：没变的页直接复用缓存的 page；
 *   3. manifest 有任何可疑（版本不符、库路径变更、JSON 坏了、字段缺失）→ 当没缓存，全量重读。
 *
 * 安全边界：
 *   - 缓存是"加速"，不是"事实来源"。宁可全量重读，也不能拿一份过期的缓存冒充当前内容。
 *   - size + mtime 双比对：单看 mtime 会被"改回去同样时间"骗过，单看 size 会被"等长改写"骗过。
 *   - index.md / log.md / _*.md 是结构文件，它们的变化会影响所有页的解释，任一变化 → 全量。
 *   - 写 manifest 用临时文件 + rename，避免半截 JSON 留在盘上把下次扫描带沟里。
 *
 * 零第三方依赖，只用 node:fs / node:path。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

const MANIFEST_VERSION = 1

/** manifest 落 pluginRoot 旁（不进库、不进 git），文件名固定，避免多份账各说各话。 */
export function cachePathFor(wikiDir, pluginRoot) {
  const base = path.basename(path.resolve(wikiDir ?? '')) || 'wiki'
  return path.join(path.resolve(pluginRoot ?? ''), `.scan-cache-${base}.json`)
}

/** 结构文件：它们一变，全库解释都可能变，缓存里的单页就不可信了。 */
export function isStructuralRel(rel) {
  if (typeof rel !== 'string') return false
  const base = path.basename(rel)
  return base === 'index.md' || base === 'log.md' || rel.split(/[\\/]/).some((seg) => seg.startsWith('_'))
}

/**
 * 读 manifest。任何异常都吞掉并返回 null —— 调用方见到 null 就全量重扫，
 * 绝不让一份坏缓存把插件搞成"检索不到任何东西"。
 */
export async function readManifest(file) {
  if (typeof file !== 'string' || file === '') return null
  let raw
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch {
    return null
  }
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
    if (data.version !== MANIFEST_VERSION) return null
    if (typeof data.wikiDir !== 'string') return null
    if (data.pages === null || typeof data.pages !== 'object' || Array.isArray(data.pages)) return null
    if (data.structure === null || typeof data.structure !== 'object' || Array.isArray(data.structure)) return null
    return data
  } catch {
    return null
  }
}

/** 原子写：先写 .tmp，再 rename 覆盖。中途崩溃最多留下一个 tmp，不会留半份可用假象。 */
export async function writeManifest(file, data) {
  const target = path.resolve(file)
  await fs.mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  await fs.writeFile(tmp, JSON.stringify({ version: MANIFEST_VERSION, ...data }), 'utf8')
  await fs.rename(tmp, target)
  return target
}

/**
 * 把当前扫描到的文件条目跟 manifest 比一比。
 *
 * @param entries walkMarkdown() 的 files: [{abs, rel, size, mtime}]
 * @param manifest readManifest() 的结果，或 null
 * @param wikiDir 当前扫描的库根（绝对路径），用于确认 manifest 没串库
 * @returns {{hits: Map<string, object>, misses: object[], structuralChanged: boolean, usable: boolean}}
 *   hits: rel → 缓存里的 page（未变，可直接用）
 *   misses: 需要重读的 entry（新增 / size 或 mtime 变了 / 结构文件 / 缓存里没有）
 *   structuralChanged: 结构文件内容变了（触发全量重读 + 结构文件重读）
 *   usable: false 表示 manifest 不可用，调用方应全量
 */
export function classify(entries, manifest, wikiDir) {
  const misses = []
  const hits = new Map()
  const empty = { hits, misses, structuralChanged: false, usable: false }

  if (manifest === null || manifest === undefined) {
    misses.push(...(entries ?? []))
    return empty
  }
  // 串库防护：manifest 记的是另一个库 → 该库所有页都不能信。
  if (path.resolve(String(manifest.wikiDir)) !== path.resolve(String(wikiDir ?? ''))) {
    misses.push(...(entries ?? []))
    return empty
  }

  const cachedPages = manifest.pages ?? {}
  const cachedStructure = manifest.structure ?? {}
  let structuralChanged = false

  for (const entry of entries ?? []) {
    // 结构文件不进 hits：它们永不当"未变页"复用；任一内容变了就全量。
    if (isStructuralRel(entry.rel)) {
      const before = cachedStructure[entry.rel]
      if (before === null || before === undefined || before.size !== entry.size || before.mtime !== entry.mtime) {
        structuralChanged = true
      }
      misses.push(entry)
      continue
    }
    const before = cachedPages[entry.rel]
    const usable =
      before !== null &&
      before !== undefined &&
      before.page !== null &&
      typeof before.page === 'object' &&
      before.size === entry.size &&
      before.mtime === entry.mtime
    if (usable) hits.set(entry.rel, before.page)
    else misses.push(entry)
  }

  // 结构文件变了 → 所有页的缓存都不可信（结构变化可能改了索引/别名/标签口径），
  // 这里直接把 hits 清空，让返回值自洽 —— 不把「清 hits」的责任推给调用方（评审 A3）。
  if (structuralChanged) hits.clear()

  // 删页 detection：manifest 里有、当前 entries 里没有的页，不该被任何下游"补回来"。
  // 这里不需要额外动作 —— 没进 hits 就等于不存在；但缓存里多出的项要在写回时清掉，
  // 交给 writeManifest 只写当前页实现，所以此处只需标记一次变化，避免旧账永生。
  // （classify 保持纯函数：不删 manifest，写回时自然覆盖。）

  return { hits, misses, structuralChanged, usable: true }
}
