# dsh-auto-cad 与 DSH 0.3.0-rc.1 兼容性分析

分析时间：2026-12-13
分析对象：`@hcykksk/dsh-auto-cad` **0.45.4**（本仓库，以 `link:` 方式装进 desktop profile）
目标运行时：DeepSeek Harness **0.3.0-rc.1**
当前运行时：DeepSeek Harness **0.2.2-rc.5**（桌面版 `@deepseek-ai/dsh-desktop-runtime` 0.2.2-rc.5）

---

## 0. 结论先说

**当前 0.45.4 不适配 0.3.0-rc.1，而且不是"可能出问题"，是启动阶段就被整行禁用：插件不会加载，37 个 `cad_*` 工具、CAD 面板、面板 HTTP 路由全部不会出现。**

但**根因只有一处**：`package.json` 的 `engines.dsh` 区间。新版本的兼容性预检在读取插件清单时会直接拒绝，与插件代码无关。

代码层面我逐项核对过（工具注册、参数 schema、webServer 路由、Cordis、客户端模块加载器、slots、React 19、DOM 标准 props），**没有发现必须改写的破坏性变更**——`client.js` 一行都不用动，`index.js` 的接口也不需要改。

只有一处**行为变化**需要你拍板：0.3.0 给 HTTP 路由加了默认"必须已认证"的准入，你的 16 条面板路由从"公开 + 自带 token"变成"先过 DSH 认证、再看自带 token"。GUI 里面板照常能用（见 §3.1），但**外部脚本/curl 直接访问面板接口会变成 503**。

要跑在 0.3.0-rc.1 上，二选一：

| 方案 | 做法 | 适用 |
| --- | --- | --- |
| **A. 改包（推荐）** | 改 `engines.dsh` + `dsh-version.js` 版本常量，升到 0.45.5，重跑测试 | 正式发布 0.46.x |
| **B. 豁免（先验证）** | `compatibility.json` 里给 `@hcykksk/dsh-auto-cad@0.45.4` 授权 `0.3.0-rc.1` | 装新版后想立刻试跑，不改代码 |

> **决策（2026-12-13）**：定案走 **0.3.x 单线**（方案 A），不保留 0.2.x 双支持。改动已按本次分析落地：`engines.dsh` → `>=0.3.0-0 <0.3.1-0`、`dsh-version.js` 三个常量与注释、README/README.en、locale ×2、`docs/architecture.html`、`test-dsh-version` / `test-host` 测试与 CHANGELOG `v0.46.0` 段落；`npm run test:offline` 全绿。§5 保留原始分析（含双支持写法）供回溯。

---

## 1. 你说的安装包：找到了

| 项 | 值 |
| --- | --- |
| 路径 | `C:\Users\胡\AppData\Local\@deepseek-aidsh-desktop-updater\pending\deepseek-harness-0.3.0-rc.1-win-x64.exe` |
| 大小 | 297.05 MB |
| 下载时间 | 2026-12-13 14:42:06 |
| 版本 | 0.3.0-rc.1（PE 元数据 `FileVersion/ProductVersion = 0.3.0-rc.1`） |
| 来源 | 桌面版**自动更新**下载到 pending 目录，不是你手动存的安装包 |
| 校验记录 | 同目录 `update-info.json`：`sha512 = uHDwdrAlSFAOWN6ZL7r7wxlxheD09/08gfqX7Z2buo376X1mw9QrJvO29unMXWhmPHyQMAQ8CWmSRbxbox4E2g==` |

补充：上一级目录还有个旧的 `installer.exe`（285.71 MB，2026-11-19），是更早一版的更新包，不是 0.3.0-rc.1。

