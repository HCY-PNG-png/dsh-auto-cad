# dsh-auto-cad

让 DeepSeek Harness 直接操作本机 **AutoCAD 2026**：37 个 `cad_*` 工具覆盖图纸查看与体检、批量绘图与编辑、模型/布局出图与交付包、BOM 与图纸维护，并带一个显示当前任务、最近出图、进度取消和常用命令重跑的面板；另外内置并自动安装 **GB/T 14689 A1–A4 国标图纸模板**，不覆盖用户已有文件。仅支持 Windows，需安装 AutoCAD 2026。

插件不依赖任何原生模块。每次调用把请求写成临时 JSON，用 PowerShell 5.1 或 7 跑 `cad-worker.ps1`，脚本通过 AutoCAD 的 COM 自动化接口（`GetActiveObject("AutoCAD.Application")`）操作图纸，最后输出一行 JSON 给 Host。COM 调用在 AutoCAD 忙时会被系统拒绝，脚本内部会按 `RPC_E_CALL_REJECTED` 自动重试。默认使用常驻 worker 复用进程；`DSH_AUTO_CAD_NO_DAEMON=1` 可退回一次性进程。

## 快速开始

1. 确认本机是 Windows，并已安装 **AutoCAD 2026**（插件通过 COM 附着，旧版本可能缺少部分属性）。
2. 让 DSH 连接 AutoCAD：`cad_connect {start:true}`（AutoCAD 已打开时省略 `start`）；卡在命令/对话框时用 `cad_connect {recover:true}`。
3. 开工前先建档：`cad_workspace {action:"begin", task:"减速器装配图"}`，之后的输出会自动落到该任务的 `交付/` 与 `中间/`。
4. 看图和体检：`cad_status` 看环境、`cad_inspect` 出图纸概览（图元/图层/图幅/问题）、`cad_query` 读几何与文字、`cad_preview` 出 PNG 看效果。
5. 画图/改图：`cad_draw` 批量建图元、`cad_edit` 按句柄或筛选改图元、复杂多步逻辑用 `cad_lisp` 一次做完；`cad_transaction` 可把多步修改合成一个事务。
6. 出图交付：`cad_file action=export_pdf`（单张）、`cad_batch_plot`（多张合并带书签）、`cad_package`（PDF + 低版本 DWG + DXF + 清单 + zip）。
7. 面板：DSH 插件页的面板显示当前任务、最近出图（可内嵌预览 PDF，标题行可搜索图名/任务）、进度/取消与常用命令重跑；失败行会显示结构化错误码，右上角「导出诊断」可下载环境/worker/面板路由/最近错误的 JSON。改插件文件后在插件页点「重载插件」即可生效（客户端界面改动需刷新页面）。

完整参数、示例与注意事项见 [docs/guide.md](docs/guide.md)；所有限制见 [docs/limits.md](docs/limits.md)；版本变更见 [CHANGELOG.md](CHANGELOG.md)。

## 工具（37 个）

