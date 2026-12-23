# lib/view — v0.52.0-11 视图与剖切描述（`view-description/1`）

纯 ESM、零第三方依赖、纯函数、同步 API；不启动 AutoCAD/worker、不联网、不读盘、不写盘、不使用时间/随机数/全局可变状态。
本目录只冻结**视图/剖切的描述、校验与能力协商**；不生成图纸、不写报告、不写 IR 元素。

> **范围边界**：`v0.54` 才实现通用投影、遮挡合成与剖面线自动生成。本模块**不提供**任何内置合成器、不调用外部适配器、
> 不生成剖面线或遮挡几何；适配器能力函数只做词汇/协商，不代表已经完成合成。

## 1. 公开导出（仅 `lib/view/index.js`）

常量（全部冻结）：

| 名称 | 值/说明 |
|---|---|
| `VIEW_DESCRIPTION_SCHEMA_ID` | `'view-description/1'` |
| `VIEW_DESCRIPTION_SPEC_VERSION` | `'1.0'` |
| `VIEW_DESCRIPTION_UNITS` | `'mm'` |
| `VIEW_KINDS` | `['front','top','end','section','detail']` |
| `SECTION_KINDS` | `['full','half','local','oblique','removed']` |
| `ALIGNMENT_MODES` | `['sameX','sameY']` |
| `HALF_SIDES` | `['left','right']` |
| `VISIBLE_PART_FIELDS` | `['viewRef','instanceRef','partRef','outer','materialFaces','hidden']`（声明对象恰有 6 个字段） |
| `VIEW_LIMITS` | `{visiblePartsPerView:500, contourPoints:4000, declarationEdges:20000}` |
| `COMPOSITION_CAPABILITY_TOKENS` | 14 项能力词，按冻结顺序：`view:front`、`view:top`、`view:end`、`view:section`、`view:detail`、`section:full`、`section:half`、`section:local`、`section:oblique`、`section:removed`、`detail:enlarge`、`visible:outer`、`visible:materialFaces`、`visible:hidden` |
| `VIEW_ERROR_CODES` | 13 个既有稳定码（顺序：`DRAWING_DATA_INCOMPLETE`、`INVALID_FIELD_TYPE`、`INVALID_FIELD_VALUE`、`UNKNOWN_FIELD`、`DANGLING_REFERENCE`、`INVALID_REFERENCE`、`UNSUPPORTED_VIEW_COMBINATION`、`PART_CAPABILITY_UNSUPPORTED`、`GEOMETRY_INVALID_CONTOUR`、`GEOMETRY_DEGENERATE`、`GEOMETRY_SELF_INTERSECTION`、`GEOMETRY_NUMERICAL_FAILURE`、`GEOMETRY_EMPTY_RESULT`） |
| `ViewError` | `extends Error`；见 §2 |

函数：`modelToView`、`viewToModel`、`localToModel`、`modelToLocal`、`localToView`、`viewToLocal`、`toIRPlacement`、
`validateViewCombinations`、`validateVisibleDeclarations`、`buildViewDescription`、`serializeViewDescription`、
`compositionCapabilitiesFor`、`checkCompositionCapabilities`、`requireCompositionCapabilities`。

模块结构：`constants.js`（常量）、`errors.js`（`ViewError` 与五字段映射）、`transforms.js`（变换与放置）、
`combinations.js`（视图组合）、`declarations.js`（可见件声明）、`description.js`（描述构造）、`serialize.js`（规范序列化）、
`adapters.js`（能力协商）、`index.js`（唯一公开入口）。

## 2. 错误模型

- `ViewError extends Error`：`name === 'ViewError'`、`code`、`path`（`'/'` 开头或 `''` 的 RFC 6901 指针）、
  `message` **恒以 `[<code>] ` 开头**、`hint` 非空；仅当传入的 `objectId` 是非空字符串时才有自有属性 `objectId`。
  `toJSON()` 返回 `{code,path[,objectId],message,hint}` 普通对象。
- `validate*` 的 `errors[]` 是**普通五字段对象** `{code,path[,objectId],message,hint}`（绝不是 `Error` 实例），
  每条 `message` 以 `[code] ` 开头、`hint` 非空；用数据层 `sortErrors` 排序去重。
