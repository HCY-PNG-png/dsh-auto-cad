# lib/geometry — v0.52.0-10 通用二维几何内核

纯 ESM、零第三方依赖、纯函数、同步 API；不启动 AutoCAD/worker、不联网、不读写文件、不依赖 `lib/drawing`。
本目录只提供 **纯几何函数层**：不把校验注入 `cad_project`/`lib/drawing`（D-10-04），也不生成图纸/IR。
所有失败都抛结构化 `GeometryError`；不返回部分结果、NaN/Infinity 或破面。

> 范围声明：覆盖首期零件所需的**简单闭合多边形环**（含外环 + 严格内部孔 + 多层嵌套）的规范化、区域/岛识别、
> 并/交/差/裁剪、基础偏移、直线/圆/圆弧求交、已拆分直线段平面图的有界面提取，以及既有 `parts` 内核的复用桥接。
> 不是任意复杂造型/工作图/样条/椭圆/三维引擎，也不承诺任意病态高亏格或超大规模非凸偏移的性能。

## 1. 公开导出（`lib/geometry/index.js`）

```js
import * as geom from './lib/geometry/index.js'
```

| 符号 | 说明 |
|---|---|
| `GEOMETRY_LIMITS` | 深冻结常量：`MAX_OPERATION_EDGES:20000`、`TAU_LENGTH_FACTOR:1e-9`、`TAU_AREA_FACTOR:1e-9`、`TAU_RESIDUAL_FACTOR:1e-7`、`INVARIANT_REL_TOLERANCE:1e-6`（另有内部 `MAX_MITER_FACTOR:4`、`MAX_CLEANUP_NUDGE_PASSES:3`，非合同容差） |
| `GEOMETRY_ERROR_CODES` | 深冻结数组，恰为五个 `GEOMETRY_*` 稳定码 |
| `GeometryError` | `extends Error`；字段见 §3 |
| `normalizeContour(points, options?)` | → 规范 `Ring`（`[[x,y],...]`，不重复存闭合点） |
| `normalizeRegion(outer, holes?, options?)` | → `Region` |
| `classifyLoops(loops, options?)` | → `{loops, regions}`（包含树/角色/材料-孔-岛） |
| `unionPolygons(a, b, options?)` | → `RegionSet` |
| `intersectPolygons(a, b, options?)` | → `RegionSet` |
| `differencePolygons(a, b, options?)` | → `RegionSet`（`a \ b`） |
| `clipPolygons(subject, clip, options?)` | → `RegionSet`（交语义，结果在 clip 内） |
| `offsetPolygon(polygon, distanceMm, options?)` | → `RegionSet`（正=外扩/孔收缩，负=内缩/孔扩张） |
| `intersectCurves(curveA, curveB, options?)` | → `{kind, points, overlap?}` |
| `extractContours(segments, options?)` | → `{contours: Ring[]}` |
| `transformContour(points, placement?, options?)` | → 规范 CCW `Ring`（实际调用 `parts/helpers.js`） |
| `gearContour(params, context?, options?)` | → 规范 CCW `Ring`（实际调用 `parts/involute.js`） |

`Ring = [x,y][]`；`Region = {outer, holes, outerArea, holeAreas, area, bounds:{minX,minY,maxX,maxY,width,height}}`；
`RegionSet = {regions: Region[], area: number}`（`area = Σregions[i].area`）。
所有返回均为新对象，**不修改输入**（测试用深冻结验证）。

### 输入形状

- `Ring`：`[[x,y], ...]`，至少 3 个不同顶点；首尾可带显式重复闭合点（规范输出会去掉）。坐标必须是有限 `number`。
- `PolygonInput`：`Ring`（无孔外环）或 `{outer: Ring, holes?: Ring[]}`；`Region` 对象也可作为输入（忽略额外字段）。
- 曲线（与 `cad_draw` 图元字段一致）：
  - `{type:'line', start:[x,y], end:[x,y]}`
  - `{type:'circle', center:[x,y], radius}`
  - `{type:'arc', center:[x,y], radius, startAngle, endAngle, angleUnit?:'deg'}`：**仅角度制**；从 `startAngle` 逆时针到 `endAngle`；
    `sweep = ((end-start)%360+360)%360`，`sweep=0` 为零弧 → `GEOMETRY_DEGENERATE`（整圆请用 `circle`）。
    出现 `angleUnit` 且不为 `'deg'` → `INVALID_ARGUMENT`。
- `segments`：`[[ [x,y], [x,y] ], ...]` 或 `[{start, end}, ...]`；端点按 `τ_len` 合并，重复无向边去重。
- `transformContour` 的 `placement = {position?:[dx,dy], rotation?:度(逆时针), scale?:正数}`，缺省恒等。
- `gearContour` 的 `params/context` 原样传给 `parts/involute.js#gearOutline`；既有内核自己的非法参数错误**原样传播**（不包装）。

## 2. 数值容差（ADR-0520-05 §6，冻结）

