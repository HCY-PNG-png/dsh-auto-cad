# `lib/drawing` · DrawingProject v1 数据合同（ADR-0520-04）

本目录包含三层的纯函数实现：

- **v0.52.0-07 数据层**（本文件与 `constants.js`/`normalize.js`/`validate.js` 等）：对 `DrawingProject v1.0` 文档做**规范化、稳定序列化、`projectHash`、合同校验与错误排序**。
- **v0.52.0-09 二维 Drawing IR**（`ir/` 子目录，**详见 [ir/README.md](ir/README.md)**）：`drawing-ir/1` 的 10 类元素/7 类标注兼容面、`validateIR`、确定性 `convertToDrawPlan`、`serializeIR`/`serializeDrawPlan` 及 5,000 元素/5,000 输出实体/5 批/16 MiB 配额。`index.js` 同时重导出其稳定 API（`IR_*`、`createIR`、`createIRElement`、`validateIR`、`convertToDrawPlan`、`serializeIR`、`serializeDrawPlan`）。

- **v0.52.0-12 `cad_project` 宿主纯函数**（`project/` 子目录，**详见 [project/README.md](project/README.md)**）：`projectToIR`（DrawingProject → 2D IR 基线投影）、`compileProject`（校验→投影→IR 校验/转换/序列化，IR 错误映射回项目路径/稳定 ID）、`executeProjectTool`（`cad_project` 的 validate/compile 同步执行器：输入形状/大小、读文件/严格 UTF-8/浅覆盖、成功/失败信封、`report.json`/`ir.json`/`draw-plan.json` 写入与失败清理、摘要 N=5/单条 ≤400/成功 ≤2,000/失败 ≤4,000 预算）、`renderProjectEnvelope` 与冻结常量 `PROJECT_TOOL_NAME`/`PROJECT_ACTIONS`/`PROJECT_REPORT_SCHEMA`/`PROJECT_LIMITS`。本子模块只导出库函数；**W0 已在根 `index.js` 薄接线注册 `cad_project`**（40 工具/core 18）。

三层都是 `cad_project`（-12 宿主纯函数 + W0 工具注册薄接线）与视图/几何/适配器工作包（-10/-11/-08）可复用的稳定底座。

- 纯 ESM，零第三方依赖，Node ≥20.11（使用 `Object.hasOwn` 等标准 API）。
- 数据层与 IR 子模块为纯函数：不启动 AutoCAD/worker、不联网、不写盘、不读项目文件；只在模块加载时读取随包 schema JSON。`project/` 子模块同样不启动 AutoCAD/worker、不联网、不调 LLM；除只读项目文件与只写 `<workspace>/<outputRoot>/<taskSlug>/中间/项目/<hash12>/` 下的 `report.json`/`ir.json`/`draw-plan.json` 外无其它 I/O。
- 不修改入参；同一输入重复调用结果确定、字节一致。

## 边界：本目录做什么、不做什么

**做**：数据层按 ADR-0520-04 §2–§10 与 `05` 泛化验收矩阵冻结的资源上限，校验 `DrawingProject v1.0` 的数据形状/值域/引用/静态约束；规范化与哈希；错误排序与去重；随包 schema、ADR 与正反例夹具。`ir/` 子模块另做 Drawing IR 的校验、确定性 draw-plan 转换与规范序列化（见 [ir/README.md](ir/README.md)）。`project/` 子模块另做 `cad_project` 宿主纯函数（基线投影/编译、信封、报告与截断预算、失败清理；见 [project/README.md](project/README.md)）。