| 工具 | 用途 |
| --- | --- |
| `cad_connect` | 附着到运行中的 AutoCAD，或在 `start=true` 时启动它；`recover=true` 会按 Esc 解开卡住的命令 |
| `cad_status` | 读当前图纸状态、布局、打开的图纸、系统变量、图形范围、打印设备可用 media 列表 |
| `cad_query` | 读图层（含线宽）、图元几何（含句柄）、按句柄查包围盒、按窗口过滤图元、按关键字查文字、块、样式、系统变量；相同查询复用缓存 |
| `cad_preview` | 把图纸渲染成 PNG 预览图并返回路径（只读；支持 window 局部裁切与 scale/origin 坐标换算，图纸未修改时相同参数复用缓存，配合 `read_image` 看效果） |
| `cad_draw` | 一次批量画直线、圆、圆弧、多段线、文字、块、标注 |
| `cad_edit` | 按句柄或按图层/类型筛选修改属性、移动、复制、旋转、缩放、镜像、删除；一次调用合并成一个撤销步 |
| `cad_layer` | 批量建层/改色/线宽/线型/冻结锁定/关闭打印，或把 0 层对象整体迁到指定层；支持 dryRun |
| `cad_dim` | 编辑已有标注：改文字覆盖、改样式、改 DIMSCALE、改箭头类型、更新、设 DIMASSOC=2 更新 |
| `cad_title` | 识别“线+文字”标题栏里的图名：先块属性，再按图名标签/关键词/字高/位置打分返回候选 |
| `cad_undo` | 撤销最近的编辑（`_.UNDO`） |
| `cad_transaction` | 事务式编辑：begin 建撤销标记+备份点，commit 保留，rollback 一次性回滚；工具报错自动 rollback |
| `cad_inspect` | 一次调用返回图纸概览：文件状态、布局、图元/图层统计、图形范围/图幅、体检问题、下一步建议（体检 + 统计合一，复用 review 缓存，支持 verbose/overlapChecks 等参数） |
| `cad_batch_plot` | 多图纸批量 1:1 出 PDF、自动裁白边、合并成带书签的交付 PDF（临时副本，不改原图）；`layouts` 可批量出图纸空间布局；`previewPng=true` 可顺带每张图 PNG；`titles`/`titleMap` 可指定书签图名；面板显示实时进度、可取消 |
| `cad_layout` | 新建 A0–A4 布局（A4 默认纵向，其余横向）、按比例建视口、从图纸空间出 PDF |
| `cad_frame` | 生成与内置 GB-A1–A4 模板一致的图框/标题栏（A0–A4，按比例缩放）；检测到已有标题栏默认跳过，`force=true` 强制叠加 |
| `cad_diff` | 对比两版 DWG 的几何/文字差异（Model/任意布局/all），支持文件夹成对比较、HTML 报告与差异标记 DWG |
| `cad_xref` | 外部参照：列表 / 绑定 / 路径修复 / 打包（把参照复制到 DWG 同目录并改相对路径） |
| `cad_bench` | 只读性能基准：文档信息、整图 LISP dump、逐图元 COM 采样、缓存命中后的 query 100/500 与 count，返回分阶段耗时、readPath 与瓶颈提示 |
| `cad_rename` | 批量重命名图层/块/文字样式/标注样式/布局，或磁盘上的 DWG/DXF/PDF 文件；默认先预览 |
| `cad_clean` | 清理模型空间：删重复图元、零长度线、空文字，再 PURGE + AUDIT；默认自动备份、执行并保存 |
| `cad_snapshot` | 版本快照：自动快照带元数据，可列历史、按时间点回滚、按数量清理 |
| `cad_fonts` | 检查文字样式引用的字体是否缺失（换电脑文字变“问号”的主因），`fix=true` 可替换为可用字体 |
| `cad_batch_attr` | 批量修改多张 DWG 的标题栏/块属性，支持 `{stem}`、`{index}`、`{date}` 等占位符；默认先预览 |
| `cad_hatch` | 从内部点或闭合边界创建剖面线/实体填充，图案、比例、角度、图层可设 |
| `cad_symbol` | 插入 GB 常用符号：表面粗糙度、基准、向视图箭头、剖切符号、中心线标记、形位公差框格、中心孔标记 |
| `cad_part` | 参数化零件：齿轮、阶梯轴、螺栓/螺母/垫圈/键/销、滚动轴承、弹簧（GB 简化画法，一次出图） |
| `cad_text` | 批量查找/替换文字（TEXT/MTEXT/块属性），支持正则、统一字高/样式、跨图纸 |
| `cad_bom` | 导出块属性 / AutoCAD 表格为 CSV 或真正的 Excel 工作簿（xlsx，多 sheet，GB 明细表排版），可从 CSV/Excel 按句柄或图号回写，也可把 CSV/XLSX 写成 AutoCAD TABLE（`action=write-table`） |
| `cad_standard` | GB 图层/线型/标注样式/文字样式模板：检查或一键套用 |
| `cad_pdf` | PDF 工具（纯 JS）：info / merge / extract / split / rotate（旋转）/ reorder（重排）/ stamp（水印页码）/ cover（封面目录页） |
| `cad_plot_style` | 打印样式与页面设置：列出/检查/套用 CTB/STB（monochrome 出黑白），可批量处理多张 DWG |
| `cad_package` | 一键交付包：合并 PDF（默认带封面/目录，可加水印/页码）+ 低版本 DWG（+DXF）+ 字体检查 + 清单 + zip；`titleMap`/`titles` 可覆盖目录，`titleFromTitleBlock` 支持线+文字标题栏启发式识别 |
| `cad_selftest` | 在临时图纸里自测新建/绘图/查询/编辑/撤销/LISP/预览/另存，不碰你的图纸 |
| `cad_lisp` | 在当前图纸执行一段 AutoLISP 并取回结果（多步绘图首选）；可传 `file` 直接加载 .lsp，返回真实执行耗时 `acadMs` |
| `cad_command` | 发送命令行命令并等待执行完成（轮询 CMDACTIVE；只读命令不产生 DWG 备份） |
| `cad_file` | 新建（`template="GB-A3"` 可直接从国标模板新建）、打开、保存、另存 DWG/DXF（2018/2013/2000）、导出 PDF（可顺带 PNG 预览）、清空模型/布局空间、关闭（按路径/全部）、列出图纸 |
| `cad_workspace` | 管理输出目录：按任务建 `交付/` 与 `中间/`，让 `cad_file` 的相对路径自动落位 |