> 我没有安装它。为了读 0.3.0-rc.1 的真实代码，我把安装包里的 `resources/app.asar` 解到了临时目录 `C:\Users\胡\AppData\Local\Temp\dshrc1\stage2\`（只读副本，未改动你现有 0.2.2 安装）。

---

## 2. 硬阻断：`engines.dsh` 在启动期把整行禁用

### 2.1 插件声明

`package.json:15`

```json
"engines": {
  "dsh": ">=0.2.2-0 <0.2.3-0",
  "node": ">=20.11"
}
```

0.3.0-rc.1 不落在 `>=0.2.2-0 <0.2.3-0` 内。

### 2.2 新版本的判定（有 `engines.dsh` 时它单方面决定，忽略 peerDependencies）

`dsh/node_modules/@deepseek-ai/dsh-app-boot/src/plugin-compatibility.ts`（0.3.0-rc.1）

- `:51-53` `satisfies()` = `semver.satisfies(runtime, range, { includePrerelease: true })`
- `:55-61` 有 `engines.dsh` 就只按它判定，返回 `{ 'engines.dsh': range }`

文档口径也一致：`dsh-doc/references/dsh-version.md:3` —「installation and activation check plugins against **exactly this version**」；`:11` 明确举了「`^0.2.2-alpha.2` … but not `0.3.0`」这种例子。

> 顺带提醒一处**过时文档**：`dsh-package-manifest/README.md:96` 还写着「installers and loaders do not enforce … engines.dsh」，与 0.3.0-rc.1 的实际行为相反（`dsh/README.md:40` 明确说安装与 profile 启动都会强制）。以代码和 `dsh-version.md` 为准，别被那句误导。

### 2.3 后果：bundle 直接被跳过

`dsh-app-boot/src/profile.ts:800-808`（0.3.0-rc.1）

```ts
// A bundle is not a plugin row, so row admission never reads its own dsh requirements.
const issue = evaluatePluginCompatibility(bundleManifest, exemptions)
if (issue !== undefined && !issue.exempted) throw new Error(pluginCompatibilityWarning(issue))
...
} catch (error) {
  skippedBundles.push({ packageName, reason: String(error) })
}
```

你这个插件正是以 **bundle** 方式装进 profile 的（`C:\Users\胡\.dsh\profiles\desktop\package.json:5` `"@hcykksk/dsh-auto-cad": "link:..."`，`:27` 又列在 `dsh.profile.bundles` 里）。所以：

1. 启动 → 读 profile → `evaluatePluginCompatibility` 不通过；
2. 该 bundle 进 `skippedBundles`，**它的 patch 层（`cordis.patch.yml`）根本不会被应用**；
3. 插件行不存在 → `apply()` 不执行 → 没有 `ctx.tools.register`、没有 `webServer.register`；
4. 只在 stderr 留一条警告，例如：
   ```
   dsh: skipping profile bundle "@hcykksk/dsh-auto-cad": Plugin @hcykksk/dsh-auto-cad@0.45.4 is incompatible with dsh 0.3.0-rc.1:
   requirements {"engines.dsh":">=0.2.2-0 <0.2.3-0"}. Running it may cause crashes or data loss. ...
   ```
5. **容易误判的地方**：跳过 bundle **不会**改写 profile 的 `dsh.profile.bundles`（`profile.ts:771-773`），所以 GUI 插件页里它仍然显示"已启用"，但实际一行都没加载——看起来像"插件装了却不工作"。

即使绕开 bundle 路径、作为普通插件行加载，`compatibility-preflight.ts:101-118` 也会 `row.disabled = true` 把该行禁用。

### 2.4 插件自带的版本自检也会报红（不阻断，但会一直显示）

`dsh-version.js:13-18`

```js
export const VERIFIED_DSH_VERSION = '0.2.2-rc.5'
export const COMPATIBLE_DSH_VERSION = '0.2.2'
export const COMPATIBLE_DSH_RANGE = '>=0.2.2-0 <0.2.3-0'
```

`checkDshVersion()` 只认"前三段数字相同"（`dsh-version.js:104-118`），所以 0.3.0-rc.1 会得到 `status: 'mismatch'`、`relation: 'newer'`，进而：

- `index.js:17772-17774` 启动时 `console.warn`；
- `index.js:3202-3214` 面板健康项「DSH 版本」显示 **error**（红），文案是"请升级 dsh-auto-cad 以匹配 0.3.0-rc.1"。

工具本身仍能调用（只是健康项变红），但用户会以为坏了。

---

## 3. 代码层面逐项核对（结论：基本全兼容）

| # | 插件用的面 | 插件里的证据 | 0.3.0-rc.1 现状 | 结论 |
| --- | --- | --- | --- | --- |
| 1 | 模块导出 `name` / `inject` / `apply` | `index.js:47-48, 17749` | Cordis 4.2.0 契约未变 | ✅ 兼容 |
| 2 | `ctx.tools.register({name, description, parameters, output, execute})` | `index.js:17794-17804` | `ToolRegistry.register(tool: ToolDefinition)`；`assertToolDefinition` 只强制 `output {schema, render}` | ✅ 兼容（插件 `index.js:9044-9047` 已提供 `output`） |
| 3 | 参数 schema（`enum`/`items`/`minItems`/`minimum`/`additionalProperties`） | `index.js:9054-9071` 等 | 新旧 `dsh-tools/src/json-schema.ts` 的受支持子集**逐字相同**（`JsonSchemaNode` 只定义 type/oneOf/properties/required/additionalProperties/items/enum/const/description/title/default/examples）；`minimum`/`minItems` 在 0.2.2 也只是透传给模型、不参与校验，行为不变 | ✅ 兼容 |
| 4 | `ctx.inject(['webServer'], attach)` + `webServer.register({kind:'exact', path, resource\|handler})` | `index.js:8110-8160, 8446` | 新 `dsh-host-webserver/src/index.ts:113-143` 的 `WebRoute` / `WebResourceRoute` 形状一致（`kind`/`path`/`handler`/`resource`/可选 `auth`） | ✅ 兼容 |
| 5 | 面板路由的 403 守卫（Host 必须回环、`sec-fetch-site` 非 cross-site/same-site、Origin==Host） | `index.js:2415-2460` | 0.3.0 新增 HTTP 认证：路由 `auth` **默认 `required`**（`dsh-host-webserver/src/index.ts:123, 141`），而 0.2.2-rc.5 的 webserver **完全没有 auth 这一层**（旧 `lib/index.js` 里 `authorize` 0 命中）。桌面端主窗口改为 `dsh-app://app` 协议，请求经 `forwardWebRequest` 转发并**删除 `origin`/`sec-fetch-site`、附 `cookie`**（`lib/main.js:21472-21489`）；插件守卫对缺失这些头是放行的，Host 头仍是 127.0.0.1 | ⚠️ **行为变化**：GUI 内可用，外部直连变 503（见下） |
| 6 | `ctx.effect(cb)` 清理、`ctx.on('dispose')` | `index.js:17731-17739` | Cordis 4.2.0 `effect(execute, label?)` 未变（`cordis/src/fiber.ts:443-446`） | ✅ 兼容 |
| 7 | 客户端模块登记 `window.__ModuleLoader__.load({id, factory})` | `client.js:1-7` | 未变。0.3.0-rc.1 自带的 sidebar 包就是同一写法（`dsh-client-ui-sidebar/lib/client.js:2`），文档也仍这样写（`dsh-doc/references/ui-plugin.md:9`；`dsh-client-modules/README.md:129`） | ✅ 兼容 |
| 8 | `ctx.slots.inject(key, cb)` / `ctx.slots.register(options, Component)` | `client.js:4716-4725` | 都在。`ui-renderer/src/client/registry.ts:228` 仍是 `inject(key, callback)`；`ui-slots/src/client/index.ts:1268` 仍是 `register(options, component)`，选项仍是 keyed→`{key, priority?}`、list→`{id, order?, label?, priority?}`（`:813-824`），`label` 类型仍是 `string \| (() => string)`（`:801`） | ✅ 兼容 |
| 9 | 插槽 `main`（keyed）与 `sidebar.panellist`（list） | `client.js:4721-4724` | 都还在：`dsh-client-ui-layout/src/client/index.ts:210` 声明 `'main': { kind:'keyed', scope:'root' }`；`dsh-client-ui-sidebar/src/client/contract/slots.ts:53` 声明 `'sidebar.panellist'`（list, root），图标 props 仍是 `{ size, active }`（与 `CadIcon` 一致） | ✅ 兼容 |
| 10 | React 18 API（只用 `createElement` + hooks + 类错误边界） | `client.js:8, 3945` | 客户端升到 React 19（upgrade-guide `v0.2.3-alpha.2/react-19-client-runtime`）。被移除的 `ReactDOM.render`/`findDOMNode`/函数组件 `defaultProps`/`propTypes`/字符串 ref **全仓零命中** | ✅ 兼容 |
| 11 | Slot 标准 props（`useTheme`/响应式/文档钩子）与行根 DOM | `CadPanelSlotEntry()` 不接 props（`client.js:4043`）；CSS 全是自有 `.cadp-*`，不写 `data-slot` 选择器 | 新增的是"框架会传给你"的必需 props 和 `display:contents` 的行根/Factory 根；不接 props、不依赖宿主 DOM 结构的插件不受影响 | ✅ 兼容 |
| 12 | Node 版本 | `engines.node: ">=20.11"` | 0.3.0 要求 Node 24.22.3+（upgrade-guide `v0.2.3-alpha.1/node-24-22-3`），满足下界 | ✅ 兼容 |
| 13 | `dsh.bundle.patch` / `dsh.client{platform,immediately,inject}` | `package.json:53-64` | 字段仍在用（`dsh-client-modules/src/client/manifest.ts` 解析 `platform/inject/external/immediately`）；`dsh.bundle` 还新增了可选的 `platforms` 白名单 | ✅ 兼容（可选用上 `platforms: ["win32"]`） |
| 14 | `ctx.get('workingDirectory')` 服务（取会话工作目录） | `index.js:312-332`（整段有 try/catch + cwd 兜底） | 服务仍叫 `workingDirectory`，`get(session)` 与 `defaultDirectory` 仍在（`dsh-working-directory/src/index.ts:118,128,163-165,200`） | ✅ 兼容 |
| 15 | `cordis.patch.yml` 的 `insert: [{id, name, config}]` | `cordis.patch.yml:2-5` | 0.3.0 的 host-plugin 文档给的示例与此完全一致（`dsh-doc/references/host-plugin.md:20-27`） | ✅ 兼容 |