- 几何内核 `GeometryError` 的 `code` 与相对路径原样保留并映射为五字段普通对象（`INVALID_ARGUMENT` 若出现映射为
  `INVALID_FIELD_VALUE`）；`objectId` 仅取所属合法视图 ID 或省略。**不新增合同错误码。**
- 任何失败都不返回 `description`、部分声明或部分规范化结果；不修改入参（深冻结输入可通过）。

## 3. 坐标变换（`transforms.js`）

公式（合同 §4）：

```
modelToView(p, view) = view.origin + s · R(view.rotationDeg) · p        s = numerator / denominator
viewToModel(p, view) = R(-view.rotationDeg) · ((p − view.origin) / s)
localToModel(p, inst) = inst.position + R(inst.rotationDeg) · p
modelToLocal(p, inst) = R(-inst.rotationDeg) · (p − inst.position)
localToView(p, inst, view) = modelToView(localToModel(p, inst), view)
viewToLocal(p, view, inst) = modelToLocal(viewToModel(p, view), inst)
```

- 输入：点必须恰为两个有限 `number` 的 `[x,y]`；`view` 至少含 `{origin, rotationDeg, scale:{numerator,denominator}}`；
  `instance` 含 `{position, rotationDeg}`；`toIRPlacement` 另需 `view.id`（`view:`）、`instance.id`（`inst:`）、
  `instance.partRef`（`part:`）稳定 ID。
- 角度归一：有限数取 `[0,360)` 等价角（`-90 → 270`、`720 → 0`、`-0 → 0`）；`90°` 整数倍用精确 `(cos,sin)`
  （0→`[1,0]`、90→`[0,1]`、180→`[-1,0]`、270→`[0,-1]`），其它在归一化角上用 `Math.cos/Math.sin`；
  与数据层基线投影的 `cosSinDegrees` 同值。
- 不夹取、不圆整；输出 `-0 → 0`。
- 错误：形状/类型/缺字段/字段非 `number` → `ViewError('INVALID_FIELD_TYPE', '')`；非有限输入、`scale.denominator === 0`、
  比例因子或结果非有限（溢出） → `ViewError('INVALID_FIELD_VALUE', '')`；`path === ''`、无 `objectId`。
  分母为 `-0` 同样按零分母拒绝；`toIRPlacement` 的引用形状合法但非合法实体 ID → `INVALID_REFERENCE`。

### 3.1 `toIRPlacement(view, instance)`

返回新普通对象（不共享入参引用）：

```js
{
  owner: instance.id,
  partRef: instance.partRef,
  viewRef: view.id,
  layout: 'Model',
  transform: {
    translate: [originX + s·(cosV·px − sinV·py), originY + s·(sinV·px + cosV·py)],
    rotationDeg: normalizeDegrees(viewRot + instRot), // viewRot/instRot 先按 normalizeRotationDegrees 分别归一
    scale: s,
  },
}
```

`cosV,sinV` 由归一后的 `view.rotationDeg` 求得（`px,py = instance.position`），`layout:'Model'` 与基线投影/IR 公共信封一致。
`toIRPlacement` 在计算 translate/rotation 前，先按 `normalizeRotationDegrees`（与 `normalizeProject` 同语义）**分别**
归一 `view.rotationDeg` 与 `instance.rotationDeg`，再用归一后的角度求 `cosSinDegrees` 与
`normalizeDegrees(viewRot + instRot)`。因此对**原始合法** view/instance 调用，`transform` 与 `projectToIR(project)`
生成的 IR `transform` **逐位相等**（0.1/0.1 与 -9.998 等小数角回归见自测）；对规范化输入，与
`projectToIR(normalizeProject(project))` 的对应 `transform` 同样逐位相等。

