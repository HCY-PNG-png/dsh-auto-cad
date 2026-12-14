# v0.47.0 判决定稿 · 验收、复审与发布记录

> 日期：2026-12-14　|　版本：**v0.47.0**　|　基线：v0.46.1（tag `v0.46.1` / commit `dea4ca2`）
> 范围：C0 工具面预算、C1 四态判决、C2 `cad_finalize` 硬闸门、C3 `delivery.json` 与文件指纹、C4 负能力矩阵、C5 文档/复审/发版。
> 结论：**通过**。工具 **38** / 面板路由 **16** / worker op **41** / 工具面 **33,202 ≤ 33,500**；离线 14 套件 **4,504** 断言 0 失败；负能力 8 场景、同源 `/panel` 灰条与 AutoCAD 2026 真机均通过。发布信息见文末 §10。

## 1. 最终结果

| 指标 | 基线 v0.46.1 | v0.47.0 最终 | 说明 |
|---|---:|---:|---|
| 工具数 | 37 | **38** | 新增 `cad_finalize`；工具面 33,202（`cad_finalize` 649） |
| 面板路由 | 16 | **16** | 无新增 |
| worker op | 41 | **41** | 判决/指纹/清单都在宿主侧 |
| 离线断言 | 4,171 | **4,504** | 14 套件；C0 +1、C1 +53、C2 +102、C3 +115、C4 +40、C5 复审回归 +22 |
| `test-host` | 2,156 | **2,372** | C1–C4 累积 + C5 复审回归 20 条 |
| `test-catalog` | 964 | **1,018** | C0/C1/C2/C3 累积 + C5 复审回归 2 条 |
| `test-host-safety` | 464 | **526** | C3 +22、C4 +40 |
| 真机 `cad_finalize` | — | **5 场景全过** | C2：干净 pass、未保存/无标注/缺字体/缺项 blocked |
| 真机 `delivery.json` | — | **28 项断言全过** | C3：7 个交付文件 `certutil` 复算 **7/7** 一致 |
| 真机负能力 | — | **6 场景 / 22 项脚本断言 / 0 失败** | C4：空交付/仅 PNG/缺项/无标注/缺字体均被拒 |

离线套件最终分布：`test-host` 2,372 + `test-catalog` 1,018 + `test-host-safety` 526 + 其余 11 套件 588 = **4,504**。
最终日志：`中间/v0.47.0-c4/offline-final.log`（C4 收口）与 `中间/v0.47.0-c5/offline-final.log`（C5 发版前复跑）。

## 2. 契约变化总览

### 2.1 C1 四态判决

- `preflightItem` 接受 `ok` / `warn` / `fail` / `unknown`，**非法/未知状态归一 `unknown`**（旧版折成 `warn`）。
- `preflightVerdict` 增加 `unknown` 计数，优先级 **`unknown` > `blocked` > `review` > `ready`**；`summary` 只增字段，旧 payload 兼容。
- 检查抛错、超时/预算跳过、打印样式目录未读、任一外部参照未解析 → `unknown`；`AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC` 的运行级拒绝 payload 带 `verdict:"unknown"`。
- 面板：第四色灰条「**没查完，不能作为交付依据**」、灰色「未查」chip/圆点；`preflightStatusOf` 未知值归一 `unknown`，`preflightVerdictOf` 缺 `summary.unknown` 按 0。
- 一版回退：`DSH_AUTO_CAD_PREFLIGHT_UNKNOWN=legacy` 把清单行/清单 verdict 的 `unknown` 折回 `warn`（结论回三态），v0.48.0 删除；`AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC` 等运行级拒绝没有清单 summary，仍显式返回 `verdict:"unknown"`。

### 2.2 C2 `cad_finalize`

`cad_finalize { drawing?, require?, profile?, save? }`（参数全可选，不在 core 工具集）：

