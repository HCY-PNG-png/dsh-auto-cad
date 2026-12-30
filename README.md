<p align="center">
  <img src="icon.svg" width="112" alt="dsh-auto-cad">
</p>

<h1 align="center">dsh-auto-cad</h1>

<p align="center">
  <b>在 DeepSeek Harness 里说一句话，让 AI 帮你读图、改图、出图</b><br/>
Windows 专用 · DeepSeek Harness 插件 · 让 AI 操作 AutoCAD 2026 / 2027 · 40 项 <code>cad_*</code> 能力 · GB 国标图框 · <b>v0.54.0</b>
</p>

<p align="center">
  <a href="https://github.com/HCY-PNG-png/dsh-auto-cad/releases"><img src="https://img.shields.io/badge/version-v0.54.0-blue.svg" alt="version"></a> <a href="https://github.com/HCY-PNG-png/dsh-auto-cad/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/HCY-PNG-png/dsh-auto-cad/ci.yml?label=CI" alt="CI"></a> <a href="https://www.npmjs.com/package/@hcykksk/dsh-auto-cad"><img src="https://img.shields.io/npm/v/@hcykksk/dsh-auto-cad" alt="npm"></a>
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license">
  <img src="https://img.shields.io/badge/platform-Windows-0078D4.svg" alt="platform">
  <img src="https://img.shields.io/badge/AutoCAD-2026%2F2027-red.svg" alt="AutoCAD 2026/2027">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.4.0%20RC1%2B-4B6BFB.svg" alt="DeepSeek Harness 0.4.0 RC1+">
  <a href="https://github.com/HCY-PNG-png/dsh-auto-cad/stargazers"><img src="https://img.shields.io/github/stars/HCY-PNG-png/dsh-auto-cad" alt="GitHub stars"></a>
</p>

> **dsh-auto-cad 把 AutoCAD 2026 / 2027 接进 DeepSeek Harness。**
> 你用平时说话的方式提要求——"体检一下这张图""按 1:1 出一份 A3 PDF""把明细表导成 Excel"——
> AI 就会真的去操作 AutoCAD：读图元、查图层、改文字、套国标图框、出图、打交付包。
> **不用写 AutoLISP，不用记命令，也不用在 CAD 菜单里反复点。**
> 免费开源（MIT），只支持 **Windows + AutoCAD 2026 / 2027**；这是一个 DSH 插件，不能单独运行。**已适配 DeepSeek Harness 0.4.0-rc.2（兼容同一 0.4.0 核心的 rc.1 及之后版本）。**
> 与 DeepSeek、Autodesk 官方均无隶属或背书关系（见文末）。

<p align="center"><a href="README.en.md">English</a> | <b>中文</b></p>

## 适合谁

- **每天和 DWG 打交道的制图 / 设计人员**：查图、改图、套图框、出图这些重复动作交给 AI，自己只做判断和复核。
- **需要批量交付的项目组**：一次出几十张图、合并 PDF、打交付包、导 BOM，不用一张张点。
- **已经在用 DeepSeek Harness 的用户**：装上插件，AI 就从"会聊天"变成"能动手画图"。

不适合：Mac / Linux、AutoCAD 2026 / 2027 以外的版本、中望 / 浩辰等非 Autodesk CAD，或需要多人同时操作同一台 AutoCAD 的场景。

## 你可以这样用它

下面的话直接对 AI 说就行，工具名只是让你知道它背后在做什么：

| 你想做的事 | 直接这样说 | 背后能力 |
| --- | --- | --- |
| 看懂一张图 | "这张图有多少图元？哪些文字压线？标题栏写的是什么？" | `cad_inspect` `cad_query` `cad_title` `cad_preview` |
| 批量改图 | "把 OUTLINE 图层的线改成红色 0.5 线宽，所有'图号'文字换成 A-102" | `cad_layer` `cad_text` `cad_edit` |
| 套国标图框 | "按 GB A3 横版套图框和标题栏，比例 1:2" | `cad_frame` `cad_standard` `cad_symbol` |
| 出图交付 | "这 20 张图按 1:1 出一份带书签的 PDF，再打包成 zip" | `cad_batch_plot` `cad_package` |
| 导明细表 | "把这个装配图的明细表导成 Excel" | `cad_bom` |
| 对比两版 | "对比这两个版本的图纸，标出改了哪里" | `cad_diff` |
| 交付前检查 | "把交付目录回读一遍，看看哪些文件能交、哪些判不了" | `cad_fonts` `cad_standard` `cad_title` `cad_finalize` `cad_deliver` |