尺度 `S = max(1, 参与该判定的全部有限坐标/半径/距离绝对值)`（各 API 按自身参与量取；布尔/裁剪/偏移/多环操作取联合尺度）。
不出现 0.01mm 之类的工程取整/内部圆整。

| 名称 | 公式 | 用途 |
|---|---|---|
| `τ_len` | `1e-9·S` | 点重合、相邻合并、端点合并、点在线上、切触/闭合判定 |
| `τ_area` | `1e-9·S²` | 零面积/退化阈值（`|A|≤τ_area` 视为零面积） |
| `τ_res` | `1e-7·S` | 构造点残差（曲线交点；布尔/偏移构造点）；超过则不返回 |
| 面积不变量 | `1e-6·max(1,|A|,|B|,|C|,|D|)` | 并/交/差/裁剪/偏移面积关系 |

- 规范化顺序（D-10-01）：①按输入顺序合并相邻 `≤τ_len` 的点并去掉与首点 `≤τ_len` 的尾点（保留顶点不动）；
  ②合并后 `<3` 个不同顶点 → `GEOMETRY_INVALID_CONTOUR`；③非相邻边自交/重叠/环绕交叉/非相邻重复顶点 → `GEOMETRY_SELF_INTERSECTION`
  （**对称蝴蝶结虽然带符号面积为 0 也报 SELF_INTERSECTION**）；④面积非有限 → `NUMERICAL_FAILURE`；`|A|≤τ_area`/共线塌缩 → `GEOMETRY_DEGENERATE`；⑤成功。
- `[A,A,B,C]`→合法三角形；`[A,B,B,A]`→合并后不足 3 点 → `INVALID_CONTOUR`。
- 任意坐标/距离/面积运算出现非有限（如 `1e308` 的乘积、`S²` 溢出）→ `GEOMETRY_NUMERICAL_FAILURE`（不当成零面积/不返回 NaN）。
- 非有限坐标（`NaN`/`±Infinity`）按数值失败处理；非 `number`/形状坏按轮廓非法处理。
- 输出 `-0` 规范为 `0`；不重采样/不圆整输入坐标。

## 3. 错误模型（`GeometryError`）

实例必有 `name==='GeometryError'`、`code`、`path`（以 `/` 开头或空串的 RFC 6901 相对指针）、非空 `message`、非空 `hint`；
仅当调用方以**非空字符串**提供 `objectId` 时才有自有 `objectId` 属性（否则不添加）。
`toJSON()` 返回 `{code, path[, objectId], message, hint}` 普通对象。`instanceof Error` 与 `instanceof GeometryError` 均为真。

稳定码：`GEOMETRY_INVALID_CONTOUR`、`GEOMETRY_DEGENERATE`、`GEOMETRY_SELF_INTERSECTION`、`GEOMETRY_NUMERICAL_FAILURE`、`GEOMETRY_EMPTY_RESULT`；
纯 API 复用 `INVALID_FIELD_VALUE`（仅 20,000 边上限超限；`@ /operands`，**无 objectId**）与 `INVALID_ARGUMENT`（参数形状/选项类型误用，不用于业务几何）。

路径约定（默认值；除非另有说明，`objectId` 仅在 options 给出非空字符串时透传）：

| API | 默认错误路径 |
|---|---|
| `normalizeContour` | `options.path`（缺省 `/operands/0`）；`orientation` 非法 `INVALID_ARGUMENT` 同路径 |
| `normalizeRegion` | `outerPath` 缺省 `/operands/0`；`holesPath` 缺省 `/operands/1`；第 j 孔 `${holesPath}/${j}`；传 `/partDefinitions/0/parameters/outer` 等时原样定位 |
| `classifyLoops` | 第 i 环：`options.paths[i]`（若给）→ `options.path + '/' + i` → `/operands/<i>` |
| 布尔/裁剪 | 操作数 0：`/operands/0`；操作数 1：`/operands/1`；相应孔 `/operands/<0\|1>/holes/<j>`；空结果/上限 `/operands` |
| `offsetPolygon` | 操作数 0：`/operands/0`，孔 `/operands/0/holes/<j>`；距离/空结果/上限 `/operands` |
| `intersectCurves` | 基础路径 `options.path`（缺省 `/operands`）；操作数 i 的错误 `${base}/i`；`requireNonEmpty` 空结果 `@ options.path` |
| `extractContours` | 输入/未拆分/坏段 `options.path`（缺省 `/operands`）；`requireNonEmpty` 空结果与 20,000 超限 `@ /operands` |
| `transformContour` | `options.path`（缺省 `/operands/0`）；placement 非法同路径；scale≤0 → `GEOMETRY_DEGENERATE`，非有限 → `GEOMETRY_NUMERICAL_FAILURE`，其它非法参数 → `INVALID_ARGUMENT` |
| `gearContour` | 规范化错误用 `options.path`（缺省 `/operands/0`）与 `objectId`；齿形内核自身错误原样传播 |