- **成功只有一种形态**：`ok:true, verdict:"pass", profile, task, summary, checks, evidence, media, elapsedMs`（`require` 非空时带 `required`，有未核对文件时带 `not_checked`）。
- **不通过一律抛 `[DELIVERY_BLOCKED]`**，`error.details = {verdict:"blocked"|"unknown", profile, task, summary, checks, reasons, missing, media, evidence, not_checked, elapsedMs}`；**没有 `ok:false` 第三态**。
- **13 项判决**（`require` 时追加 2 项）：`drawing.file / sheets / units / dimensions / titleblock / fonts / layers / lineweights / xref / scale` + `deliverables` + `deliverables.drawing/pdf`。优先级 **unknown > blocked > pass**，`warn` 不阻断；字体缺失、无标注、没图名等可读事实 → `fail`；AutoCAD 不可用/无打开图纸/读不到 → `unknown`。
- `require` 只收 `drawing`/`pdf`（重复/未知/空数组 `[INVALID_ARGUMENT]`；缺项 `[DELIVERY_BLOCKED]` + `missing:["drawing"]`）；`profile` 只支持 `delivery`；`save` 默认 `false`（只读取证），`true` 先 `cad_file {action:"save"}`（继承 B3 备份策略；`cad_finalize` 不暴露 `noBackup` 参数，要关闭备份用 `DSH_AUTO_CAD_NO_BACKUP=1`，或先单独 `cad_file {action:"save",noBackup:true}` 再用 `cad_finalize save:false`）。
- `evidence[]` 扫当前任务 `交付/`（≤200 文件）记相对 `path` + `bytes` + 流式 `sha256` + `kind`；`media` 取活动布局 `canonicalMediaName`（可为 `null`）。evidence 读不到的文件只进 `not_checked`，不改内容判决。

完整参数表、13 项判决表与用法见 [docs/guide.md](../guide.md)「交付硬闸门」；边界见 [docs/limits.md](../limits.md)「v0.47.0 C2」。

### 2.3 C3 `delivery.json` 与文件指纹

`cad_package` 成功落盘后（生成 ZIP 前）与 `cad_file {action:"export_pdf"}` 成功且输出在当前任务 `交付/` 内时，覆盖写 `交付/delivery.json`（schema 1）：

```json
{
  "schema": 1,
  "generated": "ISO 时间",
  "verdict": "pass|blocked|unknown",
  "files": [{ "path": "交付/…", "bytes": 123, "sha256": "…", "kind": "pdf|dwg|dxf|txt|zip|json|…" }],
  "checks": [{ "id": "…", "status": "ok|warn|fail|unknown", "detail": "…" }],
  "not_checked": [{ "id": "…", "reason": "…" }]
}
```

- `files[]` 是写入时当前任务 `交付/` 的有限快照（≤200 文件、深度 4），**不含根清单自身**；`cad_package` 还排除即将改写的目标 ZIP（自指哈希不稳定）。包内嵌套的 `delivery.json` 与旧 ZIP 按普通文件记录。`process` 在 v0.47.0 为可选且不伪造。
- 检查项：`files.fingerprint`（无交付物 fail；文件哈希失败、目录/子目录/条目枚举失败或截断 unknown）、`package.outputs`（硬失败 fail、仅 `pdf-warning` warn）、`export.pdf`（缺失/空/非 `%PDF-` fail、读不到 unknown）；`not_checked` 总含 `content.verdict`（**指纹不等于内容合格**），打包含 `package.zip`，读取/截断追加 `files.sha256` / `files.scan`。
- 判决同优先级 **unknown > blocked > pass**；原子写（同目录临时文件 + rename）失败只清理临时文件，旧清单与其它交付物不变；写清单失败只 warning + `deliveryManifest:{ok:false,error}`，不使已成功的出图/打包变失败。
- 面板：根 `交付/delivery.json` 标 `manifest:true` / `kind:"manifest"`、只下载不预览；`manifestCount` / `deliverableCount` / `deliverableBytes` 独立计数；体检与 `cad_finalize` 的交付物计数排除清单。ZIP 顶层包含与磁盘**逐字节一致**的 `delivery.json`。
- 一版回退：`DSH_AUTO_CAD_DELIVERY_JSON=0` 不写清单、不夹带旧清单、不删旧清单，v0.48.0 删除。

