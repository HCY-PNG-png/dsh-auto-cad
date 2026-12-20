# v0.51.0 可观测与查询 · 整版验收记录（C0–C5）

> 日期：**2026-12-20**　｜　范围：**v0.51.0「可观测与查询」C0–C5**（C0 基线/口径、C1 预览、C2 查询、C3 体检、C4 LISP、C5 收口）
> 状态：**C0–C5 已完成并已发布 v0.51.0（2026-12-20）**。用户于 2026-12-20 明确授权发布；功能提交 `5fd7e13` → 发布说明 `2b8c5fe` → 发布提交 **`867eab0`**（annotated tag `v0.51.0`，tag 对象 `94268adf…`）；GitHub/CNB Release 与 npm `latest=0.51.0` 均已回读，详见 §9。以下最终门禁数字采集自发布前最终树；随后 `release.mjs` 在 bump 到 0.51.0 的树上又跑了一遍完整离线测试（全绿，见 `release.log`），代码与测试零改动。
> 依据：本地任务清单 `v0.51.0-可观测与查询-任务清单.md`（gitignore，不随公开仓库发布）、[C0 口径冻结](../../中间/v0.51.0-c0/口径冻结.md)（F-01–F-06）、[C0 验收矩阵](../../中间/v0.51.0-c0/验收矩阵.md)（C1-01…C4-04、R-01…R-06）、`升级方案.md` §8/§13/§14/§19/§21.8–§21.11。
> 基线：`HEAD 928bad8` / `package.json 0.50.1`；工具 **39** / core **17** / 面板路由 **16** / worker op **42**；工具面 **33,461 / 33,500**（描述 3,852 + schema 29,609，余 39）。C0 只读基线保存在 [中间/v0.51.0-c0/](../../中间/v0.51.0-c0/验收记录.md)，不随当前树改写。
> 各阶段完整验收记录：[C0](../../中间/v0.51.0-c0/验收记录.md)｜[C1](../../中间/v0.51.0-c1/验收记录.md)｜[C2](../../中间/v0.51.0-c2/验收记录.md)｜[C3](../../中间/v0.51.0-c3/验收记录.md)｜[C4](../../中间/v0.51.0-c4/验收记录.md)｜C5 证据在本目录同名 `中间/v0.51.0-c5/`。

## 1. 一句话结果

把插件从「人能看出图」推进到「模型能可靠读取、定位和验证」：`cad_preview` 的窗口、映射与缓存可信；`cad_query` 的大结果可翻页且截断后仍是合法 JSON；`cad_inspect` 用 AutoCAD 实测文字框并新增越界/过长引线/放宽的圆重叠检查；`cad_lisp` 返回值能自证文件大小、行数与执行前后图元增量。**不新增工具、不新增画图能力、不改变 39/17/16/42 与 24/13/6 的判决口径**；同时把未发版的 **DSH 0.3.0-rc.4 适配**并入本版发布说明。

## 2. 范围、冻结口径与不做

- **C1 预览（F-01）**：`window` 真 1:1 窗口渲染（AutoCAD 2026 真机门通过后才把 `auto` 默认切到 `worker-window`；`DSH_AUTO_CAD_PREVIEW_WINDOW=auto|worker|crop`，`crop` 一版回退）；映射诚实化（`display`/`limits`/旋转无假映射）；越界 `PREVIEW_WINDOW_OUTSIDE_EXTENTS`、空图 `PREVIEW_NO_EXTENTS`；`extentsAt`、`cache.ageMs`、缓存 key 纳入 extents、`refresh:true` 先 `Regen` 再读范围；错误/警告带目标图纸名与上游 warnings。
- **C2 查询（F-02/F-06）**：`what="text"` 的 `total/maxChars/nextOffset/done` 字符预算分页（默认 16000、上限 40000、UTF-16 最长前缀、首条必给、键序在 `matches` 前）；`what="entities"` 的 `total/matched/returned/summary` 与 X1 修复（无命中页不原地打转）；`renderResult` 超 `MAX_TEXT=12000` 输出合法 JSON（只裁顶层数组、`omitted`、`budgetExceeded`，元数据与 `warnings` 不丢，分页游标同步）。
- **C3 体检（F-03/F-04）**：`review.lsp` 为 TEXT/MTEXT 追加 `vla-GetBoundingBox` 实测框（列 20）与 ARC 起止角（列 21/22），宿主实测优先/受控估算降级；压线取消「疑似/confidence/skippedRotated」并保留 0.3 mm 与图层排除；图幅识别 frame 优先于 extents；新增 `entity-outside-sheet`（>0.5 mm）、`leader-too-long`（>1.5×图幅短边）；`circle-overlap` 放宽到半径差 ≤20% 并报 `overlapRatio`。四项均 warning。
- **C4 LISP（F-05）**：`lineCount`、`entityDelta`、`fileBytes`；file 模式返回顶层摘要且不再有 `result`；空/仅空白在备份与执行前 `LISP_FILE_EMPTY` 拒绝，失败不伪造字段；`entityDelta` 读不到为 `null` + `LISP_ENTITY_COUNT_UNAVAILABLE`；`sourceLen` 保留但 deprecated。
- **并入本版**：DSH 0.3.0-rc.4 适配（原 v0.50.2 草案未单独发版；`VERIFIED_DSH_VERSION=0.3.0-rc.4`，RC1–RC3 继续按同核心兼容，0.2.x / 0.3.1+ 拒绝）。
- **明确不做**：v0.52.0 通用图纸底座、二维 IR、几何内核、自动标注/BOM；不趁机重写出图/预览/查询/体检架构；不删或放宽既有回归断言（因语义变化失效的旧断言按新语义改写并留痕）；不改 `cad_finalize` 13 项、`cad_deliver` 24 项、齿轮六项判定；不做 Orca worktree 试点。

### 2.1 冻结口径 F-01–F-06（摘要；完整版见 C0 口径冻结）

| 编号 | 冻结要点 | 落地阶段 |
|---|---|---|
| F-01 | window 只配 `view=extents` 且 rotation=0；真窗口先真机门再切默认；`windowMode`/`mappingBasis`/`sizeUpgraded`/`extentsAt`/`cache.ageMs`；两个错误码；真实窗口与 crop 的像素/映射口径分开 | C1 |
| F-02 | text：`limit` 默认 50、`maxChars` 默认 16000 上限 40000、首条必给、键序；entities：limit 1..1000、`total/matched/summary` 统计全量 matched、X1 无命中须前进；两套 offset 语义写入 schema 与文档 | C2 |
| F-03 | 图幅优先从轴对齐闭合矩形图框识别（2% 容差、多候选取最大），否则 extents 2% 标称矩形；`overflow > 0.5 mm` 才报；ARC 无角度跳过、INSERT/DIMENSION 不参与；`summary.outsideSheet={tested,skipped}` | C3 |
| F-04 | 实测框 `bbox:[xMin,yMin,xMax,yMax]` 优先；`summary.textBoxes={measured,estimated,skipped}`；压线无 `confidence/skippedRotated`/「疑似」，保留 0.3 mm 与图层排除；圆重叠半径差 ≤20%、严格部分相交、`overlapRatio`=交叠面积/小圆面积；两项新检查 warning | C3 |
| F-05 | file 模式顶层摘要无 `result`；`fileBytes` 仅 file；`entityDelta=after−before` 整图 `(sslength (ssget "_X"))`；`lineCount` 统一换行口径；`sourceLen` 保留并 deprecated；失败不伪造 | C4（schema 描述标 deprecation 在 C5 等长完成） |
| F-06 | 超 `MAX_TEXT` 合法 JSON、非数组元数据原样、仅裁顶层数组最长前缀、`omitted`、至少 1 条（允许超限并 `budgetExceeded:true`）；text 裁后 `nextOffset=offset+n,count=n,truncated:true,done:false`；entities 裁后 `nextOffset=被裁首条 index,returned=n` | C2 |

## 3. 交付内容（C1–C4 + RC4 适配）

### 3.1 C1 预览 window / extents 一致性

