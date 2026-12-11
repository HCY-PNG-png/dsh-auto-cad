# 已知限制

本文是 dsh-auto-cad 的完整已知限制清单；快速开始与工具索引见 [README](../README.md)，使用说明见 [guide.md](guide.md)。

- **仅 Windows**，需要已安装 AutoCAD（默认按 `AutoCAD.Application.25.1` 等 ProgID 顺序附着）。
- 首次调用要启动常驻 worker（约 1–2 秒）；之后轻量调用通常 0.1–0.4 秒。整图读取（`cad_query entities/text/count`、`cad_edit filter`、`cad_layer move`、`cad_dim list`）走 LISP dump 缓存，不再逐图元 COM 扫描：修改图纸后第一次调用会先 dump（1495 图元约 0.2–0.8 秒，取决于 COM 唤醒），之后复用同一缓存。`cad_preview` 约 3–6 秒（光栅渲染），`cad_inspect` 约 1–2 秒。批量绘图请用 `cad_draw` 或 `cad_lisp` 一次做完，而不是逐个图元调用。
- 常驻 worker 会缓存已加载的脚本；修改 `cad-worker.ps1`、`dump.lsp`、`review.lsp` 或 `pdf-tools.js` 后需要在插件页重载 `dsh-auto-cad` 才生效。
- `cad_selftest` 需要新建临时图纸，本版 AutoCAD 新建一次约 30 秒，所以自检通常 30–40 秒，属于正常现象。
- `cad_preview` 不保存图纸、不写回页面设置，但仍走命令行 `-PLOT`：个别 AutoCAD 构建会因此把图纸标记为已修改，结果的 `drawingModified` 会如实返回（为 true 时给 warning），属环境行为、预览本身不改图。预览依赖本机 `PublishToWeb PNG.pc3` 的媒体名；换机器若报“没有生成 PNG”，用 `size` 换档或 `media` 指定本机名称（`cad_status.plot.media` 可先查）。`scale/origin` 按“图形范围等比适配整图、含居中留白偏移”的实测模型计算，返回值会带 `mappingBasis`；`window` 只支持 `rotation=0`。
- `cad_inspect` 的规则是启发式的，可能误报（例如故意重合的线、`0`/`Defpoints` 空图层）；`review.lsp` 必须和 `cad-worker.ps1` 同目录，移动插件时要一起带走。
- `cad_edit` 的 `filter` 从 v0.28 起基于整图 LISP dump 缓存筛选（不再逐图元 COM 读属性），大图明显变快；但仍建议优先用 `cad_query`/`cad_inspect` 拿句柄后按 `handles` 编辑，`filter` 默认上限 500。
- `cad_undo` 只作用于当前图纸的撤销栈；被 `cad_edit` 合并的那一次调用算一步。
- `cad_batch_plot` 每张图约 4–6 秒（复制 + 打开副本 + 1:1 出图），10 张约 1 分钟；只支持模型空间，大于 A0 可打印区的图会报错；临时副本会短暂占用临时目录空间。
- 同一时刻只有一个 AutoCAD 自动化调用，工具之间会排队；面板重跑在 AutoCAD 忙时进入**进程级命令队列**排队（v0.43.0，C1，见文末 v0.43.0 段落）。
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
- `cad_part` 是 GB **简化画法**：齿轮齿形是每齿 3 段直线近似（不是渐开线）；齿数 6–120，其中 101–120 齿太密，只画分度圆/齿顶圆/齿根圆、不画齿形（返回 `meta.teethDrawn:false` 并 warning）；`pressureAngle`/`hubWidth` 只校验并记录在 `meta` 里，端视图不体现（显式传这两个参数时会 warning）。轴承剖面没有剖面线（需要时用 `cad_hatch` 在边界内补），标准件按经验比例近似、不带公差/表面粗糙度/技术要求；`label` 文字依赖当前文字样式的中文字形（裸新图默认 txt.shx 会显示 ?），旋转后文字自动保持水平。
- `cad_xref` 的 bind/repair 依赖 AutoCAD `-XREF` 命令提示序列，不同语言/版本若改变提示会失败（实现会超时按 Esc 恢复并报错，不会卡死）；bind 遇到符号冲突时 AutoCAD 可能把块改名（如 `name$0$xxx`）；`pack` 会覆盖目标目录里的同名参照文件。
- `cad_bench` 的耗时随机器与 AutoCAD 负载波动；`entityDumpMs` 是整图 LISP dump（含首次 COM 唤醒），`query100/query500/queryCount` 是缓存命中后的读取，`scanSampleMs` 仍保留逐图元 COM 采样作对照；基准只读、不保存图纸。
- 面板缩略图用 `cad_preview` 同一套 `-PLOT` 逻辑渲染**当前活动图纸**（不切换、不保存图纸；与预览一样，个别构建可能把图纸标记为已修改），固定 `hd`（1280×1080）档、只支持模型空间（纸布局会失败并在面板显示原因），首次生成约 4–8 秒、缓存 5 分钟；「导出操作报告」写到当前任务 `交付/操作报告-<时间>.md`，只含最近 100 条操作和 40 条出图。
- `cad_draw` 从 v0.20 起支持纸空间布局（直接写布局 Block，不切活动布局）；若某构建取不到 Block，会回退到「切布局」路径，此时 AutoCAD 可能给首次激活的布局自动补默认视口。
- `cad_query` 的 `bbox:true`/`window` 现在用一次 LISP `vla-getboundingbox` 批量取包围盒（不再逐实体 COM），大图也明显变快；`what:"bbox"` 一次最多 500 个句柄。`what:"text"` 从整图 dump 过滤，深翻页仍从头扫描匹配项，只给 `truncated`/`nextOffset`，不返回 total。`entities` 的 `truncated` 在未截断时现在显式返回 `false`（v0.28 之前该字段只在截断时出现）；`LWPOLYLINE` 的 `vertexCount` 修正为真实顶点数。
- `cad_query`/`cad_edit filter`/`cad_layer move`/`cad_dim list` 依赖 worker 内的整图 dump 缓存（最多 4 张图、10 分钟）：同一图纸未修改时复用；插件写操作会主动清缓存，外部手动改图靠图纸指纹判断（DBMOD 是“已修改”标志而不是计数器，所以极端情况下已置位后的小改动可能等 TTL/重载才失效）。缓存只存在常驻 worker 进程内，worker 重启后失效。`dump.lsp` 必须和 `cad-worker.ps1` 同一目录，移动插件时要一起带走。
- `cad_inspect` 的文字压线/圆重叠是近似检测：文字宽度按字高估算，可能误报/漏报；重复图元按类型+图层+主要几何字段判定（圆弧暂不比较起止角、文字暂不比较旋转），不同圆弧/同位置不同旋转的文字也可能被列为重复；用 `overlapChecks:false` 关闭重叠检测。info 提示默认折叠，`verbose:true` 才返回。
- `cad_lisp` 的 `acadMs` 是 LISP 内 `MILLISECS` 壁钟差（1 ms 分辨率），极短代码可能显示 0–16 ms（含 load 文件开销）；`file` 模式只接受 `.lsp`/`.lisp`。
- `cad_command` 的只读白名单只覆盖常见只读命令；命令串里混入修改类命令时仍按修改类备份。只读判定按每个元素内的**每一行**独立进行（v0.34.1 起），用 `\r`/`\n` 拼接或同一行串联的修改命令不会再被误判为只读而跳过备份。`(load ...)` 表达式会被预检直接拒绝（请用 `cad_lisp`）。
- `cad_batch_plot` 的 `previewPng` 只支持模型空间批量；`layouts` 模式会忽略并 warning；开启后每张多约 3–6 秒。
- AutoCAD 弹「已经在处理作业」时，插件会尝试 Esc+Enter 清理打印/发布作业消息框；若是用户手动同时发起打印，仍可能需人工点一次「确定」，或调用 `cad_connect {recover:true}` 解卡。
- `cad_symbol` 是简化画法（按 GB 比例近似），生成普通图元而不是块；箭头和基准三角形的实心填充依赖 `cad_hatch`，填充失败会在 `warnings` 里说明。形位公差符号是用线段/圆近似画的（避免依赖 GD&T 字体），不是标准符号字形；中心孔标记是简化标注，正式交付仍建议核对 GB/T 4459.5 的写法；`centerHole` 默认说明文字是中文，裸新图的默认文字样式（txt.shx）没有中文字形会显示成“???”，请先套 `cad_standard` 的 GB/SONG 文字样式。
- `cad_text` 只处理模型空间，不处理标注文字、ATTDEF 和块定义内部的文字；MTEXT 按存储原文匹配（含格式码）；跨图纸按文件保存，已打开且有未保存修改的文件会一起保存（有 warning）。
- `cad_bom` 只导出模型空间的带属性块和 AutoCAD 表格；用普通线和文字拼出来的“表格”不会被识别（可先用 `cad_rename`/`cad_text` 或做成带属性块）。CSV 单元格里的换行会被 XML 化成一格，需在 Excel 里再排版。
- `cad_standard` 只改图层/线型/标注/文字样式，不会把已有图元从 0 层挪走；`apply` 后 GB 会成为当前标注样式；线型载入依赖本机 `acadiso.lin`/`acad.lin`；HIDDEN 图层里用 `DASHED`，若图纸要求其它虚线线型需自行调整。`check` 目前对标注样式只核对是否存在，不比较 `DIMTXT`/`DIMASZ` 等实际值（尺寸/箭头被改坏时可能仍显示 ok，属已知待修项）。
- `cad_pdf` 只支持经典 xref 表的 PDF（AutoCAD“DWG To PDF”和本插件生成的都满足）；**加密 PDF 会明确报「不支持」**（请先另存为未加密 PDF），扫描件式异常结构可能报错；`extract` 会复制页面共享资源，单页文件可能比源文件还大；不处理表单域、数字签名和 PDF/A 要求。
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
- `cad_bom` 的 xlsx **回写默认自动挑工作表**：不传 `sheet`/`sheetIndex` 时按表头识别得分选最像明细表的那张（返回 `inputMeta.sheet`/`sheetAuto`），可用 `sheet`/`sheetIndex` 强制指定；不支持老式 `.xls`；合并单元格按左上首个单元格读取；xlsx 导出仍是基础格式（无公式/图片）。
- `cad_package` 的 `watermark` 只支持 Latin-1 字符；页码/水印会叠加到最终 PDF 的所有页（含封面和目录页）。
- 面板内嵌 PDF 预览由宿主调用 Windows 自带的 `Windows.Data.Pdf`（通过 Windows PowerShell 5.1）把页面渲染成 PNG：首次打开某页约 0.5–1.5 秒，之后按文件修改时间缓存；渲染结果是图片，**不能选中文字/搜索**；文件被移动或损坏时显示「渲染失败」，可改用下载。仅 Windows 10/11（含 PowerShell 5.1）可用，`powershell.exe` 被禁用时 PDF 卡片退回下载。
- 面板缩略图：PNG 直接显示；PDF 显示服务端渲染的首页，`cad_batch_plot` / `export_pdf` 的 PDF 也可以点开翻页。`?download=1` 仍走 attachment；桌面端不提供新窗口。
- `cad_pdf` 的 `rotate`/`reorder` 只做页面级变换：页面注释不深拷贝、不支持加密 PDF、重排会重建 `/Info`；书签层级会压平为一级。
- `cad_plot_style` 的 `style` 只改布局页面设置，不改图层/图元的打印样式名；`PSTYLEMODE` 不匹配（CTB 图套 STB）时 COM 会逐布局拒绝，需先 `CONVERTPSTYLES`；`paper` 需要布局的打印设备支持对应 ISO 图幅，否则只在结果里 warning。
- `cad_snapshot` 的快照是磁盘上最后一次保存的版本：未保存修改进不了快照；`restore` 会关闭已打开的目标图纸并丢弃其未保存修改（有 warning）；打开中的目标可能留下两份内容相同的 `restore-before`；旧版无 `.json` 的备份需要显式 `target` 才能恢复；`prune` 只清理当前任务的 `中间/备份`。
- `cad_batch_plot` 的进度与取消只在面板（Web GUI）里可见/可点；取消在“当前这张图完成后”生效，不是强杀 AutoCAD 打印任务；一次性 worker 模式没有进度帧。
- `cad_bom` 的 xlsx 解析只支持 OOXML（`.xlsx/.xlsm`），不支持老式 `.xls`、ZIP64、加密工作簿、公式计算（只取缓存值）、日期/百分比格式转换；表头识别是启发式，识别错时用 `headerRow`/`sheet` 强制指定；`fillMerged` 会把纵向合并的文件值复制到每一行。
- `cad_batch_plot` / `cad_package` 的图名自动读取：先看带属性的 INSERT 块（TITLE/图样名称/DWGNO 等标题类标签，Model 与纸布局都扫，按标签权重打分、低于最低分的候选不采用），读不到再回退 TEXT/MTEXT 的“线+文字标题栏”启发式（v0.35.0 起）；两者都是启发式，可能读错或读不到，此时回退 `titles`/`titleMap` 或文件名，交付前可用 `cad_title` 抽查。`titleTag` 指定但没匹配到属性时会回退文字启发式并 warning。`titleMap` 的键按文件名或去扩展名匹配（大小写不敏感），同名不同目录时请用数组 `titles`。
- 面板「常用命令」重跑只对 v0.21 之后记录的操作生效（旧记录没有参数快照）；白名单外的工具不出现按钮/接口返回 409；单次参数快照上限 12KB，超限不可重跑；C1 起有长任务/打包/体检/回滚/别的重跑在跑时，重跑不再被拒绝而是进入命令队列排队（设 `DSH_AUTO_CAD_NO_PANEL_QUEUE=1` 可恢复旧的 409 行为）。
- 面板「最近出图」会在每次刷新时自动剔除文件已不存在的记录（任务/临时目录清理后不再留破图）；图片加载失败时卡片显示「文件已删除」占位，不再出现损坏图标。
- 面板删除任务不可撤销：默认只清面板历史，选「连同输出文件删除」会递归删除 `CAD输出/<任务>/`（删除前会校验路径在输出根目录内）；正在运行的长任务期间禁止删除。删除后若任务仍是工作区当前任务会清空当前任务标记。
- 缓存只在当前插件进程内，重载插件即清空；命中缓存仍要花约 0.1–0.3 秒读 fingerprint。`view="display"` 的预览不缓存；`query` 结果超过约 1.5 MB、`review` 原始 dump 超过 8 MB 时不缓存；预览缓存最多 8 张、单张不超过 8 MB；缓存命中不会产生新的面板出图记录。
- 国标模板只包含 A1–A4（不含 A0/加长幅面），标题栏为通用 GB 格式；如果目标目录中已有同名 `GB-A*.dwt`，插件会跳过而不覆盖。卸载提示只在“插件目录已被删除”时触发；如果先停用插件、之后再移除 bundle，可能不会再弹提示（模板会保留，可在 `%LOCALAPPDATA%\dsh-auto-cad\gb-templates-installed.json` 查看插件安装记录并手动清理）。
- 面板客户端改动（任务重跑 UI）后需要刷新页面（`Ctrl+R` 或「重载插件」）才能看到。

