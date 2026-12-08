# dsh-auto-cad

让 DeepSeek Harness 直接操作本机 **AutoCAD 2026**：37 个 `cad_*` 工具覆盖图纸查看与体检、批量绘图与编辑、模型/布局出图与交付包、BOM 与图纸维护，并带一个显示当前任务、最近出图、进度取消和常用命令重跑的面板；另外内置并自动安装 **GB/T 14689 A1–A4 国标图纸模板**，不覆盖用户已有文件。仅支持 Windows，需安装 AutoCAD 2026。

插件不依赖任何原生模块。每次调用把请求写成临时 JSON，用 PowerShell 5.1 或 7 跑 `cad-worker.ps1`，脚本通过 AutoCAD 的 COM 自动化接口（`GetActiveObject("AutoCAD.Application")`）操作图纸，最后输出一行 JSON 给 Host。COM 调用在 AutoCAD 忙时会被系统拒绝，脚本内部会按 `RPC_E_CALL_REJECTED` 自动重试。默认使用常驻 worker 复用进程；`DSH_AUTO_CAD_NO_DAEMON=1` 可退回一次性进程。

## 工具

| 工具 | 用途 |
| --- | --- |
| `cad_connect` | 附着到运行中的 AutoCAD，或在 `start=true` 时启动它；`recover=true` 会按 Esc 解开卡住的命令 |
| `cad_status` | 读当前图纸状态、布局、打开的图纸、系统变量、图形范围、打印设备可用 media 列表 |
| `cad_query` | 读图层（含线宽）、图元几何（含句柄）、按句柄查包围盒、按窗口过滤图元、按关键字查文字、块、样式、系统变量；相同查询复用缓存 |
| `cad_preview` | 把图纸渲染成 PNG 预览图并返回路径（只读；支持 window 局部裁切与 scale/origin 坐标换算，图纸未修改时相同参数复用缓存，配合 `read_image` 看效果） |
| `cad_draw` | 一次批量画直线、圆、圆弧、多段线、文字、块、标注 |
| `cad_edit` | 按句柄或按图层/类型筛选修改属性、移动、复制、旋转、缩放、镜像、删除；一次调用合并成一个撤销步 |
| `cad_layer` | 批量建层/改色/线宽/线型/冻结锁定/关闭打印，或把 0 层对象整体迁到指定层；支持 dryRun |
| `cad_dim` | 编辑已有标注：改文字覆盖、改样式、改 DIMSCALE、改箭头类型、更新、设 DIMASSOC=2 更新 |
| `cad_title` | 识别“线+文字”标题栏里的图名：先块属性，再按图名标签/关键词/字高/位置打分返回候选 |
| `cad_undo` | 撤销最近的编辑（`_.UNDO`） |
| `cad_transaction` | 事务式编辑：begin 建撤销标记+备份点，commit 保留，rollback 一次性回滚；工具报错自动 rollback |
| `cad_inspect` | 一次调用返回图纸概览：文件状态、布局、图元/图层统计、图形范围/图幅、体检问题、下一步建议（体检 + 统计合一，复用 review 缓存，支持 verbose/overlapChecks 等参数） |
| `cad_batch_plot` | 多图纸批量 1:1 出 PDF、自动裁白边、合并成带书签的交付 PDF（临时副本，不改原图）；`layouts` 可批量出图纸空间布局；`previewPng=true` 可顺带每张图 PNG；`titles`/`titleMap` 可指定书签图名；面板显示实时进度、可取消 |
| `cad_layout` | 新建 A0–A4 布局（A4 默认纵向，其余横向）、按比例建视口、从图纸空间出 PDF |
| `cad_frame` | 生成与内置 GB-A1–A4 模板一致的图框/标题栏（A0–A4，按比例缩放）；检测到已有标题栏默认跳过，`force=true` 强制叠加 |
| `cad_diff` | 对比两版 DWG 的几何/文字差异（Model/任意布局/all），支持文件夹成对比较、HTML 报告与差异标记 DWG |
| `cad_xref` | 外部参照：列表 / 绑定 / 路径修复 / 打包（把参照复制到 DWG 同目录并改相对路径） |
| `cad_bench` | 只读性能基准：文档信息、逐图元扫描 per-100、query 100/500 计时，定位大图瓶颈 |
| `cad_rename` | 批量重命名图层/块/文字样式/标注样式/布局，或磁盘上的 DWG/DXF/PDF 文件；默认先预览 |
| `cad_clean` | 清理模型空间：删重复图元、零长度线、空文字，再 PURGE + AUDIT；默认自动备份、执行并保存 |
| `cad_snapshot` | 版本快照：自动快照带元数据，可列历史、按时间点回滚、按数量清理 |
| `cad_fonts` | 检查文字样式引用的字体是否缺失（换电脑文字变“问号”的主因），`fix=true` 可替换为可用字体 |
| `cad_batch_attr` | 批量修改多张 DWG 的标题栏/块属性，支持 `{stem}`、`{index}`、`{date}` 等占位符；默认先预览 |
| `cad_hatch` | 从内部点或闭合边界创建剖面线/实体填充，图案、比例、角度、图层可设 |
| `cad_symbol` | 插入 GB 常用符号：表面粗糙度、基准、向视图箭头、剖切符号、中心线标记、形位公差框格、中心孔标记 |
| `cad_part` | 参数化零件：齿轮、阶梯轴、螺栓/螺母/垫圈/键/销、滚动轴承、弹簧（GB 简化画法，一次出图） |
| `cad_text` | 批量查找/替换文字（TEXT/MTEXT/块属性），支持正则、统一字高/样式、跨图纸 |
| `cad_bom` | 导出块属性 / AutoCAD 表格为 CSV 或真正的 Excel 工作簿（xlsx，多 sheet，GB 明细表排版），可从 CSV/Excel 按句柄或图号回写，也可把 CSV/XLSX 写成 AutoCAD TABLE（`action=write-table`） |
| `cad_standard` | GB 图层/线型/标注样式/文字样式模板：检查或一键套用 |
| `cad_pdf` | PDF 工具（纯 JS）：info / merge / extract / split / rotate（旋转）/ reorder（重排）/ stamp（水印页码）/ cover（封面目录页） |
| `cad_plot_style` | 打印样式与页面设置：列出/检查/套用 CTB/STB（monochrome 出黑白），可批量处理多张 DWG |
| `cad_package` | 一键交付包：合并 PDF（默认带封面/目录，可加水印/页码）+ 低版本 DWG（+DXF）+ 字体检查 + 清单 + zip；`titleMap`/`titles` 可覆盖目录，`titleFromTitleBlock` 支持线+文字标题栏启发式识别 |
| `cad_selftest` | 在临时图纸里自测新建/绘图/查询/编辑/撤销/LISP/预览/另存，不碰你的图纸 |
| `cad_lisp` | 在当前图纸执行一段 AutoLISP 并取回结果（多步绘图首选）；可传 `file` 直接加载 .lsp，返回真实执行耗时 `acadMs` |
| `cad_command` | 发送命令行命令并等待执行完成（轮询 CMDACTIVE；只读命令不产生 DWG 备份） |
| `cad_file` | 新建（`template="GB-A3"` 可直接从国标模板新建）、打开、保存、另存 DWG/DXF（2018/2013/2000）、导出 PDF（可顺带 PNG 预览）、清空模型/布局空间、关闭（按路径/全部）、列出图纸 |
| `cad_workspace` | 管理输出目录：按任务建 `交付/` 与 `中间/`，让 `cad_file` 的相对路径自动落位 |

## 输出目录（交付 / 中间）

开工时调用 `cad_workspace {action:"begin", task:"减速器装配图"}`，插件会在**会话工作区**下建立：

```
<工作区>/
└── CAD输出/                      ← 根目录，可用 DSH_AUTO_CAD_OUTPUT_DIR 改名
    ├── .dsh-cad-workspace.json   ← 状态：当前任务、任务列表
    └── 减速器装配图/              ← 一个任务一个文件夹
        ├── 交付/                  ← 最终交付文件
        └── 中间/                  ← 测试、草稿
```

之后 `cad_file` 的**相对路径**会自动落到当前任务里：

| 调用 | 落到 |
| --- | --- |
| `cad_file {action:"export_pdf", path:"装配图.pdf"}` | `交付/装配图.pdf` |
| `cad_file {action:"export_pdf", path:"probe.pdf", kind:"test"}` | `中间/probe.pdf` |
| `cad_file {action:"export_pdf", path:"D:\\x\\y.pdf"}`（绝对路径） | 原样使用，不重定向 |

- 没调 `begin` 就直接传相对路径也行：插件会用**当前图纸名**自动建一个任务文件夹（拿不到图纸名时用"任务"）。
- 同名任务复用同一个文件夹，不会重复创建（返回 `created:false`）。
- `current` 查看当前任务与已落盘文件数，`list` 列出所有任务，`forget` 只清除"当前任务"标记（不删文件）。
- 任务名里的 `\ / : * ? " < > |` 会替换成 `_`，超过 60 字符截断。
- 目录就是普通文件夹，删掉 `CAD输出` 等于重置，下次 `begin` 会重新建。

## AutoLISP 执行（`cad_lisp`）

`cad_lisp` 把源码以 **GBK(ANSI_936)** 写成临时文件，再用一条内联表达式执行：临时把 `SECURELOAD` 设为 0 → `vl-catch-all-apply 'load` → 立刻还原 → 把结果/错误写进旁路文件。因此：

- 不需要信任路径，也不会因为 `SECURELOAD=1` 静默失败；
- 语法或运行时错误会作为**工具错误**返回具体信息（如 `LISP error: 输入的列表有缺陷`），不再是黑盒；
- 中文注释与字符串正常（源文件按 GBK 写，符合 CAD 的读取方式）；
- 最后一个表达式的值从 `result` 字段返回。

注意：`load` 是**逐条读取求值**的，语法错误之前的那些表达式已经执行过——写多表达式脚本时先自查括号。

## 预览（`cad_preview`）

把图纸渲染成 PNG 并返回文件路径，配合 `read_image` 就能“看”画得对不对。

- 默认 `view="extents"`（图形范围，自动缩放）、`size="auto"`：按图形范围最长边自动选 `hd`(1280×1080)→`fhd`(1920×1080)→`4k`(3840×2160)（A2 及以上会直接用 4K，细线更清楚）；也可显式指定 `preview`/`hd`/`fhd`/`qhd`/`4k`/`8k`，或用 `media` 直接传 canonical media 名。
- **坐标换算**：返回 `extents`、`scale`（px/mm）和 `origin`（图像左上角对应的图纸坐标，`[x, y]`）。像素与图纸坐标互换：
  `px = (x - origin[0]) * scale`，`py = (origin[1] - y) * scale`。`mappingBasis:"extents-fit"` 表示按“图形范围等比适配整图”计算。
- **窗口预览**：`window=[x0,y0,x1,y1]`（图纸坐标 mm）只渲染局部；内部先出 extents 图，再按上面的映射裁切，返回裁切后的 `scale`/`origin`/`crop`。A2 图截主视图时无需先 `_.ZOOM` 改视图，也不会因此产生备份。`window` 仅支持 `rotation=0`。
- 输出路径：相对路径自动落到当前任务 `中间/`（`kind="deliverable"` 进 `交付/`）；不传 `path` 时自动命名 `预览-<时间>.png`。
- 走命令行 `-PLOT`，在一次命令里回答完所有提示，最后对“是否保存对页面设置的修改”回答 **N**——因此**不会写回布局设置**：已保存的图纸预览后仍然是已保存状态（返回里的 `drawingModified:false`）。
- 目前**只支持模型空间（Model）**：`-PLOT` 对图纸空间布局的提示序列不同，强行出图可能把图纸弄脏，所以 paper-space 布局会直接报错；需要布局出图时用 `cad_file export_pdf`。
- 耗时约 3–6 秒（4K 档更久，光栅渲染为主）。旋转只支持 `0/90/180/270`，通过横向/纵向 + 反向打印近似实现；旋转时不做 `window` 裁切/坐标换算。
- 局限：媒体名必须在本机 `PublishToWeb PNG.pc3` 里存在；换机器若提示找不到，用 `size` 换一档或 `media` 指定本机名字（`cad_status` 会返回当前打印设备的可用 media 列表）。

## 编辑与撤销（`cad_edit` / `cad_undo`）

修改已有图纸优先用 `cad_edit`，而不是重画。句柄来自 `cad_query` 的 `handle` 或 `cad_inspect` 的 `samples`。

| action | 参数 | 说明 |
| --- | --- | --- |
| `set` | `props` | 改 `layer`、`color`（ACI；256=ByLayer、0=ByBlock）、`linetype`、`lineweight`、`text`、`height`、`rotation`（度） |
| `delete` | — | 删除图元 |
| `move` / `copy` | `displacement=[dx,dy]` | 平移；`copy` 返回新句柄 |
| `rotate` | `base`、`angle` | 绕基点旋转（度） |
| `scale` | `base`、`factor` | 以基点缩放 |
| `mirror` | `p1`、`p2`、`keepSource` | 关于两点连线镜像；默认保留原图元 |

- `handles` 与 `filter` 二选一；`filter={layer?, type?, limit?}` 按当前空间扫描，`limit` 默认 500，超过会报错要求缩小范围（大图建议先 `cad_query` 拿句柄）。
- 一次调用里的所有修改用 `StartUndoMark/EndUndoMark` 合并成**一个撤销步**：`cad_undo {steps:1}` 就能整体回退。单个句柄失败只记录在 `results[].error`，不影响其它句柄。
- 编辑会改图形；插件不会自动保存。要保存用 `cad_file action=save`。

## 图纸体检（`cad_inspect`）

只读扫描当前布局，返回按严重程度排序的问题清单，每条带 `count`、`message`、`samples`（示例句柄）和可选的 `fix` 建议。

`cad_inspect` 同时返回文件状态、布局、图元/图层统计、图形范围/图幅、缓存状态和下一步建议；原来的 `cad_review` 已合并到这里，`verbose`、`overlapChecks`、`minTextHeight` 等参数保持一致。

覆盖的检查：

| code | 级别 | 含义 |
| --- | --- | --- |
| `layer-zero` | warning | 图元画在 0 层（对象线/中心线应在专用图层） |
| `zero-length` / `zero-radius` | warning | 长度≈0 的线、半径≈0 的圆/弧 |
| `tiny-entity` | warning | 线长/半径小于 `minSize`（默认 0.01 mm） |
| `duplicate-entity` | warning | 类型、图层、几何完全重合的图元 |
| `explicit-color` / `explicit-linetype` / `explicit-lineweight` | info | 图元单独覆盖了随层属性 |
| `text-height` | warning | 文字高度小于 `minTextHeight`（默认 2.5 mm） |
| `text-empty` | warning | 空文字/空多行文字（已去掉 MTEXT 格式码） |
| `block-attribute-empty` | warning | 块参照里有空属性（标题栏/明细表没填全） |
| `dimassoc-off` | warning | 有标注但 `DIMASSOC=0`，尺寸不关联几何 |
| `units` / `measurement` | warning | 图形单位不是毫米 / 不是公制 |
| `empty-layer` / `hidden-layer` | info / warning | 空图层；有图元但关闭/冻结的图层 |
| `sheet-size` | info | 按图形范围估计图幅（A0–A4，2% 容差） |
| `no-entities` | warning | 当前空间没有图元 |

