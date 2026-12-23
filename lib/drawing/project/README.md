# cad_project 宿主纯函数实现（DrawingProject v1 → 2D IR 基线编译）

本目录是 v0.52.0-12 切片的纯 ESM 模块：把 `DrawingProject v1` 的**显式二维几何数据**
按冻结规则投影为 `drawing-ir/1`，走既有 IR 校验/计划/序列化，并在宿主纯函数里完成
`cad_project` 的 `validate` / `compile` 输入校验、失败拒绝、报告写入与模型面信封。

- 纯 ESM、零第三方依赖、无新依赖；只使用 Node 内置模块与 `lib/drawing` 既有纯函数。
- **本目录不注册工具**：lead 集成已完成 `lib/drawing/index.js` 重导出（`export * from './project/index.js'`）；
  **W0 已在根 `index.js` 薄接线注册 `cad_project`（40 工具 / core 18）**，
  `package.json` `test:offline` 已接入 W0 接口套件（44 入口）。本目录仍只提供可调用的纯函数。
- 不启动 AutoCAD / COM / worker、不联网、不调 LLM；`executeProjectTool` 只同步读写
  本地项目文件与该哈希目录内的报告/IR/计划。
- 本切片是**底座层结构编译**：不做零件/装配工作图生成，不做剖切合成/遮挡/剖面线、
  自动标注、BOM 物化或任何工程数值派生。**compile 的产物是 IR + draw-plan，不是图纸交付。**

```js
import {
  PROJECT_TOOL_NAME, PROJECT_ACTIONS, PROJECT_REPORT_SCHEMA, PROJECT_LIMITS,
  projectToIR, compileProject, executeProjectTool, renderProjectEnvelope,
} from './lib/drawing/project/index.js'
```

## 1. 公开 API（名称稳定，不得改名）

| 导出 | 语义 |
|---|---|
| `PROJECT_TOOL_NAME` | `"cad_project"` |
| `PROJECT_ACTIONS` | 深冻结 `["validate","compile"]`（`build`/`check`/`redraw` 只是保留名，不属本版本） |
| `PROJECT_REPORT_SCHEMA` | `"cad-project-report/1"` |
| `PROJECT_LIMITS` | 深冻结上限对象（见 §3） |
| `projectToIR(project)` | **纯投影 / oracle**：输入 DrawingProject 形状对象（raw 或已规范化），内部先 `normalizeProject`；返回完整 `drawing-ir/1` 文档。不校验、不配额、不写盘、不抛业务错误。 |
| `compileProject(project, options?)` | **纯编译**：`validateViewCombinations`（数据层 `validateProject` + v0.52.0-11 视图组合校验）→ 规范化 → 投影 → `validateIR` → `serializeIR` → `convertToDrawPlan` → `serializeDrawPlan`。不写盘。 |
| `executeProjectTool(args, options?)` | **宿主纯函数执行器**（W0 只调它）：同步读写项目/报告文件，返回已截断、预算内的模型面信封。对非信任 `args` 的任何形状问题都不抛异常。 |
| `renderProjectEnvelope(envelope)` | `JSON.stringify(envelope, null, 2)`（与宿主 `renderResult` 同口径；不做 12,000 裁剪）。 |

`options`：`executeProjectTool` 的 `options.workspaceDir` **必填且为绝对路径字符串**（缺失/非法是
调用方编程错误，抛 `TypeError`）；可选 `outputRoot`、`taskSlug`、`registeredAdapters`、
`adapterRegistry`、`env`（缺省 `process.env`）。`registeredAdapters` 是 W0/-08 前的宿主内部测试缝
（公开 `cad_project` schema 没有该参数；合法值同 `validateProject`：字符串数组，缺省 `[]`；非法形状
安全视同 `[]`），行为与 -12 完全一致（只按名称放行、不做适配器协议校验）。

