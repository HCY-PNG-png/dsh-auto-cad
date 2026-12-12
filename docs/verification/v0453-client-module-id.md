# v0.45.3 客户端模块 id 与包名对齐（验证记录）

- **日期**：2026-12-12
- **变更面**：`client.js` 第 2 行的浏览器模块注册 `id`；`scripts/test-catalog.mjs` 新增一条门禁断言。
- **未变**：37 个 `cad_*` 工具、16 条面板路由、41 个 worker op、工具面 33,465 字符、`/panel` payload、`PANEL_ID`（`dsh-auto-cad`）与 `/dsh-auto-cad/…` 路由前缀。
- **结论**：宿主下发的浏览器模块已按包名注册，面板与左侧 CAD 入口恢复；离线 14 套件 **4,149** 断言全绿。

## 1. 症状与影响面

升级到 0.45.0–0.45.2 的用户看不到左侧 **CAD** 入口，也没有面板；工具本身正常：

- `GET /dsh-auto-cad/panel` 返回 200（28,268 B payload，`version` 为当前版本），说明宿主插件（工具 + 面板路由）已加载；
- 缺的是**浏览器半边**：面板组件与 `sidebar.panellist` 的 CAD 入口都由 `client.js` 在 `apply()` 里注册。

## 2. 根因：注册 id 与包名漂移

| 位置 | 值 |
|---|---|
| `package.json#name`（改名提交 `82419e6`，v0.45.0 起） | `@hcykksk/dsh-auto-cad` |
| `client.js`（v0.45.0–v0.45.2） | `window.__ModuleLoader__.load({ id: 'dsh-auto-cad', … })` |

DSH 的客户端模块系统（安装版 `@deepseek-ai/dsh-client-modules`，DSH 0.2.2-rc.5）约定：

- client graph 的 row id 就是**包名**（`graphRow(id, …)` 的 `id` 来自 manifest package name），`window.__DSH_BOOT__` 按这个 id 下发；
- 浏览器端 `__ModuleLoader__` 把 factory 登记在**注册 id** 下，shell 按 row id 取 factory；
- 官方文档 `references/ui-plugin.md` 原话：*“The browser artifact registers a lazy factory whose id equals the package name.”*；本机 91 条官方 client graph row 全部是完整包名（含 `@deepseek-ai/…`）。

所以 factory 被登记在 `dsh-auto-cad` 名下，宿主查 `@hcykksk/dsh-auto-cad` 取不到 → `client.js` 的 `apply()` 不执行 → 面板 slot 与左侧入口都没有注册。工具走 `index.js` 的宿主 bundle，不受影响，因此症状是「只有 UI 消失」。

## 3. 修复

```js
window.__ModuleLoader__.load({
  id: '@hcykksk/dsh-auto-cad',
  …
})
```

`PANEL_ID`、面板路由前缀与 payload 均**不变**（它们和模块 id 是两套标识），旧任务、旧面板数据、旧链接不需要迁移。

## 4. 证据

环境：运行中的 DSH 桌面版（profile `desktop`，插件以 `link:` 指向本仓库，宿主 `0.2.2-rc.5`）。以下探针都是只读 HTTP，直接打宿主已注册的 `/plugins` 路由与 `/plugins/events`。

### 4.1 宿主实际下发给浏览器的 bundle

请求 `plugins/??@hcykksk/dsh-auto-cad/client.js&rev=<artifact rev>`（`@deepseek-ai/dsh-client-modules` 的同一条 combo 路由）：

| | 文件 | rev | 下发字节 | 注册行 |
|---|---|---|---|---|
| 修复前 | 301,919 B（sha256-16 `f594328f10bbe3dc`） | `ac6049a5c5da` | 301,997 B | `id: 'dsh-auto-cad'` |
| 修复后 | 302,252 B（sha256-16 `7731536fd46a9bec`） | `a25b8178d580` | 302,330 B | `id: '@hcykksk/dsh-auto-cad'` |

`PANEL_ID` 在两版里都仍是 `dsh-auto-cad`（有意保留）。

### 4.2 宿主的 client graph row

`GET /plugins/events` 的 `graph` 事件（共 91 行）里，本插件的 row：

