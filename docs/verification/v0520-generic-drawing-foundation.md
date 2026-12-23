# v0.52.0 通用图纸底座与前移原语 · 整版验收记录（-01～-13）

> 日期：**2026-12-23**（Asia/Shanghai）　｜　范围：**v0.52.0「通用图纸底座与前移原语」**（开工冻结 -01～-05、前移原语 -06、`DrawingProject` 数据合同 -07、适配器协议 -08、二维 Drawing IR -09、二维几何内核 -10、视图与剖切描述 -11、结构校核与拒绝策略 -12、总验收回归 -13，以及 W0 接口接线与整版版本收口）
> 状态：**已发布 v0.52.0（2026-12-23）**。用户明确授权「做版本收口并发布吧」；编号任务 -01～-13 全部完成并分别正式收口，整版独立只读复审通过（Round 1 pass → Round 2 needs-revision 已修 → Round 3 pass 允许发布 → 发布后 Round 4 归档确认 pass；唯一新增 Low 为文档计数，已在归档提交修正，见 §7）。发布提交 **`6d5fd56…`**、annotated tag **`v0.52.0`**（对象 `654e805c…`）；GitHub/CNB Release 附件与 npm `latest=0.52.0` 均已回读，详见 §9。发布后回填提交只更新仓库文档；另有仅 `.gitattributes` 的 CI 检出修复提交，不改运行代码/测试/已发制品。
> 依据：本地任务清单 `v0.52.0-通用图纸底座与原语-任务清单.md`（gitignore，不随公开仓库发布）、`升级方案.md` §21（r54/r55 排期口径，r57/r58/r67/r68 工具面与上下文预算，r73～r76 版本状态，r83 为 -13 收口）、各阶段验收记录与独立审计报告。
> 基线：开工时 `HEAD 23a7e900c195d17cfdf5702b56b83bbe544dbb9a`（`master`）/ `package.json 0.51.1`；工具 **39** / core **17** / 面板路由 **16** / worker op **42**；工具面 **33,486 / 33,500**（描述 3,828 + schema 29,658，余 14）；离线 38 入口 9,976 `ok -` / 2,795 `PASS` / 0 FAIL；`cad_deliver` 24 / `cad_finalize` 13 / `gear.*` 6 / `cad_part` 11 型不变。基线原件保存在 `中间/v0.52.0/v0.52.0-01/`（76 项 SHA-256 快照，仅本地证据）。

## 1. 一句话结果

把通用机械工程图的**第一层地基**落到现有插件中：冻结数据、接口、错误与验收合同；让经确认的结构化 `DrawingProject` 被严格校验，并可在**不启动 AutoCAD** 的情况下确定性编译成可检查的 2D `drawing-ir/1` 与 `draw-plan`；交付首期所需二维几何内核、适配器协议、视图/剖切描述；把依赖原语 `solid`/`donut`/`leader`、多边界与纸空间 `cad_hatch`、LISP 封装真正落到工具链，并在真机 AutoCAD 2026 上量测。

**只交付底座与原语，不交付完整零件工作图或装配图。** `cad_convert` 之类的成图、真实投影/遮挡/剖面线合成、自动标注/BOM/标准件库/UI 不在本版；`cad_project` 只生成确定性计划，不写 DWG、不调用 `cad_draw`/worker。

## 2. 范围、不做与冻结口径

- **交付**：`cad_project`（第 40 个工具，core 18；`validate`/`compile` 纯宿主路径）；随包纯 ESM 库 `lib/drawing`（数据层、IR 层、宿主层）、`lib/geometry`、`lib/view`、`lib/adapters`；`cad_draw` 新增 `solid`/`donut`/`leader`；`cad_hatch.boundary` 多闭合句柄与纸空间 `layout`（仅 boundary；point 仍仅 Model）；`lisp/lib/dsh-primitives.lsp`（`dsh:solid/donut/leader/hatch`）。
- **不做**：完整零件/装配工作图（归 v0.53.0–v0.56.0）；三维实体/ACIS/B-rep/FEA/运动仿真；自由文本/Word/PDF/图片猜尺寸；自动标注、序号、BOM 生成与技术要求；完整标准件库；原 v0.52.0 编辑动词 `array`/`ellipse`/`spline`/`offset`/`fillet`/`chamfer`（顺延 v0.57.0）；界面与正式按需加载改造（归 v0.58.0）；1-E 常量进通用逻辑；上调 33,500 字符工具面上限或破坏旧工具/`cad_part` 旧 11 型/齿轮 records/`cad_deliver` 24/`cad_finalize` 13/`gear.*` 6。
- **冻结合同**：`contractVersion: 4`（-02 泛化边界 ADR、-03 接口与预算 ADR、-04 数据与错误合同 v1.0 + JSON Schema、-05 泛化验收矩阵与夹具；原件未改）。
- **核心口径**：严格校验、缺必填即显式拒绝、不补默认工程值；IR/`draw-plan` 确定性可复现；几何退化/不收敛/空结果显式失败、无部分输出；视图/剖切只做描述、校验与能力协商，不做投影/遮挡/剖面线合成；适配器显式注册、版本精确兼容、能力不足/非法注册/异常贡献失败关闭。

### 2.1 冻结上限与预算（摘要）

| 项 | 冻结值 | 结果 |
|---|---|---|
| 工具面 | 40 工具 / core 18 / 路由 16 / worker op 42；不超过 33,500（-03 最坏预留 33,441） | **描述 3,605 + schema 29,793 = 33,398 ≤ 33,441 ≤ 33,500（余 102）**，未上调上限 |
| `cad_project` 输入 | 项目文件或 ≤8,000 字符内联对象；可选 ≤4,000 字符顶层浅覆盖 `overrides` | 严格 UTF-8/JSON 结构校验，非法参数返回冻结失败信封 |
| `cad_project` 返回 | 成功典型 ≤900/硬 ≤2,000；失败 N=5、单条紧凑 ≤400、典型 ≤1,800/硬 ≤4,000 | 实测成功典型 464 / 最大 471；失败典型 510 / 最大 2,521；单条最大 400；N=5 |
| IR | `drawing-ir/1`：10 类元素、7 类 annotations 兼容面；5,000 元素 / 5,000 输出实体 / 每批 1–1,000 / ≤5 批；IR 与 draw-plan 各 ≤16 MiB | 全部有正反例；超限失败关闭、无半成品；纸空间 TABLE 等 `UNSUPPORTED_OUTPUT_FORM` 不降级 |
| 数据层 | `DrawingProject v1`：14 根字段、对象封闭、31 稳定错误码（17 个数据层码）；配额 100/500/32/2000 与轮廓 4,000 有效顶点 | `normalizeProject`/`validateProject`/`projectHash` 等通过；47 冻结夹具全过 |
| 几何 | 简单闭合多边形环规范化/区域岛/并交差/偏移/六类曲线求交/拆分直线段提取；20,000 边操作上限；冻结容差 | 退化/自交/数值/空结果显式 `GEOMETRY_*` 错误；无部分结果；星形六档性能在预算内 |
| 视图 | `view-description/1`：5 类视图、5 类剖切、局部放大、对齐与比例、可见件声明、14 词能力协商 | `validateViewCombinations` 已接入 `cad_project` 宿主；只描述/校验/协商 |
| 原语精度 | `solid` 顶点/bbox 0 误差；`donut` 内外径/中心/外盒；`leader` 顶点/段长；`hatch` 环数/面积/flags | AutoCAD 2026 真机 ±0.01 mm 级实测通过（2027 未验证） |

## 3. 任务总览（13/13 + W0）