**不做**（也不应被当作已完成）：
- 数据层 `validateProject` 等不实现 IR 生成/映射、投影/遮挡/剖面线、几何合法性（自交/退化/零面积等）、约束求解、自动标注、BOM 生成、图纸输出或任何 UI；IR 的校验/输出计划/序列化由 `ir/` 纯函数子模块提供，它同样不访问 AutoCAD/worker、不写盘，也不实现上述后续能力。
- 数据层不实现 `cad_project` 信封/报告落盘/参数入口 —— 这些属于宿主层，已由 **`project/` 子模块（v0.52.0-12）** 实现为纯函数库，并由根 `index.js` 的 W0 薄接线注册为 `cad_project`（工具 40、core 18）；数据层仍不负责注册工具。
- 数据层 `validateProject` 不实现 IR/输出配额（5,000 元素/5,000 实体/5 批/16 MiB）或几何操作 20,000 边上限；IR 配额由 `ir/` 子模块实现，20,000 边仍归几何内核（-10）。
- 数据层不实现 `mdraw.*` 校核、适配器注册协议（-08 由独立 [`lib/adapters/**`](../adapters/README.md) 提供，并经 `project/` 的 `options.adapterRegistry` 加法接入；数据层仍只提供 `registeredAdapters` 名称数组缝）、能力声明/`PART_CAPABILITY_UNSUPPORTED`（协议模式下由 `lib/adapters#validateProjectAdapters` 产出）、`UNSUPPORTED_VIEW_COMBINATION`；`UNSUPPORTED_IR_ELEMENT`/`UNSUPPORTED_OUTPUT_FORM` 仅在 `ir/` 子模块中按其冻结规则使用。
- 不解析自由文本/模板/旧 `cad_part` 默认值；不自动补值、取整、夹取或猜尺寸。
- 31 个错误码常量完整冻结；`validateProject` 只产出其中 **17 个数据层码**（见下），其余由宿主/适配器/视图/几何/IR 层按其合同使用。

## 公开 API（`lib/drawing/index.js`）

| 导出 | 说明 |
|---|---|
| `DRAWING_SCHEMA_ID` | `"drawing-project/1"` |
| `DRAWING_SPEC_VERSION` | `"1.0"` |
| `DRAWING_ERROR_CODES` | 冻结的 31 个稳定错误码（冻结数组，顺序与合同附件 `errorCatalog` 一致） |
| `DRAWING_PROJECT_SCHEMA` | 随包 schema JSON 的对象形态（深冻结，与随包文件深等） |
| `DRAWING_SCHEMA_SHA256` | 随包 schema 文件的 SHA-256 |
| `normalizeProject(raw)` | §6 规范化后的项目对象。非对象输入返回克隆、不抛错 |
| `canonicalStringify(value)` | 稳定紧凑序列化（见下） |
| `serializeProject(raw)` | `canonicalStringify(normalizeProject(raw))` |
| `parseProject(jsonText)` | `JSON.parse` 后规范化；JSON 语法错抛 `SyntaxError`，根不是对象抛 `TypeError` |
| `projectHash(raw)` | `sha256(utf8(serializeProject(raw)))` 的小写 64 位 hex；对 raw 或已规范化对象结果一致 |
| `validateProject(raw, options?)` | 纯函数合同校验，返回 `{ ok, projectHash, projectId?, counts?, errors }` |
| `sortErrors(errors)` | 按 §8.2 排序并五字段去重；不修改入参（结果数组/对象为浅拷贝） |

辅助导出（稳定但不属于最小必需面）：`DRAWING_LIMITS`、`DRAWING_ROOT_FIELDS`、`DRAWING_UNITS`、`DRAWING_BUILTIN_PART_TYPES`、`DRAWING_PLACEHOLDER_TOKENS`、`comparePointers`、`pointerTokens`、`escapePointerSegment`、`normalizeSemantics`、`normalizeRotationDegrees`、`cloneRawValue`。
内部模块：`constants.js`、`util.js`、`pointer.js`、`errors.js`、`normalize.js`、`schema.js`、`validate.js`；IR 子模块在 `ir/`。下游只需从 `index.js` 引入；IR 的字段/行为边界以 [ir/README.md](ir/README.md) 为准。

### `validateProject(raw, options = {})`

