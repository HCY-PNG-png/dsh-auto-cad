# lib/adapters — v0.52.0-08 零件/组件适配器协议（`part-adapter-protocol/1`）

纯 ESM、零第三方依赖、纯函数：不读盘、不写盘、不联网、不启动 AutoCAD/worker，不依赖时间、随机数或全局可变状态（注册表状态按注册表对象隔离在模块内 `WeakMap`）。

本目录只做**协议层**：适配器注册表、能力声明/协商、参数合同调用与问题映射、二维贡献校验、`drawing-ir/1` 确定性构造。它**不是工作图引擎**：不做真实剖切、遮挡、剖面线、尺寸/公差/表面处理合成，也不提供完整内置零件库或工作图交付承诺。

公开入口只有 [`index.js`](./index.js)；示例适配器在 [`examples/demo-widget.js`](./examples/demo-widget.js)，**不进入默认注册表、不从 `index.js` 重导出**。

## 1. 公开导出（名称冻结）

### 常量（全部冻结）

| 名称 | 值 |
|---|---|
| `ADAPTER_PROTOCOL_SCHEMA` | `'part-adapter-protocol/1'` |
| `ADAPTER_PROTOCOL_VERSION` | `'1.0'` |
| `BUILTIN_ADAPTER_TYPES` | `['shaft','gearBlank','standardPart','customProfile']`（顺序同 ADR-04） |
| `ADAPTER_VIEW_KINDS` | `['front','top','end','section','detail']` |
| `ADAPTER_SECTION_KINDS` | `['full','half','local','oblique','removed']` |
| `ADAPTER_MATERIAL_SURFACES` | `['outer','materialFaces','hidden']` |
| `ADAPTER_DEFINITION_FIELDS` | `['type','compatibleVersions','supportsViews','supportsSections','materialSurfaces','validateParameters','buildContribution']` |
| `ADAPTER_ERROR_CODES` | `['UNKNOWN_PART_TYPE','ADAPTER_VERSION_INCOMPATIBLE','PART_CAPABILITY_UNSUPPORTED','INVALID_ADAPTER_REGISTRATION','DRAWING_DATA_INCOMPLETE','INVALID_FIELD_TYPE','INVALID_FIELD_VALUE','UNKNOWN_FIELD']` |

描述符可选元数据键只有 `name`、`description`（出现时必须为非空字符串）。

### 函数

| 名称 | 说明 |
|---|---|
| `createAdapterRegistry()` | 新建独立注册表：预置四个内建适配器（顺序同上），不注册任何外部适配器；每次全新、互不共享可变状态。 |
| `isAdapterRegistry(value)` | 仅对 `createAdapterRegistry()` 返回的对象为 `true`。 |
| `registerAdapter(registry, definition)` | 成功 `{ok:true,type}`；失败 `{ok:false,errorCount:1,errors:[1 条 INVALID_ADAPTER_REGISTRATION @ '']}`；对任意入参不抛普通异常、失败不改注册表。 |
| `hasAdapter(registry, type)` | 是否已注册；非法 registry/type → `false`。 |
| `getAdapter(registry, type)` | 已注册定义（深冻结快照）或 `undefined`。 |
| `listAdapters(registry)` | 新数组：内建四型在前，其后按成功注册顺序的外部类型；非法 registry → `[]`。 |
| `declaredCapabilitiesOf(definition)` | 新数组：按 `COMPOSITION_CAPABILITY_TOKENS` 冻结顺序，把三项声明映射为能力词（见 §4）。 |
| `requiredAdapterCapabilities(view)` | 直接采用 `lib/view/index.js#compositionCapabilitiesFor(view)` 的 14 词规则。 |
| `checkAdapterCapabilities(definition, view)` | `{ok, required, missing}`；missing 按 required 顺序；非法 definition 视作空能力集合；view 形状非法时沿用 -11 的 `ViewError`。 |
| `validateProjectAdapters(project, {registry?})` | 适配器协议校验（见 §5）；缺失/非法 registry 按空注册表失败关闭处理。 |
| `invokeAdapter(definition, input)` | 调用单个适配器的 `buildContribution` 并校验/归一输出（见 §6）。 |
| `buildAdapterIR(project, {registry?})` | 先协议校验，再按声明调用适配器并构造 `drawing-ir/1`（见 §7）。 |

## 2. 错误模型