| 编号 | 任务 | 状态（2026-12-23） | 核心交付 / 证据（本地 `中间/v0.52.0/`） |
|---|---|---|---|
| v0.52.0-01 | 记录基线并确认新排期 | ✅ 已完成并收口（2026-12-21） | 基线快照 76 项 `v0.52.0-01/SHA256SUMS.txt` + `verify-snapshot.mjs`；WBS 100 人时=12.5 人日 |
| v0.52.0-02 | 冻结泛化边界（ADR） | ✅ 已完成并收口（2026-12-21） | `合同/02-泛化边界ADR.md` v1.0 + 机器附件；`v0.52.0-02/` |
| v0.52.0-03 | 冻结公开接口与工具面预算 | ✅ 已完成并收口（2026-12-21） | `合同/03-接口与预算ADR.md` v1.0 + 附件；`cad_project` validate/compile、N=5·≤400·≤2000/≤4000、预算 33,486→33,141（最坏 33,441≤33,500）；`v0.52.0-03/` |
| v0.52.0-04 | 冻结数据与错误合同 | ✅ 已完成并收口（2026-12-21） | `合同/04-数据与错误合同.md` v1.0 + JSON Schema + 机器附件 + 47 夹具；31 错误码；`v0.52.0-04/`；check 94/94 |
| v0.52.0-05 | 冻结泛化验收矩阵 | ✅ 已完成并收口（2026-12-21） | `合同/05-泛化验收矩阵.md` v1.0 + 附件 + 54 新夹具；12 正例/6 原语/73 反例/8 边界/4 兼容/7 后续；check `--final` 102/102；`v0.52.0-05/` |
| v0.52.0-06 | 前移原 D1 原语（W1） | ✅ 已完成并正式收口（2026-12-21） | `cad_draw` `solid`/`donut`/`leader`；`cad_hatch` 多边界+纸空间 `layout`；`lisp/lib/dsh-primitives.lsp` 18,438 B；离线套件 449/449；AutoCAD 2026 真机 348/348；`v0.52.0-06/验收记录.md`、`06/` |
| v0.52.0-07 | `DrawingProject` 数据合同（W2） | ✅ 已完成并正式收口（2026-12-21） | `lib/drawing` 数据层：schema/ADR/47 夹具随包；`normalizeProject`/`serializeProject`/`parseProject`/`projectHash`/`validateProject`/`sortErrors`；schema 196/196、validation 786/786；`07/验收记录.md` |
| v0.52.0-08 | 零件/组件适配器协议（W4） | ✅ 已完成并正式收口（2026-12-23） | `lib/adapters/**` 14 文件/100,022 B；`parts/index.js` 仅加法导出；`test-adapter-protocol.mjs` 13 组/5,167 断言；`options.adapterRegistry` 加法接入 host/compile；旧 11 型金样零回归；`08/验收记录.md` |
| v0.52.0-09 | 二维 Drawing IR 与输出适配（W2） | ✅ 已完成并正式收口（2026-12-22） | `lib/drawing/ir/**` 12 文件/128,059 B；10 类元素、7 类 annotations、原生 DIMENSION/HATCH/TABLE 语义、确定性 draw-plan、`$ref` 契约；`test-drawing-ir.mjs` 53 组/561,170 断言；`09/验收记录.md` |
| v0.52.0-10 | 通用二维几何内核（W3） | ✅ 已完成并正式收口（2026-12-22） | `lib/geometry/**` 14 文件/197,983 B；`test-geometry-kernel.mjs` 35 组/35,212 断言；矩阵 20/20、语义 22/22、性能 4/4、星形六档预算内；`10/验收记录.md` |
| v0.52.0-11 | 视图与剖切描述（W3） | ✅ 已完成并正式收口（2026-12-23） | `lib/view/**` 10 文件/100,788 B；`view-description/1`；`test-view-section.mjs` 13 组/8,080 断言；`validateViewCombinations` 接入宿主；`11/验收记录.md` |
| v0.52.0-12 | 结构校核与拒绝策略（W2） | ✅ 已完成并正式收口（2026-12-22） | `lib/drawing/project/**` 10 文件/110,071 B；`executeProjectTool` 信封/报告/截断/清理/错误映射；`test-drawing-project-tool.mjs` 63 组/12,939 断言；`12/验收记录.md` |
| v0.52.0-13 | 内核与前置原语测试（W4） | ✅ 已完成并正式收口（2026-12-23） | `scripts/test-v0520-regression.mjs` 163,211 B，14 组/1,291 断言/0 失败；`13/验收记录.md`；独立审计 Round1→Round4 `pass-formal-closure` 0/0/0/0/0 |
| W0 / O-06-01 | 接口接线与工具面瘦身 | ✅ 已完成并正式收口（2026-12-22） | `cad_project` 注册（冻结 desc 123 + schema 396）、`CORE_TOOL_NAMES` 18、`output.render=renderProjectEnvelope`、`execute` 仅调 `executeProjectTool`（0 worker）；`scripts/test-v0520-interface.mjs` 178 断言；81 条冻结文案 trim 81/81；`W0/验收记录.md` |

- **开工冻结 5/5**（-01～-05）合同/矩阵/基线原件未在实现阶段改写；-02～-05 的独立复核与回填确认见各自验收记录。
- 各模块的独立只读审计（新上下文 non-fork）均由实现者之外完成，具体轮次、发现与关闭证据见各模块 `验收记录.md` 与 `audit/`；-13 的最终审计链为 `needs-revision` 0/0/2/2/1 → `pass` 0/0/0/1/1 → `needs-revision` 0/0/1/0/0 → `pass-formal-closure` 0/0/0/0/0。

## 4. 验收矩阵对照（整版）