字段、检查表与复算方式见 [docs/guide.md](../guide.md)「交付清单 `delivery.json` 与文件指纹」；边界见 [docs/limits.md](../limits.md)「v0.47.0 C3」。

## 3. 基线与逐批复验

| 批次 | 主要变化 | 离线断言 | 关键证据 |
|---|---|---|---|
| 开工基线 | v0.46.1 | 4,171 | `中间/v0.47.0-c0/baseline-offline.log`；C4 开工基线 4,442 见 `中间/v0.47.0-c4/baseline-offline.log` |
| C0 | 37 工具描述瘦身，为第 38 个工具预留 900；不增删工具 | 4,172（+1） | 工具面 33,465 → **32,553**；`中间/v0.47.0-c0/预算方案.md`、`before/after.json` |
| C1 | 四态 `unknown` + 面板第四灰条 + 旧 host 兼容 + legacy 回退 | 4,225（+53） | `中间/v0.47.0-c1/验收记录.md`；灰条截图 P1 |
| C2 | 第 38 个工具 `cad_finalize` + 13 项判决 + 真机 5 场景 | 4,327（+102） | `中间/v0.47.0-c2/验收记录.md`；工具面 33,202；`real-finalize.mjs` |
| C3 | `delivery.json` schema 1 + 流式 sha256 + 原子写 + 面板/ZIP + 回退 | 4,442（+115） | `中间/v0.47.0-c3/验收记录.md`；`real-delivery.mjs` |
| C4 | 负能力断言 +40、基线对照、同源 `/panel`、真机负能力复验 | **4,482（+40）** | `中间/v0.47.0-c4/验收记录.md`；`after-c4.json`；`real-negative.mjs` |
| C5 复审回归 | 独立复审修复 H1 样式目录空/不完整、H2 交付扫描不可读条目、M1 截断误判、L3 事务提示等；`test-host` +20、`test-catalog` +2 | **4,504（+22）** | 本文件 §9；`中间/v0.47.0-c5/offline-final.log`、`acl-scan-probe.json` |

C0 工具面明细：before `33,465`，after `32,553`（为 `cad_finalize` 预留 900 后 33,453 ≤ 33,500）；C2 落位后实测 `cad_finalize` 649、38 工具合计 **33,202**，C3/C4 不变。工具面门禁在 `scripts/test-catalog.mjs`。

## 4. 负能力矩阵对照（C4）

统一探针 `中间/v0.47.0-c4/c4-probe.mjs` 对 v0.46.1 导出源码、C3 开工前工作区与 C4 后工作区跑同一输入：

| 场景 | v0.46.1 基线 | 修复后（C4 后） | C4 断言 |
|---|---|---|---:|
| AutoCAD 未连接（面板） | 409 `AUTOCAD_UNAVAILABLE`，payload **无 `verdict`** | 409 + `verdict:"unknown"` | 面板 4 + finalize 4 |
| 空交付目录 | 无 `cad_finalize` 能力 | `[DELIVERY_BLOCKED]` / blocked；`deliverables` fail +「还没有产物」 | 4 |
| 目录里只有 PNG | 无 `cad_finalize` 能力 | `[DELIVERY_BLOCKED]` / blocked；`deliverables` fail | 4 |
| DXF 存在但读不了 | 无指纹能力 | `delivery.json` `files.fingerprint:unknown`；DXF 不在 `files[]`；`not_checked` 记 `files.sha256`；解锁后恢复 | 7 |
| 标题栏/文字样式字体缺失 | 无 `cad_finalize` 能力 | `[DELIVERY_BLOCKED]` / blocked；`drawing.fonts` fail（error 级） | 4 |
| `require:["drawing"]` 但只有 PDF | 无 `cad_finalize` 能力 | `[DELIVERY_BLOCKED]` / blocked；`missing:["drawing"]` | 4 |
| 面板 9 项里 2 项 unknown | 折入 warn：`review` / unknown 计数 0 | **unknown / 计数 2 / 不并入 warn / 绝不 ready** | 4 |
| 无标注线框图 | 无 `cad_finalize` 能力 | `[DELIVERY_BLOCKED]` / blocked；`drawing.dimensions` fail | 4 + 真机 |