- `cad_preview` 的 `window` 默认走真窗口 `worker-window`（`-PLOT _W` 直接出窗口 PNG，`_PLOT _W` 期间临时切 World UCS 并恢复）；`auto` 运行时失败可带 `PREVIEW_WINDOW_FALLBACK_CROP` 回退 `pixel-crop`，`worker` 强制不降级，`crop` 为一版回退开关。`pixel-crop` 裁切密度 `<4 px/mm` 自动沿 `hd→fhd→qhd→4k→8k` 提升 `size`（阈值用原始 extents；到顶/显式 media 不足给 `PREVIEW_WINDOW_LOW_RESOLUTION`）。
- 映射诚实化：仅 `view="extents"`、`rotation=0` 且真有映射时返回 `scale/pixelsPerMm/origin/sourceExtents`；`display`/`limits`/旋转删除全部映射字段，给 `mappingBasis:"none"` + `PREVIEW_MAPPING_UNAVAILABLE`。
- 越界/空图：`PREVIEW_WINDOW_OUTSIDE_EXTENTS`（容差 1e-6 mm、边界相等成功、写 PNG 前报错，附目标图纸名/窗口/extents/上游 warnings）；`PREVIEW_NO_EXTENTS`（含可行动建议、不再「重载插件」）；`PREVIEW_INVALID_EXTENTS`/`PREVIEW_INVALID_IMAGE`/`PREVIEW_REFRESH_FAILED` 明确错误。
- 缓存：key 纳入实际 extents（`toFixed(9)` 归一，吸收 JSON 末位约 `5e-13 mm` 噪声；`4e-7 mm` 真实变化必 miss；亚纳米同桶为已披露 Low）与窗口路径；`extentsAt` ISO-8601 UTC 毫秒；`cache.ageMs` 成功恒数字；`refresh:true` 跳过缓存并由 worker 先 `Regen` 再读 `EXTMIN/EXTMAX`。
- 证据：[C1 验收记录](../../中间/v0.51.0-c1/验收记录.md)、[real-gate-evidence.json](../../中间/v0.51.0-c1/real-gate-evidence.json)（历史原件）、C5 复跑 [real-c1-preview.log](../../中间/v0.51.0-c5/real-c1-preview.log) 与 `real-c1/` 原始 JSON/PNG。

### 3.2 C2 查询分页与 summary

- `what="text"`：`total/truncated/nextOffset/done` 在 `matches` 之前；`limit` 默认 50、`maxChars` 默认 16000（1–40000 钳取）；预算只数本页 `matches[].text` 的 UTF-16 码元之和、最长连续前缀、首条必给（可超预算）；`offset ≥ total` 空页 done。
- `what="entities"`：`total`（当前布局主图元全部，不随过滤/分页变）、`matched`（全量过滤命中；带 window 超 12000 候选上限时为去重下界 + warning）、`returned`、`summary:{byType,byLayer}`（统计全部 matched）；X1：无命中页不原地打转，续页最终收齐、不重不漏；`limit:0`/负数钳到 1。
- `renderResult`（全部 39 工具）：≤12000 原样；超限合法 JSON，只裁顶层数组（按序列化长度降序、最长前缀），`warnings` 与其它元数据原样，`omitted` 精确，至少留 1 条，单条/元数据超限 `budgetExceeded:true`；`cad_query` 的 `matches/entities` 被裁后同步 `count/returned`、`nextOffset`、`truncated/done`，续页不重不漏。
- schema/文档：`cad_query` 新增 `maxChars`（integer 1..40000）与 `summary`（boolean）；`limit`/`offset` 文案写清两套语义；为容纳文案 C2 同步瘦身既有描述，工具面 33,486/33,500。
- 证据：[C2 验收记录](../../中间/v0.51.0-c2/验收记录.md)、[real-query-evidence.json](../../中间/v0.51.0-c2/real-query-evidence.json)、C5 复跑 [real-c2-query.log](../../中间/v0.51.0-c5/real-c2-query.log)（证据副本 [real-query-evidence.json](../../中间/v0.51.0-c5/real-query-evidence.json)）。

### 3.3 C3 `cad_inspect` 实测框与越界

- `review.lsp`：列 0–19 原序不动，追加列 20 `bbox`（TEXT/MTEXT 实测 `[xMin,yMin,xMax,yMax]`，`vl-catch-all-apply` 单条失败不打断）、列 21/22 ARC 起止角（度）；原生 LEADER 顶点复用列 14 `points`；worker 对 19–22 列做越界保护与有限/有序校验。
- 宿主：实测框有效即用（旋转/缩放/宽度因子/对齐已算入）；仅未旋转或无 rotation 才估算；旋转无框跳过并计入 `summary.textBoxes.skipped`；`text-line-overlap` 去掉 `confidence/skippedRotated/疑似`，改带 `bboxSource/measuredBoxes/estimatedBoxes`，保留 0.3 mm 阈值、800 框/8000 线、FRAME/DEFPOINTS/关闭冻结层排除。
- 图幅与检查：`summary.sheet={name,width,height,source,rect}`（frame 优先：四条 LINE 闭环或闭合恰 4 顶点轴对齐多段线，0.01 mm 轴/角容差、A0–A4 横纵 2%、多候选取面积最大；否则 extents 2% 锚定最小角）。`entity-outside-sheet` warning（LINE/POINT/CIRCLE/ARC 真部分弧/`*POLYLINE` 2D 顶点/可定框 TEXT/MTEXT；`overflow>0.5+1e-9 mm`；INSERT/DIMENSION/HATCH/LEADER 跳过入 `outsideSheet={tested,skipped}`）；`leader-too-long` warning（原生 LEADER 折线长 `>1.5×短边+1e-9`，A3 445.5 mm）；`circle-overlap` 任意半径（`|r1−r2|/max≤20%`、严格部分相交 0.01 mm 带）并报 `radiusA/radiusB/overlapRatio`。四项不影响 `healthy`，`overlapChecks:false` 只关文字压线与圆重叠。
- 证据：[C3 验收记录](../../中间/v0.51.0-c3/验收记录.md)、[real-inspect-evidence.json](../../中间/v0.51.0-c3/real-inspect-evidence.json)、C5 复跑 [real-c3-inspect.log](../../中间/v0.51.0-c5/real-c3-inspect.log)（证据副本 [real-inspect-evidence.json](../../中间/v0.51.0-c5/real-inspect-evidence.json)）。

### 3.4 C4 `cad_lisp` 返回元数据

- code 模式：保留 `result/acadMs/overheadMs/elapsedMs/sourceLen`，新增 `lineCount`（`\r\n`/`\r`/`\n` 各算一个换行，末尾换行不额外加空行；空串 0、仅空白单行 1）与 `entityDelta`（整图 `(sslength (ssget "_X"))` 前后差，可为负）。
- file 模式：顶层摘要 `{loaded:true,file,fileBytes,lineCount,elapsedMs,acadMs,overheadMs,entityDelta,sourceLen,…}`，不再有 `result`；`fileBytes` 为磁盘实际字节数。
- 失败语义：空/仅空白在备份与执行前 `LISP_FILE_EMPTY`；不存在/非 `.lsp`/不可读/运行时报错不返回摘要；计数读不到 `entityDelta:null` + `LISP_ENTITY_COUNT_UNAVAILABLE`（不伪造 0）。
- C5 补充：`cad_lisp` 工具描述在**不改变总工具面**（同长 95 字符、描述合计仍 3,828）的前提下改为「…返回 acadMs 等，sourceLen 已弃用。…」，补齐冻结 F-05 对 schema 描述标 deprecated 的要求；guide/limits/CHANGELOG 均已写明。
- 证据：[C4 验收记录](../../中间/v0.51.0-c4/验收记录.md)、[c4-real-evidence.json](../../中间/v0.51.0-c4/c4-real-evidence.json)、C5 全量真机集成 `6b` 段（[real-worker-integration.log](../../中间/v0.51.0-c5/real-worker-integration.log)）。

### 3.5 DSH 0.3.0-rc.4 适配（原 v0.50.2 草案并入）

`dsh-version.js` 的 `VERIFIED_DSH_VERSION` 更新为 `0.3.0-rc.4`；`COMPATIBLE_DSH_VERSION=0.3.0` 与 `engines.dsh` 范围不变，RC1–RC3 继续 same-base 兼容；README/README.en 徽章、`package.json` 描述、中英文 locale、架构页统一为 RC1–RC4；版本识别与测试已更新。RC4 适配树当时的回归数字为 9,388 ok / 0 FAIL；整版最终数字见 §5。本版是 v0.50.1 之后的下一正式版本，故把原 `v0.50.2` 草案合入 v0.51.0，不再单列版本。

## 4. 验收矩阵对照（C1-01…C4-04 + R-01…R-06）