**-08 协议模式（加法）**：`options.adapterRegistry` 是 `lib/adapters` 的注册表
（`createAdapterRegistry()` 的返回值，默认仅四个内建适配器，外部 `x-*` 须经
`registerAdapter(registry, definition)` 显式注册）。一旦给出（非 `undefined`），
`validate`/`compile` 均走协议模式：先做数据层 + -11 视图组合校验，再做
`validateProjectAdapters`（适配器注册/版本兼容/参数合同/能力协商），全部通过后 `compile`
用 `buildAdapterIR` 的适配器二维贡献生成 IR；之后沿用本模块的溢出/配额/`validateIR`/
`convertToDrawPlan`/序列化管线。给出但非法（`null`/非注册表/getter 抛错）按空注册表
失败关闭（`UNKNOWN_PART_TYPE`），绝不静默退回旧模式。未给 `adapterRegistry` 时（含根
`index.js` 当前传入的 `{ workspaceDir, outputRoot }`）所有行为与 -12 基线逐字节一致。
`adapterRegistry` 是宿主库选项，不是工具参数；在 args 里出现仍是 `INVALID_ARGUMENT`。

## 2. 常量 `PROJECT_LIMITS`

| 键 | 值 | 含义 |
|---|---:|---|
| `inlineProjectChars` | 8000 | 内联 `project` 的 `JSON.stringify(project).length` 上限（UTF-16 紧凑） |
| `overridesChars` | 4000 | `overrides` 紧凑长度上限 |
| `projectFileBytes` | 4194304 | 项目文件字节上限（4 MiB，`stat` 先行判定） |
| `reportBytes` | 16777216 | `report.json` UTF-8 字节硬上限（超限 → `ARTIFACT_WRITE_FAILED`） |
| `irBytes` | 16777216 | `ir.json` 规范 JSON UTF-8 字节上限 |
| `drawPlanBytes` | 16777216 | `draw-plan.json` 规范 JSON UTF-8 字节上限 |
| `errorPreview` | 5 | 失败信封 `errors` 最多条数 |
| `errorItemChars` | 400 | 单条摘要 `JSON.stringify(error).length` 上限（UTF-16） |
| `successTypicalChars` | 900 | 典型成功（1 零件/1 实例/1 视图的 validate/compile）预算 |
| `successHardChars` | 2000 | 任意成功信封硬上限 |
| `failureTypicalChars` | 1800 | 典型失败（3 条常见长度错误）预算 |
| `failureHardChars` | 4000 | 任意失败信封硬上限 |

## 3. `projectToIR(project)`：基线投影规则

输入先 `normalizeProject(project)`（克隆、语义归一、稳定排序）；之后按**规范化后的数组顺序**
遍历（`partDefinitions`/`instances`/`views`/`annotations` 已按 `id` 排序，`views[].instanceRefs`
保序）。根/数组缺失或非数组按空数组容错；悬空引用、非法基础图元跳过（不校验、不补值）。
畸形到无法读取的输入返回空 IR 文档（不抛异常）。`projectToIR` 不校验、不配额、不写盘。

### 3.1 顶层

```json
{ "schema": "drawing-ir/1", "specVersion": "1.0", "units": "mm", "elements": [], "annotations": [] }
```

- `annotations` = 规范化项目 `annotations` 的**深拷贝**（逐字段原样 = -04 §7.8 请求信封/兼容面）。
  不为任何标注生成 IR 元素；`table` 标注不会物化为 IR `table` 或纸空间 TABLE。
- 元素遍历顺序：`for view of views`（规范化顺序）→ `for instRef of view.instanceRefs`（给定顺序）
  → 该实例零件的基础图元（按 §3.3 顺序）。跨视图/实例/图元递增全局序号。

### 3.2 公共信封与 transform

每个元素：

```json
{
  "id": "ir:el-0", "type": "polyline", "owner": "view:front",
  "transform": { "translate": [tx, ty], "rotationDeg": r, "scale": s },
  "layout": "Model", "layer": "OUTLINE", "linetype": "Continuous", "lineweight": 50, "color": 256,
  "points": [[x, y], "..."], "closed": true
}
```

- `id = "ir:el-" + 全局元素序号（0 起）`（`ir:el-0`、`ir:el-1`…；≤128、全局唯一、顺序确定）；
  `owner = view.id`（视角稳定 ID，如 `view:front`）；`layout:"Model"`、`layer:"OUTLINE"`、
  `linetype:"Continuous"`、`lineweight:50`、`color:256`。
