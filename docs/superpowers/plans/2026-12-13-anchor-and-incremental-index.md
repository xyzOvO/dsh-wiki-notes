# 锚点与增量索引 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans (本会话内联) — 任务线性依赖且接口都在同一处定义，子代理上下文切换成本高于收益。
>
> 用户已授权（m00920「我同意，开始实现」）；本计划不再征询执行方式。

**Goal:** 让检索命中可跳到源文件具体行；让库未被改动时扫描只重读变化页。

**Architecture:** 缓存加在扫描结果外（`lib/scan-cache.js` 管 manifest 读写与比对，`lib/corpus.js` 用它跳过未变页），`engine` 纯函数语义不变。行号取自已有的 `splitSections().lineStart`，经 hit → citation → `/open` → 前端 chip 逐层带出。

**Tech Stack:** Node >=20.13 ESM，零第三方依赖，node:test 风格的独立 .mjs 测试。

**Spec:** `docs/superpowers/specs/2026-12-13-anchor-and-incremental-index-design.md`

## Global Constraints

- 不引入第三方依赖；不改命中/排序/citation 语义文本以外的检索逻辑。
- `loadCorpus(wikiDir)` 不传 options 时行为完全不变（CLI 与现有测试走这条）。
- 缓存产物放 pluginRoot 旁，绝不进 git，绝不出现在对外文本。
- `/open` 的「只能开库内文件」闸保持；`line` 由插件自己拼 deep link，不接受用户传 scheme。
- 不创建 git commit（用户本轮未要求）。

## Review Focus

- 改过的页未被重读（缓存假命中）→ Task 2 用哨兵词测试钉住。
- 删掉的页仍出现在缓存里 → Task 2 删页测试。
- 结构文件（index.md/log.md）变化但 page 缓存未失效 → Task 2 结构文件测试。
- manifest 损坏导致插件完全不可用 → Task 2 损坏回退测试。
- `line` 非正整数被拼进 deep link → Task 1 `/open` 非法 line 测试。

---

### Task 1: 节级定位锚点

**Files:**
- Modify: `lib/engine.js:656-665`（`hit.section.line` + citation 行号）
- Modify: `lib/index.js:1102-1129`（`/open` 接 line/heading，返回 deepLink）
- Modify: `lib/client.js:1143-1145`（§ 标题改可点 chip）
- Modify: `lib/client.js:3046`（`openFile` 接可选 line）
- Test: `tests/section-locate.mjs`（扩）· `tests/api.mjs` 或新建 `tests/anchor.mjs`

**Interfaces:**
- Consumes: `section.lineStart`（`lib/corpus.js:213`，1-based 源文件行）
- Produces: `hit.section.line`（number|null）、`hit.citation` 含 `:L<line>`；`POST /open {path, line?, heading?}` → `{ok, via, name, bytes, line?, deepLink?}`

- [ ] **Step 1: 写失败测试** — `tests/anchor.mjs`：search 命中带 `section.line===lineStart`、citation 匹配 `/:L5/`；`/open` dryrun 带 line 返回 deepLink；非法 line（0/-1/'x'/1.5）被忽略、deepLink 缺席。
- [ ] **Step 2: 跑测试确认 RED** — `node tests/anchor.mjs`，断言失败。
- [ ] **Step 3: engine 带出 line** — `section` 对象加 `line: typeof section.lineStart === 'number' ? section.lineStart : null`；citation 在 `sectionLabelOf(section)` 之后、`→ file` 之前插 `:L<line>`（line 为 null 时不插）。
- [ ] **Step 4: /open 接 line** — 校验 `Number.isInteger(line) && line > 0`；拼 `vscode://file/<encodeURI(abs)>:<line>`（heading 给 `obsidian://open?file=<enc>&heading=<enc>`）；dryrun 与正常分支都带 `line`/`deepLink`；openNative 仍开文件本体。
- [ ] **Step 5: 前端 chip** — `wn-hit-section` 从 div 改成带 onClick 的可点元素，调 `openFile(item.file, item.name, item.section.line, item.section.title)`；`openFile` 加 line 参数并塞进 POST body。
- [ ] **Step 6: 跑测试确认 GREEN** — `node tests/anchor.mjs && node tests/section-locate.mjs && node tests/client.mjs`。
- [ ] **Step 7: 不提交**（用户本轮未要求 commit）。

