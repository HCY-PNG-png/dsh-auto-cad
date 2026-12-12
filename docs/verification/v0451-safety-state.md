# v0.45.1 安全与状态 · 验收记录（B1 + B2 + B3 + B4 + B5 + B6 批次）

- 版本：v0.45.1（B1 交互命令硬拒绝 + B2 `abort`/`recover` 真校验 + B3 备份策略收敛 + B4 多文档路由统一 + B5 面板错误边界与空状态 + B6 `cad_inspect` 压线误报源；六个批次全部实施完成，待发版）
- 基线：v0.45.0（tag `v0.45.0`，commit `be812e7`）
- 机器：Windows 10 26H2（build 26300），AutoCAD 2026 R25.1 简体中文（`25.1s (LMS Tech)`），PowerShell 7.7.0，DSH 0.2.2-rc.5，Node 24.x
- B1 真机执行时间：2026-12-12 14:30:48–14:30:56（Asia/Shanghai，JSON `startedAt=06:30:48Z`/`finishedAt=06:30:56Z`），脚本约 8 秒，35 项断言全部通过
- B2 真机执行时间：2026-12-12 15:44:22–15:45:55（Asia/Shanghai，JSON `startedAt=07:44:22Z`/`finishedAt=07:45:55Z`），脚本 **93.5 秒，62 项断言全部通过**（含复审后新增用例；复审前一轮 57 项亦全过）
- B3 真机执行时间：2026-12-12 14:04（Asia/Shanghai，JSON `startedAt=06:04:03Z`/`finishedAt=06:04:21Z`），脚本 18 秒
- B4 真机执行时间：2026-12-12 17:21:55–17:22:27（Asia/Shanghai，JSON `startedAt=09:21:54Z`/`finishedAt=09:22:26Z`），脚本 **32.0 秒，71 项断言全部通过**（0 次瞬时重试；v3 收口后的最终一轮；此前 16:55 首轮 27.1 秒、17:14 复审轮 43.6 秒，均已被本次证据覆盖）
- B6 真机执行时间：2026-12-12 17:39:26–17:39:36（Asia/Shanghai，JSON `startedAt=09:39:26Z`/`finishedAt=09:39:36Z`），脚本 **约 10 秒，24 项断言全部通过**（首轮唯一失败是「DXF 50 存弧度」的换算 bug，见 §六 真机修正，修好后同一脚本 24/24 通过）
- B5 浏览器/真机执行时间：2026-12-12 19:29–19:59（Asia/Shanghai；基线 `B5-面板基线.json` 19:29、浏览器基线 19:32，复验 `B5-面板复验-浏览器.json` 19:58:46（同日 19:36 / 19:45 两轮同口径复跑，保留复审后的最新一轮），正常页回归 `B5-面板回归-浏览器.json` 19:59:02）。B5 是纯 `client.js` 批次，没有 AutoCAD 操作；DSH Web GUI 需要启动时打印的带 token 链接才能打开（无头浏览器直接访问返回 `dsh web authentication required`），所以沿用 C3 的验证口径：真实 Chrome headless + 真实 `client.js` + 真实面板 CSS + 真实 React 18.3.1 UMD + 同源代理真实 `/panel` 路由与真实面板状态
- B1 复验脚本：`中间/v0.45.1-b1-verify.mjs`（不进仓库；会自建/清理 `中间/v0451-b1验证工作区/`）
- B2 复验脚本：`中间/v0.45.1-b2-verify.mjs`（不进仓库；会自建/清理 `中间/v0451-b2验证工作区/`）
- B3 复验脚本：`中间/v0.45.1-verify.mjs`（不进仓库；会自建/清理 `中间/v0451验证工作区/`）
- B4 复验脚本：`中间/v0.45.1-b4-verify.mjs`（不进仓库；每次在 `中间/v0451-b4验证工作区/<时间戳>/` 自建 4 张图纸并在结束时关闭）
- B6 复验脚本：`中间/v0.45.1-b6-verify.mjs`（不进仓库；在 `中间/v0451-b6验证工作区/<时间戳>/` 自建 1 张图纸 + 4 个布局，跑完关闭）；修复前基线脚本 `中间/v0.45.1-b6-baseline.mjs`（同一组 fixture，用同一套工具调用记录旧版误报）
- B5 浏览器脚本：`中间/v0.45.1-b5-baseline.mjs`（记录并备份面板历史、删除全部任务记录）、`中间/v0.45.1-b5-clear-panel.mjs`（清空面板历史 + 重载插件，得到真实空白面板）、`中间/v0.45.1-b5-browser.mjs`（`baseline|verify|regress` 三个相位，起同源代理 + 真 Chrome 截图/取 DOM 结果）、`中间/v0.45.1-b5-restore-panel.mjs`（恢复面板历史并重载）；React 18.3.1 UMD 落在 `中间/b5-harness/`（dev-only，不进仓库）
- B1 原始证据：`中间/v0.45.1-基线/B1-真机复验.json` 与 `中间/v0.45.1-b1-verify.log`
- B2 原始证据：`中间/v0.45.1-基线/B2-真机复验.json`（62 项断言全部通过）
- B3 原始证据：`中间/v0.45.1-基线/B3-真机复验.json`（69 项断言全部通过）与 `中间/v0.45.1-verify.log`
- B4 原始证据：`中间/v0.45.1-基线/B4-真机复验.json`（71 项断言全部通过）与 `中间/v0.45.1-b4-verify.log`
- B6 原始证据：`中间/v0.45.1-基线/B6-真机复验.json`（24 项断言全部通过）与 `中间/v0.45.1-b6-verify.log`
- 基线证据（修复前）：`中间/v0.45.1-基线/B1-命令基线.json`、`中间/v0.45.1-基线/B2-recover基线.json`、`中间/v0.45.1-基线/B3-备份矩阵基线.md`、`中间/v0.45.1-基线/B4-路由基线.json`、`中间/v0.45.1-基线/B6-压线基线.json`
- B5 原始证据：`中间/v0.45.1-基线/B5-面板基线.json`（修复前：5 个任务 / 14 plots / 面板历史 50 条；状态文件里有 100 条操作，`/panel` 只暴露最近 50 条）；删光 5 个任务后仍剩 3 plots / 22 operations（无任务归属，见 `B5-面板基线-删任务后payload.json`），所以真正的空白面板还要清空历史。**空白面板的留存依据是修复前浏览器基线** `中间/v0.45.1-基线/B5-面板基线-浏览器.json`（`bodyTextLength:399`、无控制台错误）与 `B5-面板基线-空状态-无边界.png`
- B5 证据文件（注意过程记录与有效依据的区别）：`B5-清空面板.json` 是 19:43 的**第二次清空尝试**——宿主对同一插件 bundle 的第二次 `/reload` 返回 ok 但不重新 apply/不重读 `panel-state.json`，其 `after` 仍是 5 任务/14 plots/50 operations，**只有过程记录价值，不是空面板依据**；首次清空成功后的有效空白依据见上一条浏览器基线。`B5-面板复验-浏览器.json`（引导页 182 / 骨架 39 / 崩溃页 1013）与 `B5-面板回归-浏览器.json`（正常页 5472）为修复后证据；面板历史原文件备份 `中间/v0.45.1-基线/B5-panel-state-backup.json`，恢复结果 `中间/v0.45.1-基线/B5-面板恢复.json`（5 任务 / 14 plots / 50 operations 全部回来）

## 一、B1 交互命令硬拒绝：修复前 → 修复后（真机 35 项，0 失败）

| # | 探针 | 修复前（v0.45.0） | 修复后（v0.45.1 B1） |
|---|---|---|---|
| B1-A | `cad_command ["_.-PLOT _Y"]` | **20101 ms** 后 `[TIMEOUT]`，AutoCAD 停在提示符，拒绝前**已新增 1 份 `-command` 备份** | **0 ms** 返回 `[INVALID_ARGUMENT]`（带 `cad_file export_pdf`），`CMDACTIVE=0`，零新增备份 |
| B1-B | `-HATCH` / `_.OPEN` / `-XATTACH` | 放行后挂在提示符或弹对话框 | 拒绝，分别指向 `cad_hatch` / `cad_file {action:"open"}` / `cad_xref` |
| B1-C | `["_.ZOOM","_E"]` | 多元素数组整体豁免检查，发出去后停在提示符 | 拒绝（错误信息说明「多元素数组不再豁免」），零备份 |
| B1-D | `["_.ZOOM _E"]` | 放行、免备份 | 放行、`readOnly:true`、免备份 |
| B1-E | `["_.CIRCLE 0,0 5"]` | 放行 + 1 份备份 | 放行 + 执行前新增 1 份 `-command` 备份，图元数 2 |
| B1-F | 绕过宿主直接给 worker 发 `op=command` 的 `-PLOT` | worker 放行 → 挂起 | worker 自己拒绝（974 ms 含 PowerShell 启动），错误带 `never sent through the command line` 与 `cad_file export_pdf` |

