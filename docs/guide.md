# 使用指南

本文是 dsh-auto-cad 的详细使用说明（按功能分节）；快速开始、工具索引和环境要求见 [README](../README.md)。

> **v0.51.0「可观测与查询」速查（C1–C4，不新增工具）**：`cad_preview` 的窗口默认真 1:1 渲染 / 映射诚实化 / 越界错误 / extents 缓存与 `refresh` 见「预览（`cad_preview`）」；`cad_query` 的 text `maxChars` 字符预算分页、entities `total/matched/summary`、两套 `offset` 与 12000 字符 `renderResult` 合法 JSON 截断（只裁顶层数组、`omitted`、续页游标同步）见「查询与分页（`cad_query`）」；`cad_inspect` 的实测文字框 / 压线 / 图幅识别 / `entity-outside-sheet` / `leader-too-long` / 任意半径圆重叠见「图纸体检（`cad_inspect`）」；`cad_lisp` 的 `lineCount`/`entityDelta` 元数据与 file 模式顶层摘要见「AutoLISP 执行（`cad_lisp`）」。未验证项与残余边界（含 2027 未跑 C1–C4 真机门）见 [limits.md](limits.md)。

> **v0.52.0「通用图纸底座与前移原语」速查（2026-12-23 已发布；-01～-13 全部完成并分别收口，整版独立复审通过；只交付底座与原语）**：新增第 40 个工具 `cad_project`（validate/compile）与随包纯 ESM 库 `lib/drawing`（DrawingProject/IR/宿主）、`lib/geometry`（二维几何）、`lib/view`（视图描述）、`lib/adapters`（适配器协议）；`cad_draw` 新增 `solid`/`donut`/`leader`，`cad_hatch` 支持多边界与纸空间 `layout`，并新增 `lisp/lib/dsh-primitives.lsp`（`dsh:solid/donut/leader/hatch`）。**只交付底座与原语，不交付完整零件工作图/装配图**；详见下文「v0.52.0 通用图纸底座与前移原语」与 [limits.md](limits.md) 同名节。

## 实体读取缓存（LISP dump）

`cad_query what=entities/text/count`、`cad_edit filter`、`cad_layer move`、`cad_dim list` 的读取由 worker 内的整图 LISP dump 承担（`dump.lsp`，与 `cad-worker.ps1` 同目录）：一次 `vlax-for` 遍历空间写成 TSV，按「图纸指纹 + 布局」缓存，最多 4 张图、10 分钟。插件内的写操作会立即清空缓存；图纸被外部修改时靠名称/路径/DBMOD/实体数/文件时间戳判断是否重新 dump。

- 顺序与 `Item(i)` 一致：`index`、`offset`、`nextOffset` 保持旧语义；未截断时 `truncated` 显式返回 `false`（旧版省略该字段）。
- `bbox:true` / `window` 用批量 LISP `vla-getboundingbox`，不再逐实体 COM。
- `LWPOLYLINE` 的 `vertexCount` 返回真实顶点数（旧 COM `NumberOfVertices` 在该构建返回 0）。
- 改 `dump.lsp` 后需要重载插件或等常驻 worker 重启才生效；移动插件时 `dump.lsp`、`review.lsp` 要一起带走。

## 查询与分页（`cad_query`，v0.51.0 C2）

`cad_query` 是只读查询入口。`what="text"` 与 `what="entities"` 是两套不同的分页：**offset 语义不同，续页都请把上一页返回的 `nextOffset` 原样传回 `offset`**。

| what | offset 含义 | limit 默认 / 范围 | 额外预算或统计 |
| --- | --- | --- | --- |
| `text` | **匹配序号**（0-based，只数通过 `contains` 的 TEXT/MTEXT/ATTDEF/ATTRIB 文字对象） | 默认 **50**，钳到 1–1000 | `maxChars` 默认 16000，钳到 1–40000；按本页 `matches[].text.length` 的 UTF-16 码元之和取最长前缀 |
| `entities` | **布局空间序号**（0-based，当前布局的主图元序号；ATTRIB 行不计，也不是命中计数） | 默认 **100**，钳到 1–1000（0/负数→1） | `summary:true` 对全部过滤命中按类型/图层计数 |

- **text 返回**（键序 `total/truncated/nextOffset/done` 在 `matches` 之前）：`total` 是当前布局通过 `contains` 的全部文字对象数（不受 offset/limit/maxChars 影响）；`count=matches.length`；`truncated` 表示本页后还有未返回命中，`nextOffset=offset+本页条数` 或 `null`，`done === (nextOffset === null)`；`offset/limit/maxChars` 是钳取后的生效值。`contains` 匹配可见文本（MTEXT 去格式码），`text` 返回原值（`containsMatchesVisibleText:true`、`textIsRaw:true`）。
- **maxChars 预算**：从 `offset` 起取**最长前缀**，条数 ≤ `limit` 且加入下一条前 `已选 text.length 之和 + 下一条 text.length ≤ maxChars`；一个汉字/全角字符按 1、ASCII 1、代理对 2（JS/PowerShell 的 UTF-16 `.length`）。**页首第一条必给**：单条自身超过 `maxChars` 也整条返回、不切字；该页只放这一条（再加下一条会超预算）。`truncated:true` 时 `nextOffset > offset`，不会空转；`offset ≥ total` 返回空页、`truncated:false,nextOffset:null,done:true`；`maxChars ≤ 0` 钳到 1、`>40000` 钳到 40000 并回显生效值。
- **entities 返回**：`total` 是当前布局全部主图元数，**不随 type/layer/window/offset/limit/summary 变化**；`matched` 是当前布局通过全量过滤（type+layer，及可选 window 几何命中）的图元数；`returned=entities.length`；`truncated/nextOffset/done` 只描述「还有没有未返回的**命中**」，`nextOffset` 是下一页起始空间序号。扫到末尾无命中 → `truncated:false,nextOffset:null,done:true`；页内无命中但后面还有候选 → `nextOffset > offset`，续页能拿到全部 `matched` 条、不重不漏；`limit:0` 会被钳到 1。`summary:true` 才返回 `summary:{byType,byLayer}`：统计**全部 matched**（跨整布局、不受分页影响），无命中时两个空对象，`sum(byType)=sum(byLayer)=matched`；`byType` 用与 `entities[].type` 一致的 object/DMX 名称，`byLayer` 保留原大小写；`summary` 省略或 false 时不出现该键。
- **window 与 matched 边界**：`window` 用包围盒几何命中过滤，自动带 `bbox`。`entities` 的 window 候选扫描上限为 **12000/页**（`windowScan.limit`）；只有过滤后的候选总数 ≤12000 时才给出精确全量 `matched/summary`。超过时 `windowScan.candidatesTruncated:true` 并带 warning：`matched` 与 `summary` 是**已扫描部分的下界**（布局开头最多 12000 个候选的命中，并上当前页从 `offset` 起最多 12000 个候选切片内的命中，按句柄去重；不是全量，下界按每页重算、可升可降、不单调累计）；当页 `nextOffset` 继续推进。缩小 `type/layer` 可得到精确统计。`matched` 只计主图元，不含 ATTRIB。
- **结果文本截断（renderResult，F-06）**：所有工具的结果文本超过 `MAX_TEXT=12000` 时不再切半截字符串，而是输出**合法 JSON**：非数组元数据（`truncated/nextOffset/done/total/matched/offset/count/returned/summary/...`）与 `warnings` 原样保留；只截顶层数据数组（`matches/entities/issues/...`，按序列化长度从大到小，保留最长前缀），顶层加 `omitted`=被删数组项总数。至少保留 1 条；单条本身或元数据已超预算时允许最终文本 >12000 并加 `budgetExceeded:true`。`cad_query` 的 `matches/entities` 被渲染层裁掉时，宿主同步 `count/returned`、把 `nextOffset` 改为第一条未返回项的位置、`truncated:true,done:false`，用新 `nextOffset` 续页仍不重不漏；裁的是别的大数组则原分页字段不变。其它工具没有通用续页游标，按各自参数缩小查询。
- 查询结果缓存 key 含 `maxChars`/`summary` 等全部查询参数；`refresh:true` 跳过宿主缓存并刷新 worker 的 dump 缓存。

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
- code 模式：最后一个表达式的值从 `result` 字段返回。
- **默认先备份再执行**（v0.45.1 B3）：LISP 能写任意内容、无法预判是否改图，所以执行前会把当前 DWG 复制到 `中间/备份/`（文件名带 `-lisp`），返回新增 `backup` 路径；备份失败会**中止执行**（`BACKUP_FAILED`），绝不先跑代码再报备份失败。不需要恢复点（大图批量脚本）时传 `noBackup:true`；从未保存过的图纸没有磁盘文件可备份，会给 warning 后照常执行（依赖 AutoCAD 撤销栈）。
- **返回元数据（v0.51.0 C4）**：成功结果带 `lineCount`（源码行数：`\r\n`/`\r`/`\n` 各算一个换行，末尾换行不多算一行；空串 0，仅空白单行 1）与 `entityDelta`（执行前后整图 `(sslength (ssget "_X"))` 的差，可为负；读不到计数时是 `null` + warning `LISP_ENTITY_COUNT_UNAVAILABLE`，不伪造 0）；原有 `acadMs`（AutoLISP `MILLISECS` 实测）/ `overheadMs`（worker 等待）与 `elapsedMs`。`sourceLen` 保留可读但**已弃用**——它是送进 AutoCAD 的代码字符数，file 模式只是 `(load "…")` 这一句的长度，不是文件大小；新代码请用 `fileBytes` / `lineCount`。
- **file 模式摘要（v0.51.0 C4）**：`file=*.lsp` 成功时顶层返回 `{loaded:true, file, fileBytes, lineCount, elapsedMs, acadMs, overheadMs, entityDelta, sourceLen, backup?, warnings?}`，**不再返回 `result`**（旧版那里只是 load 的末值/最后一条 entmake 表）。`fileBytes` 是文件真实字节数，仅 file 模式有。空文件/仅空白文件在备份与执行之前报 `LISP_FILE_EMPTY`；不存在、扩展名不对、不可读、LISP 运行时报错都不返回摘要字段（失败提示仍保留恢复点路径）。code 模式仍返回 `result`；code+file 同传仍是 file 优先 + warning。

注意：`load` 是**逐条读取求值**的，语法错误之前的那些表达式已经执行过——写多表达式脚本时先自查括号。

## 预览（`cad_preview`）

把图纸渲染成 PNG 并返回文件路径，配合 `read_image` 就能“看”画得对不对。

- 默认 `view="extents"`（图形范围，自动缩放）、`size="auto"`：按图形范围最长边自动选 `hd`(1280×1080)→`fhd`(1920×1080)→`4k`(3840×2160)（A2 及以上会直接用 4K，细线更清楚）；也可显式指定 `preview`/`hd`/`fhd`/`qhd`/`4k`/`8k`，或用 `media` 直接传 canonical media 名。
- **坐标换算**：`view="extents"`、`rotation=0` 且真有映射时返回 `extents`、`scale`（px/mm）、`pixelsPerMm`、`origin`（图像左上角对应的图纸坐标，`[x, y]`）与 `sourceExtents`。像素与图纸坐标互换：
  `px = (x - origin[0]) * scale`，`py = (origin[1] - y) * scale`。`mappingBasis:"extents-fit"` 表示按“图形范围等比适配整图”计算。
- **映射诚实化（v0.51.0 C1）**：`view="display"`/`"limits"` 或 `rotation≠0` 时**不返回** `scale`/`pixelsPerMm`/`origin`/`sourceExtents`，而是 `mappingBasis:"none"` 并给 `PREVIEW_MAPPING_UNAVAILABLE` warning（要换算请用未旋转的 `view="extents"`）；`extents`/`extentsAt` 是图纸事实，仍可返回。
- **窗口预览（v0.51.0 C1）**：`window=[x0,y0,x1,y1]`（**WCS** 模型空间坐标 mm，`x1>x0`、`y1>y0`）只配 `view="extents"` 且 `rotation=0`。真机门已在 AutoCAD 2026 通过，默认 `auto` 走真窗口路径：worker 用 `-PLOT` 的 `_W` 直接按窗口出 PNG，返回 `windowMode:"worker-window"`、`window` 回显、`mappingBasis:"window-plot"`，`scale/origin` 对窗口图成立（无 `crop` 字段）。`_W` 角点输入跟随 UCS，所以 worker 仅在该出图命令期间切到 World UCS、随后 `_.UCS _Previous` 恢复（不改变用户的当前 UCS；2026 真机以平移 (37,19)+Z 旋转 25° 的 UCS 复验，预览后原 UCS 未变）。回退开关 `DSH_AUTO_CAD_PREVIEW_WINDOW=auto|worker|crop`：`worker` 强制真窗口且失败原样报错；`crop` 强制旧“整幅渲染 + 像素裁切”，返回 `windowMode:"pixel-crop"`、`mappingBasis:"window-crop"`、实际裁切后的 `scale/origin`、`crop:{x,y,width,height}`；`auto` 下真窗口仅运行时失败时自动回退 `crop`，warning `PREVIEW_WINDOW_FALLBACK_CROP` 会给出原因（该回退结果不写入 worker-window 缓存键，切到强制 `worker` 会重新尝试真窗口）。`window` 裁切不改变视图，也不产生备份。
- **pixel-crop 分辨率保障**：`pixel-crop` 按窗口/整幅得到的实际裁切密度若 `<4 px/mm`，宿主沿 `hd→fhd→qhd→4k→8k` 逐档提高 `size` 到满足 `≥4 px/mm` 的最小档位（`preview`/`standard` 旧别名从 `hd` 起提升），最终生效档位写回 `size`、`sizeUpgraded:true`，warning `PREVIEW_WINDOW_SIZE_UPGRADED` 写明前后档位。**升档/低密度阈值**使用 extents 原始 `min/max` 算出的密度，不用 worker 四舍五入到 3 位的展示字段 `widthMm/heightMm`；返回的 `scale/origin` 仍沿用既有 extents-fit/pixel-crop 公式（与旧版同值），warning 里写未舍入的判定密度。到 `8k` 仍不足则保留最大档并给 `PREVIEW_WINDOW_LOW_RESOLUTION`（含实际密度）；显式传 `media` 时尊重该设备页、不自动换档，但 `<4 px/mm` 同样给 `PREVIEW_WINDOW_LOW_RESOLUTION`。非 `window` 请求的 `size` 行为不变。
- **越界与无 extents（v0.51.0 C1）**：窗口未完全落在当前 extents 内（含容差 `1e-6 mm` + `1e-9 mm` 浮点余量，数学上恰在边界/边界相等算在内）在写目标 PNG 之前报 `PREVIEW_WINDOW_OUTSIDE_EXTENTS`，错误含目标图纸名、请求 `window` 与当前 extents，旧目标文件保持原样；`view="extents"` 但无可用 extents 报 `PREVIEW_NO_EXTENTS`，给出“空图/无几何、先在模型空间放几何或确认图纸/布局”的可行动建议，不再让用户重载插件。worker 失败时的顶层 warnings 会逐条列在错误消息里；成功结果的每条 warning 以 `图纸「<目标图纸>」：` 开头并保留 worker 原文。
- 输出路径：相对路径自动落到当前任务 `中间/`（`kind="deliverable"` 进 `交付/`）；不传 `path` 时自动命名 `预览-<时间>.png`。`path` 不是 `.png` 结尾时会自动补 `.png`；`window` 真窗口/裁切与缓存写回都只写 `.png` 文件（不会覆盖同名的 `.dwg` 等文件）。
- **缓存与 extents 新鲜度（v0.51.0 C1）**：预览结果按图纸指纹 + 渲染参数 + **实际 extents（min/max x/y 四元组，按 `1e-9 mm` 规范以吸收 PowerShell JSON 末位约 `5e-13 mm` 的噪声；可分辨的 extents 变化必 miss，仅小于该规范桶的亚纳米级变化视为同值）+ 窗口路径**缓存；不再拿旧图冒充当前范围。worker 每次成功返回读取 extents 的 UTC 毫秒时刻 `extentsAt`；命中缓存保留当初的 `extentsAt`，`cache.hit:false` 时 `cache.ageMs:0`，命中时为距填缓存的毫秒数。`refresh:true` 跳过宿主缓存，worker 先执行一次真正的 `Regen` 再读 `EXTMIN/EXTMAX`，刷新后的 extents 用于窗口校验、自动档位与映射；读不到 extents 不建无 extents 的缓存键。v0.45.0 的 `plotWithLineweights` 缓存失效规则保持。
- 走命令行 `-PLOT`，在一次命令里回答完所有提示，最后对“是否保存对页面设置的修改”回答 **N**——因此**不会写回布局设置、也不保存图纸**；但 `-PLOT` 在个别 AutoCAD 构建上会把图纸标记为已修改，结果的 `drawingModified` 会如实返回（为 true 时给 warning，属环境行为，预览没有改你的图）。
- **线宽默认跟随布局**（v0.45.0，A1）：预览回答的「是否打印线宽」取自布局的 `PlotWithLineweights`（旧版本写死「否」——这正是 0.25mm 细线在缩略图里消失的原因）。可显式传 `plotWithLineweights:false` 关掉；结果返回实际生效值 `plotWithLineweights` 与 `plotAnswersVersion:2`。打印样式仍按兼容方式答「开、无样式表」（`cad_preview` 是"看几何"的独立截图，v0.45.0 的 A3 只把**出图预览 PNG**改成从成品 PDF 渲染，见「出图」章节的「预览与成品同源」）。`DSH_AUTO_CAD_PLOT_ANSWERS=legacy` 同样回退到旧答案。
- 目前**只支持模型空间（Model）**：`-PLOT` 对图纸空间布局的提示序列不同，强行出图可能把图纸弄脏，所以 paper-space 布局会直接报错；需要布局出图时用 `cad_file export_pdf`。
- 耗时约 3–6 秒（4K/8K 档更久，光栅渲染为主；pixel-crop 自动升档可能多渲染一次或数次）。旋转只支持 `0/90/180/270`，通过横向/纵向 + 反向打印近似实现；旋转时不提供 `window` 裁切，也不返回坐标换算。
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

`cad_inspect` 同时返回文件状态、布局、图元/图层统计、图形范围/图幅、缓存状态和下一步建议；原来的 `cad_review` 已合并到这里，`verbose`、`overlapChecks`、`minTextHeight` 等参数保持一致。v0.51.0 C3 起 `summary.textBoxes` 给出 `{measured,estimated,skipped}`，`summary.outsideSheet` 给出 `{tested,skipped}`（`tested+skipped` 等于 review 返回的全部图元行数，含被跳过的行），`summary.sheet` 为 `{name,width,height,source,rect}`。

覆盖的检查：

| code | 级别 | 含义 |
| --- | --- | --- |
| `layer-zero` | warning | 图元画在 0 层（对象线/中心线应在专用图层） |
| `zero-length` / `zero-radius` | warning | 长度≈0 的线、半径≈0 的圆/弧 |
| `tiny-entity` | warning | 线长/半径小于 `minSize`（默认 0.01 mm） |
| `duplicate-entity` | warning | 类型、图层和主要几何字段都相同的图元（启发式，可能误报） |
| `explicit-color` / `explicit-linetype` / `explicit-lineweight` | info | 图元单独覆盖了随层属性 |
| `text-height` | warning | 文字高度小于 `minTextHeight`（默认 2.5 mm） |
| `text-empty` | warning | 空文字/空多行文字（已去掉 MTEXT 格式码） |
| `text-line-overlap` | warning | 文字压线：优先用 AutoCAD 实测包围盒；只报框内穿透 > 0.3 mm 的线，忽略 `FRAME`/`DEFPOINTS`/关闭冻结层；带 `bboxSource`/`measuredBoxes`/`estimatedBoxes`，见下 |
| `circle-overlap` | warning | 半径相近（差 ≤20%）的圆部分重叠；同心/包含/相切不算；`pairs` 带圆心距、两个半径与交叠比例 |
| `entity-outside-sheet` | warning | 图元包围盒超出识别出的 A0–A4 图幅边界 > 0.5 mm（贴边/容差不报；实测框优先，旧 worker 按可确定的几何降级） |
| `leader-too-long` | warning | 原生 `LEADER` 折线长度 > 图幅短边 × 1.5（A3 为 445.5 mm）；只认原生 `LEADER` |
| `block-attribute-empty` | warning | 块参照里有空属性（标题栏/明细表没填全） |
| `dimassoc-off` | warning | 有标注但 `DIMASSOC=0`，尺寸不关联几何 |
| `units` / `measurement` | warning | 图形单位不是毫米 / 不是公制 |
| `empty-layer` / `hidden-layer` | info / warning | 空图层；有图元但关闭/冻结的图层 |
| `sheet-size` | info | 图幅识别（A0–A4，2% 容差）：优先按轴对齐闭合图框（`source:"frame"`），无图框才按图形范围估计（`source:"extents"`） |
| `no-entities` | warning | 当前空间没有图元 |

结果里的 `samples` 可直接作为 `cad_edit` 的 `handles` 修正；`summary` 还包含图元/图层计数、`byType`/`byLayer`、范围、文字最小高度、块属性统计。体检约 1–2 秒（747 个图元实测）。

### 实测文字框与压线口径（v0.51.0 C3）

- **实测框**：`review.lsp` 对每个 TEXT/MTEXT 调用 `vla-GetBoundingBox`，成功的结果经追加列写入 REVIEW 实体的 `bbox:[xMin,yMin,xMax,yMax]`（mm，WCS；与 `cad_query what="bbox"` 四元组同形）。旋转/缩放/宽度因子/对齐/MTEXT 宽度已由 AutoCAD 算进框里；`rotation` 列继续保留。空文字或单个取框失败该条 `bbox` 缺失/null，不打断整次 review。
- **宿主判定顺序（F-04.1）**：① 有效实测框 → 用实测框（任意角度都参与）；② 没有实测框且 `rotation` 缺失或 `|rotation| ≤ 0.01°` → 用插入点+字高估算（仅此时叫 `estimated`）；③ 旋转了却没有实测框（旧 worker）→ 跳过不猜。`summary.textBoxes={measured,estimated,skipped}` 统计本次 review 的全部 TEXT/MTEXT；`skipped` 也包含空文字/无法定框的对象。
- **`text-line-overlap` 字段**：`warning`，`count` 为命中的文字数（每字至多计一次），`samples` 是文字句柄，`lines` 为命中的线句柄（最多 30），不再有 `confidence`、`skippedRotated`，文案不再说「疑似/近似检测」。另带 `bboxSource:"measured"|"estimated"|"mixed"`、`measuredBoxes`、`estimatedBoxes`：后两者是**本次进入压线判定的全部文字框**（不只命中）按来源的数量；上限 800 个文字框、8000 条线仍保留，达到上限后的框只计入 `summary.textBoxes`。
- **保留的保守判定**：仍只报线段裁到文字框内长度 **> 0.3 mm**（`≤0.3+1e-9` 不报）；忽略 `FRAME`/`DEFPOINTS`（大小写不敏感）及关闭/冻结图层上的线，锁定层与图层表缺失的层仍参与；`overlapChecks:false` 仍只关闭 `text-line-overlap` 与 `circle-overlap`。`entity-outside-sheet`/`leader-too-long` 不受该开关影响。
- **半径相近圆重叠（F-04.3）**：输入仍是当前布局前 2000 个半径 >0 的 `CIRCLE`；配对条件 `|r1−r2| / max(r1,r2) ≤ 0.20`（含等号）且 `|r1−r2| + 0.01 < 圆心距 < r1+r2 − 0.01`（严格部分相交，同心/包含/内切/外切不算）。`count` 为配对数（上限 60），`pairs` 最多 30 对，每对 `{a,b,distance,radiusA,radiusB,radius,overlapRatio}`；`overlapRatio` = 两圆交叠面积 ÷ 较小圆面积（标准圆交公式，0–1，四舍五入 4 位），`radius` 是两者平均。issue 另带 `radiusToleranceRatio:0.2`、`distanceToleranceMm:0.01`。
- **图幅识别与越界（F-03）**：`summary.sheet` 优先选面积最大的轴对齐闭合矩形图框（四条 LINE，或闭合恰 4 顶点的 LWPOLYLINE/POLYLINE；宽高与 A0–A4 任一朝向的最大相对误差 ≤2%+1e-9 浮点余量），`source:"frame"`、`rect` 为图框实际边界；没有图框时回退 `estimateSheet(computeExtents(entities))`，`source:"extents"` 且 `rect` 以 extents 最小值锚定标称宽高；都不匹配则 `sheet:null` 且不做越界/引线阈值判断。`entity-outside-sheet` 对每行可确定的包围盒算 `overflow=max(x0−minX, maxX−x1, y0−minY, maxY−y1)`，只报 `overflow > 0.5 mm`；`sheet/toleranceMm:0.5/bboxSource?/entities:[{handle,type,bbox,overflowMm}]` 与 `samples` 同序。LINE/POINT/CIRCLE/多段线/TEXT/MTEXT 参与；ARC 必须有起止角才按部分弧算框（旧 worker 无角度则跳过，不按整圆误报）；INSERT/DIMENSION/HATCH/LEADER 等不参与并计入 `outsideSheet.skipped`。图框自身的线贴边不算越界；越界检查不做 B6 的图层排除。
- **过长引线（F-04.5）**：只识别原生 `LEADER` 的顶点序列（`points`，2D）；长度是相邻顶点欧氏距离之和，`length > 1.5 × min(sheet.width,sheet.height)` 才报 `leader-too-long`（A3 阈值 445.5 mm，445.5 不报、445.51 报）。issue 带 `thresholdMm/sheetShortSideMm/sheet/leaders:[{handle,lengthMm}]`（最多 `maxSamples` 条，按长度降序，`samples` 同序）。`MULTILEADER` 与用 LINE/LWPOLYLINE 手画的引线本版不识别；无顶点的 LEADER 跳过不猜。四个检查（`text-line-overlap`、`circle-overlap`、`entity-outside-sheet`、`leader-too-long`）均为 `warning`，不影响 `healthy`，不阻断交付。

规则是启发式的：重复判定按类型+图层+主要几何字段（v0.51.0 C3 起新 worker 的 ARC 带起止角，可比较高置信判重；旧 worker 的 ARC 仍低置信。文字仍缺**对齐**，所以同位置不同对齐的文字重复仍只报 `duplicate-entity-uncertain`），有意的重叠也可能被列出；`empty-layer` 也会列出 `0`、`Defpoints` 这类系统图层，按需忽略即可。`review.lsp` 必须和 `cad-worker.ps1` 放在同一目录，升级或移动插件时要一起带走。

## 出图（`cad_file export_pdf`）

- 出图引擎是 AutoCAD 命令行 `-PLOT`（与 `cad_preview`、`cad_batch_plot` 同一套命令），不再使用 COM `PlotToFile`：不会卡「打印作业进度」，也不会把布局的页面设置写进图纸（命令里对「保存对页面设置的修改」回答「否」）。答案序列由 worker 里**唯一**的 `New-PlotAnswers` 构造，按三种 profile 分开：模型空间 17 答、图纸空间布局 19 答（线宽之后多出线宽比例、先打印图纸空间、隐藏图纸空间对象三问）、光栅预览 16 答（`PublishToWeb PNG.pc3` 没有「图纸单位」一问）。三个序列都在 AutoCAD 2026（简体中文）上真机逐条核对过；「是否按样式打印？」回答否**不会**减少「样式表名称」那一问，所以两种状态的答案数量相同、后续答案不会错位。
- **线宽与打印样式默认跟随布局**（v0.45.0，A1）：出图回答的 `是否打印线宽` / `是否按样式打印` / `样式表名称` / `按比例缩放线宽` 取自布局的 `PlotWithLineweights` / `PlotWithPlotStyles` / `StyleSheet` / `ScaleLineweights`，不再是写死的「否」+「无样式表」。所以 `cad_plot_style apply` 设置过的样式表真的会生效，布局要求打印线宽的图纸 PDF 里也有真实线宽（旧版本 PDF 的 `w` 全是 0）。
  - 三个覆盖参数（只增）：`plotWithLineweights`、`plotWithPlotStyles`、`plotStyle`（样式表文件名，如 `monochrome.ctb`；`"."` 或 `"none"` 表示无）。优先级：显式参数 > 布局页面设置 > 兼容默认（样式开、线宽开、样式表无）。**显式给 `plotStyle` 就按它来**：`"."`/`"none"`/`""` 表示明确不要样式表、会覆盖布局里已有的 `StyleSheet`；只有完全不传才跟随布局。
  - 显式传非空 `plotStyle` 即隐含「按样式表打印」；`plotStyle` 与 `plotWithPlotStyles:false` 同时传是参数错误（样式表不可能生效）；含引号/控制字符或超过 128 字符在宿主即被拒。
  - 样式名会先在 `cad_plot_style list` 同一套 CTB/STB 目录里解析成**完整文件名**再交给命令；接受简写（`monochrome` → `monochrome.ctb`），但简写同时命中 `.ctb` 与 `.stb` 时会拒绝并列出候选（本机 `monochrome` 即如此，请写全名）。不存在直接报 `PLOT_STYLE_NOT_FOUND` 并列出可用样式，不会让出图命令停在样式表提示符上。目录扫描结果缓存 120 秒（大批量出图提速）。
  - **回退**：设环境变量 `DSH_AUTO_CAD_PLOT_ANSWERS=legacy` 可恢复 v0.44 的旧答案（不打印线宽、样式表固定无），结果里会带 warning（worker 只输出英文，宿主原样合并）；该开关保留一版。
- **已保存且未修改的图纸在临时副本上出图**：副本优先放在 DWG 同目录（保证相对外部参照/图片路径能解析），目录不可写时退回 `%TEMP%`；出图后关闭并删除副本，原图保持「已保存」。图纸有未保存修改（或从未保存过）时就地出图，结果 `temporaryCopy:false`、图纸仍保持已修改状态。
- 比例用 `scale`：`"fit"` 或 `"1:1"`、`"1:2"`、`"2:1"` 等任意 `N:M`。`scaleEnum` 已废弃（命令行引擎不支持直接传 StandardScale 枚举，传了会明确报错）。实测 A3 页面上 120×80 mm 的图形 1:1 输出正好 120.0×80.0 mm。
- 其余参数：`rotation`（0/90/180/270，映射为纵向/横向 + 上下颠倒）、`center`（模型空间默认 true；图纸空间本身居中、提示里没有 Center 选项）、`plotArea`（extents/display/limits/layout；布局固定按整页 layout 出图）、`paperSize`（DWG To PDF 规范名，省略则接受布局当前纸张）、`plotConfig`（默认 `DWG To PDF.pc3`）、`previewPng`（v0.45.0 起 PNG 由成品 PDF 渲染，见下「预览与成品同源」）。
- 结果带回 `layout / plotConfig / media / standardScale / scale / rotation / centered / plotArea / engine:"command-line" / drawingModified / temporaryCopy / sourceUntouched / openedByTool / elapsedMs`，以及 v0.45.0 新增的**实际生效值** `plotWithLineweights / plotWithPlotStyles / styleSheet` 与 `plotAnswersVersion:2`（`styleSheet` 为空表示无样式表）。
- 出图是同步的：脚本等 PDF 写完（大小稳定）再返回；命令若停在提示符（纸张名或设备不对），会检查 `CMDACTIVE`、按 Esc 清场，并报出停在哪个提示。
- **交付的是副本**：`-PLOT` 先把 PDF 写到 `%TEMP%\dsh-cad-plot-<id>.pdf`，校验后再复制到你指定的路径。交付文件是全新副本、不带系统 PDF 阅读器的句柄，所以**同一路径可以反复导出覆盖**；出图用的临时文件可能被阅读器短暂占用，插件每次导出会顺带清理 10 分钟前的同类临时文件。
- **打印边距与 1:1 预检**（v0.45.0，A2）：`DWG To PDF.pc3` 每个图幅固定吃掉可打印区——实测 X 轴左右各 **5 mm**、Y 轴上下各 **17 mm**（A3 横向 420×297 → 410×263；A2 594×420 → 584×386；纵向同理，如 A3 纵向 297×420 → 287×386）。所以 A2 图框按 1:1 打到 A2 会裁掉外边框，旧版静默交付。现在 `export_pdf` 在出图**前**按 `scale` 把模型范围换算成成品尺寸，与目标图幅的可打印区比较：
  - 放得下 → 直接出图（结果 `preflight.status:"fits"`）；
  - 放不下 → **默认硬报 `PLOT_CONTENT_CLIPPED`**，错误里给内容尺寸、可打印区与三条出路（换大图幅 / `autoFitPaper` / 改小比例）；
  - `autoFitPaper:true` → 自动挑**能容纳内容的最小标准 A 系列图幅**（如 A2 图框打 A1）按原比例出图，再由宿主居中**裁回请求页面**；`marginMm`（0–20）可额外留白边。连 A0 可打印区都放不下（例如越界图元让内容变成 2594 mm）会明确报错并建议改小比例——**不会静默改比例**；`autoFitPaper` 与 `center:false` 冲突在参数层即被拒；
  - `DSH_AUTO_CAD_PLOT_OVERFLOW=warn` 可恢复旧行为：照出裁切页并带 warning（保留一版）。
  预检只对「模型空间 + `plotArea:"extents"` + 显式 `scale`（非 `fit`）+ `DWG To PDF.pc3` + 能解析物理尺寸的 media（MM/Inches）」生效；其它设备/自定义图幅/`fit`/`display`/`limits`/布局出图一律跳过（`preflight.status:"skipped"` + `reason`，不猜）。