- **IR 几何字段是元素局部坐标**：`points`/`center`/`radius` 保持零件局部值；
  **只有 `transform` 承担放置**。`convertToDrawPlan` 会按 `p' = translate + scale·R(rotationDeg)·p`
  施加**一次**变换得到 raw 坐标（不要再在投影里预先变换，否则会二次变换）。
- 变换公式（`s = view.scale.numerator / view.scale.denominator`）：
  - `rotationDeg = normalizeDegrees(view.rotationDeg + instance.rotationDeg)`，取 `[0,360)`，`-0→0`；
  - `translate = view.origin + s · R(view.rotationDeg) · instance.position`（`R(θ)` 为逆时针旋转矩阵）；
  - 等价于 `p_sheet = view.origin + s·R(view.rotationDeg)·(instance.position + R(instance.rotationDeg)·p_local)`。
  - 90° 整数倍使用精确 cos/sin（`0→(1,0)`、`90→(0,1)`、`180→(-1,0)`、`270→(0,-1)`），
    其它角度用 `Math.cos/sin`（度→弧度）。
- 所有数值必须有限；出现非有限（溢出）→ `compileProject` 失败（§5.3），不得写入含
  `Infinity`/`NaN` 的 IR。
- `view.kind` 五类与 `section.kind` 五类只按该视图自身 `origin/rotationDeg/scale` 做同一投影
  （v0.52 不合成剖切/剖面线/遮挡；描述字段已由 -07 校验并作为 `owner=view.id` 保留视图归属）；
  `detail` 用自身比例。`mates/constraints/sheet/titleBlock/bom/technicalRequirements` 不进入 IR。

### 3.3 逐类型基础图元（局部坐标）

| 零件 `type` | 图元（顺序即 IR 顺序） |
|---|---|
| `customProfile` | `parameters.outer` → 1 个 `polyline`（`points` = 顶点数组原样，`closed:true`，不写 `width`）；随后每个 `holes[j]`（数组顺序）各 1 个同形 `polyline`。孔只是闭合环，不填充/不剖面线。 |
| `shaft` | `parameters.segments` 按顺序每段 → 1 个闭合 `polyline`，局部顶点 `[[x0,-r],[x1,-r],[x1,r],[x0,r]]`，其中 `x0 = Σ_{k<i} lengthMm_k`、`x1 = x0 + lengthMm_i`、`r = diameterMm_i / 2`。**段数 = 每实例每视图的图元数**（1 段→1，12 段→12）。 |
| `gearBlank` | 1 个 `circle`：`center:[0,0]`、`radius = moduleMm × teeth / 2`（分度圆/参考圆，仅由显式 m、z 定义式派生）。v0.52 不生成齿顶/齿根/齿廓/齿宽几何。 |
| `x-*` 外部类型 | **通用显式轮廓桥接**（不按类型名分支）：若 `parameters` 是普通对象且自有 `outer` 是合法环（数组、≥3 个 `[x,y]` 二元有限数点）→ 1 个 `polyline(outer,closed:true)`；若同时自有 `holes` 为数组，则每个合法环各 1 个同形 `polyline`（保序；非法环忽略）。无合法 `outer` → 0 个图元（不造占位几何、不报错）。`outer` 合法才处理 `holes`。 |
| `standardPart` | `parameters` 必为 `{}`，无任何显式几何 → **0 个图元**（不得用占位圆/矩形/文字冒充）。声明字段仍进哈希/报告。 |
| 其它未知类型 | 0 个图元（不造图元）。 |

`polyline` 只写 `points`、`closed`（无 `width`）；`circle` 只写 `center`、`radius`。
除上表外不为任何零件类型造图元。`projectToIR` 的合法结果可直接通过 `validateIR` 并
`convertToDrawPlan`（对任意合法项目，除 §5.3 的配额/非有限溢出情形）。

## 4. `compileProject(project, options?)`

顺序（默认/旧模式）：`validateViewCombinations(project, {registeredAdapters})`（内部先 `validateProject`，数据层通过后再做 -11 视图组合校验）→ `normalizeProject` → `projectToIR` →
（非有限溢出检查、元素数聚合配额）→ `validateIR` → `convertToDrawPlan` → `serializeIR` →
`serializeDrawPlan`。（`convertToDrawPlan` 自身也检查 IR/计划 16 MiB 配额；失败后由本模块按
「IR 字节 → 实体数 → 计划字节」区分原因并映射到首个超限元素。）