| 编号 | 必须观察到 | 结果与证据 |
|---|---|---|
| C1-01 | 真窗口路径、切默认门 | ✅ C1 真机门 58 ok（C5 复跑同 58 ok）：3 窗 `worker-window` 仅窗内 3 个标记，墨迹误差 ≤0.593 px，auto 默认 `worker-window`，平移+旋转 UCS 通过且原 UCS 不变。见 [C1 §1](../../中间/v0.51.0-c1/验收记录.md)、`real-c1-preview.log`。 |
| C1-02 | crop 回退 + ≥4 px/mm 升档 | ✅ C1 初轮（2026-12-19）`qhd→4k` 真机升档（legacy scale 5.14239，墨迹误差 ≤0.957 px）；C5 复跑同为 58 ok，对应实测为 legacy scale 5.14254 / 墨迹误差 ≤0.769 px；其余档位/边界/8k 到顶/显式 media 用假 worker 与纯函数覆盖。见 [C1 §2](../../中间/v0.51.0-c1/验收记录.md) 与 `中间/v0.51.0-c5/real-c1/`。 |
| C1-03 | 映射诚实 | ✅ extents-fit/window-plot/window-crop 与 none 四值；display/limits/rotation≠0 无映射键 + warning。见 [C1 §3](../../中间/v0.51.0-c1/验收记录.md)。 |
| C1-04 | 越界显式错误、死分支删除 | ✅ 真机四边边界窗成功、超 0.01 mm 报 `PREVIEW_WINDOW_OUTSIDE_EXTENTS` 且 sentinel 不变；离线四方向；`windowToPixels` 不再夹取。见 [C1 §4](../../中间/v0.51.0-c1/验收记录.md)。 |
| C1-05 | extents 新鲜度 + 缓存 key | ✅ C1 初轮（2026-12-19）真机同窗命中 `ageMs=154` 保留原 `extentsAt`；refresh 必 miss、maxX≈600.039→900.000、新 `extentsAt`；C5 复跑同为 58 ok（实测 ageMs=86、maxX≈600.0042→900.017；`noRefresh` 已见 ≈900.000）；离线 4e-7 mm 必 miss、亚纳米同桶 Low。见 [C1 §5](../../中间/v0.51.0-c1/验收记录.md)、`中间/v0.51.0-c5/real-c1/`。 |
| C1-06 | 无 extents 与错误/警告语义 | ✅ 假 worker daemon/one-shot 双传输保留 warnings；真机空图 `PREVIEW_NO_EXTENTS` 含可行动建议且不产 PNG；成功 warnings 带图纸名前缀。见 [C1 §6](../../中间/v0.51.0-c1/验收记录.md)。 |
| C1-07 | 旧回归不倒退 | ✅ H16/H17/plot-answers/png-tools 旧断言保留并通过（`test-plot-answers` +5 为新增 `_W` 断言）。见 [C1 §7](../../中间/v0.51.0-c1/验收记录.md) 与 §5 全量离线。 |
| C2-01…03 | text 分页 / maxChars / 键序 | ✅ 离线 86 ok；真机 115 ok：3 命中 limit2→2+1 页、60 命中默认 50→50+10、10×100 字 maxChars 350/400/399 精确边界、UTF-16 混合、首条 709>maxChars 10 整条返回；键序在各页及渲染截断后成立。见 [C2 §2](../../中间/v0.51.0-c2/验收记录.md)。 |
| C2-04/05 | 合法 JSON 截断 + 续页 | ✅ 12000/12001 边界、单条超大/元数据超大/顶层数组/多数组/不可序列化/39 工具形状全为合法 JSON；真机渲染截断后 70 text、72 entities 续页不重不漏。见 [C2 §2](../../中间/v0.51.0-c2/验收记录.md)。 |
| C2-06/07 | entities 计数/summary/X1 | ✅ 真机 161 图元无过滤/type/layer/无命中 summary 与 matched 全验；稀疏层 limit1 三页前进、末条后/offset>total 空页 done；12050 行 window cap 下界并集有 warning、done 末页仍准确标记非全量。见 [C2 §2](../../中间/v0.51.0-c2/验收记录.md)。 |
| C2-08 | schema/文档/预算 | ✅ `limit/offset/maxChars/summary` 文案与真机回显；guide 新增 C2 章节；limits 旧「不返回 total」已改；工具面 33,486。见 [C2 §2](../../中间/v0.51.0-c2/验收记录.md)。 |
| C3-01 | TEXT/MTEXT 实测框 | ✅ 真机 15 个有效矩阵对象（TEXT/MTEXT 0/45/90/180°、宽度因子 2×、缩放 2×）全部有效，与 `cad_query bbox` 最大差 0.000045751 mm；空文字无框；清洁框 23 个标题文字全 measured。见 [C3 §2](../../中间/v0.51.0-c3/验收记录.md)。 |
| C3-02 | 压线判定升级 | ✅ 实测框（含旋转）参与，45° 实测文字被线穿过报 1、删线即消失；0.3/0.31 mm 边界、FRAME/DEFPOINTS/关闭冻结排除、锁定/缺表保留、800/8000 上限保留；旧 B6 断言按新语义改写。见 [C3 §2/§3](../../中间/v0.51.0-c3/验收记录.md)。 |
| C3-03 | `entity-outside-sheet` | ✅ 真机清洁 GB A3 框 0 误报；越界 0.5 不报/0.51 报/ LINE overflow 1；extents 被撑大仍优先 frame；ARC 部分弧不误报/可报；INSERT 等跳过入 `outsideSheet`。见 [C3 §2](../../中间/v0.51.0-c3/验收记录.md)。 |
| C3-04 | 圆重叠放宽 | ✅ 真机 r10/r11 d15 → `overlapRatio 0.1929`（独立积分复核）；20% 边界含等号、20.0001% 不算、包含/相切/同心不算。见 [C3 §2](../../中间/v0.51.0-c3/验收记录.md)。 |
| C3-05 | `leader-too-long` | ✅ 真机原生 LEADER 445.5 不报、445.51 报；A4 阈值 315；MULTILEADER/手画线不识别并写入 limits。见 [C3 §2](../../中间/v0.51.0-c3/验收记录.md)。 |
| C3-06 | 来源/汇总/兼容 | ✅ summary 三组计数、`sheet.source/rect`；旧 worker 降级不误报；B6 旧断言改写留痕。见 [C3 §2/§3](../../中间/v0.51.0-c3/验收记录.md)。 |
| C3 独立复审 | 无未关闭 Blocker/High/Medium | ✅ C3 复审 `c3-reviewer` 最终 0/0/0、0 未关闭 Low（初版 L1–L7 + 复核 L8 全关）。见 [C3 独立复审](../../中间/v0.51.0-c3/独立复审.md)、[C3 §5](../../中间/v0.51.0-c3/验收记录.md)。 |
| C4-01…03 | file/code 元数据与失败语义 | ✅ 真机 AutoCAD 2026：216 KiB / 1495 行 fixture → `loaded:true,fileBytes=221184,lineCount=1495,entityDelta=+5` 无 `result`；code +1/0/−1；空/空白/锁不可读/缺失/错扩展/运行错误全部按预期拒绝且不伪造；集成 `6b` 再次通过。见 [C4 验收记录](../../中间/v0.51.0-c4/验收记录.md)。 |
| C4-04 | 工具面与兼容 | ✅ 39/17/16/42 不变；工具面 33,486 ≤ 33,500；`sourceLen` 保留可读；C5 补齐 schema 描述 deprecated 且总面不变。见 §5.3/§5.4。 |
| R-01 | 离线全量回归 | ✅ 见 §5.1（最终数字）；逐套件 exit 0、fail 0。 |
| R-02 | 真 AutoCAD 集成 | ✅ 见 §5.2：C1 58 ok、C2 115 ok、C3 92 ok、C4 由 `DSH_AUTO_CAD_IT=1` 全量集成（含出图）与 `6b` 段覆盖；均在 AutoCAD 2026。 |
| R-03 | 计数与既有判决 | ✅ 39/17/16/42；`cad_deliver` 24（15 error+9 warn）、`cad_finalize` 13、gear 6 项不变；工具面 33,486 ≤ 33,500。见 §5.3。 |
| R-04 | 静态卫生 | ✅ Windows PowerShell 5.1 与 PowerShell 7 双 AST 0 错；worker/LISP 等 ASCII-only 非 ASCII 0；`node --check` 47 个 JS 0 失败；`git diff --check` exit 0。见 §5.3。 |
| R-05 | 独立复审 | ✅ 见 §7（整版独立复审结论与闭环）。 |
| R-06 | 文档与发布 | ✅ 文档同步见 §6；发版状态见 §9（未获授权前为「已完成、待发版」）。 |