### 3.1 唯一的行为变化：面板路由从"公开"变成"默认要认证"

**证据链**

- 旧版（0.2.2-rc.5）的 `dsh-host-webserver` **没有 auth 概念**：`旧/lib/index.js` 里搜 `authorize` 零命中，路由匹配后直接 `handler(req,res)`。
- 新版（0.3.0-rc.1）：`WebRoute.auth` / `WebResourceRoute.auth` 可选，**缺省等于 `required`**（`dsh-host-webserver/src/index.ts:123, 141, 146`）；执行链 `authorize()` 在"没有任何 `webserver/authorize` 决策"时对 `required` 返回 **503**，Peer 失效返回 **401**（同文件 `:780-794`）。
- 迁移指南：`docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer/guide.zh.md:14` —「WebServer 注册新增 `auth: 'anonymous' | 'required' | 'deny'`…**默认 `required`**。此前公开的 handler、resource、回退与 upgrade 需要显式声明匿名。」`:19` —「检查 `webServer.register`… 免凭据资源与登录端点声明 `auth: 'anonymous'`」。
  - 注意：这份指南标的是 `v0.2.2-rc.2`，但 0.2.2-rc.5 的代码里还没有 auth——说明它是"变更预告/落在 rc.5 之后的构建里"，不能按目录名判断生效版本，**以代码差异为准**。