```json
{
  "id": "@hcykksk/dsh-auto-cad",
  "url": "plugins/??@hcykksk/dsh-auto-cad/client.js&rev=a25b8178d580",
  "rev": "a25b8178d580",
  "inject": ["@deepseek-ai/dsh-client-ui-conversation"],
  "immediately": true
}
```

改名前的不带 scope 的残留 row（profile `bundles` 里仍有 `dsh-auto-cad`，`installed:false`）在宿主 graph 中**不存在**：以同一 rev 请求 `??dsh-auto-cad/client.js` 返回 404，说明它已不参与加载。

### 4.3 HMR 通知

改 `client.js` 后宿主的 HMR 立即重组 graph，并向浏览器推送：

```
data: {"type":"rebuilt","id":"@hcykksk/dsh-auto-cad","rev":"a25b8178d580"}
```

即浏览器拿到的模块 id 是包名，刷新页面或热更新后 `apply()` 会正常执行。

### 4.4 离线门禁

`scripts/test-catalog.mjs` 在既有的 fake `window.__ModuleLoader__` 沙箱里捕获 `definition.id`，断言它等于 `package.json#name`：

```
ok - client module registers under the package name DSH looks up
```

全量 `npm test`：14 套件 **4,149** 断言（v0.45.2 时 4,148；`test-catalog` 962 → 963），0 失败，退出码 0（日志 `中间/v0453-offline.log`）。

### 4.5 发布物

- tag `v0.45.3`，Release 附件 `hcykksk-dsh-auto-cad-0.45.3.tgz`（1,371,232 B，SHA256 `6D01F20F…369C9FD7`），双端上传并回读校验通过；
- npm 由 GitHub Actions Trusted Publishing 发布（[run 48993035940](https://github.com/HCY-PNG-png/dsh-auto-cad/actions/runs/48993035940)，tag 触发），`latest` = 0.45.3；
- **registry 传播**：`npm publish` 返回 `+ @hcykksk/dsh-auto-cad@0.45.3` 后，registry 的 packument 约 **4 分钟**后才出现该版本（`time.0.45.3` = 2026-12-12T15:46:47Z），期间 `npm view` / `registry.npmjs.org` 查询都还是 0.45.2。为排除「静默失败」，期间用 `workflow_dispatch`（`dry_run=false`）重跑了一次 `publish`：这次在版本已存在后失败（预期），反向证明首次 PUT 已被 registry 接受。以后发布校验要按「轮询到可见」处理，不能以发布命令返回码或前几分钟的查询结果为准；
- **发布物内容校验**：从 registry 下载 `dsh-auto-cad-0.45.3.tgz`（1,366,916 B，sha256 `D4DFF30B…D54B82BF`，CI 在 Ubuntu 打包，字节与 Release 附件不同、文件集相同），解包后 `package/client.js` 里是 `id: '@hcykksk/dsh-auto-cad'`，`package.json` 版本 0.45.3。

## 5. 未覆盖 / 已知限制

- **没有做浏览器 DOM 断言**：桌面 GUI 的 Web 服务需要启动时 token（无头浏览器直接访问返回 401），本轮没有取到可用 token。宿主侧证据（graph row、下发 bundle、HMR 通知）已覆盖「浏览器会拿到修好的模块」；「左侧出现 CAD 图标」由用户在桌面 GUI **刷新后确认恢复**（2026-12-12）。以后若要自动化这一层，需要拿到 `dsh web` 的带 token 链接（启动时打印）或用干净的临时 profile 起一个验证实例。
- **profile 残留**：`~/.dsh/profiles/desktop/package.json` 的 `bundles` 里仍有改名前的不带 scope 的 `dsh-auto-cad` 行（与 `node_modules/dsh-auto-cad` junction）。宿主已不加载它（见 4.2），本轮不动 profile；建议下次重装/重载插件时清理，避免以后误判。
- 门禁只覆盖 `client.js` 这一个注册点；其它包级标识（locale 的 `title`、`README` 的图注）仍是旧名，属展示文案，不影响加载。

## 6. 复跑

```powershell
npm test                                    # 4,149 断言
node 中间/probe-served-client.mjs 57404     # 宿主下发的 bundle 与注册 id
node 中间/probe-graph-row.mjs 57404         # client graph row / rev
```

探针直接请求运行中宿主的 `/plugins` 与 `/plugins/events`（无需 token，只读）。