| 维度 | 冻结要求 | 结果与证据 |
|---|---|---|
| 数据与版本合同 | 合法 `DrawingProject` 可规范化/稳定序列化/纯函数校验；坏数据定位到 JSON 路径与稳定错误码；不补默认值 | ✅ `lib/drawing` 数据层；schema 196/196；validation 786/786；47 冻结夹具全过；17 个数据层码在 31 稳定错误码内；总回归组 1–2 独立复核 |
| 2D IR 与输出适配 | 10 类 IR 元素、7 类 annotations；owner/稳定 ID/变换/样式；确定性转换；原生 DIMENSION/HATCH/TABLE 不用文字或线冒充；未知/不支持显式报错 | ✅ `lib/drawing/ir`；`validateIR`/`convertToDrawPlan`/`serializeIR`/`serializeDrawPlan`；53 组/561,170 断言；5,000/5,000/≤5 批/16 MiB；纸空间 TABLE 等 `UNSUPPORTED_OUTPUT_FORM`；总回归组 3–4 重复构建与跨进程 stdout 逐字节一致 |
| 通用二维几何内核 | 闭合轮廓规范化、区域/岛识别、基础裁剪与布尔/偏移、圆/弧/线求交与轮廓提取；退化显式失败、无部分结果 | ✅ `lib/geometry/**` 14 文件/197,983 B；35 组/35,212 断言；独立 oracle（Shoelace/格点/射线法/解析值）、四层嵌套岛、带孔/非凸、六类曲线、错误模型 204 断言；性能 4/4 与 4000 边星形六档全 `withinBudget=true` |
| 视图与剖切描述 | 主视/俯视/端视、全剖/半剖/局部剖/斜剖/断面、局部放大、对齐与比例、可见件声明；非法组合显式拒绝 | ✅ `lib/view/**` 10 文件/100,788 B；13 组/8,080 断言；`validateViewCombinations` 接入 `cad_project`（`N-VIEW-01/02`）；仅描述/校验/协商，不做投影或剖面线合成 |
| 适配器协议 | 内置之外可接入测试件；参数合同/版本兼容/能力协商/二维贡献→IR；未知、不兼容、缺能力、非法注册失败关闭 | ✅ `lib/adapters/**` 14 文件/100,022 B；13 组/5,167 断言；示例 `x-demo.widget` 未内置、显式注册 `front`；旧 11 型金样 16 记录+7 异常文本零回归；协议 IR 与内建基线逐字节一致 |
| 前移原语与 LISP | `solid`/`donut`/`leader`；`cad_hatch` 多闭合句柄、内外环、纸空间；LISP `dsh:*` 随包；真机每原语 ±0.01 mm | ✅ `06/` + `13/`；离线套件 449/449；AutoCAD 2026 真机原语 348/348；8 个样张 DWG；失败先拒绝再写入、撤销/备份/清理断言通过；LISP 从解包路径真机加载成功；总回归组 11 离线复核契约 |
| `cad_project` 宿主与拒绝策略 | 严格校验+确定性投影+信封/报告/预算/清理；非法输入 fail-closed、0 worker 调用；不写 DWG | ✅ `lib/drawing/project/**` 10 文件/110,071 B；63 组/12,939 断言 + 总回归组 10；成功/失败返回体实测见 §2.1；只写 `<outputRoot>/<taskSlug>/中间/项目/<hash12>/{report.json,ir.json,draw-plan.json}`；失败只留失败报告并清理旧 IR/计划 |
| 泛化守住 | 产品代码无 1-E 常量；1-E 仅矩阵一行；换数据不改代码；不把底座称为工作图 | ✅ 静态扫描 100 文件 / 4,000,158 B / 0 命中 / tree `20ae2cc53a86a8cce21d412f4bc29d41b7cacade3684c30598cefd676ee9c1dd`；1-E 常量仅存在于合同/夹具/矩阵；全部工作图/装配/标注/BOM 等未越界实现或宣称 |
| 兼容、预算与上下文 | 旧 39 工具行为/字段兼容；`cad_part` 旧 11 型、齿轮 records、`cad_deliver` 24、`cad_finalize` 13、`gear.*` 6 无回归；总常驻 ≤33,500；返回体量在冻结上限内 | ✅ 40 工具/core 18/路由 16/worker op 42；工具面 3,605+29,793=33,398≤33,441≤33,500（余 102）；旧 39 工具名称/顺序/行为保持（仅按冻结方案压缩 81 条文案）；`cad_project` 成功≤2,000/失败≤4,000/N=5/单条≤400 实测达标 |
| 文档与独立复审 | guide/limits/CHANGELOG/verification/README 对应增量真实；任务清单与升级方案状态回填；独立新上下文复审无未关闭 B/H/M；未验证项如实披露 | ✅ `docs/guide.md`、`docs/limits.md`、`CHANGELOG.md`、`README.md`/`README.en.md` 与本记录同步；整版独立只读复审结论见 §7；2027 未验证、只交付底座与原语等边界已披露 |

## 5. 交付物清单（随包代码与测试）

| 交付 | 路径 | 规模 / 断言（发布候选树实测） |
|---|---|---|
| DrawingProject 数据层 + IR + 宿主 | `lib/drawing/**`（含随包 schema、ADR、合同夹具、中文 README） | **81 文件 / 625,370 B**；schema 196、validation 786、IR 53 组/561,170、project-tool 63 组/12,939 断言 |
| 二维几何内核 | `lib/geometry/**`（13 纯 ESM + 中文 README） | **14 文件 / 197,983 B**；`test-geometry-kernel.mjs` 35 组/35,212 断言 |
| 视图与剖切描述 | `lib/view/**`（9 纯 ESM + 中文 README） | **10 文件 / 100,788 B**；`test-view-section.mjs` 13 组/8,080 断言 |
| 适配器协议 | `lib/adapters/**`（含中文 README、未内置示例 `examples/demo-widget.js`） | **14 文件 / 100,022 B**；`test-adapter-protocol.mjs` 13 组/5,167 断言；`parts/index.js` 仅加法 |
| 前移原语与 LISP | `index.js`、`cad-worker.ps1`、`parts/index.js`、`lisp/lib/dsh-primitives.lsp`（18,438 B） | `test-v0520-primitives.mjs` 449 断言；真机 `test-v0520-primitives-real.mjs` 348 断言；`test-v0520-interface.mjs` 178 断言（版本断言随发布更新为 0.52.0） |
| 总验收纯离线回归 | `scripts/test-v0520-regression.mjs` | **163,211 B；14 组 / 1,291 断言 / 0 失败**；不启动 AutoCAD/worker/COM，运行期不读 `中间/`，只写 `os.tmpdir()` 并清理 |
| 发布脚本 | `scripts/release.mjs` | v0.52.0 使用 `--current --yes --no-npm --verify-download`（见 §9） |

- 包清单 `package.json.files` 已包含 `lib/drawing`、`lib/geometry`、`lib/view`、`lib/adapters`、`lisp`、`docs`；`test:offline` 47→**48** 个 Node 入口（新增回归套件）。`package.json` 版本发布前为 `0.51.1`，收口提交 bump 为 **`0.52.0`**；README.md 三处与 `docs/architecture.html` 四处版本标记同步；`scripts/test-v0520-interface.mjs` 的版本断言同步更新为 0.52.0（非弱化）。
- 未改动：合同冻结原件与 47 夹具、`parts/` 旧 11 型行为、既有工具契约、`cad_deliver`/`cad_finalize`/`gear.*` 检查代码、发布脚本逻辑。

## 6. 发布候选树门禁（2026-12-23，版本 0.52.0 的最终收口树）

> 以下为整版收口时在 **`package.json 0.52.0` 的发布候选树**上重新采集的门禁；原始日志/JSON 保存在本地 `中间/v0.52.0/release/`（gitignore，不随 npm 包发布）。与 -13 时点（版本 0.51.1）相比，产品运行时与测试逻辑除 `test-v0520-interface` 的版本断言外未改；文档与版本号更新后全量离线由 `release.mjs` 在发版时再跑一遍（见 §9）。

### 6.1 全量离线、工具面与静态卫生

| 门禁 | 命令 | 结果 | 证据（本地） |
|---|---|---|---|
| 全量离线 | `npm run test:offline` | **48 入口 exit 0 / 155.289 s / stdout 1,832,089 B / 21,348 行 / `ok -` 18,159 / `^PASS` 2,856 / `FAIL -` 0 / `not ok` 0**（stderr 1,546 B 为既有诊断/弃用提示，无 FAIL） | `release/logs/rc-offline-full.{log,stderr.log,summary.json,meta.txt}` |
| 总回归套件 | `node scripts/test-v0520-regression.mjs --report=…` | exit 0；**14/14 组、1,291/1,291 断言、0 失败** | `release/logs/rc-regression-report.json`、`rc-regression.log` |
| 接口套件 | `node scripts/test-v0520-interface.mjs` | **178/178**；版本断言期望值更新为 0.52.0 | `release/logs/rc-interface-pre.log`（同名 178 断言） |
| 工具面 | `node scripts/measure-cost.mjs --json` | **40 工具 / 描述 3,605 / schema 29,793 / 合计 33,398 / 上限 33,500 / 余 102 / ok:true** | `release/logs/rc-measure-cost.json` |
| 静态扫描（1-E 常量/夹具依赖） | `node 中间/v0.52.0/v0.52.0-05/tools/static-scan.mjs --json --out …` | **100 文件 / 4,000,158 B / 0 命中 / `pass:true` / productTreeSha256 `20ae2cc53a86a8cce21d412f4bc29d41b7cacade3684c30598cefd676ee9c1dd`** | `release/logs/rc-static-scan.{log,json}` |
| 原始基线快照 | `node 中间/v0.52.0/v0.52.0-01/verify-snapshot.mjs` | **76/76**，failed 0；-01 原件未改写 | `release/logs/rc-snapshot.log` |
| 目录测试 | `node scripts/test-catalog.mjs` | exit 0；`ALL TESTS PASSED`（README/architecture/package 版本一致，40/core 18/16/42 等） | `release/logs/rc-catalog-pre.log` |

