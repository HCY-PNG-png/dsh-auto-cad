<p align="center">
  <img src="icon.svg" width="112" alt="dsh-auto-cad">
</p>

<h1 align="center">dsh-auto-cad</h1>

<p align="center">
  <b>让 AI Agent 直接操作 AutoCAD 2026 的插件</b> · <b>v0.45.0</b><br/>
  37 个 <code>cad_*</code> 工具 —— 看图、体检、画图、改图、出图、交付、BOM、国标图框，一句话完成。
</p>

<p align="center">
  <a href="https://github.com/HCY-PNG-png/dsh-auto-cad/releases"><img src="https://img.shields.io/badge/version-v0.45.0-blue.svg" alt="version"></a>
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license">
  <img src="https://img.shields.io/badge/platform-Windows-0078D4.svg" alt="platform">
  <img src="https://img.shields.io/badge/AutoCAD-2026-red.svg" alt="AutoCAD 2026">
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.2-4B6BFB.svg" alt="DeepSeek Harness 0.2.2">
</p>

> **dsh-auto-cad 是一个 AutoCAD 自动化插件。** 它把 AutoCAD 2026 变成 AI Agent 可以直接调用的"画图工具"：
> 读取图纸、体检问题、批量绘制与修改、1:1 出图、生成交付包、导出 BOM、套用 GB 国标图框——全部通过
> DeepSeek Harness 里的自然语言对话和 37 个 `cad_*` 工具完成，无需手写 AutoLISP，也不用手动点 CAD 界面。
> 本仓库**只包含这个插件**，不包含 DeepSeek Harness 本体；DSH 是运行它的宿主。
> ⚠️ **独立第三方项目**：本项目与 **DeepSeek（深度求索）官方**、**Autodesk / AutoCAD 官方**均**没有任何隶属、合作、授权或背书关系**，详见文末「许可证与声明」。

---

<p align="center"><a href="README.en.md">English</a> | <b>中文</b></p>

## 为什么用它

传统 CAD 自动化要么写 AutoLISP/VBA，要么在 AutoCAD 里反复点菜单；LLM 又很难稳定地"看到"和"改动"图纸。
dsh-auto-cad 补上了这一层：

- **看得见**：把模型空间渲染成 PNG 预览，一次调用返回图元、图层、文字、图幅、文字压线/重复图元等体检结果。
- **改得动**：批量建线/圆/弧/多段线/文字/块/标注，按句柄或图层/类型筛选移动、复制、旋转、缩放、镜像、删除；复杂多步逻辑用 AutoLISP 一次完成。
- **出得了图**：单张 PDF、多图合并带书签、布局批量出图、低版本 DWG/DXF、带封面/目录/水印的交付包，全在临时副本上操作，源图不动。
- **管得住**：写操作前自动备份、事务回滚、结构化错误码、逐图结果与失败清单；长任务有进度/取消，面板可查看历史与重跑。
- **国标就绪**：内置 GB/T 14689 A1–A4 图框模板与 GB 图层/标注/文字样式，`cad_frame`、`cad_standard`、`cad_symbol`、`cad_part` 直接出符合常见制图习惯的图。

## 能力一览（37 个工具）

| 分类 | 工具 | 用途 |
| --- | --- | --- |
| 连接与诊断 | `cad_connect` `cad_status` | 附着/启动 AutoCAD、读取环境与图纸状态（版本、布局、系统变量、打印设备） |
| 读取与检查 | `cad_query` `cad_inspect` `cad_title` `cad_bench` `cad_preview` | 查图元/文字/图层/块/样式、图纸体检、标题栏图名识别、性能基准、PNG 预览 |
| 绘制与编辑 | `cad_draw` `cad_edit` `cad_layer` `cad_dim` `cad_text` `cad_hatch` `cad_symbol` `cad_part` `cad_frame` `cad_lisp` `cad_command` `cad_undo` `cad_transaction` | 批量绘图、按句柄/条件编辑、图层与标注维护、查找替换、剖面线、GB 符号、参数化零件、图框、LISP、命令行、撤销、事务 |
| 文件与出图 | `cad_file` `cad_batch_plot` `cad_layout` `cad_package` `cad_plot_style` `cad_pdf` `cad_snapshot` | 新建/打开/保存/另存/导出、PDF 出图、布局与视口、交付包、打印样式、PDF 合并/拆分/水印/封面/页渲染、版本快照 |
| 交付与文档 | `cad_bom` `cad_standard` `cad_fonts` `cad_rename` `cad_clean` | BOM 明细表导出/回写、GB 标准样式、缺失字体检查与修复、批量重命名、重复/零长图元清理 |
| 对比与维护 | `cad_diff` `cad_xref` `cad_batch_attr` `cad_selftest` `cad_workspace` | 两版图纸差异（HTML 报告/差异标记）、外部参照管理、批量改块属性、自检、按任务管理输出目录 |