结果里的 `samples` 可直接作为 `cad_edit` 的 `handles` 修正；`summary` 还包含图元/图层计数、`byType`/`byLayer`、范围、文字最小高度、块属性统计。体检约 1–2 秒（747 个图元实测）。

规则是启发式的：重复判定只认精确几何重合，可能把有意重叠的图元报出来；`empty-layer` 也会列出 `0`、`Defpoints` 这类系统图层，按需忽略即可。`review.lsp` 必须和 `cad-worker.ps1` 放在同一目录，升级或移动插件时要一起带走。

## 出图（`cad_file export_pdf`）

- 比例走 `Layout.StandardScale` 枚举（该构建的 Layout 没有 `CustomScale` 属性）。`scale:"1:1"` → 枚举 16，实测 A3 页面上 120×80 mm 的图形输出正好 120.0×80.0 mm。
- 支持 `1:1、1:2、1:4、1:5、1:8、1:10、1:16、1:20、1:30、1:40、1:50、1:100、2:1、4:1、8:1、10:1、16:1、20:1、30:1、40:1、50:1、100:1`；若本机构建的比例枚举与标准值不同，用 `scaleEnum` 直接传数字。
- 显式设置 `rotation`（0/90/180/270）、`center`（默认 true）、`plotArea`（extents/display/limits/layout）、`PaperUnits=mm`。
- 结果里带回实际生效的 `standardScale / rotation / centered / media / plotArea`，便于核对。
- 出图统一是同步打印（不再使用后台打印作业），脚本会等 PDF 写完（大小稳定）再返回；`PlotToFile` 偶发 E_FAIL 会自动重试 3 次。
- **打印边距**：`DWG To PDF.pc3` 的 A3 可打印区约 420×263 mm（上下各约 17 mm）。1:1 打印标准 A3 图框时上下会被裁掉；需要像素级完整图框时，用更大图幅 1:1 出图后裁切 MediaBox。

## 批量出图与合并（`cad_batch_plot`）

一次交付多张图：

- `drawings`：已打开图纸的名字或路径；`paths`：磁盘上的 DWG 路径（每张图复制到临时目录，在副本上出图，原文件与已打开文档都不会被修改）。
- 每张图按图形范围自动识别图幅（A4–A0，2% 容差），用**大一号**的图纸按 1:1 出图：A3→A2、A2→A1、A1→A0，避开 DWG To PDF 短边约 34 mm 的打印边距，保证图框完整。
- 再用 `EXTMIN/EXTMAX` 把每页 MediaBox 居中裁到图形范围；裁切与合并由 [pdf-tools.js](pdf-tools.js) 完成（纯 JS、无外部依赖，重写 xref，不改变内容）。
- 默认合并成一份带书签的 PDF（每张图一条）写入 `交付/`；原始 PDF 与单张裁切 PDF 留在 `中间/出图-<时间>/`。
- `merge=false` 只输出单张裁切 PDF 到 `交付/`；`marginMm` 可额外留边（0–20 mm）；`media` 可强制指定图幅；`layout` 目前只支持 Model。
- 实测 3 张图（A3+A3+A2）约 15–17 秒；合并 PDF 3 页，页面尺寸分别为 420×297、420×297、594×420 mm，书签指向正确，`sourceUntouched:true`。
- 限制：仅模型空间；大于 A0 可打印区的图会报错；每张图会多占一个临时 DWG 的空间。

## 多图纸路由（`drawing` 参数）

`cad_query`、`cad_draw`、`cad_edit`、`cad_undo`、`cad_preview`、`cad_inspect`、`cad_lisp`、`cad_command`、`cad_file`（`save`/`save_as`/`export_*`）都支持 `drawing`：传另一张已打开图纸的名字或路径即可操作它，执行完自动切回你原来的活动图纸。

```
cad_query {what:"count", drawing:"01_输入轴.dwg"}
```

这个参数只是临时激活，不会保存或关闭目标图纸。`cad_batch_plot` 不依赖它，自己管理临时副本。

## 运行引擎（PowerShell 5.1 / 7）

插件优先使用 **PowerShell 7（pwsh.exe）**，找不到时回退到 **Windows PowerShell 5.1**。选中哪个引擎会在 `cad_status.environment.host.powershell` 与 `environment.os.psEdition` 里显示。

- 发现顺序：`%ProgramFiles%\PowerShell\7\pwsh.exe` → `7-preview` → `%ProgramW6432%\PowerShell\7` → `PATH` 里的 `pwsh.exe` → 都没有才用 `System32\WindowsPowerShell\v1.0\powershell.exe`。
- 强制指定：设置环境变量 `DSH_AUTO_CAD_SHELL`，值可以是 `pwsh`/`7`、`powershell`/`5.1`，或某个 PowerShell 执行文件的完整路径。改完在插件页重新加载即可生效。
- **不支持 Git Bash / WSL**：`cad-worker.ps1` 是 PowerShell 脚本，Git Bash 不是 PowerShell 解释器。把 `DSH_AUTO_CAD_SHELL` 指到 `bash.exe` 会被忽略并在 `cad_status.environment.issues` 里给出 `shell-override` warning；直接 `bash cad-worker.ps1` 会报 `syntax error near unexpected token 'param('`，用插件参数 `bash -NoProfile … -File` 会报 `-N: invalid option`。如果非要从 Git Bash 启动，只能在 Git Bash 里再调用 `powershell.exe -File …`，最终仍然依赖 PowerShell。
- **PS7 的关键差异**：`Marshal.GetActiveObject()` 在 .NET Core 里被移除，PS7 原生无法附着到已运行的 AutoCAD。worker 内置了一个 `oleaut32!GetActiveObject` 的 P/Invoke 垫片，编译一次后缓存为 `%TEMP%\dsh-cad-rot-v1-ps7.dll`（约 2.5 KB），之后每次启动直接加载。5.1 走系统自带 API，完全不走垫片。
- 一次性成本：PS7 首次调用要编译垫片（约 0.25–0.5 秒），之后为 0。
- 每次调用的启动开销：5.1 约 190–210 ms，PS7 约 260–280 ms（多约 70 ms）。
- 反过来，PS7 的 COM 属性读取更快：`cad_status` 里 45 次属性读取，5.1 约 1.4 秒，PS7 约 0.6 秒——所以默认 PS7 整体更快。
- PowerShell 7 需要是 **Windows 版**（自带 WindowsDesktop 运行时），`recover` 用的 WinForms + SendKeys 已在该环境下实测通过。

## PowerShell 7 升级提示

当检测到**本机只有 Windows PowerShell 5.1**（找不到任何 `pwsh.exe`）时，插件会在加载后约 4 秒弹出一个原生 Windows 对话框：

- 标题 `dsh-auto-cad`，说明 PowerShell 7 是微软当前维护的版本、插件在其下启动更快且 COM 调用更稳定，并给
  **微软官方安装说明**：<https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows>
- 三个按钮：**打开下载页面**（用默认浏览器打开上面的链接）、**稍后提醒**、**不再提示**。

规则与实现：

- 判断依据是 `resolveShell()` 没有找到任何 `pwsh.exe`。**装了 PowerShell 7 就不会弹**；用 `DSH_AUTO_CAD_SHELL` 强制 5.1 也不会弹（那是显式选择）。
- 引擎只在**插件加载时**确定，所以装完 PowerShell 7 后要在插件页重载一次 `dsh-auto-cad`（或重启 DSH），插件才会切换过去、提示才会停止。这句话也写在弹窗正文里。
- "稍后提醒" 之后 14 天内不再弹；"不再提示" 永久不再弹。选择记录在 `%LOCALAPPDATA%\dsh-auto-cad\pwsh7-notice.json`，删除该文件即可重置。
- 设 `DSH_AUTO_CAD_NO_PWSH7_NOTICE=1` 可完全关闭这个提示。
- 同时 `cad_status.environment.issues` 会有一条 `powershell-7-recommended`（warning 级，不影响 `environment.ok`），弹窗关掉后仍可查到。
- 对话框由 `notify-pwsh7.ps1` 用 WinForms 绘制，插件通过一个短命的 PowerShell 启动器以 `Start-Process -WindowStyle Hidden` 拉起，**不阻塞任何工具调用**，也不会闪控制台窗口。
- 注意：`Start-Process -WindowStyle Hidden` 会让 Windows 把首次 `ShowWindow` 按隐藏处理，所以脚本在 `Shown` 事件里再显式 `ShowWindow(SW_SHOWNORMAL)` 一次，否则窗口存在但不可见。

## 环境自检

插件在三个时机检查运行环境：

1. **加载时**（`apply`）做宿主侧检查：系统是否 Windows、Windows PowerShell 5.1 是否存在、worker 脚本是否存在、临时目录是否可写。不合格会在 Host 日志打印 `[dsh-auto-cad] 运行环境不满足要求…`。
2. **每次工具调用前**再检查一次；不合格时直接返回中文错误，而不是抛一个 `spawn ENOENT`：
   ```
   运行环境不满足要求：
   - 插件文件缺失：…\cad-worker.ps1。插件目录被移动或删除会失效，请重新安装 dsh-auto-cad。
   ```
3. **`cad_status`** 额外读取更深的信息：Windows 版本、PowerShell 版本/位数、AutoCAD 安装记录（注册表 release / product / 路径 / `acad.exe` 是否存在）、`AutoCAD.Application` ProgID、进程号与版本、是否在运行。

结果在 `cad_status.environment`：

- `ok`：是否满足最低要求（error 级问题为 0）
- `issues[]`：每项含 `level`（error / warning / info）、`code`、`message`（中文提示）、`messageEn`（原始英文）
- `host` / `os` / `autocad`：明细

| code | 级别 | 含义与处理 |
| --- | --- | --- |
| `platform` | error | 不是 Windows，插件无法工作 |
| `powershell` | error | 找不到可用的 PowerShell（5.1 与 7 都不可用） |
| `worker` | error | 插件文件缺失（目录被移动或删除），需重新安装 |
| `temp` | error | 临时目录不可写 |
| `autocad-missing` | error | 未安装 AutoCAD 或 ProgID 未注册 |
| `autocad-not-registered` | error | 有安装目录但自动化接口没注册，启动一次 AutoCAD 即可 |
| `autocad-version` | warning | 版本不是 2026（R25.1），可能缺属性 |
| `autocad-not-running` | info | 已安装但没运行，用 `cad_connect {start:true}` |
| `powershell-bitness` | warning | 32 位 PowerShell，COM 可能失败 |

AutoCAD 没运行或没安装时 `cad_status` **不报错**，而是返回 `connected:false` 加上述问题清单，所以排查环境先调它。

## 会话状态与恢复

- `cad_command` 的 `timeoutSeconds`（默认 20，范围 5–90）现在真正生效：worker 内部按它等待，Host 看门狗在 `timeoutSeconds + 15` 秒兜底，报错会带上**最后发送的命令**。
- 被看门狗中止时不会执行 `finally`，所以 `variables` 会在改动前写入 `%TEMP%\dsh-cad-pending-vars.json`，**下一次调用**自动恢复并给出 warning。
- AutoCAD 停在命令提示符时会拒绝**所有** COM 调用（连 `SendCommand(ESC)` 也拒绝），只有真实键盘 Esc 能解；`cad_connect {recover:true}` 会用 `SetForegroundWindow`（含 `AttachThreadInput` 强制前台）+ `SendKeys {ESC}` 完成解卡。

## 稳定性与安全（v0.3）

- **自动恢复**：Host 在 watchdog 中止或检测到调用“停在提示符”时写入 `%TEMP%\dsh-cad-recover-needed.json`；下一次绘图类调用会先按 Esc 并等待 `CMDACTIVE=0`，恢复后正常执行并给出 warning。恢复失败时标记会保留，需要手动 `cad_connect recover=true`。
- **交互命令预检**：`cad_command` 发送前拦截已知会卡住的命令——不带参数的 `_.ZOOM`、`_.PLINE`、会弹对话框的 `_.EXPORT`/`_.LAYER`、`_.-HATCH` 等——直接报错并建议 `cad_draw`/`cad_lisp` 或补全参数，不再干等 20 秒。
- **自动备份**：`cad_edit`、`cad_command`、`cad_file close discard=true` 等写操作执行前把当前 DWG 复制到当前任务的 `中间/备份/<图纸>-<时间>.dwg`（v0.14 起旁边带 `.json` 元数据，可用 `cad_snapshot` 查看/回滚）。备份是磁盘上最后一次保存的版本，未保存的修改不会包含进去（warning 会说明）。设 `DSH_AUTO_CAD_NO_BACKUP=1` 可关闭。
- **`cad_selftest`**：在临时图纸里跑 新建 → 绘图 → 读取 → 编辑 → 撤销 → LISP → 预览 →（可选）另存，最后关闭临时图纸并切回原图，不碰你的图纸。本版 AutoCAD 新建临时图纸约需 30 秒，所以自检通常 30–40 秒。
- **常驻 worker**：默认复用同一个 PowerShell server 进程（`-Server` 模式）处理请求，省掉每次启动 PowerShell + 脚本解析；空闲 10 分钟自动退出，插件停用/重载时也会清理。设 `DSH_AUTO_CAD_NO_DAEMON=1` 可强制回到一次性进程；常驻模式启动失败会自动回退。
- 实测：`_.ZOOM _W` 卡住被 watchdog 中止后，下一次 `cad_query` 自动按 Esc 恢复；`_.-HATCH` 被预检秒拒；`cad_edit` 产生备份且 `close discard` 时再次备份；`cad_selftest` 8/8 通过（含预览和另存）。

## 布局与视口（`cad_layout`）

模型空间的图可以直接出图，但学校/交付常要求“图纸空间 + 图框 + 视口”。`cad_layout` 分三步：

```text
cad_layout {action:"create", paper:"A3", layout:"装配图-A3"}
cad_layout {action:"viewport", layout:"装配图-A3", scale:"1:2", margin:10}
cad_layout {action:"export", layout:"装配图-A3", path:"装配图-A3.pdf"}
```