> 说明：C1–C3 已把多数产品行为修正到期望；因此「修复前」取 v0.46.1 tag 作为历史基线，「C3 开工前」确认既有实现。C4 批新增的是断言、真实浏览器证据与真机复验，**没有改产品代码**。证据：`baseline-v0461.json`、`baseline-c3-before.json`、`after-c4.json`。

## 5. 面板浏览器证据

### 5.1 C1 组件级灰条证据

脚本 `中间/v0.47.0-c1/render-panel.mjs` 用与 `test-catalog` 相同的 vm 沙箱加载真实 `client.js`，调用真实 `PreflightSection` + `PANEL_CSS`，再用真实 Chrome 159 headless 截图：

| 文件 | 内容 | SHA256 |
|---|---|---|
| `中间/v0.47.0-c1/panel-unknown.png` | 9 项 / 2 项 unknown → 灰条「没查完，不能作为交付依据：9 项中 5 通过 · 2 条建议 · 2 项未查」 | `1DF21207…43DF85` |
| `中间/v0.47.0-c1/panel-legacy-host.png` | 旧 host payload（无 `unknown`）→ 三态正常显示 | `221F285A…9DB03EC` |

边界：组件级 harness，不是完整 DSH 面板外壳；用于锁死第四色/文案/行状态。

### 5.2 C4 同源 `/panel` 证据

脚本 `中间/v0.47.0-c4/render-panel-same-origin.mjs`：

1. 隔离 `LOCALAPPDATA` 后导入当前 `index.js`，真实 `panelPreflightResponse()` 跑 9 项（字体、外部参照两项工具失败）→ `summary = {total:9, ok:5, warn:2, fail:0, unknown:2, verdict:"unknown"}`；
2. 用 `__test.registerPanelRoutes()` 注册真实 16 条路由，调用真实 `/dsh-auto-cad/panel` 的 `resource` handler 得到响应（`panel-payload.json`）；
3. 真实 Chrome **159.0.8154.58** + 真实 `client.js` + React/ReactDOM 18.3.1 UMD，挂载真实 `CadPanelSlotEntry`；页面同源 `fetch('/dsh-auto-cad/panel')`。

实测 DOM：`.cadp-pf-summary.cadp-pf-summary-unknown`，横幅「**没查完，不能作为交付依据：9 项中 5 通过 · 2 条建议 · 2 项未查**」；「字体」「外部参照」两行「未查」；无 `.cadp-pf-summary-ready`，`window.__c4Errors`/CDP 错误为 0，资源时间线含同源 `/dsh-auto-cad/panel`。

| 文件（`中间/v0.47.0-c4/`） | 规格 / 说明 | SHA256 |
|---|---|---|
| `panel-unknown-same-origin.png` | 体检区 1064×669，主图 | `2bfcd3a7d8862240acc9c5ee79e42d06211f0db0d20d5b88cda7eea52bae2d04` |
| `panel-unknown-same-origin-full.png` | 整页 1360×1869 | `0935e7c4537fa4a5f92ccb5e370e1feca610e66a816895b0c8c62704f13d80fc` |
| `panel-unknown-same-origin.json` | 机器可读断言、DOM 与哈希 | `f9d2997fa34561b4404f510601f3cc41b9f030f2149da42bb778b8f88c4281eb` |
| `panel-unknown-same-origin.html` | 渲染后的 DOM | `6231745264c8de67f2d554a9df1d4e6ee4193eeadf1d7d39838f17a0d4a1ec09` |
| `panel-payload.json` | 真实 `/panel` resource 响应 | `6229faffcb19741702634897b81fb35a80a43c43b4bc5c2d5db9e565911ec024` |

**边界**：这是独立同源 harness：真实 `client.js`/CSS/组件与真实插件 `/panel` handler，但不加载完整 DSH 应用外壳/侧栏/会话；不替代在真实 DSH 窗口里的人工点击。全页截图顶部 DSH 版本红条是独立宿主没有 DSH 运行时所致，不影响灰条证据。