> 对上下文敏感的会话可以只加载常用工具：`DSH_AUTO_CAD_TOOLSET=core`（约 17 个），工具集与上下文成本说明见 [docs/guide.md](docs/guide.md)。

## 它是怎么工作的

```mermaid
flowchart LR
  U["你 / AI Agent 的自然语言"] --> D["DeepSeek Harness"]
  D --> T["dsh-auto-cad：37 个 cad_* 工具"]
  T --> P["常驻 PowerShell Worker
（复用进程，COM 重试/超时/恢复）"]
  P <-->|COM 自动化| A["AutoCAD 2026"]
  A --> R["DWG / PDF / DXF / XLSX / ZIP / PNG"]
  T --> B[("自动备份 · 快照 · 事务 · 缓存")]
```

- 插件宿主是 **Node.js**（无任何原生依赖），把每次调用序列化成一条 JSON 交给 **Windows PowerShell 5.1/7** 常驻 worker；
- worker 通过 AutoCAD 的 COM 接口（`GetActiveObject("AutoCAD.Application")`）操作图纸，AutoCAD 忙时自动按 `RPC_E_CALL_REJECTED` 重试，卡在对话框/命令提示符时按 Esc 恢复；
- 读操作（整图 dump、体检、预览）有缓存：改图自动失效，重复读同一张图直接命中；
- 会改图的写操作默认**先备份**到当前任务的 `中间/备份/`，可回滚；备份失败会直接中止（fail-closed），不会在没有恢复点的情况下改图。

架构细节（分层拓扑 + 9 条关键链路）见 [docs/architecture.html](docs/architecture.html)：

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/architecture.png"><img src="docs/architecture-light.png" width="760" alt="dsh-auto-cad 架构图"></picture></p>
<p align="center"><sub>图片为当前版本 HTML 的静态快照（深色模式自动换用深色版）；架构细节与最新版本以 <a href="docs/architecture.html">docs/architecture.html</a> 为准。</sub></p>

## 快速开始

### 环境要求

- **Windows 10/11**
- **AutoCAD 2026**（安装并至少启动过一次，确保 COM 自动化接口已注册）
- **DeepSeek Harness 0.2.2**（rc 版本不限；本插件是 DSH 插件，不是独立程序）

### 安装