- **成品页回读**（v0.45.0，A2）：每次出图后用纯 JS 分析器回读交付的 PDF，返回 `pageSizeMm`、`requestedPageSizeMm`、`mediaApplied`、`contentBBoxMm`（页内坐标，mm）、`contentCoverage`；`media` 现在是**设备实际值**（请求命中时是规范 media 名；设备换页时是实际页面尺寸，如 `420x297 mm`），请求值保留在 `mediaRequested`。页面与请求不一致 → warning `PLOT_MEDIA_MISMATCH`；内容 bbox 面积不足页面 85% 且未主动裁切 → warning `PLOT_CONTENT_SHRUNK`（「看起来正常但缺图框」的可检测信号）；回读失败只 warning `PLOT_VERIFY_FAILED`，不影响已落盘的 PDF。`cad_layout {action:"export"}` 支持同样的 `autoFitPaper` / `marginMm` 并共用这套校验。
- **预览与成品同源**（v0.45.0，A3）：`previewPng:true` 的 PNG 不再来自另一次 `-PLOT` 光栅（那会拿到未裁切的大图幅页、且与 PDF 的线宽渲染不同），而是**出图 + 裁切完成后，用面板同一个渲染器把成品 PDF 的第 1 页渲成 PNG**，写在 PDF 同目录的同名 `.png`。返回值新增 `previewSource`：`"pdf"`（从成品页渲染，默认）、`"raster"`（回退到旧 `-PLOT` 光栅图）、`"none"`（本次没有预览）。渲染依赖 **Windows PowerShell 5.1 + Windows.Data.Pdf**（Windows 10/11 自带；只有 PowerShell 7 的机器不支持）；缺依赖或渲染失败时**不会**让出图失败，而是保留旧光栅图并 warning `PREVIEW_FALLBACK_RASTER`（warning 里写明依赖与回退原因）。要回到纯旧链路设 `DSH_AUTO_CAD_PREVIEW_FROM_PDF=0`（不再渲染、`previewSource:"raster"`、无 warning）。`cad_layout export` 没有 `previewPng` 参数，不受影响。
- **常见迁移示例**（v0.45.0 起 1:1/1:N 越界默认报错）：

  ```text
  # A2 图框 1:1 出 A2：旧版静默裁 10/34mm，现在默认报 PLOT_CONTENT_CLIPPED
  cad_file {action:"export_pdf", path:"A2图.pdf", paperSize:"ISO_A2_(594.00_x_420.00_MM)", scale:"1:1", autoFitPaper:true}
  # 输出：打 A1 → 居中裁回 594×420，页面 594×420、内容完整（marginMm 可留 0–20mm 白边）

  # 只想先看效果 / 接受缩放：用 fit（默认比例），只会得到 PLOT_CONTENT_SHRUNK 告警
  cad_file {action:"export_pdf", path:"预览.pdf", paperSize:"ISO_A2_(594.00_x_420.00_MM)"}

  # 明确接受裁切页（旧行为）：设环境变量
  # DSH_AUTO_CAD_PLOT_OVERFLOW=warn
  ```

## 批量出图与合并（`cad_batch_plot`）

一次交付多张图：

- `drawings`：已打开图纸的名字或路径；`paths`：磁盘上的 DWG 路径（每张图复制到临时目录，在副本上出图，原文件与已打开文档都不会被修改）。
- 每张图按图形范围自动识别图幅（A4–A0，2% 容差），用**大一号**的图纸按 1:1 出图：A3→A2、A2→A1、A1→A0，避开 DWG To PDF 短边约 34 mm 的打印边距，保证图框完整。
- 再用 `EXTMIN/EXTMAX` 把每页 MediaBox 居中裁到图形范围；裁切与合并由 [pdf-tools.js](../pdf-tools.js) 完成（纯 JS、无外部依赖，重写 xref，不改变内容）。
- 默认合并成一份带书签的 PDF（每张图一条）写入 `交付/`；原始 PDF 与单张裁切 PDF 留在 `中间/出图-<时间>/`。
- `merge=false` 只输出单张裁切 PDF 到 `交付/`；`marginMm` 可额外留边（0–20 mm）；`media` 可强制指定图幅；`layout` 目前只支持 Model。
- **线宽/打印样式逐张/逐页跟随各自布局**（v0.45.0，A1）：模型模式每张图按自己的 Model 布局回答 `是否打印线宽 / 是否按样式打印 / 样式表名称`；layouts 模式把 `plotWithLineweights` / `plotWithPlotStyles` / `plotStyle` 转发给每页 `export_pdf`，逐页跟随各布局的页面设置。两种模式每张图/每页的结果都新增 `plotWithLineweights / plotWithPlotStyles / styleSheet / plotAnswersVersion`，顶层也带 `plotAnswersVersion`。想恢复旧行为设 `DSH_AUTO_CAD_PLOT_ANSWERS=legacy`。
- **预览取自裁切后的成品页**（v0.45.0，A3）：`previewPng:true` 时，每张图的 PNG 在**裁切完成后**从 `<中间>/出图-<时间>/裁切/<图名>.pdf` 的第 1 页渲染（旧版给的是裁切前的大图幅光栅，页面尺寸都和交付页不一样）。每张图的结果新增 `previewSource`（`"pdf"` / `"raster"` / `"none"`），`previews[]` 的每项也带 `source`；某个渲染失败只影响它的预览（保留旧光栅并给 `PREVIEW_FALLBACK_RASTER` warning，>3 张失败折成一条汇总），不影响出图与合并。回退开关同 `export_pdf`（`DSH_AUTO_CAD_PREVIEW_FROM_PDF=0`）。layouts 模式仍忽略 `previewPng`。
- **交付文件与两个页尺寸**（v0.45.0，A4）：顶层新增 `finalPdf`，合并时等于 `merged.path`，`merge=false` 时等于单张 `deliverablePath`（多张是数组），拿到它就知道该交哪个文件。每张图的 `pageSizeMm` 是**裁切后的内容页**，并新增 `pageSizeBasis:"cropped-content"`；另增 `devicePageSizeMm`（裁切前 PDF 的真实设备页，读 MediaBox；读不到时回退 worker 按 media 名换算）。`media` / `plotSheet` / `sheet` 描述的是**设备页**，不是交付页。layouts 模式也返回 `finalPdf`。
- **单数 `drawing` 别名**（v0.45.0，A4）：`drawing:"装配图.dwg"` 等同 `drawings:["装配图.dwg"]`；`drawing` 与 `drawings` 同时传是参数错误，不会有一个悄悄生效。
- **模型模式只按 1:1 出图**（v0.45.0，A4）：显式传 `scale` 且不是 `1:1` 时默认报 `BATCH_PLOT_SCALE_UNSUPPORTED`，错误给两条出路：去掉 `scale`（模型模式恒 1:1），或用 `cad_file {action:"export_pdf", scale:"1:2", …}` 单张按比例出。兼容开关 `DSH_AUTO_CAD_BATCH_SCALE=warn` 保留旧行为（仍出 1:1），但返回体带 `scaleRequested` / `scaleApplied:false` / `effectiveScale:"1:1"`（每张图同样带 `scaleApplied`/`effectiveScale`）并给 `BATCH_PLOT_SCALE_IGNORED` warning。layouts 模式的 `scale` 不受影响（逐页传给 `export_pdf`）。模型模式批量 1:N 仍未实现（v0.51.0 未交付，列后续 backlog）。
- 实测 3 张图（A3+A3+A2）约 15–17 秒；合并 PDF 3 页，页面尺寸分别为 420×297、420×297、594×420 mm，书签指向正确，`sourceUntouched:true`。
- 限制：仅模型空间；大于 A0 可打印区的图会报错；每张图会多占一个临时 DWG 的空间。

## 多文档路由（v0.45.1 B4）

同时打开多张图纸时，**单图工具统一用 `drawing` 指定目标**（已打开图纸名或完整路径）：worker 临时把目标图设为活动图、执行完再切回你原来的活动图，并报告这次路由的事实。

v0.45.1 补齐了最后 7 个工具：`cad_frame`、`cad_clean`、`cad_hatch`、`cad_symbol`、`cad_part`、`cad_fonts`、`cad_plot_style`（`drawing` 是可选参数，旧调用完全不受影响）。加上此前已有的 `cad_query`、`cad_draw`、`cad_edit`、`cad_layer`、`cad_dim`、`cad_preview`、`cad_lisp`、`cad_command`、`cad_undo`、`cad_inspect`、`cad_title`、`cad_transaction`、`cad_layout`、`cad_xref`、`cad_bench`、`cad_bom`、`cad_standard`、`cad_file` 等，单图工具都支持它。

```
cad_frame {paper:"A3", drawing:"02_装配图.dwg"}
cad_part  {type:"gear", params:{m:2, z:20}, drawing:"01_输入轴.dwg"}
cad_plot_style {action:"apply", style:"monochrome.ctb", drawing:"02_装配图.dwg", save:true}
```

**返回里的路由事实（B4.2，字段只增）**：

| 字段 | 含义 |
|---|---|
| `routedTo` | worker 为这次调用临时激活的图纸名；没传 `drawing`（或该 op 不路由）时不出现 |
| `activeDrawing` | 调用结束时的活动图纸名（路由已切回）；读不到就不出现 |

两个字段由宿主在**工具出口统一回填**，所以自建结果对象的工具（`cad_inspect`、`cad_symbol`、`cad_part`、`cad_bom` 等）也会带。旧版 worker 不返回这两个字段时，宿主**不伪造**（字段直接缺席）。缓存命中的 `cad_query`/`cad_preview` 不会重放「填缓存那次调用」的旧路由事实，`activeDrawing` 由本次 fingerprint 探测重新给。

**同名图纸与找不到图纸（B4.3，新增错误码 `DRAWING_NOT_FOUND`）**：

- `drawing` 只写文件名、而**多张**已打开图纸同名 → `[DRAWING_NOT_FOUND] several open drawings match 'x.dwg': <全路径1>; <全路径2> …`，请改传完整路径；
- 没有任何已打开图纸匹配 → `[DRAWING_NOT_FOUND] no open drawing matches '…'. Open drawings: a.dwg, b.dwg.` —— 列表告诉你现在到底开着哪些图；文件还没打开时先 `cad_file {action:"open"}`；
- 批量工具里的 `drawings` 找不到/重名时复用同一错误码与文案。

**批量工具不重复加单图参数**：`cad_batch_attr`、`cad_text`、`cad_rename` 用 `paths`/`drawings`（或 `scope:"files"`），`cad_pdf`/`cad_package`/`cad_snapshot` 按文件/任务工作。规则：**批量工具用 `paths`/`drawings`，单图工具用 `drawing`**。

**`cad_plot_style` 的特例**：`action:"check"`/`"apply"` 时单图用 `drawing`，与 `paths`/`drawings` **互斥**（同时传会被拒）；单图语义与「当前图纸」一致——`save` 省略时只改内存，`save:true` 才落盘并生成备份。`action:"list"` 只列样式表，不涉及图纸，**不接受** `drawing`（传了报参数错误）。

**类型**：`drawing` 必须是字符串（已打开图纸名或路径）；非字符串会在宿主侧直接报 `[INVALID_ARGUMENT]`，不会静默落回当前活动图。

**兼容**：`drawing` 全部可选；`cad_batch_plot` 的单数 `drawing` 别名（v0.45.0 A4）语义不变，仍由宿主映射成 `drawings:[name]`、不经过 worker 的单图路由。宿主与 worker 同包发布，**不要单独把旧 worker 配给新宿主**：旧 worker 不认 `drawing` 也不会路由，操作会静默落在当前活动图。

> 真机已验证：同时开两张同名不同路径的图纸时 `cad_preview {drawing:"same-name.dwg"}` 报 `DRAWING_NOT_FOUND` 并列出两条全路径；7 个工具各自路由到目标图且原活动图实体/磁盘文件都不动（`中间/v0.45.1-b4-verify.mjs`，71 项断言）。

## 运行引擎（PowerShell 5.1 / 7）

插件优先使用 **PowerShell 7（pwsh.exe）**，找不到时回退到 **Windows PowerShell 5.1**。选中哪个引擎会在 `cad_status.environment.host.powershell` 与 `environment.os.psEdition` 里显示。

- 发现顺序：`%ProgramFiles%\PowerShell\7\pwsh.exe` → `7-preview` → `%ProgramW6432%\PowerShell\7` → `PATH` 里的 `pwsh.exe` → 都没有才用 `System32\WindowsPowerShell\v1.0\powershell.exe`。
- 强制指定：设置环境变量 `DSH_AUTO_CAD_SHELL`，值可以是 `pwsh`/`7`、`powershell`/`5.1`，或某个 PowerShell 执行文件的完整路径。改完在插件页重新加载即可生效。
- **不支持 Git Bash / WSL**：`cad-worker.ps1` 是 PowerShell 脚本，Git Bash 不是 PowerShell 解释器。把 `DSH_AUTO_CAD_SHELL` 指到 `bash.exe` 会被忽略并在 `cad_status.environment.issues` 里给出 `shell-override` warning；直接 `bash cad-worker.ps1` 会报 `syntax error near unexpected token 'param('`，用插件参数 `bash -NoProfile … -File` 会报 `-N: invalid option`。如果非要从 Git Bash 启动，只能在 Git Bash 里再调用 `powershell.exe -File …`，最终仍然依赖 PowerShell。
- **PS7 的关键差异**：`Marshal.GetActiveObject()` 在 .NET Core 里被移除，PS7 原生无法附着到已运行的 AutoCAD。worker 内置了一个 `oleaut32!GetActiveObject` 的 P/Invoke 垫片，编译一次后缓存到本用户私有目录 `%LOCALAPPDATA%\dsh-auto-cad\rot-helper\`（约 2.5 KB，旁边有 `.sha256` 校验文件；v0.36 起加载前校验内容，不匹配会删除重编译），之后每次启动直接加载。5.1 走系统自带 API，完全不走垫片。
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
| `autocad-version` | warning | 版本不在支持范围（AutoCAD 2026 / R25.1、2027 / R26.0），可能缺属性 |
| `autocad-not-running` | info | 已安装但没运行，用 `cad_connect {start:true}` |
| `powershell-bitness` | warning | 32 位 PowerShell，COM 可能失败 |

AutoCAD 没运行或没安装时 `cad_status` **不报错**，而是返回 `connected:false` 加上述问题清单，所以排查环境先调它。

## 会话状态与恢复

- `cad_command` 的 `timeoutSeconds`（默认 20，范围 5–90）现在真正生效：worker 内部按它等待，Host 看门狗在 `timeoutSeconds + 15` 秒兜底，报错会带上**最后发送的命令**。
- 被看门狗中止时不会执行 `finally`，所以 `variables` 会在改动前写入 `%TEMP%\dsh-cad-pending-vars-<会话tag>.json`，**下一次调用**自动恢复并给出 warning。
- AutoCAD 停在命令提示符时会拒绝**所有** COM 调用（连 `SendCommand(ESC)` 也拒绝），只有真实键盘 Esc 能解；`cad_connect {recover:true}` 会用 `SetForegroundWindow`（含 `AttachThreadInput` 强制前台）+ `SendKeys {ESC}` 完成解卡。v0.45.1 起它还会前后对比图元计数并返回 `documentDirty`（口径见下节「挂起与恢复」）。

## 稳定性与安全（v0.3）

- **自动恢复**：Host 在 watchdog 中止或检测到调用“停在提示符”时写入 `%TEMP%\dsh-cad-recover-needed-<会话tag>.json`；下一次绘图类调用会先按 Esc 并等待 `CMDACTIVE=0`，恢复后正常执行并给出 warning。恢复失败时标记会保留，需要手动 `cad_connect recover=true`。
- **交互命令预检**：`cad_command` 发送前拦截已知会卡住的命令——不带参数的 `_.ZOOM`、`_.PLINE`、会弹对话框的 `_.EXPORT`/`_.LAYER`、`_.-HATCH` 等——直接报错并建议 `cad_draw`/`cad_lisp` 或补全参数，不再干等 20 秒。v0.45.1 起更严格：**带参数的 `-PLOT` 也一律拒绝**（宿主在生成备份之前就拒），完整名单与替代工具见下节「命令安全」。
- **自动备份**：会改图的写操作执行前把当前 DWG 复制到当前任务的 `中间/备份/<图纸>-<时间>-<工具>.dwg`（v0.14 起旁边带 `.json` 元数据，可用 `cad_snapshot` 查看/回滚；v0.45.1 起文件名带触发工具）。覆盖范围由宿主唯一一张 `BACKUP_POLICY` 表决定：`cad_edit`、`cad_command`（非只读）、`cad_draw`、`cad_layer`（create/update/move）、`cad_dim`（非 list）、`cad_text`、`cad_batch_attr`、`cad_clean`、`cad_fonts fix`、`cad_bom` 回写/写表、`cad_standard apply`（`save≠false`）、`cad_rename`、`cad_plot_style apply`（`save:true` 或批量默认保存）、`cad_hatch`、`cad_symbol`、`cad_part`、`cad_frame`、`cad_xref`（bind/repair/pack）、`cad_transaction begin`、`cad_file clear`/`save`/`close discard`，以及 **`cad_lisp` 默认备份**（可用 `noBackup:true` 关闭）。只改内存的 `cad_plot_style apply save:false` / `cad_standard apply save:false` 与 `dryRun` 预览不产生磁盘恢复点；`save_as`/`export_dxf`/`export_pdf` 也不备份（AutoCAD 自己维护 `.bak`）。备份是磁盘上最后一次保存的版本，未保存的修改不会包含进去（warning 会说明）。v0.34.1 起备份失败是 fail-closed 的：读不到图纸路径或源文件不可达会直接中止写操作（`BACKUP_FAILED`），不再静默跳过。设 `DSH_AUTO_CAD_NO_BACKUP=1` 可整体关闭（优先级最高）。
- **`cad_selftest`**：在临时图纸里跑 新建 → 绘图 → 读取 → 编辑 → 撤销 → LISP → 预览 →（可选）另存，最后关闭临时图纸并切回原图，不碰你的图纸。本版 AutoCAD 新建临时图纸约需 30 秒，所以自检通常 30–40 秒。
- **常驻 worker**：默认复用同一个 PowerShell server 进程（`-Server` 模式）处理请求，省掉每次启动 PowerShell + 脚本解析；空闲 10 分钟自动退出，插件停用/重载时也会清理。设 `DSH_AUTO_CAD_NO_DAEMON=1` 可强制回到一次性进程；常驻模式启动失败会自动回退。
- 实测：`_.ZOOM _W` 卡住被 watchdog 中止后，下一次 `cad_query` 自动按 Esc 恢复；`_.-HATCH` 被预检秒拒；`cad_edit` 产生备份且 `close discard` 时再次备份；`cad_selftest` 8/8 通过（含预览和另存）。

## 命令安全（v0.45.1 B1）

`cad_command` 只负责「一条完整的命令行」。v0.45.1 起先由**宿主**在生成 DWG 备份之前做命令安全预检，worker 再查一遍作为纵深防御；命中直接报 `[INVALID_ARGUMENT]`，AutoCAD 不会被挂住，也不会白复制一份备份。

| 被拒命令 | 原因 | 改用 |
|---|---|---|
| `PLOT` / `PUBLISH` / `EXPORT` / `PAGESETUP` | 停在本地化打印提示符或弹打印对话框，可能改坏内存图纸 | `cad_file {action:"export_pdf"}` / `cad_batch_plot` / `cad_layout` |
| `NEW` / `QNEW` / `OPEN` / `SAVEAS` / `RECOVER` | 弹文件对话框，或切换/覆盖图纸 | `cad_file {action:"new"/"open"/"save_as"}`、`cad_connect {recover:true}` |
| `XATTACH` / `IMAGEATTACH` | 附着参考/图像要交互选文件 | `cad_xref` |
| `HATCH` / `BHATCH` | 图案填充会停在选项提示 | `cad_hatch` |
| `OPTIONS` / `UNITS` / `OSNAP` | 只弹对话框，`-` 形式也会停提示 | `cad_command {variables:{OSMODE:0}}` / `cad_status` |

另外两类仍然拒：

- 需要用户输入的命令（`_.ZOOM`、`_.PLINE`、`_.ERASE` 等）**不带参数**发；请补全参数（`_.ZOOM _E`）或改用 `cad_draw` / `cad_lisp`。
- 一个元素里塞多条命令：`_.REDRAW ERASE`、`_.REDRAW PLOT` 这类「第一个词之后又出现命令名」会被拒。

**v0.45.1 的行为变化（分几条发的序列）**：以前 `commands` 是多元素数组时，worker 会整体跳过「缺参数」检查，`["_.ZOOM","_E"]` 能发出去（然后很可能停在提示符）。现在**每个元素都必须是一条完整命令行**：`["_.ZOOM","_E"]` 会被拒，请写成 `["_.ZOOM _E"]`；`["-LAYER","_M","0"]` 这种逐段喂参数的方式同样不再支持，改用 `["-LAYER _M 0"]`。

**仍然放行**（可脚本化、有真实用途）：

- `_.ZOOM _E`、`_.REDRAW` 这类完整只读命令（只读命令仍免备份）；
- `-LAYER _M 0 _C 1 0 ""`、`-DIMSTYLE _S GB`、`-STYLE …` 等 `-命令` 形式（必须一次带全参数）；
- 一条元素内用 `\r`/`\n` 拆开的多条**完整**命令（如 `"_.REDRAW\r_ERASE _ALL"`），每一行单独检查；
- `variables` 参数不参与命令预检，只检查 `commands` 的内容。

> **`-LAYER`/`-DIMSTYLE`/`-STYLE` 的实际限制（真机实测）**：这些命令进入「输入选项」循环后需要一次**空 Enter** 才退出，而 `SendCommand` 里 `""` 是字面量、不是 Enter（只有 `cad_lisp` 的 `(command "-LAYER" … "")` 才把空串当 Enter），worker 末尾追加的那个 Enter 又会被最后一个选项吃掉。所以单条 `-LAYER _M 0 _C 1 0 ""` 会被预检放行，但真机会停在「输入选项」提示符直到超时。**请改用对应工具**：`cad_layer`（图层）、`cad_standard`（文字/标注样式模板），或用 `cad_lisp` 的 `(command …)` 驱动。

> 预检是**保守的字符串判断**（不解析 AutoCAD 参数语法）：命令参数里出现 `MOVE`/`PLOT` 这类词也会被当成第二条命令拒掉。要写这些文字，请用 `cad_draw` / `cad_lisp`，不要经 `cad_command` 拼命令行。

## 挂起与恢复（v0.45.1 B2）

AutoCAD 停在命令提示符或模态对话框上时，它会**拒绝所有 COM 调用**（连 `SendCommand(ESC)` 也拒绝），只有真实键盘 Esc/Enter 能解。v0.45.1 把这套解卡做成「内部 `abort` 原语 + `cad_connect {recover:true}` 真校验」两层：

**`abort`（内部 op，不是工具）**：`Esc×2`（仅在检测到 `#32770` 模态框时补 Enter）→ 轮询 `CMDACTIVE` 到 0，最多 5 秒；如果模态框还开着，把 `WM_CLOSE` 发给该 AutoCAD 进程的 `#32770` 窗口（真机实测：主窗口被模态框禁用时 `SendKeys` 敲不进去，`(alert …)` 的对话框不会自己关；只发关闭消息、不替你按「保存」默认按钮），再给 3 秒让 AutoCAD 回来，并返回 `dialogStillOpen`。返回 `cmdactive`、`lastPrompt`、`entities`、`blocks`、`elapsedMs`、`dialogClosed`、`dialogStillOpen`。**幂等**：已经空闲就返回 `needed:false`、不按任何键；不写备份、不写快照、不改图纸（只按 Esc 取消被中断的命令）。COM 连附着都失败时，`abort` 会退化成「只按 Esc」。

**`cad_connect {recover:true}`（三步真校验）**：

1. 先采图元/命名对象计数（模型空间 + 图纸空间，与 `cad_query count` 同口径）；
2. `abort` 最多 3 次，间隔 1 秒、2 秒；每次把 `cmdactive`/`lastPrompt` 记到 `attempts`；
3. 再采一次计数并对比：**只有 `CMDACTIVE` 明确读到 0、且（在能对比时）计数与基线一致**，才 `recovered:true`。读不到状态、没有基线、计数变了都**不**报「干净」。

返回字段（全部只增）：

| 字段 | 含义 |
|---|---|
| `recovered` | 是否已回到可自动化状态**且**（在能证明时）图纸未被改动。没有证据时一律 `false` |
| `needed` | 这次是否真的按了键（已空闲为 `false`） |
| `cmdActive` | 恢复后读到的 `CMDACTIVE`（读不到为 `null`） |
| `before` / `after` | 恢复前/后的现场计数；挂起时图纸被 COM 隐藏，`before` 常为 `null` |
| `preOp` | 中断前那次写操作记录的计数（`op`/`at`/`ageSeconds`） |
| `baselineSource` | 对比用的基线：`pre-op`（中断前记录）/ `live`（现场读）/ `none`（无基线） |
| `delta` | `after - baseline`（图元/图纸空间/命名对象）；无基线为 `null` |
| `attempts` | 每次 abort 的 `cmdactive`/`lastPrompt`/`elapsedMs` |
| `documentDirty` | 是否检测到图纸变化：`true`/`false`/`null`（没有基线可比时不猜） |
| `countsCompared` | 是否真的做了前后计数对比（`false` 时 `documentDirty` 不可能是「已证明没变」） |
| `documentVisible` / `noDocumentObserved` | 恢复后能否看到图纸；两个都看不到时无法区分「本来没开图纸」和「仍停在提示符」 |
| `interruptedCallPending` | 是否还有「调用被杀」的标记未处理（有标记但没有基线时 `documentDirty` 为 `null`） |
| `attachOnly` | 本次 recover 只完成了连接/启动（调用前 AutoCAD 不在可自动化状态），没有做计数对比 |
| `recoveryVerdict` / `recoveryLevel` | 宿主补的一句中文结论 + `ok`/`warn`（只有 `ok` 需要正面证据；`warn` 同时进 `warnings`） |

**真机口径（重要）**：AutoCAD 2026 在命令挂起时**不向 COM 暴露图纸**（`Documents.Count` 返回 0、`ActiveDocument` 为 null），所以「恢复前现场计数」在经典挂起形态下读不到。为了仍然能回答「被中断的命令有没有改图」，**每个写操作**（`cad_draw`/`cad_edit`/`cad_command`/`cad_lisp`/`cad_file save` 等，即备份策略里「改图」的全部工具）在执行前都会把当前计数写进 `%TEMP%\dsh-cad-preop-counts-<会话tag>.json`，操作正常结束就删掉；记录留了下来就说明「那次调用没有正常回报」，`recover` 会拿它当基线（`baselineSource:"pre-op"`），报告后消费掉（同一处变化不会重复报）。超过 10 分钟或文档路径/文件名不匹配的记录视为过期/外来，直接忽略。

**四种结论**：

- `recovered:true` + `documentDirty:false` + `countsCompared:true`：解卡成功，且计数与中断前基线一致——可以放心继续。
- `recovered:true` + `documentDirty:false` + `countsCompared:false`：AutoCAD 本来就空闲，也没有中断的写操作留下记录——没有需要对比的改动。
- `recovered:false` + `documentDirty:true`：AutoCAD 已回到空闲，但图纸计数变了（`delta` 指出变了多少）。被中断的命令**可能已经改了图**：用 `cad_query` 复核，必要时 `cad_snapshot restore` 回滚或 `cad_file {action:"close", discard:true}` 丢弃未保存修改。
- `recovered:false` + 读不到 `CMDACTIVE` / `documentDirty:null`（`noDocumentObserved` 或 `interruptedCallPending`）：**无法证明**已解卡或图纸没被改（可能本来没开图纸，也可能仍停在提示符上）。按 Esc 后手动确认，或用 `cad_status` 查状态再重试；别把它当「干净」。

**其余恢复相关行为**：

- **看门狗杀 worker 后自动解卡**（B2.3）：调用被宿主看门狗中止、或因取消被杀时，插件会在返回错误之后按**剩余 Host 超时**调用一次 `abort`（≥8 秒才做，`abort` 自身上限 20 秒；不足时只在宿主日志里警告并留给下一次调用），所以下一次 `cad_status` 通常直接就能看到图纸。真机：`_.UCS` 挂起从看门狗中止（约 20 秒）到 `cad_status` 恢复正常约 27 秒（含自动解卡）。注意：同一 step 里并发排队时，自动解卡排在已排队的调用之后。
- **`cad_status` 不再把挂起说成「没打开图纸」**：`Documents.Count=0` 但 recover marker 还在（且不是过期/重启前的陈标记）时，结果带 `stuckSuspected:true` 并警告指向 `cad_connect {recover:true}`。
- **多会话互不踩**：recover marker 文件名带会话 tag、内容带宿主 sessionId；worker 只处理「自己的」和「写入它的宿主进程已不在」的标记，不会替另一个活着的 DSH 会话按 Esc 或删掉它的恢复线索。
- **`AUTOCAD_BUSY` 收口**（B2.4）：只匹配真正的忙/对话框/提示符证据（`RPC_E`、`CMDACTIVE`、`prompt`、`dialog`），不再把普通的「worker 没有返回可解析结果」当成忙。只读调用遇到忙时改为先 `abort` 再看 `CMDACTIVE`：只有明确读到 0 才重试，读不到/仍忙就如实报错（附 `lastPrompt`），解卡失败也保留原始错误码。
- 没有打开图纸时 `cad_connect {recover:true}` 会快速返回（真机约 8 秒）并标注 `documentVisible:false`、`noDocumentObserved:true`、`documentDirty:null`、`recovered:false`（无法证明已解卡）；随后仍按老行为新建一张图纸（这是 `cad_connect` 的既有语义，不是 recover 做的）。

> 想看「恢复前后到底变了什么」，优先看 `delta` 与 `baselineSource`，其次看 `attempts[*].lastPrompt`（被中断命令停在哪个提示上）。`countsCompared:false` 时什么都不能证明——不要只看到 `recovered` 就下结论。

## 布局与视口（`cad_layout`）

模型空间的图可以直接出图，但学校/交付常要求“图纸空间 + 图框 + 视口”。`cad_layout` 分三步：

```text
cad_layout {action:"create", paper:"A3", layout:"装配图-A3"}
cad_layout {action:"viewport", layout:"装配图-A3", scale:"1:2", margin:10}
cad_layout {action:"export", layout:"装配图-A3", path:"装配图-A3.pdf"}
```

- `create`：新建布局，自动设 `DWG To PDF.pc3`、A0–A4 图纸尺寸、`PaperUnits=mm`、布局打印类型，并把新布局设为当前。
- `viewport`：默认在可打印区（距纸边 `margin=10mm`）建一个矩形视口，目标点为模型范围中心，按 `scale=1:2` 设置视口比例并锁定。可用 `bounds=[x0,y0,x1,y1]` 指定图纸范围，或用 `viewCenter=[x,y]` 指定模型目标点。默认会先清掉布局里已有的视口（`clear=false` 可保留）。
- `export`：从指定布局按 1:1 出 PDF。统一同步打印，不会留下后台作业与后续预览冲突，结果里的 `layout`/`media` 可核对；超出可打印区时报 `PLOT_CONTENT_CLIPPED`（`autoFitPaper` / `marginMm` 与 `cad_file export_pdf` 同名同义），成品页回读字段（`pageSizeMm`/`mediaApplied`/`contentBBoxMm` 等）与 `cad_file export_pdf` 一致。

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
- 例如 A3 + 1:2 会在模型空间画 840×594 的框，打印在 A3 上正好是标准图幅——但 `DWG To PDF` 的 A3 可打印区只有 410×263 mm，直接按 `scale:"1:2"` 出 A3 会被裁掉外边框（v0.45.0 起 `export_pdf` 会先报 `PLOT_CONTENT_CLIPPED`，不再静默裁切）。要完整图框请用 `export_pdf {paperSize:"ISO_A3_(420.00_x_297.00_MM)", scale:"1:2", autoFitPaper:true}`（打 A2 再裁回 A3），或把图框改成 1:1 + `autoFitPaper`。

## DWG 版本降级与 DXF 检查（`cad_file`）

`cad_file` 的 `save_as` / `export_dxf` 支持 `version`：

```text
cad_file {action:"save_as", path:"01_输入轴-2013.dwg", version:"2013"}
cad_file {action:"export_dxf", path:"01_输入轴.dxf", version:"2018"}
```

- DWG：`2018` → `AC1032`、`2013` → `AC1027`、`2000` → `AC1015`；不传 `version` 保持当前/native。
- DXF：默认 2018（`AC1032`），可传 `2013`（`AC1027`）或 `2000`（`AC1015`）。
- 结果会回传 `version`、`fileVersion` 和 DXF 的 `validDxf`（检查文件头 `$ACADVER` 与结尾 `EOF`）；不完整会给 warning。
- **`save` 覆写前先备份**（v0.45.1 B3）：`cad_file {action:"save"}` 会先把磁盘上的上一版复制到 `中间/备份/`（文件名带 `-file`）再保存，返回新增 `backup` 路径与中文 `hint`。备份的是**本次保存之前**的磁盘版本，本次要保存的未保存修改不在备份里——回滚会丢掉这些修改（`hint` 会按 `backupDirty` 说明有没有未保存修改）；若该磁盘状态**已有快照**（同一状态只留一份），`backup` 为 `null` 但 `backupSkipped:"dedup"` + `backupExisting` 指出已有恢复点，不会谎报「没有备份」。`save_as`（写新文件）与 `export_pdf`/`export_dxf` 不做这个备份。
- `export_dxf` 在磁盘 DWG 的临时副本上导出（v0.34.1）：不会把当前文档重指向 `.dxf`，导出后 `save`/自动备份仍针对原 DWG。图纸有未保存修改时 DXF 只含**磁盘上最后一次保存**的版本（结果 warning 说明），需要包含最新修改请先 `cad_file {action:"save"}`；从未保存过的图纸会直接报错。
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