## 6. AutoCAD 2026 真机证据

环境：Windows、AutoCAD 2026 **R25.1.164.0.0**、Node v24.17.0、Chrome 159.0.8154.58；真机脚本都使用临时工作区、只关闭自己保存的临时图纸，保留用户原有图纸。

| 批次 | 脚本 / 证据 | 结果 |
|---|---|---|
| C2 `cad_finalize` | `中间/v0.47.0-c2/real-finalize.mjs`，`real-machine.json/log` | 5 场景全过：干净交付 **pass**（13 ok / 0 warn）；未保存修改 blocked（`save:true` 后 pass 且留改前备份）；无标注线框图 blocked（`drawing.dimensions` fail）；缺字体 blocked（`drawing.fonts` fail）；`require:["drawing"]` 仅 PDF blocked + `missing:["drawing"]`。`evidence.sha256` 与 `certutil` 独立复算一致。 |
| C3 `delivery.json` | `中间/v0.47.0-c3/real-delivery.mjs`，`real-machine.json/log` | 28 项断言全过：`export_pdf` 生成清单（schema 1 / pass）、`cad_package` 重写并内嵌 ZIP、再次单文件出图覆盖；关闭图纸后 `certutil` 复算最终清单 **7/7 文件** 的 `bytes`/`sha256` 一致，清单自身摘要也一致；清单无绝对路径、不伪造 `process`。 |
| C4 负能力 | `中间/v0.47.0-c4/real-negative.mjs`，`real-negative.json/log` | **6 场景 / 22 项脚本断言 / 29 次工具调用 / 8 步 / 0 失败**：干净对照 pass；空交付、仅 PNG、`require:["drawing"]` 仅 PDF、无标注线框图（`drawing.dimensions` fail + `[DELIVERY_BLOCKED]`）、叠加缺失字体（`drawing.fonts` fail）均拒绝；原有 `Drawing16.dwg` 保持打开。 |

C4 负能力摘要（`real-negative.json`）：A 干净对照 `pass`；B 空交付 `blocked`（`deliverables` fail）；C 仅 PNG `blocked`；D `require:["drawing"]` 仅 PDF `blocked` + `missing:["drawing"]`；E 无标注线框图 `blocked`（`drawing.dimensions`/`drawing.titleblock` fail）；F 缺失字体 `blocked`（`drawing.fonts` fail，`cad_fonts missingCount=1`）。

## 7. 发版前门槛（C5）

| 门槛 | 结果 | 证据 |
|---|---|---|
| 全量离线 14 套件 | **4,504 ok / 0 FAIL / exit 0** | `中间/v0.47.0-c5/offline-final.log` |
| 真机集成测试 `DSH_AUTO_CAD_IT=1 npm run test:integration` | **ALL WORKER INTEGRATION TESTS PASSED**（exit 0；2 条非失败 skip：support-path/xref repair-pack 需专用夹具；复跑实例自带 `Drawing1.dwg` 被保留，故 no-document 分支跳过） | `中间/v0.47.0-c5/integration.log` |
| PowerShell 7 / Windows PowerShell 5.1 AST | **0 错误**（两版各解析 5 个脚本） | `中间/v0.47.0-c5/ast-pwsh7.log`（7.7.0）、`ast-ps51.log`（5.1.26100.10248） |
| `cad-worker.ps1` / `review.lsp` ASCII-only | **通过**（6 个 worker/LISP 文件无 ≥128 字节；`gb-uninstall-prompt.ps1` 保留 UTF-8 BOM） | `中间/v0.47.0-c5/ascii.log` |
| 计数 / 工具面 / 文档 / README 行数 | **通过**：工具 38 / 路由 16 / op 41 / 工具面 33,202；README **189 行**；`test-catalog` 1,018 ok、`test-host` 2,372 ok | `中间/v0.47.0-c5/offline-final.log` |
| C5 复审 ACL 实测（H2） | **通过**：真实 `icacls` 拒绝子目录读取后 `listDeliverableFiles.unreadable=1`、`files.fingerprint:unknown`、manifest `unknown`、体检交付/明细表 unknown；清理后目录已删除 | `中间/v0.47.0-c5/acl-scan-probe.json/log` |
| 独立复审 | **通过**：三轮只读复审，首轮 0 Blocker / 2 High / 2 Medium / 4 Low，修复后第三轮 **0 Blocker / 0 High / 0 Medium，可发布** | 见 §9 |

