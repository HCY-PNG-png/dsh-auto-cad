# A4 真机验收记录：批量出图与打印样式语义（v0.45.0）

> 对应任务清单 A4.1–A4.5。真机：AutoCAD 2026（25.1s 简体中文，R25.1.164）、Windows 10 26300、插件 v0.45.0（`DSH_AUTO_CAD_IT` 使用的同一台机器）。
> 复现脚本：`中间/a4-verify.mjs`（不进仓库）；原始报告：`中间/v0.45.0-基线/a4/verify-report.json`；样例图：`中间/v0.45.0-基线/a4/a4-batch.dwg`。
> **结论：26 项断言全部通过**（`ALL A4 REAL-MACHINE CHECKS PASSED`）。

## 1. A4.1 `cad_batch_plot` 的返回（N8）

测试图：模型空间画 380×250 mm 的矩形 + 一条斜线，`save_as` 到 `中间/…/a4-batch.dwg` 后走 `paths` 批量出图。

| 字段 | 实测值 | 说明 |
|---|---|---|
| `finalPdf` | `交付/A4-批量字段.pdf` | 合并时 = `merged.path` |
| `merged.pages` | 1 | — |
| `items[0].pageSizeMm` | **[380, 250]** | 裁切后的内容页（= `widthMm`/`heightMm` + 2×margin） |
| `items[0].pageSizeBasis` | `"cropped-content"` | 明确这个尺寸的口径 |
| `items[0].devicePageSizeMm` | **[420.16, 297.04]** | 裁切前 PDF 的真实设备页（A3；0.16/0.04 mm 是 600 dpi 取整） |
| `items[0].media` | `ISO_A3_(420.00_x_297.00_MM)` | **设备页**，不是交付页 |
| `items[0].plotSheet` / `sheet` | `A3` / `A3` | 同上 |
| `scaleApplied` / `effectiveScale` | `true` / `"1:1"` | 未传 `scale` |
| `finalPdf`（`merge:false`） | `items[0].deliverablePath` | 单张 = 字符串；多张为数组 |

结论：`pageSizeMm`（交付/裁切页）与 `devicePageSizeMm`（设备页）第一次被分开报告，`finalPdf` 直接给出要交的文件；表格中的 380×250 vs 420.16×297.04 就是两者不可混用的证据。

## 2. A4.2 单数 `drawing` 别名

```
cad_batch_plot {drawing:"a4-batch.dwg", merge:false}
```

实测 `count:1`、`finalPdf` 指向交付 PDF；宿主把别名转成 `drawings:["a4-batch.dwg"]` 发给 worker（`test-host-safety` 断言请求体里没有 `drawing` 字段）。
`drawing` 与 `drawings` 同时传会被宿主在参数层拒绝（`[INVALID_ARGUMENT]`），不会产生任何 worker 请求。

## 3. A4.3 模型模式的 `scale`（X4）

| 调用 | 实测 |
|---|---|
| `scale:"1:2"`（默认） | 抛 **`BATCH_PLOT_SCALE_UNSUPPORTED`**（错误码实测 `code:"BATCH_PLOT_SCALE_UNSUPPORTED"`），错误含「去掉 scale」「`cad_file {action:"export_pdf"…}`」两条出路；不发生出图 |
| `scale:"1:2"` + `DSH_AUTO_CAD_BATCH_SCALE=warn` | 仍出 1:1：`scaleRequested:"1:2"`、`scaleApplied:false`、`effectiveScale:"1:1"`（顶层与每张图都有），并给 `BATCH_PLOT_SCALE_IGNORED` warning |
| `scale:"1:1"` / 不传 | `scaleApplied:true`、`effectiveScale:"1:1"` |
| layouts 模式 `scale` | 不受影响（逐页转发 `export_pdf`，仍受 A2 的 1:N 预检约束） |

## 4. A4.4 `cad_plot_style apply` 的图幅判决（N9）

### 4.1 复现 N9：`OneNote (Desktop)` 拒绝 ISO 图幅

本机 `Get-Printer` 有 **`OneNote (Desktop)`**（Send to Microsoft OneNote 16 Driver）。用 AutoLISP `(vla-put-ConfigName layout "OneNote (Desktop)")` 把 A4 布局 `A4-N9` 切到该设备（仅验收用，不是插件能力；`vla-get-ConfigName` 读回确认成功）。该设备的 canonical media 是 `psk:ISOA4`，不是 `ISO_A4_(…)`。