- **最近出图**：`cad_preview`、`cad_batch_plot`、`cad_file export_pdf` / `cad_layout export` 产生的文件。PNG 与 PDF 都显示首页缩略图，**点击卡片在面板内打开预览**（PNG 大图；PDF 为服务端渲染的逐页图片，可上一页/下一页；`Esc`、点遮罩或「关闭」退出，预览里可下载）。文件已被移动/删除的记录会自动从面板移除；图片加载失败时显示占位卡片，不再显示破图图标。标题行右侧有**搜索框**（v0.33）：按图名 / 任务 / 布局 / 出图类型过滤，空格分隔多个关键字且需全部命中，命中片段高亮，计数显示「匹配 3 / 11 条」。
- **操作时间线**：最近 50 条 CAD 调用，含工具名、摘要、耗时、成功/失败；每条带任务名，顶部**任务筛选**按钮可以只看某个任务（如「减速器装配图」）的操作和出图，默认「全部」。
- **变更摘要（v0.42.0，A2）**：写操作那一行会多出 `图元 ↓2`、`文字 ↑1` 这样的中性 chip，说明这次调用把图纸改成了什么样（悬停看完整的 `1495 → 1493（-2）`）；前后没变化时给一个弱化的「无变化」。计数是图纸级的四项——图元、文字、图层、块引用——只在有意义的写操作上采样，读操作/预演不采样，失败行不给数字。详见下面的「面板变更摘要」。
- **预演模式（v0.42.0，A3）**：标题下面一行开关。打开后**所有支持 `dryRun` 的写操作默认只预演、不落盘**（调用里显式传 `dryRun:false` 时仍按调用方的来）。开启时整条变成警示色——忘了关它，写操作就一直是预演。时间线上被预演的调用带「预演」chip。详见下面的「面板预演模式」。
- **任务常用命令一键重跑**：选中任务后，筛选条下方出现「常用命令」chips（该任务最常用的可重放命令，使用最近一次参数），点一下直接重跑；时间线里可重放的行尾也有 ↻。重跑只对读/出图类工具开放（预览、查询、体检、批量出图、交付包、BOM 导出、字体检查等），绘图/编辑/命令/LISP 不开放。**AutoCAD 忙时（长任务/打包/体检/回滚/另一条重跑在跑）点重跑不再报 409，而是进入「命令队列」按位次排队**，空闲后依次执行（v0.43.0，C1，见下）。
- **删除任务**：选中任务后任务条上出现「删除任务」，点击后在下方弹出二次确认，可选「仅移除记录」（只清面板历史）或「连同输出文件删除」（再删掉 `CAD输出/<任务>/` 整个文件夹）；删除不可撤销，若它是当前任务会一并清除当前任务标记。
- 标题栏显示**当前任务**（来自 `cad_workspace begin`，并持久化在面板缓存里）；「最近出图」在「全部」视图下按任务分组，每组带任务名、条数和首张预览缩略图，出图卡片信息里也显示任务。
- PDF 出图（`cad_pdf` / `cad_package` / `cad_batch_plot`）点开时在面板内直接看首页并可翻页（服务端用 Windows 自带 `Windows.Data.Pdf` 把页面渲染成 PNG，桌面壳不依赖浏览器 PDF 插件）；带封面/目录的 PDF 会标注「含封面/目录（N 页前置）」。
- **环境健康条**（v0.39.0）：标题下方一行回答「现在能不能干活」——绿=环境正常、黄=可干活但有注意项、红=有阻断项、灰=正在探测/尚未完成（首次探测要等常驻 worker 启动，通常几秒，约 5–10 秒；期间面板先显示灰色）。点这一行展开每项检查（运行环境/DSH 版本/常驻 worker/AutoCAD/打印驱动/GB 模板），异常项会带可操作建议（例如「cad_connect {start:true}」「cad_file {action:"new"}」「重载插件自动补装模板」）。AutoCAD 侧是**后台缓存探测**（约 20 秒刷新一次，断开/重连通常 ~30 秒内反映到面板），健康条不会阻塞面板、也不写操作时间线；只是提示，详细排查仍用 `cad_status` / 「导出诊断」。
- **调用统计**（v0.39.0）：面板底部按**最近 100 条操作**（面板缓存上限，时间线只展示最近 50 条）统计调用总数、失败率、P50/P95 耗时；点「展开详情」可看按工具的调用数/失败率/P50/P95（按调用数排序，最多列前 12 个工具）、错误码 Top 5（含涉及工具与最近发生时间）以及**最近 7 天**的调用/失败趋势（蓝柱=调用，底部红段=失败，柱下同时标注当日调用数与失败数）。统计口径写在区块底部：P50/P95 为窗口内有效耗时的 nearest-rank 值，7 天趋势按本地日期统计、**超出最近 7 天**的记录不计入趋势但仍计入总计；失败记录没有错误码时归到「未记录错误码」；统计是**全部任务**口径，不受上方任务筛选影响。
- **交付文件树**（v0.40.0）：列出**当前任务** `交付/` 里真正要交付的文件（交付包里的 PDF/DWG/DXF/清单/ZIP、`cad_file export_pdf`/`cad_bom`/`cad_pdf` 的产物），带类型徽标、大小、时间与所在文件夹；PDF 与常见位图（PNG/JPG/GIF/WebP/BMP）可**在面板内预览**，所有文件都能一键下载（保留原文件名）。`中间/` 里的过程产物默认折叠，展开了才有；快照备份仍在「版本快照」区块。标题右侧还有**「打包交付」**按钮：一键把 `交付/` 根目录的 DWG 打成交付包（B3，见下）。详见下面的「面板交付文件树」。
- **刷新**：重新拉数据，按钮左侧显示「更新于 时:分:秒」，手动刷新成功后短暂显示「已刷新」；面板空闲时每 5 秒自动刷新一次，有长任务在跑**或命令队列里有正在执行/等待中的重跑命令**时每 1 秒刷新（看进度与队列位次）。
- **当前图纸缩略图**：面板顶部显示当前 AutoCAD 活动图纸的 PNG 缩略图（后台用与 `cad_preview` 同一套 `-PLOT` 逻辑渲染活动图纸并缓存 5 分钟，固定 `hd` 1280×1080 档；不切换、不保存图纸，个别构建可能把图纸标记为已修改）。图纸名和生成时间一并显示；生成中显示占位，生成失败时显示原因（仅支持模型空间，AutoCAD 未连接/图纸未保存时也会失败），可重试。面板上没有任何出图/调用记录时（例如删掉最后一个任务之后），这一块整体隐藏，后台也不再为它生成缩略图；有记录后自动恢复。
- **导出操作报告**：点「导出操作报告」把最近 100 条操作和 40 条出图记录写成 Markdown，落到当前任务 `交付/操作报告-<时间>.md`，页面用 notice 显示保存路径。
- **长任务进度**：`cad_batch_plot` 运行期间面板顶部出现进度卡片——进度条、`done/total`、百分比、当前图名、已用时间，旁边是「取消」按钮；取消在当前这张图出完后生效，已完成的 PDF 仍会裁切合并。
- **重载插件**：第一次点会变成「确认重载？」，5 秒内再点一次才执行——它会先检查：有长任务、有工具正在执行、命令队列里还有待执行/正在执行的重跑命令、或正在回滚快照时直接拒绝（409，避免把 worker 杀在半路，也避免静默丢掉队列里的命令）；空闲时短暂停用 `dsh-auto-cad`（正在执行的 CAD 调用会中断），随后停用再启用并自动刷新页面，用来让改过的 `client.js` 或脚本生效；如果页面没有自动刷新，按 `Ctrl+R` 手动刷新。
- 面板颜色全部取自 DSH 主题 token（`--dsw-alias-*`），跟随皮肤与明暗主题；文字不再压在品牌色实心上，不会出现白底白字。
- 数据存在 `%LOCALAPPDATA%\dsh-auto-cad\panel-state.json`，只保留最近 100 条操作和 40 条出图；HTTP 接口为 `/dsh-auto-cad/panel`、`/dsh-auto-cad/file?id=…`（出图）/`/dsh-auto-cad/file?file=…`（交付文件）、`POST /dsh-auto-cad/reload`；交付相关的 `POST /dsh-auto-cad/package-task`（一键打包）与 `POST /dsh-auto-cad/preflight`（交付体检）见下文。
- 这些 HTTP 路由挂在 Host 的 Web 载体服务（`webServer`）上。该服务是异步启动的 Cordis Service，所以面板路由必须等它就绪再注册（v0.28.1 起用 `ctx.inject(['webServer'])`，载体重建时会自动重挂）；路由注册结果写在 `%LOCALAPPDATA%\dsh-auto-cad\panel-routes.json`，面板报「HTTP 404」时先看这个文件。
- 面板只在 Web GUI（浏览器页面）里可用；如果启用后侧边栏没出现 CAD，刷新一次页面即可。面板数据是本地缓存，删掉 JSON 不会影响图纸。

### 面板版本快照回滚（v0.39.0）

面板新增「版本快照」区块，列出**当前任务** `中间/备份/` 里的快照（写操作前自动拍的，以及 `cad_snapshot {action:"capture"}` 手动拍的），按图纸分组显示份数、最新时间和大小；每行标出是哪个工具拍的（`cad_edit`、`cad_draw`…，手动快照显示「手动快照」，回滚前的安全副本显示「回滚前自动备份」）。没有记录源图纸路径（旧版 `.json` 缺失或不是绝对路径）的快照，行内「回滚」禁用并说明原因。

- **两步回滚**：点某行的「回滚」先向宿主请求**预演**——只读快照元数据，不碰文件；确认条自动滚动到可见位置并聚焦「取消」，显示要覆盖的目标 DWG、快照时间与来源。点「确认回滚」才真正执行：宿主会先把当前文件（若存在）和已打开的该图纸备份到 `中间/备份/`（label `restore-before`），关闭已打开的该图纸（**未保存的修改会丢失**）再覆盖，并在 AutoCAD 中重新打开。
- **预演与确认绑定**：预演返回一个 `planToken`（宿主用进程内面板 token 对「快照路径 + 文件 mtime + 目标」做的 HMAC）；确认请求必须带同一个 token，否则拒绝。两次请求之间快照或当前任务发生变化时 token 失效（409 `PLAN_TOKEN_STALE`），确认条会自动关闭，需要**重新点「回滚」预演**（刷新页面不会让旧预演生效）。
- **安全边界**：面板只接受当前任务备份目录里的 `.dwg` **文件名**，不接受页面传来的绝对路径；**回滚目标固定为快照元数据里记录的源图纸**（页面不能指定 `target`）；快照必须属于当前任务（按面板历史里记录的工作区定位，任务在多个工作区里都有记录时拒绝回滚）；有长任务、有工具正在执行、或另一次回滚进行中时按钮禁用，接口返回 409；回滚进行中「重载插件」按钮也禁用。
- **回滚成功后面板自动刷新**：操作时间线出现一条 `cad_snapshot`（`回滚快照 …`；它不会被当成可重跑的读操作），快照列表多出 `restore-before` 安全副本；回滚是**文件级**操作，不重建 AutoCAD 撤销栈，也不会改动画框/布局等其它文件。
- 面板里没有快照时显示引导文案（先做一次写操作或 `cad_snapshot {action:"capture"}`），不留空框；有长任务、有工具正在执行、或另一次回滚进行中时回滚按钮禁用。**常用命令重跑不再与回滚互斥到「禁用」**：忙时点重跑会进入命令队列排队，等回滚/长任务结束后才执行（v0.43.0，C1）。
- 接口：`POST /dsh-auto-cad/snapshot-restore`，body `{snapshot:"<快照文件名>", dryRun?:true|false, planToken?:"<预演返回的 token>"}`；默认 `dryRun:true` 只预演。
- 改的是 `index.js`（宿主路由/校验）时需要**重载插件**，只刷新页面不够；改 `client.js` 时刷新页面或重载插件即可。

### 面板交付文件树（v0.40.0）

「版本快照」下面新增「交付文件」区块：列出**当前任务** `CAD输出/<任务>/交付/` 里的文件，也就是用户真正要交出去的东西（`cad_package` 生成的交付包、`cad_file export_pdf` / `cad_bom` / `cad_pdf` 的产物），并把它当作交付清单来看。

- **文件树**：按文件夹分组（`交付/` 根目录、`交付/<包名>/`、`交付/<包名>/DWG/`…），每行显示类型徽标（PDF/DWG/DXF/ZIP/XLSX/TXT…）、文件名、大小、修改时间；`交付包` 目录里的嵌套文件同样列出（最多展开 4 层目录）。根目录的 `delivery.json`（v0.47.0 C3）以 `清单` / `manifest` 标记显示，只提供下载（不提供 PDF/图片预览），也不计入交付物总数。
- **预览与下载**：PDF 点「预览」在面板内逐页查看（复用出图预览的 PDF 渲染），PNG/JPG/GIF/WebP/BMP 直接内嵌显示；DWG/DXF/ZIP/XLSX/CSV/TXT 等点「下载」，PDF/图片行也有「下载」按钮，都会保存到本地并保留原文件名。桌面壳里下载沿用同一套浏览器下载实现，若桌面壳忽略该行为，可改用 Web GUI（刷新页面即可）。预览/下载前会先向宿主确认文件还在：**如果文件在两次刷新之间被删除**，那一行会原地提示「文件已不存在」，不会整块报错，也不会打开 404 页面。下一个轮询周期（最多约 5 秒）该行会自动消失。
- **中间文件**：`CAD输出/<任务>/中间/` 里的预览 PNG、出图中间文件、临时副本等默认**折叠**（点「▸ 展开 中间文件 N 个」才有），避免过程垃圾淹没交付物；`中间/备份/` 里的版本快照不在这里重复列出，仍看上方「版本快照」。
- **只读当前任务**：和版本快照一样，只读面板历史里记录的当前任务——面板历史还没有记录当前任务时区块只给提示（不会去读进程 cwd 或别的项目的目录）；任务在多个工作区里都有记录时，若面板缓存的当前工作区标记能确认该任务，就按这个工作区只读显示，无法确认时只给提示、不显示文件。文件列表最多 200 条（`中间/` 最多 100 条），另有目录数/条目数上限（500 个目录 / 5000 个条目）防止超宽目录树卡住面板，超出时区块会提示「只扫描了一部分」；更多文件请直接到资源管理器打开任务目录查看。交付文件树与版本快照一样固定为「当前任务」视图，**不随上方任务筛选变化**（任务筛选只影响「最近出图」与「操作时间线」）。
- **安全边界**：页面只能传不透明 id（`d:…` = 交付、`t:…` = 中间），**不能传路径**；宿主每次请求都按当前记录任务重新校验，绝对路径、盘符、`..`、反斜杠、指向任务目录之外的 junction 一律拒绝，任务目录之外的文件（包括工作区的其它文件）不会被下载。交付文件树不会变成通用文件浏览器。
- 接口：`/file?file=<id>` 下载/内嵌、`/file?file=<id>&probe=1` 查存在性（返回 `name/size/mtime/kind/preview/pages/scope/task`，`pages` 仅 PDF）、`/pdf-preview?file=<id>&page=N` 渲染 PDF 页（B1 本身不新增路由；B3 加入 `POST /dsh-auto-cad/package-task`、B2 加入 `POST /dsh-auto-cad/preflight`、A3 加入 `POST /dsh-auto-cad/dry-run`、C1 加入 `POST /dsh-auto-cad/queue-cancel` 后面板路由共 15 条）。改 `index.js` 要重载插件，改 `client.js` 刷新页面即可。

### 面板一键打包交付（v0.40.0，B3）

「交付文件」区块标题右侧的「打包交付」按钮：把当前任务直接打成交付包并落回 `交付/`，不用回对话里再让 AI 调 `cad_package`。

- **打什么**：当前任务 `CAD输出/<任务>/交付/` **根目录**下的 `.dwg`。不递归子目录——避免把上一次交付包 `交付/<包名>/DWG-2013/` 里的副本再打进去；`.dwl` 等锁文件自动跳过。一张都没有时回退到 **AutoCAD 当前已保存的图纸**；当前图纸未保存或没有图纸时会提示先保存图纸或把 DWG 放进 `交付/`。
- **产物**：复用 `cad_package` 默认流程——合并 PDF（默认带封面/目录）+ DWG 2013 副本 + `清单.txt` + ZIP，落在 `交付/交付包-<时间>/` 与 `交付/交付包-<时间>.zip`；同名不覆盖（自动加 `-2`、`-3` 后缀）。源 DWG 在临时副本上转换，**不被修改**。
- **进度与取消**：打包期间按钮显示「打包中…」并禁用；PDF 出图阶段沿用现有长任务进度卡片（可取消，取消在当前这张图完成后生效）。打包期间删除任务、回滚快照、重载插件等互斥操作会被禁用/拒绝（409）；**重跑不再被拒绝**——忙时点重跑会进入命令队列排队，打包结束后才执行（v0.43.0，C1）；另一个标签页发起第二次打包也会被拒绝（`PACKAGE_BUSY`）。
- **安全边界**：页面提交它当时显示的任务名 + `/panel` 下发的**不透明工作区指纹**（不含路径），宿主两者都核对一致后才开始打包（任务切换 409 `PANEL_TASK_CHANGED`、工作区切换 409 `PANEL_WORKSPACE_CHANGED`，都提示刷新）；来源 DWG 由宿主在记录的当前任务 `交付/` 里解析，**页面不能传路径**；输出目录固定落在该任务的 `交付/`（不会因为别的会话切换了工作区当前任务而写错项目）。工作区无法确认时 payload `packageAvailable:false`，按钮禁用并说明原因。
- **接口**：`POST /dsh-auto-cad/package-task`，body `{task?, dwgVersion?:"native|2018|2013|2000", dxf?:boolean, zip?:boolean}`，默认 DWG 2013、DXF 关、ZIP 开；返回 `{ok, task, sourceKind, sources, folder, folderName, zip, pdf, counts, dxf, failures, elapsedMs}` 供面板提示。**面板按钮只暴露默认值**（DWG 2013、不含 DXF、带 ZIP 与封面/目录）；需要其它 DWG 版本或含 DXF 时回对话用 `cad_package` 指定参数。`交付/` 根目录的 DWG 超过 **500** 张时一键打包会拒绝（`PACKAGE_TOO_MANY_SOURCES`），请分批或直接用 `cad_package` 指定 `paths`。改 `index.js` 要重载插件，改 `client.js` 刷新页面即可。

### 面板交付体检（v0.41.0，B2）

「交付文件」下面新增「交付体检」区块：交付前一次点击，把现在只能逐个工具问的事变成一张清单。检查全部只读，**不会修改图纸**，也不需要先打包。v0.47.0 起结论是四态（`ok` / `warn` / `fail` / `unknown`）：**没查完 ≠ 可以交付**。

- **9 项检查**（按顺序）：
  1. **当前图纸** — `status` 读取活动图纸的名字、图元/图层/布局数、AutoCAD 版本；图纸没保存过或有未保存修改时给建议；
  2. **字体** — `cad_fonts {fix:false}`：缺字体的文字样式、缺失文件名、受影响文字数、`FONTALT`；
  3. **GB 图层/样式** — `cad_standard {action:"check"}`：缺哪个 GB 图层、颜色/线型/线宽不符、标注样式哪一项数值不对（按 1:1 期望值对比）、文字样式字体；
  4. **标题栏图名** — `cad_title`：识别到的图名与来源（块属性 / 文字推断）；
  5. **图幅/打印样式** — `cad_plot_style {action:"check"}` + `{action:"list"}`：活动布局的 `canonicalMediaName`（派生 A0–A4 判断）、打印样式表是否设置、本机 `CTB/STB` 目录里有没有这个样式；
  6. **外部参照** — `cad_xref {action:"list"}`：只有全部参照都解析成功才算通过；缺失文件、空路径、网络/UNC 未探测都记「未查」（完整性无法确认）；
  7. **交付产物** — `交付/` 里有没有文件（数量、体积、类型）；
  8. **版本快照** — `中间/备份/` 里有几份快照；
  9. **明细表** — `交付/` 里有没有导出过 CSV/XLSX。
- **结论（v0.47.0 起四态）**：顶部一条横幅给出「可以交付 / 可以交付（有建议）/ 没查完，不能作为交付依据 / 还不能交付」，并显示时间；`unknown` 的优先级最高——清单里只要有一项没查完，即使同时存在阻断项也显示「没查完」。每行显示彩色圆点 + 「通过 / 建议 / 未查 / 阻断」标签（文字与颜色都来自宿主返回的 `status`，面板只在宿主缺字段时兜底）；失败的检查会显示「无法检查：<原因>」，不会让整次体检失败。旧 host（payload 无 `unknown` 字段）按 0 处理、回三态显示，不报错。
- **阈值与 `unknown`（建议级，规则版本 1，v0.47.0 C1）**：**只有 `交付/` 为空算 `fail`（阻断）**；缺字体、GB 样式不符、没识别到图名、图幅不是 A 系列、图纸未保存、没有快照、没有明细表仍是 `warn`（建议），不影响交付。**检查跑不了就是 `unknown`**：工具调用失败/超时、180 秒总预算用尽被跳过、本机打印样式目录读不到/没有返回可用清单（含读取不完整）且有样式名、交付目录有不可读条目、任一外部参照未解析。判定优先级 **`unknown` > `fail` > `warn` > `ready`**。要收紧阈值必须同时改 `PANEL_PREFLIGHT_RULES_VERSION` 和 `docs/limits.md`。自 v0.48.0 起体检始终保持四态，原先的一版回退已被移除（迁移见 [CHANGELOG.md](../CHANGELOG.md)）。

| 体检项 | 会记 `unknown`（没查成）的情况 | 仍是 `ok` / `warn` / `fail` 的情况 |
|---|---|---|
| 1 当前图纸 | 状态读取失败 → 整次体检直接拒绝（409 `AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC`，响应带 `verdict:"unknown"`），不返回空清单 | 已保存 → `ok`；未保存过/有未保存修改 → `warn` |
| 2 字体 | `cad_fonts` 调用失败/超时（字库或图纸读不到） | 字体都在 → `ok`；缺字体 → `warn` |
| 3 GB 图层/样式 | `cad_standard` 调用失败/超时 | 符合模板 → `ok`；不符合/未创建 → `warn` |
| 4 标题栏图名 | `cad_title` 调用失败/超时 | 识别到 → `ok`；没识别到 → `warn` |
| 5 图幅/打印样式 | `cad_plot_style {action:"check"}` 失败；check 成功但 `{action:"list"}`（本机样式目录）读不到、没有返回可用清单、`incomplete:true`（目录读取不完整）或清单为空且布局指定了样式名 | 页面设置正常且样式文件已核对 → `ok`；尺寸非 A 系/样式文件找不到/未指定样式 → `warn` |
| 6 外部参照 | `cad_xref` 调用失败；任一参照未解析（缺失/空路径/网络 UNC 按设计不探测） | 全部解析 → `ok` |
| 7 交付产物 | 宿主目录扫描异常，或交付目录/子目录/条目元数据读不到（`scan.unreadable > 0`） | 有产物 → `ok`；`交付/` 为空 → `fail`（唯一阻断项） |
| 8 版本快照 | （快照目录读不到时同 `unknown`） | 有快照 → `ok`；没有 → `warn` |
| 9 明细表 | 交付目录扫描异常，或有不可读条目（`scan.unreadable > 0`） | 有 CSV/XLSX → `ok`；没有 → `warn` |
| 任意项 | 180 秒总预算用尽/运行被取消 → 未完成项；宿主收到非法 `status` 值 → `unknown`（不再降级为 `warn`） | — |
- **让 AI 修**：可执行的行右侧有「让 AI 修」按钮，把宿主生成的一段中文提示词复制到剪贴板（面板不内置 AI 对话框，避免和主对话抢上下文），粘贴到对话里即可让 Agent 按提示修复。
- **进度**：一次体检通常 3–30 秒（1 次静默状态读取 + 6 次只读工具调用，共 7 次串行 worker 调用 + 3 次文件夹扫描；空图实测约 2 秒，大图/多布局会更久）。运行中按钮变「体检中…」，下方显示「正在检查：字体（第 3 项 / 共 9 项）」和进度条（运行期间面板自动切到 1 秒轮询；标题旁显示「已检查 2/9」）；结束后结果保留在 `/panel` 里，**刷新页面仍能看到上一次结论**（仅同一进程、同一任务 + 同一工作区）。宿主侧有 180 秒总预算，超出后剩余检查显示「已跳过」。
- **互斥**：有长任务、正在打包、正在回滚快照、正在删除任务、重载插件中都会禁用按钮并说明原因；体检运行期间打包、回滚、删除、重载都会被拒绝（409；打包与快照回滚带 `PREFLIGHT_BUSY` 错误码，其余只给中文原因），快照回滚按钮同时禁用；反过来，另一个标签页已在打包/回滚时，「开始体检」也会禁用（payload 里的 `packageBusy`/`snapshots.busy`）。**重跑不再被体检拒绝**：体检期间点重跑会进入命令队列排队，等体检结束后才执行（v0.43.0，C1）。
- **不污染时间线**：体检内部那 6 次工具调用带 `suppressPanelRecord`，不会写进「操作时间线 / 常用命令」（否则一次点击会多出 6 条可重跑的记录），也不计入调用统计；体检结果本身就是记录。
- **接口**：`POST /dsh-auto-cad/preflight`，body `{task?, workspaceToken?}`；返回 `{ok, task, workspaceToken, drawing, layout, rules, items[], summary, elapsedMs, at}`，每项含 `{id, label, status:"ok|warn|fail|unknown", detail, hints[], fix:{label,prompt}|null, tool, ms}`，`summary` 含 `{total, ok, warn, fail, unknown, verdict}`（`verdict` 为 `ready|review|blocked|unknown`）。检查对象固定是 **AutoCAD 当前活动图纸**（页面上不能指定图纸/路径）；AutoCAD 不可用或没有打开图纸时返回 409（`AUTOCAD_UNAVAILABLE` / `NO_ACTIVE_DOC`）+ `verdict:"unknown"`，不返回空清单。改 `index.js` 要重载插件，改 `client.js` 刷新页面即可。

### 面板变更摘要（v0.42.0，A2 轻量版）

「操作时间线」的一行从「调了什么」补上「改了什么」：`cad_edit` 那行后面多出 `图元 ↓2`、`文字 ↑1`，鼠标悬停显示完整数值 `图元 1495 → 1493（-2）`。

- **四个计数器（图纸级）**：`图元`（所有空间合计，含纸布局）、`文字`（TEXT/MTEXT/ATTDEF，块属性 ATTRIB 不计）、`图层`、`块`（**块引用**即 INSERT 实例数，不是块定义数）。写操作**前后各读一次**，只显示**有变化**的计数器；前后都没动时显示一个弱化的「无变化」（改颜色、移动、改文字内容、改图层属性这类编辑本来就不改计数），从没测量的行（读操作、失败行）不显示 chip。
- **怎么采**：复用**只读**的 `fingerprint` op 加 `counts:true`——一次 LISP 过程用原生选择集过滤数出四个值（不是 `cad_diff` 那样按句柄全量对比，也不是 `query count` 那条逐图元 dump 路径）。实测 5.33 万图元图纸：三条选择集计数 63 ms、单次探测约 0.18 s、一个写操作合计多约 0.36 s；几千图元的常规图纸每次写操作多约 0.15–0.3 s。**探测受时间预算约束**：单次最多 5 秒（worker 内 LISP 4 秒会先超时报错），并且只能用「本次工具剩余预算 − 1 秒」；预算不够时直接跳过探测（这一行没有 Δ），所以慢的写操作不会因为要生成摘要而被推过 Host 的工具超时。设 `DSH_AUTO_CAD_NO_PANEL_DELTA=1` 可整体关闭（关闭后只是时间线不再有 Δ）。
- **谁说**：显式白名单——`cad_draw`/`cad_frame`/`cad_hatch`/`cad_edit`/`cad_clean`/`cad_text`/`cad_batch_attr`/`cad_undo`/`cad_command`/`cad_lisp`/`cad_bom` 回写与写表/`cad_layer` 的 create|update|move/`cad_dim` 的非 list 动作/`cad_standard apply`/`cad_fonts {fix:true}`/`cad_xref` 的 bind|repair|pack/`cad_snapshot restore`。**不采样**：读操作、`dryRun` 预演、`cad_rename`（改名不动计数）、`cad_file`（可能换掉活动图纸）、`cad_pdf`/`cad_package`/`cad_batch_plot`（不改模型）、只读的 `cad_command`（`ZOOM`/`REGEN` 这类，宿主已判定 read-only）、带 `paths`/`drawings` 的批量写（改的是磁盘上的 DWG 文件，不是活动图纸）、按 `drawing` 参数路由到后台图纸的写（见下）、`cad_transaction`（begin/commit 不改图，rollback 总是按事务图纸名路由），以及交付体检的内部探测。
- **降级规则**：摘要读不到（AutoCAD 忙、停在对话框、LISP 报错、没打开图纸）只是这一行没有 Δ，**不会让写操作失败**；只有成功调用才记 Δ；两次探测之间活动图纸变了（打开了另一个文档/LISP 切了文档）时**不显示 Δ**，不会写成「这张图少了 5000 个图元」。按 `drawing` 参数**路由到后台图纸**的写操作**不采样**（不给 Δ）：那类调用本来就要切活动文档，再叠加两次路由探测会放大 worker 既有的路由抖动，宁可没有数字也不冒险。探测**不计入「工具是否碰过 worker」的计数**（那是事务自动回滚的判断依据），所以它不会把一次没碰到 AutoCAD 的失败变成一次回滚。
- **不污染其它视图**：探测走宿主内部的静默通道（`callCadSilent`），不写操作时间线、不进调用统计、也不清空查询缓存；`/panel` 下发前会重新校验 `delta`：`before`/`after` 任一畸形就整条丢弃，`change` 一律由前后值重算（不信任记录里存的数字），`delta` 里不含任何路径。改 `index.js` 或 `cad-worker.ps1` 要重载插件，改 `client.js` 刷新页面即可。

### 面板预演模式（v0.42.0，A3）

标题下面一行「预演模式」开关：打开后，**所有支持 `dryRun` 的写操作在没显式表态时默认只预演、不落盘**。开启时整条变成警示色（忘了关掉，写操作就一直是预演），时间线上被预演的调用带「预演」chip。

- **覆盖哪些（8 个工具）**：`cad_clean`、`cad_layer`（create/update/move）、`cad_plot_style`（apply）、`cad_text`、`cad_batch_attr`、`cad_rename`、`cad_bom`（writeback/write-table）、`cad_snapshot`（restore/prune）。其中 **`cad_clean` / `cad_layer` / `cad_plot_style` 默认是真写**，开关对这三个最有用；另外五个本来就默认预演（`dryRun !== false`），开关只是把语义固定下来。工具清单会随 `/panel` 下发，页面直接显示。**不接受 dryRun 的动作不注入**：`cad_layer {action:"list"}`、`cad_plot_style {action:"list"|"check"}` 是纯读；`cad_bom {action:"extract"}`（写 CSV/XLSX 交付文件）与 `cad_snapshot {action:"capture"}`（写快照文件）**会真的写文件**、只是不支持 dryRun，注入了反而会谎报「没落盘」，所以一律跳过。
- **不管哪些**：`cad_draw` / `cad_edit` / `cad_command` / `cad_lisp` / `cad_file` / `cad_package` / `cad_frame` / `cad_hatch` / `cad_dim` / `cad_undo` / `cad_transaction` 等**没有 `dryRun` 语义**，预演模式管不到它们（硬塞会改工具契约与 Agent 提示词，是规划里明确的取舍）。这些工具想要"先看效果"，用版本快照回滚、`cad_transaction` 包一层，或先 `cad_query` 看内容。
- **显式优先**：调用里传了**布尔** `dryRun:false`（或 `true`）就按调用方的来——面板只补「没表态」的情况。所以对话里让 AI「这次真的写」只需要 `dryRun:false`，不必先关开关。（`dryRun:null` / `"false"` 这类非法值不算表态：工具会把它们当"非 true"真写，所以开关会把它改成预演。）
- **调用方能看出来**：被注入的调用返回里多一个 `dryRunDefaultApplied:true` 和一条 warning；**只有工具自己报告 `dryRun:true` 时**才写「只预演、没有落盘」，工具没报告时如实写「已按预演请求，但没报告结果，请核实是否落盘」；失败时错误信息追加「本次调用没有落盘」。时间线的「预演」chip 只出现在**有操作记录且工具报告 `dryRun:true`** 的行上（`cad_bom` 回写、`cad_snapshot restore/prune` 的预览在宿主层直接返回、不产生操作记录，因此没有行也就没有 chip）。
- **状态与持久**：开关存在面板缓存（`panel-state.json` 的 `dryRunDefault` + `dryRunDefaultAt`），刷新页面、重载插件都还在；**多个 DSH 进程共享**这个开关——合并与 `/panel` 读取都取最新一次切换，别的会话切换后本会话最多约 5 秒（轮询间隔）采纳。关掉 DSH 面板页面不会自动关闭开关（它是进程级状态）。
- **接口**：`POST /dsh-auto-cad/dry-run`，body `{enabled:true|false}`，返回 `{ok, enabled, endpoint, warning?}`（非对象/数组 400 `DRY_RUN_BODY_INVALID`，缺 `enabled` 或非布尔 400 `DRY_RUN_INVALID`；`warning` 只在状态文件写不进去时出现：开关仍在当前进程生效，重载后可能回到上一次保存的值）；`/panel` 的 `dryRun:{enabled, endpoint, tools[]}` 供页面渲染。改 `index.js` 要重载插件，改 `client.js` 刷新页面即可。

### 面板命令队列（v0.43.0，C1）

面板的「常用命令」chips 和操作时间线里的 ↻ 是**面板重跑**：参数用宿主记录的上一次调用。以前 AutoCAD 忙（长任务、打包、体检、快照回滚、另一条重跑）时点重跑会直接收到 409「等它完成后再重跑」；现在改成**排队**——命令进入进程级 FIFO，等空闲后按位次依次执行，面板在长任务进度卡片下面显示「命令队列」区块，位次、工具、参数摘要、等待时长和队首的「取消」都在里面。

- **哪些会排队**：只有**面板重跑**（chips 与时间线 ↻）。对话里的 `cad_*` 工具调用**不排队**：工具调用必须把真实结果交回给 Agent，不能返回「已排队」占位；它们仍按原来的 worker 级串行执行。队列也是**进程级**的，与 `activeJob` 一样：多个面板标签页/会话共用一个队列，但队列只在**内存**里，插件重载即清空（所以重载会先拒绝，见下）。
- **什么时候立即执行**：队列开着、当前没有忙的条件、队列里也没有更早的命令时，重跑仍**当场执行**，HTTP 响应里直接带回结果（和以前一样的 UX）。只有真忙时才返回 `{ok:true, queued:true, command:{position, waitingFor, …}}`，页面提示「已加入命令队列（第 N 位），等待原因：有长任务进行中」。同一条记录不会重复入队：已在队列里的 chips/↻ 会标「已排队 #N」并禁用，宿主也会以 409 `QUEUE_DUPLICATE` 兜底（双击/另一个标签页来不及刷新时）。
- **队列区块**：每条显示位次 `#1…#20`、工具名、参数摘要（记录里的 summary）、任务名、等待时长；正在执行的那条显示「执行中」与已用时长；它也可能是**当场执行**的重跑（`commands.running` 同样覆盖这种，`queued:false`，只是不在队列里），悬停标题会区分。如果是 `cad_batch_plot` 这类有进度卡片的长任务，执行中信息由上方进度卡片承担（队列区块不重复画那一行）。**只有队首（第 1 位）能取消**，其它行的「取消」禁用并说明原因；取消队首后剩余命令重新编号，不影响后续执行。队列上限 **20** 条，满了会拒绝（`QUEUE_FULL`）并提示先等/先取消。
- **执行**：队首通过宿主内部 `runTool` 执行（与对话调用同一条链路：事务守卫、结构化错误码、操作时间线记录、A2 变更摘要、A3 预演开关都照常生效）。一次只跑一条，跑之前会等所有既有互斥条件结束：长任务 `activeJob`、打包、交付体检、快照回滚、多步工具执行窗口。**用户主动点的面板动作（打包/体检/回滚）可以越过排队的重跑**——它们先跑，排队命令等它结束；这不会打断已经在执行的队列命令。
- **失败怎么知道**：排队命令执行完不会有一条属于它的 HTTP 响应，页面靠轮询 `/panel` 的 `commands.lastFailure`（**最近一次失败的排队命令**；宿主用独立失败槽记录，后面的成功命令不会把它冲掉）发现：**排队里失败的**会弹一条「⚠ 队列命令失败：工具 · 摘要 — 原因」，并且队列区块会把这次失败**保留约 5 分钟**（队列都跑完了、甚至刷新页面之后仍能看到，避免只靠一次性 toast）；成功的表现为时间线新增一条记录，不再单独提示。立即执行的重跑结果已经在 POST 响应里报过（`queued:false`，不进 `commands.last`、也不会覆盖排队失败）。错误文案里的绝对路径会被脱敏（盘符路径/UNC/`C:/`/`file:///`，含空格与中文的路径也整体换成 `…`，路径后面的原因保留），`/panel` 这个无 token 的引导路由不带路径。
- **删除任务**：删除时该任务**排队中的重跑命令一并清空**（返回 `queueCleared`，页面提示「清空 N 条排队命令」，删除确认条里也写明这一点），其它任务的排队命令不受影响；有命令**正在执行**时删除仍被拒绝（409）。删除不会因为「队列里有别的任务在排队」而被挡住；确认条打开后即使有队列命令开始执行导致删除被禁用，确认条的「取消」按钮始终可点。
- **重载插件**：队列里还有待执行命令或正在执行时**拒绝重载**（409），避免静默丢命令；先等它们执行完或取消队首。
- **重载窗口**：点「重载插件」后、插件真正停用前有一个很短的窗口（宿主还要调用两次 `pluginManager`）；这段时间里点重跑会收到 409 `RELOAD_BUSY`（不会入队，因为重载会把队列丢掉），页面正常报错、刷新后重试即可。
- **关闭开关**：设 `DSH_AUTO_CAD_NO_PANEL_QUEUE=1` 恢复旧行为（忙时重跑直接 409，文案与 v0.42.0 一致），面板不显示队列区块、重跑按钮在忙时重新禁用；用于回归对照。
- **接口**：`POST /dsh-auto-cad/queue-cancel`，body `{commandId}`，只接受**队首**：非队首 409 `QUEUE_HEAD_ONLY`、不存在 404 `QUEUE_NOT_FOUND`、空队列 409 `QUEUE_EMPTY`、缺参 400、队列被 env 关闭 409 `QUEUE_DISABLED`；`/panel` 新增 `commands:{available, disabledReason, endpoint, cancelEndpoint, limit, count, running, pending[], last}`（`pending`/`running` 不含重跑参数与工作区路径）。改 `index.js` 要重载插件，改 `client.js` 刷新页面即可。