## 安装

> **推荐让 AI 装。** 把下面这段发给能操作你电脑的 DSH Agent：

```text
帮我安装 dsh-auto-cad（npm 包 @hcykksk/dsh-auto-cad）：https://github.com/HCY-PNG-png/dsh-auto-cad
先读 README 的「安装」：只支持 Windows 10/11 + AutoCAD 2026/2027 + DSH 0.4.0-rc.1 及同一 0.4.0 核心的后续版本（已适配 rc.2）。
优先用 npm 包 @hcykksk/dsh-auto-cad 安装；不能用 npm 就从最新 Release 下载 hcykksk-dsh-auto-cad-<版本>.tgz，把 tgz 的绝对路径和「插件 → 添加插件」步骤告诉我。
装完用 cad_status 验证版本和 AutoCAD 连接；已有旧版先记录版本再升级。不要改我其它 profile 配置；需要退出或重启 DSH 时先告诉我，重启我自己来。
```

**前置条件**：Windows 10 / 11；AutoCAD 2026 或 2027（安装并至少启动过一次）；DeepSeek Harness **0.4.0**（已适配 **0.4.0-rc.2**，兼容同一 0.4.0 核心的 rc.1 及之后预发布/正式版本；0.3.x 与 0.4.1 及以上会被拒绝）。本插件运行在 DSH 里，不能单独启动。

### 方式一：DSH 界面（推荐）

