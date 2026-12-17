# v0.49.0 齿轮 · 直齿/斜齿 · 验收与复验记录

> 日期：**2026-12-17**　｜　范围：**G0–G6.4**（口径冻结、工艺控制面、渐开线内核、出图/原生表、写侧记录/重画/读取对齐、真机全矩阵、文档、独立复审、最终门禁）
> 状态：**G0–G6 全部完成，v0.49.0 已于 2026-12-17 发布**。tag **`v0.49.0`** → 发布提交 **`a0ef07fcbc8b0e67f32a70b0a05d441156c92a55`**（`chore: v0.49.0`）；GitHub/CNB Release 附件 `hcykksk-dsh-auto-cad-0.49.0.tgz` **2,083,504 字节**，SHA-256 `B29E0191026495273557A978344F7FAEB1684C78ADF962669A481BFE7C14F369`；npm `@hcykksk/dsh-auto-cad@0.49.0` 已是 `latest`；publish run 49946706047 success。发布回读见 §10。
> 说明：§1–§9 是 G6.3 最终门禁时点（发布前，版本 0.48.0）的实测记录；G6.4 发布与发布后状态见 §10。
> 依据：[v0.49.0 任务清单](../../v0.49.0-齿轮直斜-任务清单.md)、[G0 口径冻结](../../中间/v0.49.0-g0/口径冻结.md) / [schema 冻结](../../中间/v0.49.0-g0/schema冻结.md)、[G4 ledger](../../中间/v0.49.0-g4/ledger.md)、[G5 总览](../../中间/v0.49.0-g5/G5总览.md)，以及 `中间/v0.49.0-g6/` 的复审与最终门禁证据。`中间/` 为 gitignored 本地证据；本文只引用其中可复核的数字与路径。

## 1. 结论与范围

- **v0.49.0 = 外啮合直齿 / 斜齿、2D 端视图、6–120 齿**。实现了五族工艺询问与任务默认（工艺决策树、`defaultProcess`、mode-only、`remember`、30 格矩阵、`workspace.lock` 并发事务）；独立的纯函数渐开线内核（直/斜齿、三档齿根、自交/可行性/点数/哈希）；两种画法、`reference` 基圆、真实原生 `ACAD_TABLE` 参数表与技术要求；真实逐图 `parts[]` 记录、`handles`/`annotationHandles`/`paramsHash`、显式 `redrawHandles` + `replaces`、失败安全与句柄差集补偿；读取侧 D5 六项与 D6 按记录工艺对齐（含斜齿/变位独立范围、TABLE 真实 cells 取证、reference 轮廓）；一版 legacy 回退。
- **不在本版**：内齿轮/齿条（v0.50.0）、直齿锥/蜗杆/蜗轮（v1.1）、面板双工作面/`client.js`/路由 17/输入框（v0.53.0）。`cad_finalize` **未同步**六项齿轮检查（描述/schema/13 项硬闸门零改动；六项只在 `cad_deliver` 及共用判决的 CLI）。
- **计数（G6.3 最终实测；发布后版本 0.49.0）**：工具 **39**（core 17）/ 面板路由 **16** / worker op **42** / `cad_deliver` 检查 **24**（15 error / 9 warn）/ `cad_finalize` 13 项；工具面 **33,425 ≤ 33,500**（描述 3,836 + schema 29,589，余 75）；`cad_finalize` 面 649、`cad_deliver` 面 628。G6.3 时点版本 `0.48.0`；G6.4 发布后为 `0.49.0`（见 §10）。
- **验收数字**：离线 **25 入口 / 24 计数套件 12,972 项 / 0 FAIL**（G5 收口 12,970 + G6.2 M-1 收紧新增 2 条回归；G6 最终门禁见 §7）；真实 AutoCAD 2026 矩阵 **5,846 checks / 0 FAIL**（正例 4,324 + 重画 905 + 反例/安全 617）；`DSH_AUTO_CAD_IT=1 npm run test:integration` exit 0（末行 `ALL WORKER INTEGRATION TESTS PASSED`）；双 PowerShell AST 0 错、worker/LISP 非 ASCII 0；`npm pack --dry-run` 103 项（G5 102 + 新增验收文档）。
- **合成夹具 vs 真实生成**：v0.48 D5.5 的 13 条合同夹具只作回归（冻结副本在 `scripts/fixtures/g5-d55/`：12 条原样 + `w6-machining-with-true-profile` 按 F-10 改判 `process_match:ok:null`，书面修订在任务清单/ledger）；**真实生成→交付的证据来自 G5 的 G-01…G-19 与真机重画/反例**，不把合成夹具冒充真机。整体 `verdict` 因 GB-A3 模板缺 DIMENSION/scale 等通用项为 `fail`，**未声称整体 pass**——逐例六项 `gear.*` 与其它断言按期望通过。

## 2. 阶段基线（G0 → G5）

