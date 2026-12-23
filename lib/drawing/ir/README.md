# 二维 Drawing IR v1（`drawing-ir/1`）与确定性输出适配

本目录是 v0.52.0-09 切片的纯函数层：**二维 Drawing IR 的冻结数据模型、校验、确定性 `draw-plan` 转换与规范 JSON 序列化**。它是随后 `cad_project compile` 宿主接线（由 -12 负责）与真机写入之间的数据合同；不包含 AutoCAD 调用、图纸写入、报告/信封、BOM 自动生成或任何 UI。

- 纯 ESM、零第三方依赖（只复用 `lib/drawing` 既有纯函数与 Node 内置 `Buffer`）、不读盘、不联网、不启动 AutoCAD/worker、不写盘。
- 本 README 只描述本目录已实现并被 `scripts/test-drawing-ir.mjs` 纯函数验证的行为；**不宣称真机已验证、不宣称 40 工具或 `cad_project` 已接入、不宣称 -12/W0 或整版收口**。
- 本 IR 是 v0.52 的 2D 底座子集，不是“完整工作图”：自动标注/序号/BOM/技术要求生成、投影、剖面线自动生成等仍归后续版本。

```js
import {
  IR_SCHEMA_ID, IR_SPEC_VERSION, IR_UNITS, IR_ELEMENT_TYPES, IR_SYMBOL_KINDS, IR_LIMITS,
  createIRElement, createIR, validateIR, convertToDrawPlan, serializeIR, serializeDrawPlan,
} from './lib/drawing/ir/index.js'
```

## 1. 公开 API（稳定导出，名称不得改）

| 导出 | 语义 |
|---|---|
| `IR_SCHEMA_ID` | `"drawing-ir/1"` |
| `IR_SPEC_VERSION` | `"1.0"` |
| `IR_UNITS` | `"mm"` |
| `IR_ELEMENT_TYPES` | 深冻结 10 类：`line`、`arc`、`circle`、`polyline`、`hatch`、`text`、`mtext`、`dimension`、`symbol`、`table` |
| `IR_SYMBOL_KINDS` | 深冻结 `["roughness","datum","balloon"]` |
| `IR_LIMITS` | 深冻结 `{ elements:5000, cadDrawEntities:5000, entitiesPerBatch:1000, batches:5, artifactBytes:16777216 }` |
| `createIRElement(type, fields)` | 纯构造辅助：返回 `{ type, ...fields }` 的深拷贝；不补默认值、不校验、不改写几何（未知 `type` 可用来制造反例）。`fields` 自带 `type` 时按对象展开语义覆盖。 |
| `createIR(elements, options?)` | 纯构造器：`elements` 为数组；`options.annotations` 缺省（或 `undefined`）为 `[]`；返回 `{ schema, specVersion, units, elements, annotations }`，`elements`/`annotations` 都是深拷贝。不补 ID/坐标/样式/布局，不校验。 |
| `validateIR(ir)` | 纯校验。返回 `{ ok, errorCount, errors }`，`ok === (errors.length === 0)`；`errors` 全量、已按 ADR-0520-04 §8.2 排序去重，每条五字段 `{ code, path, objectId?, message, hint }`。根不是对象也不抛异常，返回 `INVALID_FIELD_TYPE @ ""`。不改入参。 |
| `convertToDrawPlan(ir)` | 先 `validateIR`，再确定性转换。成功 `{ ok:true, errorCount:0, errors:[], counts, plan }`；失败 `{ ok:false, errorCount, errors }`，**绝不带 `plan`/`counts`/部分批次**。额外失败关闭：validateIR 通过但含不可规范序列化的非 JSON 值（如可选字段自有 `undefined`）→ 单条 `INVALID_FIELD_TYPE @ ""`；合法有限输入经变换/换算溢出为非有限数 → 每个溢出元素 1 条 `INVALID_FIELD_VALUE @ /elements/<i>`（objectId=owner）。 |
| `serializeIR(ir)` | 先 `validateIR`，再输出规范紧凑 JSON。成功 `{ ok:true, json, byteLength }`；校验失败 `{ ok:false, errorCount, errors }`（与校验错误相同）；UTF-8 字节数 > 16,777,216 时恰 1 条 `INVALID_FIELD_VALUE @ /elements`（无 `json`）。 |
| `serializeDrawPlan(plan)` | 输入 `convertToDrawPlan(...).plan` 形态的纯数据对象，规范紧凑 JSON 化并检查 UTF-8 ≤ 16,777,216 B。成功 `{ ok:true, json, byteLength }`；超限返回恰 1 条 `INVALID_FIELD_VALUE @ /elements` 且无 `json`；非对象（`null`/数组/标量）返回 `INVALID_FIELD_TYPE @ ""`。另：递归扫描对象/数组，遇 `NaN`/`±Infinity` → 单条 `INVALID_FIELD_VALUE @ ""` 且无 `json`（`-0` 合法，规范化为 0）；对象含 `undefined`/函数/symbol/bigint 等非 JSON 值 → 单条 `INVALID_FIELD_TYPE @ ""`。因此 `ok:true` 的 `json` 必可 `JSON.parse`。不重新校验计划结构、不写盘。 |

辅助导出不提供；内部模块（`validate.js`、`plan.js`、`serialize.js` 等）可被同包代码直接 import，但不属于稳定 API。

所有函数都是纯函数：不修改入参（可用深冻结输入验证），重复调用/不同进程调用产出字节一致；不读任何证据/夹具目录。

### 规范 JSON 与字节配额

- 规范紧凑 JSON 复用 ADR-0520-04 §6 的 `canonicalStringify`：对象键按 UTF-16 码元升序输出，有限数用 ECMAScript 最短表示、`-0 → 0`，数组保序，无多余空白。
- `byteLength` 是 JSON 文本的 **UTF-8 字节数**（中文按多字节计），不是 UTF-16 字符数。
- 配额是**闭区间上限**：`byteLength <= 16,777,216` 成功，`>` 失败。`ir.json` 与 `draw-plan.json` 各自独立受 16 MiB 限制；`convertToDrawPlan` 会在产出前同时检查 IR 规范 JSON 与计划规范 JSON 的字节数。

## 2. IR 文档模型

### 2.1 顶层（封闭，恰 5 字段且全部必填）

```json
{
  "schema": "drawing-ir/1",
  "specVersion": "1.0",
  "units": "mm",
  "elements": [],
  "annotations": []
}
```