**操作级例外（>20,000 边上限）**：所有 API 的输入总边数 >20,000 统一抛 `INVALID_FIELD_VALUE @ /operands`、**不带 objectId**、不沿用逐 API 的 `options.path/outerPath/holesPath/objectId`（`normalizeContour`、`normalizeRegion`、`classifyLoops` 亦同；`extractContours` 按段数）。这是 05 §5.1 的操作级配额路径例外（README 各 API 条目已标注）。其余错误走上面的逐 API 路径表。

失败在构造任何返回对象之前抛出（无部分输出）。`requireNonEmpty` 缺省为 `false`（D-10-03）；仅显式 `true` 才把空结果当 `GEOMETRY_EMPTY_RESULT`。
`unionPolygons` 的有效输入不应产生空集；若数值原因清空 → `GEOMETRY_NUMERICAL_FAILURE`。

## 4. 逐 API 语义

### 4.1 `normalizeContour(points, {path?, objectId?, orientation?:'ccw'|'cw'})`
默认 `ccw`。输出规范闭合环：不重复存首尾点、无相邻重复、指定方向、起点为字典序最小 `(x,y)`（并列取当前序首个）、只保留输入坐标（除 `-0→0`）。
`orientation:'cw'` 返回 CW 环（面积为负）。`points.length`（去显式闭合尾点后）> 20,000 → `INVALID_FIELD_VALUE @ /operands`（**操作级例外**：不沿用 options.path/objectId，见 §3）。

### 4.2 `normalizeRegion(outer, holes=[], {outerPath?, holesPath?, objectId?})`
- 联合尺度 S 取外环 + 全部孔坐标最大值；外环 CCW、孔 CW（保留给定孔顺序）；`outerArea>0`、`holeAreas[j]>0`、`area=outerArea−ΣholeAreas>0`（防御性 `GEOMETRY_DEGENERATE @ outerPath`）。
- 每个孔**严格**位于外环内部（不得相交/相切/穿出/等于）；孔间互不相交、不接触、不互相包含；否则 `GEOMETRY_SELF_INTERSECTION`，定位到出错孔（后一个）；外环错误定位外环路径。
- `bounds` 为外环包围盒。输入总边数 >20,000 → `INVALID_FIELD_VALUE @ /operands`（无 objectId；**操作级例外**：不沿用 outerPath/holesPath/objectId，见 §3）。

### 4.3 `classifyLoops(loops, {paths?, path?, objectId?})`
- 各环先规范化（任意输入方向）；两两必须严格相离或严格包含：相交/相切/共享边/相同/边界接触 → `GEOMETRY_SELF_INTERSECTION @ 后一个出错环的路径`。
- `loops[i] = {index, ring, role, depth, parentIndex, childIndexes, area}`；`role`：`depth 0 → 'outer'`，奇数 `'hole'`，偶数 ≥2 `'island'`；
  `ring`：材料环 CCW、孔环 CW（均规范）；`area` 为该环正面积；`loops` 按输入下标；`childIndexes` 升序。
- `parentIndex` = 包含它的最小面积环；根 `null`。
- `regions`：每个偶数深度环一项（按 `outerIndex` 升序）：`{outerIndex, holeIndexes, islandIndexes, outer, holes, outerArea, holeAreas, area, bounds}`；
  `holes` 为**直接**奇数深度子环（CCW→CW）；`area=outerArea−ΣholeAreas>0`；`islandIndexes` 为这些孔的直接偶数深度子环（它们自身也是 `regions` 项，可有自己的孔）。
- 支持 ≥3 层嵌套（外边界→孔→岛→岛内孔）与多个独立外环/森林。总边数 >20,000 → `INVALID_FIELD_VALUE @ /operands`（无 objectId；**操作级例外**：不沿用 options.path(s)/objectId，见 §3）。

### 4.4 布尔/裁剪（`unionPolygons` / `intersectPolygons` / `differencePolygons` / `clipPolygons`）
- 统一 `RegionSet`。语义：`union`=A∪B；`intersect`=A∩B；`difference`=A\B；`clip(subject,clip)`=subject∩clip（交语义）。
- 正确处理：分离、相交、包含/被包含、共享边/共享顶点、共线重叠边（相邻正方形并集合并为矩形、不留内部边）、非凸（L/U/槽）、带孔、孔相交、多孔、差集多块/带孔/空、相切孔（顶点 pinch 的孔会向孔内做 ≤τ_res 的微退让以保持严格包含，面积变化远小于面积容差）。
- 仅接触边/顶点的零面积交集视为空：`requireNonEmpty=false` 返回 `{regions:[],area:0}`；`true` → `GEOMETRY_EMPTY_RESULT @ /operands`。
- `Regions` 排序：按 `outer` 环逐点字典序（`outer[0]` 即最小顶点）→ `area` → 首个孔环字典序；孔按环字典序排序。相同输入的输出与 `regions` 顺序字节级确定。
- 内部做面积不变量防御性复核（失败 → `GEOMETRY_NUMERICAL_FAILURE`，不返回不可信结果）。
- **20,000 总边上限**：两个操作数原始边数（含全部孔；显式重复的闭合终点不重复计）之和 >20,000 → 在任何几何计算前 `INVALID_FIELD_VALUE @ /operands`（无 objectId）；恰 20,000 允许，不截断。

