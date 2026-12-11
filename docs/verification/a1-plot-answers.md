# A1 出图答案序列参数化：真机验收记录（v0.45.0）

本记录对应升级方案 §3.1（A1，关闭 N2 / P10 细线）。**结论：通过，未发现需要回滚的缺陷**；计划里「`plotWithPlotStyles=false` 会让答案少一个」的假设被真机推翻，实现按实测结果落地（见下）。独立复审提出的 H1（显式「无样式表」被布局值覆盖）与 H2（预览缓存跨参数）已修复并复验（场景 10–12 + 假 worker 端到端），本记录随修复更新。

## 方法

- **环境**：AutoCAD 2026 R25.1.164.0（25.1s，Simplified Chinese）+ 本插件 worker（PowerShell 7.7.0）+ DSH 0.2.2-rc.5；Windows 10 26H2。
- **测试图**：新建图纸，`OUTLINE` 图层线宽 0.50mm、`THIN` 0.25mm、`CENTER` 0.18mm，各画一条 200mm 长的线；Model 布局 `PlotWithPlotStyles=true`、`PlotWithLineweights=true`；场景 1–8 时 `StyleSheet=""`，场景 10–12 追加两条带颜色（红/青）的线并先用 `cad_plot_style apply` 给 Model 布局设置 `monochrome.ctb`。另建 A3 横向图纸空间布局 `Sheet1`。
- **驱动方式**：直接以 one-shot 方式调用 `cad-worker.ps1 -RequestFile`（与宿主 `callCad` 同一条 worker 协议、同一份真实 AutoCAD），避免依赖插件重载；请求参数与 `cad_file export_pdf` / `cad_batch_plot` / `cad_preview` 宿主转发的一致。
- **PDF 取证**：解析成品 PDF 内容流，取 `q…Q` 内的 `cm` 缩放与 `w` 线宽操作符，按 `w × cm.scale × 25.4/72` 换算成物理毫米；同时统计描边颜色（`RG`）。
- **提示序列取证**：打开 AutoCAD 的 `LOGFILEMODE`，用真实出图命令跑完整序列，再按 GBK 解码命令历史日志逐条核对提示文本与答案数量。

## 结果

| # | 场景 | 期望 | 实测 |
|---|---|---|---|
| 1 | `export_pdf` 默认（跟随布局） | 三档真实线宽 | **0.508 / 0.254 / 0.169 mm**，页面 420×297mm；字段 `plotWithLineweights:true / plotWithPlotStyles:true / styleSheet:"" / plotAnswersVersion:2` |
| 2 | `plotWithLineweights:false` | 回到旧行为（全 0 宽） | 全部描边 `w 0`，字段 `plotWithLineweights:false` |
| 3 | `plotStyle:"monochrome.ctb"` | 纯黑 + 线宽保留 | 全部描边 `rgb(0,0,0)`，线宽仍是 0.508/0.254/0.169 |
| 4 | `plotWithPlotStyles:false` | 正常出图（答案数量不变） | 出图成功，`plotWithPlotStyles:false`，线宽保留；命令日志确认样式表问题仍会被问到 |
| 5 | `plotStyle:"no-such-table.ctb"` | 出图前拒绝，不挂起 | `PLOT_STYLE_NOT_FOUND`，错误里列出可用样式（含 `monochrome.ctb`），`CMDACTIVE=0` |
| 6 | 图纸空间布局 `Sheet1` | 19 答序列正常 | 出图成功，页面 420×297mm，`layout:"Sheet1"` |
| 7 | `DSH_AUTO_CAD_PLOT_ANSWERS=legacy` | 旧答案 + warning | 全部 `w 0`，`plotWithLineweights:false`，warning 点名该环境变量 |
| 8 | `cad_batch_plot`（1 张图） | 每张带线宽 + 新字段 | PDF 线宽 0.508/0.254/0.169；每项 `plotWithLineweights:true`、`plotAnswersVersion:2`，顶层也有 `plotAnswersVersion` |
| 9 | `cad_preview` 默认 / `plotWithLineweights:false` | 跟随布局 / 可关 | `true` / `false`，返回 `plotAnswersVersion:2`；两张 PNG 魔数合法 |
| 10 | 布局派生样式：`cad_plot_style apply style:"monochrome.ctb"`（内存）后**不传任何 plot 参数** `export_pdf` | 布局的 StyleSheet 真的生效 | `styleSheet:"monochrome.ctb"`，全部描边纯黑（原色为红/青） |
| 11 | 同一图纸显式 `plotStyle:"."` | 显式「无样式表」赢过布局值 | `styleSheet:""`，颜色恢复 `rgb(1,0,0)` / `rgb(0,1,1)`（红/青） |
| 12 | `plotStyle:"monochrome"`（简写） | 歧义时拒绝而不是猜 | `PLOT_STYLE_NOT_FOUND`，错误列出 `monochrome.ctb` 与 `monochrome.stb` 两个候选 |

