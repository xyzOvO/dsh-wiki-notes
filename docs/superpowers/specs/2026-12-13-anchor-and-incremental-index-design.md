# 2026-12-13 检索取用效率增强：节级定位锚点 + 真增量索引

状态：已获用户批准（详案 m00919，批准 m00920「我同意，开始实现」）。本文是执行前的设计记录。

## 意图与为什么

插件是「本地检索证据底座」：corpus→engine 纯函数、零第三方依赖、模型可换。前一轮把原文层线索回指做完了，接下来两项都只优化**已索引信息的取用效率**，不碰命中/排序/证据标注/降级链：

1. 节级定位锚点：`wiki_recall` 已经给出 `§节名` 和行号数据，但模型/人拿到后只能复制文字、点开整个文件。要让「这句出自哪一节哪一行」变成可点的 deep link。
2. 真增量索引：库 192 页，每次缓存过期或文件一动就全量重扫 192 个文件。mtime/size 早就记下了（`corpus.js` walk），但没用起来。要按文件指纹跳过未变文件。

## 目标 / 非目标 / 反目标

- 目标：命中带行号，前端小节可点跳文件+行；稳态（无文件变化）扫描只重读变化页。
- 非目标：不改检索打分、排序、citation 的语义、governance 链。不引入第三方依赖。不碰 PDF/EPUB/截图（走外部预处理成 md 的既有路径）。
- 反目标（做了就算失败）：让 model 看到的行号指向错误位置；缓存导致删/改的页还被查到；缓存文件进 git 或泄露本机绝对路径到公开文本。

## 约束

- corpus→engine 保持纯函数：缓存加在扫描结果外（`index.js` / 新模块），engine 完全不动接口语义。
- 缓存文件是本机产物，跟 `wiki-notes.config.json` 同级、同待遇（`.gitignore` 已覆盖布局，需确认）。
- `/open` 必须继续保持「只能开库内文件」的闸，加 line 不能成为任意文件执行口。
- 所有 `npm test` 现有脚本必须继续过。

## 方案与取舍

### 功能① 节级锚点

- **行号来源现成**：`splitSections` 已返回 `lineStart`（`lib/corpus.js:213`），`tests/section-locate.mjs` 已锁定 §N 序号。
- 把 `lineStart` 带进 `hit.section.line`（1-based 源文件行），citation 追加 `:L<line>` 但保留 `§节名` 可读性。
- 前端 `wn-hit-section` 从纯文本改成可点 chip，点击带 `{path, line}` 调 `/open`。
- `/open` 接可选 `line`：校验为正整数后拼 deep link。编辑器识别顺序：`code`/`vscode` → `vscode://file/<abs>:<line>`；`obsidian` → `obsidian://open?file=<abs>&heading=<title>`；其它 → 退回开整个文件（行为不变）。**注意**：走系统关联程序时 deep link 协议未必注册，所以返回体带 `via`/`deepLink` 让前端能提示；关闭 deep link 的环境退化成开文件本体，不算失败。
- 取舍：行号是「小节标题所在行」而非「命中词所在行」——前者稳定、纯函数可得；后者要在 engine 里重扫正文，动检索路径。选前者。

### 功能② 真增量索引

- **不复用 `library-fingerprint.mjs`**：那个是「检索语义指纹」，刻意让 mtime/bytes 变化不改变指纹（`tests/fingerprint.mjs:69`），用途是检测度量基线是否过期；这里要的恰恰是「mtime/size 变了就重读」，目的相反。二者并存、互不调用。
- 新模块 `lib/scan-cache.js`：manifest 存 `{version, wikiDir, files: {rel: {size, mtimeMs}}, pages: {rel: page}, indexData, scaleLine, log}`。缓存文件名按 wikiDir 的 sha256 前缀生成，多库互不覆盖。
- `loadCorpus(wikiDir, options = {})` 加可选 `options.cacheFile`：
  - 未提供 → 行为完全不变（CLI、现有测试走这条）。
  - 提供 → walk 拿全量 entry（只是 stat，便宜）→ 与 manifest 逐文件比对 → 未变的 page 直接复用，变的/新增的走原 `readOne` → 删除的从 pages 剔除 → 重建 byName/byAlias/brokenLinks/stats。
  - **结构文件（index.md / log.md / _*.md）任一变化 → 全量重扫**，避免摘要/词表/日志与 page 不一致。
  - manifest 缺失/损坏/version 不符 → 全量重扫并重建。
- `index.js` 的 `getCorpus` 传 `cacheFile`；`invalidate()` 不清 manifest（文件没变就不该重读），只清内存 corpus。`watch` 触发的 `invalidate()` 之后，下次 `getCorpus` 自然走增量比对。
- 取舍：不做「页级 deep diff 内容 hash」——mtime+size 足够，touch 导致的假变化最多多读一页，无害且可接受。

## 待办顺序

1. 写测试（RED）：section.line / citation 行号 / `/open` line 参数 / scan-cache 命中与回退。
2. 实现（GREEN）：corpus.js → engine.js → index.js → client.js → scan-cache.js。
3. 收尾：npm test 全绿 → check.py → 真 HTTP 端到端（含 DSH_WIKI_OPEN_DRYRUN=1 避免弹窗）。

## 留给实现者的判断

- citation 行号格式、deep link 协议映射、manifest 版本号——按本文口径自行定，属 minor。
- `obsidian://` 的 `heading` 用节标题原文（不 encode 太狠，保留中文可读）。