## 工具集与上下文成本

默认注册全部 37 个工具；每个工具的描述压到 1–2 句（约 250 字符内），完整参数说明在 JSON schema 里。
v0.29 起工具面（描述 + 参数 schema）从约 **49.8K 字符降到 29.5K**（约 -41%），细节搬到了 [docs/guide.md](docs/guide.md)。

对上下文敏感的会话可以只注册常用工具：

```powershell
$env:DSH_AUTO_CAD_TOOLSET = "core"   # 约 17 个日常工具（连接/查询/体检/绘图/编辑/文件/出图/交付/文字/图层/标准）
```

改完环境变量后在插件页重载插件；不设或设为 `full` 即恢复全部工具。链式工具（如 `cad_package` 内部调用批量出图）不受 core 模式影响。

## 已知限制（摘要）

- **仅 Windows**，需要已安装 AutoCAD 2026；同一时刻只有一个自动化调用，工具之间会排队。
- 首次调用要启动常驻 worker（约 1–2 秒）；批量操作优先 `cad_draw`/`cad_lisp` 一次做完，而不是逐个图元调用。
- 工具执行期间不要手动操作 CAD 窗口，否则会和脚本抢输入；`cad_command` 只适合能一次跑完的非交互命令。
- `cad_preview`/`cad_batch_plot` 依赖 AutoCAD 的打印驱动与图幅，本机 `DWG To PDF.pc3` 的边距不同可能影响纸张选择。
- `cad_selftest` 新建临时图纸较慢（本版 AutoCAD 约 30 秒），自检通常 30–40 秒。
- `cad_query`/`cad_edit filter` 等读取基于 worker 内整图 dump 缓存；改图后自动失效，外部手动改图的极端情况见完整限制。
- 写操作前备份失败会直接中止（`BACKUP_FAILED`）；`export_pdf` 改用命令行 `-PLOT` 出图，已保存图纸在临时副本上出图、不改原图（有未保存修改时就地出图）。

完整清单（60+ 条，按工具分类）见 [docs/limits.md](docs/limits.md)。

## DSH 版本要求

本插件兼容 **DSH 0.2.2**，rc 版本不限（验证版本为 0.2.2-rc.5）。

- 兼容 `0.2.2-rc.5`、`0.2.2-rc.6`、`0.2.2-0`、`0.2.2` 等核心版本为 0.2.2 的版本；`0.2.1`、`0.2.3`、`0.2.9`、`0.3.x`、`1.x` 均视为不兼容。
- `package.json` 里的 `engines.dsh` 是 `">=0.2.2-0 <0.2.3-0"`：DSH 插件管理器在安装/启用时做 semver 检查（prerelease 参与比较），不满足会以 `incompatible-version` 拒绝；不要用版本豁免绕过，除非你确认能承担崩溃/数据损失风险。
- 运行时再检测一次（依次读 `DSH_INSTALL_DIR`、Desktop 的 `app.asar`、常见 npm 布局里的 `@deepseek-ai/dsh/package.json`）：
  - 核心版本不是 0.2.2 时面板顶部显示红色横幅「DSH 版本检查：…」；
  - `cad_status.environment.dsh` 返回 `{status, relation, runtimeVersion, expectedVersion, compatibleVersion, compatibleRange, message}`（`status` 为 `ok`/`mismatch`/`unknown`，`relation` 为 `same`/`same-base`/`newer`/`older`/`unknown`）；
  - `environment.issues` 增加 `dsh-version` 或 `dsh-version-unknown` 警告，并给出升级/回退建议。
- 升级/回退 DSH 后，在插件页点「重载插件」重新检测；本地目录链接安装可能绕过包管理器校验，此时以面板横幅/`cad_status` 为准。