## 5. 整版回归（C5.1）

> 以下为**最终树（2026-12-20，独立复审闭环后）**实测；原始日志与可复跑脚本见 `中间/v0.51.0-c5/`，本节数字与 `final-evidence.json` 对应。

### 5.1 离线全量

| 项 | 结果 | 证据 |
|---|---|---|
| 命令 | `npm run test:offline` | — |
| 回归轮（C5 起草期，留痕） | exit 0；37 入口；120.40 s；`ok -` **9,950** / `PASS` 2,795 / `FAIL -` **0**（与 C3 最终树同数） | [offline-full.log](../../中间/v0.51.0-c5/offline-full.log)、[offline-full.meta.txt](../../中间/v0.51.0-c5/offline-full.meta.txt) |
| **最终门禁** | **exit 0；38 入口；119.57 s**（2026-12-20T14:55:33Z→14:57:33Z）；`ok -` **9,976** / `PASS` **2,795** / `FAIL -` **0**；逐套件 38/38 exit 0 且与整链日志一致 | [offline-full-final.log](../../中间/v0.51.0-c5/offline-full-final.log)、[meta](../../中间/v0.51.0-c5/offline-full-final.meta.json)、[offline-final-suites.json](../../中间/v0.51.0-c5/offline-final-suites.json)、[final-evidence.json](../../中间/v0.51.0-c5/final-evidence.json) |
| 套件数 | **38**（C0 33 → C4 34 → C1 35 → C2 36 → C3 37 → C5 38）：C1/C2/C3/C4 四个离线套件 + C5 复审回归 `scripts/test-c5-closure.mjs`（**26 ok / 0 FAIL**，5.17 s）；均接入 `test:offline` | `package.json`、`offline-final-suites.json` |
| 逐套件 | 最终门禁对 `test:offline` 链上每个脚本单独复跑归因：**38/38 exit 0、ok 合计 9,976、PASS 2,795、FAIL 0**，与整链日志一致（较 C3 的 9,950 净增 26 = 新增 C5 closure 套件；C0→C3 的增量见各阶段记录） | `offline-final-suites.json`（[回执日志](../../中间/v0.51.0-c5/collect-final-evidence.log)） |

### 5.2 真实 AutoCAD 2026（`25.1s (LMS Tech)`，简体中文）

| 门 | 命令 | 结果 | 证据 |
|---|---|---|---|
| C1 预览真机门 | `DSH_AUTO_CAD_PREVIEW_REAL=1 node scripts/test-preview-real.mjs` | exit 0；**58 ok / 0 FAIL**；**72.03 s**（证据 JSON 2026-12-20T14:57:45.856Z→14:58:57.743Z）；`failures:0, completed:true`；C5 复审员另独立跑一轮 C1 真机 58 ok/0（node gate 72.933 s，证据在 `reviewer/round2-real-c1/`，c1 原件 24/24 还原） | [real-c1-preview.log](../../中间/v0.51.0-c5/real-c1-preview.log)、[real-gate-evidence.json 副本](../../中间/v0.51.0-c5/real-c1/real-gate-evidence.json) |
| C2 查询真机门 | `DSH_AUTO_CAD_QUERY_REAL=1 node scripts/test-query-c2-real.mjs`（`DSH_AUTO_CAD_C2_EVIDENCE` 指向 c5） | **最终 attempt 2 exit 0；115 ok / 0 FAIL；39.36 s**（证据 15:00:42.510Z→15:01:21.634Z，`failures:0`）。**attempt 1 诚实留痕**：100 ok 后在“新建第二张临时图”处遇 AutoCAD COM 瞬态失败 `不能对 Null 值表达式调用方法`（worker line 686 `$App.Documents.Add()`，非合同断言失败，7.63 s exit 1）；清理 1 张上一轮遗留未保存 Drawing1 后同门单独复跑通过；失败日志/证据保留为 `real-c2-query-attempt1-failed.log` / `real-query-evidence-attempt1-failed.json`，最终状态见 [real-gates-final-status.json](../../中间/v0.51.0-c5/real-gates-final-status.json) | [real-c2-query.log](../../中间/v0.51.0-c5/real-c2-query.log)、[real-query-evidence.json](../../中间/v0.51.0-c5/real-query-evidence.json) |
| C3 体检真机门 | `DSH_AUTO_CAD_INSPECT_REAL=1 node scripts/test-inspect-c3-real.mjs`（`DSH_AUTO_CAD_C3_EVIDENCE` 指向 c5） | exit 0；**92 ok / 0 FAIL**；**7.34 s**（证据 14:59:05.687Z→14:59:12.892Z）；`checks:92, failures:0`（C5 复审员另独立跑一轮 C3 真机 92 ok/0、9.102 s） | [real-c3-inspect.log](../../中间/v0.51.0-c5/real-c3-inspect.log)、[real-inspect-evidence.json](../../中间/v0.51.0-c5/real-inspect-evidence.json) |
| 真机 worker 集成（含出图，不设 `NO_PLOT`） | `$env:DSH_AUTO_CAD_IT='1'; node scripts/test-worker.mjs` | exit 0；**71.23 s**；末行 `ALL WORKER INTEGRATION TESTS PASSED`；实际执行 5 preview、5b export_pdf、6b C4 元数据段（file summary 221184 B / 1495 lines / entityDelta +5；code mode +1）等全部段 | [real-worker-integration.log](../../中间/v0.51.0-c5/real-worker-integration.log)、[real-gates-results.json](../../中间/v0.51.0-c5/real-gates-results.json) |
| 主机/证据处理 | 开跑前清理了上一轮遗留的 1 张未保存 `Drawing1.dwg`（[autocad-cleanup-before.log](../../中间/v0.51.0-c5/autocad-cleanup-before.log)：`open before [Drawing1.dwg,saved:false]` → `open after []`）；各真机门只关闭自己创建的临时图纸；C1 原始证据目录重跑前备份（`prior-c1-evidence/`，24/24 SHA-256 与 c1 原件一致）、重跑后已还原，新证据副本存 `中间/v0.51.0-c5/real-c1/`。**c5 的 C1 证据 JSON 内嵌绝对路径仍为运行当时的 c1 路径（历史目录已还原为初轮原件）**，新产物按同名文件在 `real-c1/` 下核对，见 [real-c1/README.md](../../中间/v0.51.0-c5/real-c1/README.md) 的 pathMap 说明（保留 Low，不影响数值自洽） | — | [run-real-gates.ps1](../../中间/v0.51.0-c5/run-real-gates.ps1)、[autocad-cleanup-before.log](../../中间/v0.51.0-c5/autocad-cleanup-before.log) |

- **平台声明**：所有真机证据来自 **AutoCAD 2026（`25.1s (LMS Tech)`，简体中文）**。**AutoCAD 2027 未跑 C1–C4 真机门与整版集成**；不把 2026 实测写成 2027 已验证。2027 的兼容声明只覆盖既有 v0.50.1 的真实用户反馈与版本/附着/模板目录的静态回归。
- 最终树复跑状态以 [real-gates-final-status.json](../../中间/v0.51.0-c5/real-gates-final-status.json) 为准（原始 runner 输出 [real-gates-results.json](../../中间/v0.51.0-c5/real-gates-results.json) 未改写、保留 C2 首轮 exit 1；C2 重试结果 [real-c2-retry.result.txt](../../中间/v0.51.0-c5/real-c2-retry.result.txt)；时间戳/汇总见 `final-evidence.json`）。C4 的真机证据（216 KiB / 1495 行 fixture）由本轮全量集成 `6b` 段再次覆盖，历史独立真机证据仍在 [c4-real-evidence.json](../../中间/v0.51.0-c4/c4-real-evidence.json)。

### 5.3 静态卫生、计数、工具面