- 你的插件：`index.js:8115-8386` 共 **16 处** `webServer.register({kind:'exact', path, resource|handler})`，**一处都没写 `auth`**（全仓搜 `auth:` 零命中）。

**三种场景的实际影响**

| 场景 | 0.2.2-rc.5 | 0.3.0-rc.1（不改代码） |
| --- | --- | --- |
| DSH 桌面端面板内 `fetch('/dsh-auto-cad/panel')` | 200 | 200（Desktop 转发带 `dsh-desktop-session` cookie，见 `lib/main.js:21472-21489`） |
| 浏览器打开 DSH Web GUI 面板 | 200 | 200（同源自动带 Token Cookie） |
| 外部脚本/curl/别的页面直连 `/dsh-auto-cad/*` | 200（靠插件自己的 panelToken） | **503**（在 `panelToken` 之前就被挡） |

所以：**面板功能本身不受影响，受影响的是"插件之外的调用方"**。如果你的用法里没有任何外部直连，可以什么都不做。

**一句话：除了清单里的 `engines.dsh`，没有任何一处是"必须改代码"的破坏。** `client.js` 零改动。

---

## 4. 0.2.2-rc.5 → 0.3.0-rc.1 之间与本插件相关的变更（来自 0.3.0-rc.1 自带 upgrade-guide）

按 `docs/upgrade-guide/` 的链条：`v0.2.2-rc.5` → `v0.2.3-alpha.1..4` → `v0.3.0-alpha.1`。

| 变更条目 | 对本插件 | 说明 |
| --- | --- | --- |
| `v0.2.3-alpha.2/tool-registry-roots`：执行器改根注册表、`register(tool,{when})` 移除 | 无影响 | 插件只调 `ctx.tools.register(tool)`（单参数），不用 `{when}`、`resolve()`、`definitions()`、`schemas()` |
| `v0.2.3-alpha.2/client-packages-dynamic-plugins`：ui-slots/ui-primitives/ui-dockkit 改动态插件包 | 无影响 | 只影响在 Node 里 import 这三个包的人；插件前端只 `require('react')` |
| `v0.2.3-alpha.2/react-19-client-runtime` | 无影响 | 见 §3 表第 10 项 |
| `v0.2.3-alpha.2/theme-standard-prop`、`responsive-standard-props` | 无影响 | 插件组件不接标准 props；手写 DOM 用自己的 class |
| `v0.2.3-alpha.2/list-item-roots`、`factory-content-roots` | 无影响 | 新增的 `display:contents` 行根；插件 CSS 只选自有 `.cadp-*` |
| `v0.2.3-alpha.2/slot-class-name-props` | 无影响 | 只涉及 `contextMenu.button` 与 `conversation.hero.brand.mark`，插件都没用 |
| `v0.2.3-alpha.3/session-panel-indicator-removed` | 无影响 | 插件没注册 `conversation.session.panel.indicator` |
| `v0.2.3-alpha.3/tool-call-parent`：`ToolExecutionInput.parent` 变对象 | 无影响 | 插件完全不读 `exec.parent`（也不读 `exec.signal`/`exec.agent`） |
| `v0.2.3-alpha.4/exec-host-rename`：执行环境改名执行主机（`ToolDefinition.environment`→`host`、`exec.environment`→`exec.host`、`setEnvironments`→`setHosts`） | **待实测**（不是报错） | 插件没声明 `host`，按新契约默认=只在本机执行；且插件也不读 `exec.environment`。只有当你（或宿主）在 0.3.0 的"执行主机"里选了远程主机时，`cad_*` 才会以 `HOST_UNSUPPORTED` 在策略前失败——对本地驱动 AutoCAD 来说是期望行为 |
| `v0.2.3-alpha.2/bundle-row-package-selection` | 无影响（但建议核对） | 讲的是"profile 装的包不再替换 bundle 同行名加载的包"。本插件的 bundle 与包是同一个（`link:` 指向本仓库），行仍加载这一份；升级后在插件页确认版本/来源即可（`desktop` profile 被 CLI 独占，`--dump-config` 会被拒） |
| `v0.3.0-alpha.1/client-ui-rewind-removed` | 无影响 | 没用 `ctx.rewind` |
| **0.3.0 新增的 HTTP 认证**（`dsh-host-authentication-token` / `-desktop`） | ⚠️ 行为变化 | 见 §3.1 |