> **数值边界（W2 归一化浮点非幂等，不在 -11 修改）**：`normalizeRotationDegrees` 对个别已在 `[0,360)` 的小数角仍会做
> `+360 % 360`，可能改变末位（例如 -9.998 一次归一得 350.002，再次归一则得 350.00199999999995）。因此：
> **仅整数角/精确同值保证 `+360°` 等价输入得到相同 `projectHash` 与描述字节**；个别小数角的 `+360°` 等价输入可能不同。
> `buildViewDescription` 的 `visibleParts[].transform` 由**规范化后**的 view/instance 调用 `toIRPlacement` 得到
> （与 `toIRPlacement(normalizeProject(project) 的实体)` 及 `projectToIR(normalizeProject(project))` 一致）；对个别小数角，
> 它可能与 `projectToIR(原始 project)` 差 1 ULP（同一 W2 根因）。直接对原始合法实体调用 `toIRPlacement` 则总与
> `projectToIR(原始 project)` 逐位相等。`ViewEntry.rotationDeg` 直接采用 `normalizeProject(project)` 的值，不再二次归一。

## 4. `validateViewCombinations(project, options?)`

`options` 可省略：`{registeredAdapters?: string[]}` 原样透传数据层。

1. 先调用 `validateProject(project, options)`：
   - 数据层失败 → 返回 `{...validateProject结果, errorCount: errors.length}`：**全部错误原样保留**（不追加、不删改、
     不重排语义），N-DATA 类精确预期不受影响；`counts` 不会凭空出现。
   - 数据层成功 → 在 `normalizeProject(project)` 的 views 顺序/下标上执行下列规则。
2. 规则（全部适用者都报，最终 `sortErrors` 排序去重；除几何映射外均为 `UNSUPPORTED_VIEW_COMBINATION`）：

| # | 规则 | 定位 |
|---|---|---|
| 1 | `alignment` 目标存在时，`sameX` 要求 `origin[0]` 严格相等、`sameY` 要求 `origin[1]` 严格相等（规范化 `-0→0` 后 `===`，无容差、不改 origin）。**例外**：参与第 2 条对齐环的成员不再报本规则的对齐不一致错误（环使对齐关系不可解析，每环只报 1 条环错误）；不在任何环上的视图照常报 | `/views/<i>/alignment`，objectId=view.id |
| 2 | 对齐有向图（每视图最多一条出边 `alignment.viewRef`）中每个长度 ≥2 的环恰报 1 条，取环中规范化下标最小成员；多个环分别报；自指由数据层 `INVALID_REFERENCE` 负责。环成员（全部环上节点）不触发规则 1 的对齐不一致错误 | `/views/<min>/alignment/viewRef`，objectId=该视图 id |
| 3 | `kind='detail'` 声明 `alignment`；任何视图的 `alignment.viewRef` 指向 `kind='detail'` 目标 | `/views/<i>/alignment`；`/views/<i>/alignment/viewRef`，objectId=view.id |
| 4 | `kind='detail'` 的 `detail.sourceViewRef` 指向另一个 detail（放大套放大） | `/views/<i>/detail/sourceViewRef`，objectId=view.id |
| 5 | detail 的 `instanceRefs` 非来源视图子集：按声明顺序**首个**不在来源 `instanceRefs` 中的元素（每 detail 至多 1 条） | `/views/<i>/instanceRefs/<j>`，objectId=view.id |
| 6 | `kind='section'` 且有 `extent`：`cutLineLength = hypot(to−from)`，要求 `toMm ≤ cutLineLength + 1e-9·max(1,cutLineLength)`；恰好等于/容差内通过；省略 `extent` 视为整条 cutLine 不报 | `/views/<i>/section/extent`，objectId=view.id |
| 7 | `section.kind='local'`：`normalizeContour(localBoundary.points, {path, objectId})` 校验简单、非退化、非自交闭合环；失败映射几何码（保留相对路径） | `/views/<i>/section/localBoundary/points`，objectId=view.id |

3. 返回：
   - 成功：`{ok:true, projectHash, projectId?, counts, errors:[]}`（`counts` 同数据层 `{parts,instances,views,annotations}`）。
   - 失败：`{ok:false, projectHash, projectId?, errorCount, errors}`。

数据层已拒绝的字段/错误不在此重复报告。本函数不写盘、不修改入参，返回值全新（除数据层失败时 `errors` 内容原样）。

## 5. 可见件声明（`validateVisibleDeclarations` / `buildViewDescription` 的第二参数）