- `create`：新建布局，自动设 `DWG To PDF.pc3`、A0–A4 图纸尺寸、`PaperUnits=mm`、布局打印类型，并把新布局设为当前。
- `viewport`：默认在可打印区（距纸边 `margin=10mm`）建一个矩形视口，目标点为模型范围中心，按 `scale=1:2` 设置视口比例并锁定。可用 `bounds=[x0,y0,x1,y1]` 指定图纸范围，或用 `viewCenter=[x,y]` 指定模型目标点。默认会先清掉布局里已有的视口（`clear=false` 可保留）。
- `export`：从指定布局按 1:1 出 PDF。统一同步打印，不会留下后台作业与后续预览冲突，结果里的 `layout`/`media` 可核对。

> 预览 `cad_preview` 仍只支持模型空间；布局请用 `export`。视口的自动居中/比例已按模型范围计算，若你的图不在原点或希望留特定边距，用 `viewCenter`/`bounds` 微调；也可以在 AutoCAD 的布局里直接拖动视口。

## 图框生成器（`cad_frame`）

在模型空间生成 GB 图框 + 右下角 180×56 标题栏，A0–A4、横/纵向均可，`scale` 自动换算成模型尺寸，文字高度也按比例缩放：

```text
cad_frame {paper:"A3", scale:"1:2", fields:{title:"减速器装配图", drawingNo:"ZJ-00", designer:"胡同学", school:"机械设计课程设计"}}
```

- 图幅：A0 1189×841、A1 841×594、A2 594×420、A3 420×297、A4 297×210。
- 边距：默认装订边左 25mm；A0/A1 其他边 10mm，A2–A4 其他边 5mm；可用 `marginLeft` 等覆盖。
- 图框线放在 `FRAME` 层、文字放在 `TEXT` 层；只新增图元，不清理已有内容，所以建议在空白图纸或副本上先试。
- 标题栏字段：`title`、`drawingNo`、`designer`、`date`、`scaleText`、`reviewer`、`material`、`school`、`sheetCount`；`date` 默认当天，`scaleText` 默认跟随 `scale`。
- 例如 A3 + 1:2 会在模型空间画 840×594 的框，打印在 A3 上正好是标准图幅。

## DWG 版本降级与 DXF 检查（`cad_file`）

`cad_file` 的 `save_as` / `export_dxf` 支持 `version`：

```text
cad_file {action:"save_as", path:"01_输入轴-2013.dwg", version:"2013"}
cad_file {action:"export_dxf", path:"01_输入轴.dxf", version:"2018"}
```

- DWG：`2018` → `AC1032`、`2013` → `AC1027`、`2000` → `AC1015`；不传 `version` 保持当前/native。
- DXF：默认 2018（`AC1032`），可传 `2013`（`AC1027`）或 `2000`（`AC1015`）。
- 结果会回传 `version`、`fileVersion` 和 DXF 的 `validDxf`（检查文件头 `$ACADVER` 与结尾 `EOF`）；不完整会给 warning。
- 这组枚举在本机 AutoCAD 2026 上实测得到（不是文档里的通用 `acSaveAsType` 顺序）。

## 两版图纸对比（`cad_diff`）

改图后核对差异：

```text
cad_diff {before:"旧版/装配图.dwg", after:"新版/装配图.dwg"}
```

- 只读：把两份图复制到临时目录，分别打开、跑只读体检脚本、关闭并删除副本；不修改原文件。
- 按**句柄**匹配：新增/删除/修改分别列出，修改会给出每个字段的 before/after（坐标按 `tolerance`，默认 0.001mm）。
- 同时返回文字增删改、图层增删；`detailLimit` 控制每类明细条数（默认 50，最大 500）。
- `layout` 支持 Model、任意图纸空间布局名或 `"all"`（逐个布局对账，某侧缺少的布局会标 `missingBefore`/`missingAfter`）。
- `before`/`after` 传**文件夹**时按相对文件名成对比较，返回每对摘要、只在一边的文件和差异合计；目录模式默认生成 HTML 报告。
- `report=true` 生成 HTML 差异报告（单文件默认不生成）；`mark=true` 生成 `*-差异标记.dwg`：after 副本上用红色圆标新增/修改、叉标删除，图层 `DIF_MARK`。
- 两次文件若句柄完全不同（例如重新导出/复制实体），会呈现为大量新增/删除，这是预期行为。

## CAD 出图面板

插件启用后，左侧栏多一个 **CAD** 图标，点开是出图面板：

- **最近出图**：`cad_preview`、`cad_batch_plot`、`cad_file export_pdf` / `cad_layout export` 产生的文件。PNG 与 PDF 都显示首页缩略图，**点击卡片在面板内打开预览**（PNG 大图；PDF 为服务端渲染的逐页图片，可上一页/下一页；`Esc`、点遮罩或「关闭」退出，预览里可下载）。文件已被移动/删除的记录会自动从面板移除；图片加载失败时显示占位卡片，不再显示破图图标。
- **操作时间线**：最近 50 条 CAD 调用，含工具名、摘要、耗时、成功/失败；每条带任务名，顶部**任务筛选**按钮可以只看某个任务（如「减速器装配图」）的操作和出图，默认「全部」。
- **任务常用命令一键重跑**：选中任务后，筛选条下方出现「常用命令」chips（该任务最常用的可重放命令，使用最近一次参数），点一下直接重跑；时间线里可重放的行尾也有 ↻。重跑只对读/出图类工具开放（预览、查询、体检、批量出图、交付包、BOM 导出、字体检查等），绘图/编辑/命令/LISP 不开放；有长任务进行中时按钮禁用。
- **删除任务**：选中任务后任务条上出现「删除任务」，点击后在下方弹出二次确认，可选「仅移除记录」（只清面板历史）或「连同输出文件删除」（再删掉 `CAD输出/<任务>/` 整个文件夹）；删除不可撤销，若它是当前任务会一并清除当前任务标记。
- 标题栏显示**当前任务**（来自 `cad_workspace begin`，并持久化在面板缓存里）；「最近出图」在「全部」视图下按任务分组，每组带任务名、条数和首张预览缩略图，出图卡片信息里也显示任务。
- PDF 出图（`cad_pdf` / `cad_package` / `cad_batch_plot`）点开时在面板内直接看首页并可翻页（服务端用 Windows 自带 `Windows.Data.Pdf` 把页面渲染成 PNG，桌面壳不依赖浏览器 PDF 插件）；带封面/目录的 PDF 会标注「含封面/目录（N 页前置）」。
- **刷新**：重新拉数据，按钮左侧显示「更新于 时:分:秒」，手动刷新成功后短暂显示「已刷新」；面板空闲时每 5 秒自动刷新一次，有长任务在跑时每 1 秒刷新（看进度）。
- **当前图纸缩略图**：面板顶部显示当前 AutoCAD 活动图纸的 PNG 缩略图（后台用临时副本生成并缓存 5 分钟，不打开/保存你的图纸；图纸名和生成时间一并显示，生成中显示占位）。
- **导出操作报告**：点「导出操作报告」把最近 100 条操作和 40 条出图记录写成 Markdown，落到当前任务 `交付/操作报告-<时间>.md`，页面用 notice 显示保存路径。
- **长任务进度**：`cad_batch_plot` 运行期间面板顶部出现进度卡片——进度条、`done/total`、百分比、当前图名、已用时间，旁边是「取消」按钮；取消在当前这张图出完后生效，已完成的 PDF 仍会裁切合并。
- **重载插件**：第一次点会变成「确认重载？」，5 秒内再点一次才执行——它会短暂停用 `dsh-auto-cad`（正在执行的 CAD 调用会中断），随后停用再启用并自动刷新页面，用来让改过的 `client.js` 或脚本生效；如果页面没有自动刷新，按 `Ctrl+R` 手动刷新。
- 面板颜色全部取自 DSH 主题 token（`--dsw-alias-*`），跟随皮肤与明暗主题；文字不再压在品牌色实心上，不会出现白底白字。
- 数据存在 `%LOCALAPPDATA%\dsh-auto-cad\panel-state.json`，只保留最近 100 条操作和 40 条出图；HTTP 接口为 `/dsh-auto-cad/panel`、`/dsh-auto-cad/file?id=…`、`POST /dsh-auto-cad/reload`。
- 这些 HTTP 路由挂在 Host 的 Web 载体服务（`webServer`）上。该服务是异步启动的 Cordis Service，所以面板路由必须等它就绪再注册（v0.28.1 起用 `ctx.inject(['webServer'])`，载体重建时会自动重挂）；路由注册结果写在 `%LOCALAPPDATA%\dsh-auto-cad\panel-routes.json`，面板报「HTTP 404」时先看这个文件。
- 面板只在 Web GUI（浏览器页面）里可用；如果启用后侧边栏没出现 CAD，刷新一次页面即可。面板数据是本地缓存，删掉 JSON 不会影响图纸。

## 批量重命名（`cad_rename`）

支持两类目标，默认 `dryRun=true` 只预览，确认后传 `dryRun=false` 才真正改名。

### 图纸内名称
```text
cad_rename {scope:"drawing", target:"layers", mapping:{"OUTLINE":"A-OUTLINE", "TEXT":"A-TEXT"}}
cad_rename {scope:"drawing", target:"layers", rule:{find:"WALL", replace:"A-WALL"}, dryRun:false}
cad_rename {scope:"drawing", target:"layouts", mapping:{"布局1":"装配图-A3"}}
```

- `target`：`layers`、`blocks`、`textstyles`、`dimstyles`、`layouts`；一次只处理一种。
- `mapping`：精确旧名→新名。
- `rule`：`find`（字面查找）、`replace`、`prefix`、`suffix`；只改匹配的名字，不匹配的保持原样。
- 只替换名称，引用会自动跟着变（图层上的图元、块参照等）；`0` 层和 `Model` 布局不能改。
- 改名会检查非法字符、目标重名和空名；**不支持名称互换/链式改名**（A→B 同时 B→C），需要先改成临时名再分两步。
- `dryRun=false` 时先备份当前 DWG 到当前任务的 `中间/备份/`，再执行；结果里返回 `backup` 和逐项 `applied`。

### 磁盘文件
```text
cad_rename {scope:"files", directory:"图纸", extensions:["dwg"], rule:{find:"_旧", replace:""}}
cad_rename {scope:"files", directory:"图纸", mapping:{"01_输入轴.dwg":"01_输入轴-旧.dwg"}, dryRun:false}
```

- `directory` 默认当前工作区；相对路径按工作区解析；`recursive=true` 递归子目录。
- `extensions` 默认 `["dwg","dxf","pdf"]`；只处理匹配扩展名的文件。
- 文件 `mapping` 的键可以带扩展名，也可以只写去扩展名的名字；新名字不带扩展名时沿用原扩展名。
- 只改文件名，不改 DWG 内部标题/属性；目标已存在、非法 Windows 文件名、重名目标都会被拒绝，**不会覆盖**。
- 大小写改名（如 `alpha.dwg` → `Alpha.dwg`）会先改临时名再改目标，Windows 上也能生效。
- 文件 scope 不需要 AutoCAD，也不产生 DWG 备份（改名本身可逆）；如果文件正被 AutoCAD 打开，重命名可能失败，错误会逐项返回。

## 清理与交付处理（v0.6）

### 清理图纸（`cad_clean`）
```text
cad_clean {dryRun:true}                                  # 只统计，不改图
cad_clean {}                                             # 删除重复/零长度/空文字 + PURGE + AUDIT（自动备份并保存）
cad_clean {steps:["purge","audit"]}                      # 只清理未使用对象并修复图纸错误
```

- 步骤：`duplicates`（完全重合的重复图元）、`zero`（LINE 长度 ≤ 0.001、CIRCLE/ARC 半径 ≤ 0.001）、`text`（去掉 MTEXT 格式码后为空的文字）、`purge`（COM `PurgeAll`，清未使用图层/块/线型/文字样式等）、`audit`（`AUDIT _Y` 修复图纸错误）。
- 默认直接执行并保存；执行前自动备份当前 DWG 到当前任务的 `中间/备份/`，结果返回 `backup`、每类删除数、示例句柄、PURGE 移除的命名对象数和 AUDIT 结果。
- 重复判定是严格的：类型、图层、几何一致（TEXT/MTEXT 还要内容与字高一致）才删；`INSERT`、标注、填充、块定义内部和图纸空间都不参与。
- `save=false` 只改内存（之后用 `cad_file action=save`）；`dryRun=true` 时 PURGE/AUDIT 不会执行。

### 字体检查与修复（`cad_fonts`）
```text
cad_fonts {}                                             # 只读：列出每个文字样式的字体、类型、路径、是否缺失、被引用次数
cad_fonts {fix:true}                                     # 按内置回退字体替换所有缺失字体（自动备份并保存）
cad_fonts {fix:true, mapping:{"hztxt.shx":"gbcbig.shx"}} # 指定替换字体
```

- 查找顺序：AutoCAD 支持路径（含 AutoCAD fonts 目录）→ Windows Fonts → 注册表字体族名；无扩展名的字体（如 `txt`）按 `.shx` 解析。
- 缺失字体是图纸换电脑后文字变“问号”的最常见原因；`usedBy` 告诉你这个样式被多少图元引用，修复优先级一目了然。
- 内置回退：SHX → `FONTALT`/`simplex.shx`/`txt.shx`；大字体 → `gbcbig.shx`/`chineset.shx`；TrueType → `simsun.ttc`/`arial.ttf`。
- `fix=true` 只改文字样式的字体引用，不改已有文字内容，也不嵌入字体文件；`save=false` 只改内存。

### 批量修改标题栏（`cad_batch_attr`）
```text
cad_batch_attr {paths:["图纸/01.dwg","图纸/02.dwg"],
  attributes:{TITLE:"{stem}", DWGNO:"ZJ-{index}", DESIGNER:"胡同学", DATE:"{date}"}}          # 预览
cad_batch_attr {paths:["图纸/01.dwg","图纸/02.dwg"], block:"TITLE_BLOCK",
  attributes:{...}, dryRun:false}                                                              # 应用并保存
```

- `paths` 接受 DWG 路径（相对路径按会话工作区解析），`drawings` 接受已打开的图纸名，两者可混用。
- `attributes` 的值为字符串，支持 `{filename}`、`{stem}`、`{index}`、`{date}`、`{time}`、`{datetime}`、`{dir}` 占位符。
- `block` 省略时自动识别“含任一目标属性”的块；一张图里出现多个候选块会报错并列出候选，此时显式传 `block`。
- 默认 `dryRun=true` 只预览旧值→新值；应用时逐文件备份、写入并保存，工具自己打开的图纸保存后自动关闭；已打开且有未保存修改的图纸会把那些修改一起保存（结果里给 warning）。
- `missingTags` 列出目标块上不存在的属性 tag，不会凭空创建属性。

## 剖面线、GB 符号与批量文字（v0.7）