旧行为基线（v0.44 的答案序列）：同一张图 `export_pdf`，PDF 内容流只有 `w 0`——这就是 N2 与 P10「0.25mm 线在缩略图里消失」的直接证据。

场景 10–12 是独立复审（H1：显式「无样式表」被布局值覆盖）整改后的复验：布局派生的 `StyleSheet` 会被读取并真正生效，而显式 `plotStyle:"."` 能覆盖它，两者都按预期出图；简写歧义则拒绝并给出候选。本轮复验同时确认 `Resolve-PlotStyleTable` 返回的**完整文件名**才交给 `-PLOT`（简写不会直接进命令提示）。

## 提示序列实测（AutoCAD 2026 简体中文）

| profile | 设备 | 答案数 | 说明 |
|---|---|---|---|
| model | `DWG To PDF.pc3` | **17** | 详细配置、布局、设备、纸张、单位、方向、颠倒、范围、比例、偏移、样式、样式表、线宽、着色、文件名、保存页面设置、继续 |
| paper | `DWG To PDF.pc3` + 布局 | **19** | 线宽之后多：按打印比例缩放线宽、先打印图纸空间、隐藏图纸空间对象 |
| raster | `PublishToWeb PNG.pc3` | **16** | 没有「输入图纸单位」一问；文件名由设备自动补 `.png` |

**被推翻的假设**：计划写「`plotWithPlotStyles=false` 时 AutoCAD 跳过『样式表名称』那一问、答案少一个」。真机日志显示回答「否」后**仍会问**「输入打印样式表名称或 [?]（输入 . 表示无）」，答案数量不变。因此实现不准备「少一答」的变体：`plotWithPlotStyles=false` 只把样式表答成 `.`（无），后续答案不移位；若某构建真的少一问，会表现为停在提示符并报错（不会静默出错图）。

## 边界

- 只保证 `DWG To PDF.pc3`（模型/图纸空间）与 `PublishToWeb PNG.pc3`（光栅）两种设备；其它 `pc3` 的提示顺序未验证，卡住时会检查 `CMDACTIVE`、Esc 清场并报错。
- 本版 `cad_preview` 只把「是否打印线宽」改为跟随布局，打印样式仍按兼容答案（样式开、无样式表）；A3 会把预览改成从成品 PDF 渲染，届时自然同源。
- 本次验收直接驱动 worker（与宿主同协议），宿主侧的参数透传与校验由 `test-host` / `test-host-safety` 的假 worker 端到端覆盖；离线矩阵由 `scripts/test-plot-answers.mjs` 覆盖。

## 对照《v0.45.0-出图可信-任务清单》A1 逐项核对