断言要点：

1. **拒绝是宿主侧、备份之前**：`assertCommandsSafe` 在 `resolveBackupDirFor('cad_command')` 之前；A6 / B7 / C3 都断言备份份数不变（同一次调用里 `-PLOT`、`-HATCH`、`OPEN`、`XATTACH`、分两条 `ZOOM` 连续发生，份数始终是 1）。
2. **拒绝后 AutoCAD 仍可用**：A7 / F6 用 `cad_query {what:"variables", names:["CMDACTIVE"]}` 读到 0；没有出现「停在提示符」。
3. **放行路径没有被误伤**：D 段只读 `ZOOM` 免备份；E 段 `_.CIRCLE` 非只读并真的在执行前新增 `-command` 备份，说明备份策略与 B1 预检顺序正确（预检放行 → 只读判定 → 备份 → 发送）。
4. **worker 纵深防御**：F 段用 `powershell.exe -File cad-worker.ps1 -RequestFile` 直接发同一条命令，worker 自己拒绝（不依赖宿主），证明绕过宿主的调用也挂不住 AutoCAD。
5. **真机发现（清单 B1.4 修正）**：`-LAYER`/`-DIMSTYLE`/`-STYLE` 仍被预检放行，但单条 `SendCommand` 收不了尾——`-LAYER` 的「输入选项」循环需要空 Enter，而 `""` 在命令行是字面量、`\r` 会被 worker 末尾的 Enter 吃掉；实测 `-LAYER _S 0 _C 1 0 ""`、`-LAYER _S 0 _C 2 0\r` 都停在提示符直到超时。这三个命令应改用 `cad_layer`/`cad_dim`/`cad_standard` 或 `cad_lisp` 的 `(command …)`；真机「放行 + 备份」用例因此改用 `_.CIRCLE 0,0 5`，B1.2 收紧后真正要迁移的旧脚本是 `["-LAYER","_M","0",…]` 这类分条写法。

## 二、B2 `abort` + `recover` 真校验：修复前 → 修复后（真机 62 项，0 失败）

基线（修复前，`中间/v0.45.1-基线/B2-recover基线.json`）：用一次性 worker 发 `_.UCS` 并在 3.5 秒后杀掉（与宿主看门狗同样的手法）制造挂起，再 `cad_connect {recover:true}`。

| # | 探针 | 修复前（v0.45.0） | 修复后（v0.45.1 B2） |
|---|---|---|---|
| B2-A | 空闲时 `abort`（内部 op） | 不存在该 op | `needed:false`、`cmdactive:0`，1.06 秒（含 PowerShell 启动）、**零备份** |
| B2-B | 挂起后 status（直连 worker，跳过自动恢复） | 报「connected but no drawing is open」，看不出是挂起 | 图纸仍为 `null`（COM 被隐藏），但 `stuckSuspected:true` + 警告指向 `cad_connect {recover:true}`；宿主 `cad_status` 同样透传该字段（E10/E11） |
| B2-C | 干净 LISP 停在提示符 → `cad_connect {recover:true}` | `recovered:true`，**没有** before/after/delta/attempts/documentDirty | `recovered:true`、`documentDirty:false`、`countsCompared:true`、`baselineSource:"pre-op"`、`delta` 全 0（挂起前 1 条线，恢复后仍 1 条）、`attempts[0].lastPrompt` 带回提示、`recoveryLevel:"ok"` |
| B2-D | **先加 1 条未保存的线**再挂起 → recover | 仍只报 `recovered:true`（X2 的谎报面） | **`recovered:false` + `documentDirty:true` + `delta.model:+1`**、`preOp.op:"lisp"`、`recoveryLevel:"warn"`；图纸复核确实 2 条线；第二次 recover（基线已消费）报 `recovered:true` 但 `baselineSource:"none"`、`countsCompared:false`（不再报脏，也不假干净，C10–C13） |
| B2-E | 宿主看门狗杀掉 worker（`cad_command ["_.UCS"] timeoutSeconds=5`） | 只能等「下一次 cad_* 调用」按 Esc，期间 `cad_status` 像没开图纸 | 看门狗 20111 ms 中止后**自动 abort**：`cad_status` 立即可见图纸、`CMDACTIVE=0`、图元数未变；从看门狗中止到恢复可用 **27088 ms**（含自动解卡约 6 秒） |
| B2-F | 无活动图纸 → `cad_connect {recover:true}` | 轮询 15 秒后无条件 `recovered:true` | **7.8 秒**返回 `recovered:false` + `noDocumentObserved:true` + `documentVisible:false` + `countsCompared:false` + `documentDirty:null`，文案说明「可能本来没开图纸，也可能仍停在提示符」；随后按既有语义新建图纸（E1–E9） |
| B2-G | 普通 `cad_connect {}` | 无 `recovered` 字段 | 同左（回归不误伤，F1–F3） |

**真机推翻了计划里的一条前提（口径修正，已写进 guide/limits/CHANGELOG）**：计划写「恢复前采计数 → 恢复后对比」，但 AutoCAD 2026 在命令挂起时会**隐藏图纸**——`Documents.Count` 返回 0、`ActiveDocument` 为 null、`GetVariable` 被拒绝。真机 4 次探测（含「另一个 worker 停在提示符时第二个 worker 也读不到」）都是这个形态，所以 `before` 在经典挂起形态下**永远读不到**。处理：**每个写操作**（不只是 `cad_command`/`cad_lisp`）在把活交给 AutoCAD **之前**把计数写进 `%TEMP%\dsh-cad-preop-counts-<会话tag>.json`，正常结束即删；记录残留即「那次调用没有正常回报」，`recover` 用它当基线（`baselineSource:"pre-op"`）并在报告后消费。仍无基线时如实报 `documentDirty:null` + `countsCompared:false`，**不猜「干净」**；已空闲时也不拿现场计数和自己比。

**另外两条真机发现**：① 模态对话框 `SendKeys` 关不掉——AutoLISP `(alert …)` 弹框会让 AutoCAD 主窗口被禁用，Esc/Enter 敲不进去；`abort` 改为向该进程的 `#32770` 窗口发 `WM_CLOSE`（只发关闭消息、不按「保存」默认按钮），真机 alert + 杀 worker → abort 约 13 秒关框、`CMDACTIVE` 归零、图纸恢复可见。② 宿主写的 marker 里 `at` 是 UTC ISO 串，worker 侧按本地区重解析会让**刚写的 marker 看起来老 8 小时**，于是自动恢复只删 marker 不按 Esc；`Get-StaleRecoverMarkerReason` 改用 marker 文件的 `LastWriteTimeUtc` 判龄与重启判定。

**真机复验中踩到的「跨会话消费」**：复验脚本制造挂起时，另一个 DSH 会话的 worker 按旧规则（任一 marker 都算）把 marker 消费掉，导致 `stuckSuspected` 偶尔消失。修复：marker 文件名带会话 tag、内容带宿主 `sessionId`，worker 只处理「同一宿主进程」或「写入它的宿主进程已退出」的标记。同步更新了基线/复验脚本的清理逻辑（遗留未保存图纸用 `discard:true` 关）。

## 三、B3 备份策略收敛：修复前 → 修复后（真机）

| # | 探针 | 修复前（v0.45.0） | 修复后（v0.45.1 B3） |
|---|---|---|---|
| B3-A | `cad_lisp` 改图 | **0 份备份**（`中间/备份/` 都不存在） | **1 份 `-lisp` 备份**，返回 `backup`；未保存时再次执行不新增；保存后再执行再新增 1 份 |
| B3-B | `cad_plot_style apply save:false` | **新增 1 份**无意义备份 | **不新增**（只改内存）；`save:true` 才新增 `-plot_style` 备份 |
| B3-C | `cad_file save` 覆写 | **0 份备份** | **新增 1 份 `-file` 备份**，返回 `backup` + 中文 `hint`；`save_as` 仍不备份 |
| B3-D | `cad_snapshot capture`（未变化） | `skipped:true` | `skipped:true` + `hint` 提示传 `force` |
| B3-E | `cad_snapshot capture force:true` | **`force` 被宿主忽略**，仍 `skipped` | **强制新建**（同一秒撞名时文件名带 `-2` 去重后缀） |
| B3-F | `cad_snapshot prune keep:0` | **manual 也会被删** | **默认保留全部 manual**（`keptManual`），只淘汰自动快照；`includeManual:true` 才一起淘汰 |
| B3-G | 备份文件名 | `<dwg>-<时间戳>.dwg`（无 op 段） | `<dwg>-<时间戳>-<op>.dwg`；旧文件名仍可 list/restore |
| B3-H | `cad_standard apply save:false` | 新增备份（无条件） | **不新增**；默认保存才新增 `-standard` 备份 |
| B3-I | `DSH_AUTO_CAD_NO_BACKUP=1` / `cad_lisp noBackup:true` | 无 lisp 备份可关 | 两条开关都**不新增**备份、结果无 `backup`；去掉后恢复 |