- `raw`：任意可解析为 JSON 形状的对象；通常是 `JSON.parse` 结果。根不是对象（`null`/数组/标量）时**不抛错**，返回 `projectHash: null`、`ok:false` 与唯一一条 `PROJECT_NOT_OBJECT`（`path: ""`），不含 `counts`/`projectId`。
- `options.registeredAdapters`：字符串数组（缺省 `[]`）。**默认只认四个内建类型**；`x-<namespace>.<name>` 仅当字符串出现在该数组时才按已注册外部类型接受，其 `parameters` 是开放对象负载（内部键不再校验/不再套 `UNKNOWN_FIELD`），`parameterVersion` 只做 `主.次` 语法校验（兼容范围由后续适配器协议负责）。不注册任何外部类型为默认。**-08 适配器协议**（注册表/版本兼容范围/适配器参数合同/能力协商/二维贡献）在独立 `lib/adapters/**` 中实现，不改变本数据层函数的上述语义；`project/` 的 `compileProject`/`executeProjectTool` 在给出 `options.adapterRegistry` 时走协议模式（见 [adapters/README.md](../adapters/README.md) 与 [project/README.md](project/README.md)）。
- 返回：
  - `ok === (errors.length === 0)`；
  - `errors`：**全量、未截断、已排序去重**的五字段对象 `{ code, path, objectId?, message, hint }`；
    `message` 以 `[<code>] ` 开头且非空，`hint` 必现非空，`objectId` 仅在归属规则适用时出现（不出现 `null`/空串）；无额外键；
  - `projectHash`：根为对象且可解析时恒为 64 位 hex（**包括失败对象**；含非有限数时按域分离标记哈希）；根非对象时为 `null`；
  - `projectId`：规范化对象中 `projectId` 合法（≤64、slug 正则、非空非占位）时出现——**即使版本闸门失败也出现**；否则省略；
  - `counts`：仅 `ok:true` 时出现，`{ parts, instances, views, annotations }` 为规范化数组长度（`partDefinitions`/`instances`/`views`/`annotations`）；失败无 `counts`。
- 版本闸门：`schema`/`specVersion` 缺失、`null`、空串/空白/占位 → `DRAWING_DATA_INCOMPLETE`；非字符串 → `INVALID_FIELD_TYPE`；字符串不符 → `UNSUPPORTED_SCHEMA_VERSION` / `UNSUPPORTED_SPEC_VERSION`。闸门有错时**只报闸门错误**（不继续深层校验），但 `projectHash` 仍计算。
- 错误在**规范化后的对象**上确定：身份集合已按 `id` 排序、`bom.rows` 已按合法 `itemNumber` 排序，因此 `path` 下标以规范化后的数组为准。
- `objectId` 归属：实体自身 `id` 的缺失/类型/非法错误不带 `objectId`；实体子树内的错误带该实体合法 ID（重复 ID 用重复的合法 ID）；根/`sheet`/`bom.rows`/数组容器与 `projectId` 相关错误不带 `objectId`。
- `projectHash`、`counts`、错误排序/去重、出错对象 `projectId` 等语义全部由本函数一次给出；**信封与报告**由上层按 ADR-0520-03/04 组装。

### `normalizeProject(raw)`：语义归一 → 键序 → 稳定排序

1. **克隆**：深拷贝 JSON 形状；保留每个自有可枚举键（含 `"__proto__"`，用 `Object.defineProperty` 以防原型 setter 丢键）；`-0 → 0`；非有限数保持原值。
2. **语义归一**（只作用于已知位置，非法值留给校验）：
   - `sheet.scale` 与 `views[].scale`：`numerator`、`denominator` 都是正整数时约到最简比（`4/2 → 2/1`、`6/4 → 3/2`）；其余原样；
   - `instances[].rotationDeg` 与 `views[].rotationDeg`：有限数取 `[0,360)` 等价角（`-90 → 270`、`720 → 0`）；非有限数/非数原样。
3. **对象键**：递归按 UTF-16 码元升序；不依赖 JS 对数字样键的枚举顺序（规范串中 `"10"` 排在 `"2"` 前）。
4. **数组**：
   - 身份集合 `sources`/`partDefinitions`/`instances`/`mates`/`constraints`/`views`/`annotations`/`technicalRequirements` 按 `id`（UTF-16 升序；缺失/非字符串视作 `""` 排前）排序，同键以元素规范化后紧凑 JSON 的 UTF-16 升序破平；
   - `bom.rows`：仅合法 `itemNumber`（整数且 ≥1）按数值升序排前，非法/缺失排后；同键以紧凑 JSON 破平；
   - **其余数组一律保序**（轮廓/孔点列、`segments`、`instanceRefs`、`targetRefs`、`datums`、`columns`/`rows` 与单元格、`localBoundary.points`、外部 `parameters` 内数组等）。
5. 规范化是幂等的；非对象输入（标量/数组/`null`）只做克隆并返回。

### `canonicalStringify(value)` 与 `projectHash(raw)`