- 对照 -08 最终基线（47 入口 / 16,868 `ok -` / 2,856 `PASS` / 0 FAIL）：48 入口 = +1 回归套件；`ok -` 增量 +1,291；`PASS` 不变；未删减任何既有断言。
- 说明：静态扫描 `productTreeSha256` 与 -13 时点的 `b10e2cad…` 不同是因为随包产品根中 `package.json` 版本字段由 `0.51.1` 改为 `0.52.0`（文件数与总字节数不变）；产品运行时代码本身未改。

### 6.2 打包与解包自跑（发布候选，版本 0.52.0）

下表为发布候选树（版本 0.52.0，含本轮整版复审 Low 修复与 §7 回填、§6.2 文本回填前）的预打包与解包自跑；发版时由 `release.mjs` 在最终提交上重新 `npm pack`，同一 tgz 同时用于 GitHub/CNB Release 附件，其最终字节数/SHA-256/条目数见 §9。

| 项 | 结果 | 证据（本地 `中间/v0.52.0/release/`） |
|---|---|---|
| `npm pack --ignore-scripts` | `hcykksk-dsh-auto-cad-0.52.0.tgz`：**259 条目 / 3,150,677 B / unpackedSize 11,204,229 B**；`shasum 97874dcbb5256b12f4276b10ada9390a8a972e2d`；`integrity sha512-WOLsUzORQ0G6fTJ0hih7mG6CS15b4xXB3p/xKU6/AbGc4wN60ZvuXfh+pKKLbrrf+F22fK8Aw03/k84yqvvqIw==`；SHA-256 **`cf01e39c43240374692d08ade25c23e32acdfaee07b79c237d4be59f6fdf8126`**；含 `scripts/test-v0520-regression.mjs`、`lisp/lib/dsh-primitives.lsp`、`docs/limits.md`、`docs/verification/v0520-generic-drawing-foundation.md`，无 `中间/`、任务清单、升级方案 | `logs/rc-npm-pack.json`、`logs/rc-pack.stdout.log`、`release/pack/hcykksk-dsh-auto-cad-0.52.0.tgz` |
| 解包自跑 | 解包 259 文件后：回归 **14/14 组、1,291/0 断言**；接口 **178/178**；schema **196/196**；validation **786/786**；`measure-cost` **40 / 33,398 / ok**；`import` `{tools:40,hasProject:true,exports:459}`；**6 项全部 exit 0**（不宣称解包全量 48 入口） | `logs/unpacked-summary.json`、`logs/unpacked-{regression,interface,schema,validation,measure,import}.log`、`release/unpacked-package/` |

> 上述预打包（H1）树与最终 tag 树（`6d5fd56…`）仅本记录 `docs/verification/v0520-generic-drawing-foundation.md` 一个文档不同（H1 打包于 §6.2 回填前，之后本记录补入 §6.2/§6.3、Round 2 段落与发布回读）；产品运行时、测试、README/guide/limits/architecture 等逐字节一致。最终 tag 制品由 `release.mjs` 重新打包，实测 **259 条目 / 3,152,569 B / SHA-256 `AB02E67D6CCCC2DDF3F8AD235B87401B748AC4D2D451853BB55BFC90FBA944D5`**，见 §9。

### 6.3 真实 AutoCAD（仅 2026）

本次发布候选树复跑（AutoCAD 2026 `25.1s (LMS Tech)` / `R25.1.164.0.0`，简体中文；**2027 未运行、未验证**）：

| 门 | 命令 | 结果 | 证据（本地 `中间/v0.52.0/release/`） |
|---|---|---|---|
| -06 新原语（单独真机） | `$env:DSH_AUTO_CAD_PRIMITIVES_REAL='1'; $env:DSH_AUTO_CAD_PRIMITIVES_EVIDENCE='中间/v0.52.0/release/real/primitives'; node scripts/test-v0520-primitives-real.mjs` | **exit 0 / 348/348 / failures=0 / 49.078 s**；在版本 0.52.0 的发布候选树（`packageVersion=0.52.0`）上重新实测；8 个样张 DWG；solid 顶点/bbox、donut 内外径/中心/外盒、leader 顶点/段长、hatch 环数/面积/flags、LISP `dsh:*` 从解包包加载、拒绝先于写入/撤销/备份全部通过；`cleanup.exited=true`、`remainingAcadPids=[]` | `logs/rc-real-primitives.{log,meta.txt}`、`real/primitives/{environment-2026.json,measurements-2026.json,autocad-cleanup-state.json,package-pack-2026.json,真实样张 DWG}` |
| 既有 worker 集成（含出图，未设 `NO_PLOT`） | `$env:DSH_AUTO_CAD_IT='1'; node scripts/test-worker.mjs` | **exit 0 / 72.998 s / `ALL WORKER INTEGRATION TESTS PASSED`**；覆盖连接、绘图、`save_as`/LISP dump/review/BOM、事务、预览、`export_pdf`（`-PLOT` 命令线）、`cad_lisp` 元数据（221,184 B / 1,495 行 / entityDelta +5）等；2 条既有 skip（support-path 手工夹具、测试环境中非测试自建的 `Drawing1.dwg` 保留不动），无 FAIL；清理：AutoCAD PID 44148 `exited=true`、`quitRequested=true`、`remainingAcadPids=[]` | `logs/rc-worker-integration.log`、`logs/rc-worker-integration.meta.txt`、`logs/rc-worker-integration-cleanup.json` |
| 首次尝试失败与清理（留痕，不覆盖） | 同上（首轮） | exit 1 / 40.113 s：第 3 步 `save_as` + LISP dump + review/BOM 过程中出现既有 COM 调用被拒瞬态 `AutoCAD kept rejecting the call for 5000 ms (0x80010001)`；自动清理脚本记录当时未退出（`exited:false, remainingAcadPids:[28820]`），随后以 `Stop-Process` 终止本轮实例 PID 28820，并由 COM 优雅退出随后由 explorer 启动的实例 PID 6472、删除临时测试目录；**复跑前确认 acad 为空**，复跑通过后清理记录 PID 44148 `exited:true`、`remainingAcadPids:[]`；**不宣称 COM 瞬态已根治** | `logs/rc-worker-integration-attempt1-failed.{log,meta.txt}`、`logs/rc-worker-integration-attempt1-cleanup.json`（自动脚本原始记录）、`logs/rc-worker-integration-attempt1-cleanup-pwsh7.json`、`logs/rc-attempt1-final-cleanup-state.json`（最终清理状态）、`logs/rc-worker-integration-cleanup.json` |

