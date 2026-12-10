# C1 面板命令队列 · 真机 UI 验收记录

> 验证对象：**v0.43.0（含 C1 命令队列）**，2026-12-10 发版后补测
> 结论：**通过，未发现缺陷，无需 hotfix**；本记录随 v0.43.1 留档。

## 1. 环境

| 项 | 值 |
| --- | --- |
| 系统 | Windows 10 Home China 10.0.26300（64 位） |
| DSH | 0.2.2-rc.5（与本插件验证版本一致） |
| 插件 | dsh-auto-cad **0.43.0**（`/panel.version=0.43.0`，`/panel.commands.available=true`） |
| AutoCAD | AutoCAD 2026 R25.1（`ACADVER 25.1s`），临时 DWG（3 个空白图元副本，非用户图纸） |
| 浏览器 | Google Chrome（headless，真实 Chromium 渲染 + 真实 React 18 DOM） |

## 2. 方法（为什么是独立 harness）

DSH Web GUI（`http://127.0.0.1:<port>`）需要 `dsh web` 打印的访问 token，当前会话拿不到；
直接驱动桌面窗口又会抢焦点、干扰用户会话。因此使用**同源 harness**：

- 真实 Chrome 加载真实 `client.js`（发布包里的同一份 bundle），挂载真实 `CadPanel` 组件；
- 面板所有请求经同源代理转发到真实 DSH 插件进程的 `/dsh-auto-cad/panel`、`/dsh-auto-cad/rerun`、
  `/dsh-auto-cad/queue-cancel` 路由（token/Host/Origin 语义与浏览器直连一致）；
- 长任务由真实 AutoCAD 执行真实 `cad_batch_plot`（3 张临时 DWG，每次约 15 秒），
  队列里的重跑由真实宿主队列调度、真实 `runTool` 执行；
- 侧栏「CAD」入口本身已在桌面应用中确认存在；harness 只替换 DSH 外壳与主题 token。

深色截图使用 DSH 深色主题 token 的近似值（harness 拿不到应用内主题变量），
因此**布局/交互/文案是真实渲染结果，深色配色为近似**；浅色使用面板自带 fallback token。

## 3. 验收场景与观察到的真实 UI 状态

1. 面板选中任务 `C1UI验收`，点「batch_plot · 批量出图 3 张」→ 长任务卡片出现：
   `正在批量出图 0/3 0% 取消任务`。
2. 长任务运行中点「query」chip → notice：
   **「已加入命令队列（第 1 位），等待原因：另一条重跑正在执行」**；
   队列区块出现 `#1 cad_query · 查询 layers · C1UI验收 · 等待 N 秒 · 取消`。
3. 再点时间线另一条 `cad_query` 的 ↻ → 队列变 **2 条等待**，`#1`/`#2` 位次、等待时长正确；
   notice 变为「已加入命令队列（第 2 位），等待原因：另一条重跑正在执行」。
4. 点队首「取消」→ notice **「已取消排队命令：cad_query · 查询 layers」**；
   队列重新编号为 1 条，长任务继续推进（`1/3 33%`）不受影响。
5. 队列跑干后：队列区块消失；操作时间线新增 `cad_query` 与 `cad_batch_plot` 执行记录
   （`cad_batch_plot 14872 ms`），无失败提示、无 `lastFailure`。

截图与原始过程数据：

| 文件 | 内容 | SHA256 |
| --- | --- | --- |
| `c1-ui-light.png` | 浅色：长任务 + 2 条排队 + notice（460×780） | `F87E029E34DD2D211E31C9362ED1ED6B0D87273613FD8644CAB502F2D7D01893` |
| `c1-ui-dark.png` | 深色近似 token：同一状态 | `3BFF53A73DE6FFE2D96A85A74BCF2C1F02CD0B15297800BDC2C63AD73E8B140A` |
| `c1-ui-cancel.png` | 取消队首后：剩余 1 条、notice、长任务 `1/3 33%` | `502433A725BCC0AEEE01EE43676E21EEB35331B599E573B09AB12833F3040904` |
| `c1-ui-scenario.json` | 每步 DOM 文案 + `/panel.commands` 原始状态 + 时间线 | `731288E52B83D87A6D83F664F222EDFA2A17A6C9EE321C052367DD2ADD6D2677` |

## 4. 覆盖点对照

- 忙时重跑**入队**而不是 409：✅（notice + 位次）
- 队列区块**位次/工具/参数摘要/任务/等待时长**：✅（真实 DOM 文本核对）
- **只队首可取消**、取消后**重新编号**、后续命令仍执行：✅（取消头后剩 1 条，跑干后时间线出现该命令记录）
- **长任务不受队列影响**（进度/取消按钮）：✅（1/3 33% 继续推进）
- 队列跑干后区块消失、结果落时间线、无失败误报：✅

## 5. 已知限制（验收口径）

- harness 非完整 DSH 外壳：输入框/侧栏会话列表等外壳交互不在本次范围；面板组件即 C1 全部 UI。
- 深色配色为近似 token；如后续需要官方深浅色对照，需在 DSH Web GUI 带 token 打开后截图。
- 本次只验 C1；A1/B1/B2/B3/A2/A3 的既有真机记录见各版本 CHANGELOG 与规划文档。