1. 打开 DSH 的「插件」页 →「添加插件」，粘贴 npm 包名 `@hcykksk/dsh-auto-cad`；也可以直接在 **dsh-market 插件市场**中搜索 `dsh-auto-cad` 安装。
2. 点「安装」。装完通常立即生效；如果 `cad_*` 工具没出现，点「重载插件」或重启 DSH。
3. 想固定版本或离线安装：从 [Releases](https://github.com/HCY-PNG-png/dsh-auto-cad/releases) 下载 `hcykksk-dsh-auto-cad-<版本>.tgz`，在「添加插件」里粘贴 tgz 的绝对路径。

### 方式二：DSH CLI

Desktop 版优先用方式一；下面适合已经能运行 `dsh` 命令的 CLI / Web 用户。Desktop 上运行前先完全退出 DSH，装完再打开。

```powershell
# profile 用实际启动的那个：Desktop 默认 desktop，CLI/Web 常见 web
dsh plugin --profile desktop add "@hcykksk/dsh-auto-cad"
# 也可以装 Release tgz、解压后的目录，或 Git 地址（跟最新代码）：
dsh plugin --profile desktop add "D:\downloads\hcykksk-dsh-auto-cad-<版本>.tgz"
dsh plugin --profile desktop add "D:\dsh-auto-cad"
dsh plugin --profile desktop add "https://github.com/HCY-PNG-png/dsh-auto-cad.git"
```

- 只支持 DSH 0.4.0（已适配 0.4.0-rc.2，兼容同一 0.4.0 核心的 rc.1 及之后版本）；npm 包名是 `@hcykksk/dsh-auto-cad`（注意 scope），也可以装 tgz / 目录 / Git 地址；版本不符会安装失败或无法启用。
- 装完重新打开 DSH，用 `dsh plugin --profile desktop list @hcykksk/dsh-auto-cad` 确认版本；如果插件在「已安装」里但没启用，打开开关。

### 安装会改什么，怎么确认

- **DSH**：只在当前 profile 新增 `@hcykksk/dsh-auto-cad` 依赖（界面安装会自动选中 bundle；CLI 装完若未启用请手动打开）；不装系统服务、不改 PATH 或全局 npm。
- **AutoCAD**：首次加载会尝试把 GB A1–A4 图框模板复制到模板目录（**不覆盖**同名模板）；卸载时可选择保留或删除这些模板。
- **确认**：插件页看版本；让 AI 跑 `cad_status` 看 DSH / AutoCAD 版本和当前图纸；`cad_selftest` 在临时图纸跑完整链路（约 30–40 秒）。
- **卸载 / 回滚**：插件页移除，或 `dsh plugin --profile desktop remove @hcykksk/dsh-auto-cad`；安装失败会自动回滚 profile；换回旧版先卸载，再装上一个 Release 的 tgz。

## 第一次使用

### 第一句话

打开 AutoCAD，并打开一张图（最好先保存），然后在 DSH 里直接说：

```text
先连上 AutoCAD，看看我现在打开的是哪张图。
帮我体检一遍，再按 1:1 出一张 A3 PDF 放到交付目录。
```

AI 会自动完成 连接 → 体检 → 出图。第一次调用要启动后台服务并附着 AutoCAD，通常几秒；如果让插件把 AutoCAD 也启动起来，可能要 20–40 秒。之后轻量查询通常 0.1–0.4 秒，体检 / 预览 / 出图等重操作按图纸大小约 1–6 秒。

### 文件放在哪

默认所有产物都在你当前 DSH 会话的工作目录（也就是你在 DSH 里打开的项目文件夹）下的 `CAD输出/`：一个任务一个文件夹，`交付/` 放最终文件，`中间/` 放草稿、预览和自动备份。对话里说"放到交付目录"或传相对路径即可，不需要自己拼绝对路径。

## 面板：常用操作不用写提示词

DSH 插件页带一个面板，把高频操作变成了按钮：

- **交付体检**：点一下跑 9 项只读检查（当前图纸、字体、GB 图层 / 标注 / 文字样式、标题栏图名、图幅 / 打印样式、外部参照，加上交付产物、版本快照、明细表），直接给出"可以交付 / 有建议 / 没查完 / 还不能交付"，每条可执行的检查都附带可复制给 AI 的修复提示。
- **交付文件树**：当前任务 `交付/` 里的 PDF 和图片可以直接预览，DWG 等文件可以下载，`中间/` 默认折叠；`delivery.json` 标为 manifest、不计入交付物、只供下载。
- **一键打包**：把 `交付/` 里的 DWG 连同 PDF、清单打成一个 zip。
- **命令队列 / 版本快照回滚**：AutoCAD 忙的时候点重跑不会失败，命令会排队并显示位次（只有队首能取消）；改坏了先预演、再一键还原到之前的版本。
- **预演模式 / 变更摘要 / 调用统计 / 导出诊断**：部分写操作（清理、图层、打印样式、文字替换、批量改属性、重命名、BOM 回写 / 写表、快照回滚 / 清理）可以先只预演不落盘；**绘图、编辑、命令、LISP、文件与打包等写操作没有预演，会直接执行**。变更摘要会报图元 / 文字数量的增减（改颜色、移动等不改变数量的编辑显示"无变化"）；失败率和耗时一目了然，出问题可导出诊断 JSON。

## 安全：它不会随便动你的图

- **写前自动备份**：改图前把图纸备份到当前任务的 `中间/备份/`，可用 `cad_snapshot` 查看和回滚。备份的是磁盘上**最后一次保存**的版本，图里的未保存修改不在其中——**动手前先保存**；用快照回滚时会关闭已打开的目标图纸，未保存修改会丢失。
- **备份失败就中止**：宁可这次不改，也不在没有恢复点的情况下动图。
- **事务回滚**：多步修改用 `cad_transaction` 合成一个撤销点，中途失败自动回滚。
- **出图不改源图**：已保存且未修改的图纸在临时副本上出图；有未保存修改时会直接在当前图纸上出图（不会替你保存），建议先保存。
- **模板不覆盖**：GB 图框只补缺失文件，卸载时可以选择保留，或只删除插件装过且未被修改过的模板。

> 仍然建议：重要图纸**先保存**并做一次快照，正式交付前人工复核一遍。

## 近期版本

**v0.54.0 · DSH 0.4.0-rc.2 适配（2026-12-30，已发布）**：验证版本升级到 **0.4.0-rc.2**，`engines.dsh` 仍为 `>=0.4.0-rc.1 <0.4.1-0`，兼容同一 0.4.0 核心的 rc.1 及之后版本（0.3.x 与 0.4.1+ 被拒绝）；官方指南在 rc.1→rc.2 区间无新增迁移项，工具仍为 40 个且 schema / worker op 不变。细节见 [适配验收记录](docs/verification/v0540-dsh-0.4.0-rc.2.md) 与 [CHANGELOG.md](CHANGELOG.md)。 **v0.53.0 · DSH 0.4.0-rc.1 适配（2026-12-27，已发布）**：`engines.dsh` 与验证版本升级到 **0.4.0-rc.1**，兼容同一 0.4.0 核心的 rc.1 及之后版本（0.3.x 与 0.4.1+ 被拒绝）；按官方 `v0.4.0-alpha.1/.2/.3` 升级指南逐项核对，工具仍为 40 个且 schema / worker op 不变。细节见 [适配验收记录](docs/verification/v0530-dsh-0.4.0-rc.1.md) 与 [CHANGELOG.md](CHANGELOG.md)。 **v0.52.1 · DSH 0.3.0-rc.5 适配（2026-12-24，已发布）**：将验证版本与兼容声明更新为 **DSH 0.3.0-rc.5**（同一 0.3.0 核心的 RC1–RC5）；仅版本识别、文案与测试变更，仍为 40 个工具且 schema / worker op 不变。 **v0.52.0 · 通用图纸底座与前移原语（2026-12-23，已发布）**：编号任务 -01～-13 全部完成并分别正式收口，整版收口与独立复审通过。新增第 40 个工具 **`cad_project`**（纯宿主 validate/compile：严格校验 `DrawingProject v1`，确定性投影为 `drawing-ir/1` 与 draw-plan，不启 AutoCAD/worker、不写图纸）与随包纯 ESM 库 `lib/drawing`、`lib/geometry`、`lib/view`、`lib/adapters`；`cad_draw` 新增 `solid`/`donut`/`leader`，`cad_hatch` 支持多边界与纸空间 `layout`，并新增 `lisp/lib/dsh-primitives.lsp`。工具 **40 / core 18 / 路由 16 / worker op 42**，`cad_part` 11 型、`cad_deliver` 24、`cad_finalize` 13、`gear.*` 6 不变，工具面 **33,398 ≤ 33,500**（余 102）。**只交付底座与原语，不交付完整零件/装配工作图**；只验证了 AutoCAD 2026（`25.1s`），2027 未运行。细节见 [docs/guide.md](docs/guide.md)、[docs/limits.md](docs/limits.md)、[整版验收记录](docs/verification/v0520-generic-drawing-foundation.md) 与 [CHANGELOG.md](CHANGELOG.md)。 **v0.51.1 · 批量 1:N 过期提示修正**（2026-12-21，已发布）：仅文案补丁——`cad_batch_plot` 模型模式非 1:1 `scale` 的错误与 `warn` 提示不再写“批量 1:N 排在 v0.51”，改为“尚未实现，已列入后续 backlog（v0.51.0 未交付）”；同步 `docs/guide.md`、`docs/limits.md`。无功能、工具、参数或 schema 变化（39 工具 / 工具面 33,486 / 余 14）。 **v0.51.0 · 可观测与查询**（2026-12-20，已发布）：把插件从「人能看出图」推进到「模型能可靠读取、定位和验证」，不新增工具、不新增画图能力——仍 39 个工具 / core 17 / 面板路由 16 / worker op 42 / `cad_deliver` 24 项 / `cad_finalize` 13 项，工具面 33,486 ≤ 33,500。**C1 预览**：`cad_preview` 的 `window` 默认走真 1:1 窗口渲染 `worker-window`（AutoCAD 2026 真机门通过，`DSH_AUTO_CAD_PREVIEW_WINDOW=crop` 可回退），`display`/`limits`/旋转不再给假映射，越界报 `PREVIEW_WINDOW_OUTSIDE_EXTENTS`、空图报 `PREVIEW_NO_EXTENTS`，缓存 key 纳入 extents，`refresh:true` 先 `Regen` 再读范围并返回 `extentsAt`/`cache.ageMs`。**C2 查询**：`cad_query` 的 text 支持 `maxChars`（默认 16000，上限 40000）字符预算分页与 `total/done/nextOffset`，entities 增加 `total/matched/summary` 并修复过滤翻页原地打转；所有工具超 12000 字符的结果改为合法 JSON（只裁顶层数组并给 `omitted`，分页游标同步，元数据不丢）。**C3 体检**：`cad_inspect` 用 `vla-GetBoundingBox` 实测文字框（旋转/缩放/宽度因子不再猜），新增 `entity-outside-sheet`（图幅优先识别图框，容差 0.5 mm）与 `leader-too-long`（>1.5×图幅短边），`circle-overlap` 放宽到半径差 ≤20% 并报重叠面积比；四项均为 warning，不阻断交付。**C4 LISP**：`cad_lisp` 返回 `lineCount`/`entityDelta` 等元数据，file 模式返回顶层摘要（`fileBytes`、`loaded` 等，不再有 `result`），`sourceLen` 仍可读但已弃用。同时包含 **DSH 0.3.0-rc.4** 适配（RC1–RC4 同核心兼容）。真机验证环境为 AutoCAD 2026（`25.1s`），2027 未跑 C1–C4 真机门；细节与边界见 [CHANGELOG.md](CHANGELOG.md)、[docs/guide.md](docs/guide.md)、[docs/limits.md](docs/limits.md)、[整版验收记录](docs/verification/v0510-observability-query.md)。 **v0.50.1 · AutoCAD 2027 兼容**（2026-12-17，已发布）：在 AutoCAD 2026 基础上新增 **AutoCAD 2027（R26.0）** 支持——附着候选加入 `AutoCAD.Application.26.0` / `.26`，版本告警同时接受 `R26.0` / `R25.1`，GB 模板与打印样式目录搜索覆盖 `AutoCAD 2027\R26.0`，提示、文档与徽章同步为 AutoCAD 2026 / 2027。工具 39 / 路由 16 / worker op 42 / schema 不变，工具面仍 33,461；离线 9,381 ok / 0 FAIL，Windows PowerShell 5.1 / 7 语法通过。2027 可用性依据用户侧实测反馈，本机真机验证环境为 AutoCAD 2026。细节见 [CHANGELOG.md](CHANGELOG.md)。 **v0.50.0 · 齿轮内齿/齿条**（2026-12-17，已发布）：`cad_part` 新增 `type:"internalGear"`（直齿内齿轮，齿廓取齿槽侧、齿顶在里/齿根在外、`fillet` 取空腔支圆角、范成干涉按固定参考插刀给出 hit/critical/unknown 风险告警而不套外齿根切）与 `type:"rack"`（压力角直齿廓、无渐开线、固定 0.38m 齿顶圆角，按齿厚/齿槽宽/齿距三组验收）；两型沿用五族工艺、原生参数表与技术要求、逐图记录/重画与六项 `gear.*`，支持三型跨型重画，并新增类型化只读模块 `lib/gear-read-typed.js`；已通过独立只读复审，并加固交付回读失败后的迟到只读文档清理。**breaking：`DSH_AUTO_CAD_GEAR_PROCESS=legacy` 与旧梯形齿轮路径已按约定期限全部删除、无新回退开关**。仍 39 个工具，`cad_finalize` 未改；只做直齿 2D、不画啮合线。细节与已知边界见 [CHANGELOG.md](CHANGELOG.md)、[docs/guide.md](docs/guide.md)、[docs/limits.md](docs/limits.md)。tag `v0.50.0`；GitHub/CNB Release 附件与 npm `latest` 0.50.0 已发布并回读；发布后仅随库测试夹具修复 `bb6b465`（CI 转绿，运行代码未变）。**v0.49.0 · 齿轮直/斜齿**（2026-12，已发布）：`cad_part type:"gear"` 先问五族工艺（`process` / `mode` / `defaultProcess` / 任务默认；缺信号 `PROCESS_UNSPECIFIED`），再按工艺出简化三圆或真实渐开线直/斜齿单条闭合齿廓（`none` / `fillet` / `trochoid`，`reference` 带基圆不画啮合线）、真实原生 `ACAD_TABLE` 参数表与技术要求，写逐图 `parts[]` 记录并支持 `redrawHandles` 重画（`replaces`）；`cad_deliver` 六项 `gear.*` 按真实记录按工艺判定（表义务、斜齿/变位范围、reference 轮廓、D6 逐件 process）。**breaking：无工艺信号不再静默出图、新逻辑 `bore` 无默认、旧 TEXT heading-only 收紧为 error**；v0.49.0 曾提供的一版回退 `DSH_AUTO_CAD_GEAR_PROCESS=legacy` 已在 v0.50.0 开发树 H4 到期移除（当前源码不再读取、无替代开关），迁移与细节见 [CHANGELOG.md](CHANGELOG.md) v0.49.0 段与 [docs/guide.md](docs/guide.md)。只做外啮合直/斜齿 2D 端视图；`cad_finalize` 未同步六项齿轮检查。**v0.48.0 · 交付回读**（2026-12，已发布）：新增第 39 个工具 **`cad_deliver`**，由 AutoCAD 只读回读 DWG/DXF，结合 PDF 文字/图幅、配对、XLSX 明细表、国标词表与逐图齿轮记录输出 24 项检查；仅 `pass` 时 `ok:true`，判不了记 `unknown`，并提供 `scripts/cad-deliver.mjs` 的 `0/1/2` 退出码与 `delivery.json` schema 2；本插件已上架 **dsh-market 插件市场**。**breaking：两项 v0.47.0 一版回退已移除**——体检始终保持四态，打包/出图始终写交付清单；迁移见 [CHANGELOG.md](CHANGELOG.md) v0.48.0 段。**v0.47.0 · 判决定稿**（2026-12）：体检新增第四态 **未查**（`unknown`，检查没跑成不再算通过），新增第 38 个工具 **`cad_finalize`** 作为交付硬闸门（不通过一律 `[DELIVERY_BLOCKED]`，没有软警告），`cad_package` / `cad_file export_pdf` 写 `交付/delivery.json` 并记录流式 SHA-256 指纹（ZIP 内嵌，`unknown` 优先于 `blocked`/`pass`）；默认行为变化与负能力证据见 [CHANGELOG.md](CHANGELOG.md)。**v0.46.1 · 删除任务占用探测**（2026-12）：删除任务目录前先探测被 AutoCAD / PDF 阅读器打开的文件，命中时点名文件并**不删除任何文件**（此前会先删掉未占用的文件再报错）；只想清面板历史可用「仅移除记录」。**v0.46.0 · DSH 0.3.x 迁移**：兼容目标升级到 DSH 0.3.0（含各 rc），`engines.dsh` 改为 `>=0.3.0-0 <0.3.1-0`，工具与面板零改动。 **v0.45.1 · 安全与状态**（2026-12）：主题是「不要改坏你的图，改坏了要说清楚」——**危险操作提前拒绝、恢复不再谎报**：`cad_command` 不再放行 `-PLOT` / `-HATCH` / `-OPEN` 等会挂在提示符上的交互命令（毫秒级拒绝并指向替代工具，如 `cad_file export_pdf`、`cad_hatch`），`cad_connect {recover:true}` 只有在确认 AutoCAD 已空闲、且前后图元/命名对象计数一致时才报 `recovered:true`，否则如实返回 `documentDirty`；**改图必有恢复点、多文档不再切错图**：`cad_lisp` 与 `cad_file save` 默认先备份（`noBackup:true` 或 `DSH_AUTO_CAD_NO_BACKUP=1` 可关），7 个单图工具补齐 `drawing`、`routedTo`/`activeDrawing` 统一回填，面板渲染崩溃显示崩溃页而非空白，`cad_inspect` 文字压线误报大幅收敛。完整清单与迁移说明见 [CHANGELOG.md](CHANGELOG.md) v0.45.1 汇总段。 v0.45.2 仅把 npm 发布切到 Trusted Publishing（GitHub Actions / OIDC），产品行为无变化。 v0.45.3 修复包名改成 scoped 后左侧 CAD 入口与面板不显示的问题（浏览器模块 id 与包名对齐）；升级后刷新页面即可。 v0.45.4 让「删除任务」在旧工作区已不存在时不再被多工作区记录卡住（只清理历史、不猜目录）；两个工作区都在时仍会拒绝并指路「仅移除记录」。 v0.46.1 删除前先探测被 AutoCAD / PDF 阅读器占用的文件，命中时点名文件、不删任何东西。

## 环境要求与已知限制

- **仅 Windows 10 / 11 + AutoCAD 2026 / 2027**；Mac、Linux、AutoCAD 2024 / 2025 等其它版本、中望 / 浩辰等其它 CAD 都不支持。
- 同一时间只执行一个 CAD 操作；工具运行期间不要手动操作 AutoCAD 窗口（命令和弹窗可能互相抢焦点）。
- 批量出图逐张进行，每张约 4–6 秒；超大图纸（单布局超过 2 万个图元）的体检 / 对比会提示结果已截断。
- 批量出图默认按**模型空间**出图；图纸内容在布局（纸空间）时，让 AI 用 `layouts` 模式（每个布局一页，按布局自己的 1:1 图纸尺寸出图，不做白边裁切）。出图依赖 AutoCAD 的 `DWG To PDF.pc3`；1:1 内容超出可打印区时默认报错（`PLOT_CONTENT_CLIPPED`），不会悄悄裁掉你的图——可以让 AI 换大一号图幅再裁回，或调整比例 / 图框。
- PDF 工具只支持常规（经典 xref 表）、未加密的 PDF；加密或结构异常的 PDF 会提示不支持或报错。PDF 水印只支持英文 / 数字等西文字符（Latin-1），中文会变成问号。
- 完整的 60+ 条限制见 **[docs/limits.md](docs/limits.md)**。

## 常见问题

**需要会编程或 AutoLISP 吗？** 不需要，直接用中文说你要做什么；想精确控制时也可以直接点名工具和参数，见 [docs/guide.md](docs/guide.md)。

**支持 AutoCAD 2024 / 2025 吗？支持中望、浩辰吗？** 目前支持 AutoCAD 2026 和 AutoCAD 2027；AutoCAD 2024 / 2025 等其它版本和国产 CAD 的自动化接口不同，不保证能用。

**会不会把我的图改坏？** 改图前自动备份（只含磁盘上最后一次保存的版本；回滚会关闭图纸，未保存修改会丢失，先保存更稳妥），备份失败即中止，多步修改可事务回滚，已保存的图纸出图在临时副本上做。重要图纸仍建议先快照并在交付前人工复核。

**提示缺字体怎么办？** 对 AI 说"检查并修复缺失字体"（`cad_fonts` 的 `fix`），或打开面板「交付体检」查看缺了哪些字体；修复前会自动备份。

**出图很慢，或者提示内容越界？** 批量出图每张约 4–6 秒；1:1 内容超出可打印区时插件宁可报错也不静默裁图。可以让 AI 自动换大一号图幅再裁回（参数名 `autoFitPaper`）、改比例或换图框。

**图纸会上传到云端吗？** 插件只在你的电脑上通过 AutoCAD 的自动化接口操作图纸，不上传 DWG 文件；工具返回的图名、文字、图元统计等会进入对话上下文，由你使用的模型服务处理。

**收费吗？能在公司里用吗？** 免费，MIT 许可，可商用；保留版权和许可声明即可。

## 想精确控制？40 个工具都在这里

<details>
<summary>展开查看全部 40 个工具</summary>

| 分类 | 工具 | 用途 |
| --- | --- | --- |
| 连接与诊断 | `cad_connect` `cad_status` | 附着 / 启动 AutoCAD，读取环境、当前图纸、布局、打印设备 |
| 读取与检查 | `cad_query` `cad_inspect` `cad_title` `cad_bench` `cad_preview` | 查图元 / 文字 / 图层 / 块 / 样式、图纸体检、标题栏图名识别、性能基准、PNG 预览 |
| 绘制与编辑 | `cad_draw` `cad_edit` `cad_layer` `cad_dim` `cad_text` `cad_hatch` `cad_symbol` `cad_part` `cad_frame` `cad_lisp` `cad_command` `cad_undo` `cad_transaction` | 批量绘图、按句柄 / 条件编辑、图层与标注维护、查找替换、剖面线、GB 符号、参数化零件、图框、LISP、命令行、撤销、事务 |
| 文件与出图 | `cad_file` `cad_batch_plot` `cad_layout` `cad_package` `cad_plot_style` `cad_pdf` `cad_snapshot` `cad_project` | 新建 / 打开 / 保存 / 另存 / 导出、PDF 出图、布局与视口、交付包、打印样式、PDF 合并拆分水印、版本快照、DrawingProject 校验 / 2D IR 编译（只写报告/IR/计划，不写图） |
| 交付与文档 | `cad_bom` `cad_finalize` `cad_deliver` `cad_standard` `cad_fonts` `cad_rename` `cad_clean` | BOM 明细表导出 / 回写、交付硬闸门取证与判决、交付回读、GB 标准样式、缺失字体检查与修复、批量重命名、重复 / 零长图元清理 |
| 对比与维护 | `cad_diff` `cad_xref` `cad_batch_attr` `cad_selftest` `cad_workspace` | 两版图纸差异（HTML 报告 / 差异标记）、外部参照管理、批量改块属性、自检、按任务管理输出目录 |

</details>

## 文档与反馈

- **[docs/guide.md](docs/guide.md)**：使用指南，每个工具的参数、示例和注意事项。
- **[docs/limits.md](docs/limits.md)**：完整 60+ 条已知限制与边界条件；图层规范和配色见 **[docs/layer-colors.md](docs/layer-colors.md)**。
- **[CHANGELOG.md](CHANGELOG.md)**：每个版本改了什么。
- 遇到问题或想要新功能：提 [GitHub Issue](https://github.com/HCY-PNG-png/dsh-auto-cad/issues)。
- 想参与开发：见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 版本与许可

- 当前版本：**v0.54.0**（2026-12）· [更新日志](CHANGELOG.md) · [历史版本](https://github.com/HCY-PNG-png/dsh-auto-cad/releases)
- 许可证：**MIT**，可自由使用、修改、分发与商用（保留版权与许可声明即可），详见 [LICENSE](LICENSE)。
- **与官方无关（重要）**：本项目是独立维护的第三方开源项目，**与 DeepSeek（深度求索）官方没有任何隶属、合作、授权或背书关系**，也**与 Autodesk（AutoCAD 官方）没有任何隶属、合作、授权或背书关系**；未获得两家公司的赞助、认可或技术支持。**商标归属**：AutoCAD、Autodesk 是 Autodesk, Inc. 的商标；DeepSeek、DeepSeek Harness 等名称归深度求索所有，文中出现仅用于说明兼容 / 运行环境，不代表关联、授权或背书。
- **安全与风险**：插件直接操作**真实图纸与 AutoCAD 进程**，请在受控环境使用、保持版本备份（`cad_snapshot`），重要交付前人工复核；按 MIT 许可「按现状」提供，不提供任何担保，使用风险自负。