### 4.5 `offsetPolygon(polygon, distanceMm, {requireNonEmpty?, objectId?})`
- 正距离沿材料外侧外扩（含孔收缩）；负距离沿材料内侧内缩（含孔扩张）；`0` 返回规范化的原区域。
- 接法：默认 **miter（尖角）**；当接角 miter 距离 > `4·|d|` 时退化为 **bevel（斜切）**。不承诺圆接。
- 无孔凸多边形走 O(n) 直算快路径（miter；锐角超 miter 上限/退化/方向翻转时回退一般路径）。
- 一般路径（**raw 偏移环 + 绕数清理优先，旧算法安全回退**）：
  - **无孔非凸**：先构造 classic raw 偏移环（每个顶点取相邻偏移直线的 miter 交点 M：`|crossU|>1e-15` 且 miter 距离 ≤4|d| 用 M，否则 bevel 取 `[P1,P2]`，近平行取 P1/P2 中点；方向 = 右法向 `(uy,−ux)·d`，外环沿材料左方向向右偏移）；唯一 raw 自交环交给 arrangement，按“总绕数 >0”清理并规范化输出。
    - 正偏移：仅当结果非空且面积 ≥ 原面积−容差才接受，否则回退旧的“区域 ∪ 外法向边条带 ∪ 接角片”并集路径；
    - 负偏移：仅当结果非空、面积 ≤ 原面积+容差且 ≥ 原面积一半才接受（避免过度内缩时 raw 环反转产生的伪中央块被当有效区域），否则回退旧补集对偶 `B \ dilate(B \ M, |d|)`（B 为包含原区域的大包围矩形）。
  - **带孔**：沿用旧的并集路径（正=区域 ∪ 边条带 ∪ 接角片；负=补集对偶）。孔边界的“材料外侧”即孔内 → 正偏移孔收缩、负偏移孔扩张；孔被填实/切穿时按无孔/空结果语义处理。
  - raw 清理与旧算法在矩形、L/U、带孔对照上结果一致；部分随机凹形上二者可能有差（均为合同允许的合法偏移接法），均满足可观察不变量（正偏移 ≥ 原面积−容差、负偏移 ≤ 原面积+容差、环合法、空结果语义）。
  - **分步复合（大距离，无孔非凸）**：`safeStep = 0.65·sqrt(area/edgeCount)`；若 `|d| > safeStep`：首步 `sign·min(|d|, safeStep)`，之后 `allow = max(0.65·sqrt(curArea/curEdges), |prevStep|·6)`、`step = sign·min(|remaining|, allow)`；每步复用单步逻辑（凸 → O(n) 快路径，否则 raw 优先+回退）；正向中间结果若仍有后续步，用 `simplifyCollinear(ring, 0.0035·step)` 删除微折角并 `normalizeRegionInternal` 复验（不改变最终不变量，输出顶点数可少于单步 miter，例如星形 +5/+10 约 91 顶点）；支持中间多区域（负向分裂）；步数上限 64，超限 `GEOMETRY_NUMERICAL_FAILURE`。`|d| ≤ safeStep` 保持单步结果（星形 +1.5/−1 与 L/U 现有结果/性能不变）。
- 亚容差：`|distanceMm| ≤ 100·τ_len (=τ_res)` 时视为数值噪声，返回规范化原区域（面积差不超容差）。
- 不变量：正偏移结果面积 ≥ 原面积−面积容差（并集不得为空/丢面积，否则 `GEOMETRY_NUMERICAL_FAILURE`）；负偏移面积 ≤ 原面积+面积容差；空结果按 `requireNonEmpty`；
  输出环规范、简单、孔严格在内外环/互不接触；允许内缩分裂为多块。非有限距离/溢出 → `GEOMETRY_NUMERICAL_FAILURE @ /operands`；非 number → `INVALID_ARGUMENT`。
- 输入总边数 >20,000 → `INVALID_FIELD_VALUE @ /operands`。

### 4.6 `intersectCurves(curveA, curveB, {requireNonEmpty?, path?, objectId?})`
返回 `{kind:'points'|'none'|'overlap', points:[{x,y,multiplicity:1|2}], overlap?}`：