| 阶段 | 分支 / 代码 HEAD | 产物与实测 |
|---|---|---|
| G0 口径与基线 | 基线 `bc2828b`（v0.48.0） | 重测 `npm run test:offline`：14 套件 / 5,348 ok / 0 FAIL；工具 39（core 17）/ 路由 16 / op 42 / 面 33,397（余 103）；冻结 F-01～F-12 与 schema/预算/夹具台账（见 `中间/v0.49.0-g0/`）。 |
| G1 工艺控制面与状态 | `feat/v0.49.0-g1` → `6547beb` | 18 套件 / 7,669 检查 / 0 FAIL；工具面 33,425；`parts/process.js`、`lib/workspace-state.js` 全写路径 `workspace.lock`、`cad_part`/`cad_workspace`/`cad_status` 接入；独立复审 B1/H1/H2/M 闭环（G0 补丁 01 显式 process+mode 的 rootStyle 默认、补丁 02 过渡告警；G3 起过渡标记移除）。 |
| G2 渐开线内核 | `feat/v0.49.0-g2` → 文档 `96e1190` | 19 套件 / 7,707 检查 / 0 FAIL；独立证据 161/161；两冻结 `paramsHash` 向量命中；点数 none/fillet/trochoid z120 = 2161/3121/3601（含尾点），最大 ~10 ms；修订 01（黄金值算术）/02（trochoid 刀顶移位项）；G2 R2（斜齿 Wk/k 不编造）、R3（trochoid 预算降采样）、R4/R16（`[rf,r_attach]`、解析切线验收）。 |
| G3 出图 / 原生表 | `feat/v0.49.0-g3` → `755b31f`；文档 `2b8ddea` | 22 套件 / 11,018 检查 / 0 FAIL；`test-gear-output` 32、`test-deliver-readback` 235、`test-gear-g3-host` 1171；真实单例 cutting/profile/fillet 斜齿 β15 right x0.3 生成/回读 TABLE 14×3 逐格一致（补充证据，不替代 G5）。 |
| G4 写侧与读取对齐 | `feat/v0.49.0-g4` → `3b15fa2`；文档 `7d12eda` | 24 入口 / 23 计数套件 12,761 项 / 0 FAIL；`test-gear-g4-deliver` 193、`test-gear-g4-host` 1536；读侧首轮 Changes requested（I-1…I-4）→ scoped re-review Approved with minor（N-1/N-2）；写侧 Approved with minor（M1–M6）；`cad_finalize`/`cad_deliver` 定义 SHA 与 G3 基线逐字节一致。 |
| G5 真机与总门槛 | `feat/v0.49.0-g5` → `41324a3`；文档 `d1eda9d`、`202ec6a` | 25 入口 / 24 计数套件 **12,970** 项 / 0 FAIL（82.21 s）；真机矩阵 **5,846** / 0 FAIL；`test:integration` exit 0（67.39 s）；双 AST 0 错、ASCII 0；`npm pack --dry-run` 102 项；修复 3 个真实缺陷；G0 误覆盖披露 + 隔离重放。详见 §4–§6。 |
| G6 文档 / 复审 / 门禁 / 发布 | `feat/v0.49.0-g6`（基于 `202ec6a`）；master ff 到 `c6580a9` → `a0ef07f`（v0.49.0） | G6.1 文档、G6.2 两位独立只读复审（见 §8；audit M-1 收紧 3 处活跃集函数 + `test-gear-g4-deliver` 193→195，总计数 12,970→12,972）、G6.3 最终门禁（见 §7）、G6.4 发版与回读（见 §10：tag `v0.49.0` → `a0ef07f`；npm 0.49.0 latest；双端附件 2,083,504 B / SHA-256 `B29E0191…`；发布后测试夹具 locale 修复 `58eb83e` 后 CI success）。 |

## 3. G6.1 文档清单（本轮）

- `docs/guide.md`：新增「齿轮：外啮合直齿 / 斜齿（`cad_part type:"gear"`，v0.49.0）」整节（五族/决策顺序、`defaultProcess`、mode-only、任务默认与来源、`remember`、`cad_workspace`/`cad_status`、顶层与 params schema/范围/默认、30 格矩阵与告警码、两种画法/图层/中心线/reference 基圆无啮合线、原生 TABLE 14 字段与位置、技术要求、写侧记录/`paramsHash`/`redrawHandles`/`replaces`、失败与补偿/`REDRAW_CLEANUP_FAILED`、legacy 一版回退与迁移示例、`cad_deliver` 六项变化、错误码）；并把 `cad_deliver` 24 项注册表的六项 `gear.*` 与「齿轮记录合同（只读）」更新为 v0.49.0 口径。
- `docs/limits.md`：末尾新增「v0.49.0 齿轮直/斜齿（行为变化与已接受边界）」：范围/几何模型/解析切线/降级/可行性/点数预算/斜齿 Wk/k 条件省略/accuracyGrade 不编造/reference 无啮合线；工艺/状态/兼容（breaking、mode-only、legacy 期限、老图/状态兼容、finalize 零改动）；TABLE/回读/六项 `gear.*` 边界（nativePath 计数、必需件计数、incomplete/advisory、readFailed/unresolved、旧 worker、>7 列、F-10 公式与笔误、多声明 unknown、多齿轮参数 unknown）；写侧重画/原子性/补偿/`REDRAW_CLEANUP_FAILED`/保留 M1–M6、N-1/N-2；G5 真机观察、构造口径、G0 证据披露、合成夹具声明、未发版状态。
- `CHANGELOG.md`：顶部新增 v0.49.0 段（**未发版**状态；**加粗 breaking**：无工艺信号 `PROCESS_UNSPECIFIED`、新逻辑 `bore` 无默认、旧 TEXT heading-only 收紧等；迁移示例；G1–G5 结果与 G6 记录）。
- `README.md` / `README.en.md`：近期版本加入 v0.49.0（已完成、待发版）与 breaking 摘要；版本与许可注明「v0.49.0 已完成、待发版」；**当前版本标记/静态徽章仍为 `0.48.0`**（`package.json` 未 bump，`test-catalog` 断言 README 徽章/标语与 `package.json` 一致）。工具数仍 39。
- `CONTRIBUTING.md`：仓库结构补 `parts/involute.js`/`gear-record.js`/`process.js`/`gear.js` 职责；测试说明补 25 入口/24 计数套件（G6 最终 12,972）与齿轮相关套件、测试不得依赖 `中间/`。
- `docs/architecture.html`：工具面/交付卡补齿轮子系统说明与新增源文件名；39 工具/17 core/16 路由/42 op 计数未变；**所有 `vX.Y.Z` 标记仍等 `package.json`（0.48.0）**，不加 v0.49.0 字面版本号以免破坏架构-版本门禁（以「齿轮子系统文档已就绪、待发版」说明）。
- 新增本文件 `docs/verification/v0490-gear-spur-helical.md`。
- G6.1 只改文档；G6.2 复审的 **M-1 修复**（见 §8.3）改了 3 处活跃集函数（`index.js` `deliverGearActiveParts`/`gearActivePartList`、`lib/workspace-state.js activeGearParts`）与 `scripts/test-gear-g4-deliver.mjs`（193→195 checks）。G6 **没有改**依赖、`package.json` 版本、工具描述/schema、路由、worker op、`cad-finalize`/`cad-deliver` 定义、`cad-worker.ps1`/`deliver-readback.lsp`/`parts/*`。

