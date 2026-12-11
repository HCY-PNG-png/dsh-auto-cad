# A2 出图前预检 + 成品页校验：真机验收记录（v0.45.0）

本记录对应升级方案 §3.2（A2，关闭 **N1** 内容被裁/缩小、**X5** `media` 是请求值不是实际值），并包含 A2 的前置项 A3.1（`analyzePdfContent` 内容流分析器）。

**结论：通过。** 计划里有两处前提被真机推翻/修正（§5）：N1 的「0.12 缩放」其实来自 600 dpi 设备变换；「`x=-2000` + `autoFitPaper:true` 成品页完整」在 1:1 下物理不可实现。A2 按「不静默改比例」原则实现并用 A3→A2 的温和越界用例证明 autoFitPaper 的完整出图路径。

## 方法

- **环境**：AutoCAD 2026 R25.1.164.0（25.1s，Simplified Chinese）+ 本插件 worker + DSH 0.2.2-rc.5；Windows 10 26H2。离线/宿主测试用 PowerShell 7.7.0，真机集成套件用 Windows PowerShell 5.1（`test-worker.mjs` 固定 `powershell.exe`）。
- **测试图**：`cad_file new template:"GB-A2"`（GB-A2 国标模板，Model 空间页框正好 594×420 mm），保存为 `中间/v0.45.0-基线/n1-a2.dwg`。
- **可打印区标定图**：1000×800 的 `SOLID` 填充铺满页面（`probe-fill.dwg`），按同样比例出图后可见内容框 = 可打印区。
- **驱动方式**：修复前基线用 A2 改动前的 worker 经 `cad_file export_pdf` 真机出图；修复后场景用 one-shot JSON 协议调用新版 `cad-worker.ps1 -RequestFile`（与宿主 `callCad` 同一协议、同一份真实 AutoCAD），宿主侧的裁切与回读用 `pdf-tools.js`（`cropPdf` / `analyzePdfContent`）按宿主相同顺序复算（宿主代码本身在 `test-host-safety` 用真实 PDF fixture 端到端覆盖）。`DSH_AUTO_CAD_PLOT_OVERFLOW=warn` 用 one-shot 进程的独立环境变量验证。
- **取证**：`readPdfPageBox` 读 MediaBox；`analyzePdfContent` 读内容包围盒（路径 + 裁剪近似）与物理线宽；覆盖率 = 内容框面积 ÷ 页面面积。所有 PDF 与分析脚本见 `中间/v0.45.0-基线/`（含 README，可重跑）。

## 1. 可打印区实测（`DWG To PDF.pc3`）

用整页实心填充测出的可见内容框（= 可打印区）：

| media | 页面（标称） | 可打印区 | 损耗 |
|---|---|---|---|
| A2 594×420（纵向坐标 594×420） | 594.08×420.16 mm | **584×386 mm** | X 各 5 mm，Y 各 17 mm |
| A3 横向 420×297 | 420.16×297.04 mm | **410×263 mm** | 同上 |
| A3 纵向 297×420 | 297.04×420.16 mm | **287×386 mm** | 同上 |

即 **X 轴左右各 5 mm、Y 轴上下各 17 mm**（与代码里既有的「短边约 34 mm」经验值一致，并补齐了长边 10 mm 的一侧）。文件：`probe-fill-a3-land.pdf`、`probe-fill-a3-port.pdf`、`n1-baseline-a2-1to1.pdf`。

> 原计划把 `layout.PlotPaperMargins` / `PlotPaperSize` 当作可打印区来源；真机上这两个 ActiveX 属性在 AutoCAD 2026 的模型空间与图纸空间**都返回 null**（PowerShell 5.1 COM 实测），因此改用上表的实测边距，且只对 `DWG To PDF.pc3` 生效——其它设备不猜（预检 `skipped` + reason）。

## 2. N1 基线复现（修复前）

同一张 GB-A2 图、`paperSize=ISO_A2_(594.00_x_420.00_MM)`、`scale=1:1`：