| 情况 | 结果 |
|---|---|
| 缺字段 / `null` | `DRAWING_DATA_INCOMPLETE @ /<字段>` |
| 类型错 | `INVALID_FIELD_TYPE @ /<字段>` |
| `schema` 非 `"drawing-ir/1"` | `UNSUPPORTED_SCHEMA_VERSION @ /schema` |
| `specVersion` 非 `"1.0"` | `UNSUPPORTED_SPEC_VERSION @ /specVersion` |
| `units` 非 `"mm"` | `INVALID_UNIT @ /units` |
| 未知根字段 | `UNKNOWN_FIELD @ /<键>`（无 objectId） |
| `elements` 非数组 | `INVALID_FIELD_TYPE @ /elements` |
| `elements.length > 5000` | **只报 1 条** `INVALID_FIELD_VALUE @ /elements`（无 objectId），不继续逐个元素检查 |
| `annotations` 非数组 | `INVALID_FIELD_TYPE @ /annotations` |

- `elements: []` 是合法空 IR：`0` 元素、`0` 实体、`0` 批，**不生成空批**。
- `annotations` 没有独立数量上限（只受 16 MiB 产物约束）；不要套用 DrawingProject 的 2,000 条上限。
- 根不是对象（`null`/数组/标量）→ 仅 1 条 `INVALID_FIELD_TYPE @ ""`。

### 2.2 公共信封（每个 `elements[i]` 封闭，以下全部必填）

```json
{
  "id": "ir:line-1",
  "type": "line",
  "owner": "view:front",
  "transform": { "translate": [0, 0], "rotationDeg": 0, "scale": 1 },
  "layout": "Model",
  "layer": "OUTLINE",
  "linetype": "Continuous",
  "lineweight": 25,
  "color": 256
}
```

| 字段 | 规则 |
|---|---|
| `id` | 字符串，匹配 `^ir:[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$`，总长 ≤128；全 `elements` 唯一。缺失/`null` → `DRAWING_DATA_INCOMPLETE`；类型错 → `INVALID_FIELD_TYPE`；格式错 → `INVALID_ID`；重复项及之后 → `DUPLICATE_ID`（都在 `/elements/<i>/id`，**不带 objectId**）。 |
| `type` | 10 类枚举。缺失/`null` → `DRAWING_DATA_INCOMPLETE`；非字符串 → `INVALID_FIELD_TYPE`；是字符串但不在枚举 → **只报 1 条** `UNSUPPORTED_IR_ELEMENT @ /elements/<i>/type`（objectId 仅取决于 owner 是否合法：owner 合法时带 `objectId:owner`，**即使 id 非法**；只有 owner 非法时才省略），并跳过该元素公共信封与专属字段等后续检查。`id`/`owner` 在 `type` 之前独立校验：它们自身若非法，其各自错误仍会先报出（`id`/`owner` 错误不带 objectId）。不再追加信封/专属字段错误。 |
| `owner` | 必填字符串，`^(part\|inst\|view\|ann\|sheet):<slug>$`（slug 同 `^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$`），总长 ≤64。格式/长度错 → `INVALID_REFERENCE`；`ann:` 必须在同文档 `annotations` 中声明同 `id`，否则 `DANGLING_REFERENCE`；`part:`/`inst:`/`view:`/`sheet:` 在独立 IR 中只校验格式（没有项目对象表可判存在）。错误路径 `/elements/<i>/owner`，不带 objectId。 |
| `transform` | 封闭恰 3 字段：`translate:[tx,ty]`（两个有限数，mm）、`rotationDeg`（有限数，度，逆时针正）、`scale`（有限数且 `>0`）。映射 `p' = translate + scale · R(rotationDeg) · p`。 |
| `layout` | 必填、非空、无首尾空白、≤255、无控制字符（C0/DEL/C1）。大小写不敏感等于 `model` 时只接受精确 `"Model"`：`"model"`/`"MODEL"`/`"Model "` 都是 `INVALID_FIELD_VALUE`。其余字符串是纸空间布局名。 |
| `layer` | 必填字符串；去首尾空白后非空、≤255、无控制字符；**原样**传给输出（不 trim、不截断、不替换；`"  L  "` 仍是 `"  L  "`）。 |
| `linetype` | 必填字符串；去空白后非空、≤255、无控制字符。 |
| `lineweight` | 必填整数，与现有 `cad_draw` 相同枚举：`-3,-2,-1,0,5,9,13,15,18,20,25,30,35,40,50,53,60,70,80,90,100,106,120,140,158,200,211`。 |
| `color` | 必填整数 0–256（ACI，256=ByLayer）。 |

公共规则：

- 所有对象/子对象**封闭**；未知键（包括 `JSON.parse` 产生的自有 `"__proto__"`）→ `UNKNOWN_FIELD @ <该键路径>`。校验不写任意外来键到普通对象，不污染 `Object.prototype`。
- 必填字段缺失/`null`/`undefined` → `DRAWING_DATA_INCOMPLETE`；**真正可选**字段显式 `null` → `INVALID_FIELD_TYPE`。
- 类型错 → `INVALID_FIELD_TYPE`；类型正确但值域/格式错、非有限数（`NaN`/`±Infinity`）→ `INVALID_FIELD_VALUE`（不转 `null`）。
- 点一律是恰 2 个分量的有限数数组（`[x,y]`）；分量类型错 → `INVALID_FIELD_TYPE`；非有限数 → `INVALID_FIELD_VALUE`（定位到具体分量路径）。
- **objectId 归属**：对已通过 `owner` 校验的元素，除 `id`/`owner` 外的字段错误带 `objectId: owner`；`id`/`owner` 自身的错误、整个元素非对象、数组级与配额错误不带 objectId。owner 未通过时，该元素其它字段错误也不带 objectId。

### 2.3 角度/几何输出归一

- `arc`：中心点变换、半径 `×scale`；起始/结束角加上 `rotationDeg` 后按单位归一：`deg → [0,360)`，`rad → [0,2π)`；`-0 → 0`；`angleUnit` 原样保留（`"deg"` 或 `"rad"`）。
- `text` / `mtext` / `dimension(kind:"linear")` 的 raw `rotation`：有效角 `eff = normalizeDegrees((IR rotation ?? 0) + transform.rotationDeg)`。
  - 显式给出 IR `rotation` → 总是输出 raw `rotation: eff`（即使 `eff === 0`）。
  - 未给 IR `rotation` 但 `eff !== 0` → **必须**输出 raw `rotation: eff`（避免丢失 `transform.rotationDeg`）。
  - 未给 IR `rotation` 且 `eff === 0` → 省略 raw `rotation`（worker 默认 0）。