每项为**封闭对象**，恰有 6 个必填字段（`materialFaces`/`hidden` 可为显式 `[]`）：

```js
{
  viewRef: 'view:front-a',        // 项目已有视图
  instanceRef: 'inst:shaft-01',   // 必须是该视图 instanceRefs 之一
  partRef: 'part:shaft-01',       // 必须等于该实例的 partRef
  outer: [[x,y], ...],            // 零件局部 mm：单个简单闭合多边形（首尾隐式闭合）
  materialFaces: [{ outer: [[x,y],...], holes?: [[[x,y],...], ...] }, ...],
  hidden:        [{ outer: [[x,y],...], holes?: [[[x,y],...], ...] }, ...],
}
```

规则与定位（`base = /visibleParts/<i>`）：

| 情形 | code / path / objectId |
|---|---|
| `visibleParts` 非数组 | `INVALID_FIELD_TYPE @ /visibleParts`，无 objectId |
| 元素非普通对象（null/数组/标量/类实例） | `INVALID_FIELD_TYPE @ /visibleParts/<i>`，无 objectId |
| 未知键（含 `~` `/` 转义） | `UNKNOWN_FIELD @ <base>/<escaped key>`；objectId 见下 |
| 6 个必填字段缺失/`null`/`undefined`/空串/纯空白/占位词（`tbd`、`todo`、`待定` 等） | `DRAWING_DATA_INCOMPLETE @ <字段路径>` |
| 引用字段非字符串 | `INVALID_FIELD_TYPE @ <字段路径>` |
| 引用语法/长度/前缀错（含总长 >64、`view:Bad Slug`、错前缀、超长） | `INVALID_REFERENCE @ <字段路径>` |
| 引用语法合法但目标不存在 | `DANGLING_REFERENCE @ <字段路径>`，objectId=该语法合法的 viewRef（若 viewRef 自身悬空） |
| `viewRef` 指向存在视图，但 `instanceRef` 指向**存在**实例且不在该视图 `instanceRefs` | `UNSUPPORTED_VIEW_COMBINATION @ <base>/instanceRef`，objectId=view.id |
| `instanceRef`/`partRef` 悬空 | `DANGLING_REFERENCE @ <base>/instanceRef` / `<base>/partRef`，objectId 取 viewRef |
| `partRef` 存在但 ≠ 实例的 `partRef` | `INVALID_REFERENCE @ <base>/partRef`，objectId=view.id |
| 同一有效 (viewRef, instanceRef) 声明第 2 次及以后 | `INVALID_FIELD_VALUE @ /visibleParts/<i>`，objectId=view.id |
| 任一视图的任一 `instanceRefs` 元素缺声明 | `DRAWING_DATA_INCOMPLETE @ /visibleParts`，objectId=view.id；每个缺失 (view,instance) 恰 1 条（message 指明两者） |
| 该视图声明数 > `visiblePartsPerView` | `INVALID_FIELD_VALUE @ /visibleParts`，objectId=view.id（1 条；不截断、不对该视图逐条校验/不再报覆盖缺失） |

`objectId` 规则：字段级错误取“该声明的 `viewRef` 若为语法合法的 `view:` 实体 ID（存在或悬空皆可）则取原值，否则省略”；
交叉引用错误取已解析的视图 ID；`/visibleParts` 覆盖缺失取 `view.id`。

### 5.1 字段与区域形状

- `outer`、区域 `outer`、`holes`、孔元素：**不是数组 → 前置 `INVALID_FIELD_TYPE`**；数组内坏点（非数组点/非数值分量）、
  少于 3 点、自交、退化、非有限坐标由几何内核判定并映射：
  `GEOMETRY_INVALID_CONTOUR` / `GEOMETRY_DEGENERATE` / `GEOMETRY_SELF_INTERSECTION` / `GEOMETRY_NUMERICAL_FAILURE`
  （非有限坐标走 `GEOMETRY_NUMERICAL_FAILURE`）。路径原样到 `<环路径>`；`objectId` 按上。
