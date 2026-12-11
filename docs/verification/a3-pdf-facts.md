# A3 PDF 事实源：真机验收记录（v0.45.0）

本记录对应升级方案 §3.3（A3，关闭 **N13 / P4**「交付件无法回看」，并为 **N1/N2** 提供可自动化的证据），覆盖 A3.2–A3.6：`cad_pdf info` 事实字段、新增 `cad_pdf render`、出图/批量预览改为从成品 PDF 渲染、契约与回退开关。

**结论：通过。** 18 项真机断言全部通过（`中间/v0.45.0-基线/a3/verify-report.json`）：预览 PNG 与交付 PDF 同源同尺寸（420.16×297.04 mm 页 → 1920×1357 px，换算误差 <1 mm），旧链路光栅是 1920×1080 的固定档位图、明显不是交付页；`cad_pdf info` 报出三档真实线宽 0.17/0.25/0.51 mm 与页内内容框；`cad_pdf render` 用真实 `Windows.Data.Pdf` 渲出合法 PNG；回退开关 `DSH_AUTO_CAD_PREVIEW_FROM_PDF=0` 精确回到旧光栅；批量出图的预览取自**裁切后**的 380×250 页面（1920×1263）。

## 方法

- **环境**：AutoCAD 2026 R25.1.164.0（25.1s，简体中文）+ 本插件 worker（PowerShell 7.7.0 宿主、Windows PowerShell 5.1 渲染）；Windows 10 26H2；DSH 0.2.2-rc.5。
- **测试图**：`cad_file new`（空图）→ `cad_layer create` 三个图层（`A3-W50`/`A3-W25`/`A3-W18`，线宽 0.50/0.25/0.18 mm）→ `cad_draw` 画 380×250 的矩形 + 三条不同图层的线 → `save_as` 到 `中间/v0.45.0-基线/a3/a3-facts.dwg`。
- **驱动方式**：脚本 `中间/a3-verify.mjs` 直接 `import { __test } from '../index.js'`，用插件自己的 `runTool`（与对话调用同一条链路）驱动真实 AutoCAD；渲染部分走真实 `pdf-render.ps1`（Windows.Data.Pdf），**不**使用离线测试的渲染桩。原始报告：`中间/v0.45.0-基线/a3/verify-report.json`（含每一步的请求/返回 JSON）。
- **取证**：`readPdfPageBox` 读 MediaBox；`analyzePdfContent` 读内容框与物理线宽；`readPngInfo` 读 PNG 像素尺寸；PNG 魔数由宿主 `isPngFile` 校验。产物与报告都在 `中间/v0.45.0-基线/a3/`（不进仓库）。

## 1. A3.4 预览与成品同源（关键验收）

同一张图、同一参数 `export_pdf {paperSize:"ISO_A3_(420.00_x_297.00_MM)", scale:"1:1", previewPng:true}`：

| 项目 | 旧链路（`DSH_AUTO_CAD_PREVIEW_FROM_PDF=0`） | 新默认（A3，来自成品 PDF） |
|---|---|---|
| `previewSource` | `"raster"` | `"pdf"` |
| `previewPage` | 无 | `1` |
| PNG 尺寸 | **1920×1080**（`FHD` 光栅档位，与页面无关） | **1920×1357** |
| 交付 PDF 页面 | 420.16×297.04 mm | 420.16×297.04 mm |
| 换算核对 | 1920/1080 = **1.778**，与 420.16/297.04 = **1.4146** 不符 | 1920×297.04/420.16 = **1357.4 px**，实测 1357（误差 0.4 px ≈ 0.09 mm） |
| 文件 | `a3-old-chain.png`（8,688 B） | `a3-preview.png`（13,696 B） |

> 1 mm 容差换算：1920 px / 420.16 mm = 4.57 px/mm，所以「与成品页一致」的判据是 |高 − 1357.4| ≤ 4.6 px；实测差 0.4 px。
> 旧链路的 1920×1080 正是 N13/P4 的直观证据：预览是 `PublishToWeb PNG.pc3` 的固定档位光栅，与交付页的页面尺寸、裁切、线宽渲染都无关。`autoFitPaper`（打大一号图幅再裁回）时差异更大：旧光栅给的是**裁切前的大图幅页**。

## 2. `cad_pdf info` 报事实（A3.2）

对 `a3-preview.pdf`（1 页）执行 `cad_pdf {action:"info"}`，关键字段（完整 JSON 见报告）：

```json
{
  "pages": 1,
  "firstPageSizeMm": [420.16, 297.04],
  "pageSizesMm": [[420.16, 297.04]],
  "contentBBoxMm": [[19.97, 23.41, 399.91, 273.39]],
  "lineWidths": [
    { "widthPt": 0.48, "widthMm": 0.17, "count": 1 },
    { "widthPt": 0.72, "widthMm": 0.25, "count": 1 },
    { "widthPt": 1.44, "widthMm": 0.51, "count": 2 }
  ],
  "pagesAnalyzed": 1,
  "pagesTruncated": false,
  "textCount": 0,
  "analysisError": null
}
```