- `mtext.height` 是可选的：只有显式给出时才输出 `height × scale`；未给时 raw 不写 `height`，沿用图纸默认文字高度（不猜测、不补值）。
- `hatch`：`scale_out = scale × transform.scale`；`angle_out = normalizeDegrees(angle + rotationDeg)`；`color` 0–256 原样传。
- `symbol` 的文字 **始终水平**：raw `text` 的 `rotation` 恒为 `0`（位置仍随 transform 旋转/缩放/平移）；高度 `h × transform.scale`。
- 90° 整数倍旋转使用精确三角函数值（与公式数学等价，避免 `6.1e-17` 噪声）；其它角度用 `Math.cos/sin`。
- **数值溢出 fail-closed**：`transform` 与各类 `×scale` / 角度归一 / `translate + scale·R·p` 等计算可能把合法有限输入放大成非有限数（例如 `circle.radius:1e200` + `transform.scale:1e308` → raw `radius = Infinity`）。`convertToDrawPlan` 在展开阶段检查每个元素新产生的**全部** raw / worker args 数值（点变换、radius/width/height/leaderLength×scale、hatch scale/angle、text/mtext/linear-dim rotation、table insertion 等）：出现任何 `NaN`/`±Infinity` 时该元素记 1 条 `INVALID_FIELD_VALUE @ /elements/<i>`（objectId=owner），收集全部溢出元素并按 §8.2 排序后失败；**不产出** `plan`/`counts`/批次。输入 IR 本身仍可通过 `validateIR` 并（对有限数）可被 `serializeIR` 序列化；溢出只发生在输出变换。
- **`serializeDrawPlan` 非有限数防御**：对入参递归对象/数组扫描，遇 `NaN`/`±Infinity` → 单条 `INVALID_FIELD_VALUE @ ""`（无 objectId、无 `json`）；`-0` 仍合法（规范化为 0）；`undefined`/函数/symbol/bigint 等非 JSON 值维持 `INVALID_FIELD_TYPE @ ""`。因此 `serializeDrawPlan` 与 `serializeIR` 的 `ok:true` `json` 必可 `JSON.parse`（不会出现 `@nonfinite:*` 非 JSON 标记）。

## 3. 10 类元素字段与输出映射

除公共信封外，每类只允许下表专属字段（封闭）。输出 raw 实体都是现有 `cad_draw` 输入字段（`type` + 几何 + `layer`/`linetype`/`lineweight`/`color` 四字段），**不含** `id`/`owner`/`layout`/`transform` 等 IR 元字段；布局在步骤层与 `args.layout`。

| IR `type` | 专属字段（`?` 可选） | raw / 步骤输出 | `entities[].native` |
|---|---|---|---|
| `line` | `start`、`end`（点） | raw `{type:"line",start,end}`（两点经 transform） | `line` |
| `circle` | `center`（点）、`radius>0` | raw `{type:"circle",center,radius×scale}` | `circle` |
| `arc` | `center`、`radius>0`、`startAngle`、`endAngle`、`angleUnit:"deg"\|"rad"` | raw `{type:"arc",center,radius×scale,startAngle,endAngle,angleUnit}`（角度按 §2.3） | `arc` |
| `polyline` | `points`（≥2 个有限点）、`closed:boolean`、`width?`（有限且 ≥0） | raw `{type:"polyline",points:变换后,closed,width?×scale}` | `polyline` |
| `text` | `text`（非空非纯空白单行、无控制字符）、`position`、`height>0`、`rotation?`、`style?`（非空）、`align?:"left"\|"center"\|"right"\|"middle"` | raw `{type:"text",text,position,height×scale,rotation?,style?,align?}`；`rotation` 按 §2.3；raw 键仍叫 `style` | `text` |
| `mtext` | `text`（非空非纯空白；允许 `\n`/`\r`/`\t`，禁 NUL 等其它控制字符）、`position`、`width>0`、`height?>0`、`rotation?`、`style?` | raw `{type:"mtext",text,position,width×scale,height?×scale,rotation?,style?}` | `mtext` |
| `hatch` | `boundary`（1–500 条闭合环，每条 ≥3 个有限点）、`pattern`（非空无控制字符）、`solid:boolean`、`scale>0`、`angle`（有限数，度） | 每条环先出 1 个 raw `{type:"polyline",points:变换后,closed:true}`；随后 1 个 `cad_hatch` 步骤（见 §5） | 边界 `polyline` ×N + `HATCH` |
| `dimension` | `kind` + 按 kind 的字段（见下）、`dimStyle?`（非空） | raw `{type:"dim",kind,点/rotation/leaderLength?,dimStyle?}`，交给现有 worker 创建原生 DIMENSION | `DIMENSION` |
| `symbol` | `kind:"roughness"\|"datum"\|"balloon"`、`label`（非空非纯空白单行、无控制字符、≤256）、`height>0` | 恰 2 个 raw：几何标记 + 文字标签（见 §4） | `polyline`/`circle` + `text` |
| `table` | `columns`（非空数组、每项非空字符串、≤256 列）、`rows`（数组，可为 `[]`；每行长度 === `columns.length`；单元格仅字符串或有限数）、`rowHeight>0`、`columnWidths`（等长、每项有限且 `>0`）、`style?`（非空） | 仅 `layout==="Model"` 时 1 个 `cad_bom_table` 步骤（见 §5）；否则适配失败 | `TABLE` |

### 3.1 `dimension` 的 kind 分支

| `kind` | 点字段（全部必填，均变换） | 可选字段 |
|---|---|---|
| `aligned` | `p1`、`p2`、`textPosition` | `dimStyle` |
| `linear` | `p1`、`p2`、`dimLinePoint` | `rotation`（度，`+rotationDeg` 归一，按 §2.3 输出）、`dimStyle` |
| `radial` | `center`、`chordPoint` | `leaderLength`（有限且 ≥0，输出 `×scale`）、`dimStyle` |
| `diametric` | `chordPoint`、`farChordPoint` | `leaderLength`（同上）、`dimStyle` |
| `angular` | `vertex`、`p1`、`p2`、`textPosition` | `dimStyle` |
| `arc` | `center`、`p1`、`p2`、`textPosition` | `dimStyle` |