> 真机说明：复用长时间运行的 AutoCAD 实例连续跑集成时，本轮曾两次在绘图后出现瞬态断言（`export_pdf left the open drawing unsaved`、`could not open the Model space`）；关闭仅余的未修改空白图并冷启动 AutoCAD 后，同一测试完整通过（上表最终日志）。没有关闭用户已修改图纸；第一次通过的日志中 no-document 分支已实际执行。C5 未修改出图/保存逻辑（H1/H2 只读扫描与体检），该现象按既有真机环境瞬态记录。

## 8. 兼容、回退与已知边界

- **默认行为变化（breaking，已在 CHANGELOG 加粗）**：体检结论 `unknown` 不再视作可以交付；`cad_package`/`cad_file export_pdf` 默认写 `交付/delivery.json` 并在 ZIP 顶层嵌入同一份清单。两处都提供一版回退：`DSH_AUTO_CAD_PREFLIGHT_UNKNOWN=legacy`、`DSH_AUTO_CAD_DELIVERY_JSON=0`（v0.48.0 删除）。
- **旧 host/旧 client 兼容**：payload 只增字段；旧 host payload 缺 `unknown` 按 0，旧任务无 `delivery.json` 正常显示。新 host + 旧 client（浏览器缓存）会把 `unknown` 当 `warn` 显示，刷新页面即可。
- **`cad_finalize` 不等于完整内容回读**：不解析尺寸数值、不验齿轮参数、不做 DWG 回读（v0.48.0 的 `cad_deliver`）；`delivery.json` 只记录文件指纹，不证明图纸内容合格。`process` 不伪造。
- **扫描范围**：`交付/` 快照 200 文件 / 深度 4；超限/读不到 → unknown 或 `not_checked`；符号链接/锁文件跳过。`cad_finalize` 证据不可读只进 `not_checked`，不改内容判决（`require` 的文件就是被检查的对象）。
- **识别边界**：`cad_finalize` 的标注/比例扫 Model + 当前活动布局，标题栏仅模型空间；比例只认文字/ATTRIB 的 `a:b`；GB 图层/线宽是建议级 `warn`。详见 [docs/limits.md](../limits.md)。
- **浏览器证据边界**：C1 组件级、C4 同源 `/panel` harness；本轮未在完整 DSH 应用壳内手工点击，也没有修改用户面板历史（`LOCALAPPDATA` 重定向到临时目录）。

## 9. 复审收口

2026-12-14 发版前由独立只读复审员 `c5-reviewer` 做了三轮复审（通读未提交的全部代码/测试/文档差异、核对证据数字，并只读复跑离线门禁；未修改仓库）。首轮结论 **需修复后发布**：0 Blocker / 2 High / 2 Medium / 4 Low；修复后第三轮确认 **0 Blocker / 0 High / 0 Medium，可发布**。