- **线宽**：三个图层的 0.50/0.25/0.18 mm 在 PDF 里是 **1.44 / 0.72 / 0.48 pt = 0.508 / 0.254 / 0.169 mm**（`widthMm` 取两位小数 → 0.51/0.25/0.17），与 [A1 记录](a1-plot-answers.md) 的真机数字一致；A1 之前这里会是单档 `0`（N2 反例见 `test-pdf-ops` 的 `"0 w"` fixture）。
- **内容框**：`[19.97, 23.41, 399.91, 273.39]` = 380×250 mm（模型范围 1:1），相对页面各偏移约 20/23 mm——`center:true` 把内容居中到可打印区（X 各 5 mm、Y 各 17 mm，见 A2 记录），不是「内容被缩到 76.1%」。同一次出图因此带 `PLOT_CONTENT_SHRUNK`（76.1% < 85%），属**真实**告警：本用例刻意只画了 380×250 的内容放在 420×297 页上。
- `pageSizesMm[0]` 与 `firstPageSizeMm` 一致（420.16×297.04：DWG To PDF 的 600 dpi 设备页，标称 420×297，误差 0.16/0.04 mm），说明 info 的既有两个字段没被改坏（只增不改名）。

### 2.1 用 `cad_pdf info` 复核 A1/A2 的基线证据（任务清单 §0）

`cad_pdf {action:"info"}` 对 `中间/v0.45.0-基线/` 已有的四份 PDF 复算，把 A1/A2 的静态记录变成可再算的事实：

| 文件 | `pageSizesMm` | `contentBBoxMm`（页内） | `lineWidths` | 说明 |
|---|---|---|---|---|
| `n1-baseline-a2-1to1.pdf`（A2 修复前） | 594.08×420.16 | `[24.92, 16.93, 588.88, 402.89]` = **563.96×385.95** | 0.25mm ×408、0.51mm ×4 | N1 复现：页面标称 A2、内容只剩可打印区（覆盖 87%） |
| `n1-fixed-a2.pdf`（A2 修复后） | 594×420 | `[0, 0, 593.90, 419.82]` | 0.25mm ×544、0.51mm ×2 | 覆盖 99.9%，外边框完整 |
| `a1-baseline-legacy.pdf`（A1 修复前） | 420.16×297.04 | `[109.93, 128.44, 309.91, 168.40]` | **`0` ×3** | N2 反例：三档线宽全部塌成 0 |
| `a1-fixed.pdf`（A1 修复后） | 420.16×297.04 | 同上 | 0.17 ×1、0.25 ×1、0.51 ×1 | 三档线宽（0.169/0.254/0.508 mm） |

> 这就是 A3.2 的价值：同一张交付件，`info` 能同时回答「页面多大、内容画在哪、线宽有没有丢」——A1/A2 的验收数字不再依赖一次性脚本。命令可重跑（`pdf-tools.js` 纯 JS，不需要 AutoCAD）。

## 3. `cad_pdf render`（A3.3）

```text
cad_pdf {action:"render", path:".../a3-preview.pdf", page:1, width:1600, name:".../a3-render-page1.png"}
→ { ok:true, action:"render", page:1, width:1600, bytes:10003, pages:1, validPng:true, kind:"test" }
```

- 真实 `Windows.Data.Pdf` 渲染（非离线桩），产物 `a3-render-page1.png` 10,003 B、PNG 魔数通过、宽度 1600 px。
- 同一动作省略 `name` 时输出到当前任务 `中间/`；`kind:"deliverable"` 落 `交付/`；`page` 超出真实页数直接报「PDF 只有 N 页」。
- 失败路径（离线 `test-host` 用渲染桩覆盖）：渲染器报错 → `PDF 页面渲染失败：<原因>。…需要 Windows PowerShell 5.1 与 Windows.Data.Pdf…`，目标文件保持原样（先渲 `*.tmp.png`、验魔数、再原子替换）。

## 4. 回退开关（A3.5）

- `DSH_AUTO_CAD_PREVIEW_FROM_PDF=0` + 同参数出图 → `previewSource:"raster"`、PNG 仍是 1920×1080 的旧光栅、**没有** `PREVIEW_FALLBACK_RASTER` warning（用户显式要求旧链路）。
- 默认链路下渲染失败（离线 `test-host` / `test-host-safety` 用抛错的渲染桩模拟）→ 保留旧光栅、`previewSource:"raster"`、warning `PREVIEW_FALLBACK_RASTER`（含依赖说明与「已沿用旧 -PLOT 光栅图」）；连光栅都没有时 `previewSource:"none"` 并说明「本次没有生成预览图」。出图本身不因预览失败而失败。