### 剖面线（`cad_hatch`）
```text
cad_hatch {point:[350,30]}                                   # 在闭合区域内部点一下，AutoCAD 自动识别边界
cad_hatch {point:[350,30], pattern:"ANSI31", scale:2, angle:0}
cad_hatch {boundary:["34EF"], pattern:"ANSI37", scale:0.5, angle:45, color:1}
cad_hatch {boundary:["34EF"], solid:true}                    # 实体填充
```

- `point` 内部点：AutoCAD 自动识别闭合边界（含多条线围成的边界和内部孤岛），画剖视图首选。
- `boundary`：用一个**闭合实体**（闭合多段线/圆/椭圆/样条/面域）作边界；边界由多条线组成时请用 `point`。
- `pattern` 默认 `ANSI31`；`scale`、`angle`（度）、`layer`（默认 `HATCH`，不存在自动创建）、`color`（ACI，省略随层）均可设。
- 只新增填充图元，不改已有几何；内部点不在任何闭合区域内会直接报错，不会改图。

### GB 符号（`cad_symbol`）
```text
cad_symbol {type:"roughness", position:[100,50], value:"Ra 6.3"}
cad_symbol {type:"roughness", position:[100,50], rotation:90, variant:"none", value:"Rz 3.2"}
cad_symbol {type:"datum", position:[200,50], label:"A", filled:true}
cad_symbol {type:"viewArrow", position:[300,50], label:"A"}
cad_symbol {type:"sectionArrow", position:[300,120], label:"B"}
cad_symbol {type:"centerMark", position:[400,50]}
cad_symbol {type:"tolerance", position:[100,100], symbol:"perpendicularity", value:"0.02", datums:["A","B"], leader:true}
cad_symbol {type:"tolerance", position:[100,100], symbol:"垂直度", value:"Φ0.03", datums:["A"]}
cad_symbol {type:"centerHole", position:[200,100], value:"中心孔 B2/6.3 GB/T 4459.5"}
```

- `roughness`：表面粗糙度符号（60° 底部尖角、左短右长，符号高 = 1.4 × 文字高）；`variant=removed|basic|none` 对应去除材料/基本符号/不去除材料；`annotate` 控制是否画标注横线并写数值。
- `datum`：基准符号（三角形 + 引出线 + 方框字母）；`filled=true` 时三角形实心填充，默认空白三角形（GB 允许）。
- `viewArrow` / `sectionArrow`：向视图箭头、剖切符号（粗线 + 实心箭头 + 字母）。
- `centerMark`：中心线交叉标记。`height` 是文字高度（mm），`rotation` 逆时针角度，文字始终保持水平。
- `tolerance`（v0.17）：形位公差框格，用线画公差符号（不依赖 GD&T 字体）：`symbol` 支持直线度/平面度/圆度/圆柱度/平行度/垂直度/倾斜度/位置度/同轴度/对称度/圆跳动/全跳动（英文或中文），`value` 写公差值，`datums` 最多 3 个基准字母，`leader=true` 在左侧加引出线；`position` 是框格**左下角**，框格高 = 2 × 文字高。
- `centerHole`（v0.17）：中心孔标记（十字 + 引出线 + 说明文字），`value` 可改说明（默认 `中心孔 B2/6.3 GB/T 4459.5`）。
- 默认图层：粗糙度/基准/公差 → `THIN`，箭头/剖切 → `OUTLINE`，中心标记 → `CENTER`；都可用 `layer` 覆盖。全部是普通可编辑图元。
- 简化画法：几何按 GB 比例简化，箭头/基准三角形可按需实心填充；不是块参照，方便直接改。

### 批量文字（`cad_text`）
```text
cad_text {find:"学号"}                                        # 只读扫描
cad_text {find:"旧图名", replace:"减速器装配图", dryRun:false}   # 当前图纸替换
cad_text {find:"20级", replace:"21级", paths:["图纸/01.dwg","图纸/02.dwg"], dryRun:false}
cad_text {find:"^A-\\d+$", regex:true, replace:"A-000"}       # 正则替换
cad_text {find:"备注", height:5, dryRun:false}                # 统一字高
cad_text {find:"标题", style:"GB", dryRun:false}              # 统一文字样式
```

- 处理模型空间的 `TEXT`、`MTEXT` 和块属性 `ATTRIB`；`types` 可只选其中几类，`layer` 可按图层过滤。
- 不传 `paths`/`drawings` 时只处理当前图纸；`paths` 逐个打开 DWG、**逐文件备份并保存**、处理完自动关闭；`drawings` 用已打开图纸。
- 默认 `dryRun=true` 只返回匹配和将发生的修改；`dryRun=false` 才写入，`save` 默认 true。
- `find` 默认字面、不区分大小写；`regex=true` 时按正则，替换文本可用 `$1`。省略 `find` 表示匹配所有文字（例如统一字高）。
- 匹配基于存储的原始文字内容：MTEXT 的格式码（`\P`、`\f...;` 等）参与匹配，改文字前建议先 dry-run 看结果。

## 明细表、GB 标准、PDF 与交付包（v0.8）

### 明细表 CSV（`cad_bom`）
```text
cad_bom {}
cad_bom {block:"TITLE_BLOCK", tags:["DWGNO","TITLE"], name:"明细表.csv"}
```
- 模型空间里**带属性的块**逐实例一行，属性 tag 作为列；模型空间里的 AutoCAD **表格**逐表导出为单独的 CSV。
- `block` 只看某个块名，`tags` 只看指定属性，`includeTables=false` 跳过表格。
- CSV 带 UTF-8 BOM + CRLF，Excel 双击打开中文不乱码；默认写到当前任务的 `交付/`。只读，不改图。

### GB 标准模板（`cad_standard`）
```text
cad_standard {}                            # 只检查
cad_standard {action:"apply"}              # 套用并保存
cad_standard {action:"apply", scale:"1:2"} # 标注尺寸按 1:2 放大
```
- 图层：FRAME(0.35)/OUTLINE(0.50)/THIN(0.25)/CENTER(中心线,0.25)/HIDDEN(虚线,0.35)/HATCH(剖面线,0.25)/DIM(标注,0.25)/TEXT(0.25)，颜色按 GB 习惯；CENTER/DASHED 线型会自动从 `acadiso.lin` 载入。
- 标注样式 **GB**：文字/箭头 3.5mm、尺寸界线偏移 0、文字在尺寸线上方、颜色随层；`scale:"1:2"` 时所有尺寸×2。套用后 GB 成为当前标注样式。
- 文字样式 **GB**（gbenor.shx + gbcbig.shx）、**SONG**（simsun.ttc），缺失才创建。
- `check` 只读对比当前值与期望值；`apply` 逐项修复、自动备份、默认保存。**可重复执行（幂等）**，不会像交互式 DIMSTYLE 那样弹窗卡住。

### PDF 工具（`cad_pdf`）
```text
cad_pdf {action:"info", paths:["交付/图册.pdf"]}
cad_pdf {action:"merge", paths:["装配图.pdf","零件图.pdf"], name:"图册.pdf", titles:["装配图","零件图"]}
cad_pdf {action:"extract", path:"图册.pdf", pages:"2-3", name:"摘页.pdf"}
cad_pdf {action:"split", path:"图册.pdf"}                 # 逐页拆
cad_pdf {action:"split", path:"图册.pdf", pages:"1-2,4"}  # 按范围拆
```
- 纯 JavaScript（复用 `pdf-tools.js`），不依赖 AutoCAD；merge 保留图层并给每页加书签，extract/split 也会重建书签。
- 输入相对路径按会话工作区解析，输出默认落到当前任务的 `交付/`；split 输出到 `交付/<文件名>-拆页-<时间>/`。

### 一键交付包（`cad_package`）
```text
cad_package {paths:["图纸/01.dwg","图纸/02.dwg"], name:"减速器-交付"}
cad_package {paths:[...], dwgVersion:"2013", dxf:true, zip:true}
```
- 在 `任务/交付/<包名>/` 下生成：`<包名>.pdf`（合并 PDF）、`DWG-2013/`（按版本另存）、`DXF/`（可选）、`清单.txt`；最后打包成 `交付/<包名>.zip`。
- 全部在临时副本上操作，**源 DWG 不会被修改**；逐张做字体检查并写进清单；单张失败不中断整个包，失败项出现在 `failures` 和清单里。
- `dwgVersion` 支持 `2013`/`2018`/`2000`/`native`；`pdf`、`dxf`、`fontsCheck`、`zip` 可分别关闭。

## 布局批量出图、明细表回写与 PDF 水印（v0.9）

### 布局空间批量出图（`cad_batch_plot` 的 `layouts`）
```text
cad_batch_plot {paths:["图纸/装配图.dwg"], layouts:["all"]}
cad_batch_plot {paths:["图纸/01.dwg","图纸/02.dwg"], layouts:["SZ-A3","A4-明细表"], name:"图册.pdf"}
```
- 每张图的每个**图纸空间布局**出一页，合并成带「图纸名 - 布局名」书签的 PDF；布局页按布局自己的图纸尺寸 1:1 出图，**不做白边裁切**（页面就是布局图纸）。
- `layouts:["all"]` 出所有图纸空间布局（不含 Model）；也可以指定布局名列表。`scale` 默认 1:1。
- `paths` 在临时副本上出图、`drawings` 用已打开图纸，源文件不改。

### 明细表 CSV 回写（`cad_bom` 的 `action:"writeback"`）
```text
cad_bom {action:"writeback", csv:"交付/明细表.csv"}                  # 预览
cad_bom {action:"writeback", csv:"交付/明细表.csv", dryRun:false}    # 写回
```
- 读回 `cad_bom` 导出的 CSV（必须含「句柄」列），按句柄把每行的属性列写回对应块参照；空字符串也会写入。
- 默认 `dryRun=true` 只预览；应用时自动备份、保存，结果逐行给出 `changed` 和 `missingTags`。
- 适合「Excel 里改完明细表，再写回装配图」的流程；不会新建块里没有的属性。

### PDF 水印与页码（`cad_pdf` 的 `action:"stamp"`）
```text
cad_pdf {action:"stamp", path:"图册.pdf", watermark:"DRAFT", pageNumbers:true, name:"图册-水印.pdf"}
```
- 每页叠加斜向灰色水印和/或底部居中的「n / N」页码；原有内容、图层和书签保留。
- 内置 Helvetica，只支持英文/数字等 Latin-1 文字（中文会被替换成 ?）；用于草稿/样张水印刚好。

## 任务视图、按图号写回与封面/目录（v0.10）

### 面板任务筛选（客户端）
- 每条操作记录现在带**任务名**（当前任务，来自 `cad_workspace begin` 设定的任务）。
- 面板顶部出现任务按钮：`全部`、各任务名（含操作条数）；点某任务后，出图卡片和时间线只显示该任务的内容，标题也显示「任务「xxx」下还没有…」的空状态。
- 任务名在操作发生时记录；更早的历史记录没有任务名，只出现在「全部」里。改的是 `client.js`，**需要刷新页面**才能看到新面板（点面板里的「重载插件」或按 Ctrl+R）。

### 明细表按图号写回（`cad_bom` 的 `key`）
```text
cad_bom {action:"writeback", csv:"交付/明细表.csv", key:"DWGNO"}                 # 预览
cad_bom {action:"writeback", csv:"交付/明细表.csv", key:"DWGNO", dryRun:false}   # 写回
```
- 不依赖「句柄」列：按 `key` 指定属性（如图号 `DWGNO`）的值匹配块参照，再把同一行的其它属性列写回。
- 可选 `block` 或用 CSV 的「块名」列限定块类型；匹配不到的行标 `missing`，结果显示匹配到的块句柄。
- 适合「图纸重建过、句柄变了」或「从 Excel 新建明细表直接写回」的场景。

### PDF 封面与目录页（`cad_pdf` 的 `action:"cover"`）
```text
cad_pdf {action:"cover", path:"图册.pdf", title:"减速器课程设计",
         subtitle:"装配图与零件图", author:"胡同学", name:"图册-完整.pdf"}
```
- 生成**封面页**（标题/副标题/横线/作者/日期）和**目录页**（按源 PDF 的书签列出标题与新页码；没有书签时按「第 n 页」列出），再与原 PDF 合并；封面/目录页尺寸沿用源 PDF 第一页。
- 中文用 PDF 内置 STSong-Light（UniGB-UCS2-H），**不嵌入字体文件**；Acrobat/WPS/Edge 等支持 CJK 字体的阅读器可正常显示。
- `cover:false` 只要目录页，`toc:false` 只要封面页；目录最多一页（约 27 条），超出会标注「仅列出前 N 条」。
- 生成的 PDF 书签为「封面 / 目录 / 原书签…」，页码连续。

## 交付包封面、Excel 明细表与面板分组（v0.11）

### 交付包自动封面/目录（`cad_package`）
```text
cad_package {paths:["图纸/01.dwg","图纸/02.dwg"], name:"减速器-交付",
  coverTitle:"减速器课程设计", coverSubtitle:"装配图与零件图", coverAuthor:"胡同学"}
cad_package {paths:[...], cover:false}      # 不需要封面
```
- 默认给合并 PDF 自动加**封面 + 目录**（`cover=true`、`toc=true`）；封面标题默认包名，可填副标题/作者/日期。
- 目录按合并 PDF 的书签生成、页码连续；PDF 总页数 = 前置页 + 图纸页，清单里会写「封面/目录：已生成（前置 2 页，目录 N 条）」。
- 与 `cad_pdf {action:"cover"}` 使用同一套逻辑，封面/目录尺寸沿用合并 PDF 第一页。

### 明细表直接生成 Excel（`cad_bom` 的 `format:"xlsx"`）
```text
cad_bom {format:"xlsx"}                                  # 明细表-<时间>.xlsx
cad_bom {format:"xlsx", name:"明细表.xlsx", block:"TITLE_BLOCK"}
```
- 生成真正的 `.xlsx`（无第三方依赖）：明细表一个 sheet，AutoCAD 表格每个一个 sheet；表头加粗、首行冻结、列宽按内容估算。
- 句柄列强制按文本保存（避免 `3500` 这类十六进制句柄被当成数字）；数量等纯数字列仍是数值单元格。
- 仍支持 CSV（默认）和按句柄/图号回写（回写读 CSV）。

### 面板：当前任务 + 出图按任务分组（客户端）
- 面板标题栏显示**当前任务**；「最近出图」在「全部」视图下按任务分组并显示每组条数，配合顶部任务筛选按钮可切到单个任务。
- 当前任务持久化在面板缓存里（`cad_workspace begin` 时写入），没有 CAD 调用时也能显示。
- 改的是 `client.js`，需要**刷新页面**才能看到新界面。

## 明细表 Excel 回写、交付包水印与面板预览（v0.12）