- `materialFaces`/`hidden`：缺失/`null` → `DRAWING_DATA_INCOMPLETE`；非数组 → `INVALID_FIELD_TYPE`；
  区域元素非普通对象 → `INVALID_FIELD_TYPE @ <kind>/<j>`；区域未知键 → `UNKNOWN_FIELD @ <kind>/<j>/<key>`；
  区域缺 `outer`（或 `null`）→ `DRAWING_DATA_INCOMPLETE @ <kind>/<j>/outer`；`holes` **按自有属性是否出现判定**：
  出现（含 `undefined`/`null`/非数组）而值不是数组 → `INVALID_FIELD_TYPE @ <kind>/<j>/holes`；元素非数组 →
  `INVALID_FIELD_TYPE @ <kind>/<j>/holes/<k>`；仅当 `holes` 键不存在时才按省略处理为 `[]`（显式 `[]` 等同无孔）。
- 规范化：`outer` 经 `normalizeContour` → CCW 简单环（去闭合尾点、合并相邻重复、`-0→0`、字典序最小起点）；
  区域经 `normalizeRegion` → 外环 CCW、孔 CW、`holes` 省略等价 `[]`、严格包含/互不相交由内核保证。声明几何是
  **零件局部 mm**，放置只由 `transform` 承担一次。

### 5.2 配额（不新增错误码，超限统一 `INVALID_FIELD_VALUE`）

- 每个环的有效顶点数（数组长度；末尾点与首点严格相等则不计该尾点）≤ `contourPoints`（4000）
  → 超限 `INVALID_FIELD_VALUE @ <环路径>`（objectId=视图 ID）。
- 单条声明所有环的有效顶点总数 ≤ `declarationEdges`（20000）→ 超限 `INVALID_FIELD_VALUE @ /visibleParts/<i>`
  （objectId=视图 ID）。
- 任一视图的声明总数 ≤ `visiblePartsPerView`（500）→ 超限见上表。
- 实现行为：只要某环超 `contourPoints` 或该声明总边数超 `declarationEdges`，仍报告相应配额错误，但**该声明不再
  调用几何操作**（不输出几何码噪声，也不截断）；其它声明照常校验。

### 5.3 区域包含

`materialFaces[j]`、`hidden[j]` 必须完全位于该可见件的 `outer` 内（允许共享边界、允许等于 `outer`）：

```
remaining = differencePolygons(outerRegion, region, {requireNonEmpty:false})
| (outerArea − regionArea) − remaining.area | ≤ 1e-6 · max(1, outerArea, regionArea)   → 在内
```

不满足 → `INVALID_FIELD_VALUE @ /visibleParts/<i>/materialFaces/<j>`（或 `/hidden/<j>`），objectId=view.id；
message 与 hint 均包含“必须位于外轮廓内”。布尔操作抛出的 `GeometryError` 映射到该区域路径（objectId=view.id）。
不检查也不推断 `materialFaces` 互相重叠、`hidden` 与材料面重叠；不生成剖面线/遮挡；显式 `[]` 表示声明无材料面/无遮挡。

### 5.4 返回与收集

- `validateVisibleDeclarations(project, visibleParts, options?)`：先 `validateViewCombinations`；失败 →
  `{ok:false, errorCount: vc.errorCount ?? vc.errors.length, errors: vc.errors}`（不再做声明校验，避免噪声）；
  声明校验失败 → `{ok:false, errorCount, errors}`（全部错误收集后经 `sortErrors`）；成功 →
  `{ok:true, errorCount:0, errors:[]}`。
- `buildViewDescription(project, visibleParts, options?)`：失败时原样返回上述失败对象（无 `description`）。

## 6. `view-description/1` 文档（`buildViewDescription`）

成功：`{ok:true, description}`，其中

```js
{
  schema: 'view-description/1',
  specVersion: '1.0',
  units: 'mm',
  projectId: <规范化项目 projectId>,
  projectHash: <validateViewCombinations 的 projectHash，即 projectHash(normalizeProject)>,
  views: [ ViewEntry, ... ],                 // 顺序 = 规范化项目 views 顺序（按 id 稳定排序）
}
```