- **备份是 fail-closed 的**：会改图的写操作（`cad_edit`、`cad_command`、`cad_draw`、`cad_layer move`、`cad_dim`、`cad_text`、`cad_batch_attr`、`cad_clean`、`cad_fonts`、`cad_bom` 回写/写表、`cad_standard`、`cad_rename`、`cad_plot_style`、`cad_hatch`、`cad_symbol`、`cad_part`、`cad_frame`、`cad_xref`、`cad_transaction begin`、`cad_file clear`/`close discard` 等）在备份失败时会直接中止（错误码 `BACKUP_FAILED`），不会在没有备份的情况下改图；从未保存过的图纸没有磁盘备份可做，此时依赖 AutoCAD 自身撤销栈。显式的 `cad_file save`/`save_as`/`export_dxf` 属于保存/导出动作，不另做快照（AutoCAD 自己维护 `.bak`）；`cad_lisp` 执行任意代码、无法预判是否改图，也不做自动快照。v0.34.1 起更严格：读不到图纸路径、或图纸路径存在但源文件不在磁盘上（网络盘断开、长路径权限不足等）也会直接 `BACKUP_FAILED` 中止，而不是静默跳过备份。`DSH_AUTO_CAD_NO_BACKUP=1` 可整体关闭备份（此时风险自担）。
- **LISP 中断后的 SECURELOAD**：`cad_lisp` 执行期间会把 `SECURELOAD` 临时设为 0；若被 Esc/超时/取消打断，下一次 `cad_*` 调用会按 `%TEMP%\dsh-cad-secureload-<会话tag>.json` 恢复原值并给出 warning（tag 每进程固定，避免多开 DSH 时互相覆盖）。极少数死循环 LISP 仍可能让 AutoCAD 停在忙状态，此时需要手动结束 AutoCAD（journal 会保留，重启后首次调用可恢复）。
- **`cad_file export_pdf` 与未保存修改**：命令行的 `-PLOT` 会把图纸标记为已修改（`Saved` 只读、无法恢复；页面设置本身不会被写入），所以插件对「已保存且未修改」的图纸在临时副本上出图：副本同目录优先（保留相对外部参照），其次 `%TEMP%`，出图后关闭并删除，原图完全不动。有未保存修改或从未保存的图纸只能就地出图，出图后仍是「已修改」状态；结果的 `drawingModified` / `temporaryCopy` / `sourceUntouched` 字段会说明走了哪条路径。
- **打印设备与对话框**：`export_pdf` 默认设备 `DWG To PDF.pc3`；换成非文件类绘图仪时命令行提示序列会不同，插件会报「停在哪个提示」并自动按 Esc，不会把 AutoCAD 卡在提示符上。以前 COM `PlotToFile` 在部分 AutoCAD 2026 安装上会卡在「打印作业进度」对话框（PDF 已生成但命令不返回），现在不再使用该路径；万一仍看到打印对话框，点「取消作业」或用 `cad_connect {recover:true}`。
- **出图临时文件与占用**：AutoCAD 出图时会把 PDF 交给系统默认 PDF 处理器（例如 WPS PDF），被打开的文件在会话内不能删除/覆盖。`export_pdf` 因此先写 `%TEMP%\dsh-cad-plot-<id>.pdf` 再复制成交付文件：交付的是新副本，可以重复导出覆盖；临时文件可能暂时删不掉（插件每次导出会重试清理 10 分钟前的旧文件，退出 AutoCAD/阅读器后系统也会清 `%TEMP%`）。若目标 PDF 正被阅读器打开，会报 `FILE_LOCKED` 并提示关闭阅读器或换路径。v0.34.1 起先写临时文件、校验通过后才原子替换目标：参数/图幅/布局错误不会再先把上一版交付物删掉。
- **`cad_file export_dxf` 与文档关联（v0.34.1）**：改为在磁盘 DWG 的临时副本上导出 DXF，不再用 `SaveAs` 把当前文档重指向 `.dxf`。因此导出后 `save`/自动备份仍针对原 DWG；图纸有未保存修改时，DXF 只包含磁盘上最后一次保存的版本（结果带 warning，需先 `cad_file action=save` 才能包含最新修改），从未保存过的图纸会直接报错。
- **`cad_preview` 的输出路径（v0.34.1）**：`path` 不是 `.png` 结尾时会自动补 `.png`；`window` 裁切和缓存写回都只写 `.png` 文件，不会再用 PNG 数据覆盖 `.dwg` 等非图片文件。
- **`cad_package` 的版本与重名（v0.34.1）**：`dwgVersion` 仅接受 `native`/`2018`/`2013`/`2000`（其它值直接报参数错误，不再拼进输出目录名）；同名不同目录的图纸会自动加 `-2`、`-3` 后缀，不再互相覆盖；`counts.dwg`/`counts.dxf` 是实际落盘数，全部失败时工具直接报错。

## v0.35.0 新增/变化的行为限制（P1 修复批次）

- **review/diff 的大图截断**：单个布局最多分析 20000 个图元，超出时 `cad_inspect` 返回 `truncated:true`/`reportedEntities` 并给 warning；`cad_diff` 的 section 增加 `reportedEntities/readTruncated/truncated`，截断时不会再给出「没有差异」的暗示。
- **review 的布局处理**：布局名大小写不符会自动换成图纸里的真实布局名；布局不存在时明确报 `LAYOUT_NOT_FOUND`（此前返回 0 图元 + healthy 的假体检）。布局名里的通配符（`# . @ [ ] ~`）会被转义，不会再把多个布局混在一起。
- **长 MTEXT**：dump/review 现在会拼接 MTEXT 的全部组码 3 + 组码 1，>250 字符的多行文字不再被截断（`cad_query what=text`、`cad_inspect`、`cad_diff` 受益）。
- **`cad_batch_plot`**：临时副本优先放源图同目录以保留相对外部参照（目录不可写才退 `%TEMP%` 并 warning）；按 `INSUNITS` 换算真实毫米后再选图幅，非 mm 图纸不再按图形单位当毫米；`media` 覆盖时纸张小于图形范围会报错而不是静默裁掉；`layouts` 模式忽略 `titles/titleMap/titleFromTitleBlock/titleTag/media` 时会 warning；图纸有重名时 `Find-OpenDocument` 报错而不猜第一张。
- **`cad_layout`**：`create` 的 `landscape` 真正决定 canonical media 与图幅（A4 默认纵向），返回 `orientation/requestedLandscape`；`viewport` 不再默认 A3，而是用布局自身 media 的尺寸（可显式传 `paper` 覆盖，方向跟随布局）；先建新视口成功后才删旧视口，失败会回滚并报错。
- **`cad_xref`**：`list` 对 UNC/映射网络盘参照不做 `Test-Path`（避免触发 SMB 认证），返回 `remote/unverified/pathKind/reason`；`pack` 拒绝网络/UNC 参照；`repair` 的 resolved 同语义。
- **`cad_text`**：`save:false` 或保存失败时不再 `Close($false)` 丢弃修改，图纸保持打开并在 `leftOpen` 中返回；保存已打开且有未保存修改的图纸前给 warning。
- **`cad_clean`**：重复判定键补充 Z/旋转/宽度因子/样式/对齐/MTEXT 71/LWPOLYLINE bulge/宽度/标高；`steps:[]` 明确报错（不再当作全部清理步骤）。
- **`cad_layer move`**：非 dryRun 一次最多迁移 2000 个图元（超出报错并提示分批），并加撤销标记。
- **CSV/XLSX**：`cad_bom` 读取 CSV 会检测 UTF-8/UTF-8 BOM/UTF-16LE/GBK 编码，扩展名与 `format` 冲突会报错；导出 CSV 会对 `= + - @` 开头的单元格做公式注入转义；`headerRow` 越界在任何写入前报错。xlsx 解析增加条目数/解压大小/压缩比/行数/合并区域硬上限，超限报错（不再 OOM）。
- **`cad_pdf`**：加密 PDF 明确报「不支持」；增量更新 PDF 的 xref 现在新段优先并保留 generation；页范围先校验后展开（`1-999999999` 之类直接报错）；stamp 补偿页面 `/Rotate` 并合并继承资源；`readPdfPageBox` 取页序第一页。
- **`cad_preview` 的坐标换算**：`origin` 现在包含居中留白（letterbox）的偏移，`px=(x-origin[0])*scale` 在非等比裁切下也成立。
- **发版脚本**：无令牌/仓库不可读时预检直接阻塞（只推送不建 Release 需显式 `--no-release`）；远程 tag 缺失、Release 被跳过会计入 failures 并以非 0 退出；`--remote=` 空值报错；commit 失败会还原 `package.json`；临时目录会清理（`--keep-tarball` 保留）。

## v0.36.0 新增/变化的行为限制（P2 修复批次）