- **协议模式（`options.adapterRegistry` 给出）**：校验改用 `validateProjectAdapters`，投影改用
  `buildAdapterIR`（按规范化视图顺序 × `instanceRefs` 顺序调用已注册适配器的 `buildContribution`，
  信封/变换公式/`ir:el-<n>` 与基线相同）；内建四适配器在全部 04/05 内建正例上产出与
  `projectToIR` 逐字节相同的 IR。适配器注册非法/版本不兼容/参数合同失败/缺能力在 validate 或
  compile 均返回失败信封（失败只写 `report.json`、无部分 IR/计划）；贡献阶段非法贡献为
  `INVALID_FIELD_VALUE @ /views/<i>/instanceRefs/<j>`（`objectId=view.id`）、同样无部分输出。

- **成功**：
  `{ ok:true, errorCount:0, errors:[], projectHash, projectId, counts:{parts,instances,views,annotations,irElements,cadDrawEntities,drawBatches}, ir, plan, irJson, drawPlanJson }`
  （`irJson`/`drawPlanJson` 为规范紧凑 JSON 字符串；`counts.cadDrawEntities = plan.counts.cadDrawEntities`）。
- **失败**：`{ ok:false, errorCount, errors }`，**绝不带** `ir`/`plan`/`irJson`/`drawPlanJson`/`counts`。
  数据层 `validateProject` 失败时原样返回其全量错误（已排序去重）；数据层通过但视图组合失败时返回
  `UNSUPPORTED_VIEW_COMBINATION` 等视图错误（`lib/view`，N-VIEW-01 对齐环/N-VIEW-02 放大套放大等）；投影/IR/转换/序列化失败时全量错误
  排序去重（五字段、`[code] ` 前缀、hint 必现）。
- 不自动补齐任何工程数值、不静默默认、不把错误降级为 warn/占位几何；`validate` 与 `compile`
  使用同一份校验结果，确定性。
- 非有限溢出按视图归集：每个受影响视图恰 1 条 `INVALID_FIELD_VALUE @ /views/<i>`（`objectId` = 该
  view ID）。来源有两种：投影阶段（如 `translate` 溢出、`gearBlank` 半径 `m·z/2` 溢出）与转换阶段
  （局部值有限但 `convertToDrawPlan` 的 `scale·local` / `translate + …` 溢出；多个元素同视图也只
  记 1 条）。

## 5. `executeProjectTool(args, options?)` 宿主契约

### 5.1 `args` 形状/大小（不读文件、不写报告）

1. `args` 必须是普通对象（非 null/数组，原型 `Object.prototype` 或 `null`）；否则 1 条
   `INVALID_ARGUMENT @ ""`。
2. 除 `action`/`project`/`overrides` 外的每个自有可枚举键 → 各 1 条 `INVALID_ARGUMENT @ ""`
   （message 点出键名）。
3. `action`：必填，必须严格等于 `"validate"` 或 `"compile"`；缺失/非字符串/其它值（含大小写差异、
    `export`/`build`/`check`/`redraw` 等）→ `INVALID_ARGUMENT @ "/action"`。
4. `project`：必填。字符串 = 工作区相对路径（按 `options.workspaceDir` 解析；绝对路径亦接受），
   只读该文件、不改源文件；普通对象 = 内联项目，`JSON.stringify(project).length ≤ 8000`（抛错或
   超限 → `INVALID_ARGUMENT @ "/project"`，提示改用文件路径）；既非字符串也非普通对象/`undefined`
   → `INVALID_ARGUMENT @ "/project"`。
5. `overrides`：省略或 `undefined` = 不覆盖；出现则必须是普通对象（`null`/数组/标量 →
   `INVALID_ARGUMENT @ "/overrides"`），`JSON.stringify(overrides).length ≤ 4000`（抛错/超限同前）。
   语义 = **顶层浅覆盖**：对项目自有的每个键整值替换，新键直接添加；不递归合并、不删键、不改源
   文件；`overrides` 不计入 8000。保留自有 `"__proto__"` 键（用 `Object.defineProperty` 作为自有
   数据键，不经原型 setter 丢失）。