- `kind` 缺失 → `DRAWING_DATA_INCOMPLETE @ .../kind`；非字符串 → `INVALID_FIELD_TYPE`；未知字符串 → `INVALID_FIELD_VALUE @ .../kind`。
- 本 kind 不允许、但属于 dimension 字段并集的键 → `FIELD_NOT_ALLOWED @ /elements/<i>/<key>`（**键存在即触发，含 `null`，只报这一条**）；并集之外的键 → `UNKNOWN_FIELD`。
- `kind` 缺失/非法时跳过分支检查（不报 `FIELD_NOT_ALLOWED`/缺项），只报 kind 自身错误（并集之外的键仍按封闭规则报 `UNKNOWN_FIELD`）。
- dimension 只生成 raw `dim`，**绝不**用 `text`/`line`/`polyline` 冒充原生 DIMENSION。

### 3.2 `hatch` 的 solid/pattern 与输出限制

- `solid === true` 要求 `pattern === "SOLID"`（规范大写）；`solid === false` 拒绝 `pattern` 去空白后大写等于 `"SOLID"`（AutoCAD 图案名大小写不敏感，`"solid"`/`"Solid"`/`" solid "` 同样会落成实心填充）。不一致时 `INVALID_FIELD_VALUE @ /elements/<i>/pattern`。
- 样式限制（**合法 IR，但在输出适配阶段失败**）：`linetype` 必须 `"ByLayer"`、`lineweight` 必须 `-1`，否则 `UNSUPPORTED_OUTPUT_FORM @ /elements/<i>/linetype|lineweight`（objectId=owner）；不得静默忽略样式。`color` 0–256 原样传（256=ByLayer 原样传）。
- 禁止用 `solid` 四边形、TEXT 或线段冒充 HATCH；边界实体只是 `closed:true` 的 raw polyline，随后必须发 `cad_hatch` 指令。

### 3.3 `table` 的输出限制

- IR 校验合法但输出只允许 `layout === "Model"`；其它布局 → `UNSUPPORTED_OUTPUT_FORM @ /elements/<i>`（objectId=owner，**不得改到模型空间、不得拍平成 TEXT/LINE、不得跳过**）。
- 仅平移可等价表达：`normalizeDegrees(rotationDeg) !== 0` 或 `scale !== 1` → `UNSUPPORTED_OUTPUT_FORM @ /elements/<i>/transform`（两条件同时成立也只报一条）。
- 样式必须 `linetype === "ByLayer"`、`lineweight === -1`、`color === 256`；否则 `UNSUPPORTED_OUTPUT_FORM` 于对应字段 `/linetype`、`/lineweight`、`/color`。
- 全部 `UNSUPPORTED_OUTPUT_FORM` 在一次转换中**收集齐全**后排序返回；只要有错就失败且无 `plan`/`counts`。
- 模型空间表的 `columns` → 表头行、`rows` → 数据行（全部字符串化），`transform.translate` → `insertion`，IR `style` → worker `style`；行/列内容与顺序不截断、不丢行、不改写。

## 4. `symbol`：三种双实体规范公式

`symbol` 恒展开为 **2 个 raw `cad_draw` 实体**（先生成几何标记，再生成文字标签），两者带相同公共样式四字段、同一 `layout`、同一 `owner`；`height` 记为 `h`，局部坐标原点为符号基准，先按局部公式构造，再施加 `transform`（点的 scale/rotation/translate）。

### 4.1 `datum`

- 几何：闭合 3 点 `polyline`，局部顶点 `[[0,0], [-h/√3, h], [h/√3, h]]`（`closed:true`）。
- 文字：`label`，局部位置 `[0, 1.5h]`，`height:h`，`align:"center"`，`rotation:0`。
- raw 输出：`polyline → text`。

例：`h=6`，identity transform：

```json
{ "kind": "datum", "label": "A", "height": 6 }
```
⇒ polyline 顶点 `[[0,0],[-3.464101615,6],[3.464101615,6]]`、`closed:true`；text 位置 `[0,9]`、高度 `6`、`align:"center"`、`rotation:0`。

### 4.2 `roughness`

- 令 `H = 1.4h`。
- 几何：不闭合 3 点 `polyline`，局部顶点
  `[[-0.25H, 0.4330127H], [0, 0], [0.5H, 0.8660254H]]`（`closed:false`）。
- 文字：`label`，局部位置 `[0.56H, 0.8660254H + 0.3h]`，`height:h`，`align:"left"`，`rotation:0`。
- raw 输出：`polyline → text`。

例：`h=5`（`H=7`），identity transform：

```json
{ "kind": "roughness", "label": "Ra 1.6", "height": 5 }
```
⇒ polyline 顶点 `[[-1.75,3.0310889],[0,0],[3.5,6.0621778]]`、`closed:false`；text 位置 `[3.92,7.5621778]`、高度 `5`、`align:"left"`、`rotation:0`。

### 4.3 `balloon`

- 几何：`circle`，局部中心 `[0,0]`、局部半径 `0.75h`（中心变换、半径 `×scale`）。
- 文字：`label`，局部位置 `[0,0]`，`height:h`，`align:"middle"`，`rotation:0`。
- raw 输出：`circle → text`。

例：`h=4`，identity transform：

```json
{ "kind": "balloon", "label": "12", "height": 4 }
```
⇒ circle 中心 `[0,0]`、半径 `3`；text 位置 `[0,0]`、高度 `4`、`align:"middle"`、`rotation:0`。

带变换例（`rotationDeg:90, scale:2, translate:[100,50]`，`h=4`）：balloon circle 中心 `[100,50]`、半径 `6`；text 位置 `[100,50]`、高度 `8`、`rotation:0`（文字保持水平）。

### 4.4 规范示例（完整 IR 元素）

```json
{
  "id": "ir:sym-rough-1",
  "type": "symbol",
  "owner": "view:front",
  "transform": { "translate": [0, 0], "rotationDeg": 0, "scale": 1 },
  "layout": "Model",
  "layer": "SYMBOL",
  "linetype": "Continuous",
  "lineweight": 25,
  "color": 256,
  "kind": "roughness",
  "label": "Ra 1.6",
  "height": 5
}
```