## 四、B3 真机断言要点（69 项，0 失败）

1. **`cad_lisp` 默认备份**（B3.2）：执行前备份，返回 `backup`，sidecar `op/label = lisp`；同一保存状态第二次 LISP 去重不新增；`cad_file save` 后第一次 LISP 再新增 1 份。
2. **备份发生在 LISP 执行之前**：执行 `(car 1)` 得到 LISP 错误，**错误返回前备份已落盘**，且错误信息本身带 `restore point: …-lisp.dwg`（说明不是「先跑代码再备份」，失败也看得到恢复点）。
3. **`cad_file save` 覆写前备份**（B3.3）：干净图纸 → `dirty:false` 的 `-file` 备份，`hint` 说明「保存前没有未保存修改」；先改内存再 save → `dirty:true` 的 `-file` 备份，`hint` 提醒「回滚会丢掉这些修改」；**去重时** `backup:null` 但 `backupSkipped:"dedup"` + `backupExisting` 指向已有快照、`hint` 指向该恢复点（不再谎报「没有备份」）。
4. **memory-only 豁免**（B3.4）：`cad_plot_style save:false`、`cad_standard save:false` 均不新增备份、结果无 `backup`；`save:true` / 默认保存才备份。
5. **命名**（B3.5）：`-file` / `-lisp` / `-plot_style` / `-standard` / `-manual` 段与 sidecar `op/label` 一致；同一秒内撞名追加 `-2`（`-manual-2.dwg`）。
6. **`force` 与 `prune`**：未变化时 `capture` 跳过并提示 `force`；`force:true` 强制新建；`prune keep:0` 默认 `includeManual:false`、`keptManual=2`、`wouldRemove` 全部是自动快照；`includeManual:true` 时 manual 进入淘汰名单；预览不删除任何文件。
7. **旧文件名兼容**：手工造一份 v0.45.0 命名的备份（`旧版图纸-20261212-120000.dwg` + sidecar），`cad_snapshot list` 能列出、`restore` 预演能定位到 sidecar 记录的源图纸。（无 sidecar 时按 `-<8位日期>-<6位时间>` 分段截断推导图名，`restore-before`/中文自由 label 也能剥离，由 `test-host` 覆盖。）
8. **全局开关**：`DSH_AUTO_CAD_NO_BACKUP=1` 时 LISP 不新增备份且结果无 `backup`；`noBackup:true` 同效；去掉后恢复备份。

真机备份目录最终 12 个文件（含 1 个手工造的旧格式样例）：

```
b3-verify-...-file.dwg          # A1 干净图纸 save 前的版本
b3-verify-...-lisp.dwg          # B1 第一次 LISP 前的版本
b3-verify-...-lisp.dwg          # C2 保存后第一次 LISP 前的版本
b3-verify-...-lisp.dwg          # C5 错误 LISP 前的版本（证明执行前备份）
b3-verify-...-file.dwg          # D5 dirty 图纸 save 前的版本（dirty:true）
b3-verify-...-plot_style.dwg    # D7 plot_style save:true 前的版本
b3-verify-...-manual.dwg        # F1 capture
b3-verify-...-manual-2.dwg      # F7 force capture（同一秒撞名 → -2）
b3-verify-...-standard.dwg      # E3 standard apply 前的版本
b3-verify-...-file.dwg          # I 段 save
b3-verify-...-lisp.dwg          # I5 去掉 noBackup 后的 LISP
旧版图纸-20261212-120000.dwg    # H 段手工构造的旧格式兼容样例
```

## 五、B4 多文档路由：修复前 → 修复后（真机 71 项，0 失败）

基线（修复前，`中间/v0.45.1-基线/B4-路由基线.json`）：`cad_frame {paper:"A3", drawing:"目标图"}`、`cad_clean {drawing:…}`、`cad_plot_style {action:"check", drawing:…}` 均被忽略（画/清理/检查的都是**当前活动图**），`cad_inspect {drawing:…}` 结果丢 `routedTo`、所有工具都没有 `activeDrawing`，`no open drawing matches` 映射通用 `CAD_ERROR`。

| # | 探针 | 修复前（v0.45.0） | 修复后（v0.45.1 B4） |
|---|---|---|---|
| B4-A | 7 个工具的 schema | `cad_frame`/`cad_clean`/`cad_hatch`/`cad_symbol`/`cad_part`/`cad_fonts`/`cad_plot_style` **没有 `drawing` 参数** | 7 个工具均有可选 `drawing`（string）；批量工具保持 `paths`/`drawings` |
| B4-B | `cad_frame {paper:"A3", drawing:"目标图"}` | `drawing` 被忽略：目标图实体 0 → 0，**活动图 0 → 55** | `routedTo:"route-a.dwg"`、`activeDrawing:"other.dwg"`、`created:55`；目标图 0 → 55，**活动图仍 0** |
| B4-C | 其余 6 个工具各路由一次（clean dryRun / hatch / symbol / part / fonts / plot_style check） | 全部落在活动图；自建结果对象丢 `routedTo`，无 `activeDrawing` | 6 个工具全部 `routedTo:"route-a.dwg"` + `activeDrawing:"other.dwg"`；目标图按各自语义变化（hatch/symbol/part 新增图元、clean dryRun 不增不减、fonts 不改图元、plot_style 只检查 `files[0].name==route-a.dwg`），**活动图实体数始终 0** |
| B4-D | `cad_inspect {drawing:"目标图"}` | 结果无 `routedTo` | 自建结果对象经工具出口回填：`routedTo:"route-a.dwg"`、`activeDrawing:"other.dwg"` |
| B4-E | `cad_plot_style {action:"apply", style:"monochrome.ctb", drawing:"目标图", save:true}` | `drawing` 被忽略，改的是活动图 | 写目标图（`files[0].name==route-a.dwg`、`saved:true`），活动图磁盘文件 mtime 不变；新磁盘状态的第二次 apply 生成 **`-plot_style` 备份**（`route-a-…-plot_style.dwg`，B3.5 命名 + B4.1 路由同时成立）；同一磁盘状态已有快照时是 B3 dedup（`backup:null`，恢复点仍在 `cad_snapshot list`） |
| B4-F | `cad_file {action:"save", drawing:"目标图"}` | `save` 只保存活动图（`path` 不决定目标） | 路由后保存目标图：`routedTo`/`activeDrawing` 正确、目标文件 mtime 更新、活动图文件不动 |
| B4-G | 同名双图 `cad_preview {drawing:"same-name.dwg"}` | `[CAD_ERROR] several open drawings match …`（已列全路径，但错误码通用） | **`[DRAWING_NOT_FOUND] several open drawings match 'same-name.dwg': <S1 全路径>; <S2 全路径>`** + 「传完整路径」+ `cad_file action=list` 中文提示 |
| B4-H | 不存在的图 `cad_preview {drawing:"no-such-drawing.dwg"}` | `[CAD_ERROR] no open drawing matches …`，部分抛点不带可用文档列表 | **`[DRAWING_NOT_FOUND] … Open drawings: route-a.dwg, other.dwg.`**，列表与实际打开图纸一致 |
| B4-I | 未传 `drawing` 的 `cad_query` / `cad_status` | 无 `activeDrawing` | `activeDrawing:"other.dwg"` 回填、**不伪造 `routedTo`**（字段缺席） |
| B4-J | `cad_plot_style {drawing:…, drawings:[…]}` | `drawing` 被忽略、批量生效（静默取其一） | 参数错误「不能同时传」，**不发 worker 请求** |
| B4-K | 回归：`cad_batch_plot {drawing:"目标图", merge:false}`（v0.45.0 A4 别名） | 只出 1 张（别名映射 `drawings`） | 仍只出 1 张；别名**不经过**单图 worker 路由（结果无 `routedTo`），活动图不变 |