6. **顺序**：先完成 1–5 的形状/大小检查并把所有 `INVALID_ARGUMENT` 收集、`sortErrors` 排序去重后
   返回（不读文件、不写报告、无 `projectHash`/`projectId`/`reportPath`；`action` 仅合法时回显）。
   全部合法后才读文件/合并/校验。内联对象/覆盖对象在通过大小检查后按 JSON 序列化结果快照
   （`JSON.parse(JSON.stringify(...))`），因此抛错 getter/循环引用等被安全拒绝，不会在后续步骤抛错。

### 5.2 读路径与校验入口

1. 路径 `path.resolve(workspaceDir, project)`；`statSync` 非普通文件/不存在/不可读 →
   `PROJECT_FILE_UNREADABLE @ "/project"`（`errorCount:1`，不写报告，无 hash；先于读取）。
   普通文件且 `size > 4,194,304` → `INVALID_ARGUMENT @ "/project"`（不读入解析、不写报告、无 hash）。
2. 读取原始字节 → 严格 UTF-8 解码（`TextDecoder('utf-8',{fatal:true})`；非法 UTF-8 →
   `PROJECT_FILE_UNREADABLE @ "/project"`）→ `JSON.parse` 语法错 → `PROJECT_JSON_INVALID @ "/project"`
   → 根不是普通对象（`null`/数组/标量，含 `1e999` 解析出的 `Infinity`）→
   `PROJECT_NOT_OBJECT @ "/project"`。三者均 `errorCount:1`、无 hash、无报告、无文件写入；
   `action` 合法时回显。
3. 应用 `overrides` → 默认 `validateViewCombinations(merged, {registeredAdapters})`（数据层 `validateProject` + -11 视图组合校验）；给出 `options.adapterRegistry` 时改用 `validateProjectAdapters(merged, {registry})`（在其后追加适配器协议校验）。业务失败走项目级失败
   （写 `report.json`，见 §5.4），除非是写文件失败（§5.5）。

### 5.3 结果信封（字段名冻结）

- **成功 `validate`**：`{ ok:true, action:"validate", projectId, projectHash, counts:{parts,instances,views,annotations}, reportPath }`。
- **成功 `compile`**：`{ ok:true, action:"compile", projectId, projectHash, counts:{parts,instances,views,annotations,irElements,drawBatches}, reportPath, irPath, drawPlanPath }`
  （counts 顺序：parts、instances、views、annotations、irElements、drawBatches；**不额外放 `cadDrawEntities`**）。
- **失败（所有类型）**：`{ ok:false, action?, errorCode, errorCount, errors, errorsOmitted, projectId?, projectHash?, reportPath? }`。
  - `errorCode` 永远在顶层 = 排序去重后 `errors[0].code`；`errorCount` = 全量错误数（≥1）；
    `errorsOmitted = errorCount − errors.length`。
  - `errors` = 全量排序去重后的**前 5 条摘要副本**（每项恰五字段 `{code,path,objectId?,message,hint}`；
    `hint` 必现非空；`message` 以 `[<code>] ` 开头；`objectId` 仅归属时出现且不为 null/空串）。
  - `projectHash`：仅当项目可解析为对象（校验入口先 `validateProject` 给出 64 hex）时出现；`projectId`：仅当
    校验入口给出（合法非占位）时出现；`reportPath`：仅当本次报告确实写成时出现。
    失败绝不出现可用 `irPath`/`drawPlanPath`。
  - 所有错误对象（含宿主 `INVALID_ARGUMENT`/`PROJECT_FILE_UNREADABLE`/`PROJECT_JSON_INVALID`/
    `PROJECT_NOT_OBJECT`/`ARTIFACT_WRITE_FAILED`）都是同一五字段形状。

### 5.4 报告目录、报告形态与确定性