## 4. G5 真机验收（G5.3–G5.5）

- **环境**：AutoCAD 2026 简体中文 R25.1（`25.1s (LMS Tech)`，真实 COM 进程）；Windows 10.0.26300；Node v24.17.0；npm 11.13.0；PowerShell 7.7.0 + Windows PowerShell 5.1.26100.10248。
- **命令 / 脚本**（全部在 `中间/v0.49.0-g5/`；自建临时任务，GB-A3 模板真实出图→保存到任务 `交付/`→真实 `cad_deliver` 全量 + 原始 `deliver_readback`）：
  - `node 中间/v0.49.0-g5/real-g5-positive.mjs` → `results/positive.json`：**4,324 checks / 0 FAIL**（23 个目标实机用例：G-01…G-19 含右/左旋与收敛/降级变体 + G-A3-RISK / G-A3-POSITION）。
  - `node 中间/v0.49.0-g5/real-g5-redraw.mjs` → `results/redraw.json`：**905 / 0 FAIL**（G-R1…G-R12）。
  - `node 中间/v0.49.0-g5/real-g5-tamper.mjs` → `results/tamper.json`：**617 / 0 FAIL**（G-T01…G-T20）。
  - 合计 **5,846 / 0 FAIL**：`matrix.json` / `matrix.log`；原始回读、delivery.json、DWG/状态在 `results/raw/`、`real-workspace/`。