- 复用 ADR-04 既有稳定码，**不新增码**；本模块错误码集合即 `ADAPTER_ERROR_CODES`（顺序见上表）。
- 错误对象为普通五字段对象 `{code, path[, objectId], message, hint}`：`objectId` 仅当为非空字符串时出现（绝不出现 `undefined`）；`path` 为 RFC 6901 指针（可为 `""`）；`message` 恒以 `[<code>] ` 开头且非空；`hint` 恒为非空字符串。
- 校验结果里的错误统一用 `lib/drawing/errors.js#sortErrors` 排序、按五字段去重（本目录不自写第二套排序）。
- 注册 API 每次非法尝试**恰 1 条** `INVALID_ADAPTER_REGISTRATION @ ''`（无 `objectId`、`errorCount:1`）：`{ok:false,errorCount:1,errors:[{code:'INVALID_ADAPTER_REGISTRATION',path:'',message:'[INVALID_ADAPTER_REGISTRATION] …',hint:'…'}]}`。不抛普通异常、不写项目报告、不改注册表。
- `invokeAdapter` 失败恰 1 条 `INVALID_FIELD_VALUE @ ''`（无 `objectId`）；`buildAdapterIR` 把同一失败定位为 `/views/<i>/instanceRefs/<j>`、`objectId=view.id`。
- 所有失败路径无部分 IR/贡献/规范化结果；异常文本与堆栈不外泄（只说明“抛出异常/返回值不合法”及结构原因）。

## 3. 注册表与描述符校验

`createAdapterRegistry()`：

- 每次返回**全新**的冻结空对象注册表；内部 `{entries: Map, externalOrder: string[]}` 只存于模块级 `WeakMap`，调用方无法取得或改写。
- 预置四个内建适配器（`BUILTIN_ADAPTER_TYPES` 顺序）：每次新建四个全新描述符，不预置任何外部/示例适配器。
- 不提供全局单例、自动发现或文件扫描；注册表之间完全隔离。

`registerAdapter(registry, definition)` 的校验（全部失败关闭，失败后 `listAdapters`/`getAdapter` 与调用前逐项相同）：

1. `registry` 必须来自 `createAdapterRegistry()`，否则注册失败（不抛）。
2. `definition` 必须是普通对象（非 `null`/数组/标量/类实例）；只允许键
   `type`、`compatibleVersions`、`supportsViews`、`supportsSections`、`materialSurfaces`、`validateParameters`、`buildContribution`，外加可选元数据 `name`、`description`；未知字符串键或 Symbol 键 → 失败。
3. 七个必需字段必须全部出现（`undefined` 视作缺失）；`name`/`description` 出现时必须为非空（trim 后）字符串；`validateParameters`/`buildContribution` 必须为函数。
4. `type` 必须是合法外部类型名：`^x-[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$`；**保留名**集合为四个内建适配器名与旧 `cad_part` 11 型名（来自 `parts/index.js#LEGACY_PART_TYPES`）：`gear`、`internalGear`、`rack`、`shaft`、`bolt`、`nut`、`washer`、`key`、`pin`、`bearing`、`spring`，以及 `shaft`、`gearBlank`、`standardPart`、`customProfile`。保留名/已注册类型（重复注册）一律失败，不覆盖。
5. `compatibleVersions`：**非空**字符串数组；每项匹配 `^[0-9]+\.[0-9]+$`；不得重复。成员比较是**字符串精确匹配**（`'1.0'` 不接受 `'1.1'`/`'01.0'`）。
6. `supportsViews` ⊂ `ADAPTER_VIEW_KINDS`、`supportsSections` ⊂ `ADAPTER_SECTION_KINDS`、`materialSurfaces` ⊂ `ADAPTER_MATERIAL_SURFACES`：三项键都必须出现且为字符串数组；不得重复、不得含未知词。**空数组是合法的显式“不声明此能力”**（例如示例适配器的 `supportsSections: []`）；只有 `compatibleVersions` 不允许为空。
7. 视图/剖切声明必须一致：`supportsSections` 非空 ⇒ `supportsViews` 必须含 `section`；`supportsViews` 含 `section` ⇒ `supportsSections` 必须非空。
8. 注册成功后对**快照**深冻结（数组为副本、可选元数据为当时值、函数引用保留）。调用方之后改写原描述符或其数组不会影响注册表；`getAdapter` 返回值不可改写。

## 4. 能力推导与协商