| 项目 | 实测 |
|---|---|
| 页面 MediaBox | `[0 0 1684 1191]` pt = **594.08×420.16 mm**（标称 594×420，缩略图看起来正常） |
| 可见内容框 | `[24.92, 16.93, 588.88, 402.89]` mm = **563.96×385.95 mm** |
| 内容覆盖率 | **87.20%** |
| 线宽统计 | `{"1.44":4,"0.72":408}` pt（0.508 / 0.254 mm） |
| 现象 | 外边框与上方 17 mm 内容被裁到可打印区内；PDF 仍声称页面是 594×420 |

对照实验（证明 `-PLOT` 在放得下时忠实执行比例）：

| 实验 | 页面 | 内容框 | 结论 |
|---|---|---|---|
| A2 1:1 → A1 841×594 | 841.02×594.08 mm | **594.02×419.99 mm** | 1:1 被忠实执行 |
| A2 1:2 → A2 594×420 | 594.08×420.16 mm | **297.01×209.97 mm** | 1:2 被忠实执行 |

> 计划里说的 N1「0.12 缩放」来自 PDF 内容流开头的 `0.12 0 0 0.12 14 48 cm`：那是 600 dpi 设备空间（1 单位 = 1/600 in）到 pt 的变换，**每张图纸都有**，不是把图缩小到 12%。N1 的真实机制是：1:1 图大于可打印区时被**裁切**（内容框止于可打印区边界）；只有 `scale:"fit"` 才会把整幅缩小（A3 上 0.885 倍）。文件：`n1-baseline-a2-1to1.pdf`、`n1-baseline-a2-on-a1-1to1.pdf`、`n1-baseline-a2-1to2.pdf`。

## 3. 修复后行为

### 3.1 默认：硬报错，不交付裁切页

```
PLOT_CONTENT_CLIPPED: the 1:N plot is 594x420 mm (content at scale 1:1) but the printable area of
ISO_A2_(594.00_x_420.00_MM) on DWG To PDF.pc3 is only 584x386 mm. Use autoFitPaper:true (plot one
sheet up and crop back to the requested page), a bigger paperSize, a smaller plot scale (e.g. "fit"
or "1:2"), or DSH_AUTO_CAD_PLOT_OVERFLOW=warn to plot the clipped page anyway.
```

宿主把该错误映射为结构化错误码 `PLOT_CONTENT_CLIPPED`（`test-host` 断言）。

### 3.2 `autoFitPaper:true`：打大一号图幅，再裁回请求页面

worker 结果（one-shot）：

- `preflight.status = "auto-fit"`，`preflight.overflowMm = [10, 34]`；
- `autoFitPaper = { applied:true, requestedMedia:"ISO_A2_(594.00_x_420.00_MM)", plotMedia:"ISO_A1_(841.00_x_594.00_MM)", requestedPageSizeMm:[594,420], plotPageSizeMm:[841,594], cropTargetMm:[594,420] }`；
- 实际出图 PDF 页面 = A1 841.02×594.08 mm。

宿主裁切 + 回读（`cropPdf` 居中裁到 594×420 → `analyzePdfContent`）：

| 项目 | 实测 |
|---|---|
| 成品页面 | **594.00×420.00 mm** |
| 内容框（页内坐标） | `[0.00, 0.00, 593.90, 419.82]` mm |
| 内容覆盖率 | **99.94%** |
| 线宽 | `{"0.72":544,"1.44":2}` pt = 0.254/0.508 mm（A1 修复的线宽保留） |
| `mediaApplied` | true（`media` = 请求的规范名） |

文件：`n1-autofit-worker-a1.pdf`（worker 出的 A1 页）→ `n1-fixed-a2.pdf`（裁回后的成品）。

### 3.3 回退开关：`DSH_AUTO_CAD_PLOT_OVERFLOW=warn`

同一参数加该环境变量后出图成功，`preflight.status = "overflow-warned"`，结果带：

> PLOT_CONTENT_CLIPPED: the 1:N plot is 594x420 mm (content at scale 1:1) but the printable area of ISO_A2_(594.00_x_420.00_MM) on DWG To PDF.pc3 is only 584x386 mm; the plot will be clipped at the printable border while the page keeps the nominal media size (allowed by DSH_AUTO_CAD_PLOT_OVERFLOW=warn).

产物 `n1-warn-clipped.pdf` 与基线同为裁切页（8498 字节、页面 594.08×420.16、内容覆盖 87.20%），证明开关只降级行为、不改变出图链路。

### 3.4 越界图元：两种模式都明确报错（清单 A2.8-3 的实测修正）