- 真机证据只证明 -06 原语与既有 39 工具/worker 集成行为（含出图），不证明 `cad_project` 的 IR 计划已原生执行，也不证明完整工作图可交付。复跑时 `package.json` 版本为 0.52.0，产品运行时源码与最终发布 tag 提交一致；发布 tag 的 npm 制品由 GitHub Actions 重新打包，不宣称对 npm 制品逐文件重跑真机。
- 首次失败后曾出现一个由 explorer 启动的新 AutoCAD 实例（`Drawing1.dwg`），已通过 COM `Quit` 优雅退出；清理记录与失败日志保留。最终清理状态 `logs/rc-attempt1-final-cleanup-state.json` 记录复跑前与回读时 acad 进程均为空。
- 真机运行时包载体核对：`test-v0520-primitives-real.mjs` 在测试内自行 `npm pack` 的 0.52.0 tgz（259 文件，SHA-256 `55d9f0637f7f5b5a89522335098174867f0f293551620f51b369f9b01baf781c`）与 Round 1 树（`cbbf500…`）逐文件比对，仅 `CHANGELOG.md` 与 `docs/verification/v0520-generic-drawing-foundation.md` 两个文档不同（真机运行后更新了 CHANGELOG 与验收记录）；Round 2 回填另改了 `docs/limits.md` 与 `docs/verification/v0510-observability-query.md`（仅文档，无产品运行时改动），Round 2 复核时当前树与真机包共 4 个文档不同，产品运行时、README/guide/architecture 与测试逐字节一致（独立审计 `audit-real-package-vs-tree.json`、`round2-audit-real-package-vs-current.json`）。

## 7. 整版独立复审（新上下文 non-fork，只读）

### Round 1（2026-12-23，发布候选 `HEAD cbbf50057f59db5a06a96ae6fcd34c678537fdcc`）

- **审计者**：`v0520-release-auditor`（未参与实现的新上下文 non-fork `subagent`；只读 tracked 文件，只写 `中间/v0.52.0/release/audit/**` 与自建临时目录；未启动 AutoCAD/worker/COM；未 commit/tag/push/publish）。
- **结论**：**`pass`（发布就绪；无未关闭 Blocker / High / Medium）**；计数 **B/H/M/L/I = 0/0/0/5/2**。报告 `中间/v0.52.0/release/audit/round1-v0520-release-auditor.md`（27,522 B / SHA-256 `8df9cd9d253c26bc99365eed0cd664968db0e7422c91550ba0022e92428fb0b0`）；JSON `round1-v0520-release-auditor.json`（21,606 B / SHA-256 `ababcbe700d97f87005948dc837ab45c5ae78ffec6adf32a4b11d243478a3b9e`）；审计完整性基线/终验与 66 个产物哈希见 `audit-integrity-final.json`、`audit-artifact-hashes.json`。
- **独立复跑（原始输出全部在 `中间/v0.52.0/release/audit/`）**：全量离线 `npm run test:offline` **exit 0 / 162.174 s / 1,832,102 B / 21,348 行 / `ok -` 18,159 / `^PASS` 2,856 / `FAIL -` 0 / `not ok` 0**（与 lead 计数逐项一致，耗时/字节为动态量）；总回归 **14 组 / 1,291 断言 / 1,291 通过 / 0 失败**；接口 **178/178**（严格 `=== "0.52.0"`，未弱化；与 -13 解包包仅该版本断言行不同）；`measure-cost` **40 / 3,605 / 29,793 / 33,398 / 余 102 / ok:true**；快照 **76/76**；静态扫描 **100 文件 / 4,000,158 B / 0 命中 / tree `20ae2cc5…c1dd`**（与 lead JSON 除 `generatedAt` 外逐字段相等）；`test-catalog` **exit 0 / ALL TESTS PASSED / 1,146 ok**；`release.mjs --current --verify-download --no-npm` 干跑 exit 0、无阻塞、标题解析 `v0.52.0 —— 通用图纸底座与前移原语`、双端令牌 ✅；`npm pack --dry-run --json` 259 条目 / 3,148,269 B / unpacked 11,197,802 B、无 `中间/`/任务清单/升级方案。
- **独立核对**：审计前后 HEAD/tree 不变、`git status --porcelain` 空、267/267 tracked 文件与 HEAD blob 一致（审计期间唯一 raw 变化为验收记录行尾 LF→CRLF，blob 未变）；对照 0.51.1 源基线仅 8 个文档/package/接口测试改动 + 新增验收记录，**运行时产品文件零改动**；13 项任务、合同 `contractVersion 4`、40/18/16/42、`cad_part` 11/`cad_deliver` 24/`cad_finalize` 13/`gear.*` 6、基线 39/17/16/42/33,486 全部核对一致；真机读回原语 348/348 / 49.078 s、worker 集成含出图 exit0 / 72.998 s、清理无残留；当前/远端无 `v0.52.0` tag、npm 无 0.52.0（latest 0.51.1）、两远端 master 可快进；审计结束 `Get-Process acad` 为空、无残留后台作业。
- **Findings 与 lead 处置**：

| 编号 | 级别 | 发现 | 处置（回填提交） |
|---|---|---|---|
| AUD-RL-R1-01 | Low | 候选树文档提前采用“已发布/复审通过”措辞（时序性：审计时 tag/Release/npm 尚未执行） | **已消解（发布成功回读后关闭）**：2026-12-23 发布成功——tag `v0.52.0`、GitHub/CNB Release 附件双端独立回读哈希一致、npm `latest=0.52.0`（§9），发布态措辞已成事实。 |
| AUD-RL-R1-02 | Low | 验收记录两处 `lib/drawing/project/**` 规模沿用 -12 旧值 101,923 B | **已修**：两处改为最终实测 **10 文件 / 110,071 B**（`lib/drawing/**` 总计 81 / 625,370 B 不变）；§5 与 §3 表一致 |
| AUD-RL-R1-03 | Low | `中间/v0.52.0/06/验收记录.md` 不存在（本记录 §10 与 limits 两处）；`06/` 无 `audit/` | **已修**：改为实际 `中间/v0.52.0/v0.52.0-06/验收记录.md`；独立审计目录限定为 `07..13/audit` 与 `W0/audit`；`06/` 仅原始证据 |
| AUD-RL-R1-04 | Low | 首轮 worker 集成失败的最终清理缺持久化工件（自动清理记录为 `exited:false`） | **已补证**：新增 `logs/rc-attempt1-final-cleanup-state.json` 并写入 §6.3：自动清理记录 → 终止 PID 28820 → COM 优雅退出 PID 6472 → 删除临时目录 → 复跑前 acad 为空 → 复跑清理 PID 44148 `exited:true`、`remainingAcadPids:[]`；不宣称 COM 瞬态已根治 |
| AUD-RL-R1-05 | Low（预存） | 3 处 tracked 文档链接/锚点失效（v0.51.1 已存在） | **已修**：`docs/limits.md` 在 C3 标题前补显式 HTML 锚点（审计 slug 简化会删下划线，GitHub 实际保留下划线）；`docs/verification/v0510-observability-query.md` 两处缺失的 `real-c1/README.md` 链接改指实际存在的 `中间/v0.51.0-c5/real-c1/验收记录.md`；仅链接修复，不改历史结论 |
| AUD-RL-R1-06 | Info | §6.2/§7/§9 与本地任务清单/账本/升级方案按流程待回填 | **已回填（已完成）**：§6.2/§7/§9、本地任务清单/当前状态/升级方案 r84 均已回填实际发布/回读数据（发布后回填提交只更新仓库文档，不改 tag 制品）。 |
| AUD-RL-R1-07 | Info | 发布预检无阻断；残余风险为 Actions/OIDC 异步失败与历史 CI 偶发 flake | **已核验**：Actions `publish` run 51302533829 success（OIDC，npm latest=0.52.0 已回读）；tag 提交 CI run 51302439758 因 Windows CRLF 冻结副本失败，`.gitattributes` 修复提交 `65945a4` 的 CI run 51304221798 success；失败/重试与修复均如实记录于 §9。 |

### Round 2（2026-12-23，发布前最终确认首轮；`HEAD 05b3e4ac9fa2978230025aa033e5e0efe985a71c`）