---

## 5. 最小修复清单

### 5.1 放宽 `engines.dsh`（必须）

`package.json`

```json
"engines": {
  "dsh": ">=0.3.0-0 <0.3.1-0",
  "node": ">=20.11"
}
```

若想同时支持 0.2.x 与 0.3.x，用 semver 的 `||`（新版本判定走 `semver.satisfies(..., {includePrerelease:true})`，支持）：

```json
"dsh": ">=0.2.2-0 <0.2.3-0 || >=0.3.0-0 <0.3.1-0"
```

同时把 `package.json:4`、`locale/zh.json:4`、`locale/en.json:4` 里"兼容 DSH 0.2.2"的文案改掉（插件详情页会显示）。

> 生效方式：你的 profile 对插件是 `link:C:/Users/胡/Desktop/dsh-auto-cad 插件开发`（`C:\Users\胡\.dsh\profiles\desktop\package.json:5`），所以**改完不用重新打包/发布**，重启 DSH（或插件页重载）即生效。要发 npm 时再把 0.45.4 升到 0.45.5。

**实测过的范围写法**（用 0.3.0-rc.1 自带 semver 7.8.6 验算）：

| `engines.dsh` | 0.2.2-rc.5 | 0.3.0-rc.1 |
| --- | --- | --- |
| `>=0.2.2-0 <0.2.3-0`（现状） | ✅ | ❌ |
| `>=0.3.0-0 <0.3.1-0` | ❌ | ✅ |
| `>=0.2.2-0 <0.2.3-0 \|\| >=0.3.0-0 <0.3.1-0` | ✅ | ✅ |
| `^0.2.2-alpha.2`（官方示例那种单版本线） | ✅ | ❌ |

注意 `^0.2.2-alpha.2` 这种写法**不会**覆盖 0.3.0（官方 `dsh-version.md:11` 原话就是"接受 0.2.2-rc.1 / 0.2.2 / 0.2.9，但不接受 0.3.0"）。要跨版本就写 `||` 或更宽的下界。

### 5.2 更新自带版本自检（必须，否则面板常红）

`dsh-version.js:13-18`

```js
export const VERIFIED_DSH_VERSION = '0.3.0-rc.1'
export const COMPATIBLE_DSH_VERSION = '0.3.0'
export const COMPATIBLE_DSH_RANGE = '>=0.3.0-0 <0.3.1-0'
```

并把 `checkDshVersion()`（`dsh-version.js:104-118`）里"前三段数字相同才算 ok"的 `sameBase` 判定，改成"落在 `COMPATIBLE_DSH_RANGE` 内即 ok"（否则 0.3.1 之类又要改一次）。改完面板健康项 `index.js:3202-3214` 自动转绿。

### 5.3 同步测试与文档里的硬编码版本

| 文件 | 行 | 内容 |
| --- | --- | --- |
| `scripts/test-dsh-version.mjs` | 20-22 | 三条期望值 `0.2.2-rc.5` / `0.2.2` / `>=0.2.2-0 <0.2.3-0` |
| `scripts/test-dsh-version.mjs` | 88, 90 | fixture 里的 `0.2.2-rc.5` |
| `scripts/test-host.mjs` | 2189, 2263 | 健康项 fixture 的版本与 `compatibleRange` |
| `scripts/test-release.mjs` | 305, 310 | README 架构段固定串 `DSH 0.2.2 · Windows` |
| `README.md` / `README.en.md` / `docs/` | — | 兼容性声明 |

改完跑 `npm run test:offline`（必要时 `npm run test:integration`）。

### 5.4 面板路由的认证（看你要不要保留"外部可访问"）

0.3.0 给路由加了 `auth`，默认 `required`；你的 16 条路由都没写。三种选择：