该元素 `entityCount === 2`，`native` 依次为 `polyline`、`text`。多实体展开计入冻结实体配额：4,998 个单实体 `polyline` + 1 个 `symbol` → 4,999 元素、5,000 实体、5 批；4,999 个单实体 + 1 个 `symbol` → 5,000 元素但 5,001 实体，转换在分批前以 `INVALID_FIELD_VALUE @ /elements` 拒绝。

> 这是 v0.52 冻结的双实体简化符号子集，不宣称完整 GB 符号库；但它是真实 raw 实体（可读回、计数恰为 2），不是占位或图片。

## 5. 确定性输出计划 `draw-plan`（`cad-draw-plan/1`）

### 5.1 形态

下面是一个“1 个 2 环 `hatch` 元素”的完整结构示意（`/* … */` 为说明性省略，实际是严格 JSON；真实 raw 实体内容按 §3/§5.3 生成）：

```jsonc
{
  "schema": "cad-draw-plan/1",
  "specVersion": "1.0",
  "units": "mm",
  "counts": { "irElements": 1, "cadDrawEntities": 3, "drawBatches": 1 },
  "batches": [
    {
      "index": 0,
      "entityCount": 3,
      "steps": [
        {
          "kind": "cad_draw", "tool": "cad_draw", "op": "draw", "layout": "Model",
          "entityIndices": [0, 1],
          "args": { "entities": [ /* 2 个闭合边界 raw polyline（closed:true，已变换） */ ], "layout": "Model" }
        },
        {
          "kind": "cad_hatch", "tool": "cad_hatch", "op": "hatch", "layout": "Model",
          "entityIndices": [2],
          "args": {
            "boundary": ["$ref:0", "$ref:1"],
            "layout": "Model", "pattern": "ANSI31", "solid": false,
            "scale": 1, "angle": 0, "layer": "HATCH", "color": 5
          }
        }
      ]
    }
  ],
  "mapping": [
    { "elementId": "ir:hatch-1", "type": "hatch", "owner": "view:front", "entityCount": 3, "entityIndices": [0, 1, 2] }
  ],
  "entities": [
    { "entityIndex": 0, "elementId": "ir:hatch-1", "owner": "view:front", "native": "polyline" },
    { "entityIndex": 1, "elementId": "ir:hatch-1", "owner": "view:front", "native": "polyline" },
    { "entityIndex": 2, "elementId": "ir:hatch-1", "owner": "view:front", "native": "HATCH" }
  ]
}
```

`mapping` 与 `entities` 必须与 IR 元素及全局实体流一一对应、完整覆盖；`entityIndices` 也必须与全局流一致（不是上面这样的截取）。

### 5.2 计数与展开

- 展开按 `elements` 输入顺序，`k_i`：`line`/`arc`/`circle`/`polyline`/`text`/`mtext`/`dimension`/`table` 各 `1`；`symbol` **恒为 2**；`hatch = 1 + boundary.length`（每条边界 1 个闭合 polyline raw 实体 + 1 个 HATCH 指令；按 boundary 给定顺序先生成所有边界、后发 HATCH）。
- `N_ir = elements.length ≤ 5000`；`N_entities = Σk_i ≤ 5000`。展开后 `N_entities > 5000` → 只返回 1 条 `INVALID_FIELD_VALUE @ /elements`（无 objectId），无 plan/部分批次。
- `drawBatches = ceil(N_entities / 1000)`，范围 0–5；空 IR 为 0 批。批次是**展开后连续实体流**按每 1,000 个切分：第 `b` 批含全局 `entityIndex ∈ [b*1000, min((b+1)*1000, N_entities)-1]`，非空、≤1000、不重不漏。**不按 IR 元素数分批**；允许同一多实体元素的展开项跨批（例如第 1000/1001 号实体属于同一 `symbol`）。
- `mapping` 与 `elements` 一一对应同序：`{ elementId, type, owner, entityCount, entityIndices }`，`entityCount === entityIndices.length === k_i`。
- `entities` 与展开实体流同序：`{ entityIndex, elementId, owner, native }`；`native` ∈ `line|arc|circle|polyline|text|mtext|DIMENSION|HATCH|TABLE`。`dimension → DIMENSION`（raw 是 `dim`）；`hatch` 的边界实体 native 为 `polyline`，HATCH 指令自身为 `HATCH`；`table → TABLE`；`symbol → polyline/circle + text`（分别记录各自 raw 实体类型）。
- **数值溢出**：展开阶段对每个元素新产生的全部 raw/args 数值做有限性检查；任一元素出现 `NaN`/`±Infinity` → 该元素 1 条 `INVALID_FIELD_VALUE @ /elements/<i>`（objectId=owner），收集全部溢出元素后排序失败，无 plan/counts/batches（§2.3）。成功的 `plan` 内所有数值均为有限数。

### 5.3 三种步骤

| 步骤 `kind` | `tool` / `op` | `args` | 说明 |
|---|---|---|---|
| `cad_draw` | `cad_draw` / `draw` | `{ entities:[raw...], layout }` | 每批内把连续同 `layout` 的 raw 实体合并为一个步骤；`entityIndices.length === args.entities.length`；`layout` 同时出现在步骤层与 `args.layout`。不跨 `cad_hatch`/`cad_bom_table` 步骤、批次或不同 `layout` 合并。 |
| `cad_hatch` | `cad_hatch` / `hatch` | `{ boundary, layout, pattern, solid, scale, angle, layer, color }` | `entityIndices` 仅含该 HATCH 指令自身索引（1 个）；`boundary` 是该 hatch 各边界实体的 `"$ref:<entityIndex>"` 数组（按 boundary 给定顺序）；无 `point` 字段。 |
| `cad_bom_table` | `cad_bom` / `bom_table` | `{ rows, insertion, rowHeight, columnWidths, layer, style? }` | 仅 `layout === "Model"`；`entityIndices` 仅该 TABLE 自身索引（1 个）；步骤层 `layout:"Model"`。`rows = [columns, ...rows]`（全部单元格 `String(cell)`）；`insertion = transform.translate`；`style` 仅当 IR 给了才出现。 |

步骤的 `args` 均为现有工具/worker 输入字段，不新增业务 op；不调用 `cad_draw` 伪装 TABLE，不用 TEXT/LINE 伪装 DIMENSION/HATCH/TABLE。

### 5.4 `$ref:<entityIndex>` 句柄解析（执行器契约）