### 时间线复制可复现提示词（v0.44.0，C3 浅版）

「操作时间线」每行末尾（耗时右侧、↻ 左侧）多了一个 **⧉** 按钮：点一下会把这次调用**当时的工具名和参数**变成一段可直接粘贴到主对话的提示词，复制到剪贴板。适合「这条操作是在另一个会话/另一张图下跑的，我想回到对话里继续用同样参数做后续处理」的场景。

- **提示词长什么样**：包含工具名、格式化后的参数 JSON、记录的工作区与任务名，以及「来源：面板操作时间线 · 摘要」。粘贴后 Agent 可以直接按同样参数调用对应工具；参数里的相对路径按提示词里的工作区解析。
- **只对可重跑的行显示**：宿主只为「可重放」的记录保存了参数快照（与时间线 ↻ 是同一份），没有参数记录的旧行/不可重放调用不显示 ⧉——这类行直接用 ↻ 重跑或让 Agent 重新做。
- **路径在 token 保护的 POST 里**：提示词由 `POST /dsh-auto-cad/operation-prompt`（body `{operationId}`）返回；`/panel` 这个无 token 的引导路由仍然**不带参数与路径**，与 C1 的队列取消一样走同源 token 校验。
- **边界**：参数特别长时（超过 6000 字符）提示词会截断并提示改用 ↻；剪贴板写入需要页面权限（失败会给提示，不会静默假装成功）；这是**浅版**——不做「跳回会话/填回输入框」，那需要 DSH 暴露 session/message id。

### 面板错误边界与空状态（v0.45.1 B5）

面板以前有两个「看起来像坏了」的形态：**渲染抛错时整块主面板变成空白**（错误只在 DevTools 控制台里，用户无从得知），以及**全新安装/删光任务后只有三块「还没有…」＋一大片空白**、不知道下一步做什么。B5 加了错误边界和页面级状态机，都是纯客户端改动：工具数 37、面板路由 16、`/panel` payload 都不变。

- **渲染失败 → 崩溃页（不再空白）**：主面板注册处包了一层 `PanelBoundary`（React class 错误边界，`static getDerivedStateFromError` + `componentDidCatch`）。CAD 面板渲染抛错时显示标题「CAD 面板渲染失败」、错误消息、可选中/可复制的完整堆栈（含组件栈），以及「复制错误信息」「刷新页面」两个按钮。崩溃页**自带一小份样式表**（不依赖面板 CSS——面板的 `<style>` 可能根本没提交到 DOM），并且**不读面板数据、不发网络请求**，所以面板其它部分与其它插件不受影响。
  - 复制失败（浏览器拒绝剪贴板）时自动**选中堆栈文本**并提示「请按 Ctrl+C 手动复制」，不会静默失败；CTA 成功时按钮变「已复制」。
  - 错误边界兜**渲染期与提交期**（渲染、生命周期、`useEffect`）的异常；事件回调、`Promise`、`setTimeout` 等异步回调里抛的错兜不住，仍走浏览器控制台（React 的通用限制）。
  - v0.52 的右栏 tab 直接复用同一个 `PanelBoundary`。
- **骨架屏（第一次读取）**：`/panel` 第一次返回前显示品牌头 + 「正在读取面板数据…」＋几条呼吸条，不再先闪「还没有…」的空框。`/panel` 读取失败（`data` 为空但加载已结束）仍显示正常页面的错误横幅与「刷新」，不会被骨架屏挡住。
- **横幅与预览**：骨架页/引导页也会显示面板的 notice 与「面板数据读取失败」横幅——删除任务带出的 ⚠ 警告不会因为页面切到引导页而消失；离开正常页时打开中的预览对话框会自动关闭，切回后不会突然重现。
- **引导页（完全空白面板）**：`data` 已加载、**没有当前任务**、`plots` 与 `operations` 也为空时，整页换成「还没有开始画图」引导：
  1. 连接 AutoCAD —— 复制 `cad_connect {start:true}`；
  2. 建一个任务 —— 复制 `cad_workspace begin`；
  3. 直接说要画什么 —— 例：`A3 图框 + 标题栏，画一个 m2 z20 齿轮`（「复制示例」）。
  - 三个按钮**只复制文本**：面板没有工具调用通道，把命令/示例粘贴到左侧对话即可；复制失败会在引导页内提示手动复制。
  - 引导页自己继续轮询（5 秒），第一次 `cad_*` 调用出现记录后**自动切回正常页面**；右上角也有「刷新」。
  - 各区块原有的细粒度空状态（「任务「xxx」下还没有出图记录」等）**保留**：引导页只在**完全没有任何记录**时出现；「有任务但某一块为空」仍显示区块内的空状态。
  - **真实形态**：面板的「删除任务」只清**该任务归属**的记录，没有任务归属的旧调用记录仍留在时间线里——这种情况下不是引导页，而是正常页面（仍有记录）。想完全回到空白状态需要清空面板历史（`%LOCALAPPDATA%\dsh-auto-cad\panel-state.json`）或重装插件。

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
- 图层：FRAME(0.35)/OUTLINE(0.50)/THIN(0.25)/CENTER(中心线,0.25)/HIDDEN(虚线,0.35)/HATCH(剖面线,0.25)/DIM(标注,0.25)/TEXT(0.25)，颜色按国内通行习惯（GB 不规定颜色，配色细节见 [layer-colors.md](layer-colors.md)）；CENTER/DASHED 线型会自动从 `acadiso.lin` 载入。
- 标注样式 **GB**：文字/箭头 3.5mm、尺寸界线偏移 0、文字在尺寸线上方、颜色随层；`scale:"1:2"` 时所有尺寸×2。套用后 GB 成为当前标注样式。
- 文字样式 **GB**（gbenor.shx + gbcbig.shx）、**SONG**（simsun.ttc），缺失才创建。
- `check` 只读对比图层/文字样式的当前值与期望值，并核对标注样式 GB 是否存在（标注样式的尺寸值暂不回读）；`apply` 逐项修复、自动备份、默认保存。**可重复执行（幂等）**，不会像交互式 DIMSTYLE 那样弹窗卡住。

### PDF 工具（`cad_pdf`）
```text
cad_pdf {action:"info", paths:["交付/图册.pdf"]}
cad_pdf {action:"merge", paths:["装配图.pdf","零件图.pdf"], name:"图册.pdf", titles:["装配图","零件图"]}
cad_pdf {action:"extract", path:"图册.pdf", pages:"2-3", name:"摘页.pdf"}
cad_pdf {action:"split", path:"图册.pdf"}                 # 逐页拆
cad_pdf {action:"split", path:"图册.pdf", pages:"1-2,4"}  # 按范围拆
cad_pdf {action:"render", path:"图册.pdf", page:2, width:1920, kind:"deliverable"}  # 某页渲成 PNG
```
- 纯 JavaScript（复用 `pdf-tools.js`），不依赖 AutoCAD；merge 保留图层并给每页加书签，extract/split 也会重建书签。
- 输入相对路径按会话工作区解析，输出默认落到当前任务的 `交付/`；split 输出到 `交付/<文件名>-拆页-<时间>/`。
- **`info` 报事实而不是请求值**（v0.45.0，A3）：除原有的 `pages` / `bytes` / `firstPageSizeMm` 外，每个文件新增
  `pageSizesMm[]`（每页 MediaBox，mm）、`contentBBoxMm[]`（每页内容包围盒，页内坐标 `[x0,y0,x1,y1]`）、
  `lineWidths`（**实际描边线宽**分布 `[{widthMm,widthPt,count}]`，按宽度升序；全部 0 宽的 PDF 会是 `[{widthMm:0,...}]`）、
  `pagesAnalyzed`、`pagesTruncated`、`textCount`，以及分析失败时的 `analysisError`（info 不因此失败）。
  只分析**前 50 页**（`analyzedPagesMax:50`），更长的图册给 `pagesTruncated:true` 和真实的 `pages`；这些数字来自内容流分析器（路径 + 裁剪近似，不渲染）。
- **`action:"render"` 把某页渲成 PNG**（v0.45.0，A3）：`path`（必需）、`page`（默认 1）、`width`（默认 1600，200–4000 像素）、`kind`（省略落 `中间/`，`deliverable` 落 `交付/`）、`name`（省略为 `<文件名>-第N页-<时间>.png`）。复用面板的 `pdf-render.ps1`（Windows.Data.Pdf）：先渲到临时文件、验 PNG 魔数、再原子替换目标，失败不留下半张 PNG；返回 `path/page/width/bytes/pages/validPng`。依赖 **Windows PowerShell 5.1 + Windows.Data.Pdf**，缺依赖时错误信息会写明原因与替代办法。

### 一键交付包（`cad_package`）
```text
cad_package {paths:["图纸/01.dwg","图纸/02.dwg"], name:"减速器-交付"}
cad_package {paths:[...], dwgVersion:"2013", dxf:true, zip:true}
```
- 在 `任务/交付/<包名>/` 下生成：`<包名>.pdf`（合并 PDF）、`DWG-2013/`（按版本另存）、`DXF/`（可选）、`清单.txt`；v0.47.0 C3 起还会在 `任务/交付/delivery.json` 写交付清单（见下文「交付清单 delivery.json」），最后打包成 `交付/<包名>.zip`，ZIP 顶层包含这份 `delivery.json`。
- 全部在临时副本上操作，**源 DWG 不会被修改**；逐张做字体检查并写进清单；单张失败不中断整个包，失败项出现在 `failures` 和清单里。
- `dwgVersion` 支持 `2013`/`2018`/`2000`/`native`（其它值直接报参数错误）；`pdf`、`dxf`、`fontsCheck`、`zip` 可分别关闭。
- 同名不同目录的图纸（如 `A/装配图.dwg` 与 `B/装配图.dwg`）会自动加 `-2`、`-3` 后缀，不会互相覆盖；`nameMap` 返回每个源文件对应的输出名。`counts` 是实际落盘数量，全部转换失败时工具直接报错而不是返回 `ok:true`。

### 交付硬闸门（`cad_finalize`，v0.47.0 C2）
```text
cad_finalize {}                                         # 通过 → ok:true + verdict:"pass"
cad_finalize {require:["drawing","pdf"]}                # 交付/ 缺 DWG 或 PDF → [DELIVERY_BLOCKED]，missing:["drawing"] / ["pdf"]
cad_finalize {save:true}                                # 先保存（沿用备份策略）再取证
cad_finalize {profile:"delivery"}                       # 省略即 delivery（本版唯一口径）
cad_finalize {profile:"review"}                         # 其它值 → [INVALID_ARGUMENT]，不会静默按 delivery
```
- 一句话：打包前/后各跑一次，回答「这张图 + 当前任务的 `交付/` 能不能交付」。**只有两种结局**——通过只有 `ok:true + verdict:"pass"`；不通过一律抛 `[DELIVERY_BLOCKED]`，**没有 `ok:false` 第三态**（不能把「不能交付」降级成普通警告）。
- 参数（全部可选）：

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `drawing` | string | — | 只对已打开图纸操作；省略 = 活动图纸 |
| `require` | string[] | `[]` | 只收 `drawing` / `pdf`；重复、未知值、空数组 → `[INVALID_ARGUMENT]`；缺项 → `[DELIVERY_BLOCKED]`，原因带 `missing:["drawing"]` |
| `profile` | string | `delivery` | 本版只支持 `delivery`，其它值 → `[INVALID_ARGUMENT]` |
| `save` | boolean | `false` | `false` 只读取证、不改图；`save:true` 先 `cad_file {action:"save"}`（默认先备份）再取证 |

- **成功返回**：`{ok:true, verdict:"pass", profile, task, summary:{total,ok,warn,fail,unknown}, checks:[{id,label,status,detail}], evidence:[{path,bytes,sha256,kind}], media, elapsedMs}`；`require` 非空时带 `required`，有文件未核对时带 `not_checked`。`evidence.path` 相对当前任务（如 `交付/<包名>/xxx.pdf`），`sha256` 流式计算；`media` 是活动布局的 `canonicalMediaName`（可能为 `null`）。
- **不通过**：抛 `[DELIVERY_BLOCKED]`，`error.details = {verdict:'blocked'|'unknown', profile, task, summary, checks, reasons, missing, media, evidence, not_checked, elapsedMs}`；message 里带 `fail` / `unknown` 计数与前 6 条原因，有缺项时附 `missing:[...]`。`verdict` 优先级 **unknown > blocked > pass**（与面板四态同一优先级：没查完最高）。
- **13 项判决**（对应 `checks[].id`、来源与级别；`require` 的两项按需追加）：

| id | 来源 | ok | fail（阻断） | unknown（阻断） | warn（不阻断） |
|---|---|---|---|---|---|
| `drawing.file` | status / fingerprint 的 document | 已保存路径且无未保存修改（`save:true` 时先保存） | 没有保存路径 / 有未保存修改 | 读不到图纸、没有打开图纸、`save:true` 保存失败 | — |
| `drawing.sheets` | document 的模型/图纸空间图元数 + layouts op | ≥1 布局且图元数>0 | 图元数为 0（空图） | 读不到布局/图幅/图元数 | 只有模型空间没有图纸空间布局；图幅不是 A0–A4 |
| `drawing.units` | INSUNITS / MEASUREMENT | INSUNITS=4（或 0 未声明、按毫米）且 MEASUREMENT=1 | MEASUREMENT≠1；INSUNITS 既非 4 也非 0 | 变量读不到 | — |
| `drawing.dimensions` | `cad_inspect`（Model + 当前活动布局） | 合计 ≥1 个 DIMENSION | 0 个（无标注线框图必须拒绝） | 已读空间 0 但有空间扫描失败 | — |
| `drawing.titleblock` | `cad_title` | 识别到图名（块属性/文字） | 没有图名 | 没有打开的图纸、调用失败 | — |
| `drawing.fonts` | `cad_fonts {fix:false}` | missingCount=0 | 缺字体 | 没有打开的图纸、调用失败 | — |
| `drawing.layers` | `cad_standard {action:"check"}` | 全部符合模板 | — | 没有打开的图纸、调用失败 | 不符合（建议 apply） |
| `drawing.lineweights` | `cad_layer list` + `inspect.byLayer` | 使用图层中 ≥2 种显式线宽 | — | 没有打开的图纸、图层表读不到 | 只有 1 种 / 都是默认随层 |
| `drawing.xref` | `cad_xref {action:"list"}` | 无参照或全部解析 | — | 没有打开的图纸、调用失败、任一未解析（缺失/空路径/网络 UNC 未探测） | — |
| `drawing.scale` | `cad_query {what:"text"}`（含 ATTRIB） | 找到比例 a:b | 有「比例」标签但没有可读比例值 | 读不到文字，或文字超 1000 条未全扫且没找到 | 没识别到比例字段（英文标签/块属性） |
| `deliverables` | 当前任务 `交付/` 扫描 | ≥1 个 DWG 或 PDF | 交付/ 为空；只有图片/表格/文本 | 目录读不到 | — |
| `deliverables.drawing`（require 时） | `交付/*.dwg` 文件头 | 至少一个非空、文件头 AC10xx 的 DWG | 缺失（`missing:["drawing"]`）、空文件、文件头不是 DWG | 文件读不到（被占用） | — |
| `deliverables.pdf`（require 时） | `交付/*.pdf` 文件头 + 页数 | 至少一个 `%PDF-` 且页数≥1 的 PDF | 缺失（`missing:["pdf"]`）、空文件、文件头不是 PDF、0 页、结构无法解析 | 文件读不到、页数无法确认（超大文件） | — |

- **用法建议**：
  - **打包前跑一次**（`cad_finalize {require:["drawing","pdf"]}`）：提前拦住空图、无标注、缺字体、没图名、单位不对；**打包后再跑一次**：确认 `交付/` 里的 DWG/PDF 真能打开（文件头 AC10xx / `%PDF-` 与页数），避免把半成品发出去。
  - **`save` 默认不改图**：`save:false` 只读取证，磁盘上必须是「已保存且无未保存修改」的版本；要连保存一起做才用 `save:true`（先 `cad_file save`，继承 B3 备份策略；**本工具不暴露 `noBackup` 参数**，要关闭本次备份用全局 `DSH_AUTO_CAD_NO_BACKUP=1`，或先单独 `cad_file {action:"save",noBackup:true}` 再用 `cad_finalize save:false`）。**首次保存不在本工具里做**：从没保存过的图纸先 `cad_file {action:"save", path:"..."}`。
  - **`unknown` 与 `fail` 的区别（没查完 ≠ 不合格）**：`fail` 是查到了、确实不合格（0 个标注、缺字体、`交付/` 为空）；`unknown` 是这次没查成（AutoCAD 不可用、工具调用失败、目录/文件读不到、扫描被截断）。两者都阻断，但修法不同——先修 `unknown` 的环境/权限再重跑，`fail` 才改图；**不要把 `unknown` 当成「可以交付」**。
  - **与面板「交付体检」的分工**：面板 9 项是建议级（有 `warn` 也能交付），`cad_finalize` 是硬闸门（`fail` / `unknown` 一律拒绝）；交付以闸门为准。
  - **C4 负能力场景**：坏图/英制单位/改名假 PDF 这类输入按 `error.details.checks[].id` 对号入座——`drawing.units`、`deliverables.pdf` 给 `fail`，环境类问题给 `unknown`；`details.reasons` 是可以直接读给用户的原因摘要。

### 交付清单 `delivery.json` 与文件指纹（`cad_package` / `cad_file export_pdf` / `cad_deliver`，schema 2）
```text
cad_package {paths:[...], name:"减速器-交付"}             # 交付/<包名>.zip 内也带 delivery.json
cad_file {action:"export_pdf", path:"装配图.pdf"}           # 成功后写 交付/delivery.json
cad_file {action:"export_pdf", path:"装配图.pdf", kind:"test"} # 落 中间/，不碰 delivery.json
cad_deliver {}                                              # 默认全量回读，写 schema 2 清单（含 readback）
```
- **何时写、写在哪**：`cad_package` 成功落盘后、生成 ZIP 之前，或 `cad_file {action:"export_pdf"}` 成功且输出位于当前任务 `交付/` 内时，覆盖写 `<当前任务>/交付/delivery.json`（同一文件重复运行只覆盖，不追加）。导出到 `中间/` 或任务目录之外的绝对路径不写清单。`cad_finalize` 只读取证，不写清单。`cad_deliver` 只在**默认全量（省略 `paths`）且省略 `out`** 时写任务清单；显式 `paths` 且无 `out` 只返回结果，有 `out` 只写独立报告。
- **schema 2（v0.48.0 D6 兼容扩展）**：
  `{schema:2, generated:"ISO 时间", verdict:"pass|blocked|unknown", process?:{...}, files:[{path,bytes,sha256,kind}], checks:[{id,status,detail}], not_checked:[{id,reason}], readback?:{...}}`。
  - `files[]` 是**写入时的当前任务 `交付/` 树快照**（沿用面板/闸门的 **200 个文件、深度 4** 上限），`path` 一律相对任务目录（如 `交付/<包名>/xxx.pdf`），`sha256` 用流式读计算，`kind` 是小写扩展名（`pdf` / `dwg` / `dxf` / `txt` / `json` 等）。
  - `files[]` **排除清单自身**（根目录 `交付/delivery.json`）；`cad_package` 还会排除本次即将改写的目标 ZIP（`交付/<包名>.zip`，它要包含本清单，自指哈希不可能稳定）。包内嵌套的 `delivery.json` 是普通交付文件，仍会列入。旧 ZIP 或本次未改写的其它文件按当前指纹列入。
  - `process` 字段为可选：只在完整回读下有真实、当前有效的逐图齿轮记录时才写（与 `cad_deliver` 的结果同一份），不读任务默认、不伪造占位。
  - `readback` 字段为可选：`cad_deliver` 默认全量写入时，里面是本轮 `cad_deliver` 的完整核心结果 `{ok, verdict:"pass"|"fail"|"unknown", counts, files, missing, not_checked, checks, pairs, process?}`（不含 `report` 回执）。`cad_package` / `cad_file export_pdf` 重建清单时**不带 `readback`**（旧回读随文件变化失效），需要再跑一次 `cad_deliver`。旧 schema 1 可读并在默认全量回读时升级为 schema 2；旧 `readback` 整体替换。
- **判决与检查项**：只有清单级检查时 `verdict` 用 **`unknown` > `blocked` > `pass`**（`warn` 不阻断）；带 `readback` 时取整体更严者：任一方 `unknown` → `unknown`；清单级 `blocked` 或 `readback.verdict:"fail"` → `blocked`；否则 `pass`。`readback.verdict` 保留 `pass` / `fail` / `unknown` 原词。

  | check id | ok / warn | fail（blocked） | unknown（unknown） |
  |---|---|---|---|
  | `files.fingerprint` | 所有待记录文件均已计算字节数与 SHA-256 | `交付/` 里没有可记录的交付物 | 有文件读不到、目录/子目录/条目枚举失败，或文件数超过 200/深度超限导致扫描不完整（同时写入 `not_checked`） |
  | `package.outputs`（仅打包） | 无失败，或只有 `pdf-warning`（`warn`） | 有硬失败（DWG/PDF/DXF/封面/水印等阶段失败或没有 DWG） | — |
  | `export.pdf`（仅单文件出图） | 文件存在、非空、文件头为 `%PDF-` | 没有落盘、空文件、不是 PDF | 文件存在但读不到 |

  `cad_package` / `cad_file export_pdf` 重建的纯指纹清单在 `not_checked` 写明 `content.verdict`（**只记录指纹，不判断图纸/PDF 内容是否合格**；该条固定文案仍提示「内容判决请调用 `cad_finalize`」，实际内容回读用 `cad_deliver`，硬闸门用 `cad_finalize`）；打包还会写 `package.zip`（ZIP 在清单之后生成并包含清单，无法自指，未列入 `files`）；读取/扫描失败分别追加 `files.sha256` / `files.scan`。纯指纹清单的 `pass` 只表示「清单写入时列出的文件都被记录了指纹，且清单级检查没发现问题」，**不等于图纸内容合格**。带 `readback` 的清单才包含 `cad_deliver` 的内容判决；旧清单损坏/结构无效或 verdict 不一致时，不沿用旧结论，写 `manifest.previous:unknown`（顶层取严为 `unknown`），直到成功重建。
- **原子写与失败**：先写同目录临时文件再 `rename` 覆盖；写入/改名失败只清理临时文件，已有 `delivery.json` 和其它交付文件保持不变。清单写入失败**不把已成功的出图/打包判为失败**：工具结果带 `deliveryManifest:{ok:false,error}` 与 warning，ZIP 也不会夹带旧清单。
- **工具结果**：成功时 `cad_package` / `cad_file export_pdf` 多一个 `deliveryManifest` 回执：`{ok:true, path:"交付/delivery.json", verdict, generated, files:<数量>, not_checked:<数量>, sha256, bytes}`（`sha256` 是清单文件本身的摘要）。
- **面板与 ZIP**：`交付/delivery.json` 在交付文件树中显示为 `manifest`（只有下载）；宿主 `/panel` 额外给 `manifestCount`、`deliverableCount`、`deliverableBytes`，页面标题按**不含清单**的交付物数量显示。面板「交付体检」的交付产物项与 `cad_finalize` 的 `deliverables` 行都不把清单算作 DWG/PDF；`cad_finalize.evidence` 仍指 `交付/` 里的文件清单（清单存在时会包含它，但 `require` 与计数不会把 JSON 当图纸）。`cad_package` 的 `<包名>.zip` **包含 `交付/delivery.json` 的同一份字节**（位于 ZIP 顶层 `delivery.json`，不是另一份清单）。
- **到期回退已移除（v0.48.0，breaking）**：v0.47.0 的清单关闭回退已删除；`cad_package` 与 `cad_file export_pdf` 始终尝试写清单，旧环境变量不再生效。迁移与兼容说明见 [CHANGELOG.md](../CHANGELOG.md) 的 v0.48.0 段。
- **校验指纹**：用 `certutil -hashfile <文件> SHA256` 或 `Get-FileHash` 复算 `files[].sha256`。AutoCAD 打开着的 DWG 可能被共享锁拦住外部工具，需先关闭图纸再复算（插件自己的流式读取对占用文件仍可读）。

## 交付回读（`cad_deliver`，v0.48.0）

`cad_deliver` 是第 **39** 个工具（`timeoutMs: 420000`，不在 `core` 子集）。它把当前任务交付目录里的 DWG/DXF 交给 **AutoCAD 自己重新读一遍**，PDF 复用 `analyzePdfContent`，XLSX 复用 `bom-tools.js` 的读取器，再结合标准表和每张图自己的齿轮记录给出逐文件判决。**它只读图、只写报告；不改 DWG/DXF、不保存图纸、不改 `cad_finalize` 的硬闸门口径。** 自动回读不能替代人工复核，边界见 [docs/limits.md](limits.md) 的 v0.48.0 段。

### 参数（全部可选）

```text
cad_deliver {}                                                       # 默认全量：交付/ → 回读 → 写 schema 2 清单
cad_deliver {require:["drawing","pdf"]}                              # 缺 DWG/DXF 或 PDF → missing + fail
cad_deliver {paths:["交付/装配图.dwg","交付/装配图.pdf"], out:"中间/回读.json"}
cad_deliver {readback:false, out:"中间/静态检查.json"}               # 只做 PDF/XLSX 静态检查；不启动 CAD 回读
cad_deliver {profile:"delivery"}                                     # 本版唯一 profile；其它值 → [INVALID_ARGUMENT]
```

| 参数 | 类型 | 默认 | 口径 |
|---|---|---|---|
| `paths` | string[] | 省略 = 当前任务 `交付/` | 每项是相对当前任务的普通文件或目录（目录递归）。拒绝空数组、空项、绝对/盘符/UNC、`..`、非法路径字符、大小写不敏感重复；单次最多 200 项。默认递归扫描沿用 **最多 200 个条目、深度 4 层**；根 `交付/delivery.json` 自排除，不自动解 ZIP，不跟随符号链接出任务。显式路径缺失、越界、不可读或扫描截断进入 `input.files` 的 `unknown` 与 `not_checked`。 |
| `require` | string[] | `[]` | 只收 `drawing` / `pdf` / `xlsx`；空数组、重复、未知值 → `[INVALID_ARGUMENT]`。`drawing` 由至少一个 `.dwg` 或 `.dxf` 输入满足。缺的类别写进 `missing[]` 并强制 `fail`（若同时有 `unknown`，按优先级仍为 `unknown`）。 |
| `profile` | string | `delivery` | 本版只支持 `delivery`（大小写不敏感，去空白）；其它值 → `[INVALID_ARGUMENT]`，不静默回退。 |
| `out` | string | 无 | 相对当前任务、必须以 `.json` 结尾的独立报告路径；不能是 `交付/delivery.json` 或其路径别名。成功时原子写独立报告、**不改任务清单**；失败回执见 `report`。 |
| `readback` | boolean | `true` | `false` 只跳过 AutoCAD 读 DWG/DXF：`drawing.*`、`standard.*`、`gear.*` 与存在 PDF 候选时的 `pair.*` 全为 `ok:null`（`unknown`）；PDF 两项与 XLSX `bom.rows` 照常检查。 |

所有参数先校验，再触碰文件或 worker；非法形状/取值直接抛 `[INVALID_ARGUMENT]`，不会产生半份报告。

### 返回结构

有效调用**始终返回同一份结构化对象**，不因内容 `fail`/`unknown` 抛错；**只有 `verdict:"pass"` 时 `ok:true`**，`fail` / `unknown` 都是 `ok:false`。

```json
{
  "ok": true,
  "verdict": "pass | fail | unknown",
  "counts": { "files": 2, "checked": 23, "failures": 0, "warnings": 0, "unknown": 0 },
  "files": [
    { "path": "交付/装配图.dwg", "kind": "dwg", "bytes": 19199, "sha256": "…",
      "checks": [{ "id": "drawing.dimensions", "ok": true, "severity": "error", "detail": "…" }] }
  ],
  "missing": [],
  "not_checked": [],
  "checks": [{ "id": "input.files", "ok": true, "severity": "error", "detail": "…" }],
  "pairs": [{ "drawing": "交付/装配图.dwg", "pdf": "交付/装配图.pdf", "basis": "same-stem" }],
  "process": { "交付/装配图.dwg": { "value": "machining", "source": "user", "mode": "simplified", "rootStyle": "solid",
    "parts": [{ "index": 0, "handles": ["125"], "process": "machining", "source": "user" }] } },
  "report": { "kind": "manifest", "ok": true, "path": "交付/delivery.json", "schema": 2,
              "verdict": "pass", "readbackVerdict": "pass", "generated": "ISO 时间",
              "bytes": 12345, "sha256": "…" }
}
```

- `files[]` 只列实际读取并计算指纹的支持输入，稳定按相对路径字典序；每项固定 `{path,kind,bytes,sha256,checks}`，`kind` 为 `dwg` / `dxf` / `pdf` / `xlsx`。不支持的扩展名不进入 `files[]`，只在 `not_checked` 说明。
- `checks[]` 是**全局检查**，当前为一条 `input.files`；逐文件检查在 `files[].checks[]`。每条都是 `{id, ok, severity, detail}`：`ok:true` 通过、`ok:false` 已知不合格、`ok:null` 未查成；`severity` 固定为 `error` 或 `warn`。`detail` 最多 400 字符，带相对路径与 `[检查 id]`，并给出实测/期望或不能判的原因。
- `counts`：`files = files.length`；`checked =` 全部检查中 `ok` 为显式布尔的条数；`failures =` `severity:"error"` 且 `ok:false` 的条数；`warnings =` `severity:"warn"` 且 `ok:false` 的条数；`unknown =` `ok:null` 的条数。**`checked + unknown` 恒等于全局 + 逐文件的全部检查条数**；`ok:true` 不计入任何失败计数，`ok:false + warn` 只计 `warnings`。
- **判决优先级 `unknown > fail > pass`**：任一 `ok:null` → `unknown`；否则有 error 级 `ok:false` 或非空 `missing` → `fail`；否则 `pass`。warn 不阻断。`ok === (verdict === "pass")` 恒成立。
- `not_checked` 是去重后的可读字符串原因列表（读图失败、PDF/XLSX 不完整、不支持扩展名、配对歧义、齿轮记录坏、`readback=false` 等）；任何 `ok:null` 都在 `detail` 留因，并不因 `not_checked` 含字面量而自动改判。
- `pairs[]` 只记录唯一配对 `{drawing, pdf, basis}`，`basis` 为 `same-stem` 或 `title`。同目录多候选/多图纸来源竞争/无标题证据而有歧义时**不放进 `pairs[]`**，对应图纸仍生成两行 `pair.*` 且为 `ok:null`，并写入 `not_checked`。
- `process?`：仅当至少一张图有**完整回读事实**、真实逐图记录且至少一个齿族 part（`gear`/`internalGear`/`rack`）的句柄在当前图纸存在时出现；值来自当前任务 `drawings.<图>.process` 快照与活动 `parts[]`（白名单 `value/source/mode/rootStyle`、`index/handles/type/process/source/mode/rootStyle/at/modeSource`），绝不读取任务级默认；只有带可输出白名单字段的 active 齿族 part 才进入 `parts[]`（不会输出空 `parts:[]`）。无记录/坏记录/仅历史句柄/回读不完整时整个键省略。
- `report?`：只有本次发生写盘（清单或 `out`）才出现。清单成功：`{kind:"manifest", ok:true, path:"交付/delivery.json", schema:2, verdict:<清单顶层>, readbackVerdict:<cad_deliver verdict>, generated, bytes, sha256}`；`out` 成功：`{kind:"out", ok:true, path:<out>, bytes, sha256}`；失败：`{kind:"manifest"|"out", ok:false, path, error}`。`bytes/sha256` 按落盘文件实际字节复算，`report` 本身不写进清单或 `out`。**`report.ok` 是写盘回执，不是内容判决**：写盘失败不改变 `ok/verdict/counts`，调用方要同时检查 `report.ok`。

### 逐文件检查与 24 项注册表

- DWG / DXF：固定 8 项 `drawing.*` + 4 项 `standard.*` + 6 项 `gear.*` = 18 项；同目录存在 PDF 候选时追加 2 项 `pair.*`（唯一配对则真判，歧义/未决则 `ok:null`），没有候选时不生成 `pair.*`。
- PDF：固定 2 项 `pdf.sheet`、`pdf.text`。XLSX：固定 1 项 `bom.rows`。全局：`input.files`。全套注册表共 **24** 个唯一 id（**15 error / 9 warn**）。