- 紧凑 JSON、无空白；对象键显式按 UTF-16 排序后输出；有限数用 ECMAScript 最短表示且 `-0 → 0`；字符串/键按 `JSON.stringify` 转义规则；数组保序。
- **非有限数**输出未加引号的域分离标记：`@nonfinite:Infinity`、`@nonfinite:-Infinity`、`@nonfinite:NaN`（不转成 `null`）。含此类标记的规范串**不是合法 JSON**。一般而言它只出现在失败对象中（工程字段的非有限数会被 `INVALID_FIELD_VALUE` 拒绝）；但**当已注册外部适配器的开放 `parameters` 负载内含非有限数时，本层不递归检查其内部值**，`validateProject` 可能返回 `ok:true`，其 `serializeProject` 仍含未加引号的标记、不是可 `JSON.parse` 的合法 JSON——该类值应由 -08 适配器合同拒绝（本层不改变该行为）。含 `@nonfinite:*` 的规范串只用于可复现的 `projectHash`，不承诺 `JSON.parse` 可回读。
- 非 JSON 值（`undefined`、函数、`symbol`、`bigint` 等）抛 `TypeError`；`canonicalStringify` 只接受 JSON 形状的值（`null`/布尔/有限或非有限 `number`/字符串/数组/普通对象）。
- `projectHash(raw) = sha256(utf8(serializeProject(raw)))`，小写 64 位 hex；对原始对象或 `normalizeProject` 结果一致；含非有限数的对象（失败对象，或已注册外部适配器开放 `parameters` 内含非有限数而可能 `ok:true` 的对象）也确定可复现，且与把该值改为 `null` 的变体哈希不同。

### `sortErrors(errors)`

- 先按 `path` 的 JSON Pointer **段序**：规范非负整数段（`^(0|[1-9][0-9]*)$`，数组下标或数字对象键均算）整体排在非数字段之前；两个数字段按任意精度数值升序（`/2` 先于 `/10`）；非数字段 UTF-16；某路径段为另一路径前缀时较短路径在前；`""` 最前。
- 同 `path` 再按 `code`、`objectId ?? ""`、`message`、`hint` 的 UTF-16 升序。
- 五字段 `(code,path,objectId??"",message,hint)` 完全一致只保留一条；同 `(code,path)` 不同原因不合并。不修改入参数组/对象。

### `parseProject(jsonText)`

`JSON.parse` 后调用 `normalizeProject` 返回。JSON 语法错抛 `SyntaxError`；根为 `null`/数组/标量抛 `TypeError`（供上层映射为宿主错误码）。对有限数合法文档：`parseProject(serializeProject(x))` 与 `normalizeProject(x)` 深等，再序列化字节一致，ID/引用不丢。

## 合同校验要点（ADR-0520-04 §2–§10）