| 项 | 实测 | 证据 |
|---|---|---|
| PowerShell AST | `pwsh 7.7.0` 与 `Windows PowerShell 5.1.26100.10248` 各解析 5 个文件（cad-worker/gb-uninstall-prompt/cad-watchdog/pdf-render/notify-pwsh7）**129,082 tokens / 0 errors** | [static-hygiene.json](../../中间/v0.51.0-c5/static-hygiene.json)、[static-hygiene.log](../../中间/v0.51.0-c5/static-hygiene.log)、[parse-ps.ps1](../../中间/v0.51.0-c5/parse-ps.ps1) |
| ASCII-only | `cad-worker.ps1` 887,786 B、`review.lsp` 20,978 B、`dump.lsp` 20,332 B、`deliver-readback.lsp` 28,381 B、`cad-watchdog.ps1`、`pdf-render.ps1`、`notify-pwsh7.ps1` 非 ASCII **0** | 同上 |
| JS 语法 | `node --check`：`index.js`、`client.js` 与 `scripts/*.mjs` 共 **48** 个文件（含新增 `test-c5-closure.mjs`），0 失败 | 同上 |
| `git diff --check` | exit 0 | 同上 |
| 计数 | 工具 **39** / core **17** / 面板路由 **16** / worker op **42**；`cad_deliver` **24**（15 error + 9 warn）、`cad_finalize` **13**、gear `gear.*` **6** | [final-evidence.json](../../中间/v0.51.0-c5/final-evidence.json)（最终门禁生成） |
| 工具面 | `node scripts/measure-cost.mjs --json` → `ok:true`，描述 **3,828** + schema **29,658** = **33,486 ≤ 33,500**（余 **14**），39 工具 | [measure-cost-final.json](../../中间/v0.51.0-c5/measure-cost-final.json) |
| C5 等长描述改写 | `cad_lisp` 描述 95→95 字符，明示「sourceLen 已弃用」；描述合计仍 3,828，工具面仍 33,486 | `node scripts/measure-cost.mjs --json`、`index.js` |
| npm pack | `npm pack --dry-run --json`：**127 条目 / 2,486,288 B packed / 8,650,688 B unpacked**；含 `docs/verification/v0510-observability-query.md`、`scripts/test-c5-closure.mjs` 等全部新文件；`中间/` 与任务清单泄漏 **0** | [npm-pack-dry-run.json](../../中间/v0.51.0-c5/npm-pack-dry-run.json) |

## 6. 文档与证据（C5.2）

| 文件 | C5 改动 |
|---|---|
| `CHANGELOG.md` | 把 v0.51.0 从「C1+C3 片段」补成整版：新增 **C2**、**C4** 段与 C5 收口段；把原 `v0.50.2 DSH 0.3.0-rc.4 适配` 草案并入 v0.51.0（不单独发版）；默认行为变化/breaking 加粗；标题状态由「未发布」改为「待发版」（获授权发版后改为已发布并记录回读）。 |
| `docs/guide.md` | C1–C4 新参数/返回/分页/envelope 语义在各自章节（C2 新增「查询与分页」章、C3 实测框与压线口径、C4 元数据与 file 摘要、C1 窗口/映射/缓存）；C5 在篇首新增「v0.51.0 可观测与查询速查（C1–C4）」并指向 limits。 |
| `docs/limits.md` | C1–C4 已落边界在原有四节；C5 末尾新增「v0.51.0 整版残余、兼容与未验证项（C5 汇总）」：2027 未验、回退与 breaking、工具面、缓存/成本边界、范围外。 |
| `docs/verification/v0510-observability-query.md` | 本文件：C0–C5 验收总览、矩阵对照、最终门禁、独立复审、复盘、发版记录（待授权后回填）。 |
| `README.md` / `README.en.md` | 「近期版本」新增 v0.51.0 摘要（保留旧版本段落；README.md 维持 189 行 ≤190 的既有门禁，未删旧内容）；版本号/徽章仍 `v0.50.1`，由 `scripts/release.mjs` 在获授权发版时 bump。 |
| `index.js` | (1) `cad_lisp` 工具描述等长（95 字符）改写：`执行 AutoLISP（code 或 file=.lsp）；SECURELOAD=0、vl-catch-all-apply；返回 acadMs 等，sourceLen 已弃用。勿调交互命令。` 使 F-05 的「schema 描述标 deprecated」落地且不增工具面（描述合计仍 3,828）。(2) C5 复审 Low 修复：`estimateSheet` / `previewWindowWithinExtents` 加 `1e-9` 浮点余量（L01）；`cad_lisp.execute` 同传 `code`+`file` 时把 `code` 一并转发给 worker 以保留既有 both-warning（L02）；`cad_preview` worker-window 成功分支写盘前复核 extents/窗口回显/包含关系（L03）。 |
| `cad-worker.ps1` | C5 复审 L01：`Op-Preview` 窗口越界比较统一为 `$windowTolerance = 1e-6 + 1e-9`（与宿主 helper 同步；仅 ASCII）。 |
| `scripts/test-c5-closure.mjs`（新） | C5 复审回归 26 条（边界 L01 正反例与端到端、L02 公共工具 warning、L03 假 worker 越界/错回显/缺回显拒绝+合规成功、`cad_lisp` 描述与工具面），接入 `test:offline`；无 AutoCAD。 |
| `package.json` | `test:offline` 在 `test-inspect-c3.mjs` 后、`test-release.mjs` 前接入 `test-c5-closure.mjs`（37→**38** 入口）；版本仍 `0.50.1`（发版脚本 bump）。 |
| 本地忽略文件（不进公开仓库） | `v0.51.0-可观测与查询-任务清单.md`：回填 C5 勾选、DoD、进度日志与最终计数；`升级方案.md`：§8 状态与修订记录（r64+）回填、附录 B 的 P1/P2/P6/P7/N5/N6/N7/N9/N12/X1/X6/X7 等状态更新。 |
| 证据目录 | `中间/v0.51.0-c5/`：离线日志/逐套件归因、真机四门日志与原始证据、静态检查、工具面、pack、`final-evidence.json`、独立复审报告、发版记录（如有）。 |

- **历史验收记录不改写**：`中间/v0.51.0-c0…c4/` 的各阶段验收记录是当时时点快照；C1 原始证据目录在 C5 复跑前备份、复跑后还原（新证据放 c5），C0 `baseline.json` 未动。
- **文档一致性**：C5 用 `test-catalog`/`test-preview-c1`/`test-query-c2`/`test-inspect-c3`/`test-lisp-meta` 等既有静态门与整版全量离线回归验证文档关键词、README 行数与工具面；未删除或放宽旧断言。

## 7. 独立复审（C5.3）

**范围**：整版（C0 冻结 F-01–F-06、C1–C4 实现/测试/文档/证据、C5 收口材料）；AutoCAD 2027 未验、不冒称。两位未参与实现的新上下文只读复审员并行工作：`c5-reviewer`（主复审：合同/代码/独立探针/真机复跑）与 `c5-docs-auditor`（文档/证据数字、链接、口径一致性审计）。两者均未修改产品/测试/文档，草稿只写 `中间/v0.51.0-c5/reviewer/`。

**首轮结论（2026-12-20）**：两者均可收口，无 Blocker/High/Medium。
- 主复审 `c5-reviewer`：**Blocker 0 / High 0 / Medium 0 / Low 4**。独立执行：`npm run test:offline`（115.245 s，9,950 ok / 2,795 PASS / 0 FAIL，当时 37 入口）、`measure-cost` 33,486、真机复跑 C3 92 ok/0（9.102 s）、C2 115 ok/0（25.026 s）、`DSH_AUTO_CAD_IT=1 node scripts/test-worker.mjs` exit 0（66.024 s，含 6b C4 file 221184 B/1495 行/entityDelta +5）；自写探针 `probe-contracts.mjs` 42 PASS/3 FAIL（均属 C5-L01）、`probe-tool-path.mjs` 2 PASS/3 FAIL（属 C5-L02/L03）、500 例 render fuzz/80 例顶层数组/续页/5 组圆交叠数值积分独立 oracle 全过；pack 126 条目无泄漏。
  - **C5-L01（Low）ulp 边界缺 1e-9 余量**（`estimateSheet` 的精确 +2% 如 `420*1.02`；窗口 1e-6 边界在非零基点下被 ulp 翻转）→ **已修并复核关闭**：`index.js` `estimateSheet` 用 `REVIEW_SHEET_FIT_TOLERANCE + REVIEW_COMPARISON_SLACK`，宿主 `previewWindowWithinExtents` 用 `1e-6 + 1e-9`（`PREVIEW_WINDOW_IN_EXTENTS_SLACK_MM`），`cad-worker.ps1` `Op-Preview` 同用 `$windowTolerance = 1e-6 + 1e-9`；新增回归 `scripts/test-c5-closure.mjs` 覆盖精确 +2% 图框端到端（扩 extents 仍识别 `A3/frame` 并报 outside 1）与窗口边界正反例。
  - **C5-L02（Low）`cad_lisp` 公共工具同传 `code`+`file` 时 warning 不可达** → **已修并复核关闭**：宿主 `cad_lisp.execute` 在 file 存在且 `code` 非空时把两者都发 worker，复用 worker 既有 `both code and file were passed; the file is used` warning；file 优先/摘要无 `result`/file-only 无 warning 不变；新回归走真实 `runTool` 假 worker 路径断言请求含两键、结果含 warning。
  - **C5-L03（Low）`cad_preview` worker-window 成功分支缺宿主二次校验** → **已修并复核关闭**：写目标 PNG 前补 `previewNormalizeExtents`（非法 → `PREVIEW_INVALID_EXTENTS`）、`window` 回显 4 元素且与请求在 `1e-6+1e-9` 内一致（缺失/不一致 → `PREVIEW_INVALID_IMAGE`）、`previewWindowWithinExtents`（越界 → `PREVIEW_WINDOW_OUTSIDE_EXTENTS` + details）；假 worker 越界/错回显/缺回显均被拒且旧目标哨兵未改，合规窗口仍成功发布 PNG。
  - **C5-L04（Low，保留、已披露）**：C5 复跑 C1 的证据 JSON 内嵌绝对路径仍为运行当时 c1 路径（历史 c1 目录已还原为初轮原件），同名新产物在 `中间/v0.51.0-c5/real-c1/`；已加 [real-c1/README.md](../../中间/v0.51.0-c5/real-c1/README.md) 的 pathMap 说明并在 §5.2 披露，数值自洽性不受影响。属证据记录类 Low，保留并写清。