1. 在 DSH 的「插件」页面把本仓库目录作为本地插件安装（或下载 [Release](https://github.com/HCY-PNG-png/dsh-auto-cad/releases) 里的 `dsh-auto-cad-<版本>.tgz` 解压后指向该目录）。
2. 安装后在插件页点「重载插件」；`cad_*` 工具会立即出现，并自动把 GB A1–A4 模板安装到 AutoCAD 官方模板目录（**不覆盖**你已有的同名模板）。

### 第一次对话

```text
cad_connect {start:true}                      # 启动/附着 AutoCAD（已打开时省略 start）
cad_status                                    # 看环境、当前图纸、布局、打印设备
cad_workspace {action:"begin", task:"减速器装配图"}   # 建档：输出自动进 交付/ 与 中间/
cad_inspect                                   # 一次拿到图元/图层/图幅/问题清单
cad_preview {size:"fhd"}                      # 出 PNG 预览，配合读图工具"看"效果
```

之后的对话里直接用工具即可，例如：

```text
# 看图与定位
cad_query {what:"text", contains:"图号"}
cad_query {what:"entities", layer:"OUTLINE", limit:50}

# 画图/改图（一次调用批量完成，避免逐图元调用）
cad_draw {entities:[{type:"line", start:[0,0], end:[420,0]},
                    {type:"text", text:"技术要求", position:[10,20], height:5}]}
cad_edit {action:"move", handles:["2A","2B"], displacement:[10,0]}
cad_lisp {code:'(command "_.ZOOM" "_E")'}

# 出图与交付
cad_file {action:"export_pdf", path:"装配图.pdf", layout:"Model", scale:"1:1"}
cad_batch_plot {paths:["图纸/01.dwg","图纸/02.dwg"], name:"图册.pdf"}
cad_package {paths:["图纸/01.dwg"], dwgVersion:"2013", dxf:true, zip:true}

# BOM 与样式
cad_bom {action:"extract", format:"xlsx"}
cad_standard {action:"apply"}
```

完整参数、示例与注意事项见 **[docs/guide.md](docs/guide.md)**；所有已知限制见 **[docs/limits.md](docs/limits.md)**；图层与配色规范见 **[docs/layer-colors.md](docs/layer-colors.md)**。

## 面板

DSH 插件页自带一个面板，显示当前任务、环境健康条（红黄绿）、最近出图（可内嵌预览 PDF，标题行可搜索图名/任务）、**交付文件树**（当前任务 `交付/` 的文件，PDF 与常见位图内嵌预览、所有文件可下载，`中间/` 默认折叠）、**一键打包交付**（把 `交付/` 根目录的 DWG 连同 PDF/清单打成交付包）、长任务进度与取消、常用命令重跑（**AutoCAD 忙时自动进入命令队列**，可看位次/取消队首）、**版本快照一键回滚**（先预演再二次确认）、**变更摘要**（操作时间线的写操作行标出 `图元 ↓2`/`文字 ↑1`，悬停看前后值）、**预演模式**（一个开关让支持 `dryRun` 的写操作默认只预演、不落盘）、调用统计（失败率/P50/P95/错误码 Top/7 天趋势）；
失败行会带结构化错误码（如 `BACKUP_FAILED`、`FILE_LOCKED`、`AUTOCAD_BUSY`），右上角「导出诊断」可下载环境/worker/最近错误的 JSON。
改完 `client.js` 后刷新页面（`Ctrl+R`）或重载插件即可看到新界面。

## 安全与数据保护

- **写操作前自动备份**：备份到当前任务 `中间/备份/<图纸>-<时间>.dwg` + `.json` 元数据，可用 `cad_snapshot` 查看/回滚（显式的 `save`/`save_as`/`export_dxf` 除外，交 AutoCAD 的 `.bak`）；
- **备份 fail-closed**：备份写不出来时直接中止（`BACKUP_FAILED`），不会"没备份就改图"；
- **事务**：`cad_transaction begin/commit/rollback` 把多步修改合成一个撤销点，工具失败自动回滚；
- **出图/交付在临时副本上操作**：`export_pdf`、`cad_batch_plot`、`cad_package` 不修改源 DWG；
- **结构化错误与恢复**：AutoCAD 卡住/忙时自动重试、Esc 恢复，错误带 `[ERROR_CODE]` 前缀便于 Agent 选择下一步；
- **国标模板不覆盖用户文件**，卸载插件时可选择保留或只删除插件安装且未被修改过的模板。

## 兼容性与已知限制（摘要）

- 仅支持 **Windows + AutoCAD 2026**；同一插件进程内工具串行执行；执行期间不要手动操作 CAD 窗口。
- 出图依赖 AutoCAD 的 `DWG To PDF.pc3` / `PublishToWeb PNG.pc3`，不同机器的纸张/边距可能略有差异；`export_pdf` 的 1:1 越界预检按本机实测的 DWG To PDF 边距（X 各 5 mm / Y 各 17 mm）判断，其它打印设备跳过预检。`cad_batch_plot` 模型模式只按 1:1 出图（显式 `scale ≠ 1:1` 默认报 `BATCH_PLOT_SCALE_UNSUPPORTED`，`DSH_AUTO_CAD_BATCH_SCALE=warn` 回旧行为）；`cad_plot_style apply` 的 `paper` 被设备拒绝时默认 `paperApplied:false` + `mediaRejected:true` + `hint`，需要硬失败传 `strict:true`，或传 `switchDevice:true` 先切到 `DWG To PDF.pc3`。
- `cad_batch_plot`/`cad_package` 逐张出图较慢（每张约 4–6 秒）；大图（>20000 图元/布局）的体检/对比会明确提示截断。
- PDF 工具只支持经典 xref 结构的 PDF，不支持加密 PDF；`cad_pdf stamp` 只支持 Latin-1 水印。
- 完整 60+ 条限制见 **[docs/limits.md](docs/limits.md)**。

## 开发与测试

本插件零运行时依赖（Node 20.11+ 仅用于开发）。

```bash
npm test                                  # 离线测试（不需要 AutoCAD）
$env:DSH_AUTO_CAD_IT = "1"; npm run test:integration   # 需要 AutoCAD：在临时图纸上跑完整链路
```

- 常驻 worker 会缓存已加载脚本：改 `index.js`/`client.js` 后在插件页重载插件；改 `cad-worker.ps1`/`dump.lsp`/`review.lsp` 后等 worker 重启。
- 集成测试会创建并关闭**临时图纸**，不会碰你的图纸；出图步骤可能触发系统 PDF 阅读器打开测试 PDF，建议无人值守时运行。
- 发版：`node scripts/release.mjs patch|minor|major`（GitHub + CNB 双远端，自动打 tag、附件校验；升版本时会把本 README 的首屏版本号、version 徽章和「当前版本」一起同步，测试/提交失败会一起还原；详见脚本头部说明）。

## 版本与更新

- 当前版本：**v0.45.0**（2026-12）
- 版本号规则：`package.json` 是唯一版本源；本 README 的首屏版本号、version 徽章与上面的「当前版本」由发版脚本自动同步，`npm test` 会校验它与 `package.json` 一致（防止文档版本漂移）。
- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 发布包与历史版本：[GitHub Releases](https://github.com/HCY-PNG-png/dsh-auto-cad/releases)

近期版本重点：
- **v0.45.0**：A1+A2+A3+A4「出图可信」——A1：`-PLOT` 的线宽/打印样式答案不再写死，改为**默认跟随布局页面设置**（`plotWithLineweights` / `plotWithPlotStyles` / `styleSheet`），`cad_plot_style apply` 设的样式表第一次真正生效，PDF 里终于有真实线宽（旧版全部 `w 0`）；`cad_batch_plot` 逐张跟随、`cad_preview` 线宽跟随。新增 `plotStyle` 与 `.ctb` 预校验（缺失报 `PLOT_STYLE_NOT_FOUND` 并列出可用样式，不再停在提示符），`DSH_AUTO_CAD_PLOT_ANSWERS=legacy` 可回退旧答案；三种 profile 的提示序列（17/19/16 答）已在 AutoCAD 2026 真机核对。A2：`export_pdf` 出图前按成品尺寸预检可打印区，1:1 内容越界**默认硬报 `PLOT_CONTENT_CLIPPED`**（不再静默交付被裁的图），`autoFitPaper:true` 打大一号图幅再裁回请求页面、`marginMm` 留白边、`DSH_AUTO_CAD_PLOT_OVERFLOW=warn` 可回退；每次出图后回读成品 PDF，返回 `pageSizeMm` / `mediaApplied` / `contentBBoxMm` / `contentCoverage`，`media` 改为设备实际值（X5），不一致/内容占比过低分别告警 `PLOT_MEDIA_MISMATCH` / `PLOT_CONTENT_SHRUNK`；`cad_layout export` 同样支持。A3：`cad_pdf info` 报 PDF 事实（`pageSizesMm` / `contentBBoxMm` / 真实 `lineWidths`，前 50 页），新增 `cad_pdf {action:"render"}` 把某页渲成 PNG；**出图与批量的预览 PNG 改为从成品 PDF 渲染**（`autoFitPaper` 裁切后、批量逐张裁切后），`previewSource` 如实报来源，失败回退旧光栅 + `PREVIEW_FALLBACK_RASTER`，`DSH_AUTO_CAD_PREVIEW_FROM_PDF=0` 回旧链路。A4：`cad_batch_plot` 返回 `finalPdf`、`pageSizeBasis:"cropped-content"` 与 `devicePageSizeMm`（交付页/设备页分开），支持单数 `drawing` 别名，模型模式非 1:1 的 `scale` **默认报 `BATCH_PLOT_SCALE_UNSUPPORTED`**（`DSH_AUTO_CAD_BATCH_SCALE=warn` 回退旧行为并返回 `scaleApplied:false` / `effectiveScale:"1:1"`）；`cad_plot_style apply` 逐布局报 `paperApplied` / `mediaRejected` / `deviceName`，新增 `switchDevice:true`（媒体被拒时先切到 `DWG To PDF.pc3` 再设图幅）与 `strict:true`（图幅未生效直接 `ok:false`），`saved:true` 不再单独代表成功（`savedWithRejectedPaper`）。工具/worker op/面板路由数不变。详见 CHANGELOG。
- **v0.44.0**：C3 浅版「时间线复制可复现提示词」——操作时间线每行新增 ⧉ 按钮，点一下把该次调用的工具名 + 参数 JSON + 记录工作区 + 任务名拼成提示词复制到剪贴板，粘贴回主对话即可按原参数重跑；参数由 token 保护的 `POST /dsh-auto-cad/operation-prompt` 返回，`/panel` 仍不带参数/路径；只对可重跑的行显示，参数超长会截断并提示改用 ↻。面板路由 15→16，工具/worker op 数不变；全量「跳回会话」依赖 DSH API，未做。详见 CHANGELOG。
- **v0.43.1**：C1 收口补丁（**无行为变化**）——发版后补做的真机 UI 验收随包留档（真实 Chrome + 真实面板路由 + 真实 AutoCAD，证据与结论见 `docs/verification/c1-ui-acceptance.md`），并补 `queue-cancel` 路由端到端、丢唤醒被动等待、`test-host-safety` 并行 flake 三处测试缺口；37 工具 / 40 worker op / 15 条面板路由不变。详见 CHANGELOG。
- **v0.43.0**：面板「命令队列（C1）」——AutoCAD 忙（长任务/打包/体检/回滚/另一条重跑）时点重跑不再报 409，而是进入进程级 FIFO：面板在长任务卡片下方显示位次、工具、参数摘要、等待时长，**只队首可取消**，空闲后按位次依次执行；队列命令走与对话调用同一条 `runTool` 链路（事务守卫/时间线/变更摘要/预演开关照常），执行失败会以「队列命令失败」提示，删除任务会清空该任务的排队项，重载插件在队列非空时拒绝（避免丢命令）。新增 `POST /dsh-auto-cad/queue-cancel`，面板路由 14→15，工具/worker op 数不变；`DSH_AUTO_CAD_NO_PANEL_QUEUE=1` 可恢复旧的 409 行为。详见 CHANGELOG。
- **v0.42.0**：面板两项收尾——**变更摘要（A2 轻量版）**：操作时间线的写操作行标出 `图元 ↓2` / `文字 ↑1`（悬停看 `1495 → 1493（-2）`），四个图纸级计数器靠只读 `fingerprint {counts:true}` 前后各采样一次，读操作/预演/失败不采样、换图纸自动丢弃；**预演模式（A3）**：标题下一行开关，打开后支持 `dryRun` 的 8 个工具在没传布尔 `dryRun` 时默认只预演、不落盘（显式 `dryRun:false` 优先，预演失败也不会回滚你未提交的事务），时间线带「预演」chip，开关状态跨刷新/重载保留、多会话按最新切换收敛。面板路由 13→14，工具/worker op 数不变；详见 CHANGELOG。
- **v0.41.0**：面板「交付体检（B2）」——一次点击串跑 9 项只读检查（当前图纸、字体、GB 图层/标注/文字样式、标题栏图名、图幅/打印样式、外部参照，加上本任务的交付产物、版本快照与明细表），给出「可以交付 / 有建议 / 还不能交付」的结论与逐条修复提示词（复制给 AI 即可），检查不修改图纸、不写时间线。阈值先按「建议级」：只有 `交付/` 为空算阻断。面板路由 12→13，工具/worker op 数不变；详见 CHANGELOG。
- **v0.40.0**：面板「交付文件树（B1）」与「一键打包交付（B3）」发布——当前任务 `交付/` 的文件可在面板内预览/下载（`中间/` 默认折叠）；标题右侧「打包交付」一键生成 PDF+DWG+ZIP 交付包（支持当前图纸回退、来源/工作区绑定、与其它面板操作互斥）。面板路由 11→12，工具/worker op 数不变；另修复 `cad_batch_plot`/`cad_package` 只传 paths 时的 v0.36.0 回归；详见 CHANGELOG。
- **v0.39.0**：面板三件套发布——**版本快照一键回滚（A1）**（列当前任务快照、先预演再二次确认、planToken 绑定预览与确认）、**环境健康条（C2）**（标题下一行红黄绿，六项检查与可操作建议，AutoCAD 侧后台缓存探测）、**调用统计（D1）**（最近 100 条操作的失败率/P50/P95/错误码 Top/7 天趋势）。面板路由 10→11，工具/worker op 数不变；详见 CHANGELOG。
- **v0.38.5**：纯文档/测试补丁：修正 v0.38.4 文档中 save=false 与 hint 的口径（hint 只在请求保存但没落盘时出现），收紧 LISP/safearray 静态护栏的匹配方式，加固集成夹具健壮性。
- **v0.38.4**：`cad_plot_style` 保存失败改为结构化返回（`saved:false` + `saveErrors` + 逐图结果保留，宿主补中文提示）；4 个 LISP 行文件生成器重构（`vl-catch-all-apply` + 无条件 `close`，用户值里的 `__OUT__` 等字面量原样写入）；`cad_batch_attr` 首次进入集成覆盖。
- **v0.38.3**：新增英文 README（`README.en.md`）与「English | 中文」语言切换；GitHub Issue/PR 模板与社交预览图；仓库界面深色模式架构图自适应。
- **v0.38.2**：README 增加「与 DeepSeek / Autodesk 官方无关」的安全声明（首屏提示 + 文末声明与商标归属）；发布包内 README 同步更新。
- **v0.38.1**：`docs/architecture.html` 版本/工具数/路由数纳入自动校验、3 条测试强度强化（pwsh7 提示纯函数断言、发版行为断言、大小写改名双向/负路径断言）、`cad_diff` 缺失布局 `totalCount` 归一为 null、xref 按需 findfile、clean 重复键性能。

## 许可证与声明

本项目采用 **MIT License**，可自由使用、修改、分发与商用（保留版权与许可声明即可），详见 [LICENSE](LICENSE)。

- **与官方无关（重要）**：本项目是独立维护的第三方开源项目，**与 DeepSeek（深度求索）官方没有任何隶属、合作、授权或背书关系**，也**与 Autodesk（AutoCAD 官方）没有任何隶属、合作、授权或背书关系**；未获得两家公司的赞助、认可或技术支持。
- **商标归属**：AutoCAD、Autodesk 是 Autodesk, Inc. 的商标；DeepSeek、DeepSeek Harness 等名称归深度求索所有。文中出现仅用于说明兼容/运行环境，不代表关联、授权或背书。
- **安全与风险**：插件直接操作**真实图纸与 AutoCAD 进程**，请在受控环境使用、保持版本备份（`cad_snapshot`），重要交付前人工复核；按 MIT 许可「按现状」提供，不提供任何担保，使用风险自负。