- **参数契约（37 个工具）**：每个工具的 schema 现在声明必填项、枚举、数值范围、数组长度，并在根级加 `additionalProperties: false`——**未声明的参数会被直接拒绝**（此前会被静默忽略）。参数不合法时宿主返回错误码 `INVALID_ARGUMENT` 与中文原因，不会下发到 AutoCAD。数值范围示例：`cad_query.limit` 1–1000、`cad_diff.tolerance` 0–1000、`cad_pdf.fontSize/numberSize` 4–500、`cad_undo.steps` 1–20、`cad_bench.sample` 50–5000、`cad_snapshot.keep` 0–200、`cad_inspect.maxSamples` 1–50。
- **坐标与尺寸数组**：`position`/`insertion`/`displacement`/`base`/`p1`/`p2` 必须恰好 2 项，`window`/`bounds`/`viewCenter` 之外的窗口/边界必须恰好 4 项；缺项不再静默补 0（会报参数错误）。`scale`/`rowHeight`/`colWidth` 等必须为正数。
- **空数组**：`cad_clean.steps`、`cad_text.types`、`cad_draw.entities`、`cad_command.commands`、`cad_layer.layers`、`cad_batch_plot`/`cad_package`/`cad_batch_attr`/`cad_plot_style` 的 `paths`/`drawings` 传空数组会报错（不再回退成"全部"或静默成功）。
- **`cad_edit`**：`action:"set"` 必须传非空 `props`（至少一个可识别属性，拼错属性名会报错）；`handles` 与 `filter` 只能二选一；`move/copy` 需要恰好 2 项 `displacement`；`rotate` 需要有限角度；`scale.factor`、`props.height` 必须 > 0；`props.lineweight` 用合法枚举值。
- **`cad_layer`**：`update` 遇到不存在的图层默认报错（该条进 `failed`、结果 `ok:false`），不再静默新建；需要自动新建时显式传 `createMissing:true`。`color` 限 1–255，`lineweight` 只接受合法枚举，属性写入失败会计入 `failed` 而不是只给 warning。
- **`cad_draw`**：`entities` 一次最多 1000 条；整批包撤销标记（返回 `undoMarked`，超时被杀也能一次 UNDO 回退）；`arc` 支持 `angleUnit:"deg"`（默认弧度，未声明单位且 |角度| > 2π 时给 warning）；`polyline.points` 每个点必须是 2–3 个有限数字，`block.scale` 数组只允许 2/3 项；缺省数值字段（字高、半径、圆弧角度等）传 null/非数字会报错而不是补 0。
- **属性（ATTRIB）与旧式多段线**：`cad_query what="text"` 现在能搜到块属性里的文字（标题栏/明细表参数）；`what="entities"/"count"` 的图元数与索引不含属性行（count 新增 `attributeCount`）。`cad_inspect` 新增顶层 `attributes`（`handle/layer/text`，最多 200 条）+ `attributeCount`，不计入 `entities`/`count`/`reportedCount`。旧式 `POLYLINE`（2D/3D/网格）在 `cad_query entities` 中返回 `points`（2D 对或 3D 三元组）与 `vertexCount`；`cad_inspect` 的旧式多段线坐标按 2D 对输出。
- **`cad_connect.acadPath`**：必须是 `acad.exe` 的完整路径且真实存在；`.bat/.cmd/.ps1/.vbs/.js/.wsf/.hta/.msi`、目录和其它 exe 会被拒绝（错误在启动 PowerShell 前返回）。有注册表安装记录时还要求位于 AutoCAD 安装目录/Program Files 下。
- **路径**：相对输出路径不允许用 `../` 逃出当前任务目录（需要外部路径请直接传绝对路径）；`cad_diff.reportName` 只取文件名并强制 `.html`，报告固定落在当前任务 `中间/`；`cad_file` 的 `export_pdf`/`export_dxf`/`save_as` 会强制/自动补齐对应扩展名，冲突扩展名报错，`version` 只接受白名单。
- **面板安全**：面板路由现在要求会话 token（页面自动携带，`x-dsh-cad-token` 头或 `?token=`；用户无需操作），并只接受本机环回地址（`127.0.0.1`/`localhost`/`[::1]`）与同源请求——**用局域网 IP 或其它主机名打开 DSH 时面板接口会 403**；token 随插件进程变化，失效时刷新页面即可。`/file`、`/thumb`、`/pdf-preview` 只服务"记录在案且位于任务输出根（`CAD输出/`）内"的文件：用绝对路径输出到任务根外的交付物仍保留在面板记录里，但不提供预览/下载（403 `file is outside the task output root`）。`/file` 改为流式读取，大文件不再整本进内存。
- **多会话互斥**：默认只允许一个 DSH 会话在同一时刻驱动 AutoCAD——锁只在**单次调用期间**持有，调用结束即释放，所以另一个会话可以在本会话空闲时正常接管；如果另一个会话正在调用中，本会话会收到 `AUTOCAD_LOCKED`（中文提示：等对方这次调用结束再重试）。确实需要并行时设 `DSH_AUTO_CAD_ALLOW_MULTI_INSTANCE=1`（风险自担：两个会话可能互相打断命令），此时结果 `warnings` 里会出现 `AUTOCAD_LOCK_BYPASSED`。`%TEMP%` 的 secureload/pending-vars/plot-vars/recover 状态文件按会话 tag 隔离，多个 DSH 进程不再互相覆盖；新会话找不到自己的文件时会取**最新**的同类 pending 文件恢复，因此 Host 崩溃/重启后 SECURELOAD、FILEDIA/BACKGROUNDPLOT 与 `cad_command` 变量仍能被恢复。`dsh-cad-transaction-*.json` 里上一次会话遗留的未提交事务会在插件加载时被接管并给 warning，可用 `cad_transaction rollback/commit` 清理（不会自动回滚）。面板历史（`panel-state.json`）改为文件锁 + 读回合并：两个会话同时写入时按 `at` 时间合并、保留双方最新记录（各上限仍是 100 条操作 / 40 条出图），锁被占用超过约 2 秒时本次跳过写并 warning（不影响 CAD 调用）。
- **事务与超时预算**：插件加载时若发现上一次会话（Host 崩溃/重启后）留下的未提交事务（`dsh-cad-transaction-*.json`）会接管并 warning，可用 `cad_transaction rollback/commit` 清理；本次会话自己的孤儿事务只在确认 AutoCAD 进程仍存活时尝试回滚。`cad_transaction rollback/commit` 失败会保留事务与状态文件供重试（结果带可重试提示），成功才清除。每次调用的总耗时受工具 `timeoutMs` 预算约束：预算不足时会跳过 GB 模板安装（给 warning）、不再对 `AUTOCAD_BUSY` 做满额外的恢复重试，直接返回原始错误而不是超时。
- **请求数上限**：`cad_batch_plot` 模型模式 `paths+drawings` 一次最多 500 张、`layouts` 模式最多 200 个布局页；`cad_package.paths` 最多 500 张。超限会报中文错误，请分批/分包。
- **临时文件与缓存**：插件加载时清理 `%TEMP%` 里超过 24 小时的 `dsh-cad-*` 临时文件/目录（`DSH_AUTO_CAD_NO_TEMP_CLEANUP=1` 可关闭；事务标记 `dsh-cad-transaction-*` 不参与清理，由插件加载时的孤儿扫描接管）；PDF 页面预览缓存按数量和总字节做 LRU（保留最近使用的最多 500 个、合计不超过 512 MiB），渲染失败的临时 PNG 会清理。`cad_package` 的 zip 改为流式写盘：单文件 ≤ 2 GiB、整包 ≤ 4 GiB、条目 ≤ 10000，超限报中文错误（请分卷交付）。
- **PDF 页数与上限**：面板统计 PDF 页数改为 `readPdfPageCountFromFile`——先读尾部 512 KiB 的页树 `/Count`，读不到再按 1 MiB 分块扫描 `/Type /Page`（默认最多扫描 256 MiB，超限报错）。`stamp` 的字号限 4–500 pt（越界报错，不再静默夹取）；写入 PDF 的所有数字必须是绝对值 ≤ 1e9 的有限数；书签树/命名目标树上限 20000 个节点、深度 20、每层 500，环形引用跳过。
- **PNG / XLSX 上限**：PNG 解码按 IHDR 期望尺寸限制解压输出（超出即「疑似压缩炸弹」），像素上限 64M（decode/encode/crop 都校验）；xlsx 的 zip 中央目录越界、条目越界、重复条目名都会报错（此前重复条目静默取后者）。
- **零件参数**：`cad_part {type:"key"}` 要求 `length ≥ height`；`gear` 要求 `hubDiameter > bore` 且 `hubDiameter ≤ 齿根圆直径`，键槽深度超过 `(轮毂-轴孔)/2` 时自动收紧并在 `meta.keywayRequestedDepth`/`keywayDepthClamped` 标注；`spring` 要求 `wire < meanDiameter` 且 `freeLength > 簧丝×(turns+2×endTurns)`。
- **发版脚本与 CI**：`npm pack` 在 TEMP/用户名含空格时可正常发版（cmd 引号修复）；Release 说明在 CHANGELOG 段落缺失时能正确回退到 git log；新增离线回归 `scripts/test-release.mjs`。CI 增加 PowerShell 5.1 与 7 双 AST 解析、worker/LISP 的 ASCII-only 与 `gb-uninstall-prompt.ps1` 的 BOM 门禁，以及 `workflow_dispatch` 的 `integration` 开关（默认关闭，需要自带 AutoCAD 的 runner）。

## v0.37.0 新增/变化的行为限制（P3 修复批次）

- **`cad_query` 的 `refresh` 与文字匹配**：`refresh:true` 现在同时绕过宿主缓存与 worker 内的整图 dump 缓存（工具描述「强制重新查询」成立）；`what:"text"` 的 `contains` 改为匹配**可见文本**（MTEXT 的格式码先剥离），返回 `containsMatchesVisibleText`/`textIsRaw` 说明口径。深翻页仍从头扫描匹配项。
- **`cad_status` 的未打开图纸状态**：AutoCAD 已启动但一张图纸都没打开时返回 `connected:true`、`document:null`（带 `note` 与 warning；宿主内部 ping 也返回 `document:null`，`ping` 不是对外工具），不再等约 15 秒后报「未连接」。
- **`cad_file clear`**：`save:true` 且部分图元删不掉时**不保存**，结果带 `partial:true`/`saveSkipped` 并给 warning（避免把半清空的图纸写盘）。
- **`cad_connect`**：`timeoutSeconds` 限制 5–180 秒，宿主看门狗按同一时限（默认 180s，不再固定 230s）；`visible:false` 对**本次启动**的实例真正生效（已有实例只在 `visible:true` 时强制显示）。显式的 `DSH_AUTO_CAD_SHELL` 选择不再弹 PowerShell 7 提示；指向不存在的路径/非 PowerShell 可执行文件会回退，并在 `cad_status` 的 issues 与 `host.powershell.forced` 里给出诊断。
- **`cad_frame`**：`insertion` 必须恰好 2 项；边距必须有限且非负，左右/上下之和不得超图幅；`titleBlock:true` 时内框宽至少 180 mm（否则中文报错），不会再画出纸外或内框颠倒。
- **`cad_standard`**：`apply` 会清除文字样式的多余大字体（`applied` 项新增 `oldBig/expectedBig`），未收敛时给具体项 warning；`check` 对**标注样式**只核对存在性（DIMTXT/DIMASZ 等被改坏不会报错），图层颜色比较考虑关闭状态（负颜色索引）。
- **`cad_fonts`**：`mapping` 的键按「原串/文件名/去扩展名+扩展名」归一化匹配；映射目标字体不存在时写进 `errors`，不再静默回退。
- **`cad_hatch`**：`point` 模式无论当前活动布局是什么，都切到模型空间创建填充（结束后恢复原布局），内部点按 WCS→UCS 转换，返回 `space:"Model"`；`entmod` 失败会回滚并报错。
- **`cad_rename`**：仅大小写不同的改名不再被判为 `same` 静默跳过；AutoCAD 拒绝时经临时名重试。
- **`cad_xref repair`**：成功判定改为「解析后的绝对路径一致」，AutoCAD 规范化存储形式（斜杠/大小写）只给 warning，不再把成功记成 failure。
- **`cad_part`**：parts 构建器的 warning 会透传给 `warnings`（齿轮 101–120 齿不画齿形、`pressureAngle`/`hubWidth` 只记录等）；`bearing` 的 `balls` 必须是 3–40 的整数，端视图下钢球会重叠时直接报错（不自动降球数；默认按 6–12 估算）；`shaft` 的键槽必须落在端部倒角以内的有效区间（否则中文报错/自动夹取）；`requirePositive` 只接受数字或纯数字字符串（布尔/数组/对象报错）。
- **`gb-templates`**：清单读取会剥离 UTF-8 BOM；模板目录暂时不可达（如网络盘）时保留清单记录不再剪掉；AutoCAD 2025 的模板目录映射修正为 `R25.0`（2026 为 `R25.1`）。
- **中断恢复的陈旧标记**：recover marker 超过 10 分钟、或 AutoCAD 进程在标记之后才启动时，下一次调用**只清标记不再盲按 Esc/Enter**（提示用 `cad_connect {recover:true}` 手动解卡）；`export_pdf` 每次导出会清理 10 分钟前的 `%TEMP%\dsh-cad-export-*`，临时副本删不掉时 warning 给路径；worker 启动时清理超过 10 分钟的 `dsh-cad-dump-/review-*.txt` 与 `dsh-cad-lisp-*`。
- **`pdf-render`**：按页面尺寸估算渲染高度，超过 24 MP 像素上限时自动降宽并输出 `WARN`（宿主 30 秒超时仍是最终兜底）。
- **插件配置**：`DSH_AUTO_CAD_OUTPUT_DIR` 只接受单层相对目录名（绝对路径/`..`/通配字符会中文告警并回退 `CAD输出`）；任务名会处理 Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）并在 slug 碰撞时加 `-2/-3`，不再静默合并不同任务；`__proto__` 之类的任务名不再破坏面板历史。
- **`npm run test:all`**：现在等于「离线 + 集成」（自动设置 `DSH_AUTO_CAD_IT=1`，AutoCAD 不可达时整条命令失败），不再静默只跑离线。

## v0.38.0 新增/变化的行为限制（P4 修复批次）