`ViewEntry`：`viewRef`、`kind`、`label?`（仅当视图有 label）、`origin`（`-0→0`）、`rotationDeg`（直接采用
`normalizeProject(project)` 中该视图的 `rotationDeg`，已为 `[0,360)`，不再二次归一；如 raw -9.998 → 350.002）、
`scale:{numerator,denominator}`（最简比）、`factor`（`numerator/denominator`）；`alignment?`：
`{viewRef, mode, axis:'x'|'y', coordinate}`（sameX→x、sameY→y，coordinate=共享的 origin 分量）；
`section?`（仅 kind=section）：

```js
{
  kind, cutLine:{from,to}, cutLengthMm, cutDirection:[ux,uy],
  viewDirection:{vector:[dx,dy], unit:[nx,ny]},
  extent?:{fromMm,toMm},
  effectiveCut:{from,to,lengthMm},
  halfSide? // 仅 half
  localBoundary?:{points: Ring(CCW 规范), areaMm2} // 仅 local
}
```

- `cutDirection` = `(to−from)/hypot`；`viewDirection.unit` = 原向量/模（`vector` 原值不改，已去 `-0`）。
- `effectiveCut`：省略 extent 时 `from=cutLine.from`、`to=cutLine.to`、`lengthMm=cutLengthMm`；给出 extent 时
  `from = cutFrom + u×fromMm`、`to = cutFrom + u×toMm`、`lengthMm = toMm − fromMm`。
- `localBoundary.points` 为 `normalizeContour` 结果（CCW、无重复闭合尾点、字典序起点），`areaMm2` 为其绝对面积。
- `detail?`（仅 kind=detail）：`{sourceViewRef, sourceViewKind, center, radiusMm, sheetRadiusMm: radiusMm × factor}`。
- `visibleParts`（顺序 = 该视图 `instanceRefs` 顺序）：

```js
{
  instanceRef, partRef,
  owner: instanceRef,
  transform: { translate, rotationDeg, scale: factor },   // 与 toIRPlacement(view, instance).transform 全等
  outer: Ring(CCW 规范),
  outerAreaMm2,
  materialFaces: [ { outer: Ring, holes: [Ring...], areaMm2 } ],   // 输入声明顺序
  hidden:        [ { outer: Ring, holes: [Ring...], areaMm2 } ],
}
```

- 区域 `holes` 总是数组（无孔 `[]`）；`areaMm2` 为 `normalizeRegion` 的净面积；`outerAreaMm2` 为外轮廓面积。
- 所有环为内核规范输出；输出为纯 JSON（不含 `undefined`、`NaN`/`Infinity`、`-0`），不共享入参引用。
- `visibleParts[].transform` 与 `toIRPlacement(规范化后的 view, 规范化后的 instance).transform` 全等，并等于
  `projectToIR(normalizeProject(project))` 的对应 IR `transform`（小数角边界见 §3.1 注）。

**数值可表示性守卫（构造期、fail-closed）**：剖切长度/方向、`viewDirection` 单位向量、`effectiveCut`、`sheetRadiusMm` 等派生值
若溢出为非有限数，`buildViewDescription` 返回 `{ok:false, errorCount, errors}`（`GEOMETRY_NUMERICAL_FAILURE` 定位到
对应 section/detail 字段；`toIRPlacement` 溢出时 `INVALID_FIELD_VALUE` 定位到对应 `/views/<i>/instanceRefs/<j>`），
不输出 `NaN`/`Infinity`、不返回部分 `description`。该守卫只影响“数据层/声明层通过但派生数值不可表示”的极端量级；
正常有限输入不会触发。**validate 层只按任务卡规则**（不预判派生量溢出），故极端输入可能
`validateViewCombinations`/`validateVisibleDeclarations` 为 ok 而 `buildViewDescription` 以该守卫拒绝；此边界已知并披露。

## 7. `serializeViewDescription(description)`

- 根须为普通对象（非 `null`/数组/标量/类实例）→ 否则 `ViewError('INVALID_FIELD_TYPE','')`。
- 递归按 UTF-16 码元升序输出对象键、无空白、`-0→0`、有限数用 ECMAScript 最短表示（复用数据层
  `canonicalStringify`）；同一 description 重复调用逐字节相同；不改写入参。