- **结论**：**`needs-revision`**；**B/H/M/L/I = 0/0/1/3/1**。报告 `中间/v0.52.0/release/audit/round2-v0520-release-auditor.md`（19,175 B / SHA-256 `babacc628ddafc5967f61c5421b9f4dba777b4f1a4f95f8cf2d5febf5da0a3ad`）；JSON `round2-v0520-release-auditor.json`（22,759 B / SHA-256 `66dd067c153819aeb4cbc07bb9b6c998522a61cff054b5495131d83376e325d1`）。
- **唯一 Medium · AUD-RL-R2-01（文档时序矛盾）**：本记录 §7 曾把 R1-01/R1-06 处置写成“已消解/已回填”，而同文件 §9、`release-info.json`（`stage=pre-release`）、`当前状态.json`（`release.status=pending`）与“无 tag/npm/Release”的事实表明发布尚未执行。**lead 处置**：上表 R1-01 改为“待发布成功后消解（当前未关闭）”，R1-06 改为“部分回填（当前未全部关闭）”，R1-07 保持发布后核验；§9 保持发布前占位，待发布成功后由回填提交补实际证据并把 R1-01 标为已消解。
- **Low 处置**：AUD-RL-R2-02（§6.3 真机包差异只对 Round 1 树成立的表述）→ 已限定为 `cbbf500` 时点并补记 Round 2 两文档改动，当前树共 4 个文档不同；AUD-RL-R2-03（§6.2 预打包与当前树差异说明不准确）→ 已改为“仅本记录 §6.2 段文本差异（§7 已含于预打包树；§9 两边均为发布前占位）”；AUD-RL-R2-04（Info，最终清理状态 JSON 为事后汇总工件）→ 保留披露，不冒称原始实时输出（原始自动清理记录与重跑清理 JSON 同时保留）。
- **Round 1 五项处置复核**：R1-02 / R1-03 / R1-04 / R1-05 **ADDRESSED**（110,071 B、路径、最终清理状态、29 md + 1 HTML / 475 链接 / 0 问题）；R1-01 仍 OPEN 待发布成功后消解；R1-06 部分（§9 待发布）；R1-07 预检复跑通过、发布后核验待执行。
- **独立复跑（`audit/round2-*`）**：`git diff cbbf500 05b3e4a` 仅 3 个 docs 文件（36+/10-），产品/测试/package 未动，267 tracked 文件与基线一致、无 acad；全量离线 **exit 0 / 159.4 s / 21,348 行 / `ok -` 18,159 / `^PASS` 2,856 / FAIL 0 / not ok 0**；回归 **14/1,291/0**；接口 **178/178**；catalog **exit 0 / ALL TESTS PASSED（1,146 ok）**；measure **40/3,605/29,793/33,398/余 102/ok**；快照 **76/76**；静态扫描 **100/4,000,158 B/0 命中/tree `20ae2cc5…c1dd`**；发布干跑 exit 0（与 Round 1 输出逐字节同，唯一提醒为 tag 版本差预期）；§6.2 实测一致：tgz 3,150,677 B / 259 条目 / unpacked 11,204,229 B / SHA-256 `cf01e39c…f8126` / SHA-1 `97874dcb…e2d`，与 `pack-prebackfill` 相同，解包 6 项自跑 exit 0；无 `v0.52.0` tag、npm 0.52.0 E404、CNB master 仍 `23a7e90`。
- **残余风险（非阻断，信息）**：本轮 `git ls-remote origin` 两次出现 `schannel` TLS 握手失败（CNB 正常、同轮 GitHub API 令牌检查通过）；发布时若 GitHub 网络仍抖动，`release.mjs` 可能需按实际结果重试 push/Release。

### Round 3（2026-12-23，发布前最终只读确认；`HEAD 6d5fd56d4e38dde0970335b930ee13e45bca25d2`）

- **结论**：**`pass` — 允许执行发布**；计数 **B/H/M/L/I = 0/0/0/3/1**（无未关闭 Blocker/High/Medium）。报告 `中间/v0.52.0/release/audit/round3-v0520-release-auditor.md`（13,016 B / SHA-256 `14e7caa18ea317d9a00c4a48e72e45f470621198d06603279b36df40bd2f299c`）；JSON `round3-v0520-release-auditor.json`（19,255 B / SHA-256 `9cbe9d0402444209d29f9ef1b0d1e9e9ebf866574fce4609a50c8aabbb8b96c5`）。
- **核对与处置**：`git diff 05b3e4a 6d5fd56` 仅 `docs/verification/v0520-generic-drawing-foundation.md`（14+/5-），产品/测试/package 未动，267 tracked 文件与基线一致，工作树干净、无 acad；**AUD-RL-R2-01 Medium → ADDRESSED**（R1-01 改为“待发布成功后消解（当前未关闭）”，R1-06 改为“部分回填”，R1-07 保持发布后核验，§9 保持发布前占位，与 `release-info.json`/`当前状态.json`/无 tag/npm 一致）；**AUD-RL-R2-02 → ADDRESSED**（真机包差异限定 cbbf500 时点并补记 Round 2 两文档）；**AUD-RL-R2-03 → ADDRESSED**（在 05b3e4a 上）；**AUD-RL-R2-04 → 保留披露**（最终清理状态为事后汇总工件，同时保留原始清理记录与重跑清理 JSON）。新增 Low：**AUD-RL-R3-01**（§6.3 末尾误引 `round2-audit-pack-vs-tree.json`，应为 `round2-audit-real-package-vs-current.json`）、**AUD-RL-R3-02**（§6.2 注在 6d5fd56 下“仅 §6.2 段”措辞过期）→ 均已在发布后回填提交修正（见 §6.2/§6.3）。
- **独立复跑（`audit/round3-*`）**：接口 **178/178**；catalog **exit 0 / ALL TESTS PASSED（1,146 ok）**；回归 **14 组/1,291/0**；measure **40/3,605/29,793/33,398/余 102/ok**；快照 **76/76**；链接检查 **29 md + 1 HTML / 475 链接 / 0 问题**；**全量离线 exit 0 / 168.02 s / 21,348 行 / `ok -` 18,159 / `^PASS` 2,856 / FAIL 0 / not ok 0**（stdout 1,832,094 B / stderr 1,546 B）；发布干跑前两次 exit 0 但含 `git ls-remote ORIGIN` 的 `schannel TLS handshake failed` warning，第三次恢复干净（704 B / 18 行 / SHA-256 `fa2980e5…`，与 Round 1/2 逐字节相同）。
- **发布后状态**：Round 3 允许的发布已执行并成功回读（§9）；AUD-RL-R1-01 已随发布成功消解、R1-06/R1-07 已回填/核验（见上表与 §9）。归档只读确认见 Round 4。

### Round 4（2026-12-23，发布后归档极小只读确认；`HEAD a361e7077a15bf8b0d194ed44561fbff9fa09dd5`）