- **`cad_inspect` 的 review 截断**：review 仍最多分析 20000 条图元，但结果现在返回 `reportedCount`（本次实际分析条数）、`totalCount`（布局真实总数）、`entityLimit`（20000）；`reportedCount` 的语义从「真实总数」改为「实际分析数」（旧 worker 缺 `totalCount` 时宿主按旧语义兼容读取）。截断时 `warnings` 给出提示。
- **`cad_query` 的 window 查询**：改为按空间顺序分块流式扫描（页满即停，不再对全部匹配图元逐块求 bbox），返回 `windowScan{candidates,scanned,limit,candidatesTruncated}`；无过滤条件的 window 查询每页候选上限 12000，触顶时 `nextOffset` 继续翻页并 warning。
- **`cad_clean` 的重复检测**：重复键扫描改为排序去重（O(n log n)），**删除只在扫描完整后执行**——超时/中断时图形不会被改一半（错误会说明这一点）。重复判定字段口径不变。
- **`cad_edit` 的 `handles`/`set`**：`handles` 自动去重（返回 `duplicates` 计数并 warning）；`set` 的未知属性键直接报错，图元不支持某属性时在写入前失败，写入中途失败按逆序回滚并报告；`cad_dim` 的 `handles` 同样去重。
- **`cad_layer` 批量操作**：`create/update` 逐图层独立执行，失败项进 `failures[]` 并继续处理其余；dryRun 返回 `wouldCreate` 计数。
- **`cad_text` / `cad_batch_attr` 的扫描**：LISP 扫描改为临时文件逐行输出（不再整段字符串累积），行格式与结果字段不变；超大图不再因 O(n²) 拼接撞超时。
- **`cad_layout viewport`**：数值参数统一用不变区域格式写入 LISP，逗号小数区域下也能创建视口。
- **`cad_standard check` 的标注样式**：从 DIMSTYLE 表记录实测 DIMTXT/DIMASZ/DIMEXE/DIMGAP（`dimStyle.actual/expected/mismatches`，容差 1e-4），不再把期望值当实测值回显；`apply` 的错误计入 overall 失败（`overallOk=false` + warning）。
- **`cad_bom writeback`**：分块提交（15 行/块，150 秒预算守卫），结果返回 `rowsWritten/rowsCompleted/failures`（`status` ∈ `not-found`/`not-block`/`block-mismatch`/`write-failed`）；**句柄模式也校验「块名」列**（与句柄实际块名比较，不一致记 `block-mismatch` 且不写入）；超时错误会说明「内存文档可能已改、未保存」。`cad_bom table` 的 layer/style 设置失败会删除新表并报错，成功时返回实测值。
- **`cad_plot_style apply`**：结果新增顶层 `saved`；`save=false`（或 Save 失败）时给出「仅内存、关闭后丢失」warning，Save 失败计入 `failures`；被工具打开且仍有未保存改动的图纸会保留打开（`leftOpen`），不再 `Close($false)` 丢弃。
- **`cad_xref`**：存储路径与图纸目录都解析不到时，按 AutoCAD 支持文件搜索路径（findfile）解析，返回 `resolvedVia`；UNC/网络路径不做探测（避免触发 SMB 认证）；`pack` 只经搜索路径找到的参照会打包并 warning；经支持路径解析到网络位置的参照按「远程/未验证」上报，不会被复制。
- **「AutoCAD 运行但拒绝自动化」**：`cad_connect`/`cad_status` 现在区分「未运行」与「进程在但拒绝自动化」（`AUTOCAD_BUSY` + `attachFailure{category,hresult,processId}` + recover 提示），不再建议 `start:true` 起第二个实例；`recover` 在进程存在时会先按 Esc 再重试挂接。
- **LISP 通道编码**：LISP 源码/结果/DXF 按系统 ANSI 代码页（ACP）编解码，默认 CP936 兜底；非 936 系统区域设置下中文路径/文本不再乱码（936 环境行为不变）。
- **LISP 超时**：看门狗超时错误固定说明「AutoCAD 内 LISP 可能仍在运行，不要立即重发」；宿主映射为 `TIMEOUT` 错误码。
- **`cad_pdf merge/extract`**：保留间接 `/OCProperties`（图层定义与 OFF 状态，与 reorder 一致；单一图层来源时按引用保留，多来源合并时重建内联 `/OCProperties`，`/D` 中除 Order/OFF 外的配置项不保留）；merge/extract/reorder 重建扁平页树时把继承的 `/MediaBox`、`/CropBox`、`/Resources`、`/Rotate` 显式写入每页（间接值会解析成实际数值）。
- **面板**：工具执行期间（含多步工具）面板缩略图刷新跳过；C1 起重跑改为进入命令队列排队（旧行为可用 `DSH_AUTO_CAD_NO_PANEL_QUEUE=1` 恢复 409「有工具正在执行」）；`cad_bom writeback` 的 `failures`/`blockMismatched`/`rowsWritten` 与 dryRun 的 `blockColumn`/`blockValidation` 透出到宿主结果。
- **重复检测口径**：`cad_inspect` 的重复项拆为 `duplicate-entity`（高置信）与 `duplicate-entity-uncertain`（低置信；ARC/TEXT 缺起止角/旋转/对齐；低置信项单独出现时仍以 warning 显示，与高置信项同时存在时降为 info，需 `verbose:true` 查看）；与 `cad_clean`（在 LISP 侧比较完整 DXF 组码）口径不同，删除前建议先 `cad_clean {dryRun:true}` 核对。

## v0.38.1 新增/变化的行为限制（P4.1 收尾）

- **`cad_diff` 的缺失布局**：只有一侧存在的布局，worker 返回的 `totalCount` 为 `null`（此前写死 0）；宿主 `cad_diff` 输出不展示该字段，单侧缺失仍由 `missingBefore`/`missingAfter` 标记、`reportedCount` 为 0。
- **`cad_xref` 的解析顺序**：先做本地存在性检查，只有本地解析不到的参照才批量调用 findfile（支持文件搜索路径）；支持路径命中时优先采用图纸存储的原始拼写。行为与安全约束不变（UNC/网络路径不探测、不复制）。`repair` 的目标路径若只能靠「文件名」在支持路径里命中（该文件名不被任何本地已解析参照贡献），现在会报未解析——修复命令本身已执行，只是结果标记更保守。
- **`cad_clean` 的重复键**：多段线的顶点、凸度、宽度描述改为收集后两两归并拼接（单条多段线内不再 O(n²) 复制），重复判定结果不变。
- **附录文档**：`docs/architecture.html` 的版本与关键数字（工具数、core 子集、面板路由数、worker op 数）由 `test-catalog` 自动校验，数字或版本漂移会让离线测试失败。

## v0.38.4 新增/变化的行为限制（P5 收尾）

- **`cad_plot_style apply` 的保存失败**：不再整条报错。请求保存但没落盘时，worker 返回 `saved:false` + 新增顶层 `saveErrors`（`[{target,error}]`）+ `failures[{stage:'save'}]`，并**保留** `files`、`leftOpen`、逐布局结果与 `closed`——批量里其它图纸的结果不会丢。宿主 `cad_plot_style` 只为「请求保存但没落盘」补中文 `hint`（区分「存盘失败」与「图纸从未保存过」两种提示）；`save=false`（主动只改内存）**不补 `hint`**，它的提示是 worker 的英文 memory-only warning。worker 已经用英文 warning 说明过的场景（如 `saving ... failed`），宿主按措辞去重、不再重复中文 warning；旧 worker 或没有 warning 时才会补一条中文 warning。`saved=false` 但图纸从未保存过时，`hint` 提示先用 `cad_file save_as` 指定路径。`list`/`check` 结果结构不变（只增字段）。注意：`saved=false` 意味着**改动没有落盘**，关闭或丢弃图纸前请自行保存。
- **`cad_batch_attr` / `cad_text` 的值里的占位符字面量**：属性值或替换文本若本身包含 `__OUT__` 这类字面量，现在会**原样写入**。旧实现先把用户值插进模板、之后仍然替换 `__OUT__`，所以值里的 `__OUT__` 会被改写成行文件路径；现在所有占位符（含用户数据槽位与块名）在**同一次扫描**里替换，插入值不会被再次改写。行格式（INS/ATTR/EMPTY/DRY/SET/6 列）与结果字段不变。
- **LISP 中途出错时的返回**：`cad_batch_attr` / `cad_text` 的扫描/应用 LISP 现在用 `vl-catch-all-apply` 兜住，并**无条件关闭**行文件，再返回 `ERR <消息>`。因此中途出错得到的是明确的 LISP 错误文本（与原有错误语义一致），而不是「结果文件缺失」类现象或残留的文件句柄；`close` 本身失败也按错误返回（不会把截断的行文件当成成功）。被看门狗杀掉时残留的临时行文件仍由 `Clear-StaleTempFiles` 清理。
- **发版脚本（不影响运行时）**：`scripts/release.mjs` 升版本阶段中途失败（写 `package.json` 之后 `README.md`/`docs/architecture.html` 同步抛错）现在也会回滚；`restoreVersionFiles` 改用 options 对象，避免位置参数错序。
- **`cad_xref repair` 的支持路径命中口径**：保持 v0.38.1 的保守行为（目标路径只靠「文件名」在支持路径里命中、且该文件名不被任何本地已解析参照贡献时，结果报未解析），本版不改。
- **无属性块实例（`cad_batch_attr` / `cad_bom`）**：块实例没有任何属性时，AutoCAD 返回空 safearray，`vlax-safearray->list` 会抛 `无效索引`——此前这会让整个属性扫描/明细表扫描失败（`cad_batch_attr` 此前从未被集成测试覆盖，缺陷长期存在）。现在按「没有属性」处理：`cad_batch_attr` 扫描为该实例记 `EMPTY` 行、写回跳过它，`cad_bom extract/writeback` 跳过该实例，不再中断整批。
- **测试护栏**：`npm test` 现在会校验 worker 里所有 LISP here-string 模板（单引号 18 个 + 双引号 5 个，共 23 个）的括号平衡与 ASCII-only、用户数据槽位（恰好 2 个模板各 1 个 `__PAYLOAD__`）与行文件模板数量、所有「属性 safearray → list」转换都在 `vl-catch-all-apply` 内，以及架构页里所有源码文件名引用（不限于 `<code>` 包裹）都存在。

## v0.38.5 v0.38.4 复审文档整改（无行为变化）

- 本版只修正文档与测试护栏，**工具行为与 v0.38.4 相同**：
- **`save=false` 与 `hint` 的口径**：v0.38.4 段落曾写成「`save=false` 与『请求保存但没落盘』给不同的 `hint`」，实际 `hint` 只在「请求保存但没落盘」时设置（并区分「存盘失败」与「图纸从未保存过」）；`save=false` **不设 `hint`**，它的提示来自 worker 的英文 memory-only warning（中文 warning 按措辞去重后通常不再出现）。`docs/limits.md`、`docs/guide.md` 与 `CHANGELOG` 已改为与 `annotatePlotStyleResult` 一致。
- **测试护栏收紧（不影响运行时）**：`npm test` 的「属性 safearray 转换必须在 `vl-catch-all-apply` 内」改为精确统计「转换表达式」与「完整 guarded 形状」数量并要求相等（不再用字符窗口启发式），并新增 worker here-string 块总数断言（25）；集成夹具的 3z 成功判断改为严格 `OK`、`assertLispBalanced` 支持 `;` 注释。

## v0.39.0 新增/变化的行为限制（A1 面板快照回滚 + C2 环境健康条 + D1 调用统计）