- `kind==='points'` 当且仅当 `points.length>0`；`none` 时 `points:[]` 且无 `overlap`；`overlap` 时 `points:[]` 且有非空普通对象 `overlap`。
- 支持六种组合：line-line、line-circle、line-arc、circle-circle、circle-arc、arc-arc。
- 每个返回点对两条来源曲线残差 ≤ `τ_res`；圆弧只接受其 CCW 区间内（端点/闭区间按 `τ_len`，角度容差 `τ_len/r`）。
- 两候选解距离 ≤ `2τ_len` 合并为 1 点、`multiplicity:2`（含相切）；实交两点距离 > `2τ_len` 时返回两点、`multiplicity:1`，按 `(x,y)` 字典序。
  **可分辨的近切两实交（间距 >2τ_len，即使仅几十~几百 τ_len）按 ① 返回两点**：仅当候选无法稳定算出（判别式符号在浮点噪声下丢失而最近距离 ≤τ_len、或候选残差 >τ_res）才报 `GEOMETRY_NUMERICAL_FAILURE`；不再用比 2τ_len 更宽的误差估计拒绝可分辨实交。
- 无满足残差交点且最近距离 > `τ_len` → `none`；**无解/候选被定义域滤掉后最近距离 ≤ `τ_len`（近切二义性）→ `GEOMETRY_NUMERICAL_FAILURE`**，不猜造交点。
- `overlap`：`{type:'collinear', start:[x,y], end:[x,y], length}`（直线段共线正长度重叠，端点排序）；或
  `{type:'coincident', curveTypes:[...], center:[x,y], radius, angularOverlapDeg}`（同圆/重合圆、同圆上的弧区间有正长度重叠，含跨 0°/360° 接缝）。
  - **任意正长度重叠（大于浮点噪声 ~64·EPS·S，不再按 ≤2τ_len 折叠）→ `overlap`**，`points=[]`；`length`/`angularOverlapDeg` 报告该重叠量。
  - 仅零长度/精确端点单点相接不算 overlap（返回该点）：共线端点单点相接（或共线端点间隙 ≤`τ_len` 的容差相触，按合并重根）→ 1 点、`multiplicity:2`；共线间隙 >`τ_len` → `none`（如 0.25τ→点，1.5τ/2.1τ→none）。
  - **同圆两弧的 0°/360° 接缝公共端点按圆周区间归一正确返回**（如 0..180 与 180..0/180..360 → (−5,0),(5,0) 两点；0..90 与 180..0/180..360 → (5,0)；270..360 与 0..90 → (5,0)）。
  - 同圆两弧仅端点相触（非相切/非重根）→ `multiplicity:1`（重数 2 保留给相切/合并重根）；两弧端点间隙 ≤`τ_len` 按容差相触单点（mult 1），>τ_len → `none`。
  - overlap 非错误（即使 `requireNonEmpty=true`）。
- 零半径/负半径、`sweep=0`、线段长度 ≤`τ_len` → `GEOMETRY_DEGENERATE @ 该操作数路径`；形状/类型错 → `INVALID_ARGUMENT`；非有限输入、**或极值有限弧角导致派生 `sweep/startRad/endRad/端点` 非有限（溢出）** → `GEOMETRY_NUMERICAL_FAILURE`。
- `requireNonEmpty=true` 且 `kind==='none'` → `GEOMETRY_EMPTY_RESULT @ options.path`（缺省 `/operands`）。

### 4.7 `extractContours(segments, {requireNonEmpty?, path?, objectId?})`
- 输入应是**已按交点拆分的平面直线图**：端点按 `τ_len` 合并为图顶点，重复无向边去重（含反向/整边重复）；零长段（合并后）忽略。
- 若存在未拆分的中段穿越、T 形接点未分段（端点落在另一条边内部）、部分重叠共线边（含共享端点后回折重叠）→ `GEOMETRY_SELF_INTERSECTION @ options.path`（不输出错误的面）。
- 用半边面遍历（face-on-left）提取**所有有界面**：面积 > `τ_area` 的逆时针闭合环；不返回外部无界面；悬挂枝/桥的来回尖刺被剔除，不产出开链；重复顶点处拆成简单环（桥连双环 → 外环 + 内环两个 CCW 轮廓）。
- 每个返回环经 `normalizeRingCore` 规范化校验（CCW、起点最小、无重复/闭合尾点、简单、不自交、面积>0）。
- 输出 `contours` 排序：按环逐点字典序（`contour[0]` 最小顶点优先）→ 长度。无返回环时 `{contours:[]}`（不自动算错）；`requireNonEmpty=true` → `GEOMETRY_EMPTY_RESULT @ /operands`。
- 原始段数 >20,000（先于几何计算）→ `INVALID_FIELD_VALUE @ /operands`（无 objectId）。

### 4.8 复用桥接
- `transformContour(points, placement={}, options={})`：先规范校验输入 → 用 `parts/helpers.js` 的 `polyline(points,{closed:true})` 构造闭合 polyline →
  **实际调用** `placeEntities([entity], {position, rotation, scale})`（缩放→旋转→平移）→ 再 `normalizeContour` 成 CCW 规范环。
  `scale` 必须有限且 >0（≤0 → `GEOMETRY_DEGENERATE`；非有限 → `GEOMETRY_NUMERICAL_FAILURE`）；`position/rotation` 类型错 → `INVALID_ARGUMENT`，非有限 → `NUMERICAL_FAILURE`；溢出后非有限 → `NUMERICAL_FAILURE`。
  与“直接调用 helpers 后规范化”的结果深等（测试对照）。