---

### Task 2: 真增量索引

**Files:**
- Create: `lib/scan-cache.js`
- Create: `tests/incremental-cache.mjs`
- Modify: `lib/corpus.js:274`（`loadCorpus(wikiDir, options)` 接 cacheFile）
- Modify: `lib/index.js:319,582,601`（算 cacheFile 并传入）

**Interfaces:**
- Consumes: `walkMarkdown()` 的 `entries: [{abs, rel, size, mtime}]`（`lib/corpus.js:465`）
- Produces:
  - `cachePathFor(wikiDir, pluginRoot) -> string`
  - `readManifest(file) -> object|null`（无效返回 null，绝不抛）
  - `writeManifest(file, data) -> string`（原子写）
  - `classify(entries, manifest) -> {hits: Map<rel,page>, misses: entry[], structuralChanged: boolean}`
  - `loadCorpus(wikiDir, {cacheFile})` 行为：cacheFile 未提供=原样；提供时未变页复用、变页重读、结构文件变化或 manifest 无效=全量。

- [ ] **Step 1: 写失败测试** — `tests/incremental-cache.mjs`（临时库，3 页）：
  - 首扫写 manifest；篡改 manifest 中甲页 body 加 `SENTINEL`，二扫仍带出 SENTINEL（证明复用）；
  - 改乙页正文 + `utimesSync` 改 mtime，二扫乙页是新正文（证明变页重读）；
  - 删丙页，二扫 total 从 3 变 2；
  - 改 index.md 摘要，二扫 indexLines 反映新摘要（证明结构文件变化触发全量）；
  - 写坏 manifest，二扫不抛且结果正确（全量回退）。
- [ ] **Step 2: 跑测试确认 RED** — `node tests/incremental-cache.mjs`，`loadCorpus` 第二参未实现。
- [ ] **Step 3: 实现 scan-cache.js** — manifest version=1；`classify` 的 size/mtime 双比对；结构判定同 readOne（`index.md`/`log.md`/`rel.startsWith('_')`）；manifest 的 wikiDir 不匹配也视作无效。
- [ ] **Step 4: corpus 接入** — 在 readOne 循环前算 classified；`useCache && hits.has(rel)` 直接推缓存 page，否则走 readOne；index/log 在 `useCache` 时用 manifest 里的；扫描末尾写 manifest（只在 options.cacheFile 提供时，且 gen 未变）。
- [ ] **Step 5: index 接入** — `apply()` 里算 `cacheFile = cachePathFor(target, pluginRoot)`（target 在 getCorpus 里算，需在 apply 层或 getCorpus 内用 pluginRoot）；getCorpus 调 `loadCorpus(target, {cacheFile})`。
- [ ] **Step 6: 跑测试确认 GREEN** — `node tests/incremental-cache.mjs && node tests/watch.mjs && node tests/fingerprint.mjs`。
- [ ] **Step 7: 不提交**。

---

### Task 3: 收尾验证

- [ ] **Step 1: 全量测试** — `npm test`，贴真实输出。
- [ ] **Step 2: 静态验证** — `python <dev-gjkt>/scripts/check.py .`，贴真实输出。
- [ ] **Step 3: 端到端** — 真 DSH 环境重启后 `curl` 校验 search 带 `section.line` + `/open` dryrun 带 deepLink（重启必要，因 bundle 插件代码改了要重启主进程）。
- [ ] **Step 4: 独立评审** — 派子代理读 diff 做一次 review，重点看缓存正确性与路径闸。