- 词汇唯一来源是 `lib/view/index.js` 的 `COMPOSITION_CAPABILITY_TOKENS`（14 词，冻结顺序）：
  `view:front`、`view:top`、`view:end`、`view:section`、`view:detail`、`section:full`、`section:half`、`section:local`、`section:oblique`、`section:removed`、`detail:enlarge`、`visible:outer`、`visible:materialFaces`、`visible:hidden`。
- `declaredCapabilitiesOf(definition)` 的映射：
  - `supportsViews` 每项 `k` → `view:<k>`；`k === 'detail'` 另加 `detail:enlarge`；
  - `supportsSections` 每项 `k` → `section:<k>`；
  - `materialSurfaces` 每项 `s` → `visible:<s>`。
  - 返回新数组，按 `COMPOSITION_CAPABILITY_TOKENS` 顺序过滤；对非法/畸形 definition、非数组、未知词、非字符串项、标签词、重复词容错（按“未声明”处理），不抛异常、不猜未知能力。
- `requiredAdapterCapabilities(view)` 直接返回 `compositionCapabilitiesFor(view)`：恒含 `view:<kind>` + `visible:outer` + `visible:materialFaces` + `visible:hidden`；`section` 另加 `section:<section.kind>`；`detail` 另加 `detail:enlarge`。view 形状非法时抛 -11 的 `ViewError`（`INVALID_FIELD_TYPE`/`INVALID_FIELD_VALUE`）。
- `checkAdapterCapabilities(definition, view)`：`required` 来自上述规则；`missing = required.filter(未声明)`（保持 required 顺序）；`ok = missing.length === 0`。非法 definition 视作空能力集合（missing = required）。

## 5. `validateProjectAdapters(project, options?)`

`options = { registry? }`；缺失或非法 registry（含读取抛错）按**空注册表**失败关闭处理。

1. 先调用 `validateViewCombinations(project, { registeredAdapters: listAdapters(registry) })`。若失败，**原样返回该对象**（同一引用；保留全部错误、排序与 `errorCount`），不追加适配器错误。数据层对未注册 `x-*` 的 `UNKNOWN_PART_TYPE`、内建 `parameterVersion != "1.0"` 的 `ADAPTER_VERSION_INCOMPATIBLE`、视图组合错误因此保持原样优先。
2. 基础校验通过后 `normalizeProject(project)`，以下 `i/j` 均为规范化后的 `partDefinitions`/`views`/`instanceRefs` 下标。
3. 逐零件 `/partDefinitions/<i>`（`objectId = part.id`）：
   - 找不到适配器 → `UNKNOWN_PART_TYPE @ /partDefinitions/<i>/type`（此时不再做版本/参数检查）；
   - `parameterVersion` 不在 `adapter.compatibleVersions`（字符串精确成员）→ `ADAPTER_VERSION_INCOMPATIBLE @ /partDefinitions/<i>/parameterVersion`（此时不再调用参数校验器）；
   - 通过后调用 `adapter.validateParameters(parameters, { part, type, parameterVersion })`：`parameters` 与 `context.part` 是规范化零件的**深克隆/冻结**副本（校验器不得依赖修改入参）。
   - 返回必须为数组，每项 `{code, path?, message, hint?}`：`code` ∈ `DRAWING_DATA_INCOMPLETE|INVALID_FIELD_TYPE|INVALID_FIELD_VALUE|UNKNOWN_FIELD`；`path` 为相对 `parameters` 的 RFC 6901 指针（`''` 或 `/…`，不得含 `..`、`~` 后只能接 `0`/`1`）；`message` 非空；`hint` 取问题的非空字符串，否则按 code 取非空默认提示。其余键忽略。
   - 每个问题映射为：`path = /partDefinitions/<i>/parameters${issue.path}`、`objectId = part.id`、`code = issue.code`、`message` 保证以 `[code] ` 开头（未带则补）、`hint` 非空。**多个问题全部保留**，最终统一 `sortErrors`。
   - 校验器抛异常 / 返回非数组 / 任一项畸形（非对象、未知 code、message 非非空字符串、path 非法）→ 该零件**恰 1 条** `INVALID_FIELD_VALUE @ /partDefinitions/<i>/parameters`（`objectId=part.id`；消息说明校验器失败，不含原始异常文本/堆栈），不通过、不崩溃、不静默。