| 选择 | 改动 | 结果 |
| --- | --- | --- |
| **保持默认**（推荐，最省事） | 不改 | GUI 内面板正常；外部直连 503。自带 panelToken 退化为"第二道锁" |
| **恢复旧行为** | 16 条路由都加 `auth: 'anonymous'` | 外部直连回到 200，安全完全靠插件自己的 loopback + token + Origin + `sec-fetch-site` 守卫 |
| **折中** | 只给 `/dsh-auto-cad/file`、`/thumb`、`/pdf-preview` 这类给 `<img>`/`<a>` 用的 GET 路由加 `anonymous`，写操作路由保持 `required` | 预览类链接可用，写操作仍要 DSH 认证 |

注意：加了 `anonymous` 之后**来源检查仍然生效**（`guide.zh.md:14` 末句："Connection 监听器活动时，来源检查也适用于匿名路由"），所以不是"裸奔"。

建议：先按"保持默认"验证一遍面板是否正常；确认没问题就不动，等有外部访问需求再改。

### 5.5 可选的两处加固

- `dsh.client.inject` 目前只有 `["@deepseek-ai/dsh-client-ui-conversation"]`，但实际注册进 `@deepseek-ai/dsh-client-ui-layout` 的 `main` 与 `@deepseek-ai/dsh-client-ui-sidebar` 的 `sidebar.panellist`，建议补成三个（`inject` 表示"这些包的 factory 必须先到"，缺失不致命但更稳）。
- `package.json` 的 `dsh.bundle` 可加 `"platforms": ["win32"]`（0.3.0 新增字段），让非 Windows 组合直接跳过而不是报错。

### 5.6 如果走"版本豁免"路线（不改代码）

**限制先讲清楚**：

1. **粒度是精确的一对**：`包名@版本` + `DSH 版本`。键必须写 `@hcykksk/dsh-auto-cad@0.45.4`（写成 0.45.3 匹配不上），值是 `["0.3.0-rc.1"]`。
2. **不能提前授权**：`setProfileVersionExemption` 要求 `runtimeVersion` 等于**当前正在运行**的版本（`dsh-app-boot/src/profile-compatibility.ts:120-123`）。所以必须先装 0.3.0-rc.1、被拒一次，再授权。
3. **官方定性**：豁免是"风险接受"，不是修复（`dsh-upgrade-plugin/SKILL.md:44`）；换插件版本或换 DSH 版本都要重新授权。
4. **npm 版 CLI 管不了 desktop profile**，要用桌面自带的：`<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd`。

**三条路，任选一条**：

```powershell
# ① 桌面自带 CLI
& "<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop allow-version `
    @hcykksk/dsh-auto-cad@0.45.4 --dsh-version 0.3.0-rc.1 --accept-risk

# ② 在 0.3.0-rc.1 的会话里用 plugin_manager 工具
#    action=set_version_exemption, target=@hcykksk/dsh-auto-cad@0.45.4,
#    runtimeVersion=0.3.0-rc.1, enabled=true, acceptRisk=true

# ③ 手工写文件（等价）
#    新建 C:\Users\胡\.dsh\profiles\desktop\compatibility.json：
#    { "@hcykksk/dsh-auto-cad@0.45.4": ["0.3.0-rc.1"] }
```

豁免文件当前不存在，位置与 `package.json`、`cordis.patch.yml` 同级。

---

## 6. 装到 0.3.0-rc.1 之后的验证步骤

1. **看有没有被跳过**：启动后检查 stderr / Host 日志有没有 `disabling profile plugin` 或 `skippedBundles` 相关字样（最常见就是 engines.dsh 没放宽）。
2. **确认插件行来源**：插件页能看到 `@hcykksk/dsh-auto-cad` 且版本是新发布的那个（0.45.5 或 0.46.0）。注意 `desktop` profile 被 CLI 独占，`dsh --profile desktop --dump-config` 会被拒绝（`dsh/README.md:21`），要用桌面自带 CLI 或直接看 GUI 插件页。
3. **工具在不在**：让模型调 `cad_status`。期望环境字段正常，健康项里 `dsh.status === 'ok'`。
4. **面板在不在**：左侧栏应出现 CAD 图标（`sidebar.panellist`）。0.3.0 侧栏新增了"更多/固定"行为，如果 CAD 行被收进"更多"，属于新 UX，不是 bug。
5. **面板接口通不通**：打开面板看面板头/首屏是否能拉到 `/dsh-auto-cad/panel`。报 503/401 → §5.4 的准入问题。
6. **外部直连（可选）**：`curl -i http://127.0.0.1:<端口>/dsh-auto-cad/panel`。返回 503 是预期的新行为；如果你需要外部访问，就按 §5.4 补 `auth: 'anonymous'`。
7. **抽三个典型工具**：`cad_query`（只读）、`cad_draw`（写）、`cad_batch_plot`（出图 + 文件路由 `/dsh-auto-cad/file`，顺便验证 `<img>`/下载链接在新版下能取到文件）。
8. **看日志异常**：`UNSUPPORTED_SCHEMA`、`INVALID_TOOL_COMPOSITION`、`TypeError: tool "..." must declare output`、`HOST_UNSUPPORTED`（若出现后者，说明调用被标了非本机目标，给工具补 `host: 'independent'`）。