## 安装与卸载

插件以本地目录形式安装（`plugin_manager` → `install_bundle`，目标为本目录），`index.js`、`client.js`、`pdf-tools.js`、`png-tools.js`、`bom-tools.js`、`gb-templates.js`、`dsh-version.js`、`parts/`、`templates/`、`cad-worker.ps1`、`cad-watchdog.ps1`、`gb-uninstall-prompt.ps1`、`pdf-render.ps1`、`review.lsp`、`notify-pwsh7.ps1`、`cordis.patch.yml`、`scripts/` 和 `locale/`、`icon.svg` 会一起打包。安装后目录被链接进 profile，**移动或删除本目录会让插件失效**。兼容 DSH 0.2.2（rc 版本不限，见上一节）。

在 DSH 的「插件」页面可以停用或移除它；移除后 `cad_*` 工具立即消失，已打开的 AutoCAD 不受影响。

## 测试与开发

```powershell
npm test                      # 离线测试（不需要 AutoCAD）
$env:DSH_AUTO_CAD_IT = "1"; npm run test:integration   # 需要 AutoCAD，会新建临时图纸
npm run test:all              # 离线 + 集成
```

- `dump.lsp`、`review.lsp` 必须和 `cad-worker.ps1` 放在同一目录；移动插件时要一起带走。
- 常驻 worker 会缓存已加载的脚本：改 `index.js`/`client.js` 后在插件页重载插件，改 `cad-worker.ps1`/`dump.lsp` 后还需等 worker 重启（重载插件会停止常驻 worker）。
- `DSH_AUTO_CAD_WORKER` 可指向别的 worker 脚本（测试/开发用）；`DSH_AUTO_CAD_NO_DAEMON=1` 退回一次性进程；`DSH_AUTO_CAD_SHELL` 可强制 pwsh/powershell。
- 软件架构速览：[docs/architecture.html](docs/architecture.html)（分层拓扑 + 9 条关键链路，可切浅色/深色，悬停高亮）。

### 发版（GitHub + CNB 双远端，一条命令同步）

```powershell
# 1) 先在 CHANGELOG.md 写好 "## vX.Y.Z ..." 段落并提交（脚本要求工作区干净）
node scripts/release.mjs patch         # 预演：只做检查（干净树/标签冲突/CHANGELOG/令牌）并打印计划
node scripts/release.mjs patch --yes   # 执行：改版本 → npm test → 提交 → 打 tag → 推送两边 → npm pack → 两边各建 Release
```

- 自动识别远端：`github.com` 的remote 发到 GitHub Release，`cnb.cool` 的 remote 发到 CNB Release；只在一边时只发一边。用 `--remote=<name>` 可以只对某个远端发版。
- 同一份 `npm pack` tarball 上传到所有远端（SHA256 相同），上传后自动比对两边返回的摘要；`--verify-download` 会再把附件下载回来逐个校验字节。
- 版本参数：`patch` / `minor` / `major` / 明确的 `X.Y.Z`。常用开关：`--current`（不升版本，直接发布 `package.json` 里已提交的当前版本——适合版本号已经提前改好的情况）、`--skip-tests`、`--integration`（额外跑需要 AutoCAD 的集成测试）、`--no-push`（只做本地提交 + tag）、`--no-release`（推送但不建 Release）、`--resume`（某个远端推送失败后接着完成）、`--verify-download`（把附件下载回来逐字节校验）、`--allow-missing-changelog`（用 git log 兜底发布说明）。
- 令牌：GitHub 用 `GITHUB_TOKEN` / `GH_TOKEN`，CNB 用 `CNB_TOKEN`，都没有时复用 `git credential fill`（Git Credential Manager）；令牌不落盘、不写进 `.git/config`。
- 失败不会留下半成品：测试失败会自动还原 `package.json`；某个远端推送/发版失败只影响它自己，其余远端继续，最后打印恢复命令，`--resume --yes` 可补完。
- 脚本零依赖，Node 20+ 直接运行；远端地址支持 HTTPS/SSH。

## 许可证

本项目采用 **MIT** 许可证开源：可以自由使用、修改、分发和商用，只需保留版权声明与许可声明。完整条款见仓库根目录的 [LICENSE](LICENSE)；`package.json` 的 `"license": "MIT"` 与 GitHub/CNB 两个仓库的许可证设置均为 MIT。