4. 逐视图 `/views/<i>`（`objectId = view.id`）：`required = requiredAdapterCapabilities(view)`；对 `view.instanceRefs` 中每个实例 → `partRef` → 零件 → 适配器，取 `declaredCapabilitiesOf(adapter)`。**已注册适配器**的实例参与 missing **并集**（按 required 顺序）；找不到适配器的实例（空注册表/非法 registry 的失败关闭路径）只由零件层报 `UNKNOWN_PART_TYPE`，不参与能力并集、不追加能力错误。并集非空时该视图**恰报 1 条** `PART_CAPABILITY_UNSUPPORTED`：
   - `path`：`kind === 'section'` → `/views/<i>/section`；`kind === 'detail'` → `/views/<i>/detail`；否则 `/views/<i>`；
   - `message` 以 `[PART_CAPABILITY_UNSUPPORTED] ` 开头，列出该视图缺失的全部词与涉及的适配器类型（按首次出现顺序，去重）；
   - `hint` 指引在 `supportsViews`/`supportsSections`/`materialSurfaces` 中补齐（`detail:enlarge` 随 `supportsViews` 含 `detail` 自动提供），不得降级/占位/省略。
   - 同一视图不因多个实例重复报；不缺能力的视图不报。校验过程**不调用** `buildContribution`。
5. 返回：成功 `{ok:true, projectHash, projectId?, counts, errors:[]}`（`projectId` 仅在基础结果有时出现；`counts` 为副本）；失败 `{ok:false, projectHash, projectId?, errorCount, errors}`（无 `counts`，`errors` 已排序去重、`errorCount === errors.length`）。不修改 `project`，不改变 `projectHash`。

## 6. 二维贡献与 `invokeAdapter(definition, input)`

贡献形状（`buildContribution(input)` 返回值，必须普通对象、键封闭）：

```js
{ geometries: [
    { kind: 'polyline', points: [[x, y], …], closed: true | false },
    { kind: 'circle', center: [x, y], radius: >0 },
] }
```

- `geometries` 必须是数组（可为 `[]`）；每个图元对象键封闭：
  - `polyline` 只允许 `kind`、`points`、`closed`：`points` 为 ≥2 个有限二元点数组（`closed:true` 时 ≥3），`closed` 必须为 boolean；
  - `circle` 只允许 `kind`、`center`、`radius`：`center` 为有限二元点、`radius` 为有限正数（>0）。
  - 坐标/半径即零件局部 mm；NaN/±Infinity/缺字段/类型错/未知 kind/未知键/退化（点数不足、半径≤0）一律非法；`-0` 归一为 `0`。
- `invokeAdapter(definition, input)`：
  - 校验 `definition` 有 `buildContribution` 函数；`input` 期望 `{part, instance, view, requiredCapabilities}`，会先**深克隆并冻结**为普通 JSON 形再交给适配器（适配器不能修改调用方入参；非普通对象/函数原样保留不冻结）。
  - 成功 → `{ok:true, contribution}`（**归一后的全新对象/数组**，不引用适配器返回的原数组；后续改写原返回值不影响结果）。
  - 失败（定义非法、克隆失败、适配器抛异常、返回非对象、贡献非法）→ `{ok:false,errorCount:1,errors:[1 条 INVALID_FIELD_VALUE @ '']}`，无 `objectId`；不泄露原始异常文本。消息给出结构性原因（如 `geometries[0].points 至少需要 3 个点`）。

## 7. `buildAdapterIR(project, options?)`

1. 先执行 `validateProjectAdapters(project, options)`；失败**原样返回**其结果（含数据/视图组合/适配器校验失败；无 `ir`/`counts`）。
2. 通过后 `normalizeProject`，按规范化 `views` 顺序 → 每个 `view.instanceRefs` 声明顺序 → 每个适配器贡献的 `geometries` 顺序，调用
   `invokeAdapter(adapter, { part, instance, view, requiredCapabilities: requiredAdapterCapabilities(view) })`。
   只有通过能力检查（校验成功）的视图才会被调用；校验失败时一个 `buildContribution` 都不会被调用。
3. 任一贡献失败（`invokeAdapter` 返回失败）→ **首个失败处 fail-fast**，返回恰 1 条
   `INVALID_FIELD_VALUE @ /views/<i>/instanceRefs/<j>`（`objectId = view.id`，`message`/`hint` 沿用调用失败原因，`i/j` 为规范化下标），
   失败结果带 `projectHash`/`projectId`（有则带）、`errorCount:1`、`errors`，**无 `ir`、无 `counts`**；后续实例不再调用，不返回部分 IR。