| 级别 | 发现 | 处理 / 复核 |
|---|---|---|
| High H1 | 打印样式目录枚举失败被 worker 吞掉并返回空清单/部分清单，体检仍可给 `ok` / `warn` 而不是 `unknown` | worker `Get-PlotStyleCatalog` 标 `incomplete`，`Op-PlotStyle` 在 `styles` 与 `list` 返回顶层透传；宿主 `preflightPlotItem` 对「有样式名且 catalog 缺失 / `incomplete:true` / 可用样式清单为空」统一判 `unknown`。`test-host` +6（空清单、不完整清单、真实 worker 形状、仅 `styles.incomplete`）、`test-catalog` +2 静态门禁；审查第二轮发现首版只在宿主侧接了一半（`incomplete` 未从 worker list 返回透出），已补通并第三轮确认 |
| High H2 | 交付目录里有不可读子目录/条目时扫描静默跳过，清单可能漏文件仍 `pass`；`cad_finalize` 可能少算交付物 | `listDeliverableFiles` 返回 `unreadable` / `unreadablePaths`（readdir/realpath/stat 异常）；`collectDeliveryManifestFiles` 产生 `scanUnreadable` + `not_checked.files.scan`，`deliveryFingerprintCheck` 判 `unknown`；`collectFinalizeFacts` 置 `deliverableError`，交付/`require` 行变 `unknown`；体检交付/BOM 行也判 `unknown`。`test-host` +10；真实 `icacls` 拒读子目录探针通过（`中间/v0.47.0-c5/acl-scan-probe.json`：`unreadable=1`、manifest `verdict:"unknown"`、清理完成） |
| Medium M1 | 扫描截断且只看到非图纸文件时，`cad_finalize` 的 `deliverables` 错给 `fail` 而非 `unknown` | `finalizeDeliverablesCheck` 在 `truncated:true` 且无 DWG/PDF（含空扫描）时判 `unknown`；`require` 原本已按截断判 unknown；`docs/limits.md` 同步口径；`test-host` +3 |
| Medium M2 | 文档称 `cad_finalize {save:true}` 可用 `noBackup` 参数关闭备份，但 schema 只有 4 个参数，参数会被静默丢弃 | 按冻结接口修文档：明确 `cad_finalize` 不暴露 `noBackup`，要关闭备份用全局 `DSH_AUTO_CAD_NO_BACKUP=1`，或先单独 `cad_file {action:"save",noBackup:true}` 再 `cad_finalize save:false`；CHANGELOG/guide/limits/本文/任务清单一并统一 |
| Low L1 | `DSH_AUTO_CAD_PREFLIGHT_UNKNOWN=legacy` 不折运行级拒绝的 `verdict`，文档表述容易读成全部 unknown 都回退 | 文档明确该开关只用于清单行/清单 verdict；`AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC` 等没有 summary 的运行级拒绝仍显式带 `verdict:"unknown"` |
| Low L2 | 验收文档把 4,171 开工基线错指向 C4 的 4,442 日志 | 改为 `中间/v0.47.0-c0/baseline-offline.log`，C4 基线 4,442 另注 |
| Low L3 | 活动事务中 `cad_finalize save:true` 已成功保存但 blocked 时，通用事务文案仍说「这次调用没有修改图纸」 | `runFinalize` 在保存成功且 blocked 时设 `savedBeforeBlocked:true`；wrapper 文案改为「已保存到磁盘，但判决未通过，不会自动回滚」；`test-host` +1 |
| Low L4 / 后续 | README.en 201 行（中文 README 189 行，门禁只约束中文版）；`panelDeliverablesPayload` / `panelPackageSourceFiles` 仍未消费 `scan.unreadable`（面板文件树可能显示不完整列表、根目录不可读时一键打包可能回退到活动图纸） | README.en 与 HEAD 相同、无回归，行数预算口径不变；面板自身消费 `scan.unreadable` 属既有行为，不影响本轮 gate/manifest 契约，留待 v0.48 处理 |

**复审三轮结果**：第一轮 0 Blocker / 2 High / 2 Medium / 4 Low；第二轮确认 H2/M1/M2/L1/L2/L3 修复有效、H1 只剩 `incomplete` 透传未接通；第三轮确认 H1 透传 + 真实形状断言与静态门禁补齐，**0 Blocker / 0 High / 0 Medium，可发布**。复审后独立复跑 `npm run test:offline`：**4,504 ok / 0 FAIL / exit 0**（`test-host` 2,372 / `test-catalog` 1,018 / `test-host-safety` 526 / 其余 588）。

## 10. 发布记录

**2026-12-14 已发布 v0.47.0**（`node scripts/release.mjs minor --yes --no-npm --verify-download`，退出码 0；日志 `中间/v0.47.0-c5/release.log`）。