---

## 7. 未验证/风险项（诚实标注）

1. **exec-host 交互**：插件工具不声明 `host`，按新契约默认"只在本机跑"。文档语义是"调用目标为其他主机时以 `HOST_UNSUPPORTED` 失败"，本地调用应正常；但 0.3.0 桌面确实带了 `dsh-tool-exec-host`，这条链路我没法静态证伪，实测一次 `cad_status` 即可确认。
2. **面板认证**：静态分析结论是"GUI 内能过"（桌面走 `dsh-app://` 转发带 cookie；Web 走同源 Token Cookie），但没实测，必须打开面板确认（§6.5）。
3. **指南版本标签与实际构建错位**：`connection-page-peer` 指南标在 `v0.2.2-rc.2` 目录，但 0.2.2-rc.5 的 webserver 代码里没有 auth。说明"目录名≠生效版本"，真正生效点只能靠代码差异判断（本报告按代码差异下的结论）。
4. **0.3.0 侧栏新交互**：`sidebar.panellist` 新增了固定/更多菜单，CAD 行可能出现在"更多"里；属产品行为变化，不影响功能。
5. **其它 profile 插件**：`C:\Users\胡\.dsh\profiles\desktop\package.json` 里还有 `dshmarket`、`huashu-design`、`dsh-context`、`dsh-whale-widget` 等，它们各自也有 `engines.dsh`，升级后可能同样被跳过——升级前建议一并确认。
6. 除本报告外，我**没有**改动任何文件，也**没有**安装 0.3.0-rc.1；上面的改动都是建议，等你确认后再做。

---

## 8. 证据清单（本报告引用的文件）