## 5. 批量出图的预览取自裁切页（A3.4）

两张 380×250 的 DWG 走 `cad_batch_plot {previewPng:true, previewSize:"fhd"}`：

| 项目 | 实测 |
|---|---|
| 每张图的裁切页 | `[380, 250]` mm（`pageSizeMm`） |
| `previewSource` | `"pdf"`、`"pdf"` |
| 预览 PNG | **1920×1263**（1920×250/380 = 1263.2）、12,664 B、位于 `中间/出图-<时间>/预览/` |
| 与整页的区别 | 整页 420×297 会是 1358 高；裁切页是 1263，**不是**整页也不是旧 1920×1080 档位 |
| 合并 PDF | 2 页（`batch.pdf`，4,606 B），`previews[].source` 同为 `"pdf"` |

## 6. 离线与集成验证

- `npm run test:offline`：14 套件全绿（13 个离线套件 + `test-release`）。
  - `test-pdf-ops`（A3.1 既有）：`analyzePdfContent` 14 个用例，含 **「全部 0 w」N2 反例**（`lineWidthsPt {"0":2}`）、**多线宽分档**、裁剪/原始 bbox、MediaBox/CropBox、pages 选择与坏流降级——A3.6 的三条 fixture 要求由它们承担（`test-catalog` 有静态门禁盯住这三个用例名，避免被删）。
  - `test-host`：新增 **97** 条（`pdfPreviewSizeWidth` 档位映射、`resolvePdfRenderWidth` 边界、`pdfPreviewPngPath`、`isPngFile`、`buildPdfInfoFacts` 全字段 + 50 页截断 + 坏 PDF 降级、`renderPdfPagePng` 校验/原子替换/坏 PNG/渲染失败、`attachExportPdfPreview` 五种状态、`attachBatchPlotPreviews` 成功/回退/预警合并/无裁切页、`cad_pdf` schema 与 `render` 动作端到端；全量 1797→**1894**）。
  - `test-host-safety`：新增 **33** 条假 worker 端到端（`export_pdf` 预览来自交付 PDF、渲染失败回退旧光栅 + warning、回退开关不渲染、模型批量预览来自各自裁切页、`cad_pdf render/info` 真值；全量 293→**326**）。假 worker 新增了模型模式 `batch_plot` 分支，出图产物用真实 PDF fixture，宿主裁切/回读/渲染路径全部真跑。
  - `test-catalog`：新增 **28** 条静态门禁（info 事实构造器与 50 页上限、render 复用 `pdf-render.ps1`、原子替换与 PNG 魔数、两处预览接线、`previewSource`、`PREVIEW_FALLBACK_RASTER`、回退开关、**worker 未被 A3 改动**、`cad_pdf` 动作/参数、A3.6 的 `test-pdf-ops` fixture、三份文档与记录；全量 707→**735**）。
- `DSH_AUTO_CAD_IT=1` 集成：`test-worker` 的既有真机套件（A1/A2 场景）继续通过 `ALL WORKER INTEGRATION TESTS PASSED`；A3 的真机验证用 `中间/a3-verify.mjs`（与集成套件同一份 worker/AutoCAD，独立记录）。
- `cad_worker.ps1` 一行未改：A3 全在宿主（`index.js` + `pdf-render.ps1`），`test-catalog` 有静态门禁防止 PDF 渲染逻辑漂进 worker。

## 7. 已知近似与限制

与 A2 记录同一套口径（见 [docs/limits.md](../limits.md) 的 v0.45.0 段）：

- `contentBBoxMm` 来自纯 JS 内容流分析器：只读 `/Contents` 的路径操作，不展开 Form XObject/Pattern/Shading，曲线取控制点、裁剪按轴对齐盒近似、文本只计数不进包围盒。**只用于核对与告警，不用于裁切决策**。
- `lineWidths` 是「描边时生效的物理宽度 = `w × sqrt|det(CTM)|`」；填充、`/gs /LW`、表单 XObject 内的描边不计入。
- `info` 只分析**前 50 页**（`analyzedPagesMax`），更长的图册给真实 `pages` 与 `pagesTruncated:true`。
- 预览渲染依赖 **Windows PowerShell 5.1 + Windows.Data.Pdf**；`previewPng` 会让一次出图多做一次渲染（旧光栅仍在出图调用里生成，作为回退），见 limits 的「A3 出图预览改为从成品页渲染」。
- `cad_preview`（模型空间截图）没有改成从 PDF 渲染——它本来不产出 PDF，A3 只改「出图预览 PNG」这条链。

## 8. 可重跑

```powershell
# 真机（需要 AutoCAD 2026 + 一个空 AutoCAD 会话；会新建一张临时图并在结束时关闭）
node 中间\a3-verify.mjs
# 报告与产物：中间\v0.45.0-基线\a3\（verify-report.json + 4 个 PNG/PDF 证据）

# 离线
npm run test:offline
```