| 项 | 结果 |
|---|---|
| 版本 / 提交 | tag **`v0.47.0`** → commit **`17c19583ed813b6dfe49de7e744f9441e4e08a12`**（`chore: v0.47.0`）；功能与文档提交 `debd14a`（`feat: v0.47.0 判决定稿…`）。本地与 `origin`、`cnb` 的 `master`/tag 已同步 |
| 双端 Release | [GitHub Release v0.47.0](https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.47.0)、CNB Release `2132440106648248320`（<https://cnb.cool/edge-avoidance/dsh-auto-cad/-/releases>）；两边说明均含 npm 链接与 Trusted Publishing 说明 |
| Release 附件 | `hcykksk-dsh-auto-cad-0.47.0.tgz`，**1,451,626 字节**，SHA256 **`70DB1CDF3A3ABCA0E4F4F35D7FD06DF7D0DD6C5EBFAC97D791B4D73179B42209`**；GitHub/CNB 上传后均下载回读并校验通过 |
| GitHub Actions `publish` | [run 49277558556](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49277558556)，**success**；`Publish to npm (OIDC)` 步骤 success，输出 `+ @hcykksk/dsh-auto-cad@0.47.0`、`Signed provenance statement…`（tag 触发，无 npm token） |
| GitHub Actions `ci` | [run 49277549848](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49277549848)，**success**（Node 20/22 offline tests + PowerShell syntax；托管 CI 的 AutoCAD job 按配置 skipped） |
| npm registry | **`@hcykksk/dsh-auto-cad@0.47.0` 已是 `latest`**；registry 记录 `time["0.47.0"]` = 2026-12-14T11:46:58Z（11:38:50Z 发布成功后约 8 分钟可见；本轮以轮询可见为准）。npm tarball 1,447,584 字节，SHA256 `b0c70226088d33e8297f8628150c0002e5670072886ab7ff81c439b52673fb84`，shasum `7130460c6d92b59740e02f99efd1e669db34ca52` |
| npm 包内容校验 | 从 registry `npm pack @hcykksk/dsh-auto-cad@0.47.0`：70 个文件，`package.json` 版本 **0.47.0**、描述含 38；`cad-worker.ps1` 含 `incomplete = [bool]$catalog.incomplete`，`index.js` 含 `runFinalize`，`docs/verification/v0470-decision.md` 随包（npm/Release 两侧字节因打包环境不同而不同，文件集相同） |

> 发布后回填说明：本文件 §10 的 Release 结果在 tag 之后的文档提交中补齐（npm tarball 内保留的是发版前版本；权威仓库见 `master`）。证据：`release.log`、`release-dryrun.log`、`publish-run-logs.zip`、`release-verification.json`（均在 `中间/v0.47.0-c5/`）。

## 11. 复跑入口

```powershell
# 离线（14 套件）
npm run test:offline

# 真机集成（AutoCAD 2026；不改用户图纸）
$env:DSH_AUTO_CAD_IT = "1"
npm run test:integration

# C4 负能力：基线→复验（不改工作区）
node 中间/v0.47.0-c4/c4-probe.mjs 中间/v0.47.0-c4/baseline-v0461-src 中间/v0.47.0-c4/baseline-v0461.json
node 中间/v0.47.0-c4/c4-probe.mjs . 中间/v0.47.0-c4/after-c4.json

# C4 同源 /panel 浏览器证据（真实 Chrome + client.js + React 18.3.1）
node 中间/v0.47.0-c4/render-panel-same-origin.mjs

# C2/C3/C4 真机复验脚本（会启动/使用 AutoCAD，任务均在临时工作区）
node 中间/v0.47.0-c2/real-finalize.mjs
node 中间/v0.47.0-c3/real-delivery.mjs
node 中间/v0.47.0-c4/real-negative.mjs
```

证据根：`中间/v0.47.0-c0/`、`中间/v0.47.0-c1/`、`中间/v0.47.0-c2/`、`中间/v0.47.0-c3/`、`中间/v0.47.0-c4/`、`中间/v0.47.0-c5/`（均不进发布包）。函数、字段与回退口径的权威文档仍是 [docs/guide.md](../guide.md)、[docs/limits.md](../limits.md) 与 [CHANGELOG.md](../../CHANGELOG.md)。