- 文档审计 `c5-docs-auditor`：**Blocker 0 / High 0 / Medium 0 / Low 5 / Info 6**。5 条 Low 全部处理：D-01 CHANGELOG 的 limits 锚点（``cad_inspect`` 下划线）已修正；D-02 §8.2 对象名/长度（`measuredOverlap` 1,809 其中 `textOverlap` 427、`leaders` 1,687 其中 `issue` 571）已校正；D-03 47,005 raw 明确为 `cad_inspect` 最终结果（`renderResult({}, raw)`→11,891/omitted 64）已改；D-04 同 C5-L04 保留披露并加 pathMap；D-05 `docs/guide.md:193` 存量错链 `pdf-tools.js` → `../pdf-tools.js` 已修。Info 中 I-01（区分 C1 初轮与 C5 复跑数值，且 C5 refresh maxX≈900.017）、I-03（清理日志只证明开跑前丢弃上一轮遗留的未保存 Drawing1）、I-04（limits“预缓存 key”→“预览缓存 key”）已修；I-02 属于本记录的最终回填；I-05 合同张力已在 limits C5 汇总如实写明「仅 C1 带一版回退开关」；I-06 用时估算标明口径与“约”。

**第二轮复核（修复后，2026-12-20 22:49–22:54）**：
- 主复审 `c5-reviewer`：**仍可收口；C5-L01 / L02 / L03 全部 closed；仅 C5-L04 保留 Low（记录类，已缓解）；无新发现、无新 B/H/M**。复核实测：`node scripts/test-c5-closure.mjs` exit 0、26 ok/0 FAIL（5.477 s）；自写 `probe-contracts.mjs` **46 PASS / 0 FAIL**（原 42 PASS 保留，3 旧 FAIL 转 PASS）、`probe-boundary-e2e.mjs` 2 PASS/0 FAIL、`probe-tool-path.mjs` **12 PASS / 0 FAIL**（首轮 2 PASS/3 FAIL；独立验证越界/错回显/缺回显/非法 extents 拒绝且哨兵未改，合规/近回显/窗口 slack 内容差均成功）；`npm run test:offline` exit 0、**119.877 s、38 入口、9,976 ok / 2,795 PASS / 0 FAIL**（+26 = 新 closure 套件）；独立 C1 真机门（备份/还原包装）exit 0、**58 ok / 0 FAIL**、node gate 72.933 s（wrapper 73.796 s）、AutoCAD 2026 `25.1s (LMS Tech)`，新证据 `reviewer/round2-real-c1/`，c1 原件 24/24 还原一致；`measure-cost` 33,486；PS 5.1/7 AST 各 **129,082 tokens / 0 errors**；`node --check` 48/0；pack **127 条目 / 2,480,467 B** 含 closure 脚本无 `中间/` 泄漏。
- 文档审计 `c5-docs-auditor` 第二轮：**仍可收口、无新增 B/H/M**；6 份文档内部链接 198 条，真实失效 0（当时 3 条缺失指向尚待生成的最终门禁证据文件 `final-evidence.json`/`offline-full-final.log`，由总控最终回填补齐）；锚点 1 条 0 失效；D-01–D-05 与 I-01/I-04 全部确认关闭（D-04 按保留 Low + pathMap 披露）；新增的唯一 Info（C5 复跑 refresh maxX 终值 ≈900.017）已修正。

**整版独立复审最终结论**：**可收口**——Blocker 0 / High 0 / Medium 0；未关闭 Low 仅 **C5-L04**（证据副本内嵌路径的记录类问题，已用 pathMap README 与本文披露缓解，不影响任何验收数字/合同结论）；文档/证据角度 0 Blocker / 0 High / 0 Medium，Low 5 全关。报告：[独立复审.md](../../中间/v0.51.0-c5/独立复审.md)（`c5-reviewer`，含首轮与第二轮复核）、[文档审计.md](../../中间/v0.51.0-c5/文档审计.md)（`c5-docs-auditor`，含第二轮复核）。**“可收口”不等于已发版；发版已于 2026-12-20 获用户明确授权并完成，执行与回读见 §9。**

## 8. 复盘（C5.5）

### 8.1 实际用时 vs 4.5 人日

- **计划**：C0 0.25 + C1 1.00 + C2 1.00 + C3 1.25 + C4 0.25 + C5 0.75 = **4.5 人日**。
- **实测口径**：以各阶段证据目录中除验收记录外的首个/末个证据文件 mtime（Asia/Shanghai）为墙钟窗口；其中包含模型思考、工具执行与用户等待，**不是人工工时**。C2 的墙钟窗口跨夜（证据在 12-19 13:49 后停顿、12-20 13:41 恢复），C3 在 12-20 14:01–21:52 之间亦有 7.86 h 停顿；剔除两段长停顿后各阶段有效窗口约为：C0 13.2 min、C4 9.9 min、C1 18.5 min、C2 19.1 min、C3 31.8 min、C5 自 22:26 起至收口（最终数字见 `final-evidence.json.generatedAt` 与 C5 证据 mtime）。与 4.5 人日预算相比，自动化执行的实际墙钟远低于预算；但本机未测 token 用量/纯人工工时，不把墙钟换算成「节省了多少人日」的结论，只如实报告：**预算 4.5 人日未被突破，执行轮次与时间均有证据可追溯**。
- **返工与修复**：C1 切默认前先真机门；C3 独立复审初版 7 Low + 复核 1 Low 全部关闭；C5 起草期 `test-catalog` 因 README 新增段落超 1 行（191>190）失败一次，改为与既有近期版本同段后通过（见 [test-catalog-prereview.log](../../中间/v0.51.0-c5/test-catalog-prereview.log)、[offline-full-prereview.log](../../中间/v0.51.0-c5/offline-full-prereview.log) 留痕；未放宽断言）；最终整版复审发现见 §7。

### 8.2 实际工具面与典型返回大小