4. IR 信封与映射（与 `lib/drawing/project/projection.js` 同口径）：
   - 顶层 `{schema:'drawing-ir/1', specVersion:'1.0', units:'mm', elements, annotations}`；`annotations` 为规范化项目 `annotations` 的深克隆。
   - 元素：`id:'ir:el-'+(当前 elements 长度)`（从 0 连续）、`type`（`'polyline'|'circle'`）、`owner:view.id`、`transform:{translate:[tx,ty], rotationDeg, scale}`、`layout:'Model'`、`layer:'OUTLINE'`、`linetype:'Continuous'`、`lineweight:50`、`color:256`。
   - `s = view.scale.numerator / view.scale.denominator`；`translate = view.origin + s·R(view.rotationDeg)·instance.position`；`rotationDeg = normalizeDegrees(view.rotationDeg + instance.rotationDeg)`（规范化角值；90° 整倍用精确 `[1,0]/[0,1]/[-1,0]/[0,-1]`，其它角用 `Math.cos/sin`，`-0 → 0`）。复用 `projection.js#normalizeDegrees`。
   - `polyline` → 新 `points` 深拷贝 + `closed`；`circle` → 新 `center` + `radius`。不生成任何额外元素（`standardPart` 贡献空数组）。
   - 生成后调用 `validateIR(ir)` 防御；若失败（合法贡献不应触发）按 IR 校验错误映射（element 错误按 `owner` 回 `/views/<i>` 并带 `objectId=owner`，其它保留原路径；不在 `ADAPTER_ERROR_CODES` 的 IR 码收敛为 `INVALID_FIELD_VALUE` 并在消息注明原码），整体失败、无 IR。
5. 成功 → `{ok:true, errorCount:0, errors:[], ir}`。纯函数：不写盘、不转 draw-plan；不改项目/注册表；溢出/配额/`convertToDrawPlan` 由调用方（lead 集成）继续处理。
6. 确定性：同一项目 + 同一注册表重复调用得到规范 JSON（`canonicalStringify`）字节全等；结果只取决于规范化项目与注册表当时的声明/贡献函数，不依赖调用次数/时间/随机数。

## 8. 四个内建适配器

`createAdapterRegistry()` 预置，与外部适配器走**同一**注册表/能力校验/调用路径：

| 类型 | compatibleVersions | supportsViews | supportsSections | materialSurfaces | `buildContribution`（零件局部 mm） |
|---|---|---|---|---|---|
| `shaft` | `['1.0']` | 全部 5 | 全部 5 | 全部 3 | 按 `parameters.segments` 顺序，每段一个闭合 `polyline`：`[[x0,-r],[x1,-r],[x1,r],[x0,r]]`；`x1=x0+lengthMm`、`r=diameterMm/2`、`x0` 从 0 累加；`-0 → 0` |
| `gearBlank` | `['1.0']` | 全部 5 | 全部 5 | 全部 3 | 1 个 `circle`：`center:[0,0]`、`radius=moduleMm*teeth/2`（分度圆） |
| `standardPart` | `['1.0']` | 全部 5 | 全部 5 | 全部 3 | `geometries: []`（不造占位几何） |
| `customProfile` | `['1.0']` | 全部 5 | 全部 5 | 全部 3 | `outer` → 1 个闭合 `polyline`，随后每个 `holes[j]` → 各 1 个闭合 `polyline`（声明顺序） |

- `validateParameters` 恒返回 `[]`：内建四型的参数合同由数据层（ADR-04 §7.3）全量校验，协议层不重复造第二套默认/单位。
- **能力面声明**：四个内建适配器声明“全 5 视图 / 全 5 剖切 / 全 3 材料面”，这是 **v0.52 基线结构投影能力面**——与 -12 `projectToIR` 相同，只把显式几何按唯一 `transform` 放置（显式局部坐标 + 唯一 transform；`layout/layer/linetype/lineweight/color` 固定信封），**不做真实剖切、遮挡、剖面线或工作图合成**，不代表 v0.53+ 工作图能力。能力声明只表示“声明可被协商”，并不声称已实现真实合成。
- 内建适配器只接受 `parameterVersion` 属于 `['1.0']`（数据层对其它值先报 `ADAPTER_VERSION_INCOMPATIBLE`，本层原样透传）。
- 与旧 `cad_part` 完全无关：不调用旧构建器、不带旧默认/倒角/chamfer/夹取；`shaft` 等仅同名。