### 从 Excel 回写明细表（`cad_bom` 的 `writeback` 接受 `.xlsx`）
```text
cad_bom {action:"writeback", csv:"交付/明细表.xlsx", key:"DWGNO"}                # 预览
cad_bom {action:"writeback", csv:"交付/明细表.xlsx", key:"DWGNO", dryRun:false}  # 写回
```
- 可以直接写回 `cad_bom` 导出的 xlsx（或在 Excel 里改过的同一张表），读取第一个工作表；按「句柄」列或 `key` 指定属性匹配。
- 数字/文本单元格都按文本处理；匹配不到的行标 `missing`；返回里会带 `inputFormat: "xlsx"`。
- 不再需要先另存 CSV，适合「Excel 里改完明细表直接写回图纸」。

### 交付包水印与页码（`cad_package`）
```text
cad_package {paths:[...], name:"减速器-交付", coverTitle:"减速器课程设计",
  watermark:"DRAFT", pageNumbers:true}
```
- 在封面/目录合并之后，对最终 PDF 每页叠加水印和/或底部「n / N」页码；页数包含封面和目录页。
- 清单里会写「水印/页码：…」；水印只支持 Latin-1（中文会变 ?），页码不受影响。

### 面板内嵌 PDF 预览 + 任务缩略图
- 浏览器里点开 PDF 出图卡片时，面板内用 `iframe` 直接预览（封面或图纸首页）；桌面壳不支持时保留「下载 / 在浏览器中打开」。v0.21.4 起改为**服务端逐页渲染 PNG**（`Windows.Data.Pdf`），桌面壳里也能直接看首页和翻页。
- 每个任务分组标题左侧显示该组第一张预览图缩略图；带封面的 PDF 显示「含封面/目录（N 页前置）」。
- 改的是 `client.js`，需要**刷新页面**。

## PDF 页序与打印样式（v0.13）

### PDF 旋转与重排（`cad_pdf`）
```text
cad_pdf {action:"rotate", path:"图册.pdf", pages:"2", degrees:90}
cad_pdf {action:"rotate", path:"图册.pdf", degrees:180}                  # 全部页
cad_pdf {action:"reorder", path:"图册.pdf", order:"3,1,2", name:"图册-重排.pdf"}
cad_pdf {action:"reorder", path:"图册.pdf", order:"1,1,3", degrees:180}  # 重排后再旋转
```
- `rotate` 是**相对旋转**：读取每页现有 `/Rotate` 后累加，归一化到 0/90/180/270；`pages` 默认 all，支持 `"1-3,5"`。
- `reorder` 的 `order` 从 1 开始，允许重复页（每次出现生成独立页面对象）、允许不列全部页（未列出的丢弃）；`degrees`/`pages` 会在重排结果上继续旋转。
- 纯 JS 重写 xref：非页面对象（字体、内容流、图层 OCG）只复制一次；书签按页重建（源书签标题能映射则沿用，否则 `Page N`）。
- 限制：页面级注释（`/Annots`）不做深拷贝；`reorder` 会重建 `/Info`（`rotate` 保留）；不支持加密 PDF。

### 打印样式与批量页面设置（`cad_plot_style`）
```text
cad_plot_style {action:"list"}                                    # 本机可用 .ctb/.stb
cad_plot_style {action:"check"}                                   # 只读当前图纸的布局打印设置
cad_plot_style {action:"apply", style:"monochrome.ctb", layouts:["all"], save:true}
cad_plot_style {action:"apply", paths:["图纸/01.dwg","图纸/02.dwg"],
  style:"monochrome.ctb", save:true}                              # 批量：逐张备份→打开→设置→保存→关闭
```
- 设置的是布局页面设置里的 `StyleSheet`（打印样式表）与 `PlotWithPlotStyles`、`PlotWithLineweights`、`ScaleLineweights`、`ShowPlotStyles`；`paper`（A0–A4）与 `orientation` 可选。
- 交 PDF 前套 `monochrome.ctb`，之后 `cad_file export_pdf` / `cad_batch_plot` 出图就是黑白；`grayscale.ctb` 出灰度；`"none"` 清空样式。
- `paths` 批量会逐张备份（`中间/备份`）、打开、设置、保存并关闭自己打开的文档；已经在 AutoCAD 中打开的图纸复用并给 warning；当前图纸默认只改内存（`save=true` 才存盘）。
- 限制：CTB/STB 必须与图纸的 `PSTYLEMODE` 一致（CTB 图用 STB 样式会 warning，需要先 `CONVERTPSTYLES`）；`paper` 依赖布局现有打印设备支持该 ISO 图幅，不支持时按布局 warning（工程上不会擅自更换打印设备）；样式按打印样式目录里的文件名大小写不敏感匹配。

## 版本快照（v0.14）

### 自动快照与元数据
- 每个写操作前把当前 DWG 备份到当前任务的 `中间/备份/`，并在 `.dwg` 旁写一份 `.json`：源路径、图纸名、时间、触发工具（label）、源文件大小与 mtime、快照时是否有未保存修改。
- 覆盖工具：`cad_edit`、`cad_command`、`cad_clean`、`cad_fonts`、`cad_batch_attr`、`cad_text`、`cad_bom` 回写、`cad_standard`、`cad_rename`、`cad_plot_style`、`cad_draw`、`cad_hatch`、`cad_frame`（含 `cad_symbol` 内部的 draw/hatch）。
- **去重**：同一份未保存状态只留一份快照（源文件大小与 mtime 未变时跳过），所以连续画图不会刷一堆相同的备份；保存后的下一次写操作会再拍一份。
- 快照只包含**磁盘上最后一次保存**的版本；未保存的修改不在快照里（dirty 时会有 warning）。`DSH_AUTO_CAD_NO_BACKUP=1` 可整体关闭。
- 旧版本留下的、没有 `.json` 的备份仍然会列出来（label 显示为 `legacy`），但恢复时要显式传 `target`。

### 查看、回滚、清理（`cad_snapshot`）
```text
cad_snapshot {action:"list"}
cad_snapshot {action:"capture", label:"改装配图前"}
cad_snapshot {action:"restore", snapshot:"装配图-20261207-132054.dwg"}          # 只预览
cad_snapshot {action:"restore", snapshot:"…", dryRun:false}                     # 真正回滚
cad_snapshot {action:"prune", keep:20}                                          # 只预览
cad_snapshot {action:"prune", keep:20, dryRun:false}
```
- `list` 按图纸分组，返回每份快照的 id、路径、时间、触发工具、大小、dirty；当前任务的备份目录。
- `restore` 默认 `dryRun=true` 只预览；执行时先把当前文件再备份一份（label=`restore-before`），若目标图纸在 AutoCAD 中打开会先关闭（未保存修改会丢失并给 warning）、覆盖、重新打开；返回 `closedOpen`、`opened`、`backup`。
- `prune` 每张图纸保留最近 `keep` 份（默认 20），同时删除 `.json` 元数据；默认只预览。
- 恢复是**文件级回滚**，不重建 AutoCAD 撤销栈；正在打开的图纸会被重新加载。实测回滚后目标文件 SHA256 与快照完全一致。

## 批量出图进度与取消（v0.15）

- `cad_batch_plot`（模型空间批量出图）运行中通过 worker 进度帧上报 `done/total`、当前图名、成功/失败数；面板顶部出现进度卡片（进度条 + n/m + 百分比 + 已用时间），活动期间面板每 1 秒刷新。
- 面板「取消」按钮：模型模式由 worker 在每张图开始前检查取消标记，当前这张出完就停、不会开下一张；已完成的 PDF 仍会裁切并合并，工具返回 `cancelled:true` 和 warning（完成 n/m）。布局模式在 host 侧逐张出图，同样可取消。
- 面板 API：`GET /dsh-auto-cad/panel` 新增 `activeJob` 字段（`null` 表示空闲）；`POST /dsh-auto-cad/cancel` 取消当前长任务（没有进行中的任务时返回 409）。
- 限制：取消不是强杀当前打印任务，正在打印的那一张会完成（通常 4–6 秒）；取消标记是临时文件，调用结束自动清理；一次性 worker 模式（`DSH_AUTO_CAD_NO_DAEMON=1`）没有进度帧，但取消仍生效（模型模式由 worker 检查标记、布局模式由 host 检查）。

## 两版对比增强：布局 / 目录 / 报告（v0.16）

```text
cad_diff {before:"旧版/装配图.dwg", after:"新版/装配图.dwg", layout:"布局1"}
cad_diff {before:"旧版/装配图.dwg", after:"新版/装配图.dwg", layout:"all", report:true, mark:true}
cad_diff {before:"交付/旧版", after:"交付/新版", layout:"all"}          # 目录模式，默认出 HTML 报告
```
- 布局空间：`layout` 传布局名即对图纸空间图元做同样的句柄对比；`layout:"all"` 一次返回各布局的独立摘要与明细。
- 目录对比：两个文件夹按**相对路径**配对 DWG，返回每对摘要、`missingBefore`/`missingAfter`（只在一边的文件）和差异合计；`report` 默认开启。
- HTML 报告：写到当前任务 `中间/差异报告-<时间>.html`，含新旧路径、每对/每布局的增删改列表（颜色区分）；报告只列 `detailLimit` 条明细。
- 差异标记 DWG（`mark:true`）：在 after 的副本上用红色图层 `DIF_MARK` 画圆标新增/修改、叉标删除，输出到 `中间/差异标记-<时间>/`；坐标取图元的参考点（review.lsp 的 x1/y1），复杂图元是近似位置。
- 目录模式逐对调用 worker（每对都要打开两份图），文件多时较慢；`layout:"all"` 比单布局多花一次遍历时间。

## 参数化零件（v0.18）

```text
cad_part {type:"gear", params:{module:2, teeth:20, bore:10}, position:[80,80]}
cad_part {type:"shaft", params:{segments:[{diameter:20,length:30},{diameter:30,length:40},{diameter:18,length:25}],
  keyways:[{segment:2, length:16, depth:4}]}, position:[180,40]}
cad_part {type:"spring", params:{wire:2, meanDiameter:20, turns:6, freeLength:60}, position:[380,40]}
cad_part {type:"bearing", params:{bore:20, outer:47, width:14, view:"section"}}
cad_part {type:"bolt", params:{diameter:10, length:40, view:"both", label:true}}
cad_part {type:"gear", params:{module:1.5, teeth:40, bore:16}, position:[80,260]}
```

- 9 类零件：`gear`、`shaft`、`bolt`、`nut`、`washer`、`key`、`pin`、`bearing`、`spring`；全部生成普通可编辑图元（line/circle/arc/polyline/text），不建块，按 GB 简化画法。
- 插入点：齿轮=中心、阶梯轴=左端面中心、标准件=头部/中心、轴承=中心、弹簧=左端中心；`rotation` 逆时针角度、`scale` 整体比例，对整组图元生效（文字保持水平）。
- 常用参数：齿轮 `{module, teeth, pressureAngle, bore, hubDiameter, keyway, keywayWidth, keywayDepth, label}`（分度圆 d=mz、齿顶圆 da=m(z+2)、齿根圆 df=m(z-2.5)）；阶梯轴 `{segments:[{diameter,length}], chamfer, centerLine, keyways:[{segment,length,depth,offset}], label}`；螺栓/螺母 `{diameter, length|thickness, view:"side|top|both", label}`；垫圈 `{diameter, thickness, view}`；键 `{width,height,length,view}`；销 `{diameter,length,view}`；轴承 `{bore,outer,width,balls,view:"section|front"}`；弹簧 `{wire,meanDiameter,turns,freeLength,endTurns}`。
- 返回 `meta` 里有关键尺寸（分度圆/齿顶圆/齿根圆直径、总长、最大直径、球径/球数等），方便程序化核对；图元超过 3000 会拒绝，避免一次调用把图纸撑爆。
- 实机自检：9 类零件在一张空白图上各画一次，`cad_preview` 人工核对，齿轮/轴/标准件/轴承/弹簧轮廓都符合 GB 简化画法。

## 外部参照、性能基准与面板增强（v0.19）

### 外部参照（`cad_xref`）
```text
cad_xref {action:"list"}
cad_xref {action:"repair", mapping:{"A":"D:/图纸/参照/A.dwg"}}
cad_xref {action:"pack"}                        # 复制到 <DWG目录>/参照/ 并改相对路径
cad_xref {action:"bind", names:["A"]}           # 省略 names 绑定全部
```
- `list`：名称、图内路径、解析后文件是否存在（`resolved`）、INSERT 引用数；`drawing` 可指定另一张已打开图纸。
- `bind` / `repair` / `pack` 修改前自动备份，成功后默认保存；绑定用 AutoCAD `-XREF` 命令，失败项逐项返回，不会中断整批。
- `pack` 缺省目标目录是 DWG 同目录下的 `参照/`，把参照文件复制进去并把图纸里的路径改成副本，解决“拷到别人电脑丢参照”。
- 实测：附着 → list 读到路径/引用数 → repair 改路径 → pack 复制并改相对路径 → bind 后 list 为 0、xref 标志消失。

### 性能基准（`cad_bench`）
```text
cad_bench {sample:500}
cad_bench {sample:2000, drawing:"07_低速级大齿轮.dwg"}
```
- 返回 `document`（图名/模型空间图元数/图层/块/布局）、`timings`（docInfoMs、scanSampleMs、per100EntityMs、query100Ms、query500Ms）、`bottleneck` 与中文 hint；只读、不保存。
- 典型结论：`cad_query entities` 与 `cad_inspect` 的逐图元 COM 读取是大图主要开销（本机 1495 图元：per100 ≈ 190–260 ms，query500 ≈ 4.4 s），批量操作应优先 `cad_lisp` 一次取回。
- 顺手修复：`query entities` 在“只有 1 个图元”或纸空间布局上会报 `does not contain a method named 'Item'` 的既存 bug（`Get-SpaceForQuery` 返回块对象被 PowerShell 枚举）。

### 面板：DWG 缩略图与操作报告
- `/panel` 新增 `drawingThumb`（当前活动图纸 PNG 缩略图）与 `reportEndpoint`；缩略图由后台 worker 用临时副本生成、缓存 5 分钟，`/dsh-auto-cad/thumb` 直接返回 PNG。
- 面板顶部新增「当前图纸」卡片（缩略图 + 图纸名 + 生成时间）；标题栏新增「导出操作报告」按钮，POST `/dsh-auto-cad/report` 生成 Markdown 到当前任务 `交付/`。
- 实测：面板首次打开无缩略图 → 后台生成后第二次轮询返回 `{name:"10_减速器装配图.dwg", at:...}`，`/thumb` 返回合法 PNG（45691 字节）；导出报告 96 条操作、9.7 KB。

## v0.28.1 修复：面板 HTTP 404 / 405（路由注册竞态）

现象：面板一打开就报「面板数据读取失败：HTTP 404」，点「重载插件」报「重载失败：HTTP 405」，CAD 工具本身正常。