- `gearContour(params, context, options={})`：**实际调用** `parts/involute.js` 的 `gearOutline(params, context)`，仅把闭合尾点/方向规范化为 CCW 规范环（不重算渐开线、不改 `parts/**`）。
  `options.path`（缺省 `/operands/0`）与 `objectId` 透传规范化错误；齿形内核自身的非法参数错误原样传播。

## 5. 算法与实现选择（非合同约束）

- `ring.js`：相邻合并 + 空间哈希查非相邻重复顶点 + AABB 树查非相邻边接触（`segmentsClose`，容差 `τ_len`）；带局部原点的 shoelace 面积（每步有限性检查）。
- `arrangement.js`（舍入无关的平面安排叠加，布尔/裁剪/偏移的统一底座）：
  1. 全部环边端点吸附到共享顶点表（空间哈希，合并阈值 `τ_len`，按输入顺序确定代表坐标；不圆整输出坐标）。
  2. 静态 AABB 树找候选边对 → 求交点 / 端点落线 / 共线重叠端点 → 每条原始边在内部参数处分裂（端点事件天然存在，避免邻接边共端点时的事件分配）。
  3. 极短子边（≤`τ_len`）并查集折叠 → typed 数组 + 索引排序把同 `(minVid,maxVid)` 的原子无向边合并，记录来源环与方向（单整数 cover 编码 `(loop<<1)|(dir>0?1:0)` + 可选 `cs` 数组；**不使用 Map<key,entry> 或逐 cover 对象**）。
  4. 绕数按“面”传播（**不再对每条原子边建/查逐边 WindingIndex**）：对全部半边做“面在左”遍历（first-clockwise-from-twin，出边邻接用 CSR typed 数组）得到边界环；跨原子边的跳变约束 `W(cycle(2i)) = W(cycle(2i+1)) + jump_g(i)`（`jump=Σdir`，对任意闭合有向曲线包括自交曲线成立）→ 对约束图连通分量做 **每分量一次** 代表点绕数查询（直接扫描原始 `loopDefs`）+ BFS 传播；每条原子边两侧绕数查表 → 分组材料归属 `W>0`。A/B 各组独立 → 真值表决定边是否属于结果边界及方向（材料在左）。
  5. 重复顶点处把弱简单环拆成简单环；正面积为外环、负面积为孔。
  6. `assembleRegions`：输出环 `simplifyCollinear`（仅合并严格共线冗余点）→ `normalizeRingCore` 复验 → 孔归属最小包含外环 → 接触孔微退让（向孔内，累计 <τ_res）→ 确定性排序。
- 布尔/裁剪：A、B 各为一个分组，材料归属真值表 `union=A∨B`、`intersect=A∧B`、`difference=A∧¬B`、`clip=A∧B`。
- 偏移：见 §4.5。无孔非凸且 `|d| > safeStep = 0.65·sqrt(area/edgeCount)` 时走**分步复合**（与尺度无关、无形状特判）：首步 `sign·min(|d|, safeStep)`；之后 `allow = max(0.65·sqrt(curArea/curEdges), |prevStep|·6)`，`step = sign·min(|remaining|, allow)`；每步仍用单步逻辑（当前区域为凸 → O(n) 快路径；否则 raw 优先 + 旧算法回退）；正向中间结果在仍有后续步时用垂距 `≤0.0035·step` 的 `simplifyCollinear` 做轻微圆角简化（只删微折角，满足最终面积/规范不变量）；步数上限 64，超限/发散 → `GEOMETRY_NUMERICAL_FAILURE`。负向中间结果不简化。`|d| ≤ safeStep`（含星形 +1.5/−1 与常规 L/U）保持原有单步结果/性能。
- arrangement 的内存/性能取向（不改语义）：面遍历 + 约束图 BFS 绕数传播（每连通分量一次代表点绕数，直接扫描原始 `loopDefs`）；cover 单整数编码；分裂事件扁平数值数组；子边/原子边 typed 数组 + 索引排序；出边邻接 CSR typed 数组。叠加 raw 偏移环优先后，极密高交叉星形的大距离偏移也能在预算内（+1.5≈0.33s/425MiB；+5/+10 分步后≈0.3s/436–444MiB；−5/−20≈0.28s/445–457MiB；见 §8）。
- `curves.js`：按支持（直线/圆）解析求交 + 定义域（线段参数/弧 CCW 区间）过滤 + 候选合并/重数（两候选距离 ≤2τ_len 合并为 `multiplicity:2`；同圆非相切端点接触 `multiplicity:1`）+ 残差复验 + 最近距离判定 none/数值失败；`(r−h)(r+h)` 形式求半弦长；**两实交间距 >2τ_len 即按①返回两点，不再用 64·EPS·S 宽的误差守卫拒绝可分辨实交**（仅在判别式/残差无法稳定时 `NUMERICAL_FAILURE`）；弧派生 `sweep/startRad/endRad/端点` 非有限 → `NUMERICAL_FAILURE`；同圆重叠按圆周 0≡360 区间归一。
- `extract.js`：顶点合并/边去重 → AABB 树查未拆分接触 → 半边面遍历 → 回溯尖刺剔除（链表 O(E)）→ 重复顶点拆分 → 正面积 >τ_area → 规范复验 → 字典序排序。
- `bridge.js`：直接 import `parts/helpers.js`、`parts/involute.js`，无算法复制。