- **面板回滚只处理当前任务**：面板「版本快照」区块只列**当前任务**（面板历史里记录的任务名 + 工作区）的 `中间/备份/`；同一任务在多个工作区里都有记录时列表只给提示（`GET /panel` 返回 200 + 空列表 + `hint`，不读任何目录），POST 回滚则 409 `PANEL_WORKSPACE_UNKNOWN`。没有记录的当前任务时也不回退到「工作区当前任务/进程 cwd」，避免列到别的项目；面板历史里没有当前任务记录时默认不显示该区块（若面板标题已有工作区任务，则显示「面板历史还没有记录当前任务」的引导）。
- **页面输入**：`snapshot` 只接受**文件名**（不能带目录/盘符/`..`）；`target` **不接受**（回滚目标固定为快照元数据里记录的源图纸，页面不能改）。`restorable`/`canRestore` 与路由用同一判定：`source` 必须是**绝对 `.dwg` 路径**；`.json` 缺失、`source` 缺失、相对路径或非 `.dwg` 都返回 409 `SNAPSHOT_NO_TARGET`（行内按钮禁用并说明），仍需让 AI 用 `cad_snapshot {action:"restore", snapshot:"<完整路径>", target:"<DWG 路径>"}` 指定目标。
- **预演与确认绑定**：`dryRun:true`（默认）只读元数据、不写任何文件，返回 `planToken`；`dryRun:false` 必须带同一个 `planToken`，缺失返回 400 `PLAN_TOKEN_REQUIRED`，快照 mtime/当前任务/目标在两次请求之间变化则 409 `PLAN_TOKEN_STALE`（此时面板关闭确认条，需要重新点「回滚」预演；刷新页面不会让旧预演生效）。token 由进程内面板 token 做 HMAC，随插件重载变化；同一 token 在插件生命周期内可以重复确认（不是一次性令牌），但只在上述三项不变时有效。
- **回滚过程**：回滚前会写 `restore-before` 安全副本（打开中的目标可能留下两份内容相同的副本，属已知现象；目标文件不存在时没有「当前文件」可备份，若此时仍有同名已打开文档，备份会失败并中止回滚，属保护性失败）；目标若在 AutoCAD 中打开会先关闭（**未保存的修改会丢失**）再覆盖，并总是重新打开；多数阶段失败时错误文本里会带 `restore-before` 备份路径，但没有结构化 `backup` 字段（关闭已打开文档阶段失败时可能只有阶段+异常文本）。回滚是文件级覆盖，不重建 AutoCAD 撤销栈。
- **互斥**：有长任务（`activeJob`）、有工具正在执行（`snapshots.toolActive`；面板靠轮询感知，最长约 5 秒窗口内点击会收到 409）、或已经有另一次回滚在进行时，回滚返回 409；回滚期间删除任务返回 409（C1 起重跑会进入命令队列排队，等回滚结束后执行），「重载插件」也会先检查并拒绝（避免在关闭/覆盖/重开图纸中途杀掉 worker），面板对应按钮在本标签页内禁用。
- **重跑**：`cad_snapshot` 只有 `{action:"list"}` 可重跑；面板回滚记录（worker op 无 `action` 字段）不再被标记为可重跑，不会出现点了必报错的 ↻。同一类「worker-op 记录用工具级策略判断」的既有问题一并收紧：`cad_bom` 必须显式 `action:"extract"`，`cad_batch_plot` 必须有 `paths`/`drawings`，`cad_diff` 必须有 `before`/`after`，`layouts`/`diff_mark`/`bom_apply`/`bom_table` 的内部 op 记录不再出现 ↻。
- **列表上限**：面板每次返回最近 60 份快照（分组统计的是全部份数）；更多的用 `cad_snapshot {action:"list"}` 查看。`/panel` 轮询时快照目录扫描按目录 mtime + 5 秒 TTL 缓存，新建/删除快照与回滚后立即失效；并发恢复仍以 `中间/备份/` 的实际文件为准。
- **面板环境健康条（C2）**：`/panel` 的 `health` 是提示性缓存，不是实时探测——AutoCAD 侧来自后台 `ping`（约 20 秒缓存，失败 30 秒重试；有长任务/工具执行/回滚时跳过刷新，长任务期间可能更久不刷新），所以断开/重连在面板上通常约 30 秒内反映；首次探测要等常驻 worker 启动，通常几秒（约 5–10 秒），面板先显示灰色「正在探测」。探测不写操作时间线，但**不是绝对只读**：极端情况下 worker 会按既有的 recover 机制尝试 Esc 解卡、超时可能重启常驻 worker；面板打开期间每 20 秒一次的探测也会让常驻 worker 保持活跃（不触发空闲回收）。`DWG To PDF.pc3` 先按标准 profile 路径快速探测、未命中才做有界目录扫描（**有 150 ms 时间预算**，结果缓存 5 分钟）：扫描超时、或 AutoCAD 配置目录还不存在（从未启动过）时记为「未知」而不是误报缺失；AutoCAD 装在非标准位置、或出图改用其它 `plotConfig` 时仍可能误报，按提示改 `plotConfig` 即可。GB 模板按 `gbTemplatesSummary()` 的记录路径做存在性检查（结果缓存 10 秒；缺**任何**一个模板即变红，重载插件会自动补装），插件只补装、不覆盖同名文件。健康条颜色规则：红=存在阻断项（AutoCAD 不可用/DSH 版本不匹配/打印驱动缺失/GB 模板缺失/运行环境错误），黄=可用但需注意（AutoCAD 没打开图纸、常驻 worker 停用、DSH 版本未知等），灰=还没探测完成（例如刚打开面板、或在长任务/工具执行期间探测被跳过）。「建议安装 PowerShell 7」这类提示只会写进运行环境详情，不会把健康条染黄。
- **面板调用统计（D1）**：统计来自面板历史（`panel-state.json` 只保留**最近 100 条**操作，时间线只展示最近 50 条），由宿主在 `/panel` 里派生为只读 `stats` 字段，不是新的统计接口；更早的记录已被淘汰，统计会随历史滚动。P50/P95 是窗口内**有效耗时**（`ms` 为数值型且为有限非负数）的 nearest-rank 值（不是插值），失败记录没有错误码时归入「未记录错误码」；按工具表只显示调用数前 12 个工具（更多时 `toolsTruncated=true` 并在 UI 注明）。7 天趋势按**本地日期**分桶，只统计窗口内且落在最近 7 天的记录：**超出最近 7 天**的记录仍计入总计/P50/P95，但不计入趋势；跨天的长任务按**记录（完成）时间**（`at`）归日。统计**不受任务筛选影响**（全局窗口），空历史时面板不显示 NaN，而是提示先调用 `cad_*` 工具。

## v0.40.0 新增/变化的行为限制（B1 交付文件树 + B3 一键打包）

- **B1 交付文件树只读当前任务**：`/panel` 新增只读 `deliverables` 字段，只列**当前任务**（面板历史里记录的任务名 + 工作区）的 `交付/` 与 `中间/`；没有记录的当前任务时 `files`/`testFiles` 为空并给 `hint`，**不会回退**到「工作区当前任务/进程 cwd」，避免列出或下载别的项目的文件。同一任务在多个工作区里都有记录时（典型是默认任务名「任务」出现在两个项目），只要面板缓存的 `currentTask/currentWorkspace` 成套、且该 workspace 自己的 `.dsh-cad-workspace.json` 里 `current` 也等于该任务名，就按这个工作区只读显示（交叉校验失败则仍按歧义处理、给 `hint` 不显示）；写操作（A1 回滚）保持更严格的「歧义即拒绝」。面板历史里没有当前任务记录、标题也没有任务时整个区块隐藏。
- **扫描边界**：`交付/` 最多 200 条、`中间/` 最多 100 条，按 BFS 扫描（根目录文件优先、目录按名字排序），目录深度最多 4 层（覆盖 `交付/<包名>/DWG/…`，更深目录不展开）；`中间/备份/` 不列（版本快照区块负责）；AutoCAD 锁文件（`.dwl/.dwl2/.dwl3`）与 Office 临时锁文件（`~$…`）跳过；符号链接/junction 不进入扫描，进入子目录前用 realpath 再确认仍在任务目录内，因此手工放进 `交付/` 的 junction 不会让面板读到任务目录之外的磁盘内容。此外还有**目录数/条目数硬上限**（500 个目录、5000 个条目）：超宽/超深的目录树会提前停止并标 `truncated` 给提示，不会让 `/panel` 在同步扫描里卡住。列表每次 `/panel`（约 5 秒）重新扫描，不做磁盘缓存；文件很多时仍受 200/100 条硬上限约束，更多文件请直接到资源管理器查看任务目录。
- **页面输入与校验**：页面只能传不透明 id（`d:<相对路径>` = 交付，`t:` = 中间），**不能传绝对路径**；`/file?file=<id>`、`/pdf-preview?file=<id>` 每次请求都按当前记录任务重新校验，`..`/盘符/反斜杠/绝对路径/junction 目标越界一律拒绝，文件不存在返回 404；id 的相对路径段数与扫描深度对齐（最多 6 段），`中间/备份/…` 即使猜出 id 也不作为交付物提供（请用「版本快照」区块）。**任务切换保护**：面板历史跨会话共享，另一个会话在轮询间隙切换 `currentTask` 后，旧行可能解析到新任务里的同名文件——probe 响应带 `task`，页面发现与当前 payload 的任务不一致时会行内阻止并提示刷新，不下载错文件。`/file?file=<id>&probe=1` 返回 `{name,size,mtime,kind,preview,scope,task,workspaceToken}`（`pages` 仅在文件是 PDF 时出现；`workspaceToken` 是不透明指纹，不含路径）：面板先 probe 再下载，所以「文件在两次轮询之间被删除」只会在那一行内提示，不会打开 404 页面。PDF 交付物复用既有 PDF 页面渲染与缓存（500 个/512 MiB LRU）；PDF 与常见位图（PNG/JPG/GIF/WebP/BMP）可内嵌预览；其它类型只提供下载（每行都另有「下载」按钮）。**SVG/HTML/XML 等可携带脚本的类型一律强制 `attachment` + `X-Content-Type-Options: nosniff`**，不会在面板的 loopback origin 里被浏览器执行（该 origin 接受面板 token）。`/file` 现在也为交付物返回更准确的 Content-Type（zip/xlsx/csv/txt/dwg 等），下载文件名同时给 ASCII 兜底与 RFC 5987 `filename*` 形式（撇号/括号/星号也会转义）。本地信任边界：`交付/` 或任务目录本身被本地进程替换成 junction、以及「校验→开流」之间的 TOCTOU 竞态（需要本地写权限）不在面板防护范围内；页面无法触发这两类问题。
- **字段与兼容性**：`deliverables` 是 B1 新增的只读派生字段（B1 本身不加路由；B3 的 `POST /dsh-auto-cad/package-task`、B2 的 `POST /dsh-auto-cad/preflight`、A3 的 `POST /dsh-auto-cad/dry-run`、C1 的 `POST /dsh-auto-cad/queue-cancel` 加入后面板路由为 15 条），每条含 `id/name/dir/ext/kind/size/mtime/preview/task`，不含绝对路径；PDF 页数不在 `/panel` 里扫描（面板 5 秒轮询不为每个 PDF 打开文件），只在 `probe=1` 或真正预览该 PDF 时读取；`中间/` 默认折叠（`testHiddenByDefault:true`）。旧宿主没有该字段时新页面不显示区块，旧页面忽略新字段。
- **并发**：交付文件的读取/下载是宿主侧文件流，不占用 worker、不与 AutoCAD 长任务互斥；但长任务（如 `cad_package`）正在写 `交付/` 时，列表内容可能在下一个轮询周期变化，属正常现象。下载由浏览器处理（`<a download>`，Web GUI 已按验收验证）；桌面壳沿用同一实现但未单独真机验收，若该外壳忽略下载属性，界面会给出「已开始下载」提示但不保证落盘，可改用 Web GUI。交付文件树与版本快照都固定为「当前任务」视图，不随上方任务筛选变化。

- **B3 一键打包（`POST /dsh-auto-cad/package-task`）**：body `{task?, dwgVersion?, dxf?, zip?}`，默认 DWG 2013、DXF 关、ZIP 开；**只打包当前记录任务 `交付/` 根目录下的 `.dwg`**（不递归子目录，避免把上一次交付包的 `DWG-2013/` 副本再打进去；`.dwl` 等锁文件跳过），没有 DWG 时回退到 **AutoCAD 当前已保存的图纸**，未保存/无图纸返回 409 `NO_PACKAGE_SOURCE`。页面提交它显示的任务名 + `/panel` 下发的**不透明 workspace 指纹**（HMAC，不含路径）：任务名为 `PANEL_TASK_CHANGED`、工作区指纹不一致为 `PANEL_WORKSPACE_CHANGED`（跨工作区同名任务时靠它识别陈旧页面，旧页面无该字段时仍只校验任务名以兼容）；**页面不能传路径/来源**，输出固定落在该任务的 `交付/`（宿主内部用 `forceTask`，不会因为别的会话切换工作区当前任务而写到别的项目）。工作区无法确认时 payload 的 `packageAvailable:false` 且按钮禁用并说明原因。产物复用 `cad_package`：PDF（默认带封面/目录）+ DWG 2013 + `清单.txt` + ZIP，默认名 `交付包-<时间>`，撞名自动加 `-2/-3`；源 DWG 在临时副本上转换，不被修改（真机 SHA256 已核）。打包期间与长任务/工具执行/回滚快照/删除任务/重载插件互斥（409）；C1 起重跑不再被拒绝而是进入命令队列排队；第二个面板标签页再点也会被 `PACKAGE_BUSY` 拒绝。**进度与取消**沿用现有 `activeJob` 进度卡片：只有 PDF 出图阶段（`cad_batch_plot`）有进度和取消，DWG/DXF 转换与打 ZIP 阶段只显示按钮「打包中…」、不可取消；取消在当前图完成后生效。已知边界：只打包 `交付/` 根目录的 DWG，一次最多 **500** 张（`PANEL_PACKAGE_SOURCE_LIMIT`，与 `cad_package` 的 paths 上限对齐）；超过时返回 409 `PACKAGE_TOO_MANY_SOURCES`，**不会静默漏包**；目录/条目数熔断时返回 `PACKAGE_SOURCE_SCAN_TRUNCATED`；来源扫描按扩展名过滤，其它交付文件不会占用这个名额。响应只回 `folderName`（不含绝对路径）；`cad_package` 完全失败时会清掉半成品包目录，避免坏包出现在交付树。**面板按钮只暴露默认值**（DWG 2013、不含 DXF、带 ZIP 与封面/目录），需要其它版本/含 DXF 时回对话用 `cad_package`；没有选择部分图纸的 UI（需要时同样用 `cad_package` 指定 `paths`）。