**真机发现（口径修正，已写进 guide/limits/CHANGELOG；复审 M1 后进一步修正）**：① 路由「不存在的图纸」时若 AutoCAD 这一刻**没应答/文档集合读不到**，旧逻辑会报「no open drawing matches…Open drawings: (none)」——把「AutoCAD 忙」误报成「图纸没开」。现在：判定不存在前 `Find-OpenDocument` **最多尝试 3 次**（首次失败后 300/600 ms 两次重试）；仍找不到时若开放图纸列表本身读不到（`Get-OpenDrawingNames` 的 `Ok=false`）报 `AUTOCAD_BUSY` 语义的「not accepting automation calls right now (the open-drawing list could not be read)…Nothing was changed」，列表输出「(unknown: could not read the open-drawing list)」而不是「(none)」，绝不给出假的 `DRAWING_NOT_FOUND`；`$app` 根本连不上时由**既有 attach-failure 兜底**（路由段之前）报错，不是 B4 新加的分支（首版文档写的「路由入口先判 `$app`」是不可达代码，复审 M1 已纠正）。② 文档集合偶发短时间读不到（重操作后），上述重试避免错误列表里出现「它明明在 Open drawings 里」（基线第一轮与复验第一轮各撞到一次）。③ 活动图名读取必须经过 `Com` 重试：首版直接读属性时，文档切换后的瞬时 `RPC_E_CALL_REJECTED` 会偶发丢 `activeDrawing`（复验首轮 3 个工具丢字段，改后稳定）。

## 六、B6 `cad_inspect` 压线误报：修复前 → 修复后（真机 24 项，0 失败）

基线（修复前，`中间/v0.45.1-基线/B6-压线基线.json`，同一组 fixture 用同一套工具调用采集）：一张**干净**的 `cad_frame A3`（标准标题栏 + 长图号，59 个图元）就报 **4 处** `text-line-overlap`；0.2 mm 擦边的 `OUTLINE` 线报 1 处；旋转 90° 文字报 2 处；`DEFPOINTS`/关闭层/冻结层/`FRAME` 层的线全部计入（5 处）。issue 没有 `confidence`/`skippedRotated`，`review` 原始行没有 `rotation` 列（计划里的「数据来源」前提不成立：`cad_inspect` 走 `review`，而 `review.lsp` 的实体行没有 rotation 列，只有 `dump.lsp` 有）。

| # | fixture（同一张图，每个布局独立） | 修复前（v0.45.0） | 修复后（v0.45.1 B6） |
|---|---|---|---|
| B6FRAME | Model：`cad_frame A3` 标准标题栏（线条在 `FRAME` 层、文字在 `TEXT` 层，标题栏标签框贴到表格线）+ 长图号 | **4 处误报**（samples `CB,BC,BA,B7`） | **0 处**（`FRAME` 层线不参与） |
| B6HIT | 布局 `B6HIT`：`TEXT` 文字被 `OUTLINE` 线穿过（框内长度 6 mm） | 1 处（无 `confidence`/`skippedRotated`） | **仍报 1 处**：`warning` + `confidence:"low"` + `skippedRotated:0`，文案「疑似压线」，`note` 写明 0.3 mm 阈值/层过滤/旋转跳过 |
| B6GRAZE | 布局 `B6GRAZE`：`OUTLINE` 线只戳进文字框 **0.2 mm** | 1 处 | **0 处**（框内长度 ≤0.3 mm 视为擦边） |
| B6ROT | 布局 `B6ROT`：旋转 90° 文字被线穿过 + 水平文字被线穿过（各 1） | **2 处** | **1 处**（只报水平那条，sample `111`）；`skippedRotated:1`，`note` 写「跳过 1 个旋转文字（近似检测不支持旋转）」 |
| B6LAYER | 布局 `B6LAYER`：`DEFPOINTS`/关闭层/冻结层/`FRAME` 层的线各穿一个文字 + `OUTLINE` 对照（共 5） | **5 处** | **1 处**（只剩 `OUTLINE` 对照，sample `11B`） |

**`review` 数据来源（B6.2，计划修正）**：`review.lsp` 实体行末尾**追加**第 20 列 `rotation`（TEXT/MTEXT 取 DXF 50，ATTRIB 行补空列保持列数一致），worker 增加 `rotation = $(if ($fields.Count -gt 19) { Convert-ToDoubleOrNull $fields[19] } else { $null })`（旧 review.lsp 缺列时保持 `null`，宿主按水平处理；旧 worker 会忽略多出的列，append-only 兼容）。真机直连 worker 断言：`B6ROT` 的两个 TEXT 行 `rotation` 分别为 **90**（旋转）与 **0**（水平）；`B6LAYER` 的层表里 `B6OFF` 颜色 **-7**（关闭）、`B6FROZEN` flags **1**（冻结），层过滤的数据来源正确。

**真机修正**：DXF 50 对 TEXT/MTEXT 存的是**弧度**。首轮真机 rotation 列读到 `1.570796327`（不是 90）——`review.lsp` 必须像 `dump.lsp` 的 `dsh-deg` 一样 `(* r (/ 180.0 pi))` 转成角度再写；改后同一条断言 24/24 通过。影响面：**0.01°–0.573° 的小角度文本会被误当水平**（本该跳过），大角度文本仍判为旋转、分类不变；导出的数值单位也不对。这条修正也写进了 `docs/limits.md`。

**回归**：`cad_inspect {overlapChecks:false}` 仍整体关闭压线/圆重叠检查（B6HIT 布局返回无该 issue）；干净图框的 `cad_frame` 只报 0 处、不再淹没其它真实问题。

**四类误报计数对照**：图框 **4 → 0**、擦边 **1 → 0**、旋转 **2 → 1**（只留水平那条）、层过滤 **5 → 1**（只留 `OUTLINE` 对照）；真压线（B6HIT）前后都是 1 处。

## 七、B5 面板错误边界与空状态：修复前 → 修复后（浏览器 6 项 + 离线 75 条）

B5 是纯 `client.js` 批次（工具 37 / 面板路由 16 / worker op 41 / `/panel` payload 均不变），失败形态是「看起来像坏了」而不是数据损坏：① 面板渲染抛错时 React 18 会卸载出错的子树（若 slot 上层没有边界就是整个 React root；DSH 更外层边界未验证），DOM 只剩空容器（错误只在 DevTools）；② 面板没有页面级空状态，全新安装/清空历史后是一页「还没有…」＋大片空白。修复前真机状态与浏览器基线（真实 DSH 宿主 + 真实 `client.js` + 真实 React 18.3.1）：

| # | 场景 | 修复前（v0.45.0） | 修复后（v0.45.1 B5） |
|---|---|---|---|
| B5-EMPTY | 清空面板历史（状态文件 5 任务 / 14 plots / 100 条操作；面板只展示最近 50 条）后进入面板 | 正常页只有三块 `EmptyState`（正文 **399** 字符），页面 60% 以上空白，**控制台没有错误**——不是崩溃，是缺引导 | **引导页**「还没有开始画图」：三个步骤 + **3 个复制按钮** + 提示（正文 **182** 字符），第一次 `cad_*` 后自动切回正常页 |
| B5-CRASH | 人为 throw（`PanelBoundary` 之外的故障注入） | `body.innerText` **0** 字符（纯空白），只有 `console.error` 与 `window.onerror`——不开 DevTools 看不到任何线索 | **崩溃页**「CAD 面板渲染失败」+ 错误消息 + 完整堆栈/组件栈 + 「复制错误信息」「刷新页面」（正文 **1013** 字符，按钮 2 个） |
| B5-SKELETON | `/panel` 尚未返回（首帧） | 直接渲染正常页，先闪「还没有出图记录/还没有 CAD 调用记录」空框 | **骨架屏**：品牌头 + 「正在读取面板数据…」+ 呼吸条（正文 **39** 字符），无任何 section |
| B5-REGRESS | 恢复面板历史（5 任务 / 14 plots / 50 operations） | — | 正常页完整渲染（正文 **5397** 字符，当前任务/版本快照/交付文件/体检/最近出图/时间线/统计都在），截图 `中间/B5-面板-正常页-回归.png` |

**「slot entry crashed in 'main'」基线检查（任务清单 §0 要求）**：修复前空面板的浏览器控制台**没有**任何错误；对 DSH 0.2.2-rc.5 的 Web 前端打包产物（`dsh-web-frontend/dist/assets/index-*.js`）做全量字符串搜索，**不存在** `slot entry crashed in 'main'` 或 `slot entry` 字样（该提示语在本版 DSH 里并不存在）。唯一能确认的崩溃证据是：不包边界时人为 throw → React 卸载子树、DOM 空白、`console.error` + `window.onerror`。同一产物里确认打包的是 **react-dom 18.3.1**（`rendererPackageName:"react-dom"`、`version:"18.3.1"`），因此 class 组件 + `getDerivedStateFromError` + `componentDidCatch` 在目标运行时可用的。