## 6. 确定性与副作用

- 无随机数、无时间/环境依赖（仅数值）；所有排序用显式比较器（字典序/面积/输入序），Map 迭代按插入顺序（输入顺序确定）。
- 同输入重复调用返回相同结构化输出（`JSON.stringify` 字节一致）；成功/失败均不修改输入数组/对象（不写隐藏状态）。
- 不在输入上附加 path/objectId；错误自带调用方给的 path/objectId。

## 7. 限制与未支持边界（如实）

- 布尔/裁剪/偏移只处理**简单多边形环**（外环 + 严格内部孔）；不直接处理圆弧/样条边界、自交输入、重合/共享边界当作合法输入的“未规范化”情形（会先规范化/报错）。
- `normalizeRegion`/`classifyLoops` 的严格规则：孔不得与外环/其它孔接触；布尔/偏移输出遇到顶点 pinch 会做 ≤τ_res 的微退让以维持严格性（面积变化在容差内，已测试）。
- `offsetPolygon` 不提供圆接/斜接样式选择（固定 miter + >4d 退 bevel）；不承诺病态/极高亏格造型；极小数距离（≤τ_res）返回规范原区域。
- **性能**：任务卡最小性能集合（4,000 边规范化、4,000 边**凸**多边形外偏移、20,000 总边两简单环 intersect）、4,000 边带孔（2000 外环 + 2000 偏心孔）外偏移、以及独立审计指出的 **4,000 边极密非凸星形（r=70/100）** 的 `+1.5 / −1 / +5 / +10 / −5 / −20 mm` 现均在预算内（见 §8：+1.5≈0.33s/425MiB；+5≈0.31s/436MiB；+10≈0.32s/444MiB；−5≈0.28s/445MiB；−20≈0.28s/457MiB；均 warmup=2、采样 7 独立进程）。其余未逐一测量的更大/更病态输入仍可能接近预算；不静默截断或放宽容差，不承诺任意造型的跨机性能。
- 分步复合的中间正向简化（垂距 ≤0.0035·step）是算法接法选择：+5/+10 的最终顶点数可能少于单步 miter（如星形 +5/+10 输出约 91 顶点 vs 单步 12000），面积仍 ≥ 原面积−容差、环规范；合同 §6.2.6 不规定接法，不同合法接法结果不得判失败。
- 近切/近平行在 τ_len/τ_res 内的二义性按合同报 `GEOMETRY_NUMERICAL_FAILURE`（不猜造点/不冒充无解/不冒充 overlap）；可分辨两实交（间距 >2τ_len）不再误拒（见 §4.6）。
- 本轮不把几何校验注入 `cad_project`/`lib/drawing`（D-10-04）；`cad_project` 尚未对 N-GEOM 夹具拒绝，验收证据仅为纯函数层。
- 不支持：椭圆/样条/多段线 bulge、三维、布尔多操作数（可组合两次）、开轮廓偏置、`intersectCurves` 的 `angleUnit` 非 `deg`、自交输入、孔之间嵌套（`normalizeRegion` 拒绝；嵌套材料岛用 `classifyLoops`）。

## 8. 性能证据（同机实测，非跨机保证）

证据文件：`中间/v0.52.0/10/logs/impl-perf.json`（脚本 `中间/v0.52.0/10/impl/perf-geometry-kernel.mjs`；
单进程热缓存、顺序用例、每项 warmup=2、采样 ≥5、`performance.now()`、每次迭代后采样 `process.memoryUsage().rss`、nearest-rank 分位）；
星形回归另有独立进程证据 `中间/v0.52.0/10/logs/impl-perf-star-plus.json`、`impl-perf-star-minus.json`（+1.5/−1；warmup=2、采样 7；复跑 `node 10/tools/lead-geometry-star-perf.mjs --which=plus|minus --out=...`）与 `impl-perf-star-sweep.json`（+5/+10/−5/−20；脚本 `10/impl/perf-star-sweep.mjs`，每距离独立子进程 warmup=2、采样 7）。
参考机：Node v24.17.0，win32 x64，12th Gen Intel Core i7-12700H（20 逻辑核），31.6GiB。
本轮修订后实测（2026-12-22，当前落盘树）：