- **正例要点**：G-01 machining simplified（三圆+两中心线+表，无多段线）；G-02 defaultProcess+remember → source=default、`[ACCURACY_GRADE_MISSING]`/`[PROCESS_DEFAULT_USED]`、`TTTFTT`；G-03 cutting 直齿 profile/fillet 560 顶点、真实 bbox 44×44（da=44±0.01）、maxR22/minR17.5；G-04R/L β15 左右旋 `signedHelixAngle=±15`、独立公式命中、表有 beta/hand 无 Wk/k；G-05 直齿 x0.3 machining 强制 profile → `[PROCESS_MODE_OVERRIDE]`、表 x=0.3/df=36.2/da=45.2、PM=false warn、其余 T；G-06 斜齿 β15 right x0.3 → PM false warn 详情捕获（旧公式漏报靶例）、da=46.611/df=37.611；G-07 cutting rootStyle none → `[ROOT_STYLE_NONE]`；G-08 additive fillet；G-09a trochoid 收敛 / G-09b z12 x0 降级 fillet + `[TROCHOID_DEGRADED]`；G-10 reference 默认 trochoid，几何 5（轮廓+分度圆+基圆 r=db/2+两中心线）、`referenceExtras{baseCircleDrawn:true,meshLineDrawn:false}`；G-11 reference table:false（无表、基圆仍在）六项全 T；G-12 assembly table:false simplified；G-13 machining 缺 grade → `[ACCURACY_GRADE_MISSING]`、无 grade 行、条款「齿部滚齿。」；G-14/G-15 mode-only profile/simplified → process/source null、无 drawing.process 摘要、六项全 T；G-16 任务默认 cutting 两图继承 source=task、新任务无默认 PROCESS_UNSPECIFIED 零写；G-17 z12 x0 根切告警仍出图；G-18 z120 profile N=8 真实回读 **3120 顶点**、实体 7、单条闭合、无自交、真实 `cad_part` 881 ms<2 s（纯内核 5.72 ms）；G-19 显式旧工业参数 bore20/hub32/hubWidth25/keyway…label:true → `[HUB_WIDTH_NOT_DRAWN]`，注释句柄不入几何。
- **A3 表落位**：默认风险位置 G-A3-RISK 仍出图（六项 T）且发 `[TABLE_OUT_OF_FRAME_RISK]`；真实 bbox `[139,-2.0112,244,164]` 越内框并压标题栏；显式 `tablePosition:[265,283]` 回显且 bbox `[265,116.9888,370,283]` 在 A3 内框内；安全默认位 `[119,67.9888,224,234]` 不告警。无 A3 证据时不做额外 worker 查询。
- **重画 G-R**：G-R1 cutting→additive text-only（旧几何逐字节保留、旧注释删、新表/增材声明、replaces、六项全 T）；G-R2 cutting→machining geometry-redrawn（旧 7 句柄全灭、新 9 句柄、无多段线）；G-R3 cutting→reference（root 变 trochoid → 重画，新基圆）；G-R4 cutting→additive trochoid 重画；G-R5 module 2→3 重画；G-R6 仅改 accuracyGrade / 仅改 tablePosition → text-only（parts=3 append-only）；G-R7 同图双齿轮只重画 A（B 不动；D6 两活跃、无摘要；两不同真实声明 → DC null(warn)，其余 T）；G-R8 删记录后 returned-handles 回退；G-R9 空/不存在/部分失效 REDRAW_UNAVAILABLE 零变更；G-R10 不传 redrawHandles 追加 B 不删 A；G-R11 真机注入提交阶段锁冲突 WORKSPACE_STATE_BUSY（约 3.245 s），61→61 句柄无残留、旧图/旧记录/默认不变、仅 1 个预写备份；G-R12 改任务默认本身不重画，显式 redraw+additive+remember 才 text-only 更新并回写默认。
- **反例/篡改 G-T**：T01 真删表 `TTFTTT`；T02 真 LISP 开轮廓/分裂 `TFTTTT`；T03 真改声明 `TTTTFT`；T04 machining override 改声明 `FTTTFT`；T05 删记录 `TTTTTF` 不自动补；T06 改任务默认历史不变六项全 T；T07 损坏 state `UUTUUU`；T08 加不存在句柄 `TUTTTT`（CC null unknown）；T09 真 `vla-SetText` 清空 mn 行 → `TTFTTT`；T10 标题-only TEXT/空原生 TABLE → PA false error；T11 读表失败/不完整 → PA null error（纯归一化 facts）；T12 laser/缺 modeSource `UUTUUT`；T13 machining simplified 追加 168 点真轮廓 → PM false warn；T14 斜齿 β15 x0.3 清 beta+hand → `UTFTTT`；T15 未保存/中间目标 GEAR_RECORD_TARGET_UNRESOLVED 零写；T16 reference 删轮廓 → `TFTTTT`；T17 删表+伪标题不通过；T18 同图 cutting+additive 先删可选表 PA 仍 true、再删必需表 PA false、最终 unknown（DC null 与 PA false 并存）；T19 只读调用 state/DWG sha/mtime/备份不变，shaft/bearing 正常；T20 默认拒绝 / legacy 70 实体旧梯形齿 `[LEGACY_GEAR_BEHAVIOR]` 无表无记录 / legacy 环境显式新工艺仍新路径六项全 T。
- **G5 修复 3 个真实缺陷**（代码 `41324a3`）：① `cad-worker.ps1` `Open-DocumentByPath` 活动文档竞态（按最终完整路径精确等待）；② 真实 GB-A3 落表压框风险告警（`gearDetectStandardA3Frame`/`gearTableFrameRisk`/`noteGearTableFrameRisk`，读真实表 bbox）；③ 技术要求续行同列约束（多齿轮不再漏段/串列，多声明按设计 DC null warn）。
- **真机偶发与重试留痕**：快速 `new→draw→save→readback→close→new` 偶发 null-valued expression / temp copy 失败；验收脚本对幂等新建/只读回读有上限重试并记录 `retries`：positive 2、redraw 2、tamper 2，最终全成功，失败尝试无半成品。产品层根因（文档打开竞态）已修；不宣称生产零偶发，也不把产品断言失败重试掉。

## 5. G5 总门槛与静态检查（G5.6）

- **离线**：`npm run test:offline` exit 0，82.21 s，25 入口全 exit 0；24 个计数套件 **12,970** 项 / 0 FAIL + `test-gb-templates` marker-only（`g5-suites.json`：runner 自动计数 11,796 + `test-workspace-state` 573 + `test-gear-g1-control` 601）。较 G4 的 12,761 新增 **+209**（`test-gear-g5` 206 + `test-catalog` +3）。关键：`test-gear-g5` 206、`test-catalog` 1128、`test-gear-g4-host` 1536、`test-gear-g3-host` 1175、`test-gear-g4-deliver` 193、`test-gear-involute` 38、`test-gear-output` 32、`test-host` 3113、`test-host-safety` 560、`test-deliver-readback` 236、`test-gear-g1-host` 2877、`test-gear-g1-control` 601、`test-workspace-state` 573。日志 `final/lead-offline-final.log`（744,311 B，SHA-256 `8fd4d79395f35f59f95793ebcc3c1ffb637d62d7fc48711140b305a6a817007a`）。
- **真机集成**：`DSH_AUTO_CAD_IT=1 npm run test:integration` exit 0，67.39 s，`final/lead-integration-final.log` 末行 `ALL WORKER INTEGRATION TESTS PASSED`。验收期间发现并修掉 worker 文档竞态；最终形态一次通过。
- **双 AST / ASCII**：PowerShell 7.7.0 与 Windows PowerShell 5.1.26100.10248 解析 `cad-worker.ps1` 均 0 error；worker / `deliver-readback.lsp` 非 ASCII 字节均 0；两壳读到同一最终 worker SHA-256（`ed290e35…`）。
- **npm pack --dry-run**：`@hcykksk/dsh-auto-cad@0.48.0`，102 项；含 `parts/involute.js`、`parts/gear-record.js`、`parts/gear.js`、`parts/process.js`、`scripts/test-gear-g5.mjs`、13 份 `scripts/fixtures/g5-d55/` 冻结副本及 docs；无新依赖/lockfile/node_modules。
- **工具面 / 冻结定义**：39 工具（core 17）/ 16 路由 / 42 op / `cad_deliver` 24（15 error / 9 warn）/ `cad_finalize` 13；描述 3,836 + schema 29,589 = **33,425**；`cad_finalize` 定义块 SHA-256 `d48173bb…`、`cad_deliver` `5f4f4e08…` 与 G4 基线一致；版本仍 0.48.0。
- **G0 校验与必须披露**：G5 在 07:48:47 误直接运行 `中间/v0.49.0-g0/verify-g0.mjs`，把 `g0-selfcheck.txt` 覆盖为 G5 时点 128 checks / 123 ok / 5 FAIL（历史时点漂移）；**G0 原始 128/128 输出丢失**。原脚本与其余 15 个 G0 文件字节未改（`static/g0-hashes-before.json`），G0 区段哈希/勾选/引用完好、baseline.log 仍 5,348/0/314,453 B/哈希一致。已在隔离 detached `bc2828b` worktree 用未改原脚本重放 exit0、128/128，`g0-replay/replay.stdout.txt` 明确 **replay @ 2026-12-17T00:09:02Z，非原始输出**。不伪造原件；`verify-g5.mjs`（G5 语义一致性）66/66。后续复核 G0 请用隔离重放，不要直接运行原自证脚本。