- 根恰有 14 字段、全部必填、根与所有子对象封闭；未知字段（含拼写错误、`widthMm`/嵌套单位、自有 `"__proto__"`）→ `UNKNOWN_FIELD`。
- 必填缺失/`null`/空串/纯空白/占位词 → `DRAWING_DATA_INCOMPLETE`；**真正可选**字段显式 `null` → `INVALID_FIELD_TYPE`；条件必填 `null` → 缺项；条件不成立而被禁止的键只要存在（含 `null`）只报一条 `FIELD_NOT_ALLOWED`；判别字段（`type`/`kind`/`section.kind`）缺失或非法时跳过依其分支。
- 单位统一 `mm`；根 `units` 存在且非占位但不等于 `"mm"` → `INVALID_UNIT`；所有数值须有限（`1e999`→`Infinity` 等 → `INVALID_FIELD_VALUE`）。
- 稳定 ID：`projectId` 为 ≤64 字符的小写 slug；实体 ID 为 `<prefix>:<slug>`（前缀固定为 `src`/`part`/`inst`/`mate`/`constraint`/`view`/`ann`/`req`），全局唯一，后续重复 → `DUPLICATE_ID`（重复项 `/id`，`objectId` 为重复的合法 ID）。
- 引用两阶段：空/空白/占位 → `DRAWING_DATA_INCOMPLETE`；前缀/slug/≤64 错或禁止目标（mate 同实例只在 `toInstanceRef` 一条、alignment 自指、detail 源自指、`targetRefs` 非 `part:/inst:/view:`）→ `INVALID_REFERENCE`；合法但不存在 → `DANGLING_REFERENCE`。
- 四类内建零件参数均封闭、必填；`shaft.segments` ≥1 且每段 `diameterMm`/`lengthMm` >0；`gearBlank` 的 `moduleMm`/`faceWidthMm`>0、`teeth` 整数≥1；`standardPart.parameters` 必须为 `{}` 且 `standard.{standardId,version,specKey}` 必填；`customProfile.outer` ≥3 点（空数组为缺项）、每个 `hole` ≥3 点（空/不足为 `INVALID_FIELD_VALUE`）、`holes:[]` 显式无孔。
- `mates` 四种 kind：`coaxial`/`parallel` 参数必须 `{}`；`axialOffset` 必须 `{offsetMm}`；`gearMesh` 必须 `{centerDistanceMm>0}`。
- `constraints` 两种 kind 做**静态一致性**：`parameterEquals` 与显式值不相等 → `CONSTRAINT_CONFLICT` @ `parameters/value`；`parameterRange` 闭区间越界 → `CONSTRAINT_CONFLICT` @ `parameters`；`min>max` → `INVALID_FIELD_VALUE` @ `parameters`；目标参数必须是对应 `partDefinition.parameters` 的自有顶层有限数值键，否则 `DANGLING_REFERENCE`/`INVALID_FIELD_VALUE` @ `target/parameter`。不改写设计值、不夹取、不求解。
- `views`：`front/top/end/section/detail`；`section` 五种 `full/half/local/oblique/removed`；`section`/`detail` 互斥且只允许对应 kind；`halfSide` 仅 `half`、`localBoundary` 仅 `local`；`cutLine.from!=to`、`viewDirection!= [0,0]`、`extent` 满足 `0 ≤ fromMm < toMm`；`detail` 约分后 `scale.numerator > scale.denominator`，`sourceViewRef` 必须指向另一已声明视图；`alignment.viewRef` 不能自指。几何关系（如 `sameX/sameY` 的 origin 相等）不在数据层校验。
- `annotations` 七类 `dimension/roughness/datum/tolerance/balloon/note/table`：五类几何标注必须带非空 `viewRef` 与非空 `targetRefs`；`note`/`table` 可省略，显式给出时须符合各自规则（`targetRefs` 非空、`viewRef` 非占位等）；`payload` 按 kind 封闭；`table.columns` 非空、每行宽度等于列数、单元格仅字符串（非空非占位）或有限数值；`datums` ≤3、重复/非法格式拒绝；`dimension.tolerance.lower ≤ upper`。
- `bom.rows`：行可 `[]`；`itemNumber`/`quantity` 整数≥1、`instanceRef` 必须存在、`name` 非占位；可选列出现须非空；`bom.rows` 任何错误不带 `objectId`。
- `technicalRequirements[]`：`{id,text,sourceRef}`；`sourceRef` 指向已声明 `src:`。
- 占位词（trim 后 ASCII 不区分大小写）：`tbd`、`todo`、`待定`、`待补`、`自动`、`按常规`、`常用`、`你定`；空串/纯空白按同类缺项处理。

### 资源上限（05 泛化验收矩阵 §5.1）

| 资源 | 上限 | 超限（`INVALID_FIELD_VALUE`） |
|---|---:|---|
| `partDefinitions` 长度 | 100 | `path: /partDefinitions`，无 `objectId` |
| `instances` 长度 | 500 | `path: /instances`，无 `objectId` |
| `views` 长度 | 32 | `path: /views`，无 `objectId` |
| `annotations` 长度 | 2000 | `path: /annotations`，无 `objectId` |
| 单个闭合轮廓环的顶点数（`customProfile.parameters.outer`、每个 `holes[j]`；不计末尾与首点完全相同的重复闭合终点） | 4000 | `path` 为来源轮廓字段；`objectId` 为该 part 合法 ID |
| `section.localBoundary.points` 的顶点数（同上；不计末尾与首点完全相同的重复闭合终点） | 4000 | `path: /views/<i>/section/localBoundary/points`；`objectId` 为该 view 合法 ID |

- 恰好等于上限通过；超 1 即拒，不截断、不取整。**任何超限数组/轮廓（即使其中夹带非法元素）只报该 1 条配额错**，并跳过该组元素级校验与依赖它的引用二阶段检查（被跳过数组之外的独立错误，如其它集合的悬空引用/冲突约束，仍会报告）；数组类型错/空数组仍按原规则。复用 `INVALID_FIELD_VALUE`，不新增错误码。配额错误无 `counts`，`projectHash` 仍给出。
- 轮廓环配额的有效顶点数：若点数组**末尾点与首点完全相等**（两者均为合法 `[x,y]` 二元有限数值数组且坐标逐分量 `===`），则有效顶点数 = `length - 1`，否则 = `length`；该口径仅用于 `outer`、每个 `holes[j]` 与 `section.localBoundary.points` 的**上限判定**。`outer`/hole 的“至少 3 点”判定仍按 04 原始数组长度（不因首尾重复而改为按有效数）。“首/尾点不合法”（非数组、长度 ≠ 2、含非数或非有限数）时不做扣减；只有首尾完全相同时才扣 1，其余原始点均计数。重复闭合终点的几何规范化/去重归 -10，本层不修改点数组。
- 文件 4 MiB、内联 8000 / overrides 4000 字符、IR 5,000 元素/实体/5 批/16 MiB、几何 20,000 边等上限**不在本模块**（宿主/IR/几何层）。