**空状态触发条件的真实形态（已写进 limits）**：面板「删除任务」只清**该任务归属**的记录——基线删除 5 个任务后仍剩 3 plots / 22 operations（它们没有任务归属），此时按设计仍是正常页而不是引导页；要复现真正的空白面板必须清空面板历史文件（本记录用 `B5-清空面板.mjs` 写空状态 + 重载插件，随后用 `B5-面板恢复.mjs` 备份还原）。所以「删光全部任务 → 引导页」在**任务记录占满历史**的常见形态下成立；无任务归属的旧记录会留住正常页（这是有意的保守规则，避免把仍有历史的面板当空白）。

**空 payload 的采集口径（诚实说明）**：第一次清空真实面板历史（写空 `panel-state.json` + 重载插件）后采集到的引导页正文是 **182** 字符；之后宿主对同一插件 bundle 的 `/reload` 只返回 ok、不再重新 apply/重新读盘（`panel-routes.json` 的 attach 时间停在第一次重载），真实面板内存状态无法在同一宿主进程里第二次清空。复验脚本因此用「真实 `/panel` payload 去掉 `tasks/currentTask/plots/operations` 后派生空 payload」渲染引导页——CadPanel 的状态机只读这四个字段，派生 payload 对渲染路径等价，且两次采集的正文长度一致（**182**）；骨架屏/崩溃页/正常页回归仍用真实宿主 payload 或故障注入。证据 JSON 的 `payloadSource` 按 case 标注：引导页 `"empty-derived"`、骨架屏 `"stalled-no-payload"`（`/panel` 请求被挂起，本来就没有 payload）、崩溃页 `"no-cadpanel-mount"`（根本不渲染 CadPanel、无 `/panel` 请求）、正常页回归 `"real-host"`。

**独立复审（2026-12-12，只读）**：**0 Blocker / 0 High / 2 Medium / 8 Low，全部处理**（M1 引导页补 notice/error 横幅、M2 本记录证据口径、L1 复制失败提示按选区结果、L2 预览跨页残留、L3 注入/渲染断言补强、L4 离线/浏览器分工、L5 文档数字门禁留后续、L6 错误边界口径、L7 回填缺口、L8 交叉引用）；复审后离线 **4,142** 断言全绿、浏览器证据重跑（引导页 182 / 骨架 39 / 崩溃页 1013 / 正常页 5472）。详见任务清单 §6.5，冻结哈希见任务清单 §6.6。

**修复内容**：`PanelBoundary`（class 错误边界：崩溃页标题/消息/堆栈复制/刷新、自带 `PANEL_BOUNDARY_CSS`、不读面板数据、不发网络请求、跨 realm 错误按 message/stack 归一化、剪贴板被拒时选中堆栈并提示手动复制）+ 注册处包一层 `CadPanelSlotEntry`；页面级状态机 `panelPageState`（骨架 / 引导 / 正常三态，骨架只在 `data===null && loading`，引导只在「已加载 + 无当前任务 + 无任何记录」）；三个复制按钮只写剪贴板、不调工具；各 section 原有 `EmptyState` 保留。另外修掉一个真 bug：`usePanelData()` 未返回 `setNotice`，而快照回滚确认 effect 会调用它（打开回滚确认时数据刷新会抛 `ReferenceError`）。

**浏览器证据（真实 Chrome headless，1360×1000）**：
- 修复前：`中间/v0.45.1-基线/B5-面板基线-空状态-无边界.png`、`中间/v0.45.1-基线/B5-面板基线-崩溃-无边界.png`
- 修复后：`中间/B5-面板-空状态-引导页.png`、`中间/B5-面板-骨架屏.png`、`中间/B5-面板-崩溃-边界页.png`、`中间/B5-面板-正常页-回归.png`
- 机器可读结果（含 `bodyTextLength`、`hasGuidePage`/`hasCrashPage`/`hasSkeletonPage`、控制台日志）：`中间/v0.45.1-基线/B5-面板基线-浏览器.json`、`中间/B5-面板复验-浏览器.json`、`中间/B5-面板回归-浏览器.json`

**离线/浏览器覆盖分工（复审 L4）**：离线 fake React 按 React 契约**手工模拟**「抛出 → `getDerivedStateFromError` → 崩溃页」并覆盖复制成功/被拒/选中分支，但不是真 React 捕获；浏览器用真实生产版 React 18.3.1 真 throw 验证同一页渲染、组件栈与「不空白」；复制按钮的鼠标点击**只在离线覆盖**（浏览器证据未点击，`copied:null`），`selectStackText` 的真实选区 / Ctrl+C 未做 DOM 级验证。两边合起来覆盖 B5 的边界路径，单独任一边都不完整。

**浏览器断言（6 项，全部通过；截图为浅色主题——harness 未注入深色 token，B5 新样式全部走 DSH 主题 token，深色下的对比只做了 CSS/token 级核对，未单独截图）**：

1. 修复前空面板：`hasPanelRoot:true`、`hasGuidePage:false`、`bodyTextLength:399`、`logs:[]`（没有控制台错误）——空白是缺引导，不是崩溃。
2. 修复前无边界崩溃：`bodyTextLength:0`、`hasPanelRoot:false`、`logs` 含 `console.error` 与 `window.onerror`。
3. 修复后引导页：`hasGuidePage:true`、`hasCopyButtons:3`（标签「复制/复制/复制示例」）、`bodyTextLength:182`、`setupError:null`。
4. 修复后骨架屏（`/panel` 挂起）：`hasSkeletonPage:true`、`bodyTextLength:39`、无 guide/crash。
5. 修复后崩溃页：`hasCrashPage:true`、`bodyTextLength:1013`、含「CAD 面板渲染失败」+ 注入错误消息 + 两个按钮。
6. 正常页回归（恢复 5 任务 / 14 plots / 50 operations 后）：`hasPanelRoot:true`、`bodyTextLength:5472`（比首轮多 75 字符是当时 AutoCAD 无活动文档、当前图纸卡片显示「缩略图生成失败」，不是 UI 回归）、无 guide/skeleton/crash。

## 八、可重跑方式

```powershell
# B1：交互命令硬拒绝（会自动 ps1 一次 worker 直连 + 一条 _.CIRCLE 改图）
node 中间/v0.45.1-b1-verify.mjs
# 期望末行：ALL B1 REAL-MACHINE CHECKS PASSED

# B2：abort / recover 真校验（会自建挂起、改图、看门狗中止、无图纸四种现场）
node 中间/v0.45.1-b2-verify.mjs
# 期望末行：ALL B2 REAL-MACHINE CHECKS PASSED

# B3：备份策略（会新建/保存/关闭自己的临时图纸）
node 中间/v0.45.1-verify.mjs
# 期望末行：ALL B3 REAL-MACHINE CHECKS PASSED

# B4：多文档路由（会新建 4 张临时图纸，含两张同名不同路径；跑完关闭）
node 中间/v0.45.1-b4-verify.mjs
# 期望末行：断言 71 项，失败 0 项；证据：中间/v0.45.1-基线/B4-真机复验.json

# B6：压线误报（会新建 1 张临时图纸 + 4 个布局，跑完关闭）
node 中间/v0.45.1-b6-verify.mjs
# 期望末行：断言 24 项，失败 0 项；证据：中间/v0.45.1-基线/B6-真机复验.json
# 修复前基线（对照用，不要求重跑）：node 中间/v0.45.1-b6-baseline.mjs

# B5：面板错误边界与空状态（浏览器 harness；需要 DSH 宿主在 127.0.0.1:54865 运行、本机有 Chrome）
node 中间/v0.45.1-b5-baseline.mjs        # 记录当前面板状态 + 备份 panel-state.json + 删除全部任务记录（不删文件）
node 中间/v0.45.1-b5-clear-panel.mjs     # 写空 panel-state + 重载插件，得到真实的空白面板
node 中间/v0.45.1-b5-browser.mjs baseline  # 修复前：空状态 / 无边界崩溃截图
node 中间/v0.45.1-b5-browser.mjs verify    # 修复后：引导页 / 骨架屏 / 崩溃页截图
node 中间/v0.45.1-b5-restore-panel.mjs     # 恢复面板历史（dry-run 合并把磁盘状态带回内存）+ 重载
node 中间/v0.45.1-b5-browser.mjs regress    # 正常页回归截图
# 期望：中间/B5-面板复验-浏览器.json 三个 case 的 hasGuidePage/hasSkeletonPage/hasCrashPage 各为 true，setupError=null
```

脚本要点：