计划本身**不含伪造句柄**；`cad_hatch.args.boundary` 里的每一项是字符串 `"$ref:<n>"`，`<n>` 是该 hatch 边界实体在全局实体流中的 `entityIndex`（与 `mapping`/`entities` 一致，不是批次内下标，也不是 IR 元素下标）。

执行器（-12 及之后的执行层）按批顺序执行步骤并维护全局 `entityIndex → 已创建句柄` 表：

1. 执行 `cad_draw` 步骤时，`args.entities[k]` 的全局索引是 `entityIndices[k]`；现有 `cad_draw` 返回的 `created[k].handle` 填入该表。
2. 执行 `cad_hatch` 步骤时，把 `args.boundary` 中的每个 `"$ref:<n>"` 替换为表中索引 `n` 的句柄字符串；替换后的数组即现有 worker `hatch` 的合法 `boundary` 输入（`point` 不传）。
3. `boundary` 引用的索引必然小于 HATCH 自身的 `entityIndex`，且属于同一 hatch 元素先产出的边界 polyline；边界实体与 HATCH 指令可能落在相邻两批（展开连续流切分），只要按批顺序执行，句柄在 HATCH 执行前已存在。
4. `entityIndices` 用于把步骤结果/错误定位回 `mapping`/`entities`。

执行计划不做任何隐式重排、补实体、改布局或跳过样式。

## 6. `annotations[]`：与 ADR-0520-04 §7.8 同一标注兼容面

`annotations` 每项是与 DrawingProject v1 `annotations` 的**逐字段同形副本**：`{ id, kind, viewRef?, targetRefs?, payload }`；7 类 `kind`：`dimension`、`roughness`、`datum`、`tolerance`、`balloon`、`note`、`table`，各 payload 字段、占位词（`TBD`/`todo`/`待定`/`待补`/`自动`/`按常规`/`常用`/`你定`，trim 后 ASCII 不区分大小写）、空串/空白、类型、值域、重复规则全部沿用 ADR-0520-04 §7.8；**不得改名/删除/改义**（后续版本只能在 IR 层归一/补样式或经 specVersion 次版本加法扩展）。

与项目校验的差异（仅因 IR 是独立文档）：

- **不判 `viewRef`/`targetRefs` 目标是否存在**（没有项目对象表）：只判必填、类型、占位、重复与格式。`viewRef` 格式须为 `view:<slug>` 且 ≤64；`targetRefs` 元素须为 `part:`/`inst:`/`view:` 加 slug 且 ≤64；格式/长度错 → `INVALID_REFERENCE`（`ann:`/`sheet:` 等前缀在 targetRefs 中同样属于格式错）。格式合法但未在本文档声明的目标**不算错**。
- **没有独立数量上限**（ADR-04 的 2,000 条上限不适用于 IR；只受 16 MiB 产物约束）。
- `annotations[i].id` 必须为 `ann:<slug>`（≤64）且全 `annotations` 唯一。**`id` 自身错误与重复项错误不带 `objectId`**（IR 层固定约定）；其余子树错误只要 `id` 格式合法就带 `objectId:<ann id>`（即使该 id 重复）。
- 错误路径以 `/annotations/<i>` 开头；`objectId` 规则同上。`owner:"ann:<id>"` 的元素回溯同文档 `annotations[].id`：`ann:` 未在同文档声明 → `DANGLING_REFERENCE @ /elements/<i>/owner`（不带 objectId）；格式错 → `INVALID_REFERENCE`。

7 类 payload 摘要（完整语义同 ADR-0520-04 §7.8）：

| `kind` | 必填/可选 payload 字段（封闭） |
|---|---|
| `dimension` | 必填 `dimensionType`（`linear`/`aligned`/`angular`/`radial`/`diameter`/`arcLength`）、`value`（有限且 `>0`）；可选 `tolerance:{upper,lower}`（都必填数值且 `lower ≤ upper`，否则 `INVALID_FIELD_VALUE @ .../tolerance/lower`）。 |
| `roughness` | 必填 `value`（非空非占位字符串，如 `"Ra 1.6"`）。 |
| `datum` | 必填 `label`（`^[A-Z]{1,2}$`，否则 `INVALID_FIELD_VALUE`）。 |
| `tolerance` | 必填 `characteristic`（12 个英文特征名之一）、`value`（非空非占位字符串）、`datums`（数组，可为 `[]`；≤3；元素字符串、非占位、不重复、`^[A-Z]{1,2}$`）。 |
| `balloon` | 必填 `itemNumber`（整数 ≥1）。 |
| `note` | 必填 `text`（非空非占位字符串）；`viewRef`/`targetRefs` 可选。 |
| `table` | 必填 `tableKind`（`parameter`/`bom`/`custom`）、`columns`（非空字符串数组，每项非空非占位）、`rows`（数组，每行长度 === `columns.length`；单元格字符串非空非占位或有限数值）。`viewRef`/`targetRefs` 可选。 |

- 5 类几何标注（`dimension`/`roughness`/`datum`/`tolerance`/`balloon`）必须绑定 `viewRef` 与非空 `targetRefs`；`note`/`table` 省略二者合法，若给出 `targetRefs` 则必须是非空数组（空数组 → `INVALID_FIELD_VALUE`），显式 `null` → `INVALID_FIELD_TYPE`。
- 校验与转换不修改 `annotations` 数组；`serializeIR` 的 JSON 往返后 `annotations` 逐字段一致。`draw-plan` 不携带 annotations 载荷（兼容面只存在于 IR 文档中，供后续版本消费）。

## 7. 错误、配额与失败关闭

### 7.1 错误对象

`validateIR` / `convertToDrawPlan` / `serializeIR` / `serializeDrawPlan` 的错误均为五字段 `{ code, path, objectId?, message, hint }`：`message` 以 `[code] ` 开头，`hint` 必现且非空，`objectId` 仅在归属规则成立时出现（否则省略，不是 `null`/空串）。`errors` 已按 ADR-0520-04 §8.2 排序（JSON Pointer 段序：规范非负整数段按数值在前、其余 UTF-16；同路径再按 `code` → `objectId` → `message` → `hint`）并按五字段完全一致去重；不截断（失败摘要的前 5 条裁剪属于 -12 宿主信封，不在本目录）。

用到的错误码（均在 ADR-0520-04 冻结 31 码内，不新增同义码）：