- 含非有限数、`undefined`、函数、`symbol`、`bigint`、稀疏数组空洞、非普通对象（Date/Map 等）或循环引用 →
  `ViewError('INVALID_FIELD_VALUE','')`，不输出部分字符串。共享但非循环的引用允许（按 JSON 常规重复输出）。
- 对成功构造的描述：`JSON.parse(serializeViewDescription(doc))` 与 `doc` 深等，且
  `JSON.stringify(JSON.parse(text)) === text`。

## 8. 通用合成适配器边界（`adapters.js`）

- `compositionCapabilitiesFor(view)` → 新数组（按 `COMPOSITION_CAPABILITY_TOKENS` 顺序过滤）：恒含
  `view:<kind>`、`visible:outer`、`visible:materialFaces`、`visible:hidden`；`kind='section'` 另含
  `section:<section.kind>`；`kind='detail'` 另含 `detail:enlarge`。
  - 非法 view → `ViewError`（path `''`、无 objectId）：非对象/缺 kind/kind 非字符串 → `INVALID_FIELD_TYPE`；
    未知 kind → `INVALID_FIELD_VALUE`；section 缺合法 `section.kind` 同理；detail 须有对象型 `detail` 且
    `sourceViewRef` 为非空字符串（空串 → `INVALID_FIELD_VALUE`）、`center` 为两分量数值数组、`radiusMm` 为有限正数，
    否则 `INVALID_FIELD_TYPE`/`INVALID_FIELD_VALUE`。section 其余字段不参与能力协商。
  - 能力协商**只校验最小形状**：view 的 `kind`、section 的 `section.kind`、detail 的 `sourceViewRef` 类型（非空字符串）+
    `center` 有限二元点 + `radiusMm` 有限正数；不校验 `view:` 语法/存在性、不校验 section 的 cutLine/localBoundary 等，
    也不重复项目全量数据校验。完整项目仍由 `validateProject`/`validateViewCombinations` 拒绝。
- `checkCompositionCapabilities(declaredCapabilities, view)` → `{ok, required, missing}`：`declaredCapabilities` 非数组
  按空集（不抛）；重复/未知/非字符串词忽略；`missing` 按 `required` 顺序；`ok = missing.length === 0`。
  仅 view 形状非法时抛。
- `requireCompositionCapabilities(declaredCapabilities, view)`：满足 → `{ok:true, required}`；缺能力 →
  `ViewError('PART_CAPABILITY_UNSUPPORTED','', message, hint, objectId)`，message 以
  `[PART_CAPABILITY_UNSUPPORTED] ` 开头并列出全部缺失词，hint 说明由适配器声明/补齐、不得降级；`objectId = view.id`
  （当其为非空字符串）。
- **输入契约** = 上节 `visibleParts`；**输出契约** = 上节的 `view-description/1`。本模块**不提供**任何内置合成器、
  不调用外部适配器、不生成剖面线/遮挡几何；`v0.54` 才实现投影/遮挡/剖面线合成。

## 9. 实现裁定与保留边界

以下为对任务卡的落地解释（均不新增错误码/上限，不改变冻结签名）：

1. `visiblePartsPerView` 超限：每视图计数（`viewRef` 指向已存在视图的普通对象声明），超限报 1 条
   `INVALID_FIELD_VALUE @ /visibleParts`（objectId=该视图 id）；**不截断**，也不再逐条校验该视图的声明或报其覆盖缺失。
2. 覆盖计数只认“引用合法且解析成功、且实例属于该视图 `instanceRefs`”的 (viewRef, instanceRef)；因此若把既有声明的
   `viewRef`/`instanceRef` 改成缺失/占位/悬空，会同时得到该字段错误与 `DRAWING_DATA_INCOMPLETE @ /visibleParts`
   （全部错误收集）。只改 `partRef`/几何字段不会破坏覆盖计数。
3. 重复声明按同一有效 (viewRef, instanceRef) 计数；实例存在但不在该视图的“多余实例”声明只报
   `UNSUPPORTED_VIEW_COMBINATION @ instanceRef`，不重复计为 duplicate；悬空/非法引用的声明同样不参与重复计数。