| 检查 id | 级别 | 通过 / 已知不合格 / 未查成的口径 |
|---|---|---|
| `drawing.dimensions` | error | Model + **全部纸布局**的主实体中至少 1 个 DIMENSION。只存在块定义内标注或全部已读空间无标注 → `false`；布局事实缺失/不完整 → `null`。 |
| `drawing.units` | error | `$INSUNITS` 为整数且 `≠ 0`；`=0` → `false`；缺失/非整数 → `null`。 |
| `drawing.sheets` | error | 至少一个布局（Model 或纸布局）有主实体；全空 → `false`；无布局事实 → `null`。块内实体不算布局内容。 |
| `drawing.scale` | error | 从 TEXT/MTEXT 与 INSERT 有效 ATTRIB 取比例。专用 `比例/SCALE` 属性必须是合法的正数 `N:M`，坏值/空值直接 `false`，不能被别处有效文字掩盖；文本支持自然连接词及尾随免责声明、独立 `N:M` 回退；无有效比例证据 → `false`，回读不足 → `null`。 |
| `drawing.titleblock` | warn | 优先 Model/纸布局 INSERT 的**标题名称类**有效属性；无合格属性时才做带结构证据的文字回退。普通文字/技术说明、仅 `DWGNO/MATERIAL/SCALE` 或 BOM/明细表块里的标题不算 → `false`。 |
| `drawing.fonts` | warn | 每个文字样式的**主字体与大字体**都解析成功，且至少一个中文能力样式（受支持的中文 TTF 或中文字体 SHX；拉丁 `gbenor.shx` 单独不算，未知大字库不证明）。缺任一字体或中文能力 → `false`；样式表为空/事实不足 → `null`。 |
| `drawing.lineweights` | warn | Model/纸布局及其已插入块内**有效可打印图元**解析出的正线宽去重后 ≥2 种。ByLayer/ByBlock 按层/容器解析，块内 0 层继承 INSERT 层；默认、显式 0、未使用图层、`plot=0` 层的线宽不计数。0/1 种 → `false`；层表/块上下文不足 → `null`。 |
| `drawing.dim_values` | error | 扫描 Model + 全部纸布局 + 全部非布局块定义（含匿名块）的直接 DIMENSION：显示值与 `Measurement`（按有效样式应用 DIMLFAC、DIMRND）相对误差 **≤0.2%（含等号）** 通过；超过 → `false` 并报位置、句柄、显示值/实测值/偏差。自动显示（原始空替代串、纯 `<>` 占位）仅在 `dimKind/flags` 可确定、Measurement 可得（线性还须样式可解析）时按自动值通过；自动显示的 `dimKind/flags` 缺失、空白/仅格式码抑制、非单个数值的复合文字、显式数值的角度/坐标、缺 Measurement/样式等不能判 → `null`。无标注时本项为 `true`（缺标注由 `drawing.dimensions` 报）。 |
| `pdf.sheet` | warn | 每页 `/MediaBox` 的短/长边都落在 **ISO 216 A0–A10 或 B0–B10** 的 ±2 mm（含等号）内；超差/非正尺寸 → `false`；缺/非有限 MediaBox → `null`。逐页检查；只看 MediaBox，不看 CropBox/内容框。 |
| `pdf.text` | error | **每一页**都有真实文字层（分析器统计 Tj/TJ 等文字显示算子）。某页 `textCount=0` 且内容流完整解码、分析完成、无未展开/未解析 Form XObject → `false`（空页、纯图像/矢量、SHX 轮廓出图属于此类）；流无法解码、使用了不支持的过滤器、或文字可能藏在未展开 Form XObject → `null`，不误报 error。 |
| `pair.sheet_match` | error | 唯一配对后，图纸**有图元的纸布局**页面设置 `CanonicalMediaName` 的物理尺寸 ↔ PDF 每页 MediaBox，**双向覆盖**（每页至少匹配一个图纸图幅，每个非空纸布局图幅至少被一页覆盖），±2 mm。非正尺寸或任一页不匹配/某图幅未被覆盖 → `false`；无带图元纸布局（纯模型/纸布局全空/Model 标签默认值不算）、任一非空纸布局 media 不可解析、任一 PDF 页 MediaBox 缺失/非有限、或 PDF 事实不完整 → `null`。 |
| `pair.title_match` | warn | 唯一配对后，`drawing.titleblock` 识别出的图名与 PDF **文件名去扩展名**或**完整书签**归一（去首尾空白、折叠空白、忽略大小写）后任一相等 → `true`；均不同或图纸完整但识别不到标题 → `false`（warn）；书签提取不完整/PDF 不完整且无文件名正证据 → `null`。 |
| `standard.material` | error | 在合格标题栏材料字段或技术要求段的「材料」锚点里实际出现的牌号，经规范/别名整值命中 `lib/standards.json` 的 **30** 条材料表 → `true`；有锚点但空值、表外、复合值/畸形 → `false`；整项没有指定 → `true`（未指定，不猜）；标准表不可用/回读不足 → `null`。 |
| `standard.fit` | error | 合格标题栏配合字段或技术要求段的配合标注：`H7/g6` 两半拆开分别按角色查 **40** 条孔/轴公差带表；两半都在表且角色正确 → `true`；缺一半、表外、角色反、畸形 → `false`；未指定 → `true`；事实/表不足 → `null`。`GB/T`、`M8/10`、`Ra3.2/6.3`、裸 `φ10/20` 不当配合。 |
| `standard.ra` | error | 合格标题栏粗糙度字段或技术要求段的 `Ra`/粗糙度锚点必须跟一个实际数值，且精确等于 **14** 个优先值（0.012、0.025、0.05、0.1、0.2、0.4、0.8、1.6、3.2、6.3、12.5、25、50、100）之一 → `true`；缺数字、非优先值、畸形小数 → `false`；未指定 → `true`；事实/表不足 → `null`。 |
| `standard.heat_treatment` | error | 合格标题栏热处理字段、技术要求段显式 `热处理…：` 或独立热处理声明，经规范/别名整值命中 **15** 条热处理表 → `true`；锚点空值、表外或复合无法匹配 → `false`；整项未指定/只是禁止或质量叙述 → `true`；事实/表不足 → `null`。 |
| `bom.rows` | error | 可读 XLSX 能识别到明细表表头且至少 1 行非空数据 → `true`；只有表头 0 行或无任何可识别明细表 → `false`；损坏/无法读取/任一分表不可读导致不能排除明细表 → `null`（真实加密 XLSX 未实测，读取失败同样归 `null`）。 |
| `input.files` | error | 扫描完整且至少发现 1 个受支持文件 → `true`；扫描完整但没有任何受支持文件（含空交付/只有 PNG 等）→ `false`；当前无任务、显式路径缺失、不可读、越界、符号链接或扫描超过 200 条目/4 层被截断 → `null`。 |
| `gear.process_match` | warn | v0.49.0：仅对记录工艺为 `machining` / `assembly` 的活跃 part 检查真齿廓。读取侧用独立 Math 公式（不 import 生成内核）从参数表 cells 取 `mn,z,x,β,hand（β>0）,αn`：`mt=mn/cosβ`、`αt=atan(tanαn/cosβ)`、`d=mt·z`、`da=d+2mn(1+x)`、`df=d−2mn(1.25−x)`、`tol=1e-9·max(1,da)`；多段线顶点数 **> 8z** 且所有顶点到顶点质心的半径都在 `[df/2−tol, da/2+tol]` → 冲突，`false`（warn）；没有多段线的 simplified → `true`。cutting/additive/reference 不触发；合法 mode-only → `true`。**缺 `x/β/hand(β>0)/αn`、值非法或多组不同参数（含同 m\|z 异几何）→ `null`，绝不按 x=0/β=0 放行**。 |
| `gear.contour_closed` | error | v0.49.0：适用 `cutting` / `additive` / `reference`（及 mode-only profile）。该 part handles 内必须**恰好一条闭合多段线**且去重顶点 ≥3（可带圆/线等辅助图元）→ `true`；0 条、多于 1 条、未闭合、闭合但顶点不足 → `false`；`machining`/`assembly`/simplified 不适用 → `true`；SPLINE/ELLIPSE/REGION/3DSOLID 等无法判闭合或 handles 缺失 → `null`。reference 的基圆 `CIRCLE` 不影响条数。 |
| `gear.params` | error | v0.49.0：原生 `ACAD_TABLE` 必须从真实回读 cells 读出核心字段 `mn,z,alpha_n,beta,x,da,d,df`；β>0 须合法 `hand`；β=0 直齿还须有限 `Wk` 与整数 `k`（斜齿 Wk/k 可选）；缺失/非法 → `false`（detail 列缺失字段）。按记录工艺义务：`machining`/`cutting`/mode-only 必须、`additive` 建议（缺表仍 true 但说明）、`assembly`/`reference` 可选（缺表 true），混合取并集并按所需表数量校验；无有效记录的老图至少一张合法表。遗留 TEXT/块必须解析出合法 `m>0`、`z` 整数——**heading-only 改为 error**。读表失败且无合法表补足 → `null`；无齿轮迹象且无读表失败/截断 → `true`；无齿轮迹象但存在任一 ACAD_TABLE 读失败/截断 → `null`（unknown，保守）；标题-only 原生表 → `false`（详见上节与 limits）。 |
| `gear.process_default` | warn | v0.49.0：活跃 part 任一 `source:"default"` → `false`；全部为 `user`/`task` 且无矛盾 → `true`；source 缺失/非法/字段类型错 → `null`；合法 mode-only 签名（process/null+source/null+modeSource explicit）→ `true`；无记录不猜、不适用。 |
| `gear.process_declared` | warn | v0.49.0：技术要求段声明的工艺（只收集同列续行）与活跃记录集合唯一且一致 → `true`；任一不一致 → `false`；多个不同声明/强工艺字段无法唯一映射/记录无工艺可比（如 mode-only 有声明）→ `null`；同图多齿轮多个不同真实工艺声明 → `null`（unknown，不折 pass）；无声明/无记录不适用 → `true`。 |
| `gear.process_unrecorded` | warn | 该图有有效活跃记录 → `true`；有齿轮迹象但无有效 `parts[]`（老图/手画、只有失效历史句柄）→ `false`（warn，不猜工艺）；记录结构损坏且有齿轮迹象 → `null`；无齿轮迹象 → `true`。高置信老图仅凭闭合、≥32 点、径向波动 3%–45%、≥6 个径向波峰的多段线给 warn 提示。 |

> 标准四项与齿轮六项都只在 DWG/DXF 回读事实完整时评估。**标准表缺失/损坏 → 四项 `standard.*` 全 `null`，不采用近似通过**；技术要求的 MTEXT `\P`/换行保留为段边界，孤立普通 TEXT 注记不作锚点。

### 半交付校验的数据源 `lib/standards.json`

`lib/standards.json`（schema `dsh-auto-cad-deliver-standards-1`）是判定事实源并随包发布：材料 **30**、孔/轴公差带 **40**（孔 20、轴 20）、Ra 优先值 **14**、热处理 **15**。它是常用值/牌号/工艺的**策展白名单**（逐表来源与逐条 `source` 可核对，例如 GB/T 699、GB/T 3077、GB/T 1800.2、GB/T 1031、GB/T 7232 等，不是相应标准的全表）；结构错误、条数不对、重复别名/键、缺来源都会使标准表不可用。

**只校验锚定字段中实际出现的值，不在全图做关键词正则扫描，也不凭空要求四项都填写**：整项未指定记 `true`（未指定）；锚点已出现但空值、表外、缺半/畸形记 `false`；不能读回/标准表坏记 `null`。材料/配合/Ra/热处理只在合格标题栏属性（或合格标题栏结构邻域内的文本字段）与「技术要求」段取词；标题栏结构邻域、自然条款的否定/后续加工/材料类别词边界等实现细节与已知接受边界见 [docs/limits.md](limits.md)。

### 齿轮记录合同（只读）

v0.49.0 起 `cad_part type:"gear"` 自己写入真实的 `tasks.<任务>.drawings.<图纸键>.parts[]` 记录、逐图摘要与（可选的）任务默认；v0.50.0 起同一合同扩至齿族三型（`gear`/`internalGear`/`rack`，见上文「齿轮」节与下文「内齿轮与齿条」节）。`cad_deliver` 按**当前任务该图纸自己的记录**判定：键按 `交付/` 内相对路径 → 任务相对路径 → basename → stem 顺序查找，DXF 可回退同 stem 的 `.dwg` 记录；活跃集规则为「至少一个几何句柄仍在图纸」且「不被较新齿族 part 的 `replaces` 指向」（D5 六项与 D6 共用；旧记录缺 `id`/`annotationHandles`/`paramsHash`/`modeSource` 仍兼容）。**不读任务级 `process` 默认值，改变任务默认不改变已画图的判定。** 无 `parts[]`/仅历史句柄不推断工艺；部分句柄失效只让依赖几何的行 `null`，不拿旧记录冒充当前。

`delivery.json.process` 的 D6 形状：单活跃且快照与 part 一致时条目顶层带 `value/source/mode/rootStyle` 摘要，同时始终带活跃 `parts[]`（v0.50.0 起每项含 `type`，形状为 `index/type/handles?/process?/source?/mode?/rootStyle?/at?/modeSource?`）；多件/无摘要/mode-only 只带 parts；mode-only part 只有 `modeSource:"explicit"` 而无 `process/source`；改任务默认不改历史交付。v0.48.0 只做只读侧的夹具（D5.5 13 条）现在仍作为回归输入冻结在 `scripts/fixtures/g5-d55/`（12 条原样 + `w6-machining-with-true-profile` 按 F-10 改判 `process_match:ok:null`，书面修订见任务清单）；真实生成→交付证据见 [docs/verification/v0490-gear-spur-helical.md](verification/v0490-gear-spur-helical.md)。**`cad_finalize` 的 13 项硬闸门未同步六项 `gear.*`**，仍只由 `cad_deliver`（及共用判决的 CLI）输出。

### 写盘、退出码与调用方式

| 调用形态 | 任务清单 `交付/delivery.json` | `out` 独立报告 | 返回 `report?` |
|---|---|---|---|
| 省略 `paths`、省略 `out`（默认全量，含 `readback:false`） | 原子写 schema 2（含 `readback`） | 不写 | 有 `manifest` 回执 |
| 任意调用带 `out` | **不改** | 原子写 | 有 `out` 回执 |
| 显式 `paths`、省略 `out` | **不改** | 不写 | 无 |

- 写清单/`out` 都用同目录临时文件 + rename 原子替换；写失败只清临时文件、保留旧文件，并把 `report.ok` 置 `false`。写目标拒绝越出当前任务、符号链接/目录目标、以及经 junction/大小写别名指向根清单的 `out`。`交付/` 是指向任务外目录的 junction 时清单/证据读取与写入都拒绝，不碰外部文件。
- CLI 与工具共用 `runCadDeliver` 与同一判决函数（`scripts/cad-deliver.mjs`，随包发布）：

```powershell
node scripts/cad-deliver.mjs --workspace "D:\项目" --require drawing,pdf
node scripts/cad-deliver.mjs --workspace "D:\项目" --paths "交付/装配图.dwg" --out "中间/回读.json"
node scripts/cad-deliver.mjs --workspace "D:\项目" --no-readback --require pdf --out "中间/pdf.json"
node scripts/cad-deliver.mjs --workspace "D:\项目" --args '{"require":["pdf"],"out":"中间/pdf.json","readback":false}'
```

- `--workspace <目录>`（默认当前目录，必须存在且为目录；当前任务从该工作区 `CAD输出/` 状态解析，不新建任务）；`--paths <rel>`（可重复）；`--require <类型>`（可重复或逗号分隔）；`--profile <名>`；`--out <rel.json>`；`--readback [true|false]` / `--no-readback`；`--args <JSON>` 或单个位置 JSON（只接受五个工具参数键，与逐项选项互斥）；`--help` 只能单独使用，打印纯文本用法并 exit 0（不是机器判决 JSON）。缺值、未知选项、重复标量、JSON 混用、非法工具参数一律 `INVALID_ARGUMENT` → 退出码 `2`，不启动第二套判决。
- 正常调用：**stdout 只输出一份机器可读 JSON**（与工具结果相同，含可选 `report`），诊断/写回执失败只走 stderr。参数或运行错误：stdout `{ok:false,error:{code,message}}`（`INVALID_ARGUMENT` 或 `CLI_ERROR`），stderr 同原因。入口用真实路径解析，经 junction/subst/相对路径调用也能正常执行。
- 退出码严格来自内容判决：**`0` = pass，`1` = fail，`2` = unknown；参数错误/无法形成判决也是 `2`**，没有第四种。`report.ok:false` 不改变内容判决，所以内容为 pass 但写盘失败时 CLI 仍退 `0`、stderr 报写失败；请同时看 `report.ok`。
- 任务清单 schema 2 的字段与包内嵌、旧 schema 1 兼容、损坏旧清单 `manifest.previous:unknown` 等口径见上一节「交付清单 `delivery.json` 与文件指纹」；`cad_package` / `cad_file export_pdf` 会重建无 `readback` 的清单，所以打包/出图后要重新跑 `cad_deliver` 才有新的内容判决。

## 齿轮：外啮合直齿 / 斜齿（`cad_part type:"gear"`）

v0.49.0 把齿轮升级为可交付的**外啮合直齿 / 斜齿**子系统：**先定工艺 → 按工艺选简化画法或真实渐开线齿廓 → 写原生参数表与技术要求 → 在任务状态里留逐图记录 → `cad_deliver` 的六项 `gear.*` 按真实记录与实际回读判定**。本节只讲 `type:"gear"` 的外啮合 2D 端视图（6–120 齿）；**v0.50.0 新增的直齿内齿轮 `type:"internalGear"` 与直齿条 `type:"rack"` 见下一节**。锥齿/蜗杆归 v1.1，面板交互归 v0.53.0。**不新增工具**：仍 39 个工具（core 17）、16 条面板路由、42 个 worker op；**`cad_finalize` 零改动**，六项齿轮检查只在 `cad_deliver`。完整边界见 [docs/limits.md](limits.md) 的 v0.49.0 段与 v0.50.0 段。

> **v0.50.0 H4 到期清理（Breaking）**：v0.49.0 的一版回退 `DSH_AUTO_CAD_GEAR_PROCESS=legacy` 及其旧简化齿轮路径已按约定期限删除，**没有新回退开关**。现在设置该变量（包括精确值 `legacy`）没有任何效果；无工艺信号仍按新规则 `[PROCESS_UNSPECIFIED]`，不会恢复旧梯形齿、隐式轴孔或无表无记录的行为。迁移见本节末尾「到期清理与迁移」及 [CHANGELOG.md](../CHANGELOG.md) 的 v0.50.0 段。

### 先问工艺：五族与默认画法

| `process` | 含义 | 默认 `mode` | 默认 `rootStyle` | 参数表义务 | 默认画法 |
|---|---|---|---|---|---|
| `machining` | 机加工 | `simplified` | `none` | 必须 | 三圆 + 中心线；显式 `mode:"profile"` 才画真实齿廓并告警 `[PROCESS_MODE_OVERRIDE]` |
| `cutting` | 切割 | `profile` | `fillet` | 必须 | 单条闭合真实齿廓；显式 `rootStyle:"none"` 告警 `[ROOT_STYLE_NONE]` |
| `additive` | 增材 / 3D 打印 | `profile` | `fillet` | 建议 | 真实齿廓；`table:false` 允许但告警 `[GEAR_TABLE_OMITTED]` |
| `assembly` | 装配 / 示意 | `simplified` | `none` | 可省 | 三圆 + 中心线；禁止真齿廓 |
| `reference` | 测绘 / 教学 | `profile` | `trochoid` | 可选 | 真实齿廓 + **始终画基圆**（`CENTER` 层，半径 `db/2`）；本版不画啮合线 |

五个值仅接受 `machining` / `cutting` / `additive` / `assembly` / `reference`（trim + 小写后校验）；`auto`、`laser`、空串、未知值一律在绘图前 `[INVALID_ARGUMENT] INVALID_PROCESS`，错误文案列出五个合法族。`mode` 只接受 `simplified` / `profile`，`rootStyle` 只接受 `none` / `fillet` / `trochoid`。

**工艺决策顺序**（`cad_part`，`type:'gear'`）：

1. **`defaultProcess:true`**：只在用户对「画什么工艺」明确说过「随便 / 你定 / 按默认」后由模型传入。解析为 `machining + simplified + none`，`source:"default"`、`inherited:false`；成功可带 `[PROCESS_DEFAULT_USED]`，交付的 `gear.process_default` 仍会 `warn:false`。它与任一 `process` / `mode` / `rootStyle` 同时出现 → `CONFLICTING_PROCESS_SIGNAL`；`defaultProcess:false` 等同没传。可配 `remember:true`，以后继承仍记 `source:"default"`。
2. **只显式传 `mode`（mode-only）**：显式画法优先且**不读取任务默认工艺**。本次 `process:null`、`source:null`、`modeSource:"explicit"`；`simplified` 默认 `rootStyle:"none"`（显式给 `fillet`/`trochoid` → `ROOT_STYLE_NOT_APPLICABLE`），`profile` 默认 `fillet`。mode-only 的 `table:false` 被拒 `TABLE_REQUIRED`，`remember:true` 被拒 `REMEMBER_REQUIRES_PROCESS`；逐图 `drawings.<key>.process` 快照省略，记录里不伪造工艺。mode-only 也可以配显式 `rootStyle`/`tablePosition` 等。
3. **显式 `process`**：`source:"user"`、`inherited:false`。省略 `mode`/`rootStyle` 按上表派生；显式 `process + mode` 而已省略 `rootStyle` 时，`rootStyle` 取该工艺默认（如 `machining + profile` → `none`、`reference + profile` → `trochoid`），并记 `rootStyleSource:"process-default"`。显式只覆盖本次，`remember:true` 才写回任务默认。
4. **任务默认**：`cad_workspace {action:"begin", task, process, processNote?}` 设置，或上一次带显式 `process`/`defaultProcess` 的 `remember:true` 写回。之后同任务不传工艺的齿轮继承：`inherited:true`；任务默认存的是用户来源时回显/记录 `source:"task"`，存的是默认来源时保持 `source:"default"`，并带 `setAt`。**换任务不继承**；改任务默不影响已画图的记录、摘要或交付。
5. **都没有 → `[PROCESS_UNSPECIFIED]`**：`error.code` 为该码、`error.details` 为结构化 payload（五个 `options`，每项含 `process/label/mode/rootStyle/effect`；保守 `fallback` 与 `nextStep`），message 以 `[PROCESS_UNSPECIFIED]` 开头并含该 payload 的 JSON。**工具绝不静默默认 machining**，也不因图上一张旧图或任务说明文本猜工艺。

> H4 后**不再有环境变量回退这一层**：不读取任何旧齿轮回退开关，设置它不会改变以上 1–5 步的判定；也不会因调用省略工艺而以外齿默认或旧梯形图兜底。

**`remember:true`** 需要显式 `process` 或 `defaultProcess:true`；只继承、mode-only、纯 `mode` 调用会 `REMEMBER_REQUIRES_PROCESS`。它只在整次生成（几何、注释、表、记录）全部成功后才和记录写在同一事务里；任何失败都不改任务默认。记住的 `process` 为 `{value, source:"user", setAt, note?}`，记住的 `defaultProcess` 为 `{value:"machining", source:"default", setAt}`。

**任务状态与回显**：`cad_workspace {action:"begin"}` 新增 `process`（五族，仅 `begin` 可传，其他 action 传即 `INVALID_ARGUMENT`）与 `processNote`（trim 后 1–200 字符，仅 `begin` 且有 `process` 时允许，否则 `PROCESS_NOTE_REQUIRES_PROCESS`；只是备注，不参与任何判定）。同任务 `begin` 不带 `process` 保留既有默认、备注与 `drawings`；显式新 `process` 不带 `processNote` 会清掉旧备注。`cad_status.workspace` 增 `process`（任务默认对象或 `null`，绝不显示假默认）与 `gearDrawings`（有至少一条 `gear` part 记录的图纸 key 数，不是本任务总图数）。`forget` 只清 `current`，不删任务默认或 drawings。另一窗口改了任务默认后，本窗口下一次继承调用采用新默认并在 `warnings` 给 `[PROCESS_CHANGED_ELSEWHERE]`（旧记录/历史不改）；删状态文件/换机器后重新 `[PROCESS_UNSPECIFIED]`。所有状态写共用 `workspace.lock`（`wx` 创建 + 5s stale 接管，接管用 `workspace.lock.reclaim` O_EXCL guard），按 task 键合并且原子替换。

### `cad_part` 顶层新参数

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `process` | enum 五族 | 无 | 显式工艺；非法/`auto` → `INVALID_PROCESS` |
| `mode` | `simplified` / `profile` | 由 `process` 派生；mode-only 时必须显式 | 显式画法优先 |
| `rootStyle` | `none` / `fillet` / `trochoid` | 由 `process`/`mode` 派生 | `simplified` 只接受 `none`；记录写**生效值**（`trochoid` 降级后写 `fillet`） |
| `remember` | boolean | `false` | 整次成功后与记录同事务写任务默认；需显式 `process` 或 `defaultProcess:true` |
| `defaultProcess` | boolean | `false` | 仅用户同意「随便/你定」后传 `true`；与 `process`/`mode`/`rootStyle` 互斥 |
| `redrawHandles` | string[]，1–500，去重后非空 | 无 | 显式重画目标句柄（见下）；不传 = 新建，绝不自动找旧齿轮重画 |

这些顶层参数**只接受齿轮族 `type:'gear' / 'internalGear' / 'rack'`**（v0.49.0 仅 `gear`，v0.50.0 起扩至三型）；其他零件类型传任一 → `[INVALID_ARGUMENT] GEAR_ONLY_ARGUMENT`。未知 `params` 键（包括把 `process`/`mode` 塞进 `params`）→ `UNKNOWN_GEAR_PARAM`。所有工艺、参数、冲突、表义务校验都在 `cad_draw`/备份/状态写**之前**完成。

### 齿轮 `params` 参数表

所有数字必须是有限 number（不做字符串隐式转换；`teeth`、`pointsPerFlank`、`mateTeeth` 必须为安全整数）。

| 字段 | 类型 | 默认 | 范围 / 格式 | 说明 |
|---|---|---|---|---|
| `module` | number | `2` | `0 < mn ≤ 10000` mm | **法向模数 mn**（直齿、斜齿都用它；不是 `mt`） |
| `teeth` | integer | `20` | 6–120 | 齿数 z；101–120 新路径正常画齿/出轮廓 |
| `pressureAngle` | number | `20` | 10–45° | **法向压力角 αn**；新路径真正参与齿形、表与 `meta.alphaT` |
| `profileShift` | number | `0` | `−1 ≤ x ≤ 1` | 变位系数，可正/零/负 |
| `helixAngle` | number | `0` | `0 ≤ β ≤ 45°` | 非负量值；负值 `INVALID_HELIX_ANGLE`；0 为直齿 |
| `hand` | `left` / `right` | 无 | `β>0` 必需，缺 → `HAND_REQUIRED`；`β=0` 必须省略，给 → `HAND_WITH_ZERO_HELIX` | 右旋 `right` = 内部 `signedHelixAngle:+β`，左旋 `left` = `−β`；直齿归一 `hand:"none"`、signed 0。左右旋单齿端面几何相同 |
| `accuracyGrade` | string | 无 | trim 后 1–40 字符，若给须匹配 `^(?:[1-9]|1[0-2])(?:-(?:[1-9]|1[0-2])){0,2}(?:\s+GB\/T\s*10095(?:\.\d)?)?$`（如 `8-8-7 GB/T 10095.1`） | **缺失不拒绝、不编造**：machining 只告警 `[ACCURACY_GRADE_MISSING]`，表省略 `grade` 行、技术要求不写精度；`gear.params` 不因用户未提供而判失败 |
| `pointsPerFlank` | integer | `8` | 4–16 | 仅 `profile` 影响顶点数；`simplified` 接受但忽略、不进 `paramsHash` |
| `table` | boolean | `true` | — | `machining`/`cutting`/mode-only 传 `false` → `TABLE_REQUIRED`；`additive` 可 `false` + `[GEAR_TABLE_OMITTED]`；`assembly`/`reference` 可 `false` 不告警 |
| `tablePosition` | number[2] 有限 | 自动右上方 | 仅 `table:true` 可给；`table:false` → `TABLE_DISABLED` | `[x,y]` 是**最终模型空间绝对坐标** mm（不再随 `position/rotation/scale` 变换）；实际写入位置回显 `meta.tablePositionUsed` |
| `mateTeeth` | integer | 无 | 6–120 | 仅决定表里是否写「配对齿数 z2」一行；缺则整行省略，不推算 |
| `centerDistance` | number | 无 | `> 0` mm | 仅决定表里是否写「中心距 a」一行；缺则整行省略，不推算 |
| `bore` | number | **无（无默认孔）** | `0 < bore < df` | 显式提供才画轴孔及派生轮毂/键槽；没有隐式 10 mm 孔，也没有恢复旧默认的开关，需要旧孔系时请显式传 `bore:10` |
| `hubDiameter` | number | `min(max(bore*1.8, d*0.35), df*0.95)`（仅 bore 时） | `bore < hub ≤ df` | 仅 `hubR>boreR+1 && hubR<rf` 才画轮毂圆；无 bore 时给 → `[BORE_PARAMS_IGNORED]` |
| `hubWidth` | number | `8`（仅显式提供时回显） | `> 0` mm | 端视图不画；**仅显式提供**时 `meta.hubWidth` 为归一值并恒告警 `[HUB_WIDTH_NOT_DRAWN]`；不传则 `meta.hubWidth:null` 且无该告警 |
| `keyway` | boolean | `true`（仅 bore 时有效） | — | 无 bore 时给 → `[BORE_PARAMS_IGNORED]` |
| `keywayWidth` | number | 旧表 `defaultKeywayWidth(bore)` | `> 0`，实际 clamp ≤ `0.7*bore` | 无 bore 时给 → `[BORE_PARAMS_IGNORED]` |
| `keywayDepth` | number | `keywayWidth*0.6` | `> 0`，clamp ≤ `(hubDiameter−bore)/2` | 被夹取时 `meta.keywayDepthClamped:true` + `[KEYWAY_DEPTH_CLAMPED]`；无 bore 时 `[BORE_PARAMS_IGNORED]` |
| `label` | boolean | `false` | — | `true` 画 TEXT `m=<mn> z=<z>`（斜齿追加 ` β=<β>° <右旋/左旋>`）；句柄入 `annotationHandles`，不入几何 `handles` |

只读派生量：`d, db, da, df, mt, alphaT, zv, sa, xMin, k, Wk, s`（不要作为入参传；未知键会被拒）。固定系数 `ha*=1, c*=0.25, ρ*=0.38`。

### 工艺 × 画法 × 齿根过渡矩阵（30 格）

省略 `mode`/`rootStyle` 时按工艺默认（上表）派生；显式值逐格校验。拒绝一律 `[INVALID_ARGUMENT] <子码>` 且零图元/零备份/零状态写。

| process | mode | `rootStyle:none` | `rootStyle:fillet` | `rootStyle:trochoid` |
|---|---|---|---|---|
| machining | simplified | 合法（默认） | 拒 `ROOT_STYLE_NOT_APPLICABLE` | 拒 `ROOT_STYLE_NOT_APPLICABLE` |
| machining | profile | 合法 + `PROCESS_MODE_OVERRIDE` | 合法 + `PROCESS_MODE_OVERRIDE` | 合法 + `PROCESS_MODE_OVERRIDE` |
| cutting | simplified | 拒 `PROCESS_MODE_INCOMPATIBLE` | 拒 `PROCESS_MODE_INCOMPATIBLE` | 拒 `PROCESS_MODE_INCOMPATIBLE` |
| cutting | profile | 合法 + `ROOT_STYLE_NONE` | 合法（默认） | 合法 |
| additive | simplified | 拒 `PROCESS_MODE_INCOMPATIBLE` | 拒 `PROCESS_MODE_INCOMPATIBLE` | 拒 `PROCESS_MODE_INCOMPATIBLE` |
| additive | profile | 合法 | 合法（默认） | 合法 |
| assembly | simplified | 合法（默认） | 拒 `ROOT_STYLE_NOT_APPLICABLE` | 拒 `ROOT_STYLE_NOT_APPLICABLE` |
| assembly | profile | 拒 `PROCESS_MODE_INCOMPATIBLE` | 拒 `PROCESS_MODE_INCOMPATIBLE` | 拒 `PROCESS_MODE_INCOMPATIBLE` |
| reference | simplified | 拒 `PROCESS_MODE_INCOMPATIBLE` | 拒 `PROCESS_MODE_INCOMPATIBLE` | 拒 `PROCESS_MODE_INCOMPATIBLE` |
| reference | profile | 合法 | 合法 | 合法（默认） |

特殊模式：`defaultProcess:true` 等价 machining 的 simplified/none，但**不**触发 `PROCESS_MODE_OVERRIDE`；mode-only `simplified` 只允许 `rootStyle` 省略或 `none`，mode-only `profile` 的 `none/fillet/trochoid` 都合法且不触发 `ROOT_STYLE_NONE` / `PROCESS_MODE_OVERRIDE`。

**告警码**（`warnings` 每条以 `[代码] ` 开头；`meta.warningCodes` 给代码数组）：`PROCESS_MODE_OVERRIDE`（仅 machining+profile）、`ROOT_STYLE_NONE`（仅 cutting+profile+none）、`TROCHOID_DEGRADED`、`UNDERCUT_RISK`、`TOOTH_TIP_THIN`、`ACCURACY_GRADE_MISSING`、`SPAN_NOT_AVAILABLE`、`GEAR_TABLE_OMITTED`、`HUB_WIDTH_NOT_DRAWN`、`BORE_PARAMS_IGNORED`、`KEYWAY_DEPTH_CLAMPED`、`TABLE_OUT_OF_FRAME_RISK`、`PROCESS_CHANGED_ELSEWHERE`、`PROCESS_DEFAULT_USED`。

**几何可行性**：任何 profile 的齿顶厚 `sa≤0` → `[INVALID_ARGUMENT] POINTED_TEETH`；additive profile `sa<0.25mn` → 拒绝 `TOOTH_TIP_TOO_THIN`；其他 profile `0<sa<0.25mn` → 告警 `[TOOTH_TIP_THIN]`；`simplified` 不做齿顶厚拒绝。根切风险告警 `[UNDERCUT_RISK]`（直齿/斜齿口径与 `xMin` 见 limits）。`trochoid` 的切点不收敛/落入根切支等 → 降级 `fillet`，`rootStyle` 记录生效值 `fillet`、`meta.rootStyleRequested:"trochoid"`、`meta.degradedFromTrochoid:true`、告警 `[TROCHOID_DEGRADED]`。个别 schema 合法但几何无可行过渡的参数，profile 由内核如实抛 `ROOT_TRANSITION_INFEASIBLE`（不造假轮廓）；simplified 仍可成功。