在 GB-A2 图上加一条 `x=-2000` 的越界线后，模型范围变成 **2594×420 mm**：

- 默认：`PLOT_CONTENT_CLIPPED: the 1:N plot is 2594x420 mm ...`；
- `autoFitPaper:true`：`PLOT_CONTENT_CLIPPED: ...; no standard A-series sheet on this device is large enough (AutoCAD does not scale a 1:N plot), so autoFitPaper cannot keep the content complete. Use a smaller scale ...`（不交付裁切页）。

原因：本机 `DWG To PDF.pc3` 的可用图幅里，横向 A 系列最大只到 **A1 841×594**，纵向 A0 可打印 831×1155 mm，最大 media（`ISO_full_bleed_4A0` 1682×2378 mm）装不下 2594 mm；`-PLOT` 又不会自动缩放 1:N。因此「1:1 下 autoFitPaper 出完整页」在此用例**物理不可能**。按「不静默改比例」原则选择硬报错并给两条出路（改小 `scale` / 显式更大 `paperSize`/`plotConfig`）；`autoFitPaper` 的完整出图路径由 3.2（A2→A1）证明。

### 3.5 回归

| 场景 | 结果 |
|---|---|
| 普通 A3 单页：400×260 内容 1:1 出 A3 | ✅ `preflight.status:"fits"`；页面 420.16×297.04 mm；内容框 400×260 mm，位于可打印区居中位置（`[9.93,18.42,409.90,278.38]`）——1:1 忠实 |
| 图纸空间布局（`plotArea:"layout"`） | ✅ 预检 `skipped`（`reason:"paper-layout"`），出图与 v0.44 一致；A1 真机集成套件的布局出图步骤通过 |
| `scale:"fit"`（默认） | ✅ 预检 `skipped`（`reason:"fit-scale"`，fit 不会裁切），由回读的 `PLOT_CONTENT_SHRUNK` 告警负责「缩太小」信号 |
| 其它打印设备 / 像素 media / 自定义 media | ✅ 预检 `skipped` + reason，不猜、不误报 |
| A1 的线宽 PDF | ✅ `analyzePdfContent` 复测 `a1-baseline-legacy.pdf` = `{"0":3}`（N2 反例）、`a1-fixed.pdf` = 0.508/0.254/0.169 mm |

## 4. X5：`media` 改为设备实际值（宿主侧，`test-host-safety` 用真实 PDF fixture 验证）

| 场景 | `media` | `mediaApplied` |
|---|---|---|
| 设备产出与请求一致 | 请求的规范 media 名 | true |
| 设备换页（请求 A2、实际 A3） | `420x297 mm`（实际页面尺寸）+ warning `PLOT_MEDIA_MISMATCH` | false |
| 请求未给 media（布局也没有） | 实际页面尺寸 | null（没有可比对象） |
| `autoFitPaper` 裁回请求页面 | 请求的规范 media 名 | true（`marginMm` 留白不计为不一致） |
| 内容大于请求图幅、autoFit 主动放大页 | 实际页面尺寸 | false，但**不报** `PLOT_MEDIA_MISMATCH`（主动行为，`autoFitPaper.cropTargetMm` 说明原因） |

请求值保留在新增字段 `mediaRequested`。

## 5. 被真机推翻/修正的计划前提