- 每次运行先关闭自己工作区里遗留的图纸（否则 AutoCAD 会锁住 `.dwg/.dwl`，工作区删不掉），再重建自己的工作区。
- B1 脚本用「相对增量」断言备份份数；F 段直接用 `powershell.exe -File cad-worker.ps1 -RequestFile` 绕过宿主验证 worker 自己的名单。A/B/C 三段都要求「拒绝后 CMDACTIVE=0」。
- B2 脚本用**一个一次性 worker 发交互式 LISP 再杀掉它**来制造「AutoCAD 停在提示符」的现场（与宿主看门狗同一手法），并写同款 recover marker；`abort` 的幂等性也走 `-RequestFile` 直连 worker 验证。D 段真的让宿主看门狗杀掉 `cad_command`（约 20 秒），再断言自动 abort 后 `cad_status` 立即正常。B2 脚本不启动也不关闭 AutoCAD，失败时退出码 1。
- B3 脚本按「源文件大小 + mtime」去重，同一秒内连续保存的 mtime 可能相同，所以每个「应产生新备份」的步骤前等 1.2 秒，并用**相对增量**断言，不写死绝对份数。
- B4 脚本每次在 `中间/v0451-b4验证工作区/<时间戳>/` 新建/关闭自己的 4 张图纸；开跑前会清理**宿主已退出**的 `%TEMP%/dsh-cad-recover-needed-*.json`（离线套件的 watchdog/取消用例会留下这种 marker，worker 的「宿主已退出即可恢复」规则会让下一次真机调用误按 Esc、把没卡的 AutoCAD 误报成挂起——B4 复验时撞到过一次），活着的会话 marker 不动；结束时也清理本次自己的 marker。`test-transport`/`test-host-safety` 现在在 finally 里同样只清自己的 marker（离线跑完不再污染下一次真机）。
- B6 脚本与 B6 基线脚本共用同一组 fixture 调用（`cad_frame A3` + 4 个布局），所以「图框 4→0、擦边 1→0、旋转 2→1、层过滤 5→1、真压线 1→1」是同一条路径的前后对照；脚本还直连 worker 读 `review` 原始行，断言 rotation 列与层表颜色/flags 真的到达宿主（不只测 `analyzeDrawing` 的纯函数）。B6 复验前先跑 B6 基线脚本会生成对照基线（本记录里的修复前数字即来自它）。
- 五份真机证据 JSON 都含每条断言、AutoCAD 版本；B1/B2/B3/B4/B6 失败时退出码 1。
- B5 脚本会**改真实面板历史**：`b5-baseline` 先备份 `%LOCALAPPDATA%\dsh-auto-cad\panel-state.json` 到 `中间/v0.45.1-基线/` 再删任务记录（`deleteFiles:false`，不动 `CAD输出/`）；`b5-clear-panel` 写空状态后重载插件；`b5-restore-panel` 用 dry-run 开关触发 `withPanelStateLock` 的磁盘合并把历史带回内存，再重载。三步都写完自己的 JSON 证据（`B5-面板基线.json`/`B5-清空面板.json`/`B5-面板恢复.json`）。`b5-browser.mjs` 起一个临时同源代理（把 `/dsh-auto-cad/*` 转发到 54865）并各起一次 headless Chrome（截图 + `--dump-dom` 取结果 JSON，每个 case 约 5–8 秒）。

## 九、测试与文档

### B5（本次）

- `test-catalog`：新增 **75 条**（pure + render + contract 三层）。① fake React 补最小 class 组件支持（`Component`：`props`/`state`/`setState`）与可注入的 `usePanelData` 首值（`data`/`loading`），并在渲染后立即解除注入；② `panelPageState` 七态矩阵（首读 skeleton / 无 payload 非 loading 正常页 / 无任务无记录 guide / 有当前任务 ready / 空白任务名按无任务 / 有 plot ready / 有 operation ready）；③ 渲染：首帧返回 `PanelSkeleton`（含「正在读取面板数据…」、无 section、带品牌头）、空面板返回 `PanelGuide`（3 个复制按钮、三条命令文本、提示语、刷新按钮、已复制态、复制失败提示、点击只把 step 交给复制回调而不发请求）、有记录时仍是正常页且没有引导/骨架；④ 错误边界契约：`getDerivedStateFromError` 保留 message/stack + 跨 realm 对象与字符串归一化、healthy 时渲染 children、抛出→静态方法→崩溃页、崩溃页标题/消息/自带样式表/两个按钮/可选中堆栈、`componentDidCatch` 组件栈、复制成功写入完整报告、剪贴板被拒时 `copyFailed` + 手动复制提示；⑤ `PanelBoundary` 不调用面板 API/不依赖 `PANEL_CSS`、`CadPanelSlotEntry` 包住 `CadPanel` 且 `apply()` 注册的是包装器而不是裸组件；⑥ `usePanelData` 返回 `setNotice` 的回归门禁。全量 `npm run test:offline` **14 套件全绿**（日志 `中间/b5-offline-final.log`，`ok -` 断言 4,067 → **4,142**、0 失败、退出码 0；test-host 2,133 / test-host-safety 464 不变、test-catalog 887 → **962**）。
- 文档：`docs/guide.md` 新增「面板错误边界与空状态（v0.45.1 B5）」小节（崩溃页/骨架屏/引导页、只复制不调工具、真实删除形态）；`docs/limits.md` 新增 v0.45.1 B5 段（错误边界只兜渲染期、触发条件的真实形态、剪贴板与跨 realm 限制、面板不调工具、无 GUI 控制时的验证口径）；`CHANGELOG.md` 新增 v0.45.1 B5 段并把 B3/B4/B6 段的「B5 待后续批次」改为已落地；本文件新增 §七。
- 工具面：B5 不新增参数/工具，实测「描述 + schema」仍 **33,465** ≤ 33,500。

### B6（上一批）