### 两种画法与图层

- **`simplified`**：齿顶圆（`OUTLINE`，粗实线 0.50）、分度圆（`CENTER`，细点画 0.25）、齿根圆（`THIN`，细实线 0.25），加两条 `CENTER` 中心线（伸出齿顶 `clamp(ra*0.06, 2, 6)` mm）。**不再画任何齿形线**，不再「三圆 + 假齿形」叠画。仅在显式 `bore` 时追加轴孔/轮毂/键槽的附加圆/线（`handles` 含这些圆线，但没有多段线）。不是真齿廓，`gear.contour_closed` 不适用。
- **`profile`**：由 `gearOutline` 产出的**一条**闭合 `LWPOLYLINE`（`OUTLINE`，`closed:true`，写图时去掉重复尾点）+ 分度圆（`CENTER`）+ 两条中心线；不再叠画单独的齿顶圆/齿根圆。`rootStyle` 决定齿廓到齿根圆的过渡（`none` 径向、`fillet` 圆弧、`trochoid` 展成包络）；降级时按生效 `fillet`。`bore` 的孔系是附加圆/线，不影响「恰一条轮廓多段线」。
- **`reference`**：只允许 `profile`；始终额外画基圆 `CIRCLE radius=db/2`、图层 `CENTER`（即使显式 `rootStyle` 为 `none`/`fillet` 也画）；`meta.referenceExtras={baseCircleDrawn:true, meshLineDrawn:false}`。**本版不画啮合线**（单齿轮没有权威啮合场，不捏造）。其他工艺、simplified、mode-only 不画基圆。
- 新路径的图元显式带 `linetype` 与 `lineweight`（OUTLINE/Continuous/50、CENTER/CENTER/25、THIN/Continuous/25），不依赖图层默认属性；真实回读会验证图层/线型/线宽/闭合。中心线、分度圆、轮廓、孔系等**几何**句柄进 `handles`；TEXT、TABLE、技术要求文字、label 等**注释**句柄进 `annotationHandles`；两者不相交。顶层 `handles` 仍为本次创建的全部句柄（兼容旧调用），另给 `geometryHandles`（= part.handles）与 `annotationHandles`。

### 原生参数表（AutoCAD `ACAD_TABLE`）与技术要求

`table` 默认 `true`：`machining` / `cutting` / mode-only **必须**生成；`additive` 建议（可关，告警）；`assembly` / `reference` 可选（可关，不告警）。只要生成表，一律写真实的原生 `ACAD_TABLE`（复用 worker 内部 `bom_table` op，不新增 op；`cad_part` 整次调用只做一次预写备份）：Model 空间、图层 `TEXT`、3 列、行高 8 mm；`row0=["齿轮参数表","",""]`、`row1=["参数","符号","数值"]`，数据行 `[中文名, ASCII 符号, 值]`。

| 顺序 | 中文名 | 符号键 | 值 | 出现条件 |
|---:|---|---|---|---|
| 1 | 法向模数 | `mn` | 十进制 | 总是 |
| 2 | 齿数 | `z` | 正整数 | 总是 |
| 3 | 法向压力角 | `alpha_n` | 度数值 | 总是 |
| 4 | 螺旋角 | `beta` | 度数值；直齿 `0` | 总是 |
| 5 | 旋向 | `hand` | `右旋` / `左旋` | 仅 `β>0` |
| 6 | 变位系数 | `x` | 带符号十进制，0 写 `0` | 总是 |
| 7 | 精度等级 | `grade` | 合法 accuracyGrade 文本 | 仅用户提供 |
| 8 | 齿顶圆直径 | `da` | 十进制 mm | 总是 |
| 9 | 分度圆直径 | `d` | 同上 | 总是 |
| 10 | 齿根圆直径 | `df` | 同上 | 总是 |
| 11 | 公法线长度 | `Wk` | 十进制 mm | 内核给出有限值时（直齿必出；斜齿本版不给 → 省略） |
| 12 | 跨齿数 | `k` | 正整数 | 与 `Wk` 同时 |
| 13 | 中心距 | `a` | 十进制 mm | 仅显式 `centerDistance` |
| 14 | 配对齿数 | `z2` | 正整数 | 仅显式 `mateTeeth` |

缺失的可选行**整行省略**，不写占位符，不推算。`tablePosition` 省略时表放在放置后齿轮几何外接框右上方（≥5 mm 间距；实际插入点见 `meta.tablePositionUsed`）；提供时是该绝对坐标。G5 起，若能识别标准 GB-A3 图框，落表后读真实表 bbox：越出内框或压标题栏时追加 `[TABLE_OUT_OF_FRAME_RISK]` 告警（不阻断、不自动挪表）；没有 A3 图框证据时不额外查询/不误报。技术要求/参数表/TEXT 都是 `annotationHandles`，不是几何。

**齿部技术要求**（两条独立 TEXT，唯一工艺词便于读取侧映射）：machining → 滚齿/机加工；cutting → 线切割；additive → 3D 打印/增材；assembly → 装配示意；reference → 测绘/教学；**mode-only 不写任何工艺词**。只有提供 `accuracyGrade` 时才把精度写进条款（如「齿部滚齿，精度 8-8-7 GB/T 10095.1」）；缺失不编造。同一图有两颗不同工艺的齿轮时，各自技术要求按列对齐写（读取侧只收集同列续行）；多工艺/多声明会让 `gear.process_declared` 保守 `unknown`。

### 写侧记录：`parts[]`、`paramsHash` 与 `replaces`

每次成功的齿轮生成（含重画）向当前任务状态 `tasks.<task>.drawings.<key>.parts[]` **只追加**一条 part 记录：

```jsonc
{
  "id": "gear-1765857900000-a1b2c3", "type": "gear",
  "handles": ["2A1", "..."],            // 仅几何；大写去重、非空；不含 TEXT/TABLE
  "annotationHandles": ["2B", "2C"],    // 表/技术要求/label；可为空数组；与 handles 不相交
  "paramsHash": "<64 位小写 hex SHA-256>",
  "process": "cutting",                  // mode-only 为 null
  "source": "user",                      // user|task|default；mode-only 为 null
  "mode": "profile", "rootStyle": "fillet",  // rootStyle 为生效值
  "modeSource": "process-default",      // explicit|process-default|mode-default
  "at": "2026-12-17T00:00:00.000Z",
  "replaces": "gear-旧id"                // 仅重画时存在
}
```

- **图纸 key**：目标图相对当前 taskDir 的 POSIX 路径、保留大小写、含 `交付/` 前缀（如 `交付/齿轮-001.dwg`）。只接受**已保存**且物理位于当前任务 `交付/` 内的 DWG/DXF（经 worker 取真实 FullName 校验，`realpathSync.native` 规范大小写）；未保存/任务外（含 `中间/`）/找不到稳定键 → 绘制前 `[GEAR_RECORD_TARGET_UNRESOLVED]`。重命名/另存后旧 key 记录留在旧图，新图无记录（不迁移、不猜）。
- **逐图摘要** `drawings.<key>.process`：仅当该图**当前活跃齿族 part（`gear`/`internalGear`/`rack`）恰 1 个且其 `process` 非 null** 时写 `{value, source, mode, rootStyle, at, partId}`；0 个、多个、唯一 part 是 mode-only 时省略该键。权威判定永远看 `parts[]` 每件自己的字段，摘要只是单件方便索引。
- **活跃 part 规则**（D5 六项与 D6 共用）：part 的 handles 至少一个仍在图纸中才算活跃；只有**较晚追加的齿族 part** 的 `replaces` 指向**更早的齿族 part** `id` 才使旧 part 视为已替代（即使同句柄仍在，例如 text-only 重画）；自引用、反向（低 index 指向高 index）、以及非齿族记录上的 `replaces` 都不退役任何齿族 part；无 `replaces` 的旧记录沿用 v0.48 兼容规则（旧记录缺 `id`/`annotationHandles`/`paramsHash`/`modeSource` 不算损坏）。v0.50.0 起三型可互相 `replaces`（规则细节见下文内齿/齿条节）。
- **`paramsHash`**：对固定键序的规范 JSON 做 UTF-8 SHA-256（小写 hex）：
  `{"v":1,"type":"gear","module":mn,"teeth":z,"pressureAngle":αn,"profileShift":x,"helixAngle":β,"hand":"none|right|left","mode":"simplified|profile","rootStyle":"生效值","pointsPerFlank":N}`；`pointsPerFlank` 仅 `profile` 含；数字 `-0→0`、非整数四舍五入到 12 位小数、整数原样。`accuracyGrade`、`table`、`tablePosition`、`bore/hub/keyway/label`、`process/source/at/id/replaces` **不入 hash**。两个冻结向量见 [口径冻结.md](../中间/v0.49.0-g0/口径冻结.md) F-07。
- **成功返回**：`ok:true` 时含 `process{value,source,mode,rootStyle,inherited,modeSource,rootStyleSource[,setAt]}`、顶层 `mode/rootStyle/paramsHash/partId/recorded:true/record{task,key,partId}`、`geometryHandles`、`annotationHandles`、`handles`（全部）、`meta`（`mt/alphaT/d/db/da/df/zv/sa/k/Wk/xMin/accuracyGrade/hand/signedHelixAngle/rootStyleRequested/degradedFromTrochoid/tableHandle/tablePositionUsed/referenceExtras/warningCodes` 等）与 `warnings`。失败不返回 `ok:true`，不写记录/默认。

### 显式重画 `redrawHandles`

传 `redrawHandles`（非空、去重后 1–500）即**显式重画**；必须同时给完整的期望齿轮参数与工艺（不继承旧参数）。不传永远不重画、不删旧图元。定位顺序：

1. 把输入归一为大写集合，在当前图纸的 `drawings.<key>.parts[]` 里找**活跃** part：与 `part.handles` 或 `part.handles ∪ part.annotationHandles` 集合相等即命中（多条取最新的活跃记录；需 `id` 非空）。命中时记录 `source:"parts"`、旧 `partId` 与旧元数据。
2. 未命中记录 → 按「上次 `cad_part` 返回的全部句柄」回退：先只读校验全部句柄在图纸中存在，才允许继续；`source:"returned-handles"`、`partId:null`、`from` 全 null，保守按几何可能变化处理（无 `replaces`）。
3. 空数组/不存在/部分失效/无法证明 → 拒绝 `REDRAW_UNAVAILABLE`（或 `INVALID_ARGUMENT`），零删除、零新建、零备份、零记录/默认改动；错误文案提示手动删除旧图元后重新 `cad_part`。

**影响面先算后动**：`typeChanged = old.type !== new.type`；`modeChanged = old.mode !== new.mode`；`rootStyleChanged = old.rootStyle !== new.rootStyle`；`geometryParamsChanged = !old.paramsHash || old.paramsHash !== new.paramsHash`；`referenceBaseCircleChanged`（P-50-001：仅 `gear`/`internalGear` 且 profile 在 `reference` 基圆态进/出时为 true）；`geometryChanged = typeChanged || modeChanged || rootStyleChanged || geometryParamsChanged || referenceBaseCircleChanged`；`processChanged = old.process !== new.process || old.source !== new.source`；`annotationsChanged` 恒为 `true`（记录不保存注释参数，一律保守重写注释）。成功返回 `redraw{requested:true,target{partId,handles,annotationHandles,source},from,to,impact,actions,geometryReused,result}`：

- **`text-only`**（`geometryChanged=false`）：不删不重建旧几何（`geometryReused:true`），新建新注释 → 事务提交新 part 记录（同 `handles`、新 `annotationHandles`/工艺/`paramsHash`/`at`、`replaces:旧 id`，可能同事务 `remember`）→ 提交成功后只删旧 `annotationHandles`。`actions:["update-annotations","append-record"]`。典型：`cutting→additive`（同 profile+fillet+参数）改增材声明；`machining→assembly`；只改 `accuracyGrade` 或 `tablePosition`。
- **`geometry-redrawn`**（`geometryChanged=true`）：完整新建几何+注释 → 事务提交新记录（`replaces` 旧 id）→ 成功后删旧 `handles ∪ annotationHandles`。`actions:["delete-old","redraw","append-record"]`。典型：`cutting→machining`（profile→simplified）、`cutting→reference`（默认/根式变化，或 P-50-001：进入/离开 reference 基圆态即使 rootStyle/hash 不变）、跨型更换、改任一几何参数/`pointsPerFlank`/`rootStyle`。
- **失败安全顺序**（G4.1–G4.3）：创建本题新件（首次 draw 时唯一一次预写备份）→ 新件全部成功 → 单一 `workspace.lock` 事务「追加新记录（可带 replaces）+ 同事务 remember」→ 提交成功后才删旧句柄。创建/表/提交失败：只清理本次新建件（不碰旧句柄），旧图/旧注释/旧记录/任务默认保持不变，不返回 `ok:true`。失败清理按可证性分级：worker 错误文本里的 TABLE handle 可精确补偿（`[TABLE_RESIDUE_COMPENSATED]`）；写前只读 Model 全量分页句柄快照 + 写后差集，只有在安全门全过（快照可用、写后查询成功、新增数 ≤ 本次尝试数、对象名多重集 ⊆ 期望）时才删除并标 `[RESIDUAL_COMPENSATED]`（错误对象带 `residualCompensated:true, residualPossible:false, residualCompensation:{stage,via,deletedHandles,diffHandles,objectNames}`）；不可证/并发歧义/查询失败只清可定位句柄并如实披露 `[RESIDUAL_POSSIBLE]` 与 `residualPossible:true`、`residualCompensation`、`residualCandidateHandles`（仅提示，不盲删）。
- **提交后删旧失败 `REDRAW_CLEANUP_FAILED`**：新记录已在事务中生效（包括可能的 remember 回写），此时删旧句柄失败/部分失败**不回滚、不返回 `ok:true`**，抛顶层 `Error.code='REDRAW_CLEANUP_FAILED'`，message 含 `[CLEANUP_FAILED]`、已提交 partId、replaces 与残留旧句柄；结构化字段 `redrawCommitted:true, redrawCommittedPartId, redrawResult, record, residualOldHandles, cleanupFailed, cleanupResidualHandles, cleanupError`。需要旧图仍可用时按返回的 `record` / 残留句柄人工处理。
- **text-only 与变换**：`position/rotation/scale` 不入 `paramsHash`，text-only 时调用方需自行保持与旧几何相同的变换（重画只换注释，不会移动已复用几何）。`annotationsChanged` 恒 `true` 属保守口径。

### 到期清理与迁移（v0.50.0 H4，Breaking；无一版回退）

**Breaking（按 v0.49.0 约定期限到期）**：v0.50.0 已全部移除 `DSH_AUTO_CAD_GEAR_PROCESS=legacy` 旧回退开关、旧梯形齿轮构建/分流及其专属告警。**没有新的回退开关，也没有续期版本。**

- 把该环境变量设为 `legacy`、`LEGACY` 或其他任何值都**不再有效果**：不会恢复旧梯形图，不会绕过任务默认/`PROCESS_UNSPECIFIED`，也不会改变显式新参数的结果。
- 未给 `process`/`mode`/`defaultProcess:true` 且任务无默认时，普通 `cad_part {type:"gear"}`（含 z=20、z=110 等）始终 `[PROCESS_UNSPECIFIED]`：零图元、零原生表、零技术要求、零 `parts[]` 记录、零任务默认；不会“用新参数兜底画一张旧图”。只有显式信号或任务默认才按新路径出图（真实渐开线/三圆、原生 `ACAD_TABLE`、技术要求、`parts[]`、重画与交付检查）。
- 若仍需旧路径，只能留在 v0.49.0；升级前必须按下方示例改造调用。旧隐式 10 mm 轴孔请显式传 `bore:10`；旧 z>100 只画圆、无表无记录的画法不再存在（新路径的 z=101–120 正常按合法工艺处理）。
- **老图不迁移、不猜工艺**：没有 `parts[]` 的旧图仍由 `cad_deliver` 按 `gear.process_unrecorded` 处理（warn），不自动补记录、不按几何或任务默认猜工艺，也不自动删改旧图元；缺表/缺字段按既有读取规则如实判错或未知。`cad_finalize` 的 13 项硬闸门不受影响。

新路径下的旧工业参数：`module/teeth/pressureAngle` 保留并语义升级（法向 mn/αn，z 6–120，αn 真正用于齿形）；`bore` 仅显式（不传就是实心圆盘，要轴孔请显式 `bore:10`）；`hubDiameter` 仅 bore 时按新 `df` 校验；`hubWidth` 仅显式提供时进 meta 并 `[HUB_WIDTH_NOT_DRAWN]`（不传为 null、无该告警）；无 bore 传 `keyway*` → 忽略并 `[BORE_PARAMS_IGNORED]`；`keywayDepth` 被夹 → `[KEYWAY_DEPTH_CLAMPED]`；`label` 默认 false，true 文本进 `annotationHandles`。

**迁移示例**：

```js
// 机加工零件图：默认 simplified（三圆+中心线）+ 原生参数表；要轴孔须显式 bore
cad_part { type: "gear", process: "machining",
           params: { module: 2, teeth: 20, accuracyGrade: "8-8-7 GB/T 10095.1", bore: 10 } }

// 线切割：默认 profile + fillet，真实渐开线单条闭合轮廓 + 表
cad_part { type: "gear", process: "cutting", params: { module: 2, teeth: 20, profileShift: 0.3 } }

// 斜齿：helixAngle 是量值 + hand 必填（β=15 → right/left）；不能给负 β
cad_part { type: "gear", process: "cutting",
           params: { module: 2, teeth: 20, helixAngle: 15, hand: "right", profileShift: 0.3 } }

// 只指定画法（不伪造工艺）：process 记 null，modeSource=explicit，不写图纸 process 摘要
cad_part { type: "gear", mode: "simplified", params: { module: 2, teeth: 20 } }

// 用户说过「随便/你定」后：source=default；可 remember 写任务默认，交付仍 warn gear.process_default
cad_part { type: "gear", defaultProcess: true, remember: true, params: { module: 2, teeth: 20 } }

// 任务默认：之后同任务不传工艺即继承（source=task）；换任务不继承
cad_workspace { action: "begin", task: "减速器-001", process: "cutting", processNote: "线切割，割缝 0.2" }

// 显式重画（cutting→additive 同派生为 text-only；省略的 rootStyle 按工艺默认）
cad_part { type: "gear", process: "additive", rootStyle: "fillet", redrawHandles: ["2A1","2A2","..."], params: {...} }
```

### `cad_deliver` 的六项 `gear.*` 在 v0.49.0 的变化

六项仍只由 `cad_deliver`（及共用判决的 CLI）输出，`cad_finalize` 的 13 项硬闸门与描述/schema 零改动。按**当前任务该图自己的记录**（活跃 `parts[]`，含 `replaces` 规则）与**本次真实回读**判定；不读任务默认、不从几何猜工艺；`unknown > fail > pass` 不变。上方的「逐文件检查与 24 项注册表」里 `gear.*` 行已按本版口径更新为：

- **`gear.process_match`**：仅对记录工艺为 `machining` / `assembly` 的活跃 part 检查是否夹带真齿廓。读取侧用**独立 Math 公式**（不 import 生成内核）从参数表实际 cells 取 `mn,z,x,β,hand（β>0）,αn`：`mt=mn/cosβ`、`αt=atan(tanαn/cosβ)`、`d=mt·z`、`da=d+2mn(1+x)`、`df=d−2mn(1.25−x)`、`tol=1e-9·max(1,da)`；多段线顶点数 `> 8z` 且**所有顶点**到顶点质心半径都在 `[df/2−tol, da/2+tol]` → `ok:false, severity:"warn"`。没有多段线的 simplified → `true`。缺 `x/β/hand（β>0）`/`αn`、值非法或存在多组不同参数（含同 `m|z` 异几何的完整表/legacy 标注）→ **`ok:null`（unknown）**，绝不按 x=0/β=0 放行。`cutting`/`additive`/`reference` 不触发；合法 mode-only 为 `true`。
- **`gear.contour_closed`**：覆盖 **`cutting` / `additive` / `reference`**（及 mode-only profile）。该 part 的 `handles` 内必须**恰好一条**闭合多段线且去重顶点 ≥3 → `true`；0 条/未闭合/多条/退化 → `false`（error）；自由曲线/区域/缺句柄/点不可读 → `null`。`machining`/`assembly` 与 simplified 不适用 → `true`；若 simplified 记录却含齿廓多段线，按读取侧不适用/保守判定如实处理，不静默当作闭合通过。reference 的基圆是 `CIRCLE`，不影响「一条多段线」。
- **`gear.params`**：原生 `ACAD_TABLE` 必须从**真实回读单元格**读出核心字段 `mn,z,alpha_n,beta,x,da,d,df`；`β>0` 还须合法 `hand`（右旋/左旋）；`β=0` 直齿还须有限 `Wk` 与整数 `k`；缺任一/非法 → `false` error（detail 列缺失字段）；`accuracyGrade` 可缺、若出现须合法；斜齿 `Wk/k` 不强制（出现须合法）。表义务按记录工艺：`machining`/`cutting`/mode-only 必须达到所需合法原生表数量（必需/不完整签名 part 数，混合取并集）；`additive` 缺表 → `true` 但 detail 说明建议未满足；`assembly`/`reference` 可省 → `true`；混合时存在必需表不足即错；无有效记录的老图仍至少一张合法表。遗留 TEXT/块只走旧兼容路径且必须解析出合法 `m>0`、`z` 正整数——**heading-only 标题不再算有效表，改判 error**。读表失败/不完整且无合法表补足 → `ok:null`；有可读非法表时按 error；原生路径存在时不用 legacy 表补数；有合法表 + 可读但字段非法的原生表 → error 从严；有合法表 + 读表失败/截断（不可读）且注解全可见 → pass 并注明坏表未采用；有合法表 + 未解析注解 → unknown。**读失败优先于不适用**：无任何齿轮迹象时若存在任一 `ACAD_TABLE` 读表失败（`readError`/`complete!==true`/`tableReadErrors`）或回读 `summary.truncated:true`，`gear.params=ok:null`（unknown；无法排除藏着一只看不出的齿轮表）而不是 `true`；只有无读失败且无齿轮迹象才 `true`。这会把带无关坏表/截断的非齿轮图保守拖成 unknown，是已接受边界。旧 worker 未上报 `tables` → `tablesReported:false`，按 v0.48 TEXT 路径结论，不伪称读到 0 张表。
- **`gear.process_default`**：活跃 part 任一 `source:"default"` → `false`（warn）；全部 `user`/`task` 且无矛盾 → `true`；source 缺失/非法/字段类型错 → `null`；合法 mode-only 签名（`process:null+source:null+modeSource:"explicit"`）→ `true`；缺记录不猜、不适用时 `true`。
- **`gear.process_declared`**：技术要求段的工艺声明与记录集合唯一一致 → `true`；任一不一致 → `false`（warn）；多个不同声明/强工艺字段无法唯一映射/记录无工艺可比 → `null`；**同图多个活跃齿轮且带多个不同真实工艺声明 → `null`（unknown，不折成 pass）**；无声明/无记录 → `true`。mode-only 的图上若另有工艺声明而记录无工艺可比 → `null`。
- **`gear.process_unrecorded`**：有有效活跃记录 → `true`；有齿轮迹象但无有效 `parts[]`（老图/手画/只有失效历史句柄）→ `false`（warn）；记录损坏且有齿轮迹象 → `null`；无齿轮迹象 → `true`。

**D6 `delivery.json.process`**：仅完整回读且存在有效活跃齿族 part（`gear`/`internalGear`/`rack`）时出现；每条 `parts[]` 含 `index/type/handles/process（若字符串）/source（若字符串）/mode/rootStyle/at/modeSource（若 explicit）`（v0.50.0 只增 `type`，其余旧字段形状/可选性不变）；单活跃且逐图快照与 part 一致时，条目顶层才带 `value/source/mode/rootStyle` 摘要；多件/无摘要/mode-only 不带顶层摘要（只列 parts）。`replaces` 不出现在 D6 parts 字段里（活跃判定已消化）。mode-only part 无 `process/source/value` 键。任务默认不进 delivery 的逐图字段；改任务默认不改历史交付。

### 常用错误码与失败语义

- 输入类：`error.code='INVALID_ARGUMENT'`，`error.reason` 为稳定子码（`INVALID_PROCESS`、`INVALID_MODE`、`INVALID_ROOT_STYLE`、`PROCESS_MODE_INCOMPATIBLE`、`ROOT_STYLE_NOT_APPLICABLE`、`CONFLICTING_PROCESS_SIGNAL`、`REMEMBER_REQUIRES_PROCESS`、`TABLE_REQUIRED`、`TABLE_DISABLED`、`HAND_REQUIRED`、`HAND_WITH_ZERO_HELIX`、`INVALID_HELIX_ANGLE`、`TOOTH_TIP_TOO_THIN`、`POINTED_TEETH`、`UNKNOWN_GEAR_PARAM`、`GEAR_ONLY_ARGUMENT`、`PROCESS_NOTE_REQUIRES_PROCESS`、`GEAR_ENTITY_LIMIT_EXCEEDED`、`PROFILE_VERTEX_LIMIT_EXCEEDED`、`ROOT_TRANSITION_INFEASIBLE` 等），message 以 `[INVALID_ARGUMENT] <子码>:` 开头。
- 目标/重画：`GEAR_RECORD_TARGET_UNRESOLVED`（未保存/不在当前任务 `交付/`，绘制前拒绝）、`REDRAW_UNAVAILABLE`、`REDRAW_CLEANUP_FAILED`（见上）。
- 运行时：`GEOMETRY_CREATE_FAILED`、`TABLE_CREATE_FAILED`、`WORKSPACE_STATE_BUSY`（锁被占用则整次失败、清理本次新建件，不写记录/默认）；错误对象可能带 `cleanupFailed/cleanupResidualHandles/cleanupError` 或上述补偿字段。失败不会返回 `ok:true`，也不会留下有效记录或改 remember。
- 数字/几何边界（点数、齿根可行性、斜齿 `Wk/k`、`xMin`、multi-gear `process_match` 等）见 [docs/limits.md](limits.md) v0.49.0 段；验收证据见 [docs/verification/v0490-gear-spur-helical.md](verification/v0490-gear-spur-helical.md)。

## 齿轮族（二）：内齿轮与齿条（`cad_part type:"internalGear" / "rack"`，v0.50.0）

v0.50.0 在**同一套五族工艺、原生参数表、逐图记录、显式重画和六项 `gear.*` 判定**上新增两个公开类型：**直齿内齿轮 `internalGear`**（2D 端视图）与**直齿条 `rack`**（2D 正视轮廓）。它们与旧 `gear` 是同族但**独立分型**：不会拿外齿公式/根切规则套内齿或齿条，也不自动降级成外齿。工具仍 **39**（core 17）/ 路由 **16** / worker op **42** / `cad_deliver` **24**（15 error + 9 warn）/ `cad_finalize` 13 项；`cad_finalize` 未同步六项齿轮检查，六项仍只在 `cad_deliver` 及共用判决的 CLI。**版本状态**：v0.50.0 源码功能与真机验收已完成，**发布状态以 [CHANGELOG.md](../CHANGELOG.md) 与 [README.md](../README.md) 的版本记录为准**；验收记录见 [docs/verification/v0500-gear-internal-rack.md](verification/v0500-gear-internal-rack.md)。

### 类型、顶层参数与工艺矩阵

- `type` 接受 `internalGear`、`rack`（大小写不敏感：输入 `internalgear` / `INTERNALGEAR` 会归一为规范 `internalGear`；记录、hash、返回与交付永远写规范驼峰，不写全小写）。`gear` 仍是外啮合直/斜齿，三者之间没有 `subtype/gearKind`，也不互为别名。
- 顶层 `process` / `mode` / `rootStyle` / `remember` / `defaultProcess` / `redrawHandles` 对三型齿轮族同样生效；非齿轮零件传任一 → `GEAR_ONLY_ARGUMENT`。决策顺序与旧 `gear` 相同：`defaultProcess:true` → 显式 `mode`（mode-only）→ 显式 `process` → 任务默认 → `[PROCESS_UNSPECIFIED]`；`remember` 仍只允许显式 `process`/`defaultProcess:true`，且仅整次成功才与记录同事务写回任务默认。**没有任何 legacy 回退开关**（见本节末「到期清理与迁移」）。
- 十种 `process × mode` 组合在两个新类型上的 60 格逐格结果（`none / fillet / trochoid` 三列；拒绝写子码，合法格若带告警一并标出）：

| process | mode | internalGear `none` / `fillet` / `trochoid` | rack `none` / `fillet` / `trochoid` |
|---|---|---|---|
| `machining` | `simplified` | 合法 / 拒 `ROOT_STYLE_NOT_APPLICABLE` / 同左 | 合法 / 拒 `ROOT_STYLE_NOT_APPLICABLE` / 同左 |
| `machining` | `profile` | 合法 + `PROCESS_MODE_OVERRIDE` / 合法 + 同告警 / 拒 `ROOT_STYLE_NOT_APPLICABLE` | 合法 + `PROCESS_MODE_OVERRIDE` / 拒 `ROOT_STYLE_NOT_APPLICABLE` / 拒 `ROOT_STYLE_NOT_APPLICABLE` |
| `cutting` | `simplified` | 拒 `PROCESS_MODE_INCOMPATIBLE`（三格同） | 同左 |
| `cutting` | `profile` | 合法 + `ROOT_STYLE_NONE` / 合法 / 拒 `ROOT_STYLE_NOT_APPLICABLE` | 合法（**不发** `ROOT_STYLE_NONE`） / 拒 `ROOT_STYLE_NOT_APPLICABLE` / 同左 |
| `additive` | `simplified` | 拒 `PROCESS_MODE_INCOMPATIBLE`（三格同） | 同左 |
| `additive` | `profile` | 合法 / 合法 / 拒 `ROOT_STYLE_NOT_APPLICABLE` | 合法 / 拒 `ROOT_STYLE_NOT_APPLICABLE` / 同左 |
| `assembly` | `simplified` | 合法 / 拒 `ROOT_STYLE_NOT_APPLICABLE` / 同左 | 同左 |
| `assembly` | `profile` | 拒 `PROCESS_MODE_INCOMPATIBLE`（三格同） | 同左 |
| `reference` | `simplified` | 拒 `PROCESS_MODE_INCOMPATIBLE`（三格同） | 同左 |
| `reference` | `profile` | 合法 / 合法 / 拒 `ROOT_STYLE_NOT_APPLICABLE` | 合法 / 拒 `ROOT_STYLE_NOT_APPLICABLE` / 同左 |

**默认派生**：`machining` → `simplified/none`；`cutting`/`additive` → `profile`，内齿 `rootStyle:fillet`、齿条恒 `none`；`assembly` → `simplified/none`；`reference` → `profile`，内齿默认 **`fillet`（不是外齿的 `trochoid`）**、齿条恒 `none`。`defaultProcess:true` 仍解析 `machining/simplified/none, source:"default"`。mode-only 不读任务默认、`process/source` 记 `null`、`modeSource:"explicit"`：`simplified` 只允许 `none`；内齿 `profile` 默认 `fillet`，可显式 `none`/`fillet`，`trochoid` 拒绝；齿条 `profile` 只接受 `none`。mode-only 不画基圆/啮合线，也不伪造工艺。

**关键区别**：内齿 `profile` 的 `rootStyle` 只允许 `none|fillet`（不实现摆线根过渡 `trochoid`，传即拒绝）；齿条**生效 `rootStyle` 恒为 `none`**，显式 `fillet`/`trochoid` 都拒绝，但**固定 `0.38m` 齿顶圆角属于齿顶几何，任何合法齿条 `profile` 都画**，不受 `rootStyle` 控制。因此齿条 `cutting+profile+none` 不发 `ROOT_STYLE_NONE`；内齿 `cutting+profile+none` 仍发。

### 参数表（`params`）

所有数字须为有限 number（不做字符串隐式转换；整数项须为安全整数）。**允许的键因型而异**：

**`internalGear`（直齿内齿轮）**

| 字段 | 类型 | 默认 | 范围 / 说明 |
|---|---|---|---|
| `module` | number | `2` | `0 < m ≤ 10000` mm；直齿轮模数（不是法向模数） |
| `teeth` | integer | `40` | `20–120`；还须通过几何可行域（齿顶过基圆、根槽未闭、非尖齿等） |
| `pressureAngle` | number | `20` | `10–45°`；直齿式 α（范围接受不等于每个组合几何可行） |
| `profileShift` | number | `0` | `−1 ≤ x ≤ 1`；正变位使内齿齿厚减薄、齿顶圆/齿根圆增大 |
| `accuracyGrade` | string | 无 | 可选，trim 后 1–40 字符，匹配 `^(?:[1-9]|1[0-2])(?:-(?:[1-9]|1[0-2])){0,2}(?:\s+GB\/T\s*10095(?:\.\d)?)?$`；新类型去掉首尾空白后**只允许普通空格**，嵌入 tab/CR/LF/NBSP 等 → `INVALID_ACCURACY_GRADE`（E-50-H2-01） |
| `pointsPerFlank` | integer | `8` | `4–16`；`profile` 时为每侧渐开线的等参数采样点数 P（含两端点）；`simplified` 接受但忽略、不入 hash |
| `table` | boolean | `true` | 义务见下；`table:false` 时不得给 `tablePosition`（`TABLE_DISABLED`） |
| `tablePosition` | number[2] | 自动 | 仅 `table:true` 可用；最终模型空间绝对坐标 mm，不随 `position/rotation/scale` 变换 |
| `centerDistance` | number | 无 | 可选 `a > 0` mm；只在显式提供时写表 `a`，不由几何反推 |
| `mateTeeth` | integer | 无 | 可选 `6–120`；只在显式提供时写表 `z2`，不由几何反推 |
| `label` | boolean | `false` | `true` 时在图形下方居中画 TEXT `m=<m> z=<z>`，只进 `annotationHandles` |

内齿禁止（已知齿轮键但不适用，**含 0/null/false 也拒绝**，`PARAM_NOT_APPLICABLE`）：`helixAngle`、`hand`、`bore`、`hubDiameter`、`hubWidth`、`keyway`、`keywayWidth`、`keywayDepth`。内齿没有轴孔/轮毂/键槽，也不做斜内齿；没有 `spiralAngle`/`gearType`/`subtype` 等别名。

**`rack`（直齿条，仅标准对称齿厚）**