| 清单项 | 状态 | 说明 |
|---|---|---|
| A1.1 唯一构造器（`New-PlotAnswers -Spec -Profile`） | ✅ | 函数在 `cad-worker.ps1`；`raster` 保留「无 units 提示」差异；三个调用点（`export_pdf` / `cad_batch_plot` / `cad_preview`）全部改为构造 spec 后调用，旧手写答案已删 |
| A1.2 取值优先级：显式 > 布局 > 兼容默认 | ✅ | 四个答案位分别取 `layout.PlotWithPlotStyles` / `layout.StyleSheet`（空串/none → `.`）/ `layout.PlotWithLineweights` / `layout.ScaleLineweights`（仅 paper）；缺布局数据时兼容默认（样式开、线宽开、无表、不缩放） |
| A1.3 关键陷阱：`plotStyles=false` 少一问、两个变体 | ⚠️ 前提被真机推翻，按实测实现 | 实测回答「否」后仍会问样式表名称：**两种样式状态答案数量相同**，因此没有实现「无样式表名」变体（避免写一段不可达代码）；`plotStyles=false` 只是把样式表答成 `.`。默认值按 A1.2 跟随布局（不再固定 `_Y`+`.`）；显式 `plotWithPlotStyles:false` 走 `_N`+`.`。单测断言相应改为「两种状态同长 + 后续答案不移位」 |
| A1.4 新增参数（只增） | ✅ | `cad_file export_pdf` / `cad_batch_plot` 各 3 个、`cad_preview` 1 个；既有必填性不变 |
| A1.5 `.ctb` 预校验 | ✅ 并加强 | 复用 `cad_plot_style list` 的目录扫描；不存在 `PLOT_STYLE_NOT_FOUND` + 可用清单；另支持简写展开、`.ctb`/`.stb` 歧义拒绝、解析出完整文件名再交给 `-PLOT`、扫描缓存 120s |
| A1.6 返回契约 | ✅ | 三字段为**实际生效值** + `plotAnswersVersion:2`；batch 顶层与每张图/每页都带 |
| A1.7 回退 `DSH_AUTO_CAD_PLOT_ANSWERS=legacy` | ✅ | 真机验证：PDF 回到全部 `w 0`，结果带 warning |
| A1.8 验收·单测矩阵 | ✅ | 55 用例 × 175 断言，覆盖 model/paper/raster × 样式开/关 × 线宽开/关 × style 空/有/简写/歧义/缺失 |
| A1.8 验收·集成（图层线宽） | ✅ | `OUTLINE/THIN/CENTER` 图层 0.50/0.25/0.18mm → PDF `w` = 0.508/0.254/0.169mm（最大 ≈0.508mm ≈1.44pt）；另有 `DSH_AUTO_CAD_IT=1` 集成套件通过 |
| A1.8 验收·回归 `monochrome.ctb` | ✅ | 布局派生与显式两种路径都验证：全部描边纯黑、线宽保留 |
| 硬性版本约束 | ✅ | 工具 37、面板路由 16（清单写 15 是 v0.44.0 之前的旧数字，实际基线 16）均未变；返回字段只增；CHANGELOG 加粗 + 回退开关 |
| 文档 | ✅ | `CHANGELOG` / `guide` / `limits` / `README`（中文，含近期版本重点）/ `package.json` 0.45.0；`README.en.md` 不列工具参数，无对应改动 |

> 与清单唯一的实现性偏差是 A1.3：清单把它当作「必须实现两个变体」的陷阱，真机日志证明前提不成立。按原则 P4（不写不接线的规则）没有保留死代码，改为用单测钉住真实行为（同长、不移位），并把证据写进本记录与 CHANGELOG；若将来某个 AutoCAD 构建真的少一问，会表现为主出图报「停在提示符」而不是静默出错图，届时再按新证据加变体。

> **后续批次**：A2（出图前预检 + 成品页校验）已完成，真机验收记录见 [a2-plot-overflow.md](a2-plot-overflow.md)；本记录里「基线页框/预览随 A2/A3」中的页框对照已在 A2 闭合（`中间/v0.45.0-基线/`：563.96×385.95 → 594×420）。

## Definition of Done 对照（A1 范围）

| 清单 DoD | 状态 | 证据 |
|---|---|---|
| `npm run test:offline` 全绿 | ✅ | 12 套件连续 3 次 exit 0；新增 `test-plot-answers` 55 用例 × 175 断言 |
| `DSH_AUTO_CAD_IT=1` 集成测试通过 | ✅ | `ALL WORKER INTEGRATION TESTS PASSED`（本机 AutoCAD 2026，临时图纸，覆盖 preview / export_pdf 命令线出图链路） |
| PowerShell 5.1 / 7 双 AST 0 错误、worker ASCII-only | ✅ | PS 5.1 AST 0 错、PS 7 AST 0 错、`cad-worker.ps1` 0 个非 ASCII 字节；测试 harness 也按 5.1 跑通 |
| §0 基线证据（A1：`w=0` → ≥2 档） | ✅ | `中间/v0.45.0-基线/`：`legacy` 逐字复现修复前 `w=[0]`，修复后 `w=[0.1693, 0.254, 0.508]` mm；目录内 README 记录方法，可重跑 |
| 回退开关各验证一次（A1 范围） | ✅ | `DSH_AUTO_CAD_PLOT_ANSWERS=legacy` 真机验证：PDF 回到全 0 宽 + warning；其余三个开关属 A2/A3/A4 |
| `node scripts/release.mjs preflight` | ⏭ 未执行 | 属于发版动作，不在 A1 实现范围；本地已通过 `npm run test:offline` 与集成套件 |