| 码 | 本 IR 的触发 |
|---|---|
| `DRAWING_DATA_INCOMPLETE` | 必填缺失/`null`/`undefined`（含必填数组与条件必填字段）。 |
| `INVALID_FIELD_TYPE` | JSON 类型不符；可选字段显式 `null`；非对象根/元素/计划（`path:""` 或 `/elements/<i>`）；validateIR 通过但输入含不可规范序列化的非 JSON 值（`convertToDrawPlan`/`serializeIR`）或 `serializeDrawPlan` 入参含非 JSON 值 → 单条 `@ ""`、无 objectId。 |
| `INVALID_FIELD_VALUE` | 枚举外、越界、非整数、≤0、非有限数、格式（layout、文本、label 等）、solid-pattern 冲突、尺寸/表格/填充结构与值域；**聚合配额**（元素数/实体数/产物字节数）也复用本码，位于 `/elements`、无 objectId；**输出变换/换算数值溢出**（`convertToDrawPlan`，每个溢出元素 1 条 `@ /elements/<i>`、objectId=owner）；`serializeDrawPlan` 入参含 `NaN`/`±Infinity` → 单条 `@ ""`、无 objectId。 |
| `INVALID_UNIT` | 根 `units !== "mm"`。 |
| `UNSUPPORTED_SCHEMA_VERSION` / `UNSUPPORTED_SPEC_VERSION` | 根版本字段为字符串但不匹配。 |
| `INVALID_ID` | `id` 不符合 `ir:<slug>`/长度；annotation `id` 不符合 `ann:<slug>`/≤64。 |
| `DUPLICATE_ID` | 合法 ID 第 2 次及以后出现（IR 元素与 annotations 都不带 objectId）。 |
| `UNKNOWN_FIELD` | 封闭对象出现未定义键（含自有 `"__proto__"`）。 |
| `FIELD_NOT_ALLOWED` | `dimension` 出现并集内但不属于当前 `kind` 的字段（键存在含 `null` 即触发，只报这一条）。 |
| `INVALID_REFERENCE` | `owner` 格式/长度错；annotation `viewRef`/`targetRefs` 元素格式/长度错。 |
| `DANGLING_REFERENCE` | `owner:"ann:<id>"` 未在同文档 `annotations` 中声明。 |
| `UNSUPPORTED_IR_ELEMENT` | 未知元素 `type`（`/elements/<i>/type`）；未知 `symbol.kind`（`/elements/<i>/kind`）。 |
| `UNSUPPORTED_OUTPUT_FORM` | 合法 IR 但当前 `cad_draw`/worker 输入链不能等价表达：hatch 非 ByLayer 线型/线宽；table 非模型空间、非纯平移、非 ByLayer/-1/256 样式。 |

### 7.2 冻结配额（`IR_LIMITS`）

| 配额 | 上限 | 越界结果 |
|---|---|---|
| IR 元素 `N_ir` | 5,000 | `validateIR`：1 条 `INVALID_FIELD_VALUE @ /elements`（无 objectId），不继续元素检查；`convertToDrawPlan`/`serializeIR` 因校验失败返回同一错误。 |
| 展开后实际输出实体 `N_entities` | 5,000 | 仅 `convertToDrawPlan`：1 条 `INVALID_FIELD_VALUE @ /elements`（无 objectId），无 plan/counts/批次；不分批前截断。 |
| 每批实体数 | 1,000 | 不是错误：按连续实体流切分，每批 1..1000。 |
| 批次数 | 5（=ceil(5000/1000)） | 实体总数 ≤5000 自然满足；超实体配额时在分批前即拒绝。 |
| `ir.json` / `draw-plan.json` 单文件 | 16,777,216 UTF-8 字节（16 MiB） | `serializeIR`/`convertToDrawPlan`/`serializeDrawPlan`：恰 1 条 `INVALID_FIELD_VALUE @ /elements`（无 objectId），无 `json`/`plan`/部分产物。 |
| `hatch.boundary` 环数 | 1–500 | 0 环或 >500 环 → `INVALID_FIELD_VALUE @ /elements/<i>/boundary`（>500 时只报这一条，不再逐环检查）；每条环 ≥3 点。 |
| `table.columns` 列数 | 1–256 | 0 列或 >256 列 → `INVALID_FIELD_VALUE @ /elements/<i>/columns`（>256 时只报这一条）。 |

- 空 `elements` 合法且 `0` 批；`table.rows: []` 合法（仅表头）；`table.columnWidths` 仍须与 `columns` 等长。
- 失败关闭：任何校验/配额/输出形态失败都**不返回** `plan`、`counts`、`batches`、`json`、`byteLength` 或半成品；失败对象只有 `{ ok:false, errorCount, errors }`。
- **数值溢出 fail-closed**（详见 §2.3）：合法有限输入经 transform 运算溢出为非有限数时，`convertToDrawPlan` 不产出 plan：每个溢出元素 1 条 `INVALID_FIELD_VALUE @ /elements/<i>`（objectId=owner），全量收集并排序；`errorCount` = 溢出元素条数；无 `plan`/`counts`/`batches`。
- **`serializeDrawPlan` 非有限数防御**：递归扫描对象/数组，遇 `NaN`/`±Infinity` → 单条 `INVALID_FIELD_VALUE @ ""`（无 objectId、无 `json`）；`-0` 合法（→0）；非 JSON 值仍 `INVALID_FIELD_TYPE @ ""`。`ok:true` 的 `json` 必可 `JSON.parse`。

### 7.3 其它固定约定（实现冻结，已测试）