### `validateProject` 可能产生的 17 个数据层错误码

`PROJECT_NOT_OBJECT`、`UNSUPPORTED_SCHEMA_VERSION`、`UNSUPPORTED_SPEC_VERSION`、`DRAWING_DATA_INCOMPLETE`、`INVALID_FIELD_TYPE`、`INVALID_FIELD_VALUE`、`INVALID_UNIT`、`INVALID_ID`、`DUPLICATE_ID`、`UNKNOWN_FIELD`、`FIELD_NOT_ALLOWED`、`UNKNOWN_PART_TYPE`、`ADAPTER_VERSION_INCOMPATIBLE`、`DANGLING_REFERENCE`、`INVALID_REFERENCE`、`UNKNOWN_CONSTRAINT_KIND`、`CONSTRAINT_CONFLICT`。

其余已冻结但不由 `validateProject` 产生的码（宿主/写入/能力/视图/几何/IR）：`INVALID_ARGUMENT`、`PROJECT_FILE_UNREADABLE`、`PROJECT_JSON_INVALID`、`ARTIFACT_WRITE_FAILED`、`PART_CAPABILITY_UNSUPPORTED`、`INVALID_ADAPTER_REGISTRATION`、`UNSUPPORTED_VIEW_COMBINATION`、`GEOMETRY_INVALID_CONTOUR`、`GEOMETRY_DEGENERATE`、`GEOMETRY_SELF_INTERSECTION`、`GEOMETRY_NUMERICAL_FAILURE`、`GEOMETRY_EMPTY_RESULT`、`UNSUPPORTED_IR_ELEMENT`、`UNSUPPORTED_OUTPUT_FORM`。

## 随包合同、schema 与夹具

| 路径 | 内容 | 字节 | SHA-256 |
|---|---|---:|---|
| `schema/drawing-project-v1.schema.json` | 冻结 JSON Schema（`$schema` 2020-12，14 根字段，43 个 `$defs`，根 `additionalProperties:false`） | 34,340 | `947c62760d51b6f75c3d7e6c5002b6dbcf4c23104cdee150f998efe3277a4cb9` |
| `contract/ADR-0520-04.md` | 冻结 ADR 全文（数据与错误合同） | 81,150 | `74805b11bee603de6d09d6894737e833a11789968a21888d6b004fb9e8ec06ad` |
| `contract/fixtures/manifest.json` | 47 夹具（3 正例 + 44 反例）的预期清单 | 29,093 | `9b4a35bb1ccdc2834613575f1ed24a807f808a7eb2d380404aa9f8f30f9efee4` |
| `contract/fixtures/*.json` | 3 正例 + 44 反例，逐字节副本；`manifest.json` 的 `positives`/`negatives` 给出 `ok/projectId/counts/projectHash/errorCode/errorCount/errors` 预期 | — | 见 `scripts/test-drawing-schema.mjs` 中冻结的 47 项字节/哈希表 |

- 三个正例的 `projectHash`：`minimal-valid.json` → `e47a16ef7d53a74edd239a1c97da141983018338232e20e223e1143004d466c2`；`full-valid.json` → `9afc6936c9405d42976c01af49bae6a4dded450eac7543e591204b9c8849457e`；`external-adapter-valid.json` → `bbddf61404a8884e4b12794cef4f5327364e8d03bd37103cc854e3bf2a52615a`（需显式注册 `["x-demo.widget"]`）。
- `manifest.json` 的 `expected.errors` 只是 `{code,path,objectId?}` 投影；实现输出的是完整五字段错误对象。正例 `external-adapter-valid.json` 在默认注册表下报 `UNKNOWN_PART_TYPE` @ `/partDefinitions/0/type`，注册后通过。
- 这些副本均为字节级一致副本（含换行），不引用仓库内其它目录。

## 最小使用示例