| 指标 | 实测 | 来源 |
|---|---|---|
| 常驻工具面 | **33,486 字符 / 33,500**：描述 3,828（11.4%）+ schema 29,658（88.6%），余 14；39 工具；相对 C0 基线（3,852+29,609=33,461）净 +25：C2 新增 `maxChars`/`summary` 等文案后瘦身至 +25，C5 的 `cad_lisp` deprecation 标注为等长改写 +0 | `measure-cost-final.json`、C0 `measure-cost.json` |
| `cad_query` 渲染上限 | `MAX_TEXT=12000` 字符；超限只裁顶层数组并保持合法 JSON；只有单条/元数据自身超限才允许 >12000 并标 `budgetExceeded` | C2 合同与全量离线 |
| 真机 `cad_preview`（qhd 窗口） | 结果对象约 **1,403–1,478** 字符（pretty JSON）；含 `windowMode/scale/origin/mappingBasis/extentsAt/cache` 等 | `real-c1/real-gate-evidence.json` `autoStability.first.result` / `boundary.result` |
| 真机 `cad_query` 小页 | `basic1` 3 命中 2 条页 437 字符；`default1` 50 条页 921 字符；`entitiesBase` 690 字符；`entitiesDefault` 1,381 字符（证据存的是页摘要，不含整页 matches/entities 原文） | `real-query-evidence.json.samples` 摘要长度 |
| 真机 `cad_query` 大页渲染后 | 70 条 text 被渲染层裁成 **11,962 / 11,622 / 4,634** 字符三页（omitted 20/11/0）；72 条 entities 裁剪页 **11,663 / 11,652** … 字符（omitted 18/16…），全部 ≤12,000 且合法 JSON、续页不重不漏 | `real-query-evidence.json.samples.renderText/renderEntities` |
| 真实 `cad_inspect` 最终结果对象（raw，47,005 字符） | `renderResult({}, raw)` 后 **11,891** 字符合法 JSON（含 `omitted:64`，元数据/`warnings` 保留；raw 为 `real-inspect-evidence.json.samples.final.raw`） | 用 `__test.renderResult` 对真实证据对象复算（C5 复盘测量） |
| 真机 `cad_inspect` 各证据对象 | `measuredOverlap` 整个对象 1,809 字符（其中 `measuredOverlap.textOverlap` 427）；`leaders` 整个对象 1,687 字符（其中 `leaders.issue` 571）；`arcs` 1,875 字符；最终 raw 47,005 字符（超 MAX_TEXT 时走合法 JSON 截断→11,891） | `real-inspect-evidence.json.samples` |
| 真机 `cad_lisp` | file 摘要 **291** 字符；code 结果 **178** 字符；noop 164；delete 176 | `中间/v0.51.0-c4/c4-real-evidence.json` |

### 8.3 实现中修正/明确的冻结口径（回填 §8 与修订记录）

1. **F-01 默认路径**：C0 冻结时默认仍是旧 `pixel-crop`，并明确「先真机门后切默认」；C1 真机门通过后才切 `auto → worker-window`。真机 2026 的 `-W` 不接受 `#x,y` 强制 WCS 写法（会卡提示），改为 `_PLOT _W` 期间临时 `UCS _World` 后 `UCS _Previous`，实测平移+旋转 UCS 下原 UCS 不变。`refresh:true` 真机实测能读到新 extents，但该构建在几何改变后 no-refresh 也会更新 EXTMIN，因此真机证据只直接证明 refresh 路径返回新值/新时刻/必 miss，`Regen` 先于读取由源码顺序与离线注入证明，不冒称真机隔离了因果。
2. **F-01 缓存归一**：严格「任意位变化必 miss」在真实 PowerShell/JSON 往返下会把同一 extents 的约 `5e-13 mm` 末位噪声变成永久 miss；实现改为 `toFixed(9)`（1e-9 mm）归一桶，并把「亚纳米同桶可能命中旧 extentsAt」作为已披露 Low 写入 limits；同时以 `4e-7 mm` 反例证明可分辨变化必 miss。这是对初稿「任意位变化必 miss」说法的修正。
3. **F-02/F-06 分页与截断**：`warnings` 是数组但必须一字不丢，F-06 显式把它排除在裁减候选之外；`cad_query` 的 `matches/entities` 强制至少保留 1 条（即使其它数组可留），保证续页游标前进；多个数组按 `JSON.stringify(…, null, 2).length` 降序贪心裁一次不回填；元数据自身超限时仍保留最大数组首条并 `budgetExceeded:true`。window 查询超 12000 候选时，`matched/summary` 如实降级为「头 12000 命中 ∪ 当页切片命中」的**可升降下界**并只给 warning，不假装全量；`candidatesTruncated:true` 与 `done:true` 可同时成立且 warning 不再提示继续翻页。旧「只报同半径」「任意位必 miss」「不返回 total」等历史口径均已被上文取代并更新。
4. **F-03 图幅识别**：只用 extents 识别图幅会被越界图元撑大而失效，因此以图框（四条 LINE / 闭合恰 4 顶点轴对齐多段线）优先、extents 仅 2% 兜底；review 不导出 bulge，带 bulge 的 4 顶点轴对齐多段线仍会按顶点矩形识别，已列为已知边界。`text-line-overlap` 的 `confidence:"low"`/`skippedRotated` 删除只针对该检查，`duplicate-entity-uncertain` 的 `confidence:"low"` 未变。
5. **F-04 阈值与展示**：判定使用未舍入原值（`overflow > 0.5+1e-9 mm`、`length > 1.5×短边+1e-9`、半径差 `≤0.20+1e-9`、圆交面积标准公式四舍五入 4 位），展示值保留 3/6 位；`overlapRatio` 是交叠面积÷小圆面积而非圆心距比。实测框是 AutoCAD 的 WCS 轴对齐外接框，不是旋转后的定向矩形。
6. **F-05 sourceLen 与元数据**：`sourceLen` 在 file 模式是 `(load "…")` 包装表达式长度（真机 93），不是 221,184 字节文件大小，故必须新增 `fileBytes/lineCount` 并把 `sourceLen` 标 deprecated；`entityDelta` 用整图 `(sslength (ssget "_X"))` 而非某布局 `cad_query count`，真机 file `+5`、code `+1`、删除 `−1`。C4 完成时未改 schema 描述；C5 用等长 95 字符描述改写补齐 deprecation 而不增加工具面（仍 33,486）。
7. **原 `v0.50.2` 并入 v0.51.0**：HEAD 的 RC4 适配提交（`928bad8`）只在 CHANGELOG 写了「v0.50.2（未发布）」占位；按版本顺序 v0.50.1 之后下一正式版是 v0.51.0，C5 把它并入本版说明，不另发 v0.50.2。
8. **过程事实**：C5 起草时 `test-catalog` 因 README 行数新增 2 行（191>190）失败；未改测试阈值，改为将新段落与既有近期版本段落合行（最终 README.md 189 行/split 190）后通过，留痕 `offline-full-prereview.log`、`test-catalog-prereview.log`。
9. **独立复审把边界余量原则补到两处旧代码**：冻结 §0 要求阈值比较带 `+1e-9` 余量，但 C3 的 `estimateSheet`（2%）与 C1 的窗口容差（1e-6）此前是裸比较；C5 复审以 `420*1.02=428.40000000000003`（数学上恰 +2%）与 `0.1+0.2` 基点的窗口下界两个 ulp 反例命中（C5-L01），已在宿主与 worker 同步补余量并新增 `test-c5-closure.mjs` 正反例/端到端回归。另补上 F-05 在公共工具路径缺失的 code+file warning（C5-L02，宿主曾吞掉 code）与 worker-window 成功分支的宿主纵深校验（C5-L03）；证据副本内嵌路径的记录类问题（C5-L04）保留为已披露 Low。文档审计的 5 条 Low（锚点/对象长度/raw 归属/内嵌路径/存量错链）也已全部关闭或按保留 Low 披露。**这些 C5 修复只补边界/防御/措辞，不改变任何正常路径的冻结口径，也不改 24/13/6 判决。**

## 9. 发版记录（C5.4）

**状态：已发布 v0.51.0（2026-12-20）。** 用户在发版授权问答中明确选择「授权发布 v0.51.0」。流程与回读：