4. `instanceRef` 语法合法但目标不存在时只报 `DANGLING_REFERENCE`（不再追加“不在该视图”的成员错误）。
5. 配额超限（单环 >4000 或声明总边数 >20000）时跳过该声明的几何校验（配额错误优先，无截断）；总边数恰好 20000
   且单环不超 4000 时正常走几何校验与描述构造。
6. 构造期数值可表示性守卫见 §6；它不改变 `validateViewCombinations` 的既有 7 条规则与数据层行为。
7. `validateViewCombinations` 在数据层失败时返回浅展开对象 `{...数据层结果, errorCount}`，`errors` 内容与顺序原样。
8. `toIRPlacement` 先按 `normalizeRotationDegrees` 分别归一两个角度再计算：对**原始合法** view/instance 与
   `projectToIR(project)` 逐位相等；对规范化输入与 `projectToIR(normalizeProject(project))` 逐位相等（W2 非幂等的
   数值边界见 §3.1 注）。`ViewEntry.rotationDeg` 直接采用规范化项目值；`visibleParts[].transform` 由规范化后的
   view/instance 调 `toIRPlacement` 得到。其它坐标变换函数语义不变（仍按传入值套公式）。
9. 对齐环成员豁免规则 1：先求有向图全部环，全部环上节点不再报 `alignment` 几何不一致错误（环错误每环只报 1 条），
   但规则 3 的 detail 对齐错误仍按适用性报告；不在任何环上的视图（含指向环的尾链）仍照常报规则 1 mismatch。
10. 输入契约只支持纯 JSON 形数据（普通对象/数组/字符串/有限 number/boolean/null）；**不保证 accessor/getter/Proxy
    的结构化错误**（例如 getter 抛错可能原样外泄；宿主 `cad_project` 会兜底捕获）。深层冻结的普通对象/数组正常支持。
11. 每视图声明数 500 配额：按 `viewRef` 指向已存在视图的普通对象声明数计数；超限报 1 条 `INVALID_FIELD_VALUE @ /visibleParts`
    （objectId=该视图 id）、**不截断**，并短路该视图的全部逐条校验/覆盖缺失报告；其它视图照常。见 §5.2、§5 表。
12. 重复 `INVALID_FIELD_VALUE` 只对“引用解析有效且属于该视图 `instanceRefs` 的 (viewRef, instanceRef)”计数；额外实例声明
    （实例存在但不在该视图）各报 `UNSUPPORTED_VIEW_COMBINATION @ instanceRef`，不重复计为 `INVALID_FIELD_VALUE`；
    悬空/非法引用的声明同样不参与重复计数。
13. 构造期数值守卫 fail-closed：极端有限但派生量溢出的 section/detail 由 `buildViewDescription` 以
    `GEOMETRY_NUMERICAL_FAILURE` 拒绝（placement translate 溢出为 `INVALID_FIELD_VALUE`）；validate 层只按任务卡规则，可能 ok。
14. 能力协商只校验最小形状（见 §8）：`kind`/`section.kind`/detail 的 `sourceViewRef` 类型 + `center`/`radiusMm` 有限性；
    不重复项目全量数据校验。
15. `holes` 只看自有属性是否出现：出现且不是数组（含 `undefined`/`null`）→ `INVALID_FIELD_TYPE @ <region>/holes`；
    键不存在才省略为 `[]`。

**未覆盖/未验证边界**：不实现三维投影、遮挡合成、剖面线自动生成、真实适配器/注册表、AutoCAD 真机、任何工程图/装配图
求解或自动标注；不判断材料面/隐藏区之间的重叠、不生成 IR 元素、不做 `cad_project` 宿主接线（由调用方集成）。
本模块的性能与规模只在纯函数层以自造样例自测（见下节），不代表跨机保证。

## 10. 自测

```powershell
node scripts/test-view-section.mjs
```

自包含纯函数套件（仅 `node:*` 内建 + `lib/view`、`lib/geometry`、`lib/drawing` 公开入口与基线投影
`lib/drawing/project/projection.js`；不读盘/不写盘、不使用夹具或证据目录）。输出每组 `PASS`/`FAIL` 与尾行
`VIEW_SECTION_TESTS groups=.. passed=.. failed=.. assertions=.. durationMs=..`；全部通过 exit 0，否则非零。