原因：面板的所有操作都是 Host Web 载体服务（`webServer`）上的 HTTP 路由。该服务是异步的 Cordis Service——`[Service.init]` 里要 `await listen` 才进入 active；而插件 `apply()` 里只用一次同步的 `ctx.get('webServer')` 取载体，严格查找会跳过尚未 active 的提供方，于是取到 `undefined` 后直接 `return`，9 条路由一条都没注册。之后 `/dsh-auto-cad/panel` 落到 SPA fallback 返回 404，`POST /dsh-auto-cad/reload` 落到 fallback 的 resource 规则返回 405——正好是截图里的两个错误。

修复：`registerPanelRoutes()` 改为 `ctx.inject(['webServer'], …)`（与 DSH 自己的 `dsh-client-modules` 路由同一写法）：载体就绪才挂路由，载体替换时先摘再挂，插件重载时由 `ctx.effect` 摘除；没有 `ctx.inject` 的旧宿主保留一次性注册；headless/ACP 等没有 Web 层的宿主只是不挂路由，不影响 `cad_*` 工具。

诊断：挂载结果写到 `%LOCALAPPDATA%\dsh-auto-cad\panel-routes.json`（`ok`、`routes`、`error`、`pid`、`at`），再遇到 404 可直接区分「路由没注册」和「注册了但请求没到」。

验证：热重载后 `GET /dsh-auto-cad/panel` 返回 200（11 KB JSON、50 条操作），`POST /dsh-auto-cad/reload` 返回 200 并在重载后自动重挂；`/thumb`、`/report`、`/rerun`、`/cancel`、`/task-delete` 与方法守卫（`GET /reload` → 405）均按预期响应；重载后 `cad_status` 正常。`scripts/test-host.mjs` 增加面板路由单测（等载体注入、9 条路由、可释放、无 `ctx.inject` 回退、载体缺失不抛错）。

## v0.28 性能：LISP 整图 dump + worker 缓存

整图读取不再逐图元 COM 往返。新增 `dump.lsp`（与 `cad-worker.ps1` 同目录、ASCII）：用 `vlax-for` 一次遍历 Model 或纸布局空间，把类型/句柄/图层/颜色/线型/几何/文字/标注等字段写成 TSV；worker 解析后按「图纸指纹（名称/路径/DBMOD/文件时间戳）+ 布局」缓存，最多 4 张图、10 分钟。

- 改走该缓存的读取路径：`cad_query what=entities/text/count`、`cad_edit filter`、`cad_layer move`、`cad_dim list`。插件内任何写操作（`cad_draw`/`cad_edit`/`cad_layer`/`cad_text`/`cad_dim`/事务等）都会在 worker 与 host 两侧立即清空对应缓存，下一次读取自动重新 dump；外部在 AutoCAD 里手动改图则靠图纸指纹（名称/路径/DBMOD/实体数/文件时间戳）判断，新增/删除/保存能立即发现，极少见的“DBMOD 已置位且实体数不变”的手动修改最多等 10 分钟缓存 TTL 或重载 worker 才失效。
- 顺序/索引保持旧语义：dump 按空间集合顺序遍历，`index`、`offset`、`nextOffset` 与旧的 `Item(i)` 扫描一致；`window`/`bbox:true` 用批量 LISP `vla-getboundingbox`，筛选结果与旧实现逐条对比一致。
- `LWPOLYLINE` 的 `vertexCount` 修正为真实顶点数（旧 COM `NumberOfVertices` 在此 AutoCAD 构建返回 0）。
- 纸布局、空布局、`layout:"model"` 大小写、非法布局名（仍报 `layout not found: X`）均按旧行为处理；`dump.lsp` 缺失时给出同 `review.lsp` 的“重新安装插件”提示。

实测（1495 图元装配图，`cad_bench sample=200`，同一 AutoCAD 会话；读数受 COM 唤醒影响有波动，取多次范围）：

| 读取 | v0.27 及以前 | v0.28 | 提升 |
| --- | --- | --- | --- |
| `query entities` limit=100 | 3730 ms | 356–598 ms | 6–10× |
| `query entities` limit=500 | 17552 ms | 371–770 ms | 23–47× |
| 整图 dump（1495 图元） | — | 185–744 ms（LISP 125–141 ms） | — |
| `query count`（worker 内） | 约 7.3 s（一次性进程实测） | 0.62–0.76 s | 约 10× |

`cad_bench` 新增 `entityDumpMs`、`entityDumpLispMs`、`entityDumpParseMs`、`entityDumpRows`、`queryCountMs` 与顶层 `readPath` 字段，用来对比“整图 dump”和“逐图元 COM 采样”；旧版提示里的“逐图元 COM 读取是瓶颈”只对 `scanSampleMs` 成立。

注意：`dump.lsp` 必须和 `cad-worker.ps1` 放一起（和 `review.lsp` 一样）；worker 常驻进程会缓存脚本，改 `cad-worker.ps1`/`dump.lsp` 后要重载插件或等 worker 空闲退出才生效。

## v0.27 工程优化：超时契约、内部调用收口、测试门禁

这一版不加新工具，专门修可靠性/可维护性缺口：

- **超时看门狗统一**：硬超时改为按所属工具的 `timeoutMs` 推导，恒比工具超时早 10 秒先触发，保证调用方拿到结构化错误并能自动恢复。补齐 `xref`、`plot_style`、`snapshot_capture/restore`、`transaction`、`layer`、`dim`、`title_scan`、`bom_table`、`bench`、`diff_mark`、`ping` 等此前缺失的 op（此前它们会按 60 秒上限被误杀，并给下一次调用留下“需要 Esc 恢复”的标记）；`cad_command` / `cad_lisp` 传了较大的 `timeoutSeconds` 时不再被固定上限截断。`scripts/test-catalog.mjs` 会断言“每个 `callCad` op 都有硬超时，且硬超时低于工具超时”。
- **内部调用收口**：面板「重跑」和 `cad_package` 内部调用 `cad_batch_plot` 改走统一的 `runTool`，不再直接调用 `tool.execute`——失败时会走事务回滚和结构化错误码，不会再绕过守卫。
- **面板工具名映射补全**：`OP_TOOL_NAME` 补齐 11 个 worker op（`title_scan→cad_title`、`snapshot_capture/restore→cad_snapshot`、`review→cad_inspect`、`layer`、`dim`、`transaction`、`xref`、`bench`、`plot_style`、`bom_table`、`diff_mark` 等），面板时间线不再显示 `cad_title_scan`、`cad_snapshot_capture` 这类不存在的工具名；`cad_title` / `cad_snapshot` 的重跑白名单恢复生效。
- **清理**：删除 `index.js` 里已无人调用的 xlsx 读回代码（约 120 行，读取统一用 `bom-tools.js`）；`pluginVersion` 的回退值不再写死 `0.12.0`。
- **测试门禁**：`npm test` 现在跑全部离线套件（10 个）；需要 AutoCAD 的 worker 集成测试改为 opt-in，避免 `npm test` 意外启动 AutoCAD。

  ```powershell
  npm test                      # 离线：dsh-version/gb-templates/bom/pdf/png/parts/catalog/host/transport
  npm run test:integration      # 需要 AutoCAD；先设 DSH_AUTO_CAD_IT=1
  npm run test:all              # 离线 + 集成
  ```

  新增三个离线测试：`test-catalog` 校验工具目录、超时契约、README/locale/package 计数与重跑白名单一致；`test-host` 覆盖错误码分类、`runTool`/`findTool` 与重跑策略；`test-transport` 用假 worker 验证 daemon 复用、超时重置、取消与一次性进程回退。`DSH_AUTO_CAD_WORKER` 环境变量可指向别的 worker 脚本（测试/开发用）。

## v0.26 新功能：事务、错误码、对话框看门狗、集成测试

P2 可靠性/工程化：

- **`cad_transaction`**：多步改图合成一个事务。
  - `{"action":"begin"}`：创建 AutoCAD `UNDO _Mark` 撤销标记，并保存备份点；
  - 后续 `cad_draw`/`cad_edit`/`cad_layer`/`cad_dim`/`cad_text` 等修改都在同一事务；
  - `{"action":"commit"}` 保留修改；`{"action":"rollback"}` 回到 begin 标记；
  - 事务中任意工具报错时，插件会自动 rollback，并把错误码写进结果；
  - 同一时间只允许一个事务，事务不自动保存文件。
- **结构化错误码**：工具错误统一带 `[CODE]` 前缀，例如 `NO_ACTIVE_DOC`、`AUTOCAD_BUSY`、`PDF_BUSY`、`DRAWING_LOCKED`、`LAYER_NOT_FOUND`、`FILE_LOCKED`、`FILE_NOT_FOUND`、`BRIDGE_UNAVAILABLE`、`CAD_ERROR`。Agent 可按 code 选择恢复动作。
- **COM busy 重试 + 对话框看门狗**：
  - 只读操作遇到 `AUTOCAD_BUSY` 时会自动执行一次 `recover`（Esc/Enter）再重试；
  - 后台 `cad-watchdog.ps1` 每 2 秒扫描 AutoCAD 的 `#32770` 对话框，只对“已经在处理作业 / already processing / print job”这类消息框按 OK，不会向命令行发 Esc，避免打断用户正常操作；
  - 看门狗随插件启动/卸载，父进程退出时也会自行结束。
- **集成测试**：`scripts/test-worker.mjs` 直接启动 worker server，用临时 DWG 覆盖 connect/new/draw/save_as/query/review/BOM/preview/clear/close。测试命令在 v0.27 改为 `npm test`（离线套件）与 `npm run test:integration`（opt-in，需要 AutoCAD）。

## v0.24 新功能：图名识别、图层/标注编辑、BOM 表格

针对机械设计流程补的 4 个能力：

1. **标题栏图名自动识别**：`cad_title` 先找标题栏块属性；没有属性块时，扫描 TEXT/MTEXT，按“图名/图纸名称/图样名称”等标签附近、标题关键词（装配图/零件图/减速器/传动/齿轮/箱体…）、字高和长度打分，返回候选和来源。
   `cad_batch_plot` / `cad_package` 的 `titleFromTitleBlock=true` 已复用这套启发式；对 `10_减速器装配图.dwg` 实测识别为“二级展开式圆柱齿轮减速器”，PDF 书签直接使用。
2. **`cad_layer`**：批量新建/改色/线宽/线型/冻结/锁定/关闭/打印，或把 0 层对象整体迁层。装配图常用：
   ```json
   {"action":"move","from":"0","to":"OUTLINE","dryRun":true}
   ```
   确认后再 `dryRun=false`；修改前备份，不自动保存，最后用 `cad_file action=save`。
3. **`cad_dim`**：编辑已有 DIMENSION，不用重画。支持 `list`、`text`（改值/清覆盖）、`style`（换样式）、`scale`（DIMSCALE）、`arrow`（箭头类型）、`update`、`associate`（DIMASSOC=2 并更新）。DIMFLIPARROW 是 AutoCAD 交互命令，COM 未开放，倒角/翻转箭头仍需在 AutoCAD 里点一次。
4. **BOM 表格与模板**：
   - `cad_bom action=extract format=xlsx template=gb` 生成带标题、表头、边框、冻结窗格和横向打印设置的明细表；
   - `cad_bom action=write-table csv=... dryRun=false` 把 CSV/XLSX 写成真正的 AutoCAD TABLE（可指定插入点/行高/列宽/图层/样式/标题）；
   - 写回块属性仍用 `action=writeback`。

示例：
```json
{"action":"extract","format":"xlsx","template":"gb","title":"减速器明细表","drawingNo":"ZJ-00"}
{"action":"write-table","csv":"明细表.xlsx","insertion":[20,20],"layer":"BOM","dryRun":true}
{"action":"text","handles":["2CE"],"text":"100±0.05"}
```

## 国标 A1–A4 图纸模板（v0.23）

插件自带 4 张空白国标模板：`templates/GB-A1.dwt`、`GB-A2.dwt`、`GB-A3.dwt`、`GB-A4.dwt`。

- **幅面与图框（GB/T 14689-2008）**：A1 841×594、A2 594×420、A3 420×297、A4 210×297；均采用留装订边格式，左侧装订边 25 mm，A1 其余三边 10 mm，A2–A4 其余三边 5 mm。外框细实线 0.25 mm，内框粗实线 0.50 mm；A4 为竖放，其余横放。
- **标题栏（GB/T 10609.1-2008）**：180×56 mm，位于内框右下角；包含更改区（标记/处数/分区/更改文件号/签名/年月日）、签字区（设计/审核/工艺/标准化/批准）、其他区（材料标记/阶段标记/重量/比例/共张第张/投影符号）和名称及代号区（单位名称/图样名称/图样代号）。标题栏外框粗实线、分格线细实线，文字用 GB 样式（gbenor.shx + gbcbig.shx）。
- 模板同时预置了插件的 GB 图层（FRAME/OUTLINE/THIN/CENTER/HIDDEN/HATCH/DIM/TEXT）和 GB 标注样式，打开即可按 1:1 画图；不需要模型先画图框。`cad_frame` 也已改用同一套 GB 图框/标题栏几何，并会在检测到已有标题栏时默认跳过，避免从模板新建的图纸被重复叠框；不传 `landscape` 时 A4 默认纵向，A0–A3 默认横向。也可以 `cad_file action=new template="GB-A3"` 直接从模板新建。

**安装位置**：优先 AutoCAD 当前配置的官方模板目录（`HKCU\...\AutoCAD\R25.1\...\Profiles\...\General\TemplatePath`，通常为 `%LOCALAPPDATA%\Autodesk\AutoCAD 2026\R25.1\chs\Template`）；AutoCAD 未启动时按标准用户目录兜底。插件加载、`cad_status`、`cad_connect` 都会自动补齐缺失模板。

**不覆盖用户文件**：目标位置已有同名 `GB-A*.dwt` 时直接跳过，不会覆盖、不会改写；只有插件实际复制过去且之后未被修改的文件才记录到 `%LOCALAPPDATA%\dsh-auto-cad\gb-templates-installed.json`。`cad_status.gbTemplates` 会返回本次安装/跳过的文件、目录和错误。

**卸载提示**：卸载插件时，插件目录消失后会在约 2.5 秒后弹出确认框：

- **是：保留模板（推荐）**——模板继续留在 AutoCAD 模板目录，之后仍可新建图纸使用；
- **否：删除插件安装的模板**——只删除与本插件记录哈希一致的文件；用户自己建的同名文件或改过的模板会保留。

删除模板不会删除已经画好的 DWG 内容；但之前如果通过“新建 → 选择这些模板”创建过图纸，以后新建同类图纸时需要重新选择模板或手动保留一份。正常重载/停用插件不会弹这个框（插件目录仍在）。