```js
import { readFileSync } from 'node:fs'
import {
  validateProject, normalizeProject, serializeProject, parseProject, projectHash, sortErrors,
} from './lib/drawing/index.js'

const raw = JSON.parse(readFileSync('my-project.json', 'utf8'))

// 1) 校验（纯函数；外部适配器需显式注册其类型名）
const result = validateProject(raw) // 或 validateProject(raw, { registeredAdapters: ['x-demo.widget'] })
if (!result.ok) {
  console.error(result.errors[0].code, result.errors[0].path) // 已排序去重；[code] message; hint 必现
} else {
  console.log(result.projectId, result.projectHash, result.counts) // counts: {parts, instances, views, annotations}
}

// 2) 规范化 / 稳定字节 / 哈希 / 往返（只对有限数合法文档）
const normalized = normalizeProject(raw)
const canonicalJson = serializeProject(raw) // = canonicalStringify(normalizeProject(raw))：规范紧凑 JSON；对象键显式按 UTF-16 排序；不要用 JSON.stringify(normalized) 复算哈希（数字样键/非有限数会不同）
const hash = projectHash(raw)               // === sha256(utf8(canonicalJson))
const roundTripped = parseProject(canonicalJson)

// 3) 自定义错误集排序/去重
const sorted = sortErrors([...result.errors])
```

说明：上面示例中的 `my-project.json` 只是调用方输入；本模块不读取它。对含 `1e999`（`Infinity`）或 `NaN` 的对象，`serializeProject(raw)` 会出现 `@nonfinite:*` 标记且不是合法 JSON，不可再 `JSON.parse`：这类对象一般会被 `validateProject` 以 `INVALID_FIELD_VALUE` 拒绝；但若非有限数位于**已注册外部适配器**的开放 `parameters` 负载内，本层不递归检查其内部值，`validateProject` 可能 `ok:true`——其规范串仍含未加引号标记、不是合法 JSON，该类值应由 -08 适配器合同拒绝。含标记的规范串只用于可复现的 `projectHash`。

## 定向测试与验证

- `scripts/test-drawing-schema.mjs`：随包副本字节/哈希、schema 结构（14 根字段、43 `$defs`、根封闭）、31 错误码、规范哈希向量、3 正例哈希/往返、等价输入、语义数组保序、`-0`/自有 `__proto__`/非有限数、幂等与入参不变、独立进程运行字节一致、错误排序/去重。
- `scripts/test-drawing-validation.mjs`：随包 3 正例 + 44 反例与 manifest 逐项比对；额外合成用例覆盖版本闸门、根/未知字段/缺项/占位/null/条件禁用键、单位、四类零件与外部适配器、`instances`/`mates`/`constraints`、`views`/`section`/`detail`、7 类标注、`bom`、`technicalRequirements`、17 个数据层错误码全覆盖、资源上限 n/n+1（100/500/32/2000/4000；轮廓含末尾重复首点的有效顶点数口径）、失败关闭、对象归属、不修改入参、重复调用确定。
- `scripts/test-drawing-ir.mjs`：`ir/` 子模块的 10 类 IR 元素、7 类标注兼容面、符号双实体公式、原生 DIMENSION/HATCH/TABLE 输出语义、不可等价形态拒绝、错误路径/objectId、确定性序列化与 5,000 元素/5,000 实体/5 批/16 MiB 边界；详见 [ir/README.md](ir/README.md)。
- `scripts/test-drawing-project-tool.mjs`：`project/` 子模块的 `cad_project` 宿主纯函数（63 组：`projectToIR` 逐类型/变换精确断言、`compileProject`、`executeProjectTool` 的 N-HOST-01..05、N-LIM-01..06、N-ADPT-01、N-IR-06 owner→项目指针映射、IR/计划字节超限映射、结构错误/组合冲突/无部分输出、摘要截断与字符预算、确定性与 fuzz；只在 `os.tmpdir()` 临时工作区读写并清理）；详见 [project/README.md](project/README.md)。
- 这些纯函数测试只读随包文件/产品模块，不启动 AutoCAD/worker、不联网、不依赖仓库外证据目录；均由 lead 接入 `npm run test:offline`（当前含数据层两套 + IR 一套 + project 一套）。

## 已知未实现 / 未验证边界