1. **「N1 是越界图元把整幅缩到 0.12」→ 不成立**：`cm 0.12` 是 600 dpi 设备变换（每页都有）；1:1 越界是**裁切**，`fit` 才是缩小。预检因此按「1:N 内容尺寸 vs 可打印区」实现，而不是去追 0.12。
2. **「`x=-2000` + `autoFitPaper:true` 成品页完整」→ 1:1 物理不可能**（2594 mm > 本机任何可用图幅），实测按「不静默改比例」报错；清单 A2.8-3 据此修正，完整页路径由 A2→A1 用例证明。
3. **「`layout.PlotPaperMargins` / `PlotPaperSize` 可作可打印区来源」→ AutoCAD 2026 上均返回 null**（模型/图纸空间都试过），改用 §1 的实测边距表。
4. **「本机有横向 ISO A0 media」→ 不存在**：`ISO_A0_(1189.00_x_841.00_MM)` 在该设备上出图不会产生 PDF（这是测试 A0 时第一次出现 "no PDF appeared" 的原因）；实测只有 `ISO_A0_(841.00_x_1189.00_MM)`（纵向）。A2 的 autoFitPaper 图幅表已改为**只用实测存在的名字**（横向到 A1、纵向含 A0），并用 `test-plot-overflow` 钉住「不得再提出横向 A0」。`cad_batch_plot`/`cad_layout create` 原有的 A0 横向规划属既有缺陷，不在 A2 范围（已在 `docs/limits.md` 记录，留待 A4 按真机 media 表修正）。
5. **「`EXTMIN/EXTMAX` 就是模型范围」→ 分空间**：这两个变量随**当前活动空间**变化——图纸布局活动时读到的是一组小得多的图纸空间范围（实测布局1 活动时 `EXTMIN=28.85,19.80`、`EXTMAX=259.62,178.16`，切到 Model 后才是 `0,0 / 3200,420`）。若预检直接读，会在「用户当前在图纸空间、但显式出 Model 布局」时**漏检**（集成测试里正是这样"静默通过"的）。已改为预检读范围前临时激活 Model 布局、读完恢复原布局（`Get-ModelSpaceExtents`），真机验证：图纸布局活动 + 模型范围 3200×420 时正确报 `PLOT_CONTENT_CLIPPED: the 1:N plot is 3200x420 mm`，出图失败后活动布局仍是原图纸布局。

## 6. 测试与证据

- **离线**：13 套件全绿（`npm run test:offline`）。A2 新增 `test-plot-overflow`（从 worker 抽取 8 个真实纯函数，40 用例 × 84 条断言：尺寸/比例/朝向矩阵、0.5 mm 容差、7 种 skipped 分支、英寸 media、实测可用图幅选幅、模型空间范围读取、错误码与静态接线）；`test-pdf-ops` 新增 14 个 `analyzePdfContent` 用例（「全部 0 w」反例、多线宽分档、裁剪近似、pages 选择、坏流降级等）；`test-host` 新增 23 条 `buildPlotPostcheck` 矩阵断言（X5 media、padding、两个告警、参数校验、错误码；全量 1774→1797）；`test-host-safety` 用真实 PDF fixture + 假 worker 端到端覆盖回读字段、设备换页告警、autoFit 裁切落盘、margin、缩小告警、坏 PDF 只告警、裁切错误码、`cad_layout export` 共用分支；`test-catalog` 增加 33 条 A2 静态门禁（预检/回读接线、实测边距、fit-media 表无横向 A0、模型空间范围读取、文档与验收记录；全量 674→707）。
- **真机**：`DSH_AUTO_CAD_IT=1 node scripts/test-worker.mjs` → `ALL WORKER INTEGRATION TESTS PASSED`，其中 A2 场景：A2 1:1 → 拒绝；`autoFitPaper` → worker 打 A1、裁回后页面 594×420、内容覆盖 ≥95%；越界图元 → 两种模式报错；A3 400×260 1:1 → `fits`。另：原「长跑测试图」出图改为 `fit`（该图图元累积到 >1000×2000 mm，任何可用图幅都放不下 1:N）。
- **PowerShell**：worker PS 5.1 AST 0 错、PS 7 AST 0 错、0 个非 ASCII 字节。

## 7. 边界（详见 `docs/limits.md` v0.45.0）

- 预检只覆盖「模型空间 + `plotArea:"extents"` + 显式 `scale` + `DWG To PDF.pc3` + 可解析物理尺寸（MM/Inches）的 media」，其余 `skipped` + reason。
- 可打印区边距是**实测经验值**（5/17 mm），其它设备不套用（因此也不会误报）；换驱动/设备后预检自动跳过，回读仍生效。
- autoFitPaper 只换图幅、不换比例；无合适图幅即报错。
- 回读的内容框是**近似值**（不展开 Form XObject/Pattern；曲线取控制点；非轴对齐裁剪按轴对齐近似；文本只计数；`/Rotate` 不换算显示方向），只用于告警与证据，不参与裁切决策。
- `cad_batch_plot` 模型批量不做回读（它本来就打大一号再裁，A4 再补 `devicePageSizeMm`）；layouts 批量内部逐页 `export_pdf` 会经过同一分支。