> 说明：GB/T 10609.1 允许按实际需要增加或减少标题栏栏目，不同单位/学校也常有自定义标题栏。这里内置的是字段齐全的通用 GB 格式；如果你们有指定标题栏，把同名 `.dwt` 放到模板目录即可，插件不会覆盖它。

## 缓存与复合调用（v0.22）

性能优化，工具参数/返回结构保持兼容：

- **内部 fingerprint**：新增内部 worker op，只读图纸名/路径/保存状态/DBMOD/图元数/文件 mtime，每次缓存查询先花约 0.1–0.3 秒取指纹；图纸或保存状态一变，缓存自动失效。
- **`cad_inspect`**：一次调用返回图纸概览——文件/保存状态、活动布局、图元/图层统计、图形范围/图幅、体检问题、缓存状态和下一步建议；体检部分复用 review 缓存，适合开工前/改图后快速核对，也适合替代多次往返。在 1495 图元的装配图上实测：首次约 1.63 秒，命中缓存约 0.47 秒；`cad_preview` 命中直接复用 PNG，跳过约 3.5 秒的渲染。
- **`cad_query`**：相同 `what`/过滤/窗口/布局复用结果（大结果不缓存）；`refresh:true` 强制重查。
- **`cad_preview`**：同一图纸 + `view/size/media/rotation/window` 复用渲染好的 PNG 并写到本次目标路径；`view="display"` 因依赖当前缩放不缓存；`refresh:true` 强制重渲染。

```json
{"what":"count"}
{"refresh":true,"layout":"Model"}
{"layout":"Model","drawing":"10_减速器装配图.dwg"}
```

缓存在插件进程内，重载插件即清空；单类缓存最多保留 8–24 条、超大查询结果不缓存；`cache.hit` 可判断是否命中。

## v0.21 新功能：BOM xlsx 智能解析、图名进目录、任务重跑

### BOM 回写更懂 Excel

`cad_bom {action:"writeback", csv:"明细表.xlsx"}` 现在：

- **自动选工作表**：工作簿第一个 sheet 常是说明/封面页；未传 `sheet`/`sheetIndex` 时会比较各 sheet 的表头得分，自动选真正的明细表（返回 `inputMeta.sheetAuto`）。
- **自动找表头**：跳过合并的标题行、空行，在前 15 行里按「句柄/handle、块名/block、图号/DWGNO、名称、数量、材料…」打分选表头行；可用 `headerRow`（1 起）强制指定。返回 `inputMeta.headerRow/headerRowAuto`。
- **展开合并单元格**：合并标题/表头/纵向合并的材料列会把左上值填满整个区域（`fillMerged:false` 可关闭），表头不再因为合并空列被跳过。
- 返回 `inputMeta`（sheet/sheetNames/headerRow/mergedCells/header），dry-run 预览里可直接核对选表、表头行和数据。

```json
{"action":"writeback","csv":"明细表.xlsx","dryRun":true}
{"action":"writeback","csv":"明细表.xlsx","sheet":"明细表","headerRow":3,"fillMerged":true}
```

### 交付包/批量出图：标题栏图名进目录

`cad_batch_plot` 和 `cad_package` 新增 `titles`（按顺序数组）/ `titleMap`（文件名或去扩展名 → 图名）/ `titleFromTitleBlock`（默认：批量出图 false、交付包 true）/ `titleTag`。标题优先级：**显式 titles/titleMap > 标题栏块属性图名 > 文件名**；合并 PDF 书签和交付包封面目录使用同一套标题。

```json
{"cad_batch_plot":{"paths":["01_输入轴.dwg","07_低速级大齿轮.dwg"],"titleMap":{"01_输入轴":"输入轴","07_低速级大齿轮":"低速级大齿轮"}}}
{"cad_package":{"paths":["10_减速器装配图.dwg"],"titleMap":{"10_减速器装配图":"减速器装配图"}}}
```

- 自动读取只认**带属性的 INSERT 块**（TITLE/图纸名称/图名/DWGNAME/DWGNO/名称，Model 和纸布局都扫）；标题栏由“线 + 文字”拼成时读不到，请用 `titleMap` 显式映射（你的 `10_减速器装配图.dwg` 就属于这种）。
- 文件 `清单.txt` 会为每张图记录「图名」。

### 面板任务一键重跑

- 选中任务后出现「常用命令」chips（该任务最常用的可重放命令，最多 4 个），点击按**最近一次参数**直接重跑；时间线中可重放的行尾有 ↻ 按钮。
- 只开放读/出图类命令：预览、查询、状态、体检、性能基准、对比、批量出图、交付包、BOM 导出、字体检查（不修）、文件导出 PDF/列表、布局/快照/标准/打印样式/外部参照的 list/check、dry-run 类清理；绘图、编辑、撤销、命令行、LISP、文件写操作不开放。
- 实现：host 在操作记录里保存参数快照（≤12KB），`POST /dsh-auto-cad/rerun {operationId}` 执行并返回摘要；长任务进行中返回 409。
- 旧操作记录没有参数快照，不会出现重跑按钮；刷新面板后新产生的操作即可重跑。

### 面板内直接预览 PDF（v0.21.4）

- 出图卡片里的 PDF 现在**直接显示首页缩略图**，点开是面板内的逐页预览（上一页/下一页、页码），不再依赖浏览器 PDF 插件，桌面壳里也能看。
- 实现：宿主的 `/dsh-auto-cad/pdf-preview` 路由用 Windows 自带的 `Windows.Data.Pdf`（Windows PowerShell 5.1）把指定页渲染成 PNG，首次约 0.5–1.5 秒，之后按文件 mtime 缓存；同时最多渲染 2 页，避免一次打开很多卡片时卡顿。
- 预览是图片，不能选中文字；需要文字/打印时用「下载」。Windows 缺少 PowerShell 5.1 或被策略禁用时，PDF 预览会显示失败，仍可下载。

## 问题修复与体验增强（v0.20）

针对旧版《dsh-auto-cad 使用问题总结》P1–P10 与复核发现逐项修复：

| 旧问题 | v0.20 修复 |
| --- | --- |
| P1 预览信箱化、坐标不可换算 | 返回 `extents`/`scale`/`origin`；`window` 局部裁切；A2 默认 4K，细线更清楚 |
| P2 无窗口预览 | `cad_preview {window:[x0,y0,x1,y1]}`（只读，不用先 ZOOM、不产生备份） |
| P3 只读命令也备份 | `cad_command` 只读白名单（ZOOM/PAN/REGEN/LIST/DIST/ID/AREA/DBLIST/STATUS/TIME/HELP）跳过备份；另有 `noBackup:true` |
| P4 交付 PDF 无法回看 | `cad_batch_plot {previewPng:true}` 每张 PNG；`cad_file {action:"export_pdf", previewPng:true}` 同布局 PNG |
| P5 elapsedMs 失真 | `cad_lisp` 返回 LISP 内真实 `acadMs`；`elapsedMs=acadMs`，另给 `overheadMs` |
| P6 text 查询截断 | `cad_query {what:"text", offset, limit}` 返回 `truncated`/`nextOffset`，可翻页 |
| P7 无区域/包围盒查询 | `cad_query {what:"bbox", handles:[...]}`；entities 支持 `bbox:true` 与 `window:[...]` 过滤 |
| P8 无清空/runLisp | `cad_file {action:"clear", layout, save}`；`cad_lisp {file:"..."}` 直接加载 LSP 文件 |
| P9 review 太浅 | 新增文字压线、同半径圆部分重叠检测；`verbose:false` 默认折叠 info 提示 |
| P10 编码/噪声/media/细线 | 编码链路已修；info 折叠；`cad_status.plot.media` 列出可用 media；auto 分辨率；`overlapChecks:false` 可关近似检测 |
| 额外 | `cad_draw` 纸空间布局修复；`cad_command` 拦截 `(load ...)`（SECURELOAD 静默失败）；`cad_file new` 返回未保存图纸数；`cad_connect recover` 补 Enter 关消息框；`export_pdf previewPng` 改同步打印，避免「已经在处理作业」对话框 |

用法示例：

```json
{"what":"bbox","handles":["2EBA","2EED"]}
{"what":"entities","window":[400,0,600,100],"limit":200}
{"action":"export_pdf","previewPng":true,"layout":"Model"}
{"action":"clear","layout":"Model","save":false}
```

说明：

- bbox/window 需要逐实体 `GetBoundingBox`（1495 图元约 1 秒级），只在传参时启用；`what:"bbox"` 最多 500 个句柄。
- `cad_command` 只读白名单只认已知只读命令；不确定时不要传 `noBackup`，保留备份更安全。
- 从 v0.21.5 起所有 `cad_file export_pdf` 都用同步打印，不会再留下后台打印作业去撞后续的 `-PLOT`（预览/批量出图）。若你手动在 AutoCAD 里发起打印，仍可能弹「已经在处理作业」，点一次「确定」或 `cad_connect {recover:true}` 即可。
- `cad_file clear` 清空纸布局时，若该布局从未激活过，AutoCAD 可能自动补一个默认视口并被一起清掉；Model 清空不受影响。

## 已知限制