- **结论**：**`pass`（发布后归档确认通过）**；未关闭 **B/H/M/L/I = 0/0/0/1/1**（本轮新增唯一 Low AUD-RL-R4-01，为 §9 CI 失败条数表述；AUD-RL-R2-04 Info 保留披露）。报告 `中间/v0.52.0/release/audit/round4-v0520-release-auditor.md`（14,553 B / SHA-256 `ac366d6bb6bf76ba3a0203ed58505a197adfe8594f051075e660088adb4852e0`）；JSON `round4-v0520-release-auditor.json`（18,286 B / SHA-256 `a2f6e164333f4483424517dd1337f41d40189b68aefbc08bcddc565c6e6668c8`）。
- **独立回读**：HEAD `a361e70…` / tree `49759cf…`，工作树干净、267 tracked 审计期间零变化、无 acad；`git diff 6d5fd56 65945a4` 仅 `.gitattributes`（+5 行）；`git diff 65945a4 a361e70` 仅 `CHANGELOG.md`（1+/1-）与验收记录（31+/8-）。网络只读回读：两远端 master 均 `a361e70…`、tag 对象均 `654e805c…` → peeled `6d5fd56…`；GitHub Release id `494349622`、`published_at 2026-12-23T09:52:23Z`、asset digest `sha256:ab02e67d6cccc2ddf3f8ad235b87401b748ac4d2d451853bb55bfc90fba944d5`；CNB Release id `2135674684112461824`、created `2026-12-23T09:51:38Z`；GitHub/CNB 附件重新下载均 3,152,569 B / `ab02e67d…fba944d5`，与本地两份 readback 副本和 `release.log` 一致。npm `latest=0.52.0`、gitHead `6d5fd56…`、shasum `93dcadac4939bb706c64ad8855c9e242c7471e76`、fileCount 259、unpacked 11,096,507、publish `2026-12-23T09:58:33.877Z`；重新下载 npm tarball 3,144,480 B / `c6e402630a4eebc96b8a76d63c1cdfe25de78e5cacce9d977524306c225805c6`，解包 259 文件、回归 14/1,291/0、接口 178/178、measure 40/33,398/余102/ok。Actions：publish **51302533829 success**（6d5fd56）；ci **51302439758 failure**（6d5fd56，CRLF 检出）；ci **51304221798 success**（65945a4）；ci **51305397999 success**（a361e70）。`release.log` 1,859,401 B / 21,422 行 / SHA-256 `f23b629b…` / exit 1 / 223.26 s，`release-resume.log` 2,578 B / `171c10e9…` / exit 0 / 23.915 s；`release-info.json` stage=published、`当前状态.json` status=`v0520-released`、任务清单 r84 已勾选并含发布记录。
- **Low 修正 · AUD-RL-R4-01**：§9 master CI 行原写“每 job 47 条 FAIL”，独立解析 CI 失败日志为每 job **53** 条 = **47 条合同夹具（fixture copy）+ schema/ADR/manifest 各 2 条（byte length + sha256）**，两个 job 共 **106** 条；已在归档提交把 §9 该处改为准确计数并保留根因/修复事实。仅文档数字，不影响发布事实与制品；审计意见为修后视为 formal closure，无需重跑发布或全量离线。
- **最终状态**：R1-01/R1-06/R1-07 CLOSED；R1-02..05、R2-01..03、R3-01/R3-02 ADDRESSED；R2-04 与 R4-01 处置完成；无未关闭 Blocker/High/Medium。归档提交后整版收口与发布闭环；不自动开工 v0.53.0。

## 8. 已知残余与未验证项（发布不改变这些边界）

- **AutoCAD 2027 未运行、未验证**：所有真机结果仅来自 AutoCAD 2026 `25.1s (LMS Tech)`（简体中文，R25.1.164.0.0）。不把 2026 的结果写成 2027 已验证；非简体中文 UI、其它打印设备、其它 UCS 的既有边界沿用 v0.51 披露。
- **只交付底座与原语**：不交付完整零件工作图/装配图；`cad_project` 只生成确定性 `drawing-ir/1` 与 `draw-plan`，不启动 AutoCAD、不写图纸。其 IR 的 `dimension`/`hatch`/`table` 原生输出语义未在真机逐类执行/读回；`$ref:<entityIndex>` 句柄替换属执行层契约，离线测试不假造真实句柄。真实投影/遮挡/剖面线合成、自动标注/BOM/标准件库归 v0.53+。
- **已披露数值/精度/性能边界**（详见 [docs/limits.md](../limits.md) v0.52.0 节与各模块 README）：W2 `normalizeProject` 小数角二次归一非幂等/+360° 仅整数角保证同字节；几何偏移中间圆角简化局部累计误差实测最大 0.0576 mm / 面积差 ≤0.086%（在容差内）；draw-plan 字节超限失败路径约 4.8–5.2 s；report >16 MiB 分支代码走查不可达、未实测触发；LISP 为薄封装、多边界 hatch 为多边形近似（弧 5°/段等），Region 仅单边界；适配器内建声明不代表真实工作图合成、示例 `x-demo.widget` 未内置；`options.env` 回落、UTF-8 BOM 接受。
- **COM 瞬态**：-13 真机首轮曾出现 `cad_file action:"new"` 的既有 COM 空值瞬态失败（留痕、清理后同门复跑通过）；本次发布候选树真机复跑情况见 §6.3；不宣称该瞬态已根治。
- **未验证/未宣称**：`cad_project` 不注入几何合法性（几何内核不自动接入宿主投影）；不把 `cad_project` 的成功信封或 `draw-plan` 称为已出图/已交付；不把本验收记录当作 v0.53+ 成图能力的验证。
- **制品快照**：tag 仓库内的 README/CHANGELOG/验收记录为 tag 时点快照；npm 由 GitHub Actions 从同一 tag 源码重新打包，与 GitHub/CNB 附件（`release.mjs` 本地打包）哈希不同属正常，两者都回读版本与关键文件；发布后回填提交只更新仓库文档，不改 tag 与已发制品（仅 `.gitattributes` 的 CI 检出修复提交同样不改运行代码/测试/已发制品）。

## 9. 发版记录

**状态：已发布 v0.52.0（2026-12-23）。** 用户明确授权「做版本收口并发布吧」。流程与回读：