| 字段 | 类型 | 默认 | 范围 / 说明 |
|---|---|---|---|
| `module` | number | `2` | `0 < m ≤ 10000` mm |
| `teeth` | integer | `10` | `1–100`；沿齿距方向的完整齿数 N，决定总宽 `W=Nπm` |
| `pressureAngle` | number | `20` | `10–29°`；决定直齿侧斜率与圆角切点（29° 是固定 `0.38m` 圆角可行的收紧上界） |
| `accuracyGrade` | string | 无 | 与内齿相同的精度格式与普通空格边界；缺失不编造 |
| `pointsPerFlank` | integer | `8` | `4–16`；`profile` 时为**每个 `0.38m` 齿顶圆角弧的等角细分数 P**（直齿侧不插点）；`simplified` 忽略、不入 hash |
| `table` | boolean | `true` | 义务与 `tablePosition`/`TABLE_DISABLED` 规则同上 |
| `tablePosition` | number[2] | 自动 | 同内齿 |
| `label` | boolean | `false` | 同内齿（下方居中 TEXT，仅注释） |

齿条禁止（**含 `profileShift:0`、`helixAngle:0`、`hand:null`**，`PARAM_NOT_APPLICABLE`）：`profileShift`、`helixAngle`、`hand`、`centerDistance`、`mateTeeth`、`bore`、`hubDiameter`、`hubWidth`、`keyway`、`keywayWidth`、`keywayDepth`。齿条没有变位/孔系/配对齿数/螺旋角；没有 `pointsPerArc`、`width`、`backHeight` 等输入别名。

**键归属与校验顺序**：拼错或不在允许集合里的键 → `UNKNOWN_GEAR_PARAM`；已知齿轮键但属于别型的键 → `PARAM_NOT_APPLICABLE`（未知键优先判定）。新类型在 `cad_part` 进入 worker/备份/状态写入**之前**完成键归属与（有显式信号时的）完整纯构建校验；继承任务默认的调用也会在解析后、首个 worker 写操作前完成同一校验，非法输入零图元/零备份/零状态变化。

### 内齿轮几何与出图

直齿内齿轮公式（α 为度数转弧度，`inv(a)=tan a−a`）：

```text
d = mz                 db = d cos α          rb = db/2
da = m(z − 2 + 2x)     （里侧齿顶圆）         ra = da/2      ha = (d − da)/2 = m(1 − x)
df = m(z + 2.5 + 2x)   （外侧齿根圆）         rf = df/2      hf = (df − d)/2 = m(1.25 + x)
ψ = (π/2 + 2x tan α)/z        s = m(π/2 − 2x tan α)        e = m(π/2 + 2x tan α)
αr = arccos(rb/r)             γ(r) = ψ + inv α − inv(αr)   （半径 r 处齿槽半角）
```

`s` 是分度圆齿厚、`e` 是齿槽宽（内齿的正负号与外齿相反）；`ψ` 是分度圆处**齿槽半角**。槽中心线在 `θk=2πk/z`，同槽两侧在 `θk±γ(r)`。**齿廓取齿槽侧**、整圈一条 **CCW 闭合**齿槽侧多段线：齿顶在里、槽底在外，尖端是齿、凹入是槽；切不可套外齿的齿顶/齿根位置或把齿与槽画反。`rootStyle:none` 直接由根/顶圆弧接渐开线侧壁；`rootStyle:fillet` 在每槽左右侧壁与外根圆相接处用 `ρ=0.38m` 圆角，取**槽内空腔支**（`σ=√((rf−ρ)²−rb²)`、`u0=ρ+σ`、`r0=√(rb²+u0²)`、`C=P0−ρn`，须 `θC>0` 且 `θC<γ(rf)`），否则 `ROOT_FILLET_INFEASIBLE`，不静默退化。

- **黄金例** `internalGear {m:3,z:40,α:20°,x:0}`：`d=120, da=114, df=127.5, db=112.7631144943, rb=56.3815572472, ra=57, rf=63.75, ha=3, hf=3.75, s=e=4.7123889804, sa=2.9005379157`；`ψ=2.25°, γ(ra)=3.0422054308°, γ(rf)=0.6897037791°`。**注意 `ha=3`（不是 `m(1−x)=3` 之外的旧示例笔误 2.25）**，`meta.ha/hf` 以公式为准（H0 示例已在 P-50-002 勘误）。
- **顶点数（含内核闭合尾点；写入 CAD 时去掉尾点并 `closed:true`）**：`none: V=1+z(2P+4)`，`fillet: V=1+z(2P+10)`，硬上限 `≤4000`，超限 `PROFILE_VERTEX_LIMIT_EXCEEDED`（不截断/不降采样）。例：z40 P8 → none 801 / fillet 1041（写图 800 / 1040）；z64 x0 fillet P8 → 1665（写图 1664）；z120 P10 fillet → 3601 可用，z120 P16 → 4321/5041 拒绝。每侧渐开线取 P 个等参数分点（含端点）、根弧/顶弧/圆角弧各固定 2 个内点（1/3、2/3）、左右镜像、z 槽旋转复制；顶点质心等于理论圆心。
- **可行性**：所有 mode 先验 `ra>rb`（否则 `INTERNAL_TIP_BELOW_BASE`）、`γ(rf)>0`（否则 `INTERNAL_ROOT_SPACE_CLOSED`）、齿顶半齿角 `π/z−γ(ra)>0` 且 `sa>0`（否则 `POINTED_TEETH`）；`profile` 时 `fillet` 还须空腔支有解。`additive` profile 要求 `sa≥0.25m`（否则 `TOOTH_TIP_TOO_THIN`）；其他 profile 若 `0<sa<0.25m` 告警 `[TOOTH_TIP_THIN]`；`simplified` 不做齿尖厚拒绝/告警。`rootStyle:fillet` 的可行正变位上限随 z 变化（如 α20、ρ=0.38m 时 z40 约 x≤0.17561、z50 约 ≤0.29025、z64 约 ≤0.43283）；`m2 z50 x0.3`/`m3 z40 x0.4` 只用于基本量或 `none`，默认 `fillet` 会报 `ROOT_FILLET_INFEASIBLE`。
- **`simplified` 图纸**：恰三圆 + 两条中心线，**无 polyline/无真实齿形**。里侧齿顶圆 `ra`：`OUTLINE/Continuous/50`（粗实线）；外侧齿根圆 `rf`：`THIN/Continuous/25`（细实线）；分度圆 `d/2`：`CENTER/CENTER/25`（细点画线）；两条过圆心、沿 x/y 的中心线：`CENTER/CENTER/25`，每侧臂长 `rf + clamp(0.06rf, 2, 6)` mm。例：黄金 40 齿 → `rf=63.75`、伸出 3.825、臂长 67.575。**`localBounds` 含中心线伸出**，黄金为 **135.15×135.15**（不是仅外径 127.5；P-50-002 勘误）。
- **`profile` 图纸**：恰一条闭合齿槽侧 `LWPOLYLINE`（`OUTLINE/Continuous/50`，`closed:true`，去尾重复点）+ 分度圆 `d`（`CENTER/CENTER/25`）+ 两条中心线；**不另画独立 `da`/`df` 圆**。根部圆角属于这唯一闭合轮廓，随轮廓为粗实线；`reference(profile)` 额外画基圆 `rb`（`CENTER/CENTER/25`），其他工艺/mode-only/simplified 不画基圆。**本版不画啮合线**；`referenceExtras={baseCircleDrawn:true|false, meshLineDrawn:false}`。`teethDrawn` 在 profile 为 `true`、simplified 为 `false`。

### 内齿范成干涉检查（替代外齿根切规则）

`internalGear` **不使用**外齿的 `xMin`/根切 `UNDERCUT_RISK` 规则，也不输出 `xMin` 作为放行依据。它在所有 mode（包括 `simplified`）与所有工艺下都计算**固定参考标准直齿插齿刀（`z0=20, x0=0`，齿顶高系数 1.0）的渐开线齿顶—齿根干涉风险**：

```text
inv(αw) = inv(α) + 2 tan α · (x − 0)/(z − 20)   （仅 z>20 可解；inv 单调增）
αa = arccos(db/da)          margin = 20/z − [1 − tan αa / tan αw]          τ = 1e−6
```

| 条件 | `meta.generationInterference.status` | 告警码（`warnings` 非空；不阻断出图/记录） |
|---|---|---|
| `margin > +τ` | `clear` | 无 |
| `margin < −τ` | `hit` | `GENERATION_INTERFERENCE` |
| `|margin| ≤ τ` | `critical` | `GENERATION_INTERFERENCE_CRITICAL` |
| z≤20（参考刀齿数不小于工件）、无逆解/非有限、齿顶不高于基圆等无法判定 | `unknown`（`reason` 说明原因） | `GENERATION_INTERFERENCE_UNKNOWN`，**绝不当 clear** |

`meta.generationInterference` 还含 `model:"fixed-standard-pinion-cutter-involute-v1"`、`scope:"involute-interference"`、`margin`、`tau:1e-6`、`cutterTeeth:20`、`cutterProfileShift:0`、`alphaWorkingDeg`、`alphaTipDeg`（可解时）；`meta.referenceCutter={teeth:20,profileShift:0}`。黄金样例：`m3 z40 x0` → **hit**，`margin=−0.0919456367287208`（αw=20°、αa=8.4477958115°）；`m3 z64 x0` → **clear**（+0.0010192539）；`m3 z40 x0.4` → **clear**（+0.0524463940，须 `rootStyle:none`）；临界输入 `m3 z40 x0.202562495818...` → **critical**（|margin|≤1e-6）；产品可构造的 unknown 例：`z20 x0.4 none`（`cutter-teeth-not-less`）、`z21 α30 x−0.4 none`（`inverse-involute-unavailable`），均只告警不阻断。

> **边界**：这只是参考刀模型下的风险筛查，不等同于任意真实插齿刀/修形/机床的加工安全保证，也不参与六项 `gear.*` 的 pass/fail；命中/临界/未知不应被表述为「无干涉」。详见 [docs/limits.md](limits.md)。

### 齿条几何与出图

局部坐标原点在**分度线（基准线）中点**，x 沿齿距方向，y 向上为齿顶。齿条是**压力角 α 的直齿廓**，齿侧为直线（相对 y 轴横向变化率 `|du/dy|=tanα`），**不是渐开线/圆弧近似，不调用渐开线内核**；固定 `0.38m` 齿顶圆角与直侧/齿顶线相切。

```text
p = πm        W = Nπm        s = e = p/2 = πm/2        ha = m        hf = 1.25m
ρ = 0.38m     backHeight = m（固定绘图齿背厚，不开放输入）        H = ha+hf+backHeight = 3.25m
yBottom = −2.25m        δ = ρ(1 − sin α)/cos α        u_tip0 = m(π/4 − tan α)        u_flat = u_tip0 − δ        sa = 2 u_flat
```

- **黄金例** `rack {m:2,z:10,α:20°}`：`p=6.2831853072, W=62.8318530718, H=6.5, yBottom=−4.5, s=e=π=3.1415926536, ha=2, hf=2.5, ρ=0.76, u_tip0=0.8428558583, δ=0.5321577290, u_flat=0.3106981292, sa=0.6213962584`。**齿距 `p`、齿厚 `s`、齿槽宽 `e` 是独立的三组验收量**，不能只测其中两组。
- **齿顶圆角**：每个齿的左右两个齿顶角各用 `ρ=0.38m` 凸圆角；每弧按 `pointsPerFlank` 段等角采样（含端点），直侧不插点。`profile` 的 `u_flat>0` 且不能用数值退化顶平；否则 `TIP_FILLET_INFEASIBLE`。`additive` profile 要求 `sa≥0.25m`（否则 `TOOTH_TIP_TOO_THIN`）；其他 profile `0<sa<0.25m` 告警 `[TOOTH_TIP_THIN]`（如 `m2 z10 α25°`：`sa≈0.308015<0.5` → 非 additive 告警、additive 拒绝）；`simplified` 不做齿顶厚拒绝/告警。α=29° 可行；α 超出 `10–29°` → `INVALID_PRESSURE_ANGLE`。
- **闭合轮廓顶点数（含尾点）**：`V=5+z(2P+4)`（去尾写图少 1）。例：`z10 P8 → 205`（写图 204）；`z1 P4 → 17`（16）；`z100 P16 → 3605`（3604）均 ≤4000；超限防御为 `PROFILE_VERTEX_LIMIT_EXCEEDED`。单条 **CCW** 闭合轮廓由齿背底边、左右边界、根线、直齿侧、圆角弧、齿顶平台构成，无自交/无零长。
- **`simplified` 图纸**：恰 **6 条 LINE**（无 polyline/圆/真实齿形）——外框 4 条 `OUTLINE/Continuous/50`（顶 `y=+ha`、底 `y=yBottom`、左右边 `x=±W/2`）；齿根线 `y=−hf` 为 `THIN/Continuous/25`；分度/基准线 `y=0` 为 `CENTER/CENTER/25`，两端各伸出 `ext=clamp(0.02W,2,6)`。`localBounds` 按这些几何实体求包围盒（含伸出线）。
- **`profile` 图纸**：恰一条闭合直齿廓 `LWPOLYLINE`（`OUTLINE/Continuous/50`）+ 分度/基准线 `y=0`（`CENTER/CENTER/25`，`ext=clamp(0.02W,2,6)`）；不另画独立根线/外框。`reference(profile)` 几何与 profile 相同：**无基圆、无啮合线**，`referenceExtras={baseCircleDrawn:false,meshLineDrawn:false}`。`teethDrawn` 在 profile 为 true、simplified 为 false。

### 原生参数表、技术要求与层边界

两型都复用已有原生 `ACAD_TABLE`（`bom_table`，不新增 op）：Model 空间、图层 `TEXT`、3 列、行高 8；`row0=[标题,"",""]`、`row1=["参数","符号","数值"]`，数据行 `[中文名, ASCII 符号, 纯文本值]`。`tablePosition` 省略时表放**放置后全部几何句柄** bbox 右上方 `[maxX+5,maxY]`；显式提供时直接用该绝对坐标。能识别 GB-A3 内框时，落表后 bbox 越框/压标题栏仍追加 `[TABLE_OUT_OF_FRAME_RISK]`（不阻断、不自动挪）。原生表句柄只进 `annotationHandles`。

**内齿轮参数表**（标题 `内齿轮参数表`）行序：

| 顺序 | 中文名 | 符号 | 值 / 格式 | 出现条件 |
|---:|---|---|---|---|
| 2 | 模数 | `m` | 精确普通十进制 | 总是（必填） |
| 3 | 齿数 | `z` | 正整数 | 总是（必填） |
| 4 | 压力角 | `alpha` | 普通十进制，度 | 总是（必填） |
| 5 | 变位系数 | `x` | 普通十进制，0 写 `0` | 总是（必填） |
| 6 | 精度等级 | `grade` | `accuracyGrade` 原文 | 仅提供时；缺失整行省略 |
| 7 | 齿顶圆直径 | `da` | 4 位小数、去尾零 | 总是（必填） |
| 8 | 分度圆直径 | `d` | 4 位小数、去尾零 | 总是（必填） |
| 9 | 齿根圆直径 | `df` | 4 位小数、去尾零 | 总是（必填） |
| 10 | 中心距 | `a` | 普通十进制 | 仅显式 `centerDistance` |
| 11 | 配对齿数 | `z2` | 正整数 | 仅显式 `mateTeeth` |

**齿条参数表**（标题 `齿条参数表`）行序：`m` 模数、`z` 齿数、`alpha` 压力角、可选 `grade` 精度等级（在 alpha 后）、`p` 齿距、`s` 齿厚、`e` 齿槽宽、`ha` 齿顶高、`hf` 齿根高。必填 `m,z,alpha,p,s,e,ha,hf`；`p/s/e/ha/hf` 显示 6 位小数、四舍五入去尾零（m2 → `p=6.283185, s=e=3.141593, ha=2, hf=2.5`）。**永不出现** `x,beta,hand,Wk,k,a,z2`；`rho`、基准线、`sa` 不入表。

**表义务**：`machining` / `cutting` / mode-only 必须（`table:false` → `TABLE_REQUIRED`）；`additive` 建议（可 `false` 并告警 `[GEAR_TABLE_OMITTED]`）；`assembly`/`reference` 可选（可 `false` 不告警）。`machining` 缺 `accuracyGrade` 只告警 `[ACCURACY_GRADE_MISSING]`、不编造行/文字，不是拒绝条件。已提供的表总须按型严格校验。

**技术要求**：两条独立 TEXT（`技术要求` + 一条条款），Layer `TEXT`、`Continuous/25`，位于几何下方，只进 `annotationHandles`。冻结逐型/逐工艺文案：

| 工艺 | `internalGear` 条款 | `rack` 条款 |
|---|---|---|
| `machining` | `1. 内齿轮，齿部插齿。`；提供 grade 时为 `1. 内齿轮，齿部插齿，精度 <grade>。` | `1. 齿条，齿部铣齿。`；提供 grade 时为 `1. 齿条，齿部铣齿，精度 <grade>。` |
| `cutting` | `1. 内齿轮，齿部线切割。` | `1. 齿条，齿部线切割。` |
| `additive` | `1. 内齿轮，齿部采用增材制造（3D打印）。` | `1. 齿条，齿部采用增材制造（3D打印）。` |
| `assembly` | `1. 内齿轮，装配示意。` | `1. 齿条，装配示意。` |
| `reference` | `1. 内齿轮，测绘/教学。` | `1. 齿条，测绘/教学。` |
| mode-only（process=null） | `1. 内齿轮；未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。` | `1. 齿条；未注公差按 GB/T 1804-m；去除毛刺，锐边倒钝。` |

只有 `machining` 会把 `accuracyGrade` 写进技术要求；其他工艺即使表中有 `grade` 行，条款也不追加精度。mode-only 条款不含工艺触发词；读取侧按齿型名 + 工艺词（插齿/铣齿归 machining）识别，不把 grade 数字当工艺。`label:true` 额外在图形下方居中写 `m=<m> z=<z>`，也只入注释。

### 写侧记录、`paramsHash` 与显式重画

两型与旧 `gear` 共用成功返回/记录流水线：`ok:true` 返回 `type`（规范值）、`partId`、`recorded:true`、`record`、`paramsHash`、`process{value,source,mode,rootStyle,inherited,modeSource,rootStyleSource}`、`mode`、`rootStyle`、`handles`（全部=几何∪注释）、`geometryHandles`（=part.handles）、`annotationHandles`、`meta`、`localBounds`、`backup`、`warnings?`、可选 `redraw`。`parts[]` append-only，每条记录 `{id,type,handles,annotationHandles,paramsHash,process,source,mode,rootStyle,modeSource,at,replaces?}`：`type` 为 `internalGear`/`rack`（或旧 `gear`）；`handles` 只含几何（内齿：三圆+中心线或轮廓+分度圆+中心线+reference基圆；齿条：simplified 六线或轮廓+分度线）；`annotationHandles` 只含 TABLE、两条技术要求 TEXT、可选 label；两集合互斥，顶层 `handles` 为并集。逐图 `drawings.<key>.process` 摘要只在**恰一个活跃齿族 part 且 process 非 null** 时写；多件/混合型/唯一 mode-only 省略。`cad_status.workspace.gearDrawings` 统计含任一齿族记录（含被替代历史）的图纸数。

**`paramsHash`（小写 hex SHA-256 over UTF-8 无空格固定键序规范 JSON，`v:1`）**：

```text
internalGear profile    : {"v":1,"type":"internalGear","module":m,"teeth":z,"pressureAngle":α,"profileShift":x,"mode":"profile","rootStyle":"none|fillet","pointsPerFlank":n}
internalGear simplified : {"v":1,"type":"internalGear","module":m,"teeth":z,"pressureAngle":α,"profileShift":x,"mode":"simplified","rootStyle":"none"}
rack profile            : {"v":1,"type":"rack","module":m,"teeth":N,"pressureAngle":α,"mode":"profile","rootStyle":"none","pointsPerFlank":n}
rack simplified         : {"v":1,"type":"rack","module":m,"teeth":N,"pressureAngle":α,"mode":"simplified","rootStyle":"none"}
```

数字规范化 `-0→0`、整数原样、非整数按既有规则舍入到 12 位；`rootStyle` 写生效值。`process/source/modeSource`、`accuracyGrade`、`table/tablePosition`、`centerDistance/mateTeeth`、`label`、`position/rotation/scale`、`id/replaces/at`、告警、全部派生量都**不入 hash**；`pointsPerFlank` 只在 profile 入；改 type/几何/mode/生效 rootStyle/profile P 必变。旧 `gear` 规范、hash 与 G-OLD 向量不变；新五条冻结向量（I-1/I-2/I-3/R-1/R-2）见 H0 schema 冻结。

**显式重画 `redrawHandles`**：三步定位、失败安全顺序、补偿与 `REDRAW_CLEANUP_FAILED` 语义沿用旧 `gear`（同活跃 part 的几何或几何∪注释全集匹配 → 全句柄存在回退 → 否则 `REDRAW_UNAVAILABLE` 零改动）。三型 `parts[]` 共用活跃集：只有**较晚追加的齿族 part** 的 `replaces` 指向**更早的齿族 part** id 才使旧件退役（自引用/反向/非齿族不退役）。**允许跨型重画**（`gear ↔ internalGear ↔ rack`）但一律 `geometry-redrawn`、`impact.typeChanged=true`、`from.to` 各只增 `type`。影响面：

- `typeChanged`、`modeChanged`、`rootStyleChanged`、`geometryParamsChanged = 旧 paramsHash 缺失或不等` 任一为真 → `geometry-redrawn`（建全新几何+注释 → 提交带 `replaces` 的新记录 → 成功后删旧全套）。
- `processChanged`（process 或 source 变化）与 `annotationsChanged` 恒保守为 true；`text-only` 仅在 `geometryChanged=false`（同型、同生效 mode/rootStyle/hash，且未触发 reference 基圆变化）时发生：复用旧几何、重建注释/表、提交新记录（同几何 handles、新 `annotationHandles`/process/hash/`replaces`）、成功后才删旧注释。例：内齿/齿条 `cutting→additive`（同 profile/rootStyle）、`machining→assembly`、仅改 grade/tablePosition/label。
- **P-50-001**：`gear`/`internalGear` 的 profile **进入或离开 `reference`**（实际基圆 rb 增删）时即使 type/mode/rootStyle/hash 全同也强制 `geometry-redrawn`；`paramsHash` 仍不含 process，公开 `impact` 不新增字段；`rack` 无基圆不受影响。
- **text-only 与变换**：`position/rotation/scale` 不入 hash，调用方须自行保持与旧几何相同的变换；`annotationsChanged` 恒 true。写侧失败清理只处理本次新件，旧图/旧记录/任务默认不变；提交后删旧失败抛 `REDRAW_CLEANUP_FAILED` 并披露已提交 partId/记录，不返回 `ok:true`。

### `cad_deliver` 六项 `gear.*` 对新齿型的判定

六项 ID/severity/24 项总数/聚合优先级/CLI 退出码不变；`cad_deliver` 只读取证，读侧新增 `lib/gear-read-typed.js` 为**零 import** 独立模块（不 import 写侧内核/hash/record），公式独立重算。`unknown(ok:null) > fail(error:false) > warn(false) > pass`；unknown 不折 pass，并把每个 unknown `gear.*` 的原因写入 `not_checked`。读取无 AutoCAD 或回读不完整（`drawing.complete!==true`）→六项 unknown，不缓存 pass。

- **`gear.process_match`（warn）**：只检查活跃记录为 `machining`/`assembly` 的齿族 part 是否夹带真齿廓；`cutting/additive/reference` 不告警，合法 mode-only 不适用 `true`。新类型绝不套外齿 `>8z`/半径带/`df−da` 判据：
  - **内齿真齿槽侧**：从唯一合法同型参数集取 m,z,α,x；对每条 polyline（闭合/开均候选）取有效顶点质心 C，要求顶点数 `≥2z+4`、`r_i∈[ra−tol,rf+tol]`（`tol=1e-9·max(1,df)`）、`max r−min r≥0.5·depth`、按循环点序至少有 z 个显著峰与 z 个显著谷（显著度≥0.25·depth，同半径平台先合并）。再用全局相位 `θ0` 与 `γ(r)` 匹配槽两侧渐开线：`none` 检查全内区 `ra+tol<r<rf−tol`，要求有效顶点 ≥`max(4,2z)`、匹配率 ≥95%、左右两侧符号均出现；`fillet` 先独立算空腔支 `r0/θC`，内区检查渐开线，外区 `r0+radTol<r<rf−tol` 必须**正向**有不少于 `4z` 个圆角顶点、其中 ≥95% 到理论 `ρ=0.38m` 圆角圆（圆心模 `rf−ρ`、相位 `θ0+kh±θC`）的距离误差 ≤`radTol=1e-6·max(1,rf)`。分支只看几何和参数、不信任记录的 `rootStyle`；`none` 或 `fillet` 命中都认作真齿廓。
  - **齿条真直齿廓**：从唯一合法同型参数集取 m,z,α；点集最小外接矩形两边**无序**匹配 `{W=zπm, H=3.25m}`（`tol=1e-6·max(1,W,H)`；N=1 时 W<H，必须用 z 个齿顶平台确定齿距轴，不能硬取长边）；沿齿距轴/齿高轴检查：恰 z 个齿顶平台（每段≥2 个不同顶点）、齿高为 m 处的根线顶点 ≥2z、满足纵向跨度与 α 斜率（`| |Δu|/|Δv| − tanα |≤1e-3`）的长直齿侧边 ≥2z、恰 2z 个齿顶平台端点由远离平台的相邻两点定圆且半径 `ρ=0.38m`（`radTol=max(1e-4,1e-3·ρ)`）；任一 polyline 命中即真齿廓。
  - **无 polyline**：内齿 `handles` 内 LINE/ARC 数 `>8` → unknown（疑似炸开）；齿条 `>2z+4`（无唯一 z 时 `>6`）→ unknown。有 polyline 但同型唯一合法参数集缺/非法/多组、点不可读、含自由曲线/区域或判定异常 → unknown；unknown 优先于违规。真正合法 simplified（内齿 3 圆+2 线、齿条 6 LINE）→ true。
- **`gear.contour_closed`（error）**：适用活跃 `mode:profile` 且工艺为 `cutting`/`additive`/`reference` 或合法 mode-only profile。先过结构门：`handles` 内恰一条 `LWPOLYLINE/POLYLINE`、`closed:true`、顶点有限可读、去重顶点 ≥3；再追加同型真形门（同上）与**记录一致**：内齿记录 `rootStyle` 必须是 `none|fillet` 且落入实测 `matchedBranches`（记录 fillet 但实测只有 none → error；记录 none 而实测带圆角 fillet → error）；齿条记录 `rootStyle` 必须为 `none` 并通过齿条特征门。只有结构+真形+声明分支全部匹配才 `true`；参数证据缺/非法/多组/读表失败→unknown；假三角/无齿矩形/错型齿廓/错分支/开口/多轮廓/退化→error。`machining`/`assembly` 的 profile 不适用（按 `process_match` 查）；合法 mode-only simplified 无 polyline→true，却塞入 polyline→error。旧 `gear` 不加 typed 真形门。
- **`gear.params`（error）**：先按原生表标题分型（`内齿轮参数表` 优先于通用 `齿轮参数表`；`齿条参数表` 独立），新增类型**只认真实 `cells[r][2]`**，标题/句柄/TEXT/块/label 不补字段；旧 `gear` 的原生+TEXT/块兼容保持。内齿必填 `m,z,alpha,x,da,d,df`；可选 `grade,a,z2` 出现即验；禁用 `beta,hand,Wk,k` 以及别型专用符号（如 `mn,alpha_n,p,s,e,ha,hf`，出现即 invalid）。齿条必填 `m,z,alpha,p,s,e,ha,hf`；可选 `grade`；禁用 `x,beta,hand,Wk,k,a,z2` 以及别型专用符号（如 `mn,alpha_n,da,d,df`；未知说明行如 `b/rho` 忽略）。重复同值去重、冲突/非法→invalid；**读侧值域按冻结读侧口径**：`m>0`（不加写侧 `≤10000` 上限）、内齿 `z` 整数 20–120、`α` 10–45°、`x` ∈[−1,1]、`da/d/df` 正有限，齿条 `z` 整数 1–100、`α` 10–29°、`p/s/e/ha/hf` 正有限；可选 `a>0`、`z2` 整数 6–120，`grade` 合法格式。写侧公式自洽容差：内齿 `d=mz, da=m(z−2+2x), df=m(z+2.5+2x)` 用 `5e-5 + 1e-9·max(1,期望)` mm；齿条 `p=πm, s=e=πm/2, ha=m, hf=1.25m`（**p/s/e 三组分别验**）用 `5e-7 + 1e-9·max(1,期望)` mm。义务/按型计数：machining/cutting/mode-only 必须、additive 建议、assembly/reference 可选；每个必需活跃 part 须由其**同型**合格原生表覆盖（同型 N 件至少 N 张，混合型取并集、不跨型借证），额外合法表允许；无活跃记录的老图至少一张合法表。已给可读但非法（含可选/建议）→error；读表失败/截断/`complete:false`/相关 `tableReadErrors`/旧 worker `tablesReported:false` 且合法表不足必需数 → unknown+`not_checked`；合法完整表已足够覆盖必需数时，无关坏表/截断只声明未采用，不阻断；`readFailed` 在「无齿轮迹象→true」之前（非齿轮图带不可读坏表可能被保守拖成 unknown，是既有已接受边界）。
- **profile 档坏表与聚合（H6-I-01）**：`profile` 的 typed 真形校验依赖唯一合法 TABLE 参数证据。真实篡改参数表可同时产生 `gear.params=false(error)` 与 `gear.contour_closed=ok:null(unknown，缺唯一参数证据并写入 not_checked)`；按 `unknown > fail(error) > warn > pass`，整单是 `unknown`/CLI **exit 2**，不是 fail/exit1，更不是 pass。machining/simplified（轮廓不依赖表）篡改表才是 fail/exit1；两种都如实记违规、不假通过。
- **`gear.process_default` / `gear.process_declared` / `gear.process_unrecorded`**：三型共用旧语义并纳入新类型/技术声明/hint。`process_default`：任一有效记录或一致单件快照 `source:"default"`→false warn；`user/task`→true；mode-only 合法签名→true；缺/非法→unknown。`process_declared`：技术要求只从同列段取证；唯一可映射声明且与全部有效记录一致→true；矛盾→false warn；多值/不可映射/模式无工艺可比/记录坏→unknown。`process_unrecorded`：有任一活跃齿族记录→true；有齿族证据但无有效活跃记录（老图/replaced 历史）→false warn，不补记录不猜工艺；记录损坏→unknown；无证据→true。新类型的纯几何 hint（内齿齿槽侧径向周期、齿条线性齿带 W×3.25m/z 顶平台）只用于提醒，不充当参数硬证据。
- **合法可选无表的必然边界**：新类型 `additive`/`reference`（或 `assembly` 等）选择 `table:false` 且画 profile 时，`gear.params` 可为 true（advisory/optional），但 `parts[]` 只有 hash、没有独立 m/z/α 参数证据；此时 `gear.contour_closed` 必须 **unknown + not_checked**，不能凭结构闭合猜 true。要六项全 true 的正例请用默认 `table:true`。这是已冻结的读取边界。
- **D6 `delivery.json.process`**：只增 `type`；单活跃一致摘要才有顶层 `value/source/mode/rootStyle`，多件/混合只列 `parts`；mode-only 无 `process/source/value`，任务默认永不进交付；`replaces` 不出现在 D6 part 字段里。`readback.process` 与顶层同源。CLI `0/1/2` 严格按 verdict。

### 常用告警码、错误子码与示例

**告警（`warnings` 每条 `[代码] …`，`meta.warningCodes` 同步）**：`GENERATION_INTERFERENCE`、`GENERATION_INTERFERENCE_CRITICAL`、`GENERATION_INTERFERENCE_UNKNOWN`、`PROCESS_MODE_OVERRIDE`（仅 machining+profile）、`ROOT_STYLE_NONE`（仅内齿 cutting+profile+none；齿条不发）、`TOOTH_TIP_THIN`（非 additive profile 齿顶尖薄；内齿为合法域不可达的防御分支）、`ACCURACY_GRADE_MISSING`、`GEAR_TABLE_OMITTED`、`TABLE_OUT_OF_FRAME_RISK`、`PROCESS_CHANGED_ELSEWHERE`、`PROCESS_DEFAULT_USED`。

**错误子码**（`error.code='INVALID_ARGUMENT'` 时看 `error.reason`）：`UNKNOWN_GEAR_PARAM`、`PARAM_NOT_APPLICABLE`、`INVALID_MODULE`、`INVALID_TEETH`、`INVALID_PRESSURE_ANGLE`、`INVALID_PROFILE_SHIFT`、`INVALID_ACCURACY_GRADE`、`INVALID_POINTS_PER_FLANK`、`INVALID_TABLE`、`INVALID_TABLE_POSITION`、`TABLE_REQUIRED`、`TABLE_DISABLED`、`INVALID_CENTER_DISTANCE`、`INVALID_MATE_TEETH`、`INVALID_LABEL`、`INVALID_PROCESS`/`INVALID_MODE`/`INVALID_ROOT_STYLE`、`PROCESS_MODE_INCOMPATIBLE`、`ROOT_STYLE_NOT_APPLICABLE`、`CONFLICTING_PROCESS_SIGNAL`、`REMEMBER_REQUIRES_PROCESS`、`INTERNAL_TIP_BELOW_BASE`、`INTERNAL_ROOT_SPACE_CLOSED`、`POINTED_TEETH`、`TOOTH_TIP_TOO_THIN`、`ROOT_FILLET_INFEASIBLE`、`TIP_FILLET_INFEASIBLE`、`PROFILE_VERTEX_LIMIT_EXCEEDED`、`GEAR_ENTITY_LIMIT_EXCEEDED`；运行/目标/重画失败沿用 `GEAR_RECORD_TARGET_UNRESOLVED`、`REDRAW_UNAVAILABLE`、`REDRAW_CLEANUP_FAILED`、`GEOMETRY_CREATE_FAILED`、`TABLE_CREATE_FAILED`、`WORKSPACE_STATE_BUSY`。失败不返回 `ok:true`，不写假记录/默认。