- **B2 交付体检（`POST /dsh-auto-cad/preflight`）**：body `{task?, workspaceToken?}`，页面只确认「它显示的任务 + 工作区指纹」，**不能传图纸或路径**。检查对象固定是 **AutoCAD 当前活动图纸**（`status` 静默读取，不经过 `cad_status` 工具，因此**不会**触发 GB 模板自动安装），加当前任务 `交付/`、`中间/备份/` 三个宿主侧事实。**阈值是「建议级」（`PANEL_PREFLIGHT_RULES_VERSION = 1`）**：只有 `交付/` 里没有任何文件算 `fail`（阻断交付）；缺字体、GB 图层/标注/文字样式不符、没识别到标题栏图名、图纸尺寸不是 A0–A4、打印样式表缺失或本机找不到、外部参照丢失、图纸未保存/有未保存修改、没有版本快照、没有明细表都只是 `warn`（建议），**不阻断交付**；某个检查自身抛错（AutoCAD 忙、超时、图纸被编辑）记为 `warn` + 「无法检查」，不会让整次体检失败。要收紧阈值必须同时改规则版本与本节，不要只改某个分支。**已知边界**：① 只检查当前活动图纸，不能一次检查 `交付/` 里多张 DWG（没有批量体检；需要时逐张打开或用对话里的工具）；② `cad_plot_style check` 的返回里**没有纸号和比例字段**，A0–A4 判断是从 `canonicalMediaName` 派生的建议项，比例/页面设置要在布局里自己确认；③ `cad_standard check` 的标注尺寸按 **1:1** 期望值对比，图纸用其它比例时会出现「字高/箭头不符」，可用 `cad_standard {action:"check", scale:"1:2"}` 复核（体检本身不判断比例）；④ `cad_xref list` 按设计**不探测网络路径**，这类参照只提示「未检查」，不判定丢失；⑤ 外部参照的**绑定状态**无法从该 op 得到（绑定后的参照不再出现在块表），体检不判断「是否已绑定」；⑥ 明细表项按 `交付/` 里是否出现 CSV/XLSX 判断，单件图没有 BOM 属正常，可忽略；⑦ 一次运行通常 3–30 秒（1 次静默状态读取 + 6 次只读工具调用，共 7 次串行 worker 调用 + 3 次目录扫描；空图实测约 2 秒，大图更久），总预算 180 秒，超出后剩余检查记为「已跳过」并回收 worker，运行期间面板以 1 秒间隔轮询进度；两次体检不能并发（409 `PREFLIGHT_BUSY`），并与长任务/打包/回滚/删除任务/重载互斥（C1 起重跑不再被体检拒绝，而是进入命令队列排队）；⑧ 体检内部调用带 `suppressPanelRecord`，**不写操作时间线、不进调用统计**；⑨ 上一次结论保存在**进程内存**里（`/panel` 的 `preflight.last`），插件重载或进程重启后清空，且只在「任务名 + 工作区指纹」都一致时显示（同名任务跨工作区不会串结论）；⑩ 结果里的图纸名是不含路径的文件名，payload 不含绝对路径。

## v0.42.0 新增/变化的行为限制（A2 面板变更摘要 + A3 面板预演模式）

- **A2 变更摘要（操作时间线的 Δ）**：时间线每个写操作行可以带 `delta:{before, after, change}`，只统计四个**图纸级**计数器——`entities` 图元总数（所有空间合计，含纸布局；块定义内部的图元不计）、`text` 文字数（TEXT/MTEXT/ATTDEF）、`layers` 图层数、`blocks` **块引用**数（INSERT 实例；**不是块定义数**）。`change` = after − before（带符号）。它是「这次调用让图纸多了/少了多少东西」的**轻量提示**，不是逐句柄的差异清单：按句柄的新增/删除/修改对比仍用 `cad_diff`。
- **采样是旁路、可关闭、有成本**：摘要来自 `fingerprint` op 的 `counts:true`（一次只读 LISP，用原生选择集过滤数出四个值），一个写操作前后各一次，所以**每次被采样的写操作会多两次串行 worker 调用**。实测：5.33 万图元图纸上三次选择集计数合计 63 ms、单次探测约 0.18 s、整个写操作多约 0.36 s；几千图元的常规图纸每次多约 0.15–0.3 s；几十万图元的大图会按图元数线性增加（仍远小于 `query count` 的 dump 路径——同一张 5.33 万图元图纸的 dump 要 60 s）。设 `DSH_AUTO_CAD_NO_PANEL_DELTA=1` 可整体关闭（关闭后只是不再有 Δ，其它行为不变）。**面板记录的耗时（`ms`）包含这两次探测**，所以开关打开后写操作行的 ms 比 v0.41.0 略高，调用统计里的写工具 P50/P95 也相应变高；需要对比历史数据时请连同这一点一起看。
- **哪些调用被采样**：显式白名单（`PANEL_DELTA_OPS` + `PANEL_DELTA_ACTION_RULES`）——`cad_draw`/`cad_frame`/`cad_hatch`/`cad_edit`/`cad_clean`/`cad_text`/`cad_batch_attr`/`cad_undo`/`cad_command`/`cad_lisp`/`cad_bom` 回写与写表/`cad_layer` 的 create|update|move/`cad_dim` 的非 list 动作/`cad_standard apply`/`cad_fonts {fix:true}`/`cad_xref` 的 bind|repair|pack/`cad_snapshot restore`。**不采样**：所有读操作、`dryRun:true` 的预演（本来不改图）、`cad_rename`（改名不动任何计数）、`cad_file`（可能换掉活动图纸）、`cad_pdf`/`cad_package`/`cad_batch_plot`（不改模型）、只读的 `cad_command`（宿主已判定 `readOnly`）、带 `paths`/`drawings` 的批量写（改的是磁盘 DWG 文件，不是活动图纸）、按 `drawing` 路由到后台图纸的写（见下）、`cad_transaction`（begin/commit 不改图；rollback 总是带 `drawing: tx.document` 走路由，因此也在排除之列），以及交付体检内部的只读探测（`readOnlyProbe`/`suppressPanelRecord`）。新增写工具时若希望它有 Δ，需要显式加进白名单。
- **只记成功、且从不失败调用**：摘要读取失败（AutoCAD 忙、停在对话框、图纸没打开、LISP 报错、超时）时，这一行只是**没有 Δ**，写操作本身照常返回成功/失败；**失败调用不记 Δ**（失败行已有错误码与原因，半截数字会误导）。若 before 探测失败，after 探测直接跳过（两次请求不会变成两次重试）。**探测受工具时间预算约束**：单次最多 5 s（worker 内 LISP 4 s 先超时会先报错），并且只能用「本次工具剩余预算 − 1 s」——剩余预算不足 1.5 s 就直接跳过探测（该行没有 Δ）。因此慢的写操作不会被「为了生成摘要」推过 Host 的工具超时；反过来，超大图纸（数秒才能数完）也会因此拿不到 Δ。探测**不计入 `workerCallSeq`**：那个计数是事务自动回滚判断「工具是否碰过 worker」的依据，探针把自己算进去会让一次根本没碰到 AutoCAD 的失败变成一次回滚。
- **两次读数必须描述同一张图纸**：探测带图纸身份（文件名 + 完整路径，大小写不敏感），两者不一致时**丢弃 Δ**——例如两个探测之间打开了另一个文档、`cad_lisp` 里切了文档、或外部程序换了活动图纸，这时绝不会写成「这张图少了 5000 个图元」。按 `drawing` 参数**路由到后台图纸**的写操作**完全不采样**（`panelDeltaSampling` 直接返回 false）：那类调用本身要切活动文档，而 worker 的文档切换路径已知会偶发「no open drawing matches / Null 值表达式」（v0.41.0 同样存在），再叠加两次路由探测会放大它，因此宁可没有 Δ 也不给路由路径增加负担；这类写操作在时间线上没有 Δ 是设计行为。`cad_snapshot restore` 也是同一规则：回滚的是**当前活动图纸**时能看到前后 Δ（例如图元 -40），回滚的是另一张后台图纸时两次读数不是同一张图，因此不给 Δ。
- **并发口径（已知边界）**：两个探测与写调用是三个独立的串行 worker 请求（`serialize` 只保证单个请求不并发），中间可能插进同一会话的并行工具调用或另一个会话的写操作（跨会话锁只在单个请求期间持有）。此时 Δ 会把「探测之间的所有改动」都算到这一行，而不是只有本行工具的改动；图纸身份 key 只能识别「换了图纸」，识别不出「同一张图被别人改了」。需要严格归因时仍用 `cad_diff` / `cad_undo`；面板里看到可疑的 Δ 也可以点「导出操作报告」或用 `cad_inspect` 复核。- **看不到的变化（已知盲区）**：① 只改属性/几何（改颜色、移动、旋转、改文字内容、改图层属性）**不改变任何计数**，此时显示「无变化」是正确结果而不是没测到；② `PURGE`/`AUDIT` 删除**块定义、图层、文字样式**等命名对象时，只有 `layers` 会变，块定义数不在统计里（`blocks` 数的是引用），所以 `cad_clean {steps:["purge"]}` 常显示「无变化」；③ 块属性（ATTRIB）不计入 `entities`/`text`（与 `query count` 的全图 dump 口径一致：那个总数也不含 ATTRIB）；④ 外部参照里的内容不计（参照本身是一个 INSERT）；⑤ 图纸外部被别的程序改动不会被计入（摘要只反映本插件调用前后的数据库状态）。
- **与其它视图的关系**：`delta` 挂在**操作记录**上（`panel-state.json` 里每条最多约 120 字节），不影响面板的 100 条操作上限与 50 条时间线展示；探测走静默通道，**不写时间线、不进调用统计、不清空查询缓存**；`/panel` 下发前会重新校验形状（`before`/`after` 任一畸形就整条丢弃，`change` 一律由前后值**重算**、不信任记录里存的数字，旧记录没有 Δ 就是没有），`delta` 里**不含任何路径**（注意：操作记录本身原有的 `workspaceDir` 字段仍在 `/panel` 里，那是 v0.39.0 之前就有的字段）；面板只在 `ok:true` 且 Δ 合法的行上渲染 chip，旧宿主没有该字段时不显示、旧页面忽略新字段。
- **A3 预演模式（面板开关）**：`/panel` 的 `dryRun:{enabled, endpoint, tools[]}` + `POST /dsh-auto-cad/dry-run`（body `{enabled:boolean}`；非对象/数组 400 `DRY_RUN_BODY_INVALID`，缺 `enabled` 或非布尔（含空 body 解析出的 `{}`）400 `DRY_RUN_INVALID`）。开关打开后，宿主在**工具分派点**（`withTransactionGuard`，也就是 `runTool` 唯一的执行入口）对**白名单里的 8 个工具**（`cad_clean` / `cad_layer` / `cad_plot_style` / `cad_text` / `cad_batch_attr` / `cad_rename` / `cad_bom` / `cad_snapshot`）在调用方**没有传布尔型 `dryRun`** 时注入 `dryRun:true`（`dryRun:null`、`"false"` 这类非法值不算"表态"——工具会把它们当"非 true"真写，放过去就等于绕过开关）。**已知边界**：① `cad_draw` / `cad_edit` / `cad_command` / `cad_lisp` / `cad_file` / `cad_package` / `cad_frame` / `cad_hatch` / `cad_dim` / `cad_undo` / `cad_transaction` **没有 dryRun 语义**，预演模式**管不到**它们——这是规划明确的取舍（补 dryRun 会改工具契约与 Agent 提示词）；要"先看再写"请用版本快照/回滚或 `cad_transaction`。② 显式传布尔 `dryRun`（true 或 false）就完全按调用方执行，开关不覆盖。③ 面板自己的交付体检探测带 `readOnlyProbe`，永远不被注入。④ **同批工具里不接受 dryRun 的动作也不注入**：`cad_layer list`、`cad_plot_style list/check` 是纯读；`cad_bom extract`（写 CSV/XLSX 交付文件）与 `cad_snapshot capture`（写快照文件）**会真的写文件**、只是不支持 dryRun——注入了反而会谎报"没落盘"，所以一律跳过。⑤ 被注入的调用会在返回里加 `dryRunDefaultApplied:true` + 一条 warning；**只有工具自己报告 `dryRun:true` 时**才写"只预演、没有落盘"，工具没报告时如实说"已按预演请求、但没报告结果，请核实"，失败时错误信息追加"本次调用没有落盘"。⑥ 时间线的「预演」chip 只在**有操作记录且工具报告 `dryRun:true`** 的行出现——`cad_bom` 回写与 `cad_snapshot restore/prune` 的预览在宿主层直接返回、不产生操作记录，所以它们的时间线上没有行、也没有 chip。⑦ **多个 DSH 进程共享这个开关**：状态存 `panel-state.json` 的 `dryRunDefault` + `dryRunDefaultAt`，合并与 `/panel` 读取都**取最新一次切换**，别的会话切换后本会话最多约 5 秒（轮询间隔）采纳；同一进程内的多个面板共享同一份内存值。⑧ 状态文件写不进去时开关**仍在内存生效**，响应带 `warning` 说明"重载后可能回到上一次保存的值"。⑨ 关掉面板页面不会关闭开关（进程级状态），它只影响**本插件进程**的工具调用，不影响手工在 AutoCAD 里操作。
- **文档与测试口径**：采样白名单/动作矩阵、`{key,counts}` 归一化、`change` 计算与「换图纸不出 Δ」在 `test-host` 有 121 条离线断言，真实 `runTool` 链路（假 worker）在 `test-host-safety` 有 32 条端到端断言（两次探测夹住 worker 调用、只多一行记录、探测不计入 worker 计数、dryRun/读操作/路由零探测、四种降级、env 开关），面板渲染在 `test-catalog` 有 fake-React 门禁。改采样规则时三处一起改：`PANEL_DELTA_OPS`/`PANEL_DELTA_ACTION_RULES`、本节、`docs/guide.md`。