- 必填字段 `null`/`undefined` 归 `DRAWING_DATA_INCOMPLETE`；可选字段显式 `null` 归 `INVALID_FIELD_TYPE`。
- 元素可选字段自有 `undefined`（如 `text.style`/`rotation`/`align`、`mtext.height`/`rotation`/`style`、`table.style`、`polyline.width`、`dimension.dimStyle`/`rotation`/`leaderLength`）按缺省处理：`validateIR` 仍 `ok:true`；但 `undefined` 不是 JSON 值，`convertToDrawPlan` 与 `serializeIR` 在规范序列化阶段捕获 `TypeError`，返回单条 `INVALID_FIELD_TYPE @ ""`（无 objectId，无 plan/counts/json，不抛异常）。`annotations` 的可选字段自有 `undefined` 按 -04 `present()` 直接由 `validateIR` 报 `INVALID_FIELD_TYPE`（不会走到序列化）。
- 必填非空数组为空（`hatch.boundary: []`、`table.columns: []`）归 `INVALID_FIELD_VALUE`；`polyline.points` 少于 2 点、环少于 3 点、表格行宽不等、`columnWidths` 长度不等同为 `INVALID_FIELD_VALUE`。
- 未知 `type`：`id`/`owner` 先独立校验（非法则其各自错误先报出，均不带 objectId）；随后字符串但不在 10 类枚举的 `type` 只报 1 条 `UNSUPPORTED_IR_ELEMENT @ /elements/<i>/type`（**objectId 仅取决于 owner 是否合法**：owner 合法时带 `objectId:owner`，即使 id 非法；只有 owner 非法时才不带），并跳过公共信封/专属字段等后续检查、不追加其它错误。未知 `symbol.kind` 报 1 条 `UNSUPPORTED_IR_ELEMENT @ /elements/<i>/kind` 并跳过 `label`/`height`/其它专属检查（公共信封错误仍会报告）。
- `text`/`mtext`/`symbol.label` 的“非空非纯空白”与“单行/控制字符”按 §3 表；`mtext` 允许 `\n`/`\r`/`\t`，禁 NUL 等其它控制字符。注释/说明/名称类字段不套用占位词规则（占位词规则只按 §6 用于 annotations payload，与 ADR-04 一致）。
- `table` 单元格字符串允许空串/纯空白（IR 是原样承载；注释 payload 的空/占位限制见 §6，二者语义不同）；数值按 ECMAScript `String(cell)`（如 `1e21 → "1e+21"`、`-0 → "0"`、`1.5 → "1.5"`）。
- `serializeDrawPlan` 只做对象性/有限性/可序列化/配额检查（不重新校验计划结构）：非对象 → `INVALID_FIELD_TYPE @ ""`；递归扫描到 `NaN`/`±Infinity` → 单条 `INVALID_FIELD_VALUE @ ""`（无 objectId、无 `json`）；对象内含 `undefined`/函数/symbol/bigint 等非 JSON 值 → 单条 `INVALID_FIELD_TYPE @ ""`（实现选择的失败关闭，不抛异常、不返回半成品）；`-0` 合法（规范化为 0）。
- `serializeIR` 先 `validateIR`；校验失败原样返回其错误。对“校验通过但含无法规范序列化的值”的畸形 JS 对象（典型：元素可选字段自有 `undefined`）同样以单条 `INVALID_FIELD_TYPE @ ""` 失败关闭（不返回 `json`/`byteLength`）。`serializeDrawPlan` 与 `serializeIR` 的 `ok:true` 都保证 `json` 可被 `JSON.parse` 且所有数值有限。
- `convertToDrawPlan` 只接受已校验的 `ir` 值，不读取 `plan` 参数；不修改输入。额外两个非校验失败入口与 `serialize.js` 同形：不可规范序列化 → 单条 `INVALID_FIELD_TYPE @ ""`；输出数值溢出 → 每个溢出元素 1 条 `INVALID_FIELD_VALUE @ /elements/<i>`（objectId=owner）。两者都只返回 `{ ok:false, errorCount, errors }`（无 plan/counts/batches）。

## 8. 未验证边界与后续归属

- 本切片**没有**连接 `cad_project` 宿主入口（-12）、没有写 `report.json`/`ir.json`/`draw-plan.json`、没有生成/写入 DWG/PDF、没有启动 AutoCAD 或 worker。`draw-plan` 的 `$ref` 替换、失败报告、信封/错误摘要、`npm pack`、全量回归等由 lead/后续任务集成与验证。
- 没有在真机上以 `cad-project` 链路出图；本目录唯一的验证是纯 Node 定向测试 `scripts/test-drawing-ir.mjs`（不读证据目录、不写盘、不启 AutoCAD/worker）。
- 原生 DIMENSION、真实 HATCH、原生 TABLE 的最终可读回/计数正确性依赖既有 worker（-06 原语实测范围）与后续 -12/-13 验收；本切片只保证输出计划是现有工具/worker 的合法输入字段并拒绝不可等价表达的形态。
- 未包含：完整零件/装配工作图、自动标注/BOM/序号/技术要求生成（v0.53+）、三维/投影/剖面线自动生成、图纸空间视口布局、`array/ellipse/spline/offset/fillet/chamfer`（v0.57）、UI 等。
- 标注兼容面只冻结请求信封和 7 类基础 payload；不实现标注几何布置/具体 IR 发射（后续版本），不把 `note.text`/`table` 自由字符串当工程数值来源。
- 本 IR 不是“已发版”或整版收口的声明；版本号、集成重导出、测试脚本清单与验收记录由 lead 处理。

## 9. 冻结边界测试（本目录对应）

`scripts/test-drawing-ir.mjs` 用纯函数覆盖：

- 常量/构造器/默认值与深拷贝、根/元素非对象不抛异常、入参不被修改；
- 10 类正例（变换后的坐标/半径/角度/尺寸点/表格 insertion 等）、raw `cad_draw` 字段与 worker 步骤结构、`mapping`/`entities` 守恒与 `native` 语义；
- 三种 `symbol` 公式与双实体/跨批；4,998 单实体 + 1 `symbol` 的子例；
- dimension 六种 kind 只生成 raw `dim`；hatch 只生成边界 polyline + `cad_hatch`（`$ref`/scale/angle/pattern/solid 精确）；table 仅模型空间原生 `cad_bom_table`，纸空间 TABLE 拒绝且无 plan；
- 7 类 annotations 正例与逐类反例、`owner:"ann:..."` 回溯、`annotations` 原文保留、无独立数量上限；
- 冻结反例 `UNSUPPORTED_IR_ELEMENT` / `INVALID_FIELD_VALUE @ /elements`（5,001 元素、5,001 实体、>16 MiB）与 BND-08 大边界（5,000×64、5 批各 1,000、字节 ≤16 MiB、重复/独立子进程字节一致、耗时统计）；
- 错误全量/排序/去重/五字段/`objectId` 归属、失败关闭、`serializeDrawPlan` 非对象/超限、规范 JSON 键序与 `-0 → 0`。

运行（在包根目录）：

```powershell
node scripts/test-drawing-ir.mjs
```

测试只 import `../lib/drawing/ir/index.js` 与 Node 内置模块；不读取任何证据/夹具目录，不写盘，不启动 AutoCAD/worker。