| 用例 | 输入边 | 采样数 | P50 ms | P95 ms | max ms | 采样最大 RSS MiB | 预算内 |
|---|---:|---:|---:|---:|---:|---:|:--:|
| `normalize-4000-vertex-ring` | 4,000 | 11 | 5.31 | 6.57 | 6.57 | 90.11 | 是 |
| `offset-4000-convex-outward-1mm` | 4,000 | 7 | 12.94 | 13.72 | 13.72 | 112.21 | 是 |
| `intersect-20000-edges-two-simple-rings` | 20,000 | 5 | 66.61 | 75.93 | 75.93 | 310.39 | 是 |
| `offset-4000-with-hole-outward-0.5mm`（额外） | 4,000 | 5 | 132.34 | 149.74 | 149.74 | 329.30 | 是 |
| `star4000 +1.5mm`（独立进程） | 4,000 | 7 | 327.46 | 394.22 | 394.22 | 425.40 | 是 |
| `star4000 −1mm`（独立进程） | 4,000 | 7 | 215.81 | 320.47 | 320.47 | 377.99 | 是 |
| `star4000 +5mm`（分步，独立进程） | 4,000 | 7 | 311.67 | 341.35 | 341.35 | 436.26 | 是 |
| `star4000 +10mm`（分步，独立进程） | 4,000 | 7 | 320.99 | 344.91 | 344.91 | 444.17 | 是 |
| `star4000 −5mm`（分步，独立进程） | 4,000 | 7 | 277.72 | 317.58 | 317.58 | 445.00 | 是 |
| `star4000 −20mm`（分步，独立进程） | 4,000 | 7 | 282.16 | 322.26 | 322.26 | 456.83 | 是 |

（前四行取自 `impl-perf.json`（`globalMaxSampledRssMiB=329.3`）；星形 +1.5/−1 取自 `impl-perf-star-plus.json`/`impl-perf-star-minus.json`；+5/+10/−5/−20 取自 `impl-perf-star-sweep.json`。详细 `samplesMs`/`samplesRssMiB`/环境见各 JSON。星形面积：+1.5 → 31425.4086（1 region、外环 12000）、−1 → 15391.5139（2000 顶点）；+5 → 33623.6624（91 顶点）、+10 → 36952.9848（91 顶点）、−5 → 13899.6467（2000 顶点）、−20 → 8337.5059（2000 顶点）——均为 1 region、规范 CCW，正偏移 ≥ 原面积 21991.1395、负偏移 ≤ 原面积。）
预算：P50/P95 ≤2,000ms、任一次 ≤5,000ms、采样最大 RSS ≤512MiB。lead 的独立性能门（4 个用例，同进程）在本实现上 4/4 通过；`lead-geometry-star-perf`（plus/minus，独立进程）在本实现上均 `withinBudget=true`；`lead-geometry-audit-regressions` 5/5。结果依赖运行环境，对更大/更密/更病态的输入请按上节风险边界评估。性能烟测同时内嵌在 `scripts/test-geometry-kernel.mjs` 的 G31（BND-06/BND-07 各 <5s 断言）。

## 9. 自测

```powershell
node scripts/test-geometry-kernel.mjs
```

自包含纯 ESM（仅 Node 内置 + `lib/geometry` + 为复用验证导入 `parts/helpers.js`/`parts/involute.js`）；不读 `中间/`、不启 AutoCAD/worker/网络、不依赖绝对路径。
输出每组 PASS/FAIL、失败明细与尾行 `GEOMETRY_KERNEL_TESTS groups=.. passed=.. failed=.. assertions=.. durationMs=..`；成功 exit 0，失败非零。
覆盖：导出/错误形状/路径/objectId 条件、规范化顺序与容差边界、自交/退化/溢出反例、区域/孔/岛 3–4 层嵌套、森林与 paths 定位、
并/交/差/裁剪面积不变量 + 独立格点单元枚举 oracle（含孔/共边/接触/多块）、六类曲线求交（两点/相切/无解/端点/弧跨 0°/重合 overlap/近切数值失败/可分辨近切两实交/同圆弧 0°/360° 接缝/极端弧角/重叠与间隙 τ_len 边界/残差）、
偏移正负/带孔/凹形/槽闭合/薄条/凸解析面积/种子星形 fuzz（含 raw 偏移清理与旧算法回退路径）/star4000 多距离分步偏移（G32：+5,+10,−5,−20 及 ±1.5/−1 单步回归）、轮廓提取（单面/多面/嵌套/桥/悬挂枝/未拆交拒绝/上限）、20,000 与 20,001 边界、
BND-06/BND-07 性能烟测、确定性、深冻结输入只读、`transformContour`/`gearContour` 实际复用对照。
实现者自跑结果（见 `10/logs/impl-test-summary.json` 与 `impl-test-geometry-kernel.log`）：exitCode=0，**groups=35，assertions=35,212**，`durationMs≈3446ms`（wall≈3592ms；G32 的星形多距离调用占大部分）。