- `test-host`：**27** 条 —— B6HIT（真压线仍报、`warning`、`confidence:"low"`、「疑似压线」文案、sample/line 句柄、`skippedRotated:0`、note 写清 0.3 mm/`FRAME/DEFPOINTS`/关闭或冻结、线端点深入 2 mm 也报）；B6GRAZE（0.2 mm 不报、**恰好 0.3 mm 不报**（浮点容差 1e-9）、0.31 mm 报）；B6FRAME（`FRAME` 层线不报、层名大小写不敏感）；B6LAYER（`DEFPOINTS`/关闭/冻结层不参与、**锁定层仍参与**、层表里没有的层仍参与）；B6ROT（只有旋转文字时不报、混合时只报水平且 `skippedRotated:1`、note 写「跳过 1 个旋转文字（近似检测不支持旋转）」、0.005° 容差内按水平、**没有 rotation 字段的旧 dump 按水平**、**799 个远文字后置/前置的旋转文字仍被计入（计数与 800 估框上限解耦）**）；`overlapChecks:false` 回归。
- `test-catalog`：静态门禁 **29** 条 —— `review.lsp` 存在/ASCII-only、**带跨行字符串状态与反斜杠转义的 LISP 扫描器（外加 3 条自测：故意未闭合要报、注释/字符串内容要忽略、`\"` 转义不误判）**、主实体行与 ATTRIB 行**都是 20 列**、表头记录第 19 列 rotation、append-only 说明、`dsh-deg` 把 DXF 50 弧度转角度、TEXT/MTEXT 两处导出 rotation、实体行末尾真的追加 `*dsh-rot*`；worker `$fields[19]` 带 `Count -gt 19` 越界保护；宿主 `FRAME/DEFPOINTS` 名单、0.3 mm 阈值、0.01° 容差、`segmentInsideRectLength` 截断长度、关闭/冻结过滤 + 锁定层保留、`text-line-overlap` 的 `confidence:"low"`/`skippedRotated`/「疑似压线」、**旋转计数循环与 800 估框循环分离（结构门禁：计数循环不估框、不 break；行为兜底靠 test-host 的 799 文字 cap 断言）**；guide/limits/CHANGELOG 关键词、验收记录里的 5 个 fixture 名（`B6FRAME`/`B6HIT`/`B6GRAZE`/`B6ROT`/`B6LAYER`）与前后计数、工具数仍 37、`cad_inspect` 仍声明 `overlapChecks`。
- 全量离线：`npm run test:offline` 14 个套件全绿（`ok -` 断言 **4,067**（test-host **2,133**、test-host-safety **464**、test-catalog **887**，其余套件不变）、0 失败、退出码 0；B6 增量 +27 / +29）。注：`test-host-safety` 有 3 条事务用例依赖 `%TEMP%` 的跨会话锁是否有活主（无活主锁时这 3 条会跳过，计数为 461），其余断言恒定。
- 真机：`中间/v0.45.1-b6-verify.mjs`，**24 项断言、0 失败、约 10 秒**，证据 `中间/v0.45.1-基线/B6-真机复验.json`；修复前基线 `中间/v0.45.1-基线/B6-压线基线.json`（同参数：干净图框 4 处、擦边 1 处、旋转 2 处、层过滤 5 处；无 `confidence`/`skippedRotated`；review 无 rotation 列）。
- worker `cad-worker.ps1` PowerShell 7 与 Windows PowerShell 5.1 双 AST **0 错误**、ASCII-only；`review.lsp` 同样过 ASCII-only + 括号平衡门禁；工具面「描述 + schema」**33,465** 不变（B6 不新增参数/工具，只改规则与返回字段，预算未动）。
- 文档：`docs/guide.md` 的 `cad_inspect` 段新增 `text-line-overlap`/`circle-overlap` 行与「压线口径（v0.45.1 B6）」说明（`confidence`/`skippedRotated`、0.3 mm、层过滤、旋转跳过、与 v0.50 C3 真包围盒的关系）；`docs/limits.md` 新增 v0.45.1 B6 段并改掉旧的「文字暂不比较旋转」口径；`CHANGELOG.md` 新增 v0.45.1 B6 段（含 DXF 50 弧度这条真机修正）。
- **复审收口（独立只读复审：可发布，0 Blocker / 0 High / 1 Medium / 5 Low，全部处理）**：**M1** 静态门禁「review.lsp 无未闭合字符串」恒真（第一遍剥离字符串后第二遍已无引号、跨行状态丢失）→ 重写为带跨行状态与反斜杠转义的 `scanLispSource`，并用 3 条自测（故意未闭合要报 / 注释与字符串内容要忽略 / `\"` 转义不误判）防止再次空转；**L1** DXF 50 弧度 bug 的「症状」写错 → 改为「0.01°–0.573° 小角度被误当水平 + 单位错误，大角度分类不变」；**L2** 计数简写「4/1/2/5 → 0/1/0/1/1」类别不一致 → 统一写成「图框 4→0、擦边 1→0、旋转 2→1、层过滤 5→1、真压线 1→1」；**L3** `skippedRotated` 受 800 估框上限影响（第 800 个水平文字之后的旋转文字不计）→ 计数移到估框循环之前单独扫一遍，并补离线断言；**L4** `dsh-deg` 注释改成「换算方向与 dump.lsp 一致、格式按 review 的 `dsh-rnum`」；**L5** 注释把 5 个 fixture 写成「四个」→ 改为「四个任务清单 fixture + 1 个 0.3 mm 边界 fixture」。复审员独立复跑：离线 4,067 全绿、真机 24/24、双 AST 0 错误、工具面 33,465、契约 37/16/41；并额外用 `%TEMP%` 探针验证 **MTEXT rotation（90°/45°）同样能到达宿主**（B6 主证据脚本只用 TEXT）。**复审 v2 回执（2026-12-12）**：0 Blocker / 0 High / 0 Medium / 3 Low（limits 重复句、fixture 措辞残留、「计数在估框之前」门禁无法区分 v1 形态），3 条已分别改为删重复句、统一「四个任务清单 fixture + B6GRAZE 边界 fixture」、结构断言（计数循环不估框/不 break，估框循环含 `textBoundingBox` 且不含计数），并重跑 `test-catalog` 887 / 全量离线 4,067 全绿；**结论「可发布」，允许冻结为 B6 最终交付版本**（冻结哈希见任务清单 §7.6）。

### B4（上一批）

- `test-host`：**27** 条 —— `DRAWING_NOT_FOUND` 两种文案映射（`no open drawing matches` / `several open drawings match`）、错误优先级（同时含 `file not found` 与 `no open drawing matches` 的真实竞争消息也判 `DRAWING_NOT_FOUND`）、路由 no-match 也补 `cad_file action=list` 提示、worker 路由「未应答」精确文案→`AUTOCAD_BUSY` 的跨界握手（且不读成缺图纸）、`routedTo`/`activeDrawing` 回填（填空缺、工具自有值优先、无事实不伪造、字符串/数组/null 结果不动）、上下文收集（`rememberRoutingFacts` 在工具上下文内记录、空值忽略、上下文外 no-op）、缓存命中不重放旧路由事实（且不改缓存值）、非字符串 `drawing` 在宿主侧即报 `INVALID_ARGUMENT`。
- `test-host-safety`：假 worker **37** 条 —— 7 个工具逐一断言「`drawing` 到达 worker 对应 op（`frame`/`clean`/`hatch`/`draw`/`fonts`/`plot_style`）+ 结果带 `routedTo`/`activeDrawing`」；`cad_plot_style` 单图只发 `drawing`、不发批量 `drawings`/`paths`；`cad_bom` 自建结果（手工搬运已删）经工具出口回填；`drawing+drawings` 互斥且被拒不发请求；legacy 标记下旧 worker 不返回字段时**不伪造**；非字符串 `drawing` 与 `plot_style list+drawing` 都被宿主拒绝且**不发请求**；**AutoCAD 未应答时路由调用返回 `AUTOCAD_BUSY`、消息不含 `no open drawing matches`/`DRAWING_NOT_FOUND`**（复审 M1 的新用例）。
- `test-catalog`：静态门禁 **34** 条 —— 7 个工具声明可选 `drawing`（非必填、string）、6 个单图工具 + `cad_symbol` 两次调用 + `cad_part` 的请求转发、`cad_plot_style` 单图路由与互斥/`list` 拒绝 drawing、worker `$routableOps` 含 `frame`/`plot_style`（41 op 不变）、`plot_style` 不双重路由、worker 在路由恢复**之后**读 `activeDrawing`（经 guarded helper）、宿主 `withTransactionGuard` 唯一出口回填（`AsyncLocalStorage` + 只填空缺 + 旧 worker 不伪造）、`cad_bom` 手工搬运已删除、`DRAWING_NOT_FOUND` 两种文案、所有 no-match 抛点带开放图纸列表、列表 helper 用 `Ok` 区分「真没开图/读不到」、未应答不冒充 `DRAWING_NOT_FOUND`、3 次退避重试结构、非字符串 `drawing` 门禁、路由失败不自动回滚事务、宿主 `cad_file action=list` 提示、guide/limits/CHANGELOG 关键词、工具面上限。
- 全量离线：`npm run test:offline` 14 个套件全绿（`ok -` 断言 **4,011**（test-host **2,106**、test-host-safety **464**、test-catalog **858**，其余套件不变）、0 失败、退出码 0；B4 增量 +27 / +37 / +34）。注：`test-host-safety` 有 3 条事务用例依赖 `%TEMP%` 的跨会话锁是否有活主（无活主锁时这 3 条会跳过，计数为 461），其余断言恒定。
- 真机：`中间/v0.45.1-b4-verify.mjs`，**71 项断言、0 失败、32.0 秒**（v3 最终一轮），证据 `中间/v0.45.1-基线/B4-真机复验.json`；修复前基线 `中间/v0.45.1-基线/B4-路由基线.json`。
- worker `cad-worker.ps1` PowerShell 7 与 Windows PowerShell 5.1 双 AST **0 错误**、ASCII-only；工具面「描述 + schema」**33,465** ≤ 33,500（余量 35，未上调上限；复审后把 `cad_batch_plot` 的「在临时副本上操作」安全承诺加回）。
- 文档：`docs/guide.md`「多图纸路由」改写为「多文档路由（v0.45.1 B4）」（复审后修正工具清单：`cad_text` 只有 `drawings`、补 `cad_preview`；补 `drawing` 类型校验与「不要单独配旧 worker」）；`docs/limits.md` 新增 v0.45.1 B4 段（复审后修正真机口径、活动图读取范围、hint 条件、事务边界、预算）；`CHANGELOG.md` 新增 v0.45.1 B4 段（`cad_plot_style` 计划修正、真机口径修正、复审收口、预算）。
- **复审收口（独立只读复审：0 Blocker / 0 High / 2 Medium / 若干 Low，全部处理）**：Medium 1「`$app` 判空不可达、真正的「文档集合瞬读成 0」误报仍在」→ 重试改「最多尝试 3 次（首次 + 两次退避重试）」 + `Get-OpenDrawingNames.Ok` 区分「没开图/读不到」+ 读不到升级为 `AUTOCAD_BUSY` 语义，文档口径同步纠正；Medium 2「对应静态门禁空转」→ busy 门禁改结构断言、错误码优先级样例改成真实竞争消息、新增假 worker 未应答用例；Low：guide 工具清单、hint 判定键、活动图读取口径、真机时间戳/耗时、`cad_batch_plot` 安全承诺、`drawing` 类型校验、`plot_style list` 拒绝 drawing、`DRAWING_NOT_FOUND`/`NO_ACTIVE_DOC` 不自动回滚事务、旧 worker 兼容提示、`test-host-safety` 计数可变性说明。**复审第二轮回执的 6 条非阻塞项**：#1（missing 分支列表只读一次，`Format-OpenDrawingNames -Info`）、#2（「重试 3 次」措辞改成「最多尝试 3 次：首次 + 两次退避重试」）、#4（worker 未应答文案→`AUTOCAD_BUSY` 的跨界行为断言）已在 v3 处理；#3（事务不回滚的行为断言，需新增假 worker 场景）、#5（「读成功但 0 张」更保守文案）、#6（`test-catalog` B4 门禁计数口径）记入任务清单 B4.7 留待下批。