- 数据层不验证几何合法性（非退化、不自交、孔在外等）、视图组合能力、约束可求解性、标注/表格是否在图框内；-11 的视图组合校验由独立纯函数 `lib/view` 的 `validateViewCombinations` 在数据层通过后执行（N-VIEW-01/02 等），并已接入 `project/` 的 host/compile；-08 适配器协议由 `lib/adapters#validateProjectAdapters` 在数据层+视图组合通过后执行，经 `options.adapterRegistry` 加法接入 `project/` 的 host/compile（N-ADPT-01..03、GEN-P10；默认路径不启用）；其余后续项归 -10/-13，IR 结构/输出配额见 [ir/README.md](ir/README.md)。
- 数据层不解析、读取项目文件，不做 `overrides` 顶层浅覆盖（在 `project/` 宿主子模块实现）；不生成报告、IR、draw-plan 或图纸。`ir/` 子模块只构造/校验/转换/序列化纯数据 IR 与 draw-plan，不写盘。`project/` 子模块的项目→IR 是 **v0.52 基线投影**（只投影显式二维几何：customProfile 轮廓/孔、shaft 逐段矩形、gearBlank 分度圆、x-* 的 `outer`/`holes` 显式轮廓桥接、annotations 原样透传；standardPart 不造图元），不做剖切合成/遮挡/剖面线/自动标注/BOM/齿形/真实出图，详见 [project/README.md](project/README.md)。
- 宿主纯函数（`project/`）不验证几何合法性/约束可求解性，不做剖切合成、遮挡、剖面线、自动标注/BOM/齿形/真实工作图生成；视图组合校验经 `lib/view#validateViewCombinations`（数据层 `validateProject` 原样透传 + 视图几何规则）接入 host/compile；-08 协议模式经 `options.adapterRegistry` 追加 `lib/adapters#validateProjectAdapters` 与 `buildAdapterIR`（给出即启用、非法注册表失败关闭；默认不启用）。不调用 AutoCAD/worker、不写图纸、不写 `交付/`、不改源项目文件；W0 工具注册薄接线已完成，-10/-13、`docs/guide.md`/`limits.md`/`CHANGELOG.md` 的 v0.52 完整文档收口仍未做。它只写 `<workspace>/<outputRoot>/<taskSlug>/中间/项目/<hash12>/` 下的 `report.json`（及 compile 的 `ir.json`/`draw-plan.json`），失败关闭并清理半成品/旧 IR/计划。`ir/` 子模块仍只构造/校验/转换/序列化纯数据 IR 与 draw-plan，不写盘。
- 数据层的外部适配器缝仅为类型名字符串（`registeredAdapters`）：不检查其版本兼容范围/能力声明；`parameters` 的键由适配器自己的合同负责（本层只要求是对象）。完整的 -08 协议（显式注册表、`compatibleVersions`、`supportsViews`/`supportsSections`/`materialSurfaces` 能力声明、适配器 `validateParameters`/`buildContribution`、`PART_CAPABILITY_UNSUPPORTED`/`INVALID_ADAPTER_REGISTRATION`）在 `lib/adapters/**`；产品默认调用（根 `index.js` 当前未传 `adapterRegistry`）不注册任何外部类型，旧路径行为不变。
- 已注册外部适配器的开放 `parameters` 负载本层只要求是对象、不递归检查其内部值：其中可含非有限数（如 `1e999` 解析出的 `Infinity`，或 JS 直接构造的 `NaN`/`-Infinity`），`validateProject` 可能因此返回 `ok:true`；此时 `serializeProject`/`projectHash` 仍按 `@nonfinite:*` 标记确定序列化与哈希，但规范串不是合法 JSON，不能 `JSON.parse`/`parseProject` 回读。该类值在协议模式下由适配器自己的参数合同拒绝（`validateProjectAdapters`）；仅调用数据层时行为与 ADR“开放负载不检查内部键”一致，不额外拦截。
- 不承诺 Node <20.11 或其他 JS 运行时；不提供 CommonJS/浏览器构建。
- 随包夹具是合同正反例，不是运行时默认库或模板；产品代码不读取夹具目录，也不针对夹具 ID 写任何特判。
- 数据层资源上限只覆盖四个根数组 + 闭合轮廓环；IR 的 5,000 元素/5,000 输出实体/5 批/16 MiB 配额由 `ir/` 子模块实现；宿主层配额（4 MiB 文件、8000/4000 字符、16 MiB 报告、N-IR-06 项目级映射）由 `project/` 子模块实现；几何层 20,000 边配额不在本层实现。