## 6. 已知边界索引

完整正文见 [docs/limits.md](../limits.md)「v0.49.0 齿轮直/斜齿（行为变化与已接受边界）」；摘要：仅外啮合直/斜 2D 端视图；解析切线 C1 不宣称折线 C1；trochoid 端面近似与降级档；部分 schema 合法参数 `ROOT_TRANSITION_INFEASIBLE`；点数 4000/实体 3000 硬上限；斜齿 Wk/k 省略；accuracyGrade 缺失不编造；reference 无啮合线；多齿轮不同参数 PM unknown、多真实声明 DC null；TABLE 读回旧 worker `tablesReported:false`、>7 列防御边界；F-04 计数口径/必需件/advisory/readFailed 规则；**无齿轮迹象但存在 ACAD_TABLE 读失败/截断 → `gear.params=ok:null`（读失败优先；非齿轮图带无关坏表被保守拖成 unknown 为已接受边界）**；**`replaces` 仅较晚 gear part 指向更早 gear part 才退役（G6.2 M-1 收紧）**；写侧 text-only 需保持同变换、`annotationsChanged` 恒 true、并发归属门/快照成本上限、提交后 `REDRAW_CLEANUP_FAILED` 不回滚；legacy 只一版（v0.50.0 删除；与任务默认并存时 legacy 判定在前）；G5 偶发重试与 G0 误覆盖重放披露。

## 7. G6.3 最终验收门禁（2026-12-17 实测）

在最终代码/文档树上由 lead 单独运行（不复用 G5 数字；复审修复后重新全量）：

| 项目 | 实测 | 证据 |
|---|---|---|
| `npm run test:offline` | **exit 0**，25 入口，24 计数套件 **12,972 项 / 0 FAIL**（G5 收口 12,970 + G6.2 M-1 收紧新增 2 条回归）；79.92 s；日志 744,679 B，SHA-256 `8033c71aab72deb62cbb16b01e21cb80964e656e101d2adccb6fc1a254565971` | `中间/v0.49.0-g6/offline-final.log`、`offline-final-meta.json` |
| 逐套件复跑 | 25/25 exit 0；`totalOkLines` 11,798 + `test-workspace-state` 573 + `test-gear-g1-control` 601 = **12,972**；0 FAIL；`test-gear-g4-deliver` **195**（原 193），其余套件计数同 G5 | `g6-suites.json`、`suites/*.log`、`run-suites-g6.mjs` |
| `DSH_AUTO_CAD_IT=1 npm run test:integration`（真实 AutoCAD 2026 R25.1） | **exit 0**，64.95 s，末行 `ALL WORKER INTEGRATION TESTS PASSED`；日志 2,643 B，SHA-256 `30ed21de142675ce6686b3b625cf7fa3fb69d54e5675e68148e61358374b2daf`（与 G5 一致） | `integration-final.log`、`integration-final-meta.json` |
| 双 PowerShell AST / ASCII | pwsh 7.7.0 与 Windows PowerShell 5.1.26100.10248 均 0 parse error；worker / `deliver-readback.lsp` 非 ASCII 均 0；worker SHA-256 `ed290e35…` 未变 | `ast-pwsh7.json`、`ast-winps51.json`、`toolface.json` |
| `npm pack --dry-run --json` | `@hcykksk/dsh-auto-cad@0.48.0`，**103** 项（G5 102 + 新增验收文档），2,078,448 B；含 `parts/involute.js`/`gear-record.js`/`gear.js`/`process.js`、13 份 g5-d55、本验收文档；无 node_modules/无新依赖 | `npm-pack-dry-run.json` |
| 工具面 / 冻结定义（`collect-evidence.mjs 202ec6a`） | 39 工具 / core 17 / 路由 16 / op 42 / 检查 24（15 error + 9 warn）/ deliver 面 628 / finalize 面 649；描述 3,836 + schema 29,589 = **33,425 ≤ 33,500**（余 75）；`cad_finalize` 定义 SHA `d48173bb…`、`cad_deliver` `5f4f4e08…` 与 G5 基线 `202ec6a`（及 G4 基线 `3b15fa2`）逐字节一致；版本仍 `0.48.0` | `toolface.json`、`toolface-collect.log` |
| 文档一致性 | `test-catalog` 1,128 项全过（README 189 行、README 徽章/标语=0.48.0、architecture 全部版本标记=0.48.0、39/17/16/42 计数）；G6.1 新主题与未发版状态由 `verify-g6.mjs` 复核 | `verify-g6.result.json` |
| 独立门禁 `verify-g6.mjs` | **102/102 通过，0 失败**：版本未 bump、无依赖/lock、工具面/冻结定义、AST/ASCII、pack、离线/逐套件/集成、文档关键主题、任务清单 G6.1–G6.3 勾选/G6.4 未勾、复审报告存在、G6 改动范围 | `verify-g6.result.json` |
| 改动范围审计 | `git diff --name-only 202ec6a..HEAD`：G6.1 文档 + G6.2 M-1 修复 3 处函数 + 1 个测试文件 + 任务清单/升级方案/验收文档；**无依赖、无工具面/schema/路由/op、无 worker/LISP 改动** | `git diff --stat 202ec6a..HEAD` |