| 项 | 结果 | 证据（本地 `中间/v0.52.0/release/`） |
|---|---|---|
| 提交链 | 发布候选/发布提交 **`6d5fd56d4e38dde0970335b930ee13e45bca25d2`**（`feat: v0.52.0 通用图纸底座与前移原语（-01～-13 收口）`；此前 RC 草稿 `cbbf500`/`05b3e4a` 已 amend，不在历史中）；annotated tag **`v0.52.0`**（tag 对象 **`654e805c4bc58e95a3f7a9d883034ed4347de638`** → `6d5fd56`）；发布后修复 CI 检出的 `.gitattributes` 提交 `65945a408101b7aa8c7a244aa7040e115b55b122`（见下）；发布记录回填提交 `docs: 回填 v0.52.0 发布记录`（哈希见 `git log`） | `git log`、`release-verify/ls-remote-*.txt` |
| 双端 tag | GitHub 与 CNB 的 `git ls-remote` 回读 tag 对象 `654e805c…` 与 peeled commit `6d5fd56…` 均一致 | `release-verify/ls-remote-{origin,cnb}.txt` |
| 发版命令（首轮） | `node scripts/release.mjs --current --yes --no-npm --verify-download`：测试段在最终提交 `6d5fd56` 上 `npm test`（48 入口）全绿（`ok -` 18,159 / `^PASS` 2,856 / `FAIL -` 0 / `not ok` 0）；建 tag 后推送：CNB master+tag 成功、创建 CNB Release 并下载回读通过；推送/查询 GitHub 时遇到 `schannel: failed to receive handshake, SSL/TLS connection failed`，GitHub tag 未推、Release 未建，脚本按设计 exit 1（**223.26 s**；本地提交/tag 保留）。日志 1,859,401 B / 21,422 行 / SHA-256 `f23b629b7775c2df2709d8735b9a2cf28268d481e80d3c69936d65a7fe353e20` | `logs/release.log`、`logs/release.meta.txt` |
| 恢复执行 | 直接重试 `git push origin refs/tags/v0.52.0` 成功（tag 对象与 CNB 一致）；随后 `node scripts/release.mjs --resume --yes --no-npm --verify-download --skip-tests` **exit 0 / 23.915 s**：复用本地 tag，两远端 master 已最新；以同一 SHA-256 `AB02E67D…` 重新打包，复用 CNB Release，创建 GitHub Release，双端附件上传并下载回读校验通过 | `logs/release-resume.log`、`logs/release-resume.meta.txt` |
| 双端 Release 附件 | `hcykksk-dsh-auto-cad-0.52.0.tgz` **3,152,569 B**，SHA-256 **`AB02E67D6CCCC2DDF3F8AD235B87401B748AC4D2D451853BB55BFC90FBA944D5`**；独立下载 GitHub 与 CNB 附件均 3,152,569 B、哈希一致且与发版日志一致 | `release-verify/hcykksk-dsh-auto-cad-0.52.0.tgz`、`release-verify/cnb-hcykksk-dsh-auto-cad-0.52.0.tgz`、`release-verify/readback-summary.json` |
| GitHub Release | id `494349622`，名称 `v0.52.0 — 通用图纸底座与前移原语`，非 draft/prerelease，`publishedAt 2026-12-23T09:52:23Z`；附件 digest `sha256:ab02e67d6cccc2ddf3f8ad235b87401b748ac4d2d451853bb55bfc90fba944d5`；https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.52.0 | `release-verify/github-release-v0.52.0.json` |
| CNB Release | id `2135674684112461824`，名称 `v0.52.0 — 通用图纸底座与前移原语`，createdAt `2026-12-23T09:51:38Z`；附件 `hash_value ab02e67d…fba944d5`；附件下载回读通过 | `release-verify/cnb-release-v0.52.0.json`、`logs/release.log` |
| GitHub Actions publish | run **51302533829 success**（tag `v0.52.0`，head `6d5fd56`，2026-12-23T09:52:04Z→09:52:28Z；Trusted Publishing/OIDC + provenance）；npm `@hcykksk/dsh-auto-cad@0.52.0` 为 **`latest`**，registry publish `2026-12-23T09:58:33.877Z`，`dist.shasum 93dcadac4939bb706c64ad8855c9e242c7471e76`，`dist.integrity sha512-TEP0n1GmBSk6yrKOfZIC0rsRBNP+sybWeAliVr4Si2JRPDXfrmSywpweKTAnCkdTRHEyu6JQH2+OGjbCV/Yzng==`，`dist.fileCount 259`，`dist.unpackedSize 11,096,507`；npm tarball 独立下载 **3,144,480 B / SHA-256 `c6e402630a4eebc96b8a76d63c1cdfe25de78e5cacce9d977524306c225805c6`**；解包校验 version=0.52.0、README 含 v0.52.0 与验收记录链接、CHANGELOG 标题、新库/lisp/验收记录/回归套件均在、无 `中间/` 与升级方案；解包自跑回归 **14 组/1,291/0**、接口 **178/178**、measure **40/33,398/余102/ok** 全 exit 0 | `release-verify/run-publish-51302533829.json/.log`、`npm-registry-0.52.0.json`、`npm-dist-tags-0.52.0.json`、`npm-extract-*.log`、`publish-run-51302533829.log` |
| master CI（tag 提交） | run **51302439758 failure**（Node 20/22；`offline-tests` 失败，`powershell-syntax` 通过）：Windows 检出把 `lib/drawing/contract/**` 与 `lib/drawing/schema/*.json` 的冻结副本转为 CRLF，`test-drawing-schema` 的字节/SHA-256 断言失败（每 job **53** 条 FAIL = 47 条合同夹具 + schema/ADR/manifest 各 2 条；两个 job 共 106 条）；tag 与已发制品不受影响（tarball 内为 LF，npm 解包回归通过） | `logs/ci-failed-51302439758.log`、`release-verify/ci-tag-run-51302439758.json` |
| CI 修复提交 | `65945a408101b7aa8c7a244aa7040e115b55b122`（`fix(ci): 冻结 DrawingProject 合同与夹具副本按字节原样检出`）：仅 `.gitattributes` 增加 `lib/drawing/schema/*.json -text` 与 `lib/drawing/contract/** -text`，运行代码/测试/package 未改；本地 `git clone -c core.autocrlf=true --no-local` 验证冻结副本为 LF（1685/34340/81150/29093 B），schema 196/196、回归 14/1,291/0、接口 178/178；推送两远端后 CI run **51304221798 success**（Node 20/22 + PowerShell syntax；2026-12-23T10:00:57Z→10:04:49Z） | `release-verify/ci-fix-run-51304221798.json`、`logs/ci-simulate-*.log` |
| 说明快照 | GitHub/CNB Release 说明为 tag 时点 CHANGELOG 快照（发布态准备文本，未含事后回读）；npm 包内 README/CHANGELOG/验收记录同为 tag 快照；发布后回填提交只更新仓库文档，不改 tag 或已发制品 | `logs/release.log`、`release-verify/npm-extract/package/CHANGELOG.md` |

## 10. 证据索引（本地 `中间/` 为 gitignore 的审计证据，不随公开仓库/npm 发布）

- 整版运行账本与状态：`中间/v0.52.0/当前状态.md`、`当前状态.json`；各阶段卡片/合同：`中间/v0.52.0/工作包/`、`中间/v0.52.0/合同/`。
- -01 基线：`中间/v0.52.0/v0.52.0-01/`（`baseline.json`、`SHA256SUMS.txt`、`verify-snapshot.mjs`）；-02～-05 验收与合同检查脚本在 `中间/v0.52.0/v0.52.0-0{2,3,4,5}/`。
- 各模块验收：`中间/v0.52.0/v0.52.0-06/验收记录.md`（-06 原语）与 `中间/v0.52.0/{07,08,09,10,11,12,13}/验收记录.md`（-07～-13）；独立审计在 `中间/v0.52.0/{07,08,09,10,11,12,13}/audit/` 与 `中间/v0.52.0/W0/audit/`；`中间/v0.52.0/06/` 为原语真机/离线原始证据（8 个样张 DWG、measurements/environment/cleanup 等，无 `audit/`）；-13 复跑 `中间/v0.52.0/13/real-primitives*/` 与 `13/logs/lead-real-primitives*`。
- -13 总验收：`中间/v0.52.0/13/验收记录.md`、`13/audit/round1..4-v0520-13-auditor.{md,json}`、`13/logs/lead-*`、`13/pack/`、`13/unpacked-package/`。
- 本次整版收口（2026-12-23，本地）：`中间/v0.52.0/release/`（`logs/` 原始离线/measure/static/snapshot/回归日志；`tools/` 可复跑脚本；`pack/` 与解包自跑摘要；`real/` 真机证据；`audit/` 整版独立复审报告；发布日志与回读 JSON/解包产物）。
- 发版原始证据：`中间/v0.52.0/release/logs/release.log`、`release.meta.*`、`release-verify/`（GitHub/CNB 附件下载回读、npm registry JSON 与 npm tarball 解包）、GitHub Actions run JSON/日志（见 §9）。
- 发布回读与 CI 原始证据：`中间/v0.52.0/release/release-verify/readback-summary.json`、`ls-remote-{origin,cnb}.txt`、`github-release-v0.52.0.json`、`cnb-release-v0.52.0.json`、`npm-registry-0.52.0.json`、`npm-dist-tags-0.52.0.json`、`npm-extract-*.log`、`run-publish-51302533829.json/.log`、`publish-run-51302533829.log`、`ci-tag-run-51302439758.json`、`ci-fix-run-51304221798.json`、`logs/release*.log/.meta.txt`、`logs/ci-failed-51302439758.log`、`logs/ci-simulate-*.log`。

- 随包公开文档：`docs/guide.md`、`docs/limits.md`、`CHANGELOG.md`、`README.md`、`README.en.md`；以及本记录。