## v0.43.0 新增/变化的行为限制（C1 面板命令队列）

- **只有面板重跑进队列**：C1 的队列只服务**面板发起**的重跑（「常用命令」chips 与操作时间线的 ↻）。对话里 Agent 调用的 `cad_*` 工具**不排队**——工具调用必须把真实结果交回 Agent，不能返回「已排队」占位；它们仍维持原有的 worker 级串行（同一时刻只有一个 AutoCAD 自动化调用）。因此「排队而不是报错」只适用于面板重跑，不改变 Agent 侧工具语义。
- **进程级、内存态**：队列与 `activeJob` 一样是**进程级**的——同一个 DSH 进程里的所有面板标签页/会话共用一个队列；它**只在内存里**，插件重载、进程退出即清空。正因如此，「重载插件」在队列有命令（等待中或执行中）时**直接拒绝（409）**，不会静默丢命令；需要重载时先等队列跑完或取消队首。
- **跑的条件与互斥矩阵**：队列一次只跑一条，执行前必须满足「没有长任务 `activeJob`、没有打包、没有交付体检、没有快照回滚、没有多步工具执行窗口、没有另一条队列命令在跑」。**用户主动点的面板动作（打包 / 交付体检 / 快照回滚预演与确认）可以越过排队中的重跑**——它们先执行，重跑等它结束；反过来，有队列命令**正在执行**时，打包/体检/回滚返回 409（与以前一样按「有 CAD 操作正在执行」拒绝），删除任务同样拒绝。即：队列命令不会与用户主动动作交叉执行，但排队命令不阻塞用户主动动作。
- **队列上限 20 条**：超过时新重跑返回 409 `QUEUE_FULL`，提示先等/先取消队首；队列项不写 `panel-state.json`，重启即空。
- **位次与取消**：`/panel` 的 `commands.pending` 按执行顺序给出 `position`（1 = 下一条要执行的），等待时长 `waitMs` 由宿主计算；**只有队首（position 1）能取消**，其它位次返回 409 `QUEUE_HEAD_ONLY`；`pending` 带 `operationId`（页面据此把已排队的行标住并禁用 ↻），同一操作重复入队返回 409 `QUEUE_DUPLICATE`（双击/另一标签页兜底，`position` 告诉它当前位次；已经在执行时 `position:0`）。取消只对**还没开始**的命令生效：开始执行后没有「取消排队命令」入口——如果它是 `cad_batch_plot` 这类长任务，会显示进度卡片，用卡片上的「取消任务」（取消在当前这张图完成后生效）。取消队首后剩余命令重新编号，不影响后续执行；取消不存在的 id 404 `QUEUE_NOT_FOUND`，空队列 409 `QUEUE_EMPTY`，缺 `commandId` 400，队列被 env 关闭时 409 `QUEUE_DISABLED`。
- **删除任务**：删除时该任务**排队中的重跑命令一并清空**（成功响应带 `queueCleared`，页面提示「清空 N 条排队命令」），其它任务的排队项不受影响；有队列命令**正在执行**时删除仍 409。删除**不会**因为「队列里只有等待中的命令」被挡住。
- **失败可见性**：排队命令执行完没有属于它的 HTTP 响应，页面靠 `/panel` 的 `commands.lastFailure` 发现失败——宿主用**独立失败槽**记录最近一次失败的排队命令（`queued` 恒为 `true`），**后续成功的排队命令不会覆盖它**（`commands.last` 是最近一次排队结果，成功/失败都有）；当场执行的重跑结果已在 POST 响应里报过、不进这两个槽。页面弹一次「⚠ 队列命令失败」toast，并把该失败在队列区块**保留约 5 分钟**（刷新页面后仍可见）；两条失败落在同一个轮询间隔、或刷新后超过 5 分钟的情况，只能看到最近一条（已知边界）：失败时弹「⚠ 队列命令失败：工具 · 摘要 — 原因」，成功只表现为操作时间线新增一条记录。`last.error` 在下发前做绝对路径脱敏（盘符路径/UNC/`C:/`/`file:///` 与**含空格/中文**的路径 → `…`，路径后面的原因文本保留），`/panel` 仍是不带路径的引导路由；`commands.pending`/`running` 只含工具名、摘要、任务名与时间，**不含重跑参数与工作区路径**。
- **执行链路与既有功能的关系**：队首通过宿主内部 `runTool` 执行，与对话调用同一条链路——事务守卫（失败自动回滚）、结构化错误码、操作时间线记录都照常；写工具照常做 A2 变更摘要采样；A3「预演模式」在命令**执行那一刻**生效（按当时的开关状态注入，显式 `dryRun` 仍优先）。队列命令的重跑参数是**入队时**的宿主记录快照（工具名 + 参数 + 记录工作区），所以入队后即使该操作记录被面板历史 100 条上限滚掉，命令仍会按入队时的参数执行。
- **不设等待超时**：忙碌条件一直不消失时（例如长任务被卡住、AutoCAD 停在对话框），排队命令会一直等——用户可取消队首，或先取消长任务。没有「排队超时自动失败」机制，也不会自动跳过队首去执行后面的命令（顺序严格 FIFO）。
- **重载窗口互斥（`RELOAD_BUSY`）**：`POST /reload` 在同步检查通过后、真正停用插件前还有两次 `pluginManager` 调用（有 await）。这段时间里到达的重跑请求直接 409 `RELOAD_BUSY`（不入队，入队也会被 dispose 丢掉），打包/体检/回滚/删除任务同样 409；重载失败返回后队列恢复执行。这是为关闭「检查通过→dispose」之间的竞态窗口加的（独立复审 Medium），不是新面板状态；**多标签页**时另一个页面正在重载，本页看不到专门字段，点任何面板动作会收到 409 `RELOAD_BUSY`（轮询模型下的预期行为）。
- **`running` 也会是当场执行的重跑**：`/panel.commands.running` 覆盖「正在执行的队列命令」与「当场执行的重跑」两种，`queued:false` 表示后者（它不在队列里、不能按队列语义取消或计数）；页面按这个字段区分标题，代码里不要把它当成「队列命令」。
- **顺带加固（非 C1 引入）**：`/panel.operations` 里**失败记录**的 `summary` 是原始错误文本，本轮起也过同一套路径脱敏（`/panel` 是 token-free 引导路由）；面板状态文件与「导出操作报告」仍保留原始文本，需要完整报错时用导出报告。
- **与其它面板状态的关系**：队列命令执行期间 `/panel` 的 `commands.running` 有值，面板自动切 1 秒轮询；两个标签页看到同一队列，取消按钮只在队首启用且宿主会再校验一次。正在执行的是 `cad_batch_plot` 重跑时，同时会出现 `activeJob` 长任务进度卡片（队列区块不重复画执行中那一行）。
- **可整体关闭**：设 `DSH_AUTO_CAD_NO_PANEL_QUEUE=1` 恢复 v0.42.0 的行为——忙时重跑直接 409（错误文案与旧版一致；payload 会多带一个 `code` 字段，属 additive），`/panel` 的 `commands.available:false` 且带 `disabledReason`，面板不显示队列区块、重跑按钮在忙时重新禁用。该变量要在 **DSH 进程启动前**设置（进程环境在启动后不再跟着系统环境变化，重载插件不会重新读取它），改完需要重启 DSH；离线测试会在运行中临时切换它来对照新旧行为。
- **接口与兼容性**：新增 `POST /dsh-auto-cad/queue-cancel`（body `{commandId}`，只接受队首；走 `panelPostRequestGuard` 同源/token 校验）；`/panel` 新增 `commands:{available, disabledReason, endpoint, cancelEndpoint, limit, count, running, pending[], last}`（只读派生字段）。**面板 HTTP 路由 14→15 条**。旧宿主没有 `commands` 字段时新页面不显示队列区块并回落到旧的「忙时禁用重跑」；旧页面忽略新字段。CSS/交互变化刷新页面即可，host 改动（index.js）要重载插件。
- **测试口径**：队列语义（入队/位次/取消队首/上限/删除清空/重载拒绝/env 开关/去重/脱敏/失败 `lastFailure`）在 `test-host` 有离线断言；真实 `runTool` + 假 worker 的端到端（3 条 `cad_preview` + 1 条 `cad_batch_plot` 依次执行、取消队首、删除清空）在 `test-host-safety`；队列区块渲染、`requestQueueCancel` 请求形状与 CadPanel 接线在 `test-catalog` 有 fake-React 门禁。改队列规则时三处一起改，并同步 `docs/guide.md` 的「面板命令队列」小节。

## v0.43.1 C1 收口（无行为变化）

v0.43.1 是**文档/测试补丁**：面板命令队列的行为、路由、限制与 v0.43.0 完全一致；本版只把发版后补做的真机 UI 验收留档，并补独立复审遗留的三处 Low 测试缺口。

- **真机 UI 验收留档**：见 [verification/c1-ui-acceptance.md](verification/c1-ui-acceptance.md)。验收口径是独立**同源 harness**（真实 Chrome + 真实 `client.js` + 真实面板路由 + 真实 AutoCAD），**不是完整 DSH 外壳**：侧栏会话/输入框等外壳交互不在覆盖范围；深色截图使用 DSH 深色 token 的近似值（harness 读不到应用内主题变量），布局/交互/文案为真实渲染。该记录证明「忙时重跑入队、位次与等待原因、只队首可取消、取消后重新编号、长任务进度不受影响、跑干后时间线落记录且无失败误报」在真实浏览器 + 真实宿主 + 真实 AutoCAD 下成立。
- **仅测试/可维护性，不改行为**：`queue-cancel` 路由 handler 增加端到端断言（真实 POST guard + body 解析 + 409/400/200 分支）；新增被动等待 helper（只观察、不驱动 pump）与丢定时器模拟，覆盖「删除清空队首 / 取消队首后的重新 arm」；`test-host-safety` 的 `%TEMP%` 残留扫描只比对裸 `dsh-cad-<6 位>` 一次性 worker 目录，避免与并行套件冲突。详见 CHANGELOG。

## v0.44.0 新增/变化的行为限制（C3 浅版：复制可复现提示词）

- **只做复制，不跳转**：浅版不改变会话/输入框状态，只把工具名 + 参数 + 记录工作区 + 任务名拼成提示词写入剪贴板；是否执行由粘贴到对话后的 Agent 决定。真正的「跳回主对话那次调用」需要 DSH 暴露 session/message id，本版没有做。
- **只有可重跑记录才有提示词**：宿主只为重跑策略允许的记录保存参数快照（与时间线 ↻ 同一份）；旧版本记录、被策略排除的调用没有 ⧉ 按钮，路由对它们返回 404 `PROMPT_NOT_AVAILABLE`。
- **参数过长截断**：超过 6000 字符的 JSON 参数会截断并附「完整参数请点 ↻」提示，此时提示词不再是完整参数。
- **路径暴露边界**：提示词里包含记录的绝对工作区路径与参数路径；该内容只由**带 token** 的 `POST /dsh-auto-cad/operation-prompt` 返回，`/panel` 引导路由不下发参数或提示词（`operations` 行仍只有工具、摘要、任务、耗时等）。
- **剪贴板权限**：`navigator.clipboard` 需要安全上下文与用户手势，旧 WebView 回落到 `document.execCommand('copy')`；两者都失败时只提示、不静默假装复制成功。
- **不写时间线/不执行**：复制动作本身不产生操作记录、不调用 worker、不影响命令队列与预演开关。

## v0.45.0 新增/变化的行为限制（A1 答案序列参数化 + A2 成品页校验 + A3 PDF 事实源）

v0.45.0 是「出图可信」批次的 A1 + A2 + A3：A1 把 `-PLOT` 的线宽/打印样式从「写死」改为「跟随布局，可用参数覆盖」；A2 在出图前后各加一道关——出图前按成品尺寸预检可打印区、出图后回读成品页并把 `autoFitPaper` 的大图幅页裁回请求尺寸；A3 把 PDF 变成事实源——`cad_pdf info` 报页框/内容框/真实线宽，新增 `cad_pdf render`，出图预览改为从成品 PDF 渲染。工具数 37、worker op 40、面板路由 16 均不变；A4（batch/plot_style 语义）不在本版。