- 目录：`<workspaceDir>/<outputRoot>/<taskSlug>/中间/项目/<projectHash 前 12 位>/`。
  - `outputRoot`：合法的 `options.outputRoot`（同 index.js `outputRootName` 校验：单层文件夹名、
    非绝对、不含 `/\`、不含 `<>:"|?*` 或控制字符、不以点/空格结尾）→ 合法的
    `options.env?.DSH_AUTO_CAD_OUTPUT_DIR ?? process.env.DSH_AUTO_CAD_OUTPUT_DIR`（先 trim）→
    `"CAD输出"`（非法回落不抛错）。
  - `taskSlug`：`options.taskSlug`（非空字符串时按 index.js `taskSlug` 同规则清洗：替换
    `\/:*?"<>|` 为 `_`、去控制字符、去尾部点/空格、trim、截 60、空→`"任务"`、Windows 保留名
    `CON/PRN/AUX/NUL/COM1-9/LPT1-9` 前加 `_`）→ 读
    `<workspaceDir>/<outputRoot>/.dsh-cad-workspace.json` 的 `current`（非空字符串清洗后使用）→
    固定名 `"项目"`（无/损坏）。**不创建任务目录、不启 AutoCAD/worker、不写工作区状态文件。**
- 所有 `*Path` 为**工作区相对 POSIX 路径**：`<outputRoot>/<taskSlug>/中间/项目/<hash12>/report.json`
  （`ir.json`、`draw-plan.json` 同目录）；无盘符、无前导斜杠、无绝对机器路径、无 `\`。
  报告/IR/计划内容不含 wall-clock 时间戳、随机数、绝对路径；同一输入跨运行字节稳定。
- 报告形态（UTF-8、`JSON.stringify(report, null, 2) + "\n"`，键序固定；`warnings` 恒 `[]`）：
  - 成功 `validate`：`{schema, action:"validate", ok:true, projectHash, projectId, counts:{parts,instances,views,annotations}, errors:[], warnings:[]}`。
  - 成功 `compile`：同上但 `action:"compile"`、counts 增 `irElements`、`drawBatches`（在四计数之后），
    并含 `artifacts:{ir:"ir.json", drawPlan:"draw-plan.json"}`。
  - 失败：`{schema, action, ok:false, projectHash?, projectId?, errorCode, errorCount, errors:<全量未截断、排序去重>, warnings:[]}`
    （无 `counts`/`artifacts`；失败报告也必须有 `action`）。
- **写报告**：版本闸门失败、数据/schema、引用、约束、适配器（项目内）、视图/几何/IR/输出等
  项目级失败与两类成功都写 `report.json`。**不写报告/无 hash**：`INVALID_ARGUMENT`、
  `PROJECT_FILE_UNREADABLE`、`PROJECT_JSON_INVALID`、`PROJECT_NOT_OBJECT`、`ARTIFACT_WRITE_FAILED`。
- `compile` 成功写三件：`ir.json` = `compileProject(...).irJson` 原样 UTF-8；`draw-plan.json` =
  `drawPlanJson` 原样；`report.json` 按上（`report.json` 最后提交）。`validate` 成功只写
  `report.json`（不创建/不删除 `ir.json`/`draw-plan.json`）。
- **失败不得留下部分产物**：任何项目级失败/编译失败/写失败后，该哈希目录中不得残留
  `ir.json`/`draw-plan.json`（包括此前运行遗留的旧产物——失败时清理；`validate` 失败同样清理）。
  只动该哈希目录内这三个文件名；不删/不改源项目文件、不写 `交付/`、不写图纸、不动其它目录/任务。

### 5.5 `ARTIFACT_WRITE_FAILED` 与原子写/清理

- 写入用“同目录临时文件 + `renameSync` 原子替换”；`report.json` 最后提交。任何写报告/IR/计划
  失败（`mkdir` 失败、目标为目录 EISDIR/EPERM、权限/磁盘错误、`rename` 失败、报告序列化后超过
  16 MiB）→ 最终信封恰 1 条 `ARTIFACT_WRITE_FAILED @ ""`（`errorCount:1`、`errorsOmitted:0`、
  无 objectId；`action` 合法则回显；`projectHash`/`projectId` 若在失败前已知仍给；**无
  `reportPath`/`irPath`/`drawPlanPath`**）。
- 清理：删除本次已写/半写的临时文件与产物；删除该哈希目录内可能存在的 `ir.json`/`draw-plan.json`
  （失败关闭）。**目标是目录时不得删除该目录来换取成功**：清理只 `unlink` 普通文件/链接，
  `lstat` 见目录即视为失败并停止，目录与其内容原样保留。报告写失败发生在 IR/计划已写之后时，
  删除这两个本次产物；已存在的旧 `report.json` 在写入失败时不被重写/删除（AWF 不写报告）。
- 写入成功时临时文件在成功/失败路径上都被移除，不残留半成品。

## 6. 摘要截断与字符预算

- 摘要 `errors` 取全量排序后的前 5 条；每条 `JSON.stringify(error).length ≤ 400`（UTF-16）。
- 超限时按固定顺序削 `message` → `hint` → `path` → `objectId`：被削字段保留前缀并在尾部加
  **单个** `…`（U+2026），字段不删除/不置空；**`code` 永不截断**；`message` 截断后仍以
  `[<code>] ` 开头（最短为 `[<code>] …`）；`hint` 保持非空（最短保留首字符 + `…`）。
  完整原文只在 `report.json`（报告错误不截断）。
- 整体：`renderProjectEnvelope(envelope).length` 成功典型 ≤900、硬 ≤2000；失败典型 ≤1800、硬 ≤4000。
  失败信封含 5 条 ≤400 摘要后若仍 >4000，继续按同一字段顺序削摘要条目的可变字段，直到 ≤4000 或
  不可再削；不删条目/固定字段（`code`/`errorCode`/`errorCount`/`errorsOmitted`/`reportPath` 等）。
  不依赖宿主 `renderResult` 的 12,000 裁剪。
- 不变量：`errors.length ≤ 5`；`errors.length === min(5, errorCount)`；
  `errorsOmitted === errorCount − errors.length`；`errors` 是报告 `errors` 的等值前缀投影
  （仅可能被截断）。
- 所有错误（含宿主错误）为五字段：`message` 以 `[<code>] ` 开头；`hint` 必现、非空且是可执行的
  修复提示（不提示自动补默认值）；`objectId` 仅在归属成立时出现，不得为 `null`/空串。

## 7. IR 阶段错误的项目级映射（`compileProject`/`executeProjectTool` 的结果里）

映射只发生在项目级结果；`projectToIR`/`validateIR`/`convertToDrawPlan`/`serialize*` 纯函数自身
语义（IR 文档相对路径）不变。

- **聚合配额（元素数 / 实体展开数 / IR 或计划字节）→ 恰 1 条 `INVALID_FIELD_VALUE`**：
  - `path` = **首个超限 IR 元素**的 `owner` 在规范化项目中的来源字段；`objectId` = 该字段处的
    合法稳定 ID。
  - `owner` 为 `view:<slug>` → `/views/<规范化下标>`；`inst:` → `/instances/<i>`；
    `part:` → `/partDefinitions/<i>`；`ann:` → `/annotations/<i>`；其它/无 owner → `""`，不给 objectId。
    `owner` 必须真实存在于对应规范化数组（按实际 `id` 查找，不写死下标）。
  - “首个超限元素”：元素数 `> 5000` → `elements[5000]`；实体展开 → 累计实体数首次超过 5,000 的
    那个元素（v0.52 投影每个元素 1 实体，故与元素数一致）；IR 字节 → 按元素顺序取最小前缀使
    该前缀 IR 规范 JSON UTF-8 字节首次 >16 MiB 的那个元素；计划字节同理（用 `convertToDrawPlan`
    对前缀的可行性定位，再以真实 `convertToDrawPlan` 复核）。
  - 不把 IR 相对路径 `/elements` 当项目 path 返回。
- **非有限溢出** → 每个受影响视图 1 条 `INVALID_FIELD_VALUE @ /views/<i>`（`objectId` = view ID）。
- **其它 IR/转换/校验错误（防御性）**：保留原 `code`/`message`/`hint`；若错误带合法 `objectId`
  （= owner 视图/实例/零件/标注稳定 ID 且存在于规范化项目）→ `path` 映射到 `/views/<i>` 等来源字段
  并保留 `objectId`；否则 `path:""`、无 objectId。错误全量收集、排序去重。

## 8. 未验证 / 未实现边界（不宣称）

- W0 薄接线已完成（2026-12-22）：根 `index.js` 注册 `cad_project`（40 工具 / core 18 / 工具面
  33,398 ≤ 33,441 ≤ 33,500），`validate`/`compile` 经 `executeProjectTool` 走宿主纯函数路径、
  0 次 worker 调用；W0 只同步了公开目录计数/`cad_project` 一行与过时状态措辞，本目录逻辑文件未改。
- 完整 v0.52 文档正文（`docs/guide.md` 的 `DrawingProject`/`cad_project` 章节、`docs/limits.md`、
  `CHANGELOG.md`、`docs/verification/**` 整版验收记录）仍归 -13/收口；本目录仍不宣称真实工作图交付。
- 不宣称真机出图或读回：未启动 AutoCAD/worker，未验证原生 DIMENSION/HATCH/TABLE 的实际读回与
  计数；`compile` 只到 IR + `draw-plan`（`$ref` 句柄替换属执行器/后续任务），**不是工作图交付**。
- -08 适配器协议由独立 `lib/adapters/**` 提供并经 `options.adapterRegistry` 加法接入 host/compile（注册/版本/参数合同/能力协商、适配器贡献 IR、`PART_CAPABILITY_UNSUPPORTED`/`INVALID_ADAPTER_REGISTRATION` 等）；默认路径仍是 -12 基线投影，工具 schema/默认调用不变。本目录不包含 -10 几何内核调用、-11 视图/剖切合成（视图**组合校验** `validateViewCombinations` 已接入 host/compile；剖切面/遮挡/剖面线合成仍归 v0.54）、-13 总账回归、整版收口、`docs/**`、版本号/发布。
- v0.52 基线：`standardPart` 0 图元；`x-*` 仅做通用显式轮廓桥接（`outer`/合法 `holes`），
  不提供适配器专属几何；齿宽等只进哈希/报告/校验（BEH-02 齿廓/齿宽几何、BEH-04 适配器专属
  几何归后续）。
- 不做：完整零件/装配工作图、自动标注/BOM/序号/技术要求生成、三维/投影/遮挡/剖面线自动生成、
  图纸空间视口布局、`array/ellipse/spline/offset/fillet/chamfer`、UI、`mdraw.*`。
- 非有限/畸形 `projectToIR` 输入按空文档或跳过非法图元容错（不校验、不配额、不抛业务错误）；
  合法项目经 `compileProject` 的投影结果必通过 `validateIR` 并 `convertToDrawPlan`（除配额/溢出）。

## 9. 测试与证据

`scripts/test-drawing-project-tool.mjs`：纯 Node ESM、自包含、零第三方依赖；只在 `os.tmpdir()`
下 `mkdtemp` 的隔离目录读写并在结束清理；不读 `中间/`、不读真实工作区项目、不启动 AutoCAD/worker、
不联网。覆盖：API/常量/纯投影（逐类型、变换精确值一次变换、多孔多实例多视图、annotations 深拷贝）、
正例 validate/compile（最小/完整型/外部适配器注册/确定性/变化输入）、宿主输入（非法 args/action/
大小/路径/JSON/UTF-8/4 MiB/overrides 浅覆盖与自有 `__proto__`）、资源上限经公开执行器
（parts/instances/views/annotations/轮廓边界的 n 与 n+1）、结构错误与组合冲突（精确 code/path/
objectId、报告全量、无 IR/计划）、摘要截断与字符预算、IR 配额映射（元素/IR 字节/计划字节/
5000 边界）、`ARTIFACT_WRITE_FAILED`/EISDIR/清理与恢复、taskSlug/outputRoot/路径/只读边界、
fuzz 与畸形输入、`options.workspaceDir` 的 `TypeError`。

```powershell
node scripts/test-drawing-project-tool.mjs   # 打印 ok - / FAIL -，末尾 DRAWING PROJECT TOOL: passed/total
```

测试只 import `../lib/drawing/project/index.js`、`../lib/drawing/index.js` 与 Node 内置模块。
