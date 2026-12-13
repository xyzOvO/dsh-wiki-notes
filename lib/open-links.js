/**
 * open-links.js —— 编辑器 deep link 的构造 + 协议可用性探测。
 *
 * 为什么探测而不双发所有 deep link：Windows 上 spawn 一个未注册的 scheme 不会报错，
 * 只是静默弹「选择打开方式」或干脆没反应 —— 用户看到的是「点了乱弹窗」。
 * 所以按优先级取第一个真正注册在本机的协议作主链接，其余留作备选展示；
 * 无论有没有注册，最后都再开一次文件本体，保证「至少能看笔记」这条底线。
 *
 * 加新编辑器只改 EDITORS 一项，路由和前端都不用动。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

/** 顺序即优先级：Obsidian 能按标题跳节，放前面；VS Code 按行号跳，放后面。 */
export const EDITORS = [
  {
    id: 'obsidian',
    label: 'Obsidian',
    scheme: 'obsidian',
    appName: 'Obsidian',
    build({ fileParam, heading }) {
      const params = new URLSearchParams()
      // Obsidian 跳标题的通用写法是把标题拼进 file 的 #fragment（全版本支持）；
      // 独立的 heading= 参数是新版才认的，留着做双保险。
      const fileWithHeading = heading ? `${fileParam}#${heading}` : fileParam
      params.set('file', fileWithHeading)
      if (heading) params.set('heading', heading)
      return `obsidian://open?${params.toString()}`
    },
  },
  {
    id: 'vscode',
    label: 'VS Code',
    scheme: 'vscode',
    appName: 'Visual Studio Code',
    build({ slashPath, line }) {
      return `vscode://file/${encodeURI(slashPath)}:${line}`
    },
  },
]

let cached = null

function windowsRegistered(scheme) {
  // HKCR 是 HKCU\Software\Classes 与 HKLM 的合并视图；两边都问，避免只查一处漏判。
  for (const key of [`HKCR\\${scheme}`, `HKCU\\Software\\Classes\\${scheme}`]) {
    const r = spawnSync('reg', ['query', key], { stdio: 'ignore', windowsHide: true })
    if (r.status === 0) return true
  }
  return false
}

function macRegistered(appName) {
  const r = spawnSync('open', ['-Ra', appName], { stdio: 'ignore' })
  return r.status === 0
}

function linuxRegistered(scheme) {
  const r = spawnSync('xdg-mime', ['query', 'default', `x-scheme-handler/${scheme}`], { encoding: 'utf8' })
  return r.status === 0 && !/unknown|no default/i.test((r.stdout || '').trim())
}

function isRegistered(editor) {
  if (process.platform === 'win32') return windowsRegistered(editor.scheme)
  if (process.platform === 'darwin') return macRegistered(editor.appName)
  return linuxRegistered(editor.scheme)
}

/**
 * 已注册协议的 id 列表，按 EDITORS 优先级排。
 * DSH_WIKI_PROTOCOLS 是测试/排障旁路：逗号分隔的 id（'' = 一个都没注册），
 * 覆盖本机探测，让三条分支在 CI 里都能稳定复现。
 */
export function registeredEditors() {
  const override = process.env.DSH_WIKI_PROTOCOLS
  if (override !== undefined) {
    const set = new Set(override.split(',').map((s) => s.trim()).filter(Boolean))
    return EDITORS.filter((e) => set.has(e.id)).map((e) => e.id)
  }
  if (cached === null) cached = EDITORS.filter(isRegistered).map((e) => e.id)
  return cached
}

export function clearProtocolCache() {
  cached = null
}

/**
 * Obsidian 的 file 参数要的是 vault 相对路径，不是绝对磁盘路径。
 * 从 wikiDir 往上找最近的 .obsidian（vault 根），拿到相对路径；找不到就交给调用方用绝对路径兜底。
 */
export function obsidianFileParam(target, wikiDir) {
  let cursor = path.resolve(wikiDir)
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(path.join(cursor, '.obsidian'))) {
      const rel = path.relative(cursor, target)
      if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.replace(/\\/g, '/')
      return null
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return null
}

/**
 * 构造有序链接表。
 * @returns {{links: Array<{id,label,url,available}>, primary: object|null, primaryUrl: string}}
 */
export function buildOpenLinks({ slashPath, fileParam, line, heading }) {
  const registered = new Set(registeredEditors())
  const ctx = { slashPath, fileParam: fileParam || slashPath, line, heading }
  const links = EDITORS.map((editor) => ({
    id: editor.id,
    label: editor.label,
    url: editor.build(ctx),
    available: registered.has(editor.id),
  }))
  const primary = links.find((link) => link.available) || null
  return { links, primary, primaryUrl: primary ? primary.url : '' }
}