### B2（上一批）

- `test-host`：**35** 条 —— `AUTOCAD_BUSY` 映射矩阵（4 条仍映射：`RPC_E`/`CMDACTIVE`/`prompt`/`dialog`；2 条「没有返回」改为 `CAD_ERROR`；看门狗超时仍 `TIMEOUT`；解析失败不再带 Esc 重试建议）、`autoAbortDecision` 8 条（Host 超时基准、看门狗刚触发的固定超时 op 仍允许、宿主超时耗尽/不足跳过、`abort` 自身不递归、无对应工具不设限、跳过时给剩余时间）、`describeRecoveryVerdict` 18 条（9 种结论 × level/内容 + 无字段不返回）。
- `test-host-safety`：假 worker **41** 条 —— `cad_connect {recover:true}` 字段透传三态（干净 `ok` / 脏 `warn` 且带 `delta`、`warnings` / `preOp` 基线）、`AUTOCAD_BUSY` 时 `query→abort→query` 顺序、「仍忙 / 读不到 `CMDACTIVE` / 解卡失败」三种都**不重试**且保留原错误码、看门狗与用户取消（daemon 与 one-shot 两种传输）各恰好 1 次 `abort`、剩余超时不足时跳过且不发请求。
- `test-catalog`：静态门禁 **41** 条 —— op 41 与 dispatch/architecture 一致、`abort` 在 worker `$script:ReadOnlyOps` 与宿主 `READ_ONLY_OPS`（既有门禁覆盖两侧一致）、`abort` 被 dispatch/`$routableOps` 收录且豁免自动恢复与三类 journal、对话框只发 `WM_CLOSE`（不含 `WM_COMMAND/IDOK`）并报 `dialogStillOpen`、附着失败退化为 Esc、`Op-Recover` 三步字段与计数对比、已空闲不拿现场自比、读不到状态不报 `recovered:true`、attachOnly 不声称干净、预操作记录写在 op switch **之前**且成功后才清、`cad_connect` 不再无条件 `recovered:true`、宿主四处 `void abortAfterKilledCall(...)` 接线（按 reason 精确计数）、Host 超时基准常量、one-shot 取消显式 settle、`AUTOCAD_BUSY` 正则不含 `没有返回`、`abort` 不是工具且必有看门狗上限、`cad_status` 的 `stuckSuspected`（含 stale 判定）、guide/limits/CHANGELOG/验收记录关键词 4 条。
- 全量离线：`npm run test:offline` **14 个套件全绿**（日志 `中间/b2-offline-full.log`，`ok -` 断言 3,796 → **3,913** 条、0 失败、退出码 0；B2 增量 +35 / +41 / +41，`test-transport` 2 条按 B2.3 语义调整）；worker `cad-worker.ps1` PowerShell 7 与 Windows PowerShell 5.1 双 AST **0 错误**、ASCII-only。
- 复审（独立只读）：发现 **1 Blocker + 2 High + 9 Medium + 9 Low** 并全部处理（读不到状态不再报成功、已空闲不自比、attach-only 不声称干净、跨会话 marker 隔离、auto-abort 改 Host 超时基准、`cmdActive:null` 不重试、`abort` 失败保留原错误、`abort` 附着失败兜底、对话框只发 `WM_CLOSE`、静态门禁去空转、one-shot 取消显式 settle、dispose 后不起 abort、stale 判定改用文件时间、pre-op 用 fullName/字段校验等）；真机复验同步从 57 项补到 **62 项**（新增直连 worker 的 status 断言、host status 透传、C13 无假对比等）。
- 文档：`docs/guide.md` 新增「挂起与恢复（v0.45.1 B2）」章节（`abort` 行为、`recover` 三步、返回字段表、四种结论、自动解卡、`stuckSuspected`、多会话隔离、无图纸口径）；`docs/limits.md` 新增 v0.45.1 B2 段（breaking、真机口径修正、预操作记录、计数对比边界、会话隔离、对话框副作用、工具面预算）；`CHANGELOG.md` 新增 v0.45.1 B2 段（含复审收口）；`docs/architecture.html` 的 worker op 计数 40 → 41。
### B1（上一批）

- `test-host`：命令矩阵 **21** 条（拒绝 16：裸 `PLOT`/`-PLOT`/`_.-PLOT _Y`/满参数 `-PLOT`/`HATCH`/`-HATCH`/别名 `H`/`OPEN`/`-SAVEAS`/`RECOVER`/`XATTACH`/`REDRAW` 后跟 `ERASE`/分两条 `ZOOM`/行内第二条命令/尾随 `PLOT`/对话框命令；放行 6：完整 `ZOOM`、`REDRAW`、`-LAYER`、`-DIMSTYLE`、`\r` 拆开的完整链、空数组；另 1 条错误码）——直接调 `__test.assertCommandsSafe`，不启动 AutoCAD。
- `test-host-safety`：假 worker **7** 条——`-PLOT` 被宿主拒、错误码 `INVALID_ARGUMENT`、**不发** `op=command` 请求、不新增 `备份/` 文件；`["_.ZOOM","_E"]` 被拒且不请求。
- `test-catalog`：静态门禁 **11** 条——宿主/worker `$neverViaCommand` 名单逐项一致、`needsArgs` 名单一致、worker 判定在 `if ($minusForm)` 之前、宿主 `assertCommandsSafe` 在 `resolveBackupDirFor('cad_command')` 之前、`allowPartial` 已删除、`__test` 导出、guide/limits/CHANGELOG 关键词。
- 全量离线：`npm run test:offline` **14 个套件全绿**（日志 `中间/v0451-b1-offline.log`，`ok -` 断言 3796 条、0 失败、退出码 0）；worker `cad-worker.ps1` PowerShell 7 与 Windows PowerShell 5.1 双 AST **0 错误**、ASCII-only。
- 文档：`docs/guide.md` 新增「命令安全（v0.45.1 B1）」章节；`docs/limits.md` 新增 v0.45.1 B1 段（行为变化、多元素收紧、`-LAYER` 限制、备份语义、保守口径）；`CHANGELOG.md` 新增 v0.45.1 B1 段并把 B3 段的「B1 待后续批次」改为已落地。

### B3（上一批）

- `test-host`：`shouldBackup` 全矩阵 + 策略表覆盖 37 工具 + 文件名回退（含连字符/中文 label）+ save hint 八分支 + prune manual 保护，共 **87** 条；全量 1934 → **2021**。
- `test-host-safety`：假 worker 请求体「有/无 `backupDir`」矩阵、`force` 透传、`NO_BACKUP` 回归，共 **21** 条；全量 358 → **379**。
- `test-catalog`：策略表/worker 接线（顺序门禁在函数/分支块内比较，复审加固）/文档关键词静态门禁 **13** 条；全量 759 → **772**。
- 文档：`docs/guide.md`（自动备份、`cad_lisp`、`cad_file save`、版本快照章节）、`docs/limits.md`（v0.45.1 B3 段 + 旧说法修正）、`CHANGELOG.md`（v0.45.1 B3 段，两处默认行为变化加粗）。
- 工具面：「描述 + schema」实测 **33,447** ≤ 33,500（新增 3 个可选参数后仍在上限内）。
- 复审（独立只读）：发现 2 Medium + 5 Low 并全部修掉——save 去重时的恢复点语义、静态门禁空转、文件名回退边界、非 DWG 假快照、`BACKUP_FAILED` 出路、LISP 失败带恢复点、capture skip 原因分支、`cad_layer move dryRun` 判据；真机复验同步补到 69 项。

## 十、批次状态

六个批次全部实施完成：B1（§一）、B2（§二、§四）、B3（§三）、B4（§五）、B6（§六）、B5（§七）；v0.45.1 尚未发版（`package.json` 仍 0.45.0，发版走 `node scripts/release.mjs patch`）。