- 复跑约束（实测）：`test-host-safety` 的 A2 断言扫全局 `%TEMP%` 下裸 `dsh-cad-XXXXXX` 目录——同一台机器**不能同时跑两份 `test:offline`**（G6.2 main 首轮因与 audit 并发误报 1 条；audit 单独跑 85.45 s exit 0、main 单独重跑 81.72 s exit 0，均 0 真失败）。G6.3 最终门禁在无并发时单独通过。
- 本节为「G6.3 最终门禁」（发布前实测）；G6.4 发布回读见 §10。

## 8. G6.2 独立只读复审（2026-12-17）

两位**独立只读**复审者，不共享 lead 会话上下文、只写 `中间/v0.49.0-g6/review/`，只报告不改产品/测试/文档：

### 8.1 主复审（g6-reviewer，`review/main/review.md`）

- 独立复跑：完整 `npm run test:offline` 单独重跑 exit 0，81.72 s；25 入口 / 24 计数套件 **12,970** 项 / 0 FAIL（其时点 M-1 修复前，g4-deliver 193 条）；`test:integration` 未重跑（由 lead G6.3 做）。
- 独立真机链路（自写 `real-g6-review.mjs`，只用工作区 `index.js __test.runTool/runWorker` + `exec.workspaceDir`，**不用会话 MCP**；任务 G6-REVIEW 新建 GB-A3）：A cutting profile/fillet 斜齿 β15 right x0.3、B machining simplified z24 无 grade、C reference profile 默认 trochoid x0.2 → **232/232 checks、0 FAIL、retries=0、28 calls**；三图各 1 条真实 part、TABLE 真实 cells 逐格一致（A 12×3 无 Wk/k 且 `[SPAN_NOT_AVAILABLE]`；B 无隐式 bore、`[ACCURACY_GRADE_MISSING]`、Wk/k 独立公式命中；C 基圆 db/2 CENTER、`referenceExtras{baseCircleDrawn:true,meshLineDrawn:false}`）、六项 `gear.*` 全 true；真实 `cad_deliver {require:["drawing"]}`：3 文件/55 检查，verdict=fail 仅因非齿轮通用项（每图 dimensions/scale），六项全 true、D6 摘要/parts 正确、源 DWG sha 不变。**真实篡改 3 例**：`vla-SetText` 把 mn 改成 abc → PA `ok:false`（引用真实 handle）；改技术要求为滚齿 → DC `ok:false`（cutting vs machining）；`cad_edit delete` 删 TABLE → PA `ok:false`（必需表 1/0）。未发现 D5 假通过；47 条纯函数探针 + 代码审阅核对 F-01～F-12 AC（60/61 直接落地，AC-F04-3 字面见下）。
- 结论：**可收口**，Blocker 0 / High 0；Medium 1（文档状态抢跑：§7/§8 占位未回填但状态写已完成——门禁后回填关闭） / Low 6 + Info 2（limits replaces 问号；「坏表→未采用」措辞过宽；CHANGELOG `error:false` 笔误；hubWidth 措辞；AC-F04-3 建议书面记录；并发 %TEMP% 误报；合成 readError 对象形状 detail `[object Object]`；AC-F10-1 笔误指向）。已修/已记：见 8.3。
- `cad_finalize` 零改动独立确认：与 v0.48.0 `1613b37` 的 `cad_finalize` 工具定义块/核心函数/finalizeChecks 导出逐字符相同；`index.js` 只 import `gearParamsHash`，无 `parts/involute.js` import。

### 8.2 离线对抗审计（g6-auditor，`review/audit/review.md`）

- 独立复跑：`npm run test:offline` exit 0，85.45 s（日志 732,342 B，SHA-256 `5686E0C8…`，11,796 ok 行 / 0 FAIL）；逐套件 25/25 exit 0，计数 12,970（修复前）。
- 独立探针：`probe-d5.mjs` 首轮 **77/79**（2 FAIL = M-1 D3/D4）；`probe-state-legacy.mjs` 27/27；`verify-static.mjs` 全过；`probe-nongear-broken-table.mjs` 复现 M-2。
- 发现：Blocker 0 / High 0 / **Medium 2** + Low 3：
  - **M-1** `replaces` 活跃集过宽：`deliverGearActiveParts`/`activeGearParts`/`gearActivePartList` 曾对**任何** part（含更低 index、非 gear 类型）的 `replaces` 都退役 gear part → 篡改记录可把 open 轮廓的 cutting part 洗成六项全 true（D3 `[T,T,T,T,T,T]`，期望 `[T,F,F,T,T,T]`；D4 非 gear 退役 gear）。原为 G4 read brief 的宽松且有测试，但与 F-07「较新的 part」字面不一致 → **lead 取收紧方案**（见 8.3）。
  - **M-2** 无齿轮迹象的非齿轮图遇任一 ACAD_TABLE 读表失败/回读截断 → `gear.params=ok:null`，而 limits 旧自述「无任何齿轮迹象→true」与之不符。**lead 裁决：保留代码**（AC-F04-6 的保守读失败优先；否则读不出的齿轮表可能被当「不适用」放行；既有测试 `G4.5 O-1 kept conservative`）→ 修文档写明「无齿轮迹象**且无读失败** → true；有读失败/截断 → unknown；非齿轮图带无关坏表被保守拖成 unknown 是已接受边界」。不是假通过方向。
  - Low：L-1 占位（门禁后回填）；L-2 `error:false`；L-3 limits replaces 存疑问号。