```js
// 内齿轮：机加工简化图（三圆+中心线）+ 必须的原生表
cad_part { type: "internalGear", process: "machining",
           params: { module: 3, teeth: 40, accuracyGrade: "8-8-7 GB/T 10095.1" } }

// 内齿轮：线切割真实齿槽侧轮廓，默认 fillet；黄金 z40 会带 [GENERATION_INTERFERENCE] 告警但仍出图
cad_part { type: "internalGear", process: "cutting", params: { module: 3, teeth: 40 } }

// 内齿轮：正变位 + 测绘/教学 reference（默认 fillet，额外画基圆 rb，无啮合线）
cad_part { type: "internalGear", process: "reference", params: { module: 2, teeth: 64, profileShift: 0.3 } }

// 内齿轮：显式无根过渡（切割发 ROOT_STYLE_NONE），或者增材省表（contour 将按冻结边界记 unknown）
cad_part { type: "internalGear", process: "cutting", rootStyle: "none", params: { module: 3, teeth: 64 } }
cad_part { type: "internalGear", process: "additive", params: { module: 3, teeth: 64, table: false } }

// 齿条：机加工简化图恰 6 LINE + 原生表
cad_part { type: "rack", process: "machining", params: { module: 2, teeth: 10, accuracyGrade: "9 GB/T 10095.1" } }

// 齿条：真实直齿廓 + 固定 0.38m 齿顶圆角（默认 rootStyle:none，不发 ROOT_STYLE_NONE）
cad_part { type: "rack", process: "cutting", params: { module: 2, teeth: 10 } }

// 齿条：单齿 / α25 薄齿仍合法（非 additive profile 仅告警 [TOOTH_TIP_THIN]）
cad_part { type: "rack", process: "cutting", params: { module: 2, teeth: 1, pointsPerFlank: 4 } }
cad_part { type: "rack", process: "cutting", params: { module: 2, teeth: 10, pressureAngle: 25 } }

// mode-only：不伪造工艺、不读任务默认；内齿 profile 默认 fillet，齿条恒 none
cad_part { type: "internalGear", mode: "profile", params: { module: 3, teeth: 64 } }
cad_part { type: "rack", mode: "simplified", params: { module: 2, teeth: 10 } }

// 显式重画：同派生 cutting→additive 为 text-only；reference 基圆进出或跨型必 geometry-redrawn
cad_part { type: "internalGear", process: "additive", redrawHandles: ["2A1","2A2","..."], params: { module: 3, teeth: 64 } }
cad_part { type: "internalGear", process: "reference", rootStyle: "fillet", redrawHandles: ["2A1","2A2","..."], params: { module: 3, teeth: 64 } }
```

> 参数范围、默认与表义务以本节与 [docs/limits.md](limits.md) v0.50.0 段为准；口径冻结、数学黄金与版本间边界见 H0 冻结文档及 [v0.50.0 验收记录](verification/v0500-gear-internal-rack.md)。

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
- 面板顶部出现任务按钮：`全部 N 个项目`（项目/任务数）、各任务名（含该任务的操作条数）；点某任务后，出图卡片和时间线只显示该任务的内容，标题也显示「任务「xxx」下还没有…」的空状态。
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
- 仍支持 CSV（默认）和按句柄/图号回写（回写读 CSV 或 XLSX）。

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
- 可以直接写回 `cad_bom` 导出的 xlsx（或在 Excel 里改过的同一张表）：默认按表头识别得分自动挑工作表（返回 `inputMeta.sheet`/`sheetAuto`），可用 `sheet`/`sheetIndex` 强制指定；按「句柄」列或 `key` 指定属性匹配。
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
cad_plot_style {action:"apply", paper:"A2", layouts:["SZ-A1"],
  switchDevice:true}                                              # 设备拒绝 ISO 图幅时先切到 DWG To PDF.pc3
```
- 设置的是布局页面设置里的 `StyleSheet`（打印样式表）与 `PlotWithPlotStyles`、`PlotWithLineweights`、`ScaleLineweights`、`ShowPlotStyles`；`paper`（A0–A4）与 `orientation` 可选。
- 交 PDF 前套 `monochrome.ctb`，之后 `cad_file export_pdf` / `cad_batch_plot` 出图就是黑白；`grayscale.ctb` 出灰度；`"none"` 清空样式。
- `paths` 批量会逐张备份（`中间/备份`）、打开、设置、保存并关闭自己打开的文档；已经在 AutoCAD 中打开的图纸复用并给 warning；当前图纸默认只改内存（`save=true` 才存盘）。
- **图幅是否真的生效是逐布局的事实**（v0.45.0，A4）：`apply` 的每个布局结果新增 `paperRequested` / `paperApplied`（`true`/`false`，未请求 `paper` 时为 `null`）/ `mediaRejected` / `deviceName` / `deviceSwitched`；顶层汇总 `paperRequested` / `paperApplied` / `mediaRejected` / `deviceName`。设备拒绝 ISO 图幅时默认仍是 `ok:true` + `paperApplied:false` + `mediaRejected:true` + 中文 `hint`（提示 `switchDevice` 或换设备），不再只藏在英文 warning 里。
- `strict:true`：图幅未生效直接 `ok:false`（`saved` 仍是独立的落盘事实）；`switchDevice:true`：媒体被拒时先把布局的 `ConfigName` 切到 `DWG To PDF.pc3`、刷新设备信息，再重设同一媒体名（切换后的设备需要片刻，最多重试约 3 秒），成功时 `mediaRejected:false`、`deviceSwitched:true`、`deviceName:"DWG To PDF.pc3"`。
- `save:true` 且图幅未生效时，返回的 `saved:true` 不能单独当成功信号：结果会带 `savedWithRejectedPaper:true` 和「保存不等于页面设置正确」的 warning。
- 限制：CTB/STB 必须与图纸的 `PSTYLEMODE` 一致（CTB 图用 STB 样式会 warning，需要先 `CONVERTPSTYLES`）；`paper` 依赖布局现有打印设备支持该 ISO 图幅，不支持时逐布局报 `paperApplied:false`/`mediaRejected:true` 并给 `hint`（不传 `switchDevice:true` 时不会擅自更换打印设备）；样式按打印样式目录里的文件名大小写不敏感匹配。

## 版本快照（v0.14）

### 自动快照与元数据
- 每个写操作前把当前 DWG 备份到当前任务的 `中间/备份/`，并在 `.dwg` 旁写一份 `.json`：源路径、图纸名、时间、触发工具（label）、源文件大小与 mtime、快照时是否有未保存修改。文件名格式 `<图纸>-<时间戳>-<工具>.dwg`（如 `装配图-20261212-101010-lisp.dwg`；旧版无工具段的文件名仍能 list/restore）。
- 覆盖范围：**凡会改图的写操作**（非只读、非 dry-run）执行前都会自动快照，包括 `cad_edit`、`cad_command`、`cad_draw`、`cad_layer`（create/update/move）、`cad_dim`、`cad_text`、`cad_batch_attr`、`cad_clean`、`cad_fonts`（fix）、`cad_bom` 回写/写表、`cad_standard`（`save≠false`）、`cad_rename`、`cad_plot_style`（真存盘时）、`cad_hatch`、`cad_symbol`、`cad_part`、`cad_frame`、`cad_xref`、`cad_transaction begin`、`cad_file {clear}`/`{save}`/`{close discard:true}`，以及 v0.45.1 新增的 **`cad_lisp` 默认快照**（`noBackup:true` 可关）。`save_as`/`export_dxf` 不做快照（新增文件/导出，AutoCAD 自己维护 `.bak`）；只改内存的 `save:false` 与 `dryRun` 也不产生恢复点（要恢复点请 `save:true` 或先 `cad_snapshot capture`）。
- **去重**：同一份未保存状态只留一份快照（源文件大小与 mtime 未变时跳过），所以连续画图不会刷一堆相同的备份；保存后的下一次写操作会再拍一份。
- 快照只包含**磁盘上最后一次保存**的版本；未保存的修改不在快照里（dirty 时会有 warning）。`DSH_AUTO_CAD_NO_BACKUP=1` 可整体关闭。
- 旧版本留下的、没有 `.json` 的备份仍然会列出来（label 显示为 `legacy`），但恢复时要显式传 `target`。

### 查看、回滚、清理（`cad_snapshot`）
```text
cad_snapshot {action:"list"}
cad_snapshot {action:"capture", label:"改装配图前"}
cad_snapshot {action:"capture", force:true}                    # 未变化也强制再拍
cad_snapshot {action:"restore", snapshot:"装配图-20261207-132054.dwg"}          # 只预览
cad_snapshot {action:"restore", snapshot:"…", dryRun:false}                     # 真正回滚
cad_snapshot {action:"prune", keep:20}                                          # 只预览（manual 受保护）
cad_snapshot {action:"prune", keep:20, dryRun:false}
cad_snapshot {action:"prune", keep:20, includeManual:true}                      # manual 也参与淘汰
```
- `list` 按图纸分组，返回每份快照的 id、路径、时间、触发工具、大小、dirty；当前任务的备份目录。
- `restore` 默认 `dryRun=true` 只预览；执行时先把当前文件再备份一份（label=`restore-before`），若目标图纸在 AutoCAD 中打开会先关闭（未保存修改会丢失并给 warning）、覆盖、重新打开；返回 `closedOpen`、`opened`、`backup`。
- `capture` 默认 `label:"manual"`；图纸自上次快照以来没有变化时返回 `skipped:true` 并提示，`force:true` 会强制再拍一份。
- `prune` 每张图纸保留最近 `keep` 份（默认 20），同时删除 `.json` 元数据；默认只预览。**`manual` 快照默认全部保留**（返回 `keptManual`），只淘汰自动快照；要连 manual 一起按 `keep` 淘汰请传 `includeManual:true`（manual 仍计入 `total`）。
- `cad_lisp` / `cad_file save` 的前置备份同样落在这里：`cad_lisp` 可用 `noBackup:true` 跳过（大图批量 LISP 建议显式关闭，磁盘与耗时由调用方权衡）；`cad_lisp` 执行失败时错误信息里会带上已创建的恢复点路径（`restore point: …`）。
- 快照只接受 **DWG**：图纸当前文件是 `.dxf`/`.dwt`（`save_as` 另存成了这些格式）时不会生成快照（否则会得到一份无法恢复的「假 .dwg 恢复点」），worker 会给 warning。
- 恢复是**文件级回滚**，不重建 AutoCAD 撤销栈；正在打开的图纸会被重新加载。实测回滚后目标文件 SHA256 与快照完全一致。

## 面板诊断（v0.29）

面板右上角「导出诊断」会下载 JSON：插件版本与 `cad-worker.ps1`/`dump.lsp`/`review.lsp` 状态、DSH 与主机环境自检、常驻 worker 状态与 stderr 尾部、面板路由挂载结果、工作区路径、最近 20 条失败调用及其 `[CODE]`、排障提示。失败的操作行会直接显示错误码，摘要里是失败原因。也可以直接 `GET /dsh-auto-cad/diagnostics`。

## 面板出图搜索（v0.33）

「最近出图」标题行右侧是搜索框，用来在开了很多任务（项目）之后快速定位一张出图：

- 匹配字段：**图名**（含扩展名）、**任务名**、**布局名**、**出图类型**（预览 PNG / 批量出图 PDF / 单张 PDF），大小写不敏感。
- 空格分隔多个关键字，需要**全部命中**：`b4 test` 能命中任务 `b4-test`。
- 命中片段在卡片文件名和分组标题里高亮；标题旁的计数从「最近 11 条」变成「匹配 3 / 11 条」，没有命中显示「没有匹配」。
- 与任务筛选叠加：先选任务 chip，再输入关键字；当前任务下没命中时，空状态里的「在全部任务中查找（N 条）」会切回「全部」并保留关键字。
- 清空：点输入框右侧 `✕`，或焦点在输入框时按 `Esc`。没有出图记录时不显示搜索框。
- 只作用于「最近出图」，「操作时间线」不受影响。实现是 `client.js` 里的 `searchTerms` / `plotSearchText` / `Highlight`，改完需要刷新页面（或点面板「重载插件」）。

## v0.35 行为变化速查（P1 修复批次）

- `cad_inspect`/`cad_diff` 返回新增 `truncated/reportedEntities/readTruncated` 字段；大图（>20000 图元/布局）会明确提示截断。
- `cad_batch_plot`：`widthMm/heightMm` 现在是按 `INSUNITS` 换算的真实毫米，新增 `drawingWidthMm/drawingHeightMm/units`；`scale` 可能不再是 1:1；layouts 模式忽略参数会给 warning；失败项不再占用 `titles` 槽位。
- `cad_layout {action:"create"}` 返回 `orientation/requestedLandscape`，图幅方向真正生效；`viewport` 省略 `paper` 时用布局自身图幅（不再默认 A3）。
- `cad_layout {action:"export"}` 的相对路径现在落到当前任务 `交付/`（与 `cad_file export_pdf` 一致），支持 `kind`/`drawing`。
- `cad_file {action:"open"}` 的相对路径按会话工作区解析（输入型路径不再被当成输出文件路由）。
- `cad_text`：`save:false`/保存失败时图纸保持打开，结果新增 `leftOpen`；`cad_clean` 的 `steps:[]` 改为报错。
- `cad_xref list` 新增 `remote/unverified/pathKind/reason`；`pack` 拒绝 UNC/网络盘参照。
- 面板：删除任务/导出报告在无法确定工作区时返回 400/409（不再猜路径）；删除失败会保留历史可重试；PDF 预览页码越界返回 404 并在错误里带 `requestedPage/pages`；`/cancel` 可选传 `{jobId}` 校验。
- 发版脚本：无令牌/仓库不可读会预检失败；被跳过的 Release 计入失败并非 0 退出；新增 `--keep-tarball`。

> 完整行为限制见 [docs/limits.md](limits.md) 的 v0.35.0 段落。

## v0.36 行为变化速查（P2 修复批次）

- **参数契约**：37 个工具的 schema 带必填/枚举/范围/数组长度约束，未声明参数会被拒绝（`additionalProperties:false`）；参数不合法时直接返回 `INVALID_ARGUMENT` 与中文原因，不再下发到 AutoCAD 后静默忽略。
- **空数组与坐标长度**：`cad_clean.steps`、`cad_text.types`、`cad_draw.entities`、`cad_command.commands`、`cad_layer.layers` 等传空数组会报错；`position`/`insertion`/`displacement`/`base`/`p1`/`p2` 必须恰好 2 项、`window`/`bounds` 必须恰好 4 项（不再静默补 0）。
- `cad_edit`：`set` 必须传非空 `props`；`handles` 与 `filter` 只能二选一；`scale.factor`/`props.height` 必须 > 0。
- `cad_layer`：`update` 遇到不存在的图层默认报错（`ok:false`），要自动新建请传 `createMissing:true`；`color` 1–255、`lineweight` 只接受合法枚举。
- `cad_draw`：`entities` 上限 1000，整批带撤销标记（返回 `undoMarked`）；`arc` 可用 `angleUnit:"deg"`（默认弧度）；`polyline.points` 每点必须 2–3 个数字。
- **属性与旧式多段线**：`cad_query what="text"` 能搜到块属性（ATTRIB）文字；`what="entities"/"count"` 不含属性行（新增 `attributeCount`）；`cad_inspect` 新增 `attributes`（最多 200 条）。旧式 `POLYLINE`（2D/3D）返回 `points`/`vertexCount`。
- **面板**：面板接口需要会话 token（页面自动带，无需用户操作）；只有 `127.0.0.1`/`localhost`/`[::1]` 能访问面板接口；绝对路径输出到任务根外的文件不在面板预览（记录仍保留）；删除任务时若输出目录已不存在会明确提示"记录已移除，但输出文件未删除"。
- `cad_connect.acadPath`：必须是 `acad.exe` 的完整路径，脚本/其它 exe 会被拒绝。
- **多实例**：默认只允许一个 DSH 会话在同一时刻驱动 AutoCAD（锁只在单次调用期间持有，空闲时会话之间可以正常接管）；调用进行中时另一个会话会收到 `AUTOCAD_LOCKED`，等它结束再重试即可。确需并行设 `DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE=1`（风险自担）。面板历史用文件锁按时间合并，两个会话的记录都会保留；Host 重启后 `%TEMP%` 里中断留下的状态文件（SECURELOAD/FILEDIA/变量/事务）会自动恢复或提示。
- **事务与预算**：`cad_transaction` 回滚/提交失败会保留事务供重试；每次调用的总时长受工具超时预算约束，预算不足时会跳过 GB 模板安装或跳过 AUTOCAD_BUSY 的额外重试（给 warning）。
- **请求数**：`cad_batch_plot` 模型模式一次最多 500 张、layouts 模式最多 200 页；`cad_package` 一次最多 500 张。
- **临时文件**：加载时清理 `%TEMP%` 里超过 24 小时的 `dsh-cad-*`（`DSH_AUTO_CAD_NO_TEMP_CLEANUP=1` 可关闭）；PDF 预览缓存有数量/字节上限；`cad_package` 的 zip 有单文件/整包/条目数上限。

> 完整行为限制见 [docs/limits.md](limits.md) 的 v0.36.0 段落。

## v0.37 行为变化速查（P3 修复批次）

- `cad_query`：`refresh:true` 连 worker 的 dump 缓存一起刷；`what:"text"` 的 `contains` 匹配可见文本（MTEXT 格式码剥离），结果带 `containsMatchesVisibleText`/`textIsRaw`。
- `cad_status`：AutoCAD 已启动但没有打开图纸时返回 `connected:true` + `document:null`（带说明），不再误报未连接；宿主内部 ping 同口径。
- `cad_file clear`：`save:true` 且部分图元删不掉时不保存，返回 `partial`/`saveSkipped` 并 warning。
- `cad_connect`：`timeoutSeconds` 5–180 秒（宿主看门狗同口径，默认 180s）；`visible:false` 对本次启动的实例生效；显式 `DSH_AUTO_CAD_SHELL` 不再弹 PowerShell 7 提示，非法值有诊断。
- `cad_frame`：插入点必须 2 项、边距非负且不超图幅、标题栏内框宽 ≥180 mm，非法参数中文报错。
- `cad_standard`：`apply` 清理多余大字体并在未收敛时 warning；`check` 对标注样式只查存在性。
- `cad_fonts`：`mapping` 键做名称归一化，目标字体缺失写 `errors`。
- `cad_hatch`：`point` 模式固定在模型空间创建（返回 `space:"Model"`），内部点按 WCS 解释。
- `cad_rename`：仅大小写改名不再静默跳过；`cad_xref repair` 成功判定改为解析后的绝对路径。
- `cad_part`：parts 的 warning 透出（齿轮 101–120 齿、`pressureAngle`/`hubWidth`）；轴承球数须整数且不重叠；阶梯轴键槽须在倒角以内；`requirePositive` 只接受数字/纯数字字符串。
- `gb-templates`：清单读 BOM、目录暂不可达时保留记录、AutoCAD 2025 目录映射修正为 R25.0。
- 中断恢复：陈旧 recover 标记只清不按键；`export_pdf`/worker 会清理 10 分钟前的临时残留；`pdf-render` 超过 24 MP 自动降宽并 WARN。
- `npm run test:all` = 离线 + 集成（自动设置 `DSH_AUTO_CAD_IT=1`）。

## v0.38 行为变化速查（P4 修复批次）

- `cad_inspect`：review 结果新增 `reportedCount`（实际分析数）/`totalCount`（真实总数）/`entityLimit`（20000），截断时 warning；重复项分 `duplicate-entity`（高置信）与 `duplicate-entity-uncertain`（低置信，注明与 cad_clean 口径不同）。
- `cad_query`：window 查询分块流式扫描，返回 `windowScan`；无过滤每页候选上限 12000，用 `nextOffset` 翻页。
- `cad_edit`：handles 去重（返回 `duplicates`）；`set` 未知键/不支持的属性会报错、中途失败回滚；`cad_dim` 同样去重。
- `cad_layer`：批量失败进 `failures[]` 并继续处理其余；dryRun 有 `wouldCreate`。
- `cad_clean`：O(n log n) 去重、扫描完成后才删除（中断不改图）。
- `cad_standard`：`check` 实测 DIMTXT/DIMASZ/DIMEXE/DIMGAP（`dimStyle.actual/expected/mismatches`）；`apply` 有错时 `overallOk=false`。
- `cad_bom`：回写分批并返回 `rowsWritten/rowsCompleted/failures`；句柄模式校验「块名」列，不一致不写；table 的 layer/style 实测回读。
- `cad_plot_style`：`apply` 返回 `saved`，只改内存时 warning；未保存改动的图纸保留打开。
- `cad_xref`：支持文件搜索路径解析（`resolvedVia`）；UNC 路径不探测。
- `cad_connect`/`cad_status`：区分「未运行」与「运行但拒绝自动化」（`AUTOCAD_BUSY`/`attachFailure`），recover 会先按 Esc。
- LISP 通道按系统 ANSI 代码页（非 936 中文不再乱码）；LISP 超时提示「可能仍在运行、勿立即重发」，错误码 `TIMEOUT`。
- `cad_pdf`：merge/extract 保留间接 `/OCProperties`；merge/extract/reorder 显式写出继承的 MediaBox/CropBox/Resources/Rotate。
- 面板：工具执行期间缩略图刷新跳过、重跑返回 409（v0.43.0/C1 起重跑改为进入命令队列排队，见「面板命令队列」）。
- 工具描述为 token 预算做了精简（`cad_file`/`cad_query`），参数信息仍在 schema 中，无行为变化。

## v0.38.1 行为变化速查（P4.1 收尾）

- `cad_diff`：只有一侧存在的布局，worker 返回的 `totalCount` 为 `null`；宿主输出仍用 `missingBefore`/`missingAfter` 标记单侧缺失。
- `cad_xref`：先本地解析，只有解析不到才查支持文件搜索路径；命中时用图纸里的原始拼写。
- `cad_clean`：多段线重复键构建改为两两归并拼接，去掉 O(n²)，结果不变。
- 附录 `docs/architecture.html` 的版本与工具数/路由数由离线测试自动校验。

> 完整行为限制见 [docs/limits.md](limits.md) 的 v0.38.1 段落。

## v0.38.4 行为变化速查（P5 收尾）

- `cad_plot_style apply`：请求保存但没落盘时不再整条报错，而是返回 `saved:false` + 顶层 `saveErrors`（`[{target,error}]`）+ `failures[{stage:'save'}]`，并保留 `files`/`leftOpen`/逐布局结果；宿主只为「请求保存但没落盘」补中文 `hint`（区分「存盘失败」与「图纸从未保存过」），`save=false` **不补 `hint`**（提示来自 worker 的英文 memory-only warning），worker 已用英文 warning 说明的场景按措辞去重、不再重复中文 warning。批量里其它图纸的结果不再丢失。
- `cad_batch_attr` / `cad_text`：属性值或替换文本里含 `__OUT__` 这类字面量时**原样写入**（旧实现会把值里的 `__OUT__` 改写成行文件路径）。
- `cad_batch_attr` / `cad_text` 的扫描/应用 LISP：中途出错统一返回 `ERR <消息>`，并保证行文件被关闭（不再有半截行文件或残留句柄；`close` 失败也按错误返回）。
- `cad_batch_attr` / `cad_bom`：图纸里存在「没有任何属性的块实例」时不再整批失败（以前空属性 safearray 会让扫描报 `无效索引`）；这类实例按「没有属性」跳过（`cad_batch_attr` 扫描记 `EMPTY` 行），明细表照常输出。
- `npm test` 新增静态护栏：worker 的 23 个 LISP here-string 模板（单引号 18 个 + 双引号 5 个）必须括号平衡且 ASCII-only，并校验用户数据槽位（2 个模板各 1 个 `__PAYLOAD__`）、行文件模板数量与「属性 safearray 转换都在 `vl-catch-all-apply` 内」；`docs/architecture.html` 里提到的源码文件（不限 `<code>` 包裹）必须存在。

## v0.38.5 行为变化速查（文档补丁）

- 本版**无行为变化**：只修正 v0.38.4 文档中 `save=false` 与 `hint` 的口径（`hint` 只在「请求保存但没落盘」时出现；`save=false` 的提示来自 worker 的英文 memory-only warning），并收紧 LISP/safearray 静态护栏的匹配方式、加固集成夹具。

> 完整行为限制见 [docs/limits.md](limits.md) 的 v0.38.5 段落。

## v0.52.0 通用图纸底座与前移原语

> 状态（2026-12-23）：**v0.52.0 已发布**；编号任务 -01～-13 全部完成并分别正式收口，整版独立只读复审通过（见 [整版验收记录](verification/v0520-generic-drawing-foundation.md)）。本节说明发布版已落地能力与入门用法；**只交付底座与原语，不交付完整工作图**；边界/未验证项以 [limits.md](limits.md) 的 v0.52.0 节和各随包 README 为准；AutoCAD 2027 未验证。

### 1. `cad_project`（第 40 个工具，core 18；不启 AutoCAD/worker）

只在宿主把人工/上游确认过的结构化 `DrawingProject v1` JSON 校验并确定性编译为 `drawing-ir/1` 与 draw-plan；**不写图纸、不调用 `cad_draw`、不做投影/剖面线/自动标注生成**。

| 参数 | 说明 |
|---|---|
| `action` | `validate`（只校验并写报告）或 `compile`（校验→投影→IR 校验/计划/序列化并写三件产物）；不提供 `build/check/redraw` |
| `project` | 项目 JSON 文件路径（工作区相对/绝对文件，≤4 MiB，严格 UTF-8）或内联对象（紧凑 JSON ≤8,000 字符） |
| `overrides` | 可选对象（≤4,000 字符）；按顶层键整值覆盖 `project`，不深合并、不改源文件 |

最小示例（字段齐全才合法，不补默认值）：

```json
{
  "schema": "drawing-project/1", "specVersion": "1.0", "projectId": "sample-plate", "units": "mm",
  "sources": [{"id": "src:design", "kind": "human-confirmed", "confirmed": true, "reference": "设计确认单 rev.A"}],
  "sheet": {"paper": "A4", "orientation": "landscape", "scale": {"numerator": 1, "denominator": 1}, "titleBlock": {"title": "底板零件图", "drawingNo": "DEMO-001"}},
  "partDefinitions": [{"id": "part:plate", "type": "customProfile", "parameterVersion": "1.0", "parameters": {"outer": [[0,0],[100,0],[100,60],[0,60]], "holes": []}, "material": {"grade": "Q235A", "standard": "GB/T 700-2006"}, "sourceRef": "src:design"}],
  "instances": [{"id": "inst:plate-01", "partRef": "part:plate", "position": [0,0], "rotationDeg": 0, "quantity": 1}],
  "mates": [], "constraints": [],
  "views": [{"id": "view:front", "kind": "front", "instanceRefs": ["inst:plate-01"], "origin": [80,80], "rotationDeg": 0, "scale": {"numerator": 1, "denominator": 1}}],
  "annotations": [], "bom": {"rows": []}, "technicalRequirements": []
}
```

```json
{ "action": "compile", "project": "<上面的项目对象或文件路径>" }
```

- 成功返回（`validate` 仅无 IR/计划路径和 IR 计数）：`ok`、`action`、`projectId`、`projectHash`、`counts`（`parts/instances/views/annotations`，compile 另加 `irElements/drawBatches`）、`reportPath`（及 compile 的 `irPath`/`drawPlanPath`）。路径为工作区相对 POSIX，位于 `<outputRoot>/<taskSlug>/中间/项目/<hash12>/{report.json,ir.json,draw-plan.json}`；`DSH_AUTO_CAD_OUTPUT_DIR` 可改输出根，任务名默认“项目”。成功信封典型 ≤900、硬 ≤2,000 字符。
- 失败返回（结构错误、非法参数、不可读文件、写入失败等）：`ok:false`，顶层 `errorCode`、`errorCount`、`errors`（最多 N=5 条摘要，单条紧凑 ≤400，`errorsOmitted=errorCount-errors.length`），适用时 `projectId/projectHash/reportPath`；全部错误只在 `report.json`。失败清理旧 IR/计划，不产生部分成果，不返回 `irPath/drawPlanPath/counts`。错误对象固定五字段 `{code,path,objectId?,message,hint}`，`path` 为规范化项目上的 RFC 6901 指针，`message` 以 `[code] ` 开头。
- 数据合同：[lib/drawing/README.md](../lib/drawing/README.md)；IR 与输出计划：[lib/drawing/ir/README.md](../lib/drawing/ir/README.md)；宿主 API：[lib/drawing/project/README.md](../lib/drawing/project/README.md)（`projectToIR`/`compileProject`/`executeProjectTool`/`renderProjectEnvelope`）。`projectToIR` 只做 v0.52 基线结构投影：`customProfile` 外轮廓/孔、`shaft` 各段矩形、`gearBlank` 分度圆（`m·z/2`）、`standardPart` 不造图元、外部 `x-*` 显式 `outer`/合法 `holes` 桥接；`annotations` 深拷贝透传不物化。`compile` 输出 IR 后仍要由执行层把计划中的 `cad_draw`/`cad_hatch` 等步骤真正写入 AutoCAD（`$ref:<entityIndex>` 句柄替换由执行层完成），**不是原生出图**。
- 数据层/视图/适配器错误示例：缺必填 `DRAWING_DATA_INCOMPLETE`、未知字段 `UNKNOWN_FIELD`、悬空引用 `DANGLING_REFERENCE`、错误单位 `INVALID_UNIT`、未知类型 `UNKNOWN_PART_TYPE`、版本不兼容 `ADAPTER_VERSION_INCOMPATIBLE`、能力不足 `PART_CAPABILITY_UNSUPPORTED`、视图组合不支持 `UNSUPPORTED_VIEW_COMBINATION`。完整 31 码见 `lib/drawing/contract/ADR-0520-04.md`。

### 2. 随包纯函数库（非新工具）

- **`lib/drawing`**：`normalizeProject`/`serializeProject`/`parseProject`/`projectHash`/`validateProject`/`sortErrors`，IR 的 `createIR`/`createIRElement`/`validateIR`/`convertToDrawPlan`/`serializeIR`/`serializeDrawPlan`，以及宿主 `projectToIR`/`compileProject`/`executeProjectTool`/`renderProjectEnvelope`。纯 ESM、零第三方依赖、同步 API。IR 支持 10 类元素与 7 类 annotations 兼容面；`symbol` 恒 2 实体、`dimension` 只出 raw 原生步骤、`hatch` 真正走边界+`cad_hatch`、模型 `table` 走 `bom_table`；纸空间 TABLE 等不可等价形态报 `UNSUPPORTED_OUTPUT_FORM`，不造假。配额 5,000 元素/5,000 实体/每批 1–1,000/≤5 批/IR 与计划各 16 MiB。
- **`lib/geometry`**：`normalizeContour`/`normalizeRegion`/`classifyLoops`、`unionPolygons`/`intersectPolygons`/`differencePolygons`/`clipPolygons`、`offsetPolygon`、`intersectCurves`、`extractContours`、`transformContour`/`gearContour`。单位 mm/角度十进制度，输入是简单闭合多边形环；失败抛 `GeometryError`（`GEOMETRY_INVALID_CONTOUR/GEOMETRY_DEGENERATE/GEOMETRY_SELF_INTERSECTION/GEOMETRY_NUMERICAL_FAILURE/GEOMETRY_EMPTY_RESULT`，>20,000 边统一 `INVALID_FIELD_VALUE @ /operands`），不返回部分结果。**不注入 `cad_project`**；用法/算法/边界见 [lib/geometry/README.md](../lib/geometry/README.md)。
- **`lib/view`**：`modelToView`/`viewToModel`/`localToModel`/`modelToLocal`/`localToView`/`viewToLocal`/`toIRPlacement`、`validateViewCombinations`、`validateVisibleDeclarations`、`buildViewDescription`/`serializeViewDescription`、`compositionCapabilitiesFor`/`checkCompositionCapabilities`/`requireCompositionCapabilities`。`view-description/1` 描述五类视图/五类剖切/局部放大、对齐、比例与可见件声明；只描述/校验/协商，**不合成投影/遮挡/剖面线**。
- **`lib/adapters`**：`createAdapterRegistry`/`registerAdapter`/`getAdapter`/`hasAdapter`/`listAdapters`、`declaredCapabilitiesOf`/`requiredAdapterCapabilities`/`checkAdapterCapabilities`、`validateProjectAdapters`/`invokeAdapter`/`buildAdapterIR`。默认 `cad_project` 不启用协议模式；库调用方显式传 `options.adapterRegistry` 时才按注册表校验参数合同/能力/版本并调用贡献函数。示例 `x-demo.widget` 在 `lib/adapters/examples/demo-widget.js`（未内置，只支持 `front`）。协议不提供真实工作图合成或标准件库。

### 3. -06 原语与 LISP 封装

- `cad_draw` 新增类型：`solid {points:[[x,y]×4]}`（非零面积，原生 SOLID）、`donut {center:[x,y],innerDiameter,outerDiameter}`（`outer>inner>0`，闭合带宽度 LWPOLYLINE）、`leader {points:[[x,y]...],text?}`（至少 2 个不重合点，可选非空文字，原生 LEADER+关联 MTEXT 或纯 LEADER）。公共样式字段照旧可传，字段封闭；整批任一非法在写入前拒绝。
- `cad_hatch`：`boundary` 接受一个或多个闭合实体句柄（数组、去重、同空间、闭合、类型合适、互不相交/相切/重叠），按包含深度自动分内外环；可传 `layout` 指定纸空间（仅 `boundary` 模式；`point` 仍只模型空间）。内部点/单边界/SOLID/ANSI31 等旧用法保持；返回新增 `undoMarked`。多边界不做 Region/全精确弧拓扑，详见 [limits.md](limits.md)。
- LISP：加载 `lisp/lib/dsh-primitives.lsp` 后用 `(dsh:solid 点表)`、`(dsh:donut 中心 内径 外径)`、`(dsh:leader 点表 [文字])`、`(dsh:hatch 边界句柄表 图案 比例 角度 图层 solid color layout)`（位置参数须全给，不用传 `nil`）；薄封装，不提供 worker 的完整校验/公共样式透传。

### 4. 验证与边界

- 离线新增套件：`scripts/test-v0520-primitives.mjs`、`scripts/test-drawing-schema.mjs`、`scripts/test-drawing-validation.mjs`、`scripts/test-drawing-ir.mjs`、`scripts/test-drawing-project-tool.mjs`、`scripts/test-v0520-interface.mjs`、`scripts/test-geometry-kernel.mjs`、`scripts/test-view-section.mjs`、`scripts/test-adapter-protocol.mjs` 与总验收 `scripts/test-v0520-regression.mjs`，全部接入 `npm run test:offline`，不启动 AutoCAD/worker/COM。
- 真机门（opt-in）：`$env:DSH_AUTO_CAD_PRIMITIVES_REAL='1'; node scripts/test-v0520-primitives-real.mjs`（官方 AutoCAD 2026，±0.01 mm）与 `$env:DSH_AUTO_CAD_IT='1'; node scripts/test-worker.mjs`。**只验证了 AutoCAD 2026；2027 未运行**。
- 未做/未验证边界集中见 [docs/limits.md](limits.md) 的 v0.52.0 节与 `中间/v0.52.0/13/验收记录.md`；不要将 IR/计划可生成表述为完整工作图或装配图已可交付。