0.3.0-rc.1 运行时（`C:\Users\胡\AppData\Local\Temp\dshrc1\stage2\resources\app.asar\`，从安装包解出）：

- `dsh/package.json:4` — `@deepseek-ai/dsh-desktop-runtime` 0.3.0-rc.1
- `dsh/node_modules/@deepseek-ai/dsh-app-boot/src/plugin-compatibility.ts:51-61`
- `dsh/node_modules/@deepseek-ai/dsh-app-boot/src/profile.ts:800-808`
- `dsh/node_modules/@deepseek-ai/dsh-app-boot/src/compatibility-preflight.ts:101-118`
- `dsh/node_modules/@deepseek-ai/dsh-app-boot/src/profile-compatibility.ts:34-40, 62-93, 113-140`（豁免文件格式与写入约束）
- `dsh/node_modules/@deepseek-ai/dsh-package-manifest/src/types.ts:32-41, 70-78, 86-100`（新旧**字节完全相同**）
- `dsh/node_modules/@deepseek-ai/dsh-plugin-manager/src/operations.ts:361-380`（安装前就拒绝，pnpm 不跑）
- `dsh/node_modules/@deepseek-ai/dsh-plugin-manager/src/index.ts:625-626`（列表条目标 `incompatible-version`）
- `dsh/node_modules/@deepseek-ai/dsh/src/plugin.ts:18-63`（`allow-version` / `revoke-version` / `version-exemptions`）
- `dsh/node_modules/@deepseek-ai/dsh-tools/src/contracts.ts:19-26, 57-70`
- `dsh/node_modules/@deepseek-ai/dsh-tools/src/entries.ts:40-56`
- `dsh/node_modules/@deepseek-ai/dsh-tools/src/json-schema.ts:31-56`
- `dsh/node_modules/@deepseek-ai/dsh-tools/README.zh.md:46-62, 72`
- `dsh/node_modules/@deepseek-ai/dsh-host-webserver/src/index.ts:113-143`
- `dsh/node_modules/@deepseek-ai/dsh-host-webserver/README.zh.md:59-67`
- `dsh/node_modules/@deepseek-ai/dsh-client-ui-slots/src/client/index.ts:801, 813-824, 1268-1300`
- `dsh/node_modules/@deepseek-ai/dsh-client-ui-renderer/src/client/registry.ts:228`
- `dsh/node_modules/@deepseek-ai/dsh-client-ui-layout/src/client/index.ts:210`
- `dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar/src/client/contract/slots.ts:53`
- `dsh/node_modules/@deepseek-ai/dsh-client-modules/README.md:129`
- `dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/ui-plugin.md:3-11`
- `dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/dsh-version.md:3, 11`
- `dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/host-plugin.md:20-27, 64-67`
- `dsh/node_modules/@deepseek-ai/dsh-working-directory/src/index.ts:118, 128, 163-165, 200`
- `dsh/node_modules/@deepseek-ai/cordis/src/registry.ts:293-302`、`src/fiber.ts:430-446`
- `dsh/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/README.md`（v0.2.2-rc.5 … v0.3.0-alpha.1 各节）
- `dsh/node_modules/@deepseek-ai/dsh/README.md:21`（`desktop` profile 归 Electron 所有，npm CLI 拒绝其插件管理与 config-dump）
- `dsh/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer/guide.zh.md:12-19`（路由 auth 迁移指南）
- `dsh/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.zh.md:14-16`
- `lib/main.js:21472-21489`（桌面端转发：删 origin/sec-fetch-site、附 cookie）

0.2.2-rc.5 运行时（`C:\Users\胡\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\`）：

- `dsh/package.json:4` — 0.2.2-rc.5
- `dsh/node_modules/@deepseek-ai/dsh-tools/src/contracts.ts:17-40`
- `dsh/node_modules/@deepseek-ai/dsh-tools/src/json-schema.ts:31-56`
- `dsh/node_modules/@deepseek-ai/dsh-host-webserver/src/index.ts:52-58`（`WebRoute` 没有 auth 字段）
- `dsh/node_modules/@deepseek-ai/dsh-host-webserver/lib/index.js`（搜 `authorize` 零命中）

本仓库：

- `package.json:4, 15, 53-64`
- `dsh-version.js:13-18, 104-118`
- `index.js:47-48, 8110-8160, 8446, 9044-9071, 17731-17739, 17749, 17794-17804, 3202-3214`
- `client.js:1-7, 3945, 4043, 4716-4725, 4696-4713`
- `cordis.patch.yml`
- `scripts/test-dsh-version.mjs:20-22, 88-90`、`scripts/test-host.mjs:2189, 2263`、`scripts/test-release.mjs:305, 310`
- `C:\Users\胡\.dsh\profiles\desktop\package.json:5, 27`

---

## 9. 实测结果（2026-12-13，升级到 DSH 0.3.0-rc.1 之后）

升级完成、插件以 `link:` 方式重新加载后实测，**全部通过**：

| 项 | 结果 |
| --- | --- |
| 运行时版本 | `node 24.22.3`；`cad_status.host.dsh.runtimeVersion = 0.3.0-rc.1`，`status = ok`，`compatibleRange = >=0.3.0-0 <0.3.1-0` |
| 插件装载 | `plugin_manager list_bundles` 中 `@hcykksk/dsh-auto-cad` 0.45.4，`source = link:…`，`enabled/installed = true` |
| 客户端注册 | `cordis_inspect`（client Slots）：`sidebar.panellist` 有 `{id: dsh-auto-cad, order: 30, active: true}`；`main` 有 `{key: dsh-auto-cad, active: true}` |
| 连接 | `cad_connect {start:true}` → `connected: true`，AutoCAD 2026 R25.1（`25.1s`）；启动时有一条 `RPC_E_CALL_REJECTED` 警告，重试后连上（与版本无关，COM 启动竞态） |
| 读 | `cad_query count` = 4（2 线 + 1 圆 + 1 文字）；`cad_inspect` extents `0..100 × -20..60`，`healthy` |
| 写 | `cad_draw` 4 个图元一次成功（句柄 2CE–2D1），无 `failed` |
| 预览 | `cad_preview` 输出 1280×1080 PNG，肉眼可见圆/线/文字 |
| 出图 | `cad_batch_plot` → A4 裁白边 1 页 74 KB；`cad_pdf info` 解析出 1 页、100×81.48 mm、2 条 0.25 mm 线、1 个文字 |
| 集成套件 | `DSH_AUTO_CAD_IT=1 npm run test:integration` → **ALL WORKER INTEGRATION TESTS PASSED**（约 40 项：connect/draw/save/lisp/review/BOM/DXF/布局/文字/清理/图框/填充/编辑/标准件/查询/事务/预览/PDF/属性/plot style） |
| HTTP 外部直连 | `/`、`/dsh-auto-cad/panel` 均返回 **401** —— 0.3.0 的准入层生效，符合 §3.1 的预期；GUI 内不受影响 |
| 未出现 | `UNSUPPORTED_SCHEMA`、`INVALID_TOOL_COMPOSITION`、`HOST_UNSUPPORTED`（工具未声明 `host` 的默认本地语义成立） |

结论：§3 的逐项判断与实际一致，`engines.dsh` 是唯一需要改的地方；`auth` 与 `host` 两项仍未改（保持默认准入 = 更安全），如后续需要"外部直连面板"再按 §5.4 加 `auth: 'anonymous'`。