```
cad_plot_style {action:"apply", style:"none", paper:"A2", layouts:["A4-N9"], save:true}
```

实测（默认，不带 `strict`/`switchDevice`）：

```
ok: true
paperApplied: false
mediaRejected: true
deviceName: "OneNote (Desktop)"
saved: true
savedWithRejectedPaper: true
hint: 传 switchDevice:true 可让工具先把布局设备切到 DWG To PDF.pc3 再设图幅；…
items[0].layouts[0].paperApplied: false
items[0].layouts[0].mediaRejected: true
items[0].layouts[0].canonicalMediaName: "psk:ISOA4"       ← 仍是旧图幅
```

worker warning 原文（ASCII）：

```
layout A4-N9 in a4-batch.dwg: paper: plot device 'OneNote (Desktop)' rejected the canonical media name
ISO_A2_(594.00_x_420.00_MM) (输入无效). A device that supports ISO sheets (for example DWG To PDF.pc3)
is required for an A0-A4 paper setting; pass switchDevice=true to switch the layout device first.
```

即：默认 `ok:true` 只表示「调用完成、样式/线宽按请求处理」，**图幅没生效是逐布局事实**；`saved:true` 也不会单独出现（`savedWithRejectedPaper:true` + 中文 warning「保存不等于页面设置正确」）。

### 4.2 `strict:true`

同一调用（`save:false`）加 `strict:true` → **`ok:false`**，`paperApplied:false`、`mediaRejected:true` 原样返回；`saved` 仍是独立事实。

### 4.3 `switchDevice:true`

同一调用加 `switchDevice:true` → worker 先把 `ConfigName` 切到 `DWG To PDF.pc3`、`RefreshPlotDeviceInfo()`，再重设 media（最多约 3 秒重试）：

```
ok: true
paperApplied: true
mediaRejected: false
deviceName: "DWG To PDF.pc3"
items[0].layouts[0].canonicalMediaName: "ISO_A2_(594.00_x_420.00_MM)"   ← 图幅真的变了
items[0].layouts[0].deviceSwitched: true
```

切设备计入布局变更（`configName` 在变更判定里），`save:true` 时会一并存盘；`save:false` 时仍是 memory-only（worker 给英文 warning，宿主给中文提示）。

## 5. 回归与边界

- **A1–A3 不回归**：`npm run test:offline` 全部套件通过；`DSH_AUTO_CAD_IT=1` 的 `test-worker` 在 A4 场景前后仍通过（A4 新增 `3z3` 真机场景；本机有 OneNote 时执行，无该设备时打印跳过）。
- **`paperApplied` 的回读口径**：`CanonicalMediaName` 写入后最多重试约 2.5 秒读取；读回值必须与请求名大小写不敏感相等。设备静默保留旧页（不抛错）也会判 `false`。
- **`switchDevice` 不是「换纸」**：它只换打印设备，不换请求的 media；若目标设备也不支持该 media，`mediaRejected` 保持 `true` 并说明「切了也不支持」。
- **只对真实 apply 生效**：`check` / `dryRun` 的 `paperApplied` 为 `null`（没有尝试写入），`mediaRejected:false`。
- **设备页 0.1 mm 级误差**：`devicePageSizeMm` 来自 PDF MediaBox，A3 实测 420.16×297.04 mm（600 dpi 设备页取整），与 media 名的标称 420×297 相差 0.16/0.04 mm，属正常；`pageSizeMm` 是裁切后的内容页，不受此误差影响。
- **不支持的场景**：模型模式批量 1:N 当时未实现（原排 v0.51；**后续更正：v0.51.0 未交付，仍为 backlog**）；layouts 模式仍不做裁切，`pageSizeMm` 是布局导出页；批量模式没有 A2 的 `contentBBoxMm`/`contentCoverage` 回读。
- **工具面**：新增 3 个参数（`drawing`、`switchDevice`、`strict`）后实测 33,490 字符，仍 ≤ 33,500；工具数 37 / worker op 40 / 面板路由 16 不变。

## 6. 如何重跑

```powershell
node 中间/a4-verify.mjs        # 真实 AutoCAD；结束时关闭临时图并停掉 worker daemon
```

预期最后一行：

```
RESULT: ALL A4 REAL-MACHINE CHECKS PASSED
```

报告写在 `中间/v0.45.0-基线/a4/verify-report.json`（含每条断言的 actual/expected）。复现 N9 需要本机存在 `OneNote (Desktop)` 打印设备；没有时脚本会跳过该段并打印提示。