| 项 | 结果 | 证据 |
|---|---|---|
| 提交链 | 功能 `5fd7e13d8a0ffdcfa49f7e1dc2137369a13496d9`（`feat: v0.51.0 可观测与查询（C1–C5 收口）`）→ 发布说明 `2b8c5fe2f1f92ddd78f37ba102c9a186ace4c3c8`（`docs: 准备 v0.51.0 发布说明`）→ 发布提交 **`867eab0a83653fbdbf51e9cc956c951430889eed`**（`chore: v0.51.0`：`package.json` 0.51.0 + README.md/architecture 版本标记）→ 本发布记录回填提交（`docs: 回填 v0.51.0 发布记录`，哈希见 `git log`） | `git log` |
| tag | annotated **`v0.51.0`**，tag 对象 `94268adf43758d2fbc1e5aa222c1298ad8485e79` → `867eab0`；GitHub 与 CNB 的 `git ls-remote` 回读 tag 对象与 peeled commit 均一致 | `git ls-remote origin、cnb refs/tags/v0.51.0` |
| 发版命令 | `node scripts/release.mjs minor --yes --no-npm --verify-download` **exit 0**，197.21 s（2026-12-20T15:08:48Z→15:12:05Z）；日志 822,406 B，SHA-256 `7f76f56c00d1e7baec18dfd4fc50839e57972a04d71e654353b89738596ccd50`；bump 后测试段（`npm test`，0.51.0 树）全绿，随后 commit/tag/push/附件双端校验 | [release.meta.json](../../中间/v0.51.0-c5/release.meta.json)、[release.log](../../中间/v0.51.0-c5/release.log) |
| 双端 Release 附件 | `hcykksk-dsh-auto-cad-0.51.0.tgz` **2,486,342 B**，SHA-256 **`47E5FD3481FFFD6AD7A4325B2E5859815EA066F5B849D79F741C44C1617E1313`**；独立下载 GitHub/CNB 附件哈希一致 | `release-verify/asset-github.tgz`、`asset-cnb.tgz`、[github-release-v0.51.0.json](../../中间/v0.51.0-c5/github-release-v0.51.0.json) |
| GitHub Release | 名称 `v0.51.0 — 可观测与查询`，`publishedAt 2026-12-20T15:11:06Z`，非 draft/prerelease，附件 digest `sha256:47e5fd34…17e1313`；https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.51.0 | [github-release-v0.51.0.json](../../中间/v0.51.0-c5/github-release-v0.51.0.json) |
| CNB Release | id `2134667892431605760`；附件下载回读通过（2,486,342 B，同 SHA-256）；发版日志记「已创建 Release / 已上传并校验 / 下载回读校验通过」 | [release.log](../../中间/v0.51.0-c5/release.log)、`release-verify/asset-cnb.tgz` |
| GitHub Actions | `publish` run **50642041052** **success**（15:11:00Z→15:11:36Z，head `867eab0`；OIDC + provenance）；tag 提交 `ci` run **50642033517** **success**（15:10:56Z→15:13:44Z，Node 20/22 + PowerShell 语法/ASCII） | [publish-run-50642041052.json](../../中间/v0.51.0-c5/publish-run-50642041052.json)、[publish 日志](../../中间/v0.51.0-c5/publish-run-50642041052.log)、`gh run view` |
| npm | `@hcykksk/dsh-auto-cad@0.51.0` 为 **`latest`**；registry publish time `2026-12-20T15:16:41.682Z`（run success 后约 5 分钟可见）；`dist.shasum 50f1cca8924d657a206240902e745b9df7dd3cb3`，`dist.integrity sha512-KTN9R/kpp/6wVjR6YPuq0XSWkgMcnnmnEuSCzOMxQR38w/xK0N/Z0Exhs8WBf+Tu9D1UdqmfwL5tI4t9LSMAWA==`，`dist.fileCount 127`，`dist.unpackedSize 8,539,052`。npm tarball 独立下载 2,477,512 B / SHA-256 `e88bb175e4910a0e8405e3e44a86508ca4edeb63c9949e0652371bde9eb956c1`（由 OIDC 从源码重新打包，与 GitHub/CNB 附件哈希不同属正常）；解包验证 `package.json.version=0.51.0`、README 含 v0.51.0 标记、含 `docs/verification/v0510-observability-query.md` 与 `scripts/test-c5-closure.mjs`、CHANGELOG 标题 `## v0.51.0 可观测与查询`、127 文件 | [npm-registry-0.51.0.json](../../中间/v0.51.0-c5/npm-registry-0.51.0.json)、`release-verify/asset-npm.tgz`、`release-verify/npm-extract/` |
| 说明快照 | GitHub/CNB Release 说明为 tag 时点 CHANGELOG 快照（其中发布状态为准备文本，未含事后回读）；npm 包内 README/CHANGELOG/验收文档同为 tag 快照；后续发布回填提交只更新仓库文档，不改 tag 或已发制品 | [release.log](../../中间/v0.51.0-c5/release.log)、`release-verify/npm-extract/package/CHANGELOG.md` |

## 10. 已知残余与未验证项

- **平台**：AutoCAD 2027 未跑 C1–C4 真机门与整版集成；非简体中文 UI、非 `PublishToWeb PNG.pc3` 设备未重验；具体各条见 [docs/limits.md](../limits.md) 四节与「v0.51.0 整版残余、兼容与未验证项（C5 汇总）」。
- **C1**：缓存 extents 归一桶的亚纳米同桶 Low；refresh 的 Regen 因果未在真机隔离；升档真机只覆盖 `qhd→4k`；自动回退以假 worker 注入验证；真窗口仅 Model 布局与 `PublishToWeb PNG.pc3`。
- **C2**：ATTRIB/ATTDEF 新计数未真机单采；代理对真机未造 emoji（离线 `.length=2`）；window 候选恰好 12000/12001 未单独真机（真机 12050 超限）；非 query 大数组全工具为离线合成；`renderResult` 单条/元数据超限可 >12000 并 `budgetExceeded:true`；text `total` 需全量扫描。
- **C3**：未注入非空文字取框真实异常；未覆盖图纸空间布局/大文本性能；MLEADER/手画引线不识别；无图框 extents 2% 兜底与自身越界误报边界；带 bulge 的四顶点多段线只按顶点；`circle-overlap` 只看几何不判设计意图。
- **C4**：`entityDelta:null` 仅离线 helper 失败注入，真机非注入路径未造计数失败；`lineCount` 以统一换行口径而非物理文件行数；file 模式 `sourceLen` 为包装表达式长度（已 deprecated）；AutoCAD 2027 未验。
- **C5**：独立复审结论与最终门禁回填见 §7/§5；未授权前未发版（§9）。

## 11. 证据索引（`中间/v0.51.0-c5/`）

- 离线：[offline-full-final.log](../../中间/v0.51.0-c5/offline-full-final.log)（最终）、`offline-full-final.meta.json`、`offline-final-suites.json`；起草期首轮 [offline-full.log](../../中间/v0.51.0-c5/offline-full.log)、失败留痕 [offline-full-prereview.log](../../中间/v0.51.0-c5/offline-full-prereview.log)（后修复）、[test-catalog-prereview.log](../../中间/v0.51.0-c5/test-catalog-prereview.log)。
- 真机：[real-c1-preview.log](../../中间/v0.51.0-c5/real-c1-preview.log)（+`real-c1/` JSON/PNG）、[real-c2-query.log](../../中间/v0.51.0-c5/real-c2-query.log)、[real-c3-inspect.log](../../中间/v0.51.0-c5/real-c3-inspect.log)、[real-worker-integration.log](../../中间/v0.51.0-c5/real-worker-integration.log)、[real-gates-results.json](../../中间/v0.51.0-c5/real-gates-results.json)、[run-real-gates.ps1](../../中间/v0.51.0-c5/run-real-gates.ps1)。
- 静态/预算：[static-hygiene.json](../../中间/v0.51.0-c5/static-hygiene.json)、[static-hygiene.log](../../中间/v0.51.0-c5/static-hygiene.log)、[measure-cost-final.json](../../中间/v0.51.0-c5/measure-cost-final.json)、[npm-pack-dry-run.json](../../中间/v0.51.0-c5/npm-pack-dry-run.json)、[final-evidence.json](../../中间/v0.51.0-c5/final-evidence.json)、[collect-final-evidence.mjs](../../中间/v0.51.0-c5/collect-final-evidence.mjs)。
- 复审/发版：[独立复审.md](../../中间/v0.51.0-c5/独立复审.md)、[文档审计.md](../../中间/v0.51.0-c5/文档审计.md)；发布回读见 §9 与 `中间/v0.51.0-c5/` 的 [release.log](../../中间/v0.51.0-c5/release.log)、[release.meta.json](../../中间/v0.51.0-c5/release.meta.json)、[github-release-v0.51.0.json](../../中间/v0.51.0-c5/github-release-v0.51.0.json)、[publish-run-50642041052.json](../../中间/v0.51.0-c5/publish-run-50642041052.json)、[npm-registry-0.51.0.json](../../中间/v0.51.0-c5/npm-registry-0.51.0.json) 与 `release-verify/`。
- 历史阶段：[C0](../../中间/v0.51.0-c0/验收记录.md)、[C1](../../中间/v0.51.0-c1/验收记录.md)、[C2](../../中间/v0.51.0-c2/验收记录.md)、[C3](../../中间/v0.51.0-c3/验收记录.md)、[C4](../../中间/v0.51.0-c4/验收记录.md)。