- **默认行为变化（breaking）**：**出图线宽与打印样式现在默认跟随布局页面设置**。旧版本三个调用点都写死「按样式打印：是、样式表：无、打印线宽：否」，所以 PDF 内容流里 `w` 全是 0、`cad_plot_style apply` 设的样式表从未生效。现在 `是否打印线宽 / 是否按样式打印 / 样式表名称 / 按比例缩放线宽` 分别取自布局的 `PlotWithLineweights` / `PlotWithPlotStyles` / `StyleSheet` / `ScaleLineweights`（AutoCAD 默认「打印线宽」是开的，所以多数图纸的 PDF 线条会变粗，这是修复而不是回归）。恢复旧行为：`DSH_AUTO_CAD_PLOT_ANSWERS=legacy`（保留一版，结果带中文 warning），或显式 `plotWithLineweights:false` / `plotWithPlotStyles:false`。
- **真机实测的提示序列**（AutoCAD 2026 25.1s 简体中文，DWG To PDF.pc3 / PublishToWeb PNG.pc3）：模型空间 17 答、图纸空间布局 19 答（线宽之后多「是否按打印比例缩放线宽 / 是否先打印图纸空间 / 是否隐藏图纸空间对象」三问）、光栅预览 16 答（`PublishToWeb PNG.pc3` 没有「输入图纸单位」那一问）。`DSH_AUTO_CAD_PLOT_ANSWERS=legacy` 只是把其中 4 个答案改回旧值，答案条数不变。
- **推翻了计划里的一个假设**：原计划写「`plotWithPlotStyles=false` 时 AutoCAD 跳过『样式表名称』那一问、答案少一个」——真机用完整出图 + 命令历史日志核对后**不成立**：回答「否」后仍会问「输入打印样式表名称或 [?]（输入 . 表示无）」。因此 builder 不准备「少一答」的变体，`plotWithPlotStyles=false` 只是把样式表答成 `.`（无），后续答案不会错位。若将来某个 AutoCAD 构建真的少一问，本版会表现为停在提示符并报错（不会静默出错图），届时再按证据加变体。
- **样式表解析与预校验**：显式或布局给出的样式名会先在本机 CTB/STB（`cad_plot_style list` 同一套目录扫描）里查找并解析成**完整文件名**（真正交给 `-PLOT` 的是完整名）；接受简写（`monochrome` → `monochrome.ctb`），但简写同时命中 `.ctb` 与 `.stb` 时拒绝并列出候选（本机 `monochrome` 即如此），要求传完整文件名。不存在直接 `PLOT_STYLE_NOT_FOUND` 并列出可用样式（最多 12 个 + 总数），空目录时也报同一错误并给 `plotStyle:"."` 的出路；不会停在样式表提示符。`"."`/`"none"`/`"(none)"`/空串都表示无样式表；样式名大小写不敏感。扫描结果缓存 120 秒（layouts 大批量提速）：期间新装的样式表最多约 2 分钟后才可见，遇到这种情况先等一会或重载插件。
- **参数语义**：`plotWithLineweights` / `plotWithPlotStyles` / `plotStyle`（`cad_file export_pdf` 与 `cad_batch_plot`）、`plotWithLineweights`（`cad_preview`）。优先级：显式参数 > 布局属性 > 兼容默认（样式开、线宽开、样式表无、不缩放线宽）。**「显式要求无样式表」与「没传」是两回事**：`plotStyle:"."`/`"none"`/`""` 会覆盖布局里已有的 `StyleSheet`，只有不传 `plotStyle` 才跟随布局；显式非空 `plotStyle` 隐含「按样式表打印」；`plotStyle` 与 `plotWithPlotStyles:false` 同时传是宿主参数错误（样式表不可能生效）；`plotStyle` 含引号/控制字符或超过 128 字符在宿主即被拒（不等到临时副本打开后）。
- **返回契约（只增）**：`export_pdf` / `preview` 结果与 `cad_batch_plot` 的每张图/每个布局页新增实际生效值 `plotWithLineweights` / `plotWithPlotStyles` / `styleSheet` + `plotAnswersVersion:2`；batch 顶层也带 `plotAnswersVersion`。`styleSheet` 为空串表示无样式表，非空时是解析后的完整文件名。新增错误码 `PLOT_STYLE_NOT_FOUND`（宿主 `classifyCadError` 只按 token/文案匹配，不改既有错误码）。
- **仍然只保证这两个设备**：`DWG To PDF.pc3`（模型/图纸空间）与 `PublishToWeb PNG.pc3`（光栅）。其它 `pc3` 的提示顺序可能不同，本版不承诺；卡住时会检查 `CMDACTIVE`、按 Esc 清场并报出停在哪个提示，不会挂死。
- **批量与预览的口径**：`cad_batch_plot` 模型模式逐张读取各自 Model 布局（`drawings`/`paths` 都先开临时副本，所以布局来自副本、与源图一致）；`layouts` 布局模式把三个出图参数转发给每页 `export_pdf`，同样逐页跟随各布局的页面设置，items 与顶层都带新返回字段。`cad_preview` 只改了「是否打印线宽」，打印样式仍按兼容方式答「开、无样式表」（A3 会把预览改成从成品 PDF 渲染，届时自然同源）；`export_pdf {previewPng:true}` 与批量 `previewPng` 会把本次生效的线宽答案一并传给内部预览，避免 PDF 细、预览粗。预览结果缓存 key 已包含 `plotWithLineweights`：换这个参数必然重新渲染，不会命中旧图。
- **测试口径**：纯函数矩阵在新增的 `scripts/test-plot-answers.mjs`（从 `cad-worker.ps1` 抽取 `New-PlotAnswers`/`Resolve-PlotToggles`/`Resolve-PlotStyleTable` 等 5 个真实函数，经本机 PowerShell 执行 55 个用例 × 175 条断言，不启动 AutoCAD；harness 带 UTF-8 BOM，Windows PowerShell 5.1 下也可跑）；宿主参数校验与错误码在 `test-host`；唯一构造器/三个调用点/旧硬编码序列清除/layouts 转发/文档门禁在 `test-catalog`；假 worker 端到端（参数到达 worker、冲突不发请求、预览缓存 miss、layouts 字段）在 `test-host-safety`。真机验收记录（方法、12 个场景实测数字、三种 profile 提示序列、被推翻的假设、布局派生样式与显式覆盖）见 [verification/a1-plot-answers.md](verification/a1-plot-answers.md)。
- **工具面预算**：A1 的 7 个参数让「描述 + 参数 schema」实测从 31,982 增至 32,599 字符、A2 的 4 个参数增至 33,157，`test-catalog` 的整面上限从 32,000 调到 33,000 再调到 33,500（描述本身仍受 6,000 上限约束）；v0.52 的 P5 描述瘦身（`measure-cost.mjs` 进 CI）落地后会把上限收紧回来。
- **A2 预检的适用面（只拦「能确定」的）**：`1:N` 越界预检只在「模型空间 + `plotArea:"extents"` + 显式 `scale`（非 `fit`）+ `DWG To PDF.pc3` + media 名能解析出物理尺寸（MM/Inches）」时生效；其它情况一律 `preflight.status:"skipped"` 并给 `reason`（`paper-layout` / `fit-scale` / `unknown-device` / `unparsable-media` / `no-extents` / `media-smaller-than-margins` / `unparsable-scale`），不会猜、也不会误报。图纸空间布局按整页 layout 出图，本版不做内容预检（回归保证：不因新校验失败）。**模型范围读的是模型空间**：`EXTMIN/EXTMAX` 是分空间的，预检会临时把 Model 布局设为活动布局读取、读完恢复原布局（真机确认：图纸布局活动时直接读会拿到图纸空间的范围，从而漏检——已修）。
- **A2 的可打印区是实测经验值**：`DWG To PDF.pc3` 按「X 轴左右各 5 mm、Y 轴上下各 17 mm」计算可打印区（真机实测 A2 594×420→584×386、A3 420×297→410×263、A3 纵向 297×420→287×386），容差 0.5 mm；其它 `pc3` 未实测，预检直接跳过（不套用这组边距，避免把合法图纸判成越界）。显卡驱动/打印机驱动不同导致的边距差异不影响此设备口径；自定义 media 名（不含 `(..._x_..._MM|Inches)`）会被跳过。
- **A2 不静默改比例**：`autoFitPaper:true` 只换**图幅**（挑同方向能容纳内容的最小标准 A 系列图幅，A4→A0）；若连本机可用的最大标准图幅都放不下（如越界图元 `x=-2000` 让内容变成 2594×420 mm；实测本机 DWG To PDF 横向 A 系列只到 A1、纵向 A0 可打印 831×1155 mm），明确报 `PLOT_CONTENT_CLIPPED` 并建议改小比例/显式更大图幅——不会替调用方缩放。`autoFitPaper` 与 `center:false` 冲突（居中裁切前提）在宿主参数校验即拒（`[INVALID_ARGUMENT]`）。裁回页面 = `cropTargetMm + 2×marginMm`；当内容本身大于请求图幅时 `cropTargetMm` 会取内容尺寸（成品页比请求图幅大，`mediaApplied:false` 但不报 `PLOT_MEDIA_MISMATCH`，属于主动行为）。另：本机 `DWG To PDF.pc3` **没有横向 ISO A0**（只有 `ISO_A0_(841.00_x_1189.00_MM)`），历史媒体表里的 `ISO_A0_(1189.00_x_841.00_MM)` 在该设备上不存在（用它出图不会产生 PDF）；A2 的 autoFitPaper 已改用实测可用图幅表（横向只到 A1、纵向含 A0），`cad_batch_plot`/`cad_layout create` 原有的 A0 横向规划属既有缺陷，不在 A2 范围（留待 A4 按真机 media 表修正）。
- **A2 回读是近似值**：`contentBBoxMm`（页内坐标）来自纯 JS 内容流分析器——只统计 `/Contents` 里的路径操作（`m/l/c/v/y/re` + 裁剪近似），**不展开 Form XObject/Pattern/Shading**，曲线取控制点（包围盒偏大），非轴对齐裁剪按轴对齐盒近似，文本只计数不进包围盒，`/Rotate` 不换算出显示方向。因此 `PLOT_CONTENT_SHRUNK`（<85%）只作告警、不用于裁切决策；纯文本页 `contentBBoxMm:null` 时不告警。`media` 改为设备实际值：命中请求时是规范 media 名，设备换页时是实际页面尺寸字符串（如 `420x297 mm`，没有可反查的规范名），请求值在 `mediaRequested`。回读失败只 warning `PLOT_VERIFY_FAILED`（PDF 已落盘，不因此判失败）；`cad_batch_plot` 的模型批量不做此回读（它本来就打大一号再裁，A4 再补 `devicePageSizeMm`），layouts 批量内部逐页 `export_pdf` 会经过同一分支。
- **A3 `cad_pdf info` 只分析前 50 页**：`pageSizesMm` / `contentBBoxMm` / `lineWidths` 来自 A3.1 的内容流分析器，按需解压内容流，所以 50 页是成本上限（`analyzedPagesMax:50`）；更长的图册仍有真实的 `pages` 计数和 `pagesTruncated:true`，被截掉的页不会出现假数据。分析失败（加密、坏 xref、坏流）只让该文件的这些字段为空并给 `analysisError`，`info` 本身不失败——它同时是排障工具。`contentBBoxMm` 与 `parsePdf` 的近似口径完全一致（曲线取控制点、不展开 XObject、文本只计数），所以它用来**核对**是否裁掉/缩小，不用于裁切决策；`lineWidths` 是「描边时生效的物理宽度 = `w × sqrt|det(CTM)|`」，与 A1 实测的 0.508/0.254/0.169 mm 对齐，填充和 `/gs /LW` 不计入。
- **A3 `cad_pdf render` 依赖 Windows PowerShell 5.1 + Windows.Data.Pdf**：与面板的 PDF 预览同一个 `pdf-render.ps1`，所以「面板能看 PDF 缩略图」的机器才能用 `render`；只装了 PowerShell 7 的机器（WinRT 投影缺失）会直接报错并写明依赖，不会静默产出坏图。`width` 200–4000 像素（`8k` 档在预览里也压到 4000），渲到临时文件、验 PNG 魔数后再原子替换目标，失败不留半张 PNG、也不覆盖旧文件。`page` 按真实页数校验（超出直接报「PDF 只有 N 页」），不再像旧面板那样钳到第 200 页。
- **A3 出图预览改为从成品页渲染（行为变化）**：`previewPng:true` 的 PNG 现在来自**裁切后的成品 PDF 第 1 页**（`pdf-render.ps1`），不再是另一次 `-PLOT` 光栅——旧光栅是裁切前的设备页，`autoFitPaper` 时甚至是大一号图幅，页面尺寸与交付 PDF 不一致（这正是「看到的不是交付的」）。代价是请求预览时**多一次 PDF 渲染**（约 0.5–2 秒/页）；旧 `-PLOT` 光栅仍会在出图调用里生成并保留为回退（所以一次出图会做两次光栅化：一次在 AutoCAD 里做、一次从 PDF 做）。渲染失败只影响预览：保留旧光栅 + warning `PREVIEW_FALLBACK_RASTER`（不含 PDF 本身，出图结果不变），`previewSource` 如实报 `"pdf"` / `"raster"` / `"none"`；`DSH_AUTO_CAD_PREVIEW_FROM_PDF=0` 完全回到旧链路（不渲染、无 warning、`previewSource:"raster"`）。`cad_batch_plot` 逐张渲染裁切后的页面，>3 张失败折成一条汇总 warning，避免 100 张图返回 100 条；layouts 模式仍忽略 `previewPng`。`cad_preview`（模型空间截图）没有改成从 PDF 渲染——它本来就不产出 PDF。
- **A3 不新增工具/路由/worker op**：`render` 是 `cad_pdf` 的新 action，`info` 只增字段；内容分析、渲染、预览改道全在宿主（`index.js` + `pdf-render.ps1`），`cad-worker.ps1` 一行未改（`test-catalog` 有静态门禁防止它漂进去）。