- **AC 逐条核对（61 条）**：全部有落点/测试/证据；唯一口径冲突为 AC-F04-3 字面「additive/machining 两必填件仅一表→error」vs G4 lead 已裁决「additive 建议→requiredCount=1 → true」——实现/测试与裁决一致，已写入 `中间/v0.49.0-g6/G6口径补记.md` 与本记录 §8.3；F-10 笔误按真值 36.411047 独立核实。
- 未独立重跑：整条 `test:integration`/G5 5,846 全矩阵（真机由 main + G5 记录 + lead integration 覆盖）；旧梯形齿实体级等价依赖既有套件；列为剩余风险（不阻断）。

### 8.3 复审发现处置与复核关闭

| # | 严重度 | 处置 | 复核 |
|---|---|---|---|
| M-1 replaces 过宽 | Medium（audit） | **收紧**：`index.js deliverGearActiveParts`（D5/D6）、`index.js gearActivePartList`（写侧重画目标）、`lib/workspace-state.js activeGearParts`（写侧摘要）改动为「仅较晚 index 的 gear part 的 replaces 指向更早 index gear part id 才退役旧 part；自引用/反向/非 gear 不退役」。`test-gear-g4-deliver` 原 2 条 malformed-order 断言改为新期望 + 新增 2 条 type/order 回归（193→195） | audit scoped re-review `review/audit/rereview.md`：**ADDRESSED**；`probe-d5` 79/79、新 `probe-rereview.mjs` 26/26；g4-deliver 195/195、workspace-state 573、g4-host 1536、g3-host 1175、g1-host 2877、g1-control 601 全过；正常链/旧记录兼容/互指环均验证；无新增 Blocker/High/Medium |
| M-2 非齿轮坏表 unknown | Medium（audit） | **保留代码 + 修文档**：`G6口径补记.md` 第 4 条；guide/limits `gear.params` 写明 readFailed 优先于不适用；既有测试 O-1 锁定 | audit 复核 **ADDRESSED**（文档与代码/AC 一致；行为复跑同前） |
| 文档状态抢跑/占位 | Medium（main） | G6.3 门禁完成后回填本文件 §7/§8、任务清单 §15，状态与实测对齐；`verify-g6.mjs` 检查不含「待回填」 | 回填 + verify-g6 通过后关闭 |
| 坏表措辞冲突 | Low（main L-2） | limits/guide 改为「读表失败/截断（不可读）且注解全可见 → pass 未采用；可读但字段非法 → error 从严」 | audit 复核一致 |
| CHANGELOG `error:false` | Low（main/audit L-2） | 改 `ok:false`（severity error） | audit **ADDRESSED** |
| limits replaces 存疑问号 | Low（main/audit L-3） | 重写为确定语义 + M-1 收紧说明 | audit **ADDRESSED** |
| hubWidth 措辞 | Low（main L-4） | guide/limits 改为仅显式提供才 meta+告警，不传 null 无告警 | audit 核对一致 |
| AC-F04-3 字面 | Low（main L-5） | `G6口径补记.md` 明示 G4 裁决来源 + 本记录；不改 G0 冻结原文 | 记录在案 |
| 并发 %TEMP% 误报 | Info（main L-6） | §7 复跑约束 + G6口径补记第 6 条；不改测试（非本版回归） | 记录在案 |
| 合成 readError 形状 detail | Info（main L-7） | 真实 worker 字符串不触发；合成对象形状会出 `[object Object]`（不改变 ok/severity）；记录为已接受低风险 | 记录在案 |

**独立复审结论**：两条线均无 Blocker/High；2 项 Medium（audit）已修复并由 audit scoped re-review 确认 **ADDRESSED**；main 的 Medium（文档）在本节/§7/§15 回填后关闭；剩余 Low/Info 已修正或记入 limits/本记录。**G6.2 可收口，G6.3 最终门禁通过；G6.4 随后发布成功，见 §10。**

**收尾复核**：两位复审者的最终只读确认均确认原 Medium 已关闭（audit `review/audit/rereview-final.md`：L-1 可关闭、无未关闭 Blocker/High/Medium；main `review/main/rereview-final.md`：原 Medium 已关闭、Blocker 0/High 0）。main 最终确认另指出四处回填残留旧数字（任务清单 §15 的 12,970/计数表述、CHANGELOG 的 82.09 s/744,680 B/SHA `12cb7983…`），已由 docs-only 提交 `69ed802` 改为最终值（12,972、11,798、79.92 s、744,679 B、SHA `8033c71a…`），`verify-g6` 复跑 **102/102**；不涉及行为或门禁结论变化。

## 9. 证据索引