- **仅 Windows**，需要已安装 AutoCAD（默认按 `AutoCAD.Application.25.1` 等 ProgID 顺序附着）。
- 首次调用要启动常驻 worker（约 1–2 秒）；之后轻量调用通常 0.1–0.4 秒。整图读取（`cad_query entities/text/count`、`cad_edit filter`、`cad_layer move`、`cad_dim list`）走 LISP dump 缓存，不再逐图元 COM 扫描：修改图纸后第一次调用会先 dump（1495 图元约 0.2–0.8 秒，取决于 COM 唤醒），之后复用同一缓存。`cad_preview` 约 3–6 秒（光栅渲染），`cad_inspect` 约 1–2 秒。批量绘图请用 `cad_draw` 或 `cad_lisp` 一次做完，而不是逐个图元调用。
- 常驻 worker 会缓存已加载的脚本；修改 `cad-worker.ps1`、`dump.lsp`、`review.lsp` 或 `pdf-tools.js` 后需要在插件页重载 `dsh-auto-cad` 才生效。
- `cad_selftest` 需要新建临时图纸，本版 AutoCAD 新建一次约 30 秒，所以自检通常 30–40 秒，属于正常现象。
- `cad_preview` 是只读的（`-PLOT` 且不保存页面设置），但依赖本机 `PublishToWeb PNG.pc3` 的媒体名；换机器若报“没有生成 PNG”，用 `size` 换档或 `media` 指定本机名称（`cad_status.plot.media` 可先查）。`scale/origin` 按“图形范围等比适配整图、无打印边距”的实测模型计算，返回值会带 `mappingBasis`；`window` 只支持 `rotation=0`。
- `cad_inspect` 的规则是启发式的，可能误报（例如故意重合的线、`0`/`Defpoints` 空图层）；`review.lsp` 必须和 `cad-worker.ps1` 同目录，移动插件时要一起带走。
- `cad_edit` 的 `filter` 从 v0.28 起基于整图 LISP dump 缓存筛选（不再逐图元 COM 读属性），大图明显变快；但仍建议优先用 `cad_query`/`cad_inspect` 拿句柄后按 `handles` 编辑，`filter` 默认上限 500。
- `cad_undo` 只作用于当前图纸的撤销栈；被 `cad_edit` 合并的那一次调用算一步。
- `cad_batch_plot` 每张图约 4–6 秒（复制 + 打开副本 + 1:1 出图），10 张约 1 分钟；只支持模型空间，大于 A0 可打印区的图会报错；临时副本会短暂占用临时目录空间。
- 同一时刻只有一个 AutoCAD 自动化调用，工具之间会排队。
- 工具执行期间不要手动操作 CAD 窗口，否则会和脚本抢输入。
- `cad_command` 只适合能一次跑完的非交互命令；需要后续输入的命令（不带选项的 `_.ZOOM`、`_.PLINE`、`-HATCH`）会让 AutoCAD 停在提示符上，直到调用被中止。多步逻辑请用 `cad_lisp`。
- `cad_file new` 会生成 `DrawingN.dwg` 且不会自动清理；返回值带 `openUnsaved`（当前未保存图纸数）并在大于 0 时 warning；批量操作后用 `cad_file {action:"close", all:true, discard:true}` 清理（保留当前图纸）。`clear` 默认只改内存不保存，`save:true` 才落盘。
- `save_as` 遇到目标文件已被 AutoCAD 打开时会指出占用它的图纸名；其他占用（只读、被别的程序锁定）也会带上路径与原因。
- `DIMASSOC=0` 时该构建的尺寸命令会把标注炸开成散件（环境问题，不是插件缺陷）。
- `cad_layout` 的视口目标点/位置按模型范围和默认边距自动计算，复杂图可能仍需在布局里微调；视口比例用 `CustomScale`，与布局打印比例相互独立。
- `cad_diff` 按句柄匹配，跨文件复制/重新导出的图元会显示为新增/删除；`layout:"all"` 与目录模式会逐对打开图纸，文件多时较慢；差异标记位置取图元参考点，复杂图元（多段线、块、标注）的圆圈是近似位置；标记只画在 after 副本上，不做三维/文字逐字对比。
- `cad_rename` 默认 dry-run，必须显式 `dryRun:false` 才改；图纸内名称不支持互换/链式改，文件改名不会更新 DWG 内部标题或已保存的引用。
- `cad_clean` 只处理模型空间，重复判定只覆盖 LINE/CIRCLE/ARC/TEXT/MTEXT/POINT/LWPOLYLINE（块定义内部、INSERT、标注、填充不参与）；PURGE/AUDIT 会真正改图，默认 `save=true`，建议先 `dryRun=true` 核对或确认备份文件可用。
- `cad_fonts` 依赖本机支持路径与 Windows 字体注册表；`fix` 只改文字样式的字体引用，不嵌入字体、不改已有文字内容，自动回退字体可能改变字形观感；样式被多少图元引用按 TEXT/MTEXT/ATTRIB 等实体统计，块定义内部的文字不计入。
- `cad_batch_attr` 只处理模型空间的块属性；多个候选块必须显式传 `block`；同一文件里的同名块实例会写成相同的值；已打开且有未保存修改的文件会被连同那些修改一起保存（有 warning）。
- `cad_hatch` 只处理模型空间；内部点边界由 AutoCAD 自动识别（孤岛检测按当前 HPISLANDDETECTION 设置），边界模式只接受一个闭合实体；图案/比例/角度直接写在填充实体上，之后可用 `cad_edit` 再调。
- `cad_part` 是 GB **简化画法**：齿轮齿形是每齿 3 段直线近似（不是渐开线），轴承剖面没有剖面线（需要时用 `cad_hatch` 在边界内补），标准件按经验比例近似、不带公差/表面粗糙度/技术要求；`label` 文字依赖当前文字样式的中文字形（裸新图默认 txt.shx 会显示 ?），旋转后文字自动保持水平。
- `cad_xref` 的 bind/repair 依赖 AutoCAD `-XREF` 命令提示序列，不同语言/版本若改变提示会失败（实现会超时按 Esc 恢复并报错，不会卡死）；bind 遇到符号冲突时 AutoCAD 可能把块改名（如 `name$0$xxx`）；`pack` 会覆盖目标目录里的同名参照文件。
- `cad_bench` 的耗时随机器与 AutoCAD 负载波动；`entityDumpMs` 是整图 LISP dump（含首次 COM 唤醒），`query100/query500/queryCount` 是缓存命中后的读取，`scanSampleMs` 仍保留逐图元 COM 采样作对照；基准只读、不保存图纸。
- 面板缩略图用 `cad_preview` 同一套 `-PLOT` 逻辑，只支持模型空间（纸布局会报既有错误），首次生成约 4–8 秒（A2 默认 4K 档）、缓存 5 分钟；「导出操作报告」写到当前任务 `交付/操作报告-<时间>.md`，只含最近 100 条操作和 40 条出图。
- `cad_draw` 从 v0.20 起支持纸空间布局（直接写布局 Block，不切活动布局）；若某构建取不到 Block，会回退到「切布局」路径，此时 AutoCAD 可能给首次激活的布局自动补默认视口。
- `cad_query` 的 `bbox:true`/`window` 现在用一次 LISP `vla-getboundingbox` 批量取包围盒（不再逐实体 COM），大图也明显变快；`what:"bbox"` 一次最多 500 个句柄。`what:"text"` 从整图 dump 过滤，深翻页仍从头扫描匹配项，只给 `truncated`/`nextOffset`，不返回 total。`entities` 的 `truncated` 在未截断时现在显式返回 `false`（v0.28 之前该字段只在截断时出现）；`LWPOLYLINE` 的 `vertexCount` 修正为真实顶点数。
- `cad_query`/`cad_edit filter`/`cad_layer move`/`cad_dim list` 依赖 worker 内的整图 dump 缓存（最多 4 张图、10 分钟）：同一图纸未修改时复用；插件写操作会主动清缓存，外部手动改图靠图纸指纹判断（DBMOD 是“已修改”标志而不是计数器，所以极端情况下已置位后的小改动可能等 TTL/重载才失效）。缓存只存在常驻 worker 进程内，worker 重启后失效。`dump.lsp` 必须和 `cad-worker.ps1` 同一目录，移动插件时要一起带走。
- `cad_inspect` 的文字压线/圆重叠是近似检测：文字宽度按字高估算，可能误报/漏报；用 `overlapChecks:false` 关闭。info 提示默认折叠，`verbose:true` 才返回。
- `cad_lisp` 的 `acadMs` 是 LISP 内 `MILLISECS` 壁钟差（1 ms 分辨率），极短代码可能显示 0–16 ms（含 load 文件开销）；`file` 模式只接受 `.lsp`/`.lisp`。
- `cad_command` 的只读白名单只覆盖常见只读命令；命令串里混入修改类命令时仍按修改类备份。`(load ...)` 表达式会被预检直接拒绝（请用 `cad_lisp`）。
- `cad_batch_plot` 的 `previewPng` 只支持模型空间批量；`layouts` 模式会忽略并 warning；开启后每张多约 3–6 秒。
- AutoCAD 弹「已经在处理作业」时，v0.20 会在“导出 PDF + PNG 预览”路径改同步打印并尝试 Esc+Enter 清理消息框；若是用户手动同时发起打印，仍可能需人工点一次「确定」。
- `cad_symbol` 是简化画法（按 GB 比例近似），生成普通图元而不是块；箭头和基准三角形的实心填充依赖 `cad_hatch`，填充失败会在 `warnings` 里说明。形位公差符号是用线段/圆近似画的（避免依赖 GD&T 字体），不是标准符号字形；中心孔标记是简化标注，正式交付仍建议核对 GB/T 4459.5 的写法；`centerHole` 默认说明文字是中文，裸新图的默认文字样式（txt.shx）没有中文字形会显示成“???”，请先套 `cad_standard` 的 GB/SONG 文字样式。
- `cad_text` 只处理模型空间，不处理标注文字、ATTDEF 和块定义内部的文字；MTEXT 按存储原文匹配（含格式码）；跨图纸按文件保存，已打开且有未保存修改的文件会一起保存（有 warning）。
- `cad_bom` 只导出模型空间的带属性块和 AutoCAD 表格；用普通线和文字拼出来的“表格”不会被识别（可先用 `cad_rename`/`cad_text` 或做成带属性块）。CSV 单元格里的换行会被 XML 化成一格，需在 Excel 里再排版。
- `cad_standard` 只改图层/线型/标注/文字样式，不会把已有图元从 0 层挪走；`apply` 后 GB 会成为当前标注样式；线型载入依赖本机 `acadiso.lin`/`acad.lin`；HIDDEN 图层里用 `DASHED`，若图纸要求其它虚线线型需自行调整。
- `cad_pdf` 只支持经典 xref 表的 PDF（AutoCAD“DWG To PDF”和本插件生成的都满足）；加密 PDF、扫描件式异常结构可能报错；`extract` 会复制页面共享资源，单页文件可能比源文件还大；不处理表单域、数字签名和 PDF/A 要求。
- `cad_package` 逐张打开副本做转换/字体检查，张数多时较慢（每张转换约 2–5 秒，PDF 出图每张约 4–6 秒）；PDF 复用 `cad_batch_plot` 的“模型空间 1:1 + 裁白边”逻辑，图纸空间布局不会自动出图；生成的 zip 用 store/deflate 标准格式，不加密。
- `cad_batch_plot` 的 `layouts` 只出图纸空间布局（Model 仍用原来的模型模式）；布局需要有页面设置/图纸尺寸（`cad_layout` 建的布局自带 A0–A4），空布局会按 AutoCAD 默认图纸出空白页；布局模式按布局页面 1:1 出图，不做白边裁切。
- `cad_bom` 的 `writeback` 要求 CSV 带「句柄」列且来自同一张图纸；块被删除/重建后句柄失效，会在结果里标 `missing`；只写已有属性，不会新建 tag。
- `cad_pdf` 的 `stamp` 只支持 Latin-1 水印文字（中文会变 ?），内容流以未压缩方式追加（文件略大）；不处理数字签名、表单域和 PDF/A。
- 面板的任务筛选改在客户端：任务名来自 `cad_workspace` 的当前任务，历史记录没有任务名；`client.js` 改动后需要**刷新页面**才能看到新界面，如果面板还是旧样子按 Ctrl+R 或点「重载插件」。
- `cad_bom` 的 `key` 回写按属性值匹配，名称相同的块若有多个同值实例会取第一个；建议配合 `block` 限定块类型，或干脆用句柄模式；同样不会新建属性。
- `cad_pdf` 的 `cover` 用内置 STSong-Light 显示中文，**不嵌入字体**：阅读器需有 CJK 字体支持（Acrobat/WPS/Edge 通常可以；纯英文系统或某些浏览器可能显示替代字形）；目录只排一页，条目过多会截断；封面/目录页尺寸沿用源 PDF 第一页。
- `cad_bom` 的 `xlsx` 是基础格式：不支持合并单元格、公式、条件格式和图片，复杂排版请到 Excel 里再做；单元格逐个写入，几万行的大表文件会偏大。
- `cad_package` 从 v0.11 起**默认给合并 PDF 加封面和目录**；不想要时传 `cover:false`。目录靠合并 PDF 的书签生成，若 PDF 生成失败则只有 DWG/DXF/清单。
- 面板的「当前任务」来自最近一次 `cad_workspace begin` 或操作记录；改 `client.js` 后需要刷新页面才能看到分组界面。
- `cad_bom` 的 xlsx **回写只读第一个工作表**，不支持老式 `.xls`；合并单元格按左上首个单元格读取；xlsx 导出仍是基础格式（无公式/图片）。
- `cad_package` 的 `watermark` 只支持 Latin-1 字符；页码/水印会叠加到最终 PDF 的所有页（含封面和目录页）。
- 面板内嵌 PDF 预览由宿主调用 Windows 自带的 `Windows.Data.Pdf`（通过 Windows PowerShell 5.1）把页面渲染成 PNG：首次打开某页约 0.5–1.5 秒，之后按文件修改时间缓存；渲染结果是图片，**不能选中文字/搜索**；文件被移动或损坏时显示「渲染失败」，可改用下载。仅 Windows 10/11（含 PowerShell 5.1）可用，`powershell.exe` 被禁用时 PDF 卡片退回下载。
- 面板缩略图：PNG 直接显示；PDF 显示服务端渲染的首页，`cad_batch_plot` / `export_pdf` 的 PDF 也可以点开翻页。`?download=1` 仍走 attachment；桌面端不提供新窗口。
- `cad_pdf` 的 `rotate`/`reorder` 只做页面级变换：页面注释不深拷贝、不支持加密 PDF、重排会重建 `/Info`；书签层级会压平为一级。
- `cad_plot_style` 的 `style` 只改布局页面设置，不改图层/图元的打印样式名；`PSTYLEMODE` 不匹配（CTB 图套 STB）时 COM 会逐布局拒绝，需先 `CONVERTPSTYLES`；`paper` 需要布局的打印设备支持对应 ISO 图幅，否则只在结果里 warning。
- `cad_snapshot` 的快照是磁盘上最后一次保存的版本：未保存修改进不了快照；`restore` 会关闭已打开的目标图纸并丢弃其未保存修改（有 warning）；打开中的目标可能留下两份内容相同的 `restore-before`；旧版无 `.json` 的备份需要显式 `target` 才能恢复；`prune` 只清理当前任务的 `中间/备份`。
- `cad_batch_plot` 的进度与取消只在面板（Web GUI）里可见/可点；取消在“当前这张图完成后”生效，不是强杀 AutoCAD 打印任务；一次性 worker 模式没有进度帧。
- `cad_bom` 的 xlsx 解析只支持 OOXML（`.xlsx/.xlsm`），不支持老式 `.xls`、ZIP64、加密工作簿、公式计算（只取缓存值）、日期/百分比格式转换；表头识别是启发式，识别错时用 `headerRow`/`sheet` 强制指定；`fillMerged` 会把纵向合并的文件值复制到每一行。
- `cad_batch_plot` / `cad_package` 的图名自动读取只认带属性的 INSERT 块；标题栏是线+文字时读不到，请用 `titles`/`titleMap` 显式映射。`titleMap` 的键按文件名或去扩展名匹配（大小写不敏感），同名不同目录时请用数组 `titles`。
- 面板「常用命令」重跑只对 v0.21 之后记录的操作生效（旧记录没有参数快照）；白名单外的工具不出现按钮/接口返回 409；单次参数快照上限 12KB，超限不可重跑；有长任务进行中时重跑被拒绝。
- 面板「最近出图」会在每次刷新时自动剔除文件已不存在的记录（任务/临时目录清理后不再留破图）；图片加载失败时卡片显示「文件已删除」占位，不再出现损坏图标。
- 面板删除任务不可撤销：默认只清面板历史，选「连同输出文件删除」会递归删除 `CAD输出/<任务>/`（删除前会校验路径在输出根目录内）；正在运行的长任务期间禁止删除。删除后若任务仍是工作区当前任务会清空当前任务标记。
- 缓存只在当前插件进程内，重载插件即清空；命中缓存仍要花约 0.1–0.3 秒读 fingerprint。`view="display"` 的预览不缓存；`query` 结果超过约 1.5 MB、`review` 原始 dump 超过 8 MB 时不缓存；预览缓存最多 8 张、单张不超过 8 MB；缓存命中不会产生新的面板出图记录。
- 国标模板只包含 A1–A4（不含 A0/加长幅面），标题栏为通用 GB 格式；如果目标目录中已有同名 `GB-A*.dwt`，插件会跳过而不覆盖。卸载提示只在“插件目录已被删除”时触发；如果先停用插件、之后再移除 bundle，可能不会再弹提示（模板会保留，可在 `%LOCALAPPDATA%\dsh-auto-cad\gb-templates-installed.json` 查看插件安装记录并手动清理）。
- 面板客户端改动（任务重跑 UI）后需要刷新页面（`Ctrl+R` 或「重载插件」）才能看到。


## DSH 版本要求

本插件兼容 **DSH 0.2.2**，rc 版本不限（验证版本为 0.2.2-rc.5）。

- 兼容 `0.2.2-rc.5`、`0.2.2-rc.6`、`0.2.2-0`、`0.2.2` 等核心版本为 0.2.2 的版本；`0.2.1`、`0.2.3`、`0.2.9`、`0.3.x`、`1.x` 均视为不兼容。
- `package.json` 里的 `engines.dsh` 是 `">=0.2.2-0 <0.2.3-0"`：DSH 插件管理器在安装/启用时做 semver 检查（prerelease 参与比较），不满足会以 `incompatible-version` 拒绝；不要用版本豁免绕过，除非你确认能承担崩溃/数据损失风险。
- 运行时再检测一次（依次读 `DSH_INSTALL_DIR`、Desktop 的 `app.asar`、常见 npm 布局里的 `@deepseek-ai/dsh/package.json`）：
  - 核心版本不是 0.2.2 时面板顶部显示红色横幅「DSH 版本检查：…」；
  - `cad_status.environment.dsh` 返回 `{status, relation, runtimeVersion, expectedVersion, compatibleVersion, compatibleRange, message}`（`status` 为 `ok`/`mismatch`/`unknown`，`relation` 为 `same`/`same-base`/`newer`/`older`/`unknown`）；
  - `environment.issues` 增加 `dsh-version` 或 `dsh-version-unknown` 警告，并给出升级/回退建议。
- 升级/回退 DSH 后，在插件页点「重载插件」重新检测；本地目录链接安装可能绕过包管理器校验，此时以面板横幅/`cad_status` 为准。

## 安装与卸载

插件以本地目录形式安装（`plugin_manager` → `install_bundle`，目标为本目录），`index.js`、`client.js`、`pdf-tools.js`、`png-tools.js`、`bom-tools.js`、`gb-templates.js`、`dsh-version.js`、`parts/`、`templates/`、`cad-worker.ps1`、`cad-watchdog.ps1`、`gb-uninstall-prompt.ps1`、`pdf-render.ps1`、`review.lsp`、`notify-pwsh7.ps1`、`cordis.patch.yml`、`scripts/` 和 `locale/`、`icon.svg` 会一起打包。安装后目录被链接进 profile，**移动或删除本目录会让插件失效**。兼容 DSH 0.2.2（rc 版本不限，见上一节）。

在 DSH 的「插件」页面可以停用或移除它；移除后 `cad_*` 工具立即消失，已打开的 AutoCAD 不受影响。