## 9. 示例/测试适配器 `x-demo.widget`

[`examples/demo-widget.js`](./examples/demo-widget.js) 导出 `DEMO_WIDGET_TYPE = 'x-demo.widget'` 与 `createDemoWidgetAdapter()`（每次返回新描述符）。它**未内置**：不在 `createAdapterRegistry()` 默认内容中，不从 `index.js` 重导出，仅用于协议/接入验证，不是完整内置零件库或工作图承诺。

- 描述符：`type:'x-demo.widget'`、非空 `name`/`description`、`compatibleVersions:['1.0']`、`supportsViews:['front']`、`supportsSections:[]`、`materialSurfaces:['outer','materialFaces','hidden']`，两个纯函数。
- 参数合同（封闭）：`parameters` 必须为普通对象；必填 `outer`（≥3 个有限二元点）、`mountingHoles`（有限二元点数组，可为 `[]`）、`finish`（非空字符串）；未知键 → `UNKNOWN_FIELD @ /<key>`；缺必填（缺失或 `null`）→ `DRAWING_DATA_INCOMPLETE @ /<key>`；类型错 → `INVALID_FIELD_TYPE @ /<key>`（点内定位 `/outer/<i>`、`/mountingHoles/<i>`）；值非法（点数不足、非有限、空 finish）→ `INVALID_FIELD_VALUE @ /<key>`（点内定位到点下标）；`parameters` 非普通对象 → `INVALID_FIELD_TYPE @ ''`。全部问题一次返回、不抛异常、不补默认值。
- `buildContribution`：只由 `outer` 确定性派生 `{geometries:[{kind:'polyline', points: outer, closed:true}]}`；**不猜孔半径、不生成孔圆、不使用 `finish` 造几何**（`mountingHoles` 只参与参数合同校验）。输入缺失/畸形时抛错，由引擎映射为 `INVALID_FIELD_VALUE`。
- 示例声明只支持 `front`：对 `front` 视图能力协商通过；对 `top`/`end` 缺 `view:<kind>`；对 `section` 缺 `view:section` 与 `section:<kind>`；对 `detail` 缺 `view:detail` 与 `detail:enlarge`。

## 10. `parts/index.js` 的加法导出（旧行为零变化）

旧 `PART_TYPES` 仍恰为 11 个旧名/原顺序，`buildPart` 旧语义（大小写/trim 别名、未知类型错误文本、缺 `options.gear` 的齿轮族拒绝、动态 import 失败/缺函数错误文本、`entities` 非空校验、`warnings` 规则、齿轮族结果全字段透传、非齿轮族 `{entities,meta[,warnings]}`）不变。**旧分发表仍只有一份**（`parts/index.js` 内的 `REGISTRY`），本目录不复制 11 项表。

新增只读加法导出（旧 `REGISTRY` 条目/顺序未改）：

| 导出 | 说明 |
|---|---|
| `PART_REGISTRY` | 旧分发表的只读快照：顶层与每个条目均冻结；`{type: {module, build}}`，11 项原顺序。 |
| `LEGACY_PART_TYPES` | 旧 11 型规范类型名冻结数组，与 `PART_TYPES` 同序（`Object.keys(PART_REGISTRY)` 一致）。 |
| `resolveLegacyPartEntry(type)` | 沿用 `buildPart` 的 `String(type ?? '').trim().toLowerCase()` 归一查表；返回 `{type: 规范名, entry: PART_REGISTRY[规范名]}` 或 `undefined`。 |
| `loadLegacyPartBuilder(entry)` | `buildPart` 复用的动态加载辅助：`import(entry.module)`；失败抛出与旧实现同文本的 `零件模块 … 加载失败：…` / `… 缺少函数 …` Error。 |