- G0 冻结/基线/披露：`中间/v0.49.0-g0/`（`口径冻结.md`、`schema冻结.md`、`baseline.log`、`g0-replay/`、`g0-selfcheck.txt` 的 G5 覆盖现状）。
- G1–G4：`中间/v0.49.0-g1/` … `中间/v0.49.0-g4/`（ledger、brief/report、review、toolface、AST、offline）。
- G5：`中间/v0.49.0-g5/`（`G5总览.md`、`matrix.json`、`matrix.log`、`final/`、`static/`、`results/`、`real-workspace/`、`verify-g5.result.json`、`g0-replay/`）。
- G6：`中间/v0.49.0-g6/`（`review/main/`、`review/audit/`、`suites/`、`toolface.json`、离线/集成/AST/pack 原始输出、`verify-g6.*`、`G6口径补记.md`——见 §7）。
- 文档：`docs/guide.md`、`docs/limits.md`、`CHANGELOG.md`、`docs/verification/v0480-delivery-readback.md`（v0.48 已发布对照）。

## 10. G6.4 发版与回读（2026-12-17 完成）

- **授权与命令**：G6.1–G6.3 完成并交付待发版后，用户 2026-12-17 回复「发吧」授权 G6.4。master 从 `bc2828b` fast-forward 到发布前 `c6580a9`（保留 G1–G6 线性提交），运行 `node scripts/release.mjs minor --yes --no-npm --verify-download` → **exit 0**（原始日志 `中间/v0.49.0-g6/release.log` 748,014 B、`release-exit.txt`）。脚本完成 bump 0.48.0→0.49.0、同步 `README.md` 3 处与 `docs/architecture.html` 4 处版本标记、离线测试全过、提交 **`a0ef07fcbc8b0e67f32a70b0a05d441156c92a55`**（`chore: v0.49.0`）、annotated tag **`v0.49.0`**（对象 `1b653478d491b0810ab6c5d9bd634dfa9e16bea2`）、推 GitHub/CNB master+tag、创建双端 Release 并上传附件/下载回读校验。
- **GitHub Release**：https://github.com/HCY-PNG-png/dsh-auto-cad/releases/tag/v0.49.0 （name `v0.49.0 — 齿轮 · 直齿/斜齿`，draft false / prerelease false，created 2026-12-17T01:00:35Z）；附件 `hcykksk-dsh-auto-cad-0.49.0.tgz` **2,083,504 字节**，digest `sha256:B29E0191026495273557A978344F7FAEB1684C78ADF962669A481BFE7C14F369`；`gh release download` 本地复核 SHA-256 一致。
- **CNB Release**：id `2133366775122825216`，name `v0.49.0 — 齿轮 · 直齿/斜齿`，is_latest true，created 2026-12-17T01:00:49Z；附件同名、2,083,504 字节、hash_value `b29e0191026495273557a978344f7faeb1684c78adf962669a481bfe7c14f369`（与 GitHub 同一字节）；API 回读 `中间/v0.49.0-g6/cnb-release.json`。
- **npm（Trusted Publishing / OIDC）**：tag 推送触发 publish workflow **run 49946706047 success**（https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/49946706047；日志确认 `npm publish` 带 provenance，103 files）。registry：`@hcykksk/dsh-auto-cad@0.49.0` 为 **`latest`**，publish time **2026-12-17T01:07:19.947Z**；`npm pack @hcykksk/dsh-auto-cad@0.49.0` 下载复核：**2,077,310 B**、SHA-256 `D15759A360B20D2CECF46EF525BCE58C86D1FC65B82E46F52AE89781433FF819`、shasum `6e24ccb782c86784313a2e218374c777abe343de`、integrity `sha512-OJOZd2Dzy+LQNIIhJa+yHEH61bqxyT5TMUEMINytmYYBkuoaNtjECjCD0yJmTWjUcykixSub7D8Nw5Bxclg0jw==`、fileCount 103、unpackedSize 7,174,716；与 GitHub 附件**文件清单 103 项完全一致**、字节不同（CI 重打包，沿用既有披露口径）。包内 package.json=0.49.0、README 徽章=0.49.0、CHANGELOG 有 v0.49.0 段；包内文档为 tag `a0ef07f` 的快照（部分验收/limits 行仍为发版前状态）。
- **Actions / CI**：publish run 49946706047 success。release 提交 `a0ef07f` 的 CI run **49946698235 failure**：Node 20/22 的 `test-deliver-readback` 用 en-US windows-latest（ACP 1252）把合成夹具里的中文写成 `?`（8 checks；本地 zh-CN ACP 936 通过）——**非产品缺陷**。修复提交 **`58eb83e`** 仅改 `scripts/test-deliver-readback.mjs`（宿主 ACP 不能表示中文时测试夹具回退 CP936，模拟 zh-CN AutoCAD 环境；不改产品/行为/版本）。push 后 CI run **49947205846 success**：Node 22、PowerShell 语法成功；Node 20 首跑 `test-gear-g1-host` J 并发锁 2 s 重试窗口偶发超时（子进程 A exit 1），`gh run rerun 49947205846 --failed` 后 Node 20 success（最终 run conclusion success）。发布后仅上述测试夹具修复与 docs 回填，产品代码/行为在 tag 后无改动。
- **发版后状态**：`package.json` 0.49.0；README 版本标记/徽章 0.49.0；`docs/architecture.html` 四处版本标记 0.49.0；`docs/limits.md`/验收记录/CHANGELOG/任务清单/升级方案回填为已发布；任务清单 G6.4 与 DoD `[x]`。回填 docs 提交为 docs-only（hash 见 `git log master`）。证据：`中间/v0.49.0-g6/release.log`、`release-exit.txt`、`release-summary.json`、`npm-verify/`（npm/github tarball、文件清单、抽取的 package.json 等）、`cnb-release.json`。