- `buildPart` 现已改为调用 `resolveLegacyPartEntry` 与 `loadLegacyPartBuilder`（规范化与动态加载共用同一辅助），齿轮族拒绝、构建器调用、结果封装/warnings 规则保留为原语句。
- `lib/adapters` 通过内部 [`legacy-link.js`](./legacy-link.js) **实际导入** `parts/index.js` 的这四个加法导出：保留名判定来自 `LEGACY_PART_TYPES`/`resolveLegacyPartEntry`（别名归一），注册消息不再自带旧 11 型清单；`legacy-link.js` 还以同一份 `loadLegacyPartBuilder` 提供内部一致性核对入口（不从 `index.js` 公开）。保留名 = 旧 11 型 ∪ 四个内建适配器名。
- 等价证据：`node 中间/v0.52.0/08/tools/lead-capture-legacy-parts.mjs --out …` 复跑后 `partTypes`/`records`（16 条：实体数/字节/sha256）/`errors`（7 条异常文本）与开工基线逐字节一致；唯一差异是 `exports` 由 `PART_TYPES,buildPart` 增至 `LEGACY_PART_TYPES,PART_REGISTRY,PART_TYPES,buildPart,loadLegacyPartBuilder,resolveLegacyPartEntry`（预期加法）。`scripts/test-adapter-protocol.mjs` 内也逐型冒烟并断言 `PART_TYPES` 未变。

## 11. 自测

```powershell
node scripts/test-adapter-protocol.mjs
```

套件自包含（`node:*` 内建 + 仓库 `lib/**`/`parts/index.js`）：不读 `中间/` 夹具、不写临时文件、不启动 AutoCAD/worker。04 正例从 `lib/drawing/contract/fixtures` 只读加载；05 正例（GEN-P01..P11）以数据副本内嵌于套件（不读 `中间/`）。覆盖：导出面/冻结/错误模型、注册表隔离/只读、注册正反例（含 N-ADPT-03 四类）、能力推导与协商（14 词、全视图/剖切/材料面、非法 definition/view 容错）、版本精确匹配、demo 参数合同/多错排序/校验器失败关闭、N-ADPT-02 路径与去重、贡献/invoke 非法形状与输入冻结、`buildAdapterIR` 与 `projectToIR` 规范字节对照（全部内建-only 04/05 正例）、demo 成功/失败/调用计数/确定性/规模、旧 11 型 `buildPart` 回归。

## 12. 实现裁定与残余边界

实现口径（对任务卡的落地解释，均不新增码/上限）：

1. `supportsViews`/`supportsSections`/`materialSurfaces` 必须显式出现；空数组合法（显式“不声明该能力”）；`compatibleVersions` 必须非空；三项能力数组不得重复/含未知词；`supportsSections` 与 `supportsViews` 的 `section` 必须一致。
2. 适配器缺失（含空注册表/非法 registry）或版本不兼容时，不再调用该零件的 `validateParameters`（避免用错版本合同/级联噪声）；该零件只报对应 1 条。空注册表下内建类型项目的数据层/视图组合校验可通过（内建类型由数据层直接接受），随后协议层对每个零件报 `UNKNOWN_PART_TYPE @ /partDefinitions/<i>/type`；这类“无适配器”实例不参与视图能力并集，因此**不追加** `PART_CAPABILITY_UNSUPPORTED`。只有基础校验通过、适配器查找成功但能力不足时才报能力错误；同一项目里若既有缺适配器零件又有能力不足的已注册适配器，可能同时出现零件 `UNKNOWN_PART_TYPE` 与视图 `PART_CAPABILITY_UNSUPPORTED`（防御路径）。
3. 校验器返回的问题里 `hint` 为空/非字符串时取默认提示（不算畸形）；`message` 空/非字符串、未知 `code`、`path` 非法或任意项非对象 → 整个校验器失败（该零件恰 1 条 `INVALID_FIELD_VALUE @ …/parameters`）。
4. `buildAdapterIR` 在首个失败贡献处 fail-fast（恰 1 条错误、不调用后续实例）；成功元素的 `points/center/closed` 为新对象/数组；`-0` 归一为 0。
5. `invokeAdapter` 对 `input` 做深克隆+冻结；对非普通对象（函数/类实例等）原样传递且不冻结（不属于 JSON 形合同）。
6. 缺 `registry` 的 `validateProjectAdapters`/`buildAdapterIR` 不在内部创建默认四内建注册表，而是按空注册表失败关闭（调用方需显式传入 `createAdapterRegistry()` 结果或注册后的注册表）。

**未覆盖/未验证边界（残余）**：不做真实二维/三维投影、遮挡、剖面线、尺寸/公差/标注合成，不生成工作图/图纸；不实现 v0.53+ 零件库/装配求解/自动标注/BOM；不写盘（报告/IR 文件由调用方负责），不转换 draw-plan，不做 AutoCAD/worker 真机验证；不评估千级实例的长时间性能（仅做合理批量确定性自测）；不对恶意 Proxy/非 JSON 形输入做安全隔离保证（getter 抛错已兜底为结构化失败）。
