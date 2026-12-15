window.__ModuleLoader__.load({
  // DSH looks this browser module up by the *package* name declared in
  // package.json#dsh.client, so the registration id must equal package.json#name
  // exactly. A stale id (the pre-scope name) makes the loader find no factory and
  // the whole panel — including the sidebar entry — silently never registers.
  id: '@hcykksk/dsh-auto-cad',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'dsh-auto-cad'
    const PANEL_ENDPOINT = '/dsh-auto-cad/panel'
    const FILE_ENDPOINT = '/dsh-auto-cad/file'
    const RELOAD_ENDPOINT = '/dsh-auto-cad/reload'
    const CANCEL_ENDPOINT = '/dsh-auto-cad/cancel'
    // Optional host extras: the auto-generated preview of the drawing being
    // worked on, and the Markdown export of the operation log. Both stay
    // fallbacks so an older host without the routes still renders the panel.
    const THUMB_ENDPOINT = '/dsh-auto-cad/thumb'
    const REPORT_ENDPOINT = '/dsh-auto-cad/report'
    const TASK_DELETE_ENDPOINT = '/dsh-auto-cad/task-delete'
    const PDF_PREVIEW_ENDPOINT = '/dsh-auto-cad/pdf-preview'
    const DIAGNOSTICS_ENDPOINT = '/dsh-auto-cad/diagnostics'
    // A1: one-click rollback of a version snapshot. The host advertises the real
    // route in the /panel payload (`snapshots.restoreEndpoint`); the constant is
    // the fallback for a stale payload.
    const SNAPSHOT_RESTORE_ENDPOINT = '/dsh-auto-cad/snapshot-restore'
    // B3: one-click package of the current task; the host advertises the route in
    // `deliverables.packageEndpoint` (constant = fallback for a stale payload).
    const PACKAGE_TASK_ENDPOINT = '/dsh-auto-cad/package-task'
    // B2: 交付体检 (read-only checklist of the active drawing + this task's
    // folders). The host advertises the route in `preflight.endpoint`.
    const PREFLIGHT_ENDPOINT = '/dsh-auto-cad/preflight'
    // C1: cancel the head of the panel command queue. The host advertises the real
    // route in `commands.cancelEndpoint`; the constant is only a fallback.
    const COMMAND_QUEUE_CANCEL_ENDPOINT = '/dsh-auto-cad/queue-cancel'
    // C3 (shallow): fetch a paste-ready prompt for one recorded operation. The host
    // advertises the real route in `operationPromptEndpoint`; the constant is only a
    // fallback for a stale payload. The route is token-protected because it carries
    // the replay args (the token-free /panel never does).
    const OPERATION_PROMPT_ENDPOINT = '/dsh-auto-cad/operation-prompt'

    // ---------------------------------------------------------- panel token
    // K2: the host mints a random token per plugin load and returns it in the
    // /panel payload; every other route then requires it — in the
    // `x-dsh-cad-token` header for fetch calls, or in the `token` query
    // parameter for <img>/<a> URLs (browsers cannot attach headers to those).
    // An older host does not return a token: in that case nothing is added and
    // the previous token-less behaviour is preserved instead of failing.
    const PANEL_TOKEN_HEADER = 'x-dsh-cad-token'
    let panelToken = ''

    function rememberPanelToken(value) {
      if (typeof value === 'string' && value && value !== panelToken) panelToken = value
    }

    // Append `token=` to a resource URL, picking `?` or `&` from the URL. The
    // URL is returned untouched while no token is known (older host).
    function withPanelToken(url) {
      const base = String(url ?? '')
      if (!panelToken || !base) return base
      return `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(panelToken)}`
    }

    // Single entry point for panel API calls so the token header is never
    // forgotten; callers keep the plain fetch(url, options) shape.
    function panelFetch(url, options) {
      const request = options && typeof options === 'object' ? options : {}
      if (!panelToken) return fetch(url, request)
      const headers = Object.assign({}, request.headers, { [PANEL_TOKEN_HEADER]: panelToken })
      return fetch(url, Object.assign({}, request, { headers }))
    }

    // A 403 from a panel route means the host security gate rejected the call:
    // a stale token, a non-loopback Host, a cross-site origin, or a file outside
    // the task output root. Turn the raw status/English code into an actionable
    // Chinese message instead of showing "HTTP 403"/"invalid panel token".
    function panelHttpError(response, payload, fallback) {
      const detail = typeof payload?.error === 'string' ? payload.error.trim() : ''
      if (response?.status === 403) {
        if (/token/i.test(detail)) return '面板安全 token 失效，请刷新页面后重试'
        if (/host/i.test(detail)) return '面板接口拒绝访问：Host 不是环回地址，请用 127.0.0.1 或 localhost 打开面板'
        if (/cross-site|sec-fetch/i.test(detail)) return '面板接口拒绝了跨站请求，请从 DSH 面板本身打开'
        if (/outside the task output root/i.test(detail)) return '文件位于任务输出目录之外，面板不提供预览（记录仍在）'
        return `面板接口拒绝访问（403）${detail ? `：${detail}` : '：请用 127.0.0.1 或 localhost 打开面板'}`
      }
      if (detail) return detail
      return fallback || `HTTP ${response?.status ?? '?'}`
    }

    const KIND_LABEL = {
      preview: '预览 PNG',
      batch: '批量出图 PDF',
      pdf: '单张 PDF',
      // B1: deliverables are opened through the same preview dialog; the label
      // tells the user this is a task file rather than a recorded plot.
      deliverable: '交付文件',
    }

    // C2: health item status labels shown in the expanded bar.
    const HEALTH_STATUS_TEXT = { ok: '正常', warn: '注意', error: '异常', unknown: '未知' }

    // Long jobs report the worker op as `activeJob.kind`; the panel names the
    // running operation from it and stays generic for an unknown kind.
    const ACTIVE_JOB_TITLE = {
      batch_plot: '正在批量出图',
      batch_plot_layouts: '正在布局批量出图',
    }
    const CANCEL_REQUESTED_NOTICE = '已请求取消，当前这张图完成后停止'

    // The panel's task filter used to be the magic string 'all', but a workspace
    // task may legally be named `all` (it is a valid folder name): that task
    // could never be selected, so its delete button never appeared. Use a
    // sentinel that a task name should not collide with. The filter lives in
    // component state only (nothing is persisted, so there is no stored legacy
    // value to migrate); group keys are prefixed as well so a task literally
    // named `__none__` cannot share a key with the "ungrouped" bucket.
    const TASK_FILTER_ALL = '__all__'
    const TASK_GROUP_PREFIX = 'task:'
    const UNGROUPED_KEY = 'task-group:none'

    // One automatic retry for a failed <img>: a transient error (sleep/wake,
    // devtools throttling, the host briefly busy rendering a PDF page) must not
    // leave the card permanently showing "文件已删除".
    const IMAGE_RETRY_LIMIT = 1
    // How long to keep saying "缩略图生成中…" before admitting the background
    // generation has not produced anything (older hosts never report the error).
    // Newer hosts send `drawingThumbStatus` and the card shows that reason
    // instead of waiting this out (audit #180).
    const THUMB_GENERATING_TIMEOUT_MS = 60000
    // States of `drawingThumbStatus.state` (host contract: idle|generating|ok|
    // failed). Unknown values fall back to the timeout-based placeholder.
    const THUMB_FAILED_STATES = ['failed', 'error', 'failure', 'fail']

    // The desktop shell loads the page in Electron and cannot open a new window
    // for this app: `target="_blank"` was the reason clicking a plot looked
    // dead. Detect the shell so the UI does not offer an action that cannot work.
    const IS_DESKTOP_APP = (() => {
      try {
        return String(window.location.protocol) === 'dsh-app:'
          || /Electron/i.test(String(window.navigator?.userAgent ?? ''))
      } catch {
        return false
      }
    })()

    // Every colour is a host theme token: the skin/theme decides the value, and
    // a token the installation does not define falls back to the light value.
    // Text never sits on a token-derived brand fill with a hard-coded #fff
    // label: in this theme `--dsw-alias-brand-primary` is a near-white colour
    // (measured #f9fafb under the maid-atelier skin), which made the old
    // "重载插件" button white-on-white and look like an empty white box.
    const PANEL_CSS = `
.cadp-root{font:13px/1.5 var(--dsh-font-family-text,-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif);color:var(--dsw-alias-label-primary,#111827);background:var(--dsw-alias-bg-base,transparent);height:100%;min-height:100%;box-sizing:border-box;padding:22px 26px 40px;overflow-y:auto;overscroll-behavior:contain}
.cadp-wrap{max-width:1040px;margin:0 auto}
.cadp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;flex-wrap:wrap}
.cadp-brand{display:flex;align-items:center;gap:10px;min-width:0}
.cadp-brand-icon{width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;flex:0 0 auto;color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 14%,transparent)}
.cadp-title{margin:0;font-size:18px;font-weight:650;letter-spacing:.1px}
.cadp-sub{margin-top:3px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:3px;flex-wrap:wrap}
.cadp-updated{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;margin-right:2px}
.cadp-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:6px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;line-height:1.4;text-decoration:none;cursor:pointer;transition:background .15s ease,border-color .15s ease,box-shadow .15s ease,opacity .15s ease}
.cadp-btn:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2,#d1d5db))}
.cadp-btn:active{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2,#f5f6f8))}
.cadp-btn:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-btn[disabled]{opacity:.6;cursor:default}
.cadp-btn-accent{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 55%,var(--dsw-alias-border-l2,#d1d5db));background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 10%,var(--dsw-alias-bg-layer-1,#fff))}
.cadp-btn-accent:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 18%,var(--dsw-alias-bg-layer-1,#fff))}
.cadp-spin{animation:cadp-spin .9s linear infinite}
@keyframes cadp-spin{to{transform:rotate(360deg)}}
.cadp-banner{margin-top:12px;padding:8px 11px;border-radius:8px;font-size:12px;display:flex;align-items:flex-start;gap:8px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-primary,#111827)}
.cadp-banner-error{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 35%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent)}
.cadp-banner-warn{color:var(--dsw-alias-state-warning-primary,#b45309);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 40%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 9%,transparent)}
/* A3 预演模式：一行开关；开启时整条转成警示色（忘记关掉会让每次写操作静默预演） */
.cadp-dryrun{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin:12px 0 0;padding:6px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#6b7280);font-size:12px}
.cadp-dryrun-on{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 45%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 9%,transparent)}
.cadp-dryrun-switch{appearance:none;-webkit-appearance:none;position:relative;flex:0 0 auto;width:34px;height:18px;padding:0;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-3,#e5e7eb);cursor:pointer;transition:background .15s ease,border-color .15s ease}
.cadp-dryrun-switch::after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(3,7,18,.35);transition:transform .15s ease}
.cadp-dryrun-switch[aria-checked="true"]{background:var(--dsw-alias-state-warning-primary,#b45309);border-color:var(--dsw-alias-state-warning-primary,#b45309)}
.cadp-dryrun-switch[aria-checked="true"]::after{transform:translateX(16px)}
.cadp-dryrun-switch:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-dryrun-switch[disabled]{opacity:.55;cursor:default}
.cadp-dryrun-label{flex:0 0 auto;font-weight:600;color:var(--dsw-alias-label-primary,#111827);white-space:nowrap}
.cadp-dryrun-hint{flex:1 1 260px;min-width:0;overflow-wrap:anywhere}
.cadp-dryrun-pending{flex:0 0 auto;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.cadp-dryrun-err{flex:1 1 100%;color:var(--dsw-alias-state-error-primary,#dc2626);overflow-wrap:anywhere}
/* A3: timeline rows that only previewed (explicit dryRun or the panel switch). */
.cadp-row-dryrun{font-size:10px;font-weight:600;padding:0 5px;border-radius:4px;white-space:nowrap;color:var(--dsw-alias-state-warning-primary,#b45309);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 10%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 32%,transparent)}
/* C1: this row's replay is already waiting in the host queue (or running from it). */
.cadp-row-queue{font-size:10px;font-weight:600;padding:0 5px;border-radius:4px;white-space:nowrap;color:var(--dsw-alias-label-primary,#111827);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 12%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 32%,transparent)}
.cadp-section{margin-top:22px}
.cadp-section + .cadp-section{margin-top:26px}
.cadp-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px 10px;flex-wrap:wrap;margin-bottom:10px}
.cadp-h2{margin:0;font-size:14px;font-weight:650}
.cadp-count{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}
/* Section head: title + count on the left, the plots search field on the right.
   The field keeps its own width and wraps under the title on a narrow panel. */
.cadp-section-titles{display:flex;align-items:baseline;gap:8px;min-width:0;flex-wrap:wrap}
.cadp-search{position:relative;display:flex;align-items:center;flex:0 1 280px;min-width:150px;margin-left:auto}
.cadp-search-input{appearance:none;-webkit-appearance:none;box-sizing:border-box;width:100%;padding:5px 28px 5px 29px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;line-height:1.5;transition:border-color .15s ease,box-shadow .15s ease}
.cadp-search-input::placeholder{color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-search-input:focus{outline:none;border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 55%,var(--dsw-alias-border-l2,#d1d5db));box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 16%,transparent)}
.cadp-search-icon{position:absolute;left:9px;display:flex;pointer-events:none;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-search-clear{position:absolute;right:5px;appearance:none;-webkit-appearance:none;display:flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12px;line-height:1;cursor:pointer}
.cadp-search-clear:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-primary,#111827)}
.cadp-search-clear:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:1px}
/* Search hits: a translucent label-colour wash reads on light and dark skins,
   unlike the brand colour some skins define as near-white. */
.cadp-mark{background:color-mix(in srgb,var(--dsw-alias-label-primary,#111827) 24%,transparent);color:inherit;border-radius:3px;padding:0 1px}
.cadp-empty-actions{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;margin-top:9px}
.cadp-empty-actions button{appearance:none;padding:4px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:11px;line-height:1.4;cursor:pointer}
.cadp-empty-actions button:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-empty-actions button:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-current-task{font-weight:600;color:var(--dsw-alias-label-primary,#111827)}
.cadp-group-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin:14px 0 8px}
.cadp-group-head:first-child{margin-top:0}
.cadp-group-name{font-size:12px;font-weight:650}
.cadp-group-count{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-taskbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0 0 10px}
.cadp-group-left{display:flex;align-items:center;gap:8px;min-width:0}
.cadp-group-thumb{width:44px;height:30px;object-fit:cover;border-radius:4px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-1,#fff);flex:0 0 auto}
.cadp-dialog-frame{width:100%;height:min(70vh,720px);border:0;border-radius:6px;background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
/* In-panel PDF page preview (host-rendered PNG per page). */
.cadp-pdf{display:flex;flex-direction:column;align-items:center;gap:10px;width:100%;min-height:200px}
.cadp-pdf-stage{position:relative;display:flex;justify-content:center;align-items:flex-start;width:100%;min-height:220px}
.cadp-pdf-page{display:block;margin:0 auto;max-width:100%;max-height:calc(90vh - 220px);width:auto;height:auto;object-fit:contain;background:#fff;box-shadow:0 2px 14px rgba(3,7,18,.2)}
.cadp-pdf-loading{position:absolute;top:10px;left:50%;transform:translateX(-50%);display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;white-space:nowrap;pointer-events:none}
.cadp-pdf-pager{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-pdf-pager button{appearance:none;padding:4px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:11px;line-height:1.4;cursor:pointer}
.cadp-pdf-pager button:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-pdf-pager button[disabled]{opacity:.5;cursor:default}
.cadp-pdf-pageinfo{font-variant-numeric:tabular-nums;white-space:nowrap}
.cadp-taskchip{appearance:none;-webkit-appearance:none;padding:4px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:11px;line-height:1.4;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease}
.cadp-taskchip:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-primary,#111827)}
.cadp-taskchip:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-taskchip-active{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 14%,var(--dsw-alias-bg-layer-1,#fff));border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 45%,var(--dsw-alias-border-l2,#d1d5db));color:var(--dsw-alias-label-primary,#111827);font-weight:600}
/* Delete the selected task: one button, then an inline two-step confirmation. */
.cadp-task-delete{appearance:none;margin-left:4px;padding:4px 9px;border-radius:999px;border:1px dashed color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 55%,var(--dsw-alias-border-l2,#d1d5db));background:transparent;color:var(--dsw-alias-state-error-primary,#dc2626);font:inherit;font-size:11px;line-height:1.4;cursor:pointer;transition:background .15s ease,opacity .15s ease}
.cadp-task-delete:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 10%,var(--dsw-alias-bg-layer-1,#fff))}
.cadp-task-delete:focus-visible{outline:2px solid var(--dsw-alias-state-error-primary,#dc2626);outline-offset:2px}
.cadp-task-delete[disabled]{opacity:.5;cursor:default}
.cadp-task-confirm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 12px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 35%,var(--dsw-alias-border-l2,#d1d5db));border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 6%,var(--dsw-alias-bg-layer-1,#fff))}
.cadp-task-confirm-text{font-size:12px;color:var(--dsw-alias-label-primary,#111827);min-width:0;overflow-wrap:anywhere}
.cadp-task-confirm button{appearance:none;padding:4px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:11px;line-height:1.4;cursor:pointer}
.cadp-task-confirm button:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-task-confirm button[disabled]{opacity:.55;cursor:default}
.cadp-task-confirm .cadp-danger{background:var(--dsw-alias-state-error-primary,#dc2626);border-color:var(--dsw-alias-state-error-primary,#dc2626);color:#fff}
.cadp-task-confirm .cadp-danger:hover{filter:brightness(1.06)}
/* Frequent commands of the selected task: same row width as the task bar. */
.cadp-commands{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0 0 12px}
.cadp-commands-label{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.cadp-cmdchip{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;padding:3px 9px;border-radius:999px;border:1px dashed var(--dsw-alias-border-l2,#d1d5db);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 7%,var(--dsw-alias-bg-layer-1,#fff));color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:11px;line-height:1.5;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease}
.cadp-cmdchip:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 15%,var(--dsw-alias-bg-layer-1,#fff));border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 45%,var(--dsw-alias-border-l2,#d1d5db));color:var(--dsw-alias-label-primary,#111827)}
.cadp-cmdchip:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-cmdchip[disabled]{opacity:.58;cursor:default}
.cadp-cmdchip[disabled]:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 7%,var(--dsw-alias-bg-layer-1,#fff));border-color:var(--dsw-alias-border-l2,#d1d5db);color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-cmdchip-text{min-width:0;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-row-task{font-size:10px;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;max-width:130px;overflow:hidden;text-overflow:ellipsis}
.cadp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:12px}
.cadp-card{appearance:none;-webkit-appearance:none;display:flex;flex-direction:column;min-width:0;margin:0;padding:0;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;text-align:left;overflow:hidden;cursor:zoom-in;transition:border-color .16s ease,box-shadow .16s ease,transform .16s ease}
.cadp-card-doc{cursor:pointer}
.cadp-card:hover{border-color:var(--dsw-alias-border-l2,#d1d5db);box-shadow:0 8px 20px rgba(15,23,42,.18);transform:translateY(-1px)}
.cadp-card:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-thumb{width:100%;height:118px;object-fit:contain;display:block;background:var(--dsw-alias-bg-layer-2,#f5f6f8);border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-thumb-doc{display:flex;align-items:center;justify-content:center;gap:8px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px}
.cadp-card-body{padding:9px 11px 10px;min-width:0}
.cadp-card-name{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cadp-card-meta{display:flex;justify-content:space-between;gap:8px;margin-top:5px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-card-extra{margin-top:3px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cadp-empty{padding:26px 18px;text-align:center;color:var(--dsw-alias-label-secondary,#6b7280);font-size:12px;border:1px dashed var(--dsw-alias-border-l2,#d1d5db);border-radius:10px;overflow-wrap:anywhere}
.cadp-timeline{background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;padding:2px 13px}
.cadp-row{display:grid;grid-template-columns:74px minmax(0,1fr) auto;gap:10px;align-items:baseline;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-row:last-child{border-bottom:0}
.cadp-row-time{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.cadp-row-main{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.cadp-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto}
.cadp-row-tool{font-size:12px;font-weight:600}
.cadp-row-summary{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.cadp-row-ms{font-size:11px;white-space:nowrap;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-row-ms-bad{color:var(--dsw-alias-state-error-primary,#dc2626)}
.cadp-row-code{font-size:10px;font-weight:600;letter-spacing:.02em;padding:1px 5px;border-radius:4px;white-space:nowrap;color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 35%,transparent)}
/* A2 change summary: neutral chips with an arrow, never red/green — "more
   entities" is not an error in a drawing. Tabular figures keep a column of
   deltas aligned while rows stream in. */
.cadp-delta{display:inline-flex;align-items:center;gap:2px;flex:0 0 auto;padding:0 6px;border-radius:4px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;font-weight:600;line-height:1.55;white-space:nowrap;font-variant-numeric:tabular-nums}
.cadp-delta-zero{font-weight:500;border-style:dashed;background:transparent}
/* Right end of a timeline row: elapsed time plus the optional rerun button. */
.cadp-row-end{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0}
.cadp-row-rerun{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 auto;padding:0;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease}
.cadp-row-rerun:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);border-color:var(--dsw-alias-border-l2,#d1d5db);color:var(--dsw-alias-label-primary,#111827)}
.cadp-row-rerun:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-row-rerun[disabled]{opacity:.5;cursor:default;background:transparent;border-color:transparent}
/* C3 (shallow): copy a reproducible prompt for this row (paste into the chat). */
.cadp-row-copy{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 auto;padding:0;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font-size:12px;line-height:1;cursor:pointer}
.cadp-row-copy:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);border-color:var(--dsw-alias-border-l2,#d1d5db);color:var(--dsw-alias-label-primary,#111827)}
.cadp-row-copy:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-row-copy[disabled]{opacity:.5;cursor:default;background:transparent;border-color:transparent}
/* Version snapshots (A1): one card per drawing, one row per snapshot. The
   rollback button opens the shared inline confirm bar (same vocabulary as the
   task-delete confirmation), so nothing destructive happens on a single click. */
.cadp-snap{margin-top:10px;padding:2px 13px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff)}
.cadp-snap-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:9px 0 3px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-snap-drawing{min-width:0;font-size:12px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-snap-meta{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.cadp-snap-row{display:grid;grid-template-columns:64px minmax(0,1fr) auto auto;gap:10px;align-items:center;padding:7px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-snap-row:last-child{border-bottom:0}
.cadp-snap-time{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;font-variant-numeric:tabular-nums}
.cadp-snap-main{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.cadp-snap-label{font-size:12px;font-weight:600}
.cadp-snap-name{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-snap-dirty{font-size:10px;padding:1px 6px;border-radius:999px;white-space:nowrap;color:var(--dsw-alias-state-warning-primary,#b45309);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 10%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 35%,transparent)}
.cadp-snap-bytes{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;font-variant-numeric:tabular-nums}
.cadp-snap-restore{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:3px 10px;border-radius:999px;border:1px dashed color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 55%,var(--dsw-alias-border-l2,#d1d5db));background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:11px;line-height:1.4;cursor:pointer;transition:background .15s ease,opacity .15s ease}
.cadp-snap-restore:hover{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 10%,var(--dsw-alias-bg-layer-1,#fff))}
.cadp-snap-restore:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-snap-restore[disabled]{opacity:.55;cursor:default}
.cadp-snap-restore[disabled]:hover{background:transparent}
.cadp-snap-note{margin:9px 0 11px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
/* Deliverable tree (B1): current task 交付/ plus the folded 中间/ list. One row
   per file with a type badge, name/meta and preview/download actions; a file that
   disappeared after the last poll shows its error on the row, not as a page error. */
.cadp-dl-head-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.cadp-dl-note{margin:0 0 9px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
.cadp-dl{margin-top:10px;padding:2px 13px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff)}
.cadp-dl-group{padding:3px 0}
.cadp-dl-group + .cadp-dl-group{border-top:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-dl-group-head{display:flex;align-items:baseline;gap:8px;padding:6px 0 2px;min-width:0}
.cadp-dl-folder{min-width:0;font-size:11px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary,#111827)}
.cadp-dl-folder-root{font-weight:600;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-dl-row{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:9px;align-items:center;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-dl-row:last-child{border-bottom:0}
.cadp-dl-badge{display:inline-flex;align-items:center;justify-content:center;min-width:34px;height:22px;padding:0 5px;border-radius:5px;font-size:9px;font-weight:700;letter-spacing:.02em;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-secondary,#6b7280);flex:0 0 auto}
.cadp-dl-badge-pdf{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent)}
.cadp-dl-badge-image{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 8%,transparent)}
.cadp-dl-badge-dwg,.cadp-dl-badge-dxf{color:var(--dsw-alias-state-business-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 8%,transparent)}
.cadp-dl-badge-zip{color:var(--dsw-alias-state-warning-primary,#b45309);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 8%,transparent)}
.cadp-dl-badge-table{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 30%,transparent)}
.cadp-dl-badge-manifest{color:var(--dsw-alias-label-primary,#111827);border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2,#d1d5db));border-style:dashed}
.cadp-dl-main{min-width:0}
.cadp-dl-name{display:block;min-width:0;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-dl-meta{margin-top:1px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
.cadp-dl-error{margin-top:2px;font-size:11px;color:var(--dsw-alias-state-error-primary,#dc2626);overflow-wrap:anywhere}
.cadp-dl-row-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 5%,transparent)}
.cadp-dl-actions{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap}
.cadp-dl-btn{appearance:none;-webkit-appearance:none;padding:3px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:11px;line-height:1.4;cursor:pointer;transition:background .15s ease,border-color .15s ease,opacity .15s ease}
.cadp-dl-btn:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2,#d1d5db))}
.cadp-dl-btn:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-dl-btn[disabled]{opacity:.55;cursor:default}
.cadp-dl-toggle{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;gap:6px;margin-top:10px;padding:4px 10px;border-radius:999px;border:1px dashed var(--dsw-alias-border-l2,#d1d5db);background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:11px;line-height:1.5;cursor:pointer;transition:background .15s ease,color .15s ease}
.cadp-dl-toggle:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-primary,#111827)}
.cadp-dl-toggle:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:28px;background:rgba(6,9,20,.62);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px)}
.cadp-dialog{display:flex;flex-direction:column;width:min(1120px,94vw);max-height:90vh;border-radius:14px;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,#e5e7eb));background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2,#fff));color:var(--dsw-alias-label-primary,#111827);box-shadow:0 28px 70px rgba(3,7,18,.5)}
.cadp-dialog-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:13px 16px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-dialog-titles{min-width:0}
.cadp-dialog-title{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-dialog-sub{margin-top:3px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-close{appearance:none;-webkit-appearance:none;width:30px;height:30px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;padding:0;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;transition:background .15s ease,color .15s ease}
.cadp-close:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-primary,#111827)}
.cadp-close:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-dialog-body{flex:1 1 auto;min-height:0;display:flex;align-items:center;justify-content:center;padding:14px;overflow:auto;background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-dialog-img{display:block;margin:0 auto;max-width:100%;max-height:calc(90vh - 200px);width:auto;height:auto;object-fit:contain;background:#fff;box-shadow:0 2px 14px rgba(3,7,18,.2)}
.cadp-dialog-note{display:flex;flex-direction:column;align-items:center;gap:8px;padding:34px 20px;text-align:center;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);max-width:420px}
.cadp-dialog-note-main{font-size:13px;color:var(--dsw-alias-label-primary,#111827)}
.cadp-dialog-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:11px 16px;border-top:1px solid var(--dsw-alias-border-l1,#e5e7eb);flex-wrap:wrap}
/* Long-job progress card: same surface/border vocabulary as .cadp-timeline. */
.cadp-job{margin-top:14px;padding:12px 14px 13px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827)}
.cadp-job-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.cadp-job-title{display:flex;align-items:center;gap:8px;flex:1 1 auto;min-width:0;font-size:13px;font-weight:650}
.cadp-job-pulse{width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 78%,var(--dsw-alias-label-primary,#111827));animation:cadp-job-pulse 1.7s ease-in-out infinite}
@keyframes cadp-job-pulse{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1)}}
@media (prefers-reduced-motion:reduce){.cadp-job-pulse{animation:none}}
.cadp-job-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-job-count{display:inline-flex;align-items:baseline;gap:6px;font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-job-percent{font-size:12px;font-weight:650;color:var(--dsw-alias-label-primary,#111827)}
.cadp-job-bar{position:relative;height:8px;margin-top:10px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 16%,var(--dsw-alias-bg-layer-2,#f5f6f8))}
/* The fill mixes brand with the label colour on purpose: some skins define the
   brand as a near-white accent, which would disappear on a light track alone. */
.cadp-job-fill{height:100%;border-radius:inherit;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 55%,var(--dsw-alias-label-primary,#111827));transition:width .35s ease}
.cadp-job-meta{display:flex;align-items:baseline;gap:4px 12px;flex-wrap:wrap;margin-top:8px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-job-detail{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-primary,#111827)}
.cadp-job-meta-item{white-space:nowrap}
/* C1: panel command queue (busy reruns wait here instead of failing with 409). */
.cadp-queue{margin-top:14px}
.cadp-queue-row{display:flex;align-items:center;gap:4px 10px;flex-wrap:wrap;padding:7px 10px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);font-size:12px;color:var(--dsw-alias-label-primary,#111827)}
.cadp-queue-row + .cadp-queue-row{margin-top:6px}
.cadp-queue-row-run{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 38%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 6%,var(--dsw-alias-bg-layer-1,#fff))}
.cadp-queue-pos{flex:0 0 auto;min-width:38px;font-size:11px;font-weight:650;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-queue-pos-num{color:var(--dsw-alias-label-primary,#111827)}
.cadp-queue-pos-run{color:var(--dsw-alias-state-business-primary,#2563eb)}
.cadp-queue-tool{flex:0 0 auto;font-weight:650}
.cadp-queue-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-queue-task{flex:0 0 auto;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-queue-wait{flex:0 0 auto;font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-queue-cancel{flex:0 0 auto;padding:2px 8px;font-size:11px}
/* A queued command that failed stays visible for a few minutes (page refresh must
   not hide it); it uses the warning surface instead of the neutral row. */
.cadp-queue-row-failed{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 6%,var(--dsw-alias-bg-layer-1,#fff))}
.cadp-queue-pos-fail{color:var(--dsw-alias-state-error-primary,#dc2626)}
.cadp-queue-error{flex:1 1 100%;min-width:0;font-size:11px;color:var(--dsw-alias-state-error-primary,#dc2626);overflow-wrap:anywhere}
.cadp-queue-note{margin-top:7px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
/* Current drawing: one host-generated preview. Rendered even while the payload
   is null/absent, because the host fills the thumbnail in on a later poll. */
.cadp-thumb-section{margin-top:20px;margin-bottom:18px}
.cadp-thumb-card{display:flex;flex-direction:column;align-items:flex-start;gap:9px;min-width:0;padding:10px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827)}
.cadp-thumb-img{display:block;width:100%;max-width:360px;height:auto;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-thumb-empty{box-sizing:border-box;display:flex;align-items:center;justify-content:center;width:100%;max-width:360px;min-height:128px;padding:18px;border:1px dashed var(--dsw-alias-border-l2,#d1d5db);border-radius:6px;background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-secondary,#6b7280);font-size:12px;text-align:center}
.cadp-thumb-meta{display:flex;align-items:baseline;gap:3px 12px;flex-wrap:wrap;min-width:0;max-width:100%;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-thumb-name{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#111827)}
.cadp-thumb-at{white-space:nowrap}
/* Host-reported thumbnail generation failure (audit #180): a warning surface
   instead of the neutral "still generating" placeholder. */
.cadp-thumb-empty-warn{color:var(--dsw-alias-state-warning-primary,#b45309);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 40%,var(--dsw-alias-border-l2,#d1d5db));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 7%,var(--dsw-alias-bg-layer-2,#f5f6f8))}
.cadp-thumb-note{max-width:100%;font-size:11px;color:var(--dsw-alias-state-warning-primary,#b45309);overflow-wrap:anywhere}
/* A saved report path can be long; let the notice wrap instead of widening
   the panel. Applies to every banner, not only the report result. */
.cadp-banner > span:last-child{min-width:0;overflow-wrap:anywhere}
/* C2: environment health bar. A single summary row by default; expanding lists
   every check with its actionable hint (red = blocking, amber = heads-up, gray =
   still probing). */
.cadp-health{margin-top:12px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff);overflow:hidden}
.cadp-health-error{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,var(--dsw-alias-border-l1,#e5e7eb))}
.cadp-health-warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 40%,var(--dsw-alias-border-l1,#e5e7eb))}
.cadp-health-summary{appearance:none;-webkit-appearance:none;display:flex;align-items:center;gap:8px;width:100%;margin:0;padding:8px 11px;border:0;background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;line-height:1.5;text-align:left;cursor:pointer}
.cadp-health-summary:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-health-summary:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:-2px}
.cadp-health-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-health-dot-ok{background:var(--dsw-alias-state-success-primary,#16a34a)}
.cadp-health-dot-warn{background:var(--dsw-alias-state-warning-primary,#b45309)}
.cadp-health-dot-error{background:var(--dsw-alias-state-error-primary,#dc2626)}
.cadp-health-dot-unknown{background:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-health-text{min-width:0;flex:1 1 auto;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-health-refreshing{font-size:11px;font-weight:400;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.cadp-health-chevron{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.cadp-health-list{padding:2px 11px 9px;border-top:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-health-item{display:flex;align-items:flex-start;gap:8px;padding:7px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-health-item:last-child{border-bottom:0}
.cadp-health-item > .cadp-health-dot{margin-top:5px}
.cadp-health-item-body{min-width:0;flex:1 1 auto}
.cadp-health-item-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.cadp-health-label{font-size:12px;font-weight:600}
.cadp-health-status{font-size:10px;font-weight:600;padding:0 5px;border-radius:4px;border:1px solid transparent;white-space:nowrap}
.cadp-health-status-ok{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 8%,transparent)}
.cadp-health-status-warn{color:var(--dsw-alias-state-warning-primary,#b45309);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 8%,transparent)}
.cadp-health-status-error{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent)}
.cadp-health-status-unknown{color:var(--dsw-alias-label-secondary,#6b7280);border-color:var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-health-detail{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
.cadp-health-hints{margin:4px 0 0;padding-left:16px;font-size:11px;color:var(--dsw-alias-label-primary,#111827);overflow-wrap:anywhere}
.cadp-health-hints li{margin-top:2px}
/* D1 call statistics: four headline cards plus (on expand) a per-tool table, the
   top error codes and a 7-day trend. All numbers come from the host-derived stats block; the component only formats them. */
.cadp-stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(132px,1fr));gap:10px}
.cadp-stat{min-width:0;padding:9px 11px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff)}
.cadp-stat-label{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cadp-stat-value{margin-top:3px;font-size:17px;font-weight:650;line-height:1.25;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-stat-value-bad{color:var(--dsw-alias-state-error-primary,#dc2626)}
.cadp-stat-sub{margin-top:2px;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cadp-stats-block{margin-top:14px;min-width:0}
.cadp-stats-title{margin:0 0 6px;font-size:12px;font-weight:650}
.cadp-stats-legend{margin-left:8px;font-size:10px;font-weight:400;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-stats-tablewrap{max-width:100%;overflow-x:auto}
.cadp-stats-table{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}
.cadp-stats-table th{padding:4px 6px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary,#6b7280);text-align:left;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);white-space:nowrap}
.cadp-stats-table td{padding:4px 6px;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb);white-space:nowrap}
.cadp-stats-table tr:last-child td{border-bottom:0}
.cadp-stats-table .cadp-stats-tool{max-width:220px;overflow:hidden;text-overflow:ellipsis}
.cadp-stats-num{text-align:right}
.cadp-stats-bad{color:var(--dsw-alias-state-error-primary,#dc2626)}
.cadp-error-row{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:5px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-error-row:last-child{border-bottom:0}
.cadp-error-code{flex:0 0 auto;padding:1px 6px;border-radius:4px;font-size:11px;font-weight:600;color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 35%,transparent)}
.cadp-error-meta{min-width:0;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
.cadp-days{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:8px;align-items:end;margin-top:6px}
.cadp-day{display:flex;flex-direction:column;align-items:center;gap:3px;min-width:0}
.cadp-day-track{display:flex;align-items:flex-end;width:100%;height:64px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 9%,transparent);overflow:hidden}
.cadp-day-fill{position:relative;width:100%;border-radius:5px 5px 0 0;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 55%,var(--dsw-alias-label-primary,#111827))}
.cadp-day-fail{position:absolute;left:0;right:0;bottom:0;background:var(--dsw-alias-state-error-primary,#dc2626)}
.cadp-day-label{font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.cadp-day-count{font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);font-variant-numeric:tabular-nums;white-space:nowrap}
.cadp-day-failed{font-size:10px;color:var(--dsw-alias-state-error-primary,#dc2626);font-variant-numeric:tabular-nums;white-space:nowrap}
.cadp-stats-note{margin-top:10px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
.cadp-pf-note{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
.cadp-pf-progress{display:flex;flex-direction:column;gap:5px;margin-top:8px}
.cadp-pf-progress-text{font-size:11px;font-weight:600;color:var(--dsw-alias-label-primary,#111827)}
.cadp-pf-bar{height:4px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 16%,transparent);overflow:hidden}
.cadp-pf-bar-fill{height:100%;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 55%,var(--dsw-alias-label-primary,#111827));transition:width .2s linear}
.cadp-pf-summary{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-top:8px;padding:7px 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);font-size:12px;font-weight:600;background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-pf-summary-ready{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 38%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 7%,transparent)}
.cadp-pf-summary-review{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 38%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 7%,transparent)}
.cadp-pf-summary-blocked{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 38%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 7%,transparent)}
.cadp-pf-summary-unknown{border-color:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 38%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 7%,transparent)}
.cadp-pf-meta{margin-left:auto;font-size:10px;font-weight:400;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.cadp-pf-list{margin-top:6px;border-top:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-pf-item{display:flex;align-items:flex-start;gap:8px;padding:7px 0;border-bottom:1px solid var(--dsw-alias-border-l1,#e5e7eb)}
.cadp-pf-item:last-child{border-bottom:0}
.cadp-pf-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto;margin-top:5px;background:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-pf-dot-ok{background:var(--dsw-alias-state-success-primary,#16a34a)}
.cadp-pf-dot-warn{background:var(--dsw-alias-state-warning-primary,#b45309)}
.cadp-pf-dot-fail{background:var(--dsw-alias-state-error-primary,#dc2626)}
.cadp-pf-dot-unknown{background:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-pf-body{min-width:0;flex:1 1 auto}
.cadp-pf-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.cadp-pf-label{font-size:12px;font-weight:600}
.cadp-pf-chip{padding:0 5px;border-radius:4px;border:1px solid transparent;font-size:10px;font-weight:600;white-space:nowrap}
.cadp-pf-chip-ok{color:var(--dsw-alias-state-success-primary,#16a34a);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 8%,transparent)}
.cadp-pf-chip-warn{color:var(--dsw-alias-state-warning-primary,#b45309);border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#b45309) 8%,transparent)}
.cadp-pf-chip-fail{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent)}
.cadp-pf-chip-unknown{color:var(--dsw-alias-label-secondary,#6b7280);border-color:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 8%,transparent)}
.cadp-pf-tool,.cadp-pf-ms{font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);font-variant-numeric:tabular-nums;white-space:nowrap}
.cadp-pf-detail{margin-top:1px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
.cadp-pf-hints{margin:4px 0 0;padding-left:16px;font-size:11px;color:var(--dsw-alias-label-primary,#111827);overflow-wrap:anywhere}
.cadp-pf-hints li{margin-top:2px}
.cadp-pf-actions{flex:0 0 auto;display:flex;gap:6px}
.cadp-pf-fix{appearance:none;-webkit-appearance:none;padding:2px 8px;border-radius:6px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 45%,var(--dsw-alias-border-l1,#e5e7eb));background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}
.cadp-pf-fix:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 10%,transparent)}
.cadp-pf-fix:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:1px}
@media (prefers-reduced-motion:reduce){.cadp-pf-bar-fill{transition:none}}
/* B5 page-level states: the skeleton is the first paint (no payload yet); the guide
   replaces every section when there is no current task and no record at all, so a
   fresh install never shows three stacked "还没有…" boxes on an empty page. */
.cadp-skeleton{margin-top:18px;display:flex;flex-direction:column;gap:10px}
.cadp-skeleton-note{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#111827)}
.cadp-skeleton-dot{width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 80%,var(--dsw-alias-label-primary,#111827));animation:cadp-job-pulse 1.7s ease-in-out infinite}
.cadp-skeleton-bar{height:14px;border-radius:7px;background:color-mix(in srgb,var(--dsw-alias-label-secondary,#6b7280) 14%,var(--dsw-alias-bg-layer-2,#f5f6f8));animation:cadp-skeleton-breathe 1.6s ease-in-out infinite}
.cadp-skeleton-bar-wide{width:100%;height:64px}
.cadp-skeleton-bar-mid{width:78%}
.cadp-skeleton-bar-short{width:44%}
@keyframes cadp-skeleton-breathe{0%,100%{opacity:.55}50%{opacity:1}}
@media (prefers-reduced-motion:reduce){.cadp-skeleton-bar,.cadp-skeleton-dot{animation:none}}
.cadp-guide{margin-top:18px;padding:20px 22px 18px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff)}
.cadp-guide-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.cadp-guide-title{margin:0;font-size:16px;font-weight:650}
.cadp-guide-steps{list-style:none;margin:14px 0 0;padding:0;display:flex;flex-direction:column;gap:12px}
.cadp-guide-step{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:10px;align-items:center;padding:11px 12px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-guide-num{font-size:16px;line-height:1;color:var(--dsw-alias-label-secondary,#6b7280);flex:0 0 auto}
.cadp-guide-body{min-width:0;display:flex;flex-direction:column;gap:5px}
.cadp-guide-label{font-size:13px;font-weight:650;color:var(--dsw-alias-label-primary,#111827)}
.cadp-guide-cmd{display:inline-block;max-width:100%;padding:3px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:12px;overflow-wrap:anywhere}
.cadp-guide-example{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
.cadp-guide-copy{appearance:none;-webkit-appearance:none;flex:0 0 auto;padding:5px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;line-height:1.4;cursor:pointer;white-space:nowrap}
.cadp-guide-copy:hover{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2,#f5f6f8))}
.cadp-guide-copy:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-guide-err{margin-top:10px;font-size:12px;color:var(--dsw-alias-state-error-primary,#dc2626);overflow-wrap:anywhere}
.cadp-guide-tip{margin:14px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere}
`

    // B5: the crash page must survive a CadPanel that never committed (its own
    // <style> element may not be in the DOM), so the boundary ships its own small
    // stylesheet and depends on nothing from the panel: no payload, no network.
    const PANEL_BOUNDARY_CSS = `
.cadp-crash{box-sizing:border-box;display:flex;align-items:flex-start;justify-content:center;min-height:100%;padding:32px 22px 48px;color:var(--dsw-alias-label-primary,#111827);background:var(--dsw-alias-bg-base,transparent);font:13px/1.6 var(--dsh-font-family-text,-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif)}
.cadp-crash-card{width:100%;max-width:820px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 38%,var(--dsw-alias-border-l1,#e5e7eb));border-radius:12px;padding:20px 22px 18px;background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 14px 34px rgba(3,7,18,.12)}
.cadp-crash-badge{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:50%;margin-bottom:8px;font-size:15px;font-weight:700;color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 14%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 40%,transparent)}
.cadp-crash-title{margin:0 0 6px;font-size:17px;font-weight:650}
.cadp-crash-sub{margin:0 0 12px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.cadp-crash-msg{padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 30%,var(--dsw-alias-border-l1,#e5e7eb));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 7%,transparent);font-size:12px;font-weight:600;color:var(--dsw-alias-state-error-primary,#dc2626);overflow-wrap:anywhere}
.cadp-crash-stack{margin:12px 0 0;padding:10px 12px;max-height:280px;overflow:auto;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-layer-2,#f5f6f8);color:var(--dsw-alias-label-secondary,#6b7280);font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:11px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.cadp-crash-stack:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:1px}
.cadp-crash-hint{margin:10px 0 0;font-size:12px;color:var(--dsw-alias-state-warning-primary,#b45309);overflow-wrap:anywhere}
.cadp-crash-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:14px}
.cadp-crash-btn{appearance:none;-webkit-appearance:none;padding:6px 13px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#d1d5db);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;line-height:1.4;cursor:pointer}
.cadp-crash-btn:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8)}
.cadp-crash-btn:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-crash-btn-primary{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 55%,var(--dsw-alias-border-l2,#d1d5db));background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 10%,var(--dsw-alias-bg-layer-1,#fff))}
.cadp-crash-btn-primary:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 18%,var(--dsw-alias-bg-layer-1,#fff))}
`

    function formatTime(value) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      return date.toLocaleString('zh-CN', { hour12: false })
    }

    function formatClock(date) {
      if (!date) return ''
      try {
        return date.toLocaleTimeString('zh-CN', { hour12: false })
      } catch {
        return ''
      }
    }

    function formatBytes(bytes) {
      if (!bytes || bytes < 1024) return bytes ? `${bytes} B` : ''
      if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    }

    // D1 statistics formatting: never print NaN/undefined, use an em dash instead.
    function formatMilliseconds(ms) {
      if (ms === null || ms === undefined || ms === '') return '—'
      const value = Number(ms)
      if (!Number.isFinite(value) || value < 0) return '—'
      if (value < 1000) return `${Math.round(value)} ms`
      return `${(value / 1000).toFixed(1)} s`
    }

    function formatPercent(rate) {
      if (rate === null || rate === undefined || rate === '') return '—'
      const value = Number(rate)
      if (!Number.isFinite(value) || value < 0) return '—'
      if (value === 0) return '0%'
      return `${(value * 100).toFixed(1)}%`
    }

    // A2: the timeline's change summary. The host records
    // `delta: {before, after, change}` for a successful write call; everything
    // here re-validates it so a malformed record (hand-edited state file, a
    // record from a newer host) can never put NaN on the page.
    const DELTA_METRICS = [
      { key: 'entities', label: '图元' },
      { key: 'text', label: '文字' },
      { key: 'layers', label: '图层' },
      { key: 'blocks', label: '块' },
    ]

    function readDeltaCounts(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const counts = {}
      for (const metric of DELTA_METRICS) {
        const value = raw[metric.key]
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
        counts[metric.key] = value
      }
      return counts
    }

    /** The validated per-row delta, or null when there is nothing to show. */
    function operationDelta(operation) {
      const raw = operation?.delta
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const before = readDeltaCounts(raw.before)
      const after = readDeltaCounts(raw.after)
      if (!before || !after) return null
      const change = {}
      for (const metric of DELTA_METRICS) change[metric.key] = after[metric.key] - before[metric.key]
      return { before, after, change }
    }

    /**
     * One chip per changed counter ("图元 ↓2"), plus a single muted "无变化" chip
     * when the call was measured but no counter moved (改颜色/移动/改文字内容).
     * Arrows instead of colours: an engineering drawing context should not read
     * "more entities" as an error.
     */
    function deltaChips(delta) {
      if (!delta) return []
      const chips = []
      for (const metric of DELTA_METRICS) {
        const change = delta.change[metric.key]
        if (!Number.isFinite(change) || change === 0) continue
        const arrow = change > 0 ? '↑' : '↓'
        const amount = Math.abs(change)
        const title = `${metric.label} ${delta.before[metric.key]} → ${delta.after[metric.key]}（${change > 0 ? '+' : ''}${change}）`
        chips.push({
          key: metric.key,
          label: `${metric.label} ${arrow}${amount}`,
          title,
          // The visible chip only carries the delta; the value pair is in the
          // tooltip, which a screen reader cannot open. Repeat it for them.
          aria: title,
          zero: false,
        })
      }
      if (chips.length === 0) {
        const title = '本次调用没有改变图元/文字/图层/块引用数量（改颜色、移动、改文字内容这类编辑不计入计数）'
        chips.push({
          key: 'zero',
          label: '无变化',
          title,
          aria: `无变化：${title}`,
          zero: true,
        })
      }
      return chips
    }

    // Live-job elapsed time is derived on every poll render; no extra timer.
    function elapsedSeconds(startedAt) {
      if (!startedAt) return 0
      const started = new Date(startedAt).getTime()
      if (Number.isNaN(started)) return 0
      return Math.max(0, Math.floor((Date.now() - started) / 1000))
    }

    function formatDuration(seconds) {
      const total = Math.max(0, Math.floor(Number(seconds) || 0))
      if (total < 60) return `${total} 秒`
      const minutes = Math.floor(total / 60)
      if (minutes < 60) return `${minutes} 分 ${total % 60} 秒`
      return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
    }

    // ------------------------------------------------ C1 panel command queue
    // The host queues a panel rerun when AutoCAD is busy (long job / package /
    // preflight / restore / another rerun) instead of answering 409. The page only
    // mirrors that state: positions, waiting time, which command is running and
    // the head's cancel button. An older host has no `commands` field and the queue
    // UI stays hidden (the old "disabled while busy" behaviour is kept there).
    function commandQueueState(data) {
      const slice = data && typeof data.commands === 'object' && !Array.isArray(data.commands) ? data.commands : null
      if (!slice) return null
      const pending = Array.isArray(slice.pending)
        ? slice.pending.filter(item => item && typeof item.id === 'string' && item.id)
        : []
      const running = slice.running && typeof slice.running === 'object' && !Array.isArray(slice.running)
        ? slice.running
        : null
      const last = slice.last && typeof slice.last === 'object' && !Array.isArray(slice.last) ? slice.last : null
      const lastFailure = slice.lastFailure && typeof slice.lastFailure === 'object' && !Array.isArray(slice.lastFailure)
        ? slice.lastFailure
        : null
      return {
        available: slice.available === true,
        disabledReason: typeof slice.disabledReason === 'string' ? slice.disabledReason : '',
        cancelEndpoint: typeof slice.cancelEndpoint === 'string' && slice.cancelEndpoint
          ? slice.cancelEndpoint
          : COMMAND_QUEUE_CANCEL_ENDPOINT,
        limit: Number.isFinite(Number(slice.limit)) && Number(slice.limit) > 0 ? Math.floor(Number(slice.limit)) : 20,
        pending,
        count: pending.length,
        running,
        last,
        lastFailure,
        // The host only publishes a running entry while the command actually runs;
        // `activeJob` (a long job progress card) is rendered separately.
        busy: Boolean(running) || pending.length > 0,
      }
    }

    /** "12 秒" / "1 分 20 秒" for queue waiting/elapsed time. */
    function formatWait(ms) {
      const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
      if (total < 60) return `${total} 秒`
      const minutes = Math.floor(total / 60)
      if (minutes < 60) return `${minutes} 分 ${total % 60} 秒`
      return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
    }

    // A queued command has no HTTP response of its own, so a failure is surfaced by
    // polling `commands.last`. Two things must not be lost (review M1):
    //   1) a page that was refreshed/opened after the failure still needs to see it
    //      → the queue section renders the recent failed `last` as a persistent row;
    //   2) the transient toast must fire once per NEW outcome, never on the first
    //      payload, never for an inline rerun (that one already got its POST reply).
    const QUEUE_FAILURE_NOTICE_TTL_MS = 5 * 60 * 1000

    /** The last queued command that failed, when it is recent enough to show. */
    function queueLastFailure(last, now = Date.now()) {
      if (!last || typeof last !== 'object' || Array.isArray(last)) return null
      if (last.ok !== false || last.queued !== true) return null
      const at = Date.parse(typeof last.at === 'string' ? last.at : '')
      if (!Number.isFinite(at) || now - at > QUEUE_FAILURE_NOTICE_TTL_MS) return null
      return last
    }

    /**
     * Decide whether a poll should raise the "队列命令失败" notice.
     * `previous` is the {id, at} seen by an earlier poll (null on the first payload);
     * returns {seen, notice} so the caller only keeps ref state and sets a notice.
     */
    function nextQueueNotice(previous, last) {
      if (!last || typeof last !== 'object' || Array.isArray(last)) return { seen: null, notice: '' }
      const seen = {
        id: typeof last.id === 'string' ? last.id : '',
        at: typeof last.at === 'string' ? last.at : '',
      }
      const changed = Boolean(previous) && (previous.id !== seen.id || previous.at !== seen.at)
      if (!changed || last.ok !== false || last.queued !== true) return { seen, notice: '' }
      const label = [last.tool, last.summary]
        .filter(item => typeof item === 'string' && item.trim())
        .join(' · ')
      const error = typeof last.error === 'string' && last.error.trim() ? last.error.trim() : '未知错误'
      return { seen, notice: `⚠ 队列命令失败：${label || '重跑'} — ${error}` }
    }

    /** operationId → queue position (0 = running) so a row can show "已排队（第 N 位）". */
    function queueOperationMap(queue) {
      const map = new Map()
      if (!queue || queue.available !== true) return map
      for (const item of queue.pending) {
        if (item && typeof item.operationId === 'string' && item.operationId) {
          map.set(item.operationId, Number(item.position) > 0 ? Number(item.position) : 0)
        }
      }
      const runningId = queue.running && typeof queue.running.operationId === 'string' ? queue.running.operationId : ''
      if (runningId) map.set(runningId, 0)
      return map
    }

    /**
     * Ask the host to cancel the head of the command queue. The host enforces
     * "head only" (409 `QUEUE_HEAD_ONLY`); the page merely disables the other rows.
     */
    async function requestQueueCancel(endpoint, commandId) {
      const url = typeof endpoint === 'string' && endpoint ? endpoint : COMMAND_QUEUE_CANCEL_ENDPOINT
      const id = typeof commandId === 'string' ? commandId.trim() : ''
      if (!id) throw new Error('commandId 不能为空')
      const response = await panelFetch(url, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commandId: id }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok === false) {
        const reason = panelHttpError(response, payload,
          response.status === 404 ? '当前插件版本不支持取消排队命令' : undefined)
        throw new Error(reason)
      }
      return payload ?? { ok: true }
    }

    // Resource URLs go through `withPanelToken`: <img src> and download links
    // cannot carry the token header, so the host accepts the query parameter.
    // A plot is addressed by its record id (`?id=`) and a task deliverable by its
    // panel file id (`?file=d:…` / `t:…`); the host validates both.
    /**
     * C3 (shallow): ask the host for a paste-ready prompt for one recorded
     * operation. The host decides whether the record is reproducible
     * (`PROMPT_NOT_AVAILABLE` for old/non-replay rows); this helper only carries
     * the operation id.
     */
    async function requestOperationPrompt(endpoint, operationId) {
      const url = typeof endpoint === 'string' && endpoint ? endpoint : OPERATION_PROMPT_ENDPOINT
      const id = typeof operationId === 'string' ? operationId.trim() : ''
      if (!id) throw new Error('operationId 不能为空')
      const response = await panelFetch(url, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId: id }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok === false) {
        const reason = panelHttpError(response, payload,
          response.status === 404 ? '这条操作没有可复现的参数记录' : undefined)
        throw new Error(reason)
      }
      const prompt = typeof payload?.prompt === 'string' ? payload.prompt : ''
      if (!prompt.trim()) throw new Error('宿主返回的提示词为空')
      return { prompt, truncated: payload?.truncated === true, tool: payload?.tool ?? '', summary: payload?.summary ?? '' }
    }

    /**
     * Write text to the clipboard. `navigator.clipboard` needs a secure context and
     * a user gesture; older DSH webviews may not have it, so fall back to the hidden
     * textarea + execCommand path. Returns true only when a write actually succeeded.
     */
    async function copyTextToClipboard(text) {
      const value = typeof text === 'string' ? text : ''
      if (!value) return false
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch { /* permission/secure-context failure: fall through to execCommand */ }
      try {
        if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const copied = document.execCommand('copy') === true
        area.remove()
        return copied
      } catch { return false }
    }

    function isDeliverableTarget(target) {
      return Boolean(target && typeof target === 'object' && target.deliverable === true)
    }

    function fileUrl(target) {
      const id = typeof target === 'string' ? target : String(target?.id ?? '')
      const query = isDeliverableTarget(target) ? `file=${encodeURIComponent(id)}` : `id=${encodeURIComponent(id)}`
      return withPanelToken(`${FILE_ENDPOINT}?${query}`)
    }

    function deliverableProbeUrl(id) {
      return withPanelToken(`${FILE_ENDPOINT}?file=${encodeURIComponent(id)}&probe=1`)
    }

    function deliverableDownloadUrl(id) {
      return withPanelToken(`${FILE_ENDPOINT}?file=${encodeURIComponent(id)}&download=1`)
    }

    // One probe round-trip for a deliverable row. Kept as a pure-ish helper (the
    // fetch function is injected) so the success/404/403/500 branches and the
    // "task switched" check can be covered offline. The host's 404 codes matter:
    // FILE_NOT_FOUND means the file is gone, PANEL_TASK_* means the panel's task
    // changed under the row — the two must not be reported with the same text.
    async function fetchDeliverableProbe(id, fetchImpl, expectedTask, expectedWorkspaceToken) {
      const response = await fetchImpl(deliverableProbeUrl(id), { cache: 'no-store', credentials: 'same-origin' })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok === false) {
        if (response.status === 404) {
          const code = typeof payload?.code === 'string' ? payload.code : ''
          const taskChanged = code === 'PANEL_TASK_UNKNOWN' || code === 'PANEL_WORKSPACE_AMBIGUOUS' || code === 'PANEL_WORKSPACE_UNKNOWN'
          return {
            ok: false,
            message: taskChanged
              ? '面板的当前任务已经变化（或无法定位工作区），请刷新面板后重试'
              : '文件已不存在（可能已被删除或移动），刷新面板后会自动移除这一行',
          }
        }
        return { ok: false, message: panelHttpError(response, payload, '读取文件失败') }
      }
      if (deliverableTaskMismatch(payload, expectedTask)) {
        return {
          ok: false,
          message: '面板里的当前任务已经切换，这个文件可能属于旧任务；为免下载错文件已阻止，请刷新面板后重试',
        }
      }
      // Same task name can exist in another workspace; the opaque token proves the
      // probe resolved the workspace the panel was showing.
      const expectedToken = typeof expectedWorkspaceToken === 'string' ? expectedWorkspaceToken : ''
      const actualToken = typeof payload?.workspaceToken === 'string' ? payload.workspaceToken : ''
      if (expectedToken && actualToken && actualToken !== expectedToken) {
        return {
          ok: false,
          message: '面板里的当前任务/工作区已经切换，这个文件可能属于别的项目；为免下载错文件已阻止，请刷新面板后重试',
        }
      }
      return { ok: true, payload }
    }

    // The host regenerates the current-drawing preview in the background, so a
    // new `at` timestamp changes the URL and busts the image cache. A missing
    // `at` (older host) still yields a usable URL without the query suffix.
    function drawingThumbUrl(thumb) {
      const at = typeof thumb?.at === 'string' ? thumb.at : ''
      return withPanelToken(at ? `${THUMB_ENDPOINT}?t=${encodeURIComponent(at)}` : THUMB_ENDPOINT)
    }

    function isImagePlot(plot) {
      return Boolean(plot?.thumbnail)
    }

    function isPdfPlot(plot) {
      return /\.pdf$/i.test(plot?.name ?? '')
    }

    // PDF pages are rasterized by the host (WinRT) and cached per page/width;
    // the URL is stable for a given file mtime, so <img> caching is safe. A
    // deliverable carries the page count from its probe: pass it through so the
    // host does not have to re-open the PDF on every page turn.
    function pdfPageUrl(target, page, width) {
      const id = typeof target === 'string' ? target : String(target?.id ?? '')
      const deliverable = isDeliverableTarget(target)
      const query = deliverable ? `file=${encodeURIComponent(id)}` : `id=${encodeURIComponent(id)}`
      const pages = deliverable && Number.isFinite(Number(target?.pages)) && Number(target.pages) > 0
        ? `&pages=${encodeURIComponent(Number(target.pages))}`
        : ''
      return withPanelToken(`${PDF_PREVIEW_ENDPOINT}?${query}&page=${encodeURIComponent(page)}&width=${encodeURIComponent(width)}${pages}`)
    }

    // B1: the 交付/中间 file tree. The host decides what is listed; the page only
    // formats rows and turns one deliverable into the shared preview dialog's
    // "plot-like" shape (kind/bytes/at/pages are read by plotMeta and the viewer).
    const DELIVERABLE_KINDS = new Set(['pdf', 'image', 'dwg', 'dxf', 'zip', 'table', 'text', 'manifest'])

    function deliverableKindValue(file) {
      if (file?.manifest === true) return 'manifest'
      const kind = typeof file?.kind === 'string' ? file.kind : ''
      return DELIVERABLE_KINDS.has(kind) ? kind : 'other'
    }

    function deliverableBadgeText(file) {
      if (file?.manifest === true || file?.kind === 'manifest') return '清单'
      const ext = typeof file?.ext === 'string' && file.ext ? file.ext.replace(/^\./, '') : ''
      const fallback = typeof file?.name === 'string' && file.name.includes('.') ? file.name.split('.').pop() : ''
      const text = String(ext || fallback || 'file').toUpperCase()
      const characters = Array.from(text)
      return characters.length > 4 ? characters.slice(0, 4).join('') : text
    }

    function deliverableMeta(file) {
      const meta = []
      if (file?.manifest === true || file?.kind === 'manifest') meta.push('manifest')
      if (Number.isFinite(Number(file?.size)) && Number(file.size) > 0) meta.push(formatBytes(Number(file.size)))
      if (file?.mtime) {
        const text = formatTime(file.mtime)
        if (text) meta.push(text)
      }
      return meta
    }

    function groupDeliverableFiles(files) {
      const groups = []
      const byDir = new Map()
      for (const file of files) {
        const dir = typeof file?.dir === 'string' ? file.dir : ''
        let group = byDir.get(dir)
        if (!group) {
          group = { dir, files: [] }
          byDir.set(dir, group)
          groups.push(group)
        }
        group.files.push(file)
      }
      return groups
    }

    // A panel row can outlive the task it was rendered for: the panel history is
    // shared by sessions and /panel is polled, so another session may switch the
    // current task between the poll and the click. The host resolves ids against
    // the CURRENT recorded task, so compare the probe's task with the payload's to
    // avoid silently downloading a same-named file from the new task.
    function deliverableTaskMismatch(payload, expectedTask) {
      const task = typeof payload?.task === 'string' ? payload.task : ''
      const expected = typeof expectedTask === 'string' ? expectedTask : ''
      return Boolean(task && expected && task !== expected)
    }

    // Warning banners use the `⚠ ` prefix; keep the predicate in one place so a
    // future copy change cannot silently downgrade a warning to a normal banner.
    function isWarningNotice(text) {
      return String(text ?? '').startsWith('⚠ ')
    }

    /**
     * Why the one-click package button cannot run right now ('' = can run).
     * Only the task the panel is showing is packaged; a missing task/route keeps
     * the button hidden via `canPackage`. Pure so the offline suite can assert the
     * whole mutual-exclusion matrix.
     */
    function packageTaskBlockReason(data, flags = {}) {
      const current = data && data.deliverables && typeof data.deliverables === 'object'
        ? data.deliverables
        : null
      const task = current && typeof current.task === 'string' ? current.task : ''
      if (!task) return '没有可打包的当前任务：先在会话里调用一次 cad_* 工具或 cad_workspace {action:"begin"}。'
      if (current && current.packageAvailable === false) {
        return current.packageDisabledReason || '当前任务的工作区无法确认，暂不能打包；请刷新面板或重载插件后再试。'
      }
      if (current && current.packageBusy === true) return '已有打包任务在进行中，等它完成后再试。'
      // B2: a running preflight reads the same drawing and the same 交付/ folder;
      // the host refuses the overlap with 409 PREFLIGHT_BUSY, so the button must
      // look refused too.
      if (data?.preflight && data.preflight.busy === true) return '正在做交付体检，等它完成后再打包交付。'
      if (flags.preflighting === true) return '正在做交付体检，等它完成后再打包交付。'
      if (flags.activeJob === true) return '有长任务进行中，等它完成后再打包交付'
      if (flags.toolActive === true) return '有 CAD 操作正在执行（多步工具/回滚），等它结束后再打包交付'
      if (flags.deletingTask === true) return '正在删除任务，等删除完成后再打包交付'
      if (flags.rerunning === true) return '有重跑请求进行中，等它完成后再打包交付'
      if (flags.restoringSnapshot === true) return '正在处理快照请求，等它完成后再打包交付'
      if (flags.reloading === true) return '正在重载插件，等它完成后刷新页面再打包交付'
      return ''
    }

    /**
     * One POST for the package button. Kept injectable (`fetchImpl`) so the offline
     * suite asserts the request body/endpoint and the error text without a host.
     */
    async function requestPackageTask(endpoint, task, workspaceToken, fetchImpl) {
      const token = typeof workspaceToken === 'string' ? workspaceToken : ''
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        // The page only confirms WHICH task/workspace it is showing; sources and
        // options are the host's decision.
        body: JSON.stringify(token ? { task, workspaceToken: token } : { task }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok === false) {
        return {
          ok: false,
          message: panelHttpError(response, payload,
            response.status === 404 ? '当前插件版本不支持一键打包' : '打包失败'),
        }
      }
      return { ok: true, payload }
    }

    // Human summary of one package-task result for the notice line.
    function packageResultText(payload) {
      const value = payload && typeof payload === 'object' ? payload : {}
      const folderName = typeof value.folderName === 'string' && value.folderName
        ? value.folderName
        : (typeof value.zip?.name === 'string' ? value.zip.name.replace(/\.zip$/i, '') : '交付包')
      const parts = []
      if (value.pdf) {
        const pages = Number(value.pdf.pages)
        parts.push(Number.isFinite(pages) && pages > 0 ? `PDF ${pages} 页` : 'PDF')
      }
      const counts = value.counts && typeof value.counts === 'object' ? value.counts : {}
      if (Number(counts.dwg) > 0) parts.push(`DWG ${Number(counts.dwg)}`)
      if (Number(counts.dxf) > 0) parts.push(`DXF ${Number(counts.dxf)}`)
      if (value.zip) parts.push(Number(value.zip.files) > 0 ? `ZIP ${Number(value.zip.files)} 个文件` : 'ZIP')
      const failures = Array.isArray(value.failures)
        ? value.failures.map(item => String(item?.error ?? '').trim()).filter(Boolean)
        : []
      const sources = Array.isArray(value.sources) ? value.sources.filter(item => typeof item === 'string' && item) : []
      const sourceText = value.sourceKind === 'active-drawing'
        ? `已用当前图纸${sources.length > 0 ? `「${sources[0]}」` : ''}生成交付包`
        : `已生成交付包`
      const base = `${sourceText}「${folderName}」${parts.length > 0 ? `：${parts.join(' · ')}` : ''}`
      const failureText = failures.length > 0
        ? `；部分阶段失败：${failures.slice(0, 2).join('；')}${failures.length > 2 ? ` 等 ${failures.length} 项` : ''}`
        : ''
      return `${failures.length > 0 ? '⚠ ' : ''}${base}${failureText}；面板正在刷新交付文件树，可在下方下载。`
    }

    // ------------------------------------------------ B2 交付体检 (preflight)
    // The host runs nine read-only checks and returns one checklist; the panel
    // only formats it and never re-derives a status. `warn` is advisory
    // ("建议级" rules), `fail` blocks a delivery, and v0.47.0 C1 adds `unknown`:
    // the check did not answer, so the checklist cannot be delivery evidence.
    const PREFLIGHT_STATUS_TEXT = { ok: '通过', warn: '建议', fail: '阻断', unknown: '未查' }
    // One request budget: the host's own run budget is 3 min, so a response later
    // than this means the route is hung rather than the CAD work being slow.
    const PREFLIGHT_REQUEST_TIMEOUT_MS = 240000
    const PREFLIGHT_VERDICT_TEXT = {
      ready: '可以交付',
      review: '可以交付（有建议）',
      blocked: '还不能交付',
      unknown: '没查完，不能作为交付依据',
    }

    /** One status value from the host, normalized to the four known states. */
    function preflightStatusOf(value) {
      // An illegal/unknown value is "not checked", never an advisory pass (C1).
      return typeof value === 'string' && PREFLIGHT_STATUS_TEXT[value] ? value : 'unknown'
    }

    /**
     * Aggregate verdict of one checklist; the host's value wins when present.
     * A pre-v0.47.0 host has no `unknown` count: treat it as 0 and keep the
     * three-state fallback, so an older payload still renders (C1 compatibility).
     */
    function preflightVerdictOf(summary) {
      const value = summary && typeof summary === 'object' ? summary : {}
      const counts = {
        total: Number.isFinite(Number(value.total)) ? Number(value.total) : 0,
        ok: Number.isFinite(Number(value.ok)) ? Number(value.ok) : 0,
        warn: Number.isFinite(Number(value.warn)) ? Number(value.warn) : 0,
        fail: Number.isFinite(Number(value.fail)) ? Number(value.fail) : 0,
        unknown: Number.isFinite(Number(value.unknown)) ? Number(value.unknown) : 0,
      }
      const verdict = typeof value.verdict === 'string' && PREFLIGHT_VERDICT_TEXT[value.verdict]
        ? value.verdict
        : counts.unknown > 0 ? 'unknown'
          : counts.fail > 0 ? 'blocked'
            : (counts.warn > 0 || counts.ok === 0 ? 'review' : 'ready')
      return { ...counts, verdict }
    }

    /**
     * Pick the checklist to render: this tab's own POST result or the host's
     * `last`, whichever is newer and actually belongs to the panel's current
     * (task, workspace). The host binds its copy to both; the local one has to be
     * checked the same way, otherwise a result from a same-named task in another
     * workspace would be shown as this project's verdict (review H1/M1/M2).
     * Pure so the offline suite can assert the matrix.
     */
    function selectPreflightResult(local, hostLast, preflight) {
      const task = preflight && typeof preflight.task === 'string' ? preflight.task : ''
      if (!task) return null
      const token = typeof preflight.workspaceToken === 'string' ? preflight.workspaceToken : ''
      const usable = candidate => {
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
        if (typeof candidate.task !== 'string' || candidate.task !== task) return false
        const candidateToken = typeof candidate.workspaceToken === 'string' ? candidate.workspaceToken : ''
        // An older host/response without a token still works; when both sides carry
        // one they must agree (that is what separates two same-named projects).
        return !(token && candidateToken) || candidateToken === token
      }
      const localOk = usable(local)
      const hostOk = usable(hostLast)
      if (!localOk) return hostOk ? hostLast : null
      if (!hostOk) return local
      const localAt = Date.parse(local.at)
      const hostAt = Date.parse(hostLast.at)
      return Number.isFinite(hostAt) && Number.isFinite(localAt) && hostAt > localAt ? hostLast : local
    }

    /**
     * Why the 体检 button cannot run right now ('' = can run). Shared by the
     * button state and the click guard so the two can never disagree.
     */
    function preflightBlockReason(data, flags = {}) {
      const current = data && data.preflight && typeof data.preflight === 'object'
        ? data.preflight
        : null
      if (!current) return '当前插件版本不支持交付体检：刷新页面或重载插件后再试。'
      if (typeof current.endpoint !== 'string' || !current.endpoint) {
        return '当前插件版本不支持交付体检（缺少接口）：刷新页面或重载插件后再试。'
      }
      const task = typeof current.task === 'string' ? current.task : ''
      if (!task) return '没有可体检的当前任务：先在会话里调用一次 cad_* 工具或 cad_workspace {action:"begin"}。'
      if (current.available === false) {
        return current.disabledReason || '当前任务的工作区无法确认，暂不能体检；请刷新面板或重载插件后再试。'
      }
      if (current.busy === true) return '已有一次交付体检在进行中，等它完成后看结果。'
      // The host refuses the overlap with both flags, so the button must too: a
      // second tab's package/restore is invisible in local state (review M3).
      if (data?.deliverables && data.deliverables.packageBusy === true) return '已有打包任务在进行中，等它完成后再做交付体检。'
      if (data?.snapshots && data.snapshots.busy === true) return '正在回滚快照，等它完成后再做交付体检。'
      if (flags.activeJob === true) return '有长任务进行中，等它完成后再做交付体检'
      if (flags.toolActive === true) return '有 CAD 操作正在执行（多步工具/回滚快照），等它结束后再体检'
      if (flags.packaging === true) return '正在打包当前任务，等它完成后再做交付体检'
      if (flags.deletingTask === true) return '正在删除任务，等删除完成后再做交付体检'
      if (flags.rerunning === true) return '有重跑请求进行中，等它完成后再做交付体检'
      if (flags.restoringSnapshot === true) return '正在处理快照请求，等它完成后再做交付体检'
      if (flags.reloading === true) return '正在重载插件，等它完成后刷新页面再做交付体检'
      return ''
    }

    /**
     * One POST for the 体检 button. Kept injectable (`fetchImpl`) so the offline
     * suite asserts the request body/endpoint and the error text without a host.
     */
    async function requestPreflight(endpoint, task, workspaceToken, fetchImpl) {
      const token = typeof workspaceToken === 'string' ? workspaceToken : ''
      const options = {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        // The page only confirms WHICH task/workspace it is showing; the drawing
        // and the folders are the host's decision.
        body: JSON.stringify(token ? { task, workspaceToken: token } : { task }),
      }
      // The host budget is 3 min; a hung fetch/route must not keep the button
      // "体检中…" (and the 1 s poll) alive forever (review L5).
      try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          options.signal = AbortSignal.timeout(PREFLIGHT_REQUEST_TIMEOUT_MS)
        }
      } catch { /* older shell: rely on the host budget */ }
      const response = await fetchImpl(endpoint, options)
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok === false) {
        return {
          ok: false,
          message: panelHttpError(response, payload,
            response.status === 404 ? '当前插件版本不支持交付体检' : '交付体检失败'),
        }
      }
      // A 200 with an empty/foreign body must not render as "0 项通过" (review L4).
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items) || !payload.summary) {
        return { ok: false, message: '交付体检返回的数据不完整（插件版本过旧或接口异常）；刷新页面或重载插件后再试。' }
      }
      return { ok: true, payload }
    }

    // ---------------------------------------------------------- A3 预演模式
    // The panel switch that makes dryRun-capable writes preview by default. The
    // host owns the state; this is only the switch, its optimistic value and the
    // POST that flips it.
    const DRY_RUN_REQUEST_TIMEOUT_MS = 15000
    // How long an optimistic switch value may outlive the click: the panel polls
    // every 5 s, so a value the host did not confirm by then is dropped in favour
    // of the host's answer (another tab may have changed it meanwhile).
    const DRY_RUN_OPTIMISTIC_TTL_MS = 6500

    /** Normalize the host's /panel.dryRun slice (older hosts: no switch at all). */
    function dryRunBarState(data) {
      const slice = data && data.dryRun && typeof data.dryRun === 'object' && !Array.isArray(data.dryRun)
        ? data.dryRun
        : null
      if (!slice) return null
      return {
        enabled: slice.enabled === true,
        endpoint: typeof slice.endpoint === 'string' ? slice.endpoint : '',
        tools: Array.isArray(slice.tools) ? slice.tools.filter(name => typeof name === 'string' && name) : [],
      }
    }

    async function requestDryRunToggle(endpoint, enabled, fetchImpl) {
      const options = {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: enabled === true }),
      }
      // A hung POST must not leave the switch stuck in "切换中…".
      try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          options.signal = AbortSignal.timeout(DRY_RUN_REQUEST_TIMEOUT_MS)
        }
      } catch { /* older shell: no timeout, the host answers fast */ }
      const response = await fetchImpl(endpoint, options)
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok === false) {
        return {
          ok: false,
          enabled: null,
          message: panelHttpError(response, payload,
            response.status === 404 ? '当前插件版本不支持预演模式' : '切换预演模式失败'),
        }
      }
      // Trust the host's answer, not the request: the switch state is the host's.
      return {
        ok: true,
        enabled: payload?.enabled === true,
        message: typeof payload?.warning === 'string' ? payload.warning : '',
      }
    }

    // Notice line after one 体检 run. A blocked verdict is a warning banner (⚠).
    function preflightResultText(result) {
      const value = result && typeof result === 'object' ? result : {}
      const verdict = preflightVerdictOf(value.summary)
      const elapsed = formatMilliseconds(value.elapsedMs)
      const timeText = elapsed === '—' ? '' : `（${elapsed}）`
      const parts = [`${verdict.total || 0} 项中 ${verdict.ok} 通过`]
      if (verdict.warn > 0) parts.push(`${verdict.warn} 条建议`)
      if (verdict.fail > 0) parts.push(`${verdict.fail} 项阻断`)
      if (verdict.unknown > 0) parts.push(`${verdict.unknown} 项未查完`)
      const bodyText = `交付体检：${parts.join(' · ')}${timeText}`
      if (verdict.verdict === 'unknown') return `⚠ ${bodyText}；没查完，不能作为交付依据（详情见「交付体检」区块）。`
      if (verdict.verdict === 'blocked') return `⚠ ${bodyText}；先处理阻断项再交付（详情见「交付体检」区块）。`
      if (verdict.verdict === 'review') return `${bodyText}；不影响交付，建议逐条看一下。`
      return `${bodyText}；可以交付。`
    }

    /**
     * Copy a fix prompt to the clipboard (the panel deliberately has no AI
     * dialog). navigator.clipboard needs a secure context — the panel is served
     * from loopback, which qualifies — and the textarea path is the fallback for
     * a desktop shell that blocks it.
     */
    async function copyPromptText(text) {
      const value = String(text ?? '')
      if (!value) return false
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch { /* fall through to the textarea path */ }
      try {
        if (typeof document === 'undefined' || !document.createElement) return false
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', 'readonly')
        area.style.position = 'fixed'
        area.style.top = '-1000px'
        area.style.opacity = '0'
        document.body.appendChild(area)
        try {
          area.select()
          return typeof document.execCommand === 'function' && document.execCommand('copy') === true
        } finally {
          // A throwing execCommand must not leave the hidden textarea behind.
          area.remove()
        }
      } catch { return false }
    }

    function deliverablePreviewTarget(file, probe) {
      const size = Number(probe?.size)
      const pages = Number(probe?.pages)
      return {
        id: file.id,
        name: typeof probe?.name === 'string' && probe.name ? probe.name : file.name,
        kind: 'deliverable',
        deliverable: true,
        thumbnail: file.preview === 'image',
        bytes: Number.isFinite(size) ? size : (Number.isFinite(Number(file.size)) ? Number(file.size) : null),
        at: typeof probe?.mtime === 'string' && probe.mtime ? probe.mtime : (file.mtime ?? null),
        pages: Number.isFinite(pages) && pages > 0 ? pages : (Number.isFinite(Number(file.pages)) && Number(file.pages) > 0 ? Number(file.pages) : null),
        dir: typeof file.dir === 'string' ? file.dir : '',
        task: typeof file.task === 'string' ? file.task : null,
      }
    }

    function plotMeta(plot) {
      const meta = []
      if (plot.width && plot.height) meta.push(`${plot.width}×${plot.height}`)
      if (plot.pages) meta.push(`${plot.pages} 页`)
      if (plot.bytes) meta.push(formatBytes(plot.bytes))
      if (plot.layout && !plot.deliverable) meta.push(plot.layout)
      if (plot.deliverable && plot.dir) meta.push(`目录 ${plot.dir}`)
      if (plot.cover) meta.push(`含封面/目录（${plot.frontPages ?? 2} 页前置）`)
      if (plot.task) meta.push(`任务 ${plot.task}`)
      return meta
    }

    // The plots list is where a task (project) name is readable, and a dozen
    // tasks make it long: the 最近出图 header carries a text filter. Terms are
    // whitespace-separated and ANDed so "b4 test" finds task b4-test.
    function searchTerms(value) {
      return String(value ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    }

    // One haystack per plot: a hit may come from the file name, the task, the
    // layout or the kind label — the four things a user remembers about a plot.
    function plotSearchText(plot) {
      return [plot?.name, plot?.task, plot?.layout, KIND_LABEL[plot?.kind]]
        .filter(value => typeof value === 'string' && value)
        .join(' ')
        .toLowerCase()
    }

    function matchesSearchTerms(haystack, terms) {
      return terms.every(term => haystack.includes(term))
    }

    function escapeRegExp(value) {
      return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }

    // Marks the query hits inside a name so "found it" is visible at a glance.
    // The terms are user text: escape them, and match the longest first.
    function Highlight({ text, terms }) {
      const source = typeof text === 'string' ? text : ''
      if (!source || !Array.isArray(terms) || terms.length === 0) return source
      const alternatives = terms.slice().sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')
      const parts = source.split(new RegExp(`(${alternatives})`, 'gi'))
      return parts.map((part, index) => (index % 2 === 1
        ? h('mark', { className: 'cadp-mark', key: `${index}:${part}` }, part)
        : part))
    }

    function usePanelData() {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(true)
      const [manual, setManual] = React.useState(false)
      const [refreshedAt, setRefreshedAt] = React.useState(null)
      const [flash, setFlash] = React.useState(false)
      const [reloading, setReloading] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [confirming, setConfirming] = React.useState(false)
      // Which job id the in-flight cancel request was sent for. Binding the state
      // to the job id (instead of one boolean) means a job that ends or switches
      // cannot leave "取消中…" disabling the NEXT job's cancel button (audit #5).
      const [cancellingJobId, setCancellingJobId] = React.useState(null)
      const [exporting, setExporting] = React.useState(false)
      const [diagnosing, setDiagnosing] = React.useState(false)
      // C1: operation ids whose rerun POST is in flight. The list (not one id)
      // matters: while an inline rerun runs for minutes a second click must still
      // be sent so the host can queue it instead of answering 409.
      const [rerunPendingIds, setRerunPendingIds] = React.useState([])
      // C3 (shallow): the operation row whose prompt fetch/copy is in flight.
      const [copyingPromptId, setCopyingPromptId] = React.useState(null)
      // Queue command id whose cancel POST is in flight (one at a time).
      const [cancellingCommand, setCancellingCommand] = React.useState(null)
      // Last queue outcome seen by a poll: used to surface a FAILED queued command
      // (the page never gets an HTTP response for commands it queued earlier).
      const lastCommandSeen = React.useRef(null)
      // Task name whose delete request is in flight, or null.
      const [deletingTask, setDeletingTask] = React.useState(null)
      // A1 snapshot rollback: the snapshot id being previewed/restored and the
      // phase of the request, so the row and the confirm bar can show a spinner
      // while everything else stays interactive.
      const [restoringSnapshot, setRestoringSnapshot] = React.useState('')
      const [restorePhase, setRestorePhase] = React.useState(null)
      // Last failed preview/confirm with a host error code; CadPanel closes the
      // confirm bar when the token went stale so the user cannot retry a dead plan.
      const [restoreFailure, setRestoreFailure] = React.useState(null)
      // B1 deliverable tree: the row whose probe/download is in flight and the
      // last per-row failure ({id, message}). A missing file is reported inline
      // on that row (a plain download link cannot report a 404).
      const [deliverableBusy, setDeliverableBusy] = React.useState(null)
      const [deliverableError, setDeliverableError] = React.useState(null)
      // B3: one-click package run in flight (the host also exposes packageBusy so
      // a second tab sees the same disabled state on its next poll).
      const [packaging, setPackaging] = React.useState(false)
      // B2: 交付体检 run in flight + the checklist returned by the last POST. The
      // host keeps its own copy (`preflight.last`) for a page refresh; this one
      // makes the result appear the instant the request returns.
      const [preflighting, setPreflighting] = React.useState(false)
      const [preflightResult, setPreflightResult] = React.useState(null)
      // A3: 预演模式 switch. The host owns the value; the optimistic copy keeps the
      // click instant until the next /panel poll confirms it.
      const [dryRunPending, setDryRunPending] = React.useState(false)
      const [dryRunOptimistic, setDryRunOptimistic] = React.useState(null)
      const [dryRunError, setDryRunError] = React.useState('')
      const flashTimer = React.useRef(0)
      const confirmTimer = React.useRef(0)
      const loadSeq = React.useRef(0)
      // A slow /panel must not stack requests: a sleeping laptop or a host busy
      // with a network workspace could otherwise leave many fetches in flight
      // and starve the same-origin connection pool used by previews/downloads.
      const loadInFlight = React.useRef(false)
      // State alone cannot stop two clicks dispatched before the next render; the
      // ref holds the operation ids with a rerun POST in flight (C1: several may
      // overlap because a busy one returns "queued" instead of running inline).
      const rerunInFlight = React.useRef(new Set())
      // C3 (shallow): operation ids whose prompt fetch/copy is in flight; a second
      // click before the next render must not fetch the same prompt twice.
      const promptCopyInFlight = React.useRef(new Set())
      const taskDeleteBusy = React.useRef(false)
      const queueCancelBusy = React.useRef(false)
      // One snapshot rollback at a time. The host enforces this too (409), but a
      // double click before the next render must not fire two confirm requests.
      const snapshotRestoreBusy = React.useRef(false)
      // One deliverable probe/download at a time (same reason as above).
      const deliverableBusyRef = React.useRef(false)
      const packageBusyRef = React.useRef(false)
      // One 交付体检 at a time (same reason as above: a double click before the
      // next render must not fire two requests).
      const preflightBusyRef = React.useRef(false)
      // A3: one switch toggle at a time (a double click must not race two POSTs)
      // and the timer that expires an unconfirmed optimistic value.
      const dryRunBusyRef = React.useRef(false)
      const dryRunOptimisticTimer = React.useRef(0)
      // Poll faster only while a long job is live. The job id (not the whole
      // payload) is the dependency: ordinary data updates keep the same id and
      // must not rebuild the interval and reset its cadence.
      const activeJobId = data?.activeJob?.id ?? null
      // The cancel button is pending only while the cancellation belongs to the
      // job the host is currently reporting; a new job re-enables it immediately.
      const cancelPending = cancellingJobId !== null && cancellingJobId === activeJobId
      // C1: queue snapshot + the "fast poll" condition. A pending/running queued
      // command needs the 1 s cadence so positions, elapsed and the next start are
      // visible; the block disappears as soon as the queue drains.
      const commandQueue = commandQueueState(data)
      const queuePendingCount = commandQueue?.count ?? 0
      const queueActive = queuePendingCount > 0 || Boolean(commandQueue?.running)
      // A3: 预演模式 slice. `dryRunFromHost` is what the host reports; the
      // optimistic value only bridges the gap until the next poll.
      const dryRunSlice = dryRunBarState(data)
      const dryRunFromHost = dryRunSlice ? dryRunSlice.enabled : false
      React.useEffect(() => {
        if (dryRunOptimistic !== null && dryRunFromHost === dryRunOptimistic) setDryRunOptimistic(null)
      }, [dryRunFromHost, dryRunOptimistic])
      const dryRun = dryRunSlice
        ? { ...dryRunSlice, enabled: dryRunOptimistic === null ? dryRunSlice.enabled : dryRunOptimistic }
        : null

      const load = React.useCallback(async (isManual) => {
        if (loadInFlight.current) return
        loadInFlight.current = true
        const seq = ++loadSeq.current
        if (isManual) setManual(true)
        try {
          const response = await panelFetch(PANEL_ENDPOINT, { cache: 'no-store' })
          const payload = await response.json().catch(() => null)
          if (!response.ok) throw new Error(panelHttpError(response, payload))
          if (!payload?.ok) throw new Error(payload?.error || '面板数据不可用')
          if (seq !== loadSeq.current) return
          // K2: keep the panel token the host advertises; remember it before
          // setData so the render that consumes fileUrl/drawingThumbUrl already
          // has it (the first paint of every <img> must carry the token).
          rememberPanelToken(payload.panelToken)
          setData(payload)
          setError('')
          setRefreshedAt(new Date())
          // A stale inline deliverable error must not outlive its row: clear it
          // when the refreshed payload no longer lists that id, or lists it with a
          // different mtime (the file was re-created under the same name).
          try {
            const fresh = payload?.deliverables
            const listed = [
              ...(Array.isArray(fresh?.files) ? fresh.files : []),
              ...(Array.isArray(fresh?.testFiles) ? fresh.testFiles : []),
            ]
            setDeliverableError(current => {
              if (!current) return current
              const row = listed.find(item => item && item.id === current.id)
              if (!row) return null
              if (current.mtime && typeof row.mtime === 'string' && row.mtime !== current.mtime) return null
              return current
            })
          } catch { /* the error is advisory only */ }
          // C1: a queued command finishes without an HTTP response on this page.
          // Compare the host's `commands.last` across polls and surface failures
          // only (a success already shows up as a new timeline row). The pure
          // decision lives in nextQueueNotice() so the offline suite can cover the
          // "first payload / same outcome / inline rerun" cases.
          try {
            const result = nextQueueNotice(lastCommandSeen.current, payload?.commands?.lastFailure ?? payload?.commands?.last)
            lastCommandSeen.current = result.seen
            if (result.notice) setNotice(result.notice)
          } catch { /* the notice is advisory only */ }
          if (isManual) {
            setFlash(true)
            if (flashTimer.current) window.clearTimeout(flashTimer.current)
            flashTimer.current = window.setTimeout(() => setFlash(false), 1500)
          }
        } catch (loadError) {
          if (seq !== loadSeq.current) return
          setError(loadError?.message || '无法连接插件面板接口')
        } finally {
          loadInFlight.current = false
          // Reset the manual spinner on whichever request is the latest, not
          // only the one that started it: an auto poll can supersede a manual
          // refresh, and the button must not stay disabled forever.
          if (seq === loadSeq.current) {
            setLoading(false)
            setManual(false)
          }
        }
      }, [])

      // First read on mount; the interval effect below keeps the panel current.
      React.useEffect(() => {
        load(false)
      }, [load])

      // 1 s while a long job streams progress, 5 s when idle. Only an actual
      // start/end of `activeJob` flips the cadence; a plain poll result with the
      // same job id leaves this effect (and the running timer) untouched.
      // B2: a preflight run has no `activeJob`, but its progress line needs the
      // same 1 s cadence while the POST is still open.
      // C1: queued commands also need the fast cadence (positions/waiting time
      // move as soon as each one starts).
      const preflightRunning = preflighting || data?.preflight?.busy === true
      React.useEffect(() => {
        const timer = setInterval(() => {
          // No polling while the page is hidden (a background tab or a sleeping
          // laptop must not queue catch-up requests); `load` itself drops a tick
          // while the previous /panel request is still in flight.
          try {
            if (document.visibilityState === 'hidden') return
          } catch { /* document may be unavailable in a test harness */ }
          load(false)
        }, activeJobId || preflightRunning || queueActive ? 1000 : 5000)
        return () => clearInterval(timer)
      }, [load, activeJobId, preflightRunning, queueActive])

      // A pending cancel only applies to the job it was sent for: once the host
      // stops reporting that job, drop a "cancel requested" banner that would
      // otherwise outlive its job. `cancelPending` already re-arms the button
      // when the job id changes, so this effect only owns the banner text.
      React.useEffect(() => {
        if (activeJobId) return
        setNotice(current => (current === CANCEL_REQUESTED_NOTICE ? '' : current))
      }, [activeJobId])

      React.useEffect(() => () => {
        if (flashTimer.current) window.clearTimeout(flashTimer.current)
        if (confirmTimer.current) window.clearTimeout(confirmTimer.current)
      }, [])

      const cancelJob = React.useCallback(async () => {
        // Remember WHICH job this cancel belongs to: if it ends (or another job
        // starts) before the response, the button must not stay disabled for the
        // next job (audit #5).
        const jobId = activeJobId
        setCancellingJobId(jobId)
        try {
          const response = await panelFetch(CANCEL_ENDPOINT, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok === false) throw new Error(panelHttpError(response, payload))
          // Keep `activeJob` in the local data: the host is the source of truth
          // and the next poll decides when the job has actually stopped.
          setNotice(CANCEL_REQUESTED_NOTICE)
        } catch (cancelError) {
          setCancellingJobId(null)
          setNotice(`取消失败：${cancelError?.message || '未知错误'}`)
        }
      }, [activeJobId])

      // Export the operation log as a Markdown report. The host owns the output
      // path and the operation count; the panel only relays what it returns.
      // Allowed while a long job runs: the host writes the operations that had
      // already finished at request time.
      const exportReport = React.useCallback(async () => {
        setExporting(true)
        try {
          // `reportEndpoint` is advertised by newer hosts; the constant keeps
          // the button working when the payload does not carry it yet.
          const endpoint = typeof data?.reportEndpoint === 'string' && data.reportEndpoint
            ? data.reportEndpoint
            : REPORT_ENDPOINT
          const response = await panelFetch(endpoint, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok === false) {
            // A host without the report route answers 404 or HTML; a bare
            // "HTTP 404" would be a confusing thing to show here.
            const reason = panelHttpError(response, payload,
              response.status === 404 ? '当前插件版本不支持导出报告' : undefined)
            throw new Error(reason)
          }
          const reportPath = typeof payload?.path === 'string' ? payload.path : ''
          const count = Number(payload?.count)
          const countText = Number.isFinite(count) ? `（${count} 条操作）` : ''
          setNotice(reportPath ? `报告已保存：${reportPath}${countText}` : `报告已保存${countText}`)
        } catch (exportError) {
          setNotice(`导出失败：${exportError?.message || '无法连接插件面板接口'}`)
        } finally {
          setExporting(false)
        }
      }, [data])

      // Download a diagnostics bundle: host environment, worker state, panel
      // route attachment and the recent failed operations (no drawing data).
      // A blob download works in the web shell and in the desktop shell; when
      // the host lacks the route the error explains the version mismatch.
      const downloadDiagnostics = React.useCallback(async () => {
        setDiagnosing(true)
        try {
          const endpoint = typeof data?.diagnosticsEndpoint === 'string' && data.diagnosticsEndpoint
            ? data.diagnosticsEndpoint
            : DIAGNOSTICS_ENDPOINT
          const response = await panelFetch(endpoint, { cache: 'no-store', credentials: 'same-origin' })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok === false) {
            const reason = panelHttpError(response, payload,
              response.status === 404 ? '当前插件版本不支持导出诊断' : undefined)
            throw new Error(reason)
          }
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          // /diagnostics also advertises the panel token (it is a bootstrap
          // route). Keep it out of the downloaded file: the token is a session
          // credential and the diagnostics bundle is meant to be shareable.
          rememberPanelToken(payload?.panelToken)
          const diagnosticsPayload = Object.assign({}, payload)
          delete diagnosticsPayload.panelToken
          const blob = new Blob([JSON.stringify(diagnosticsPayload, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = `dsh-auto-cad-diagnostics-${stamp}.json`
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
          window.setTimeout(() => URL.revokeObjectURL(url), 4000)
          setNotice('诊断信息已导出：环境、worker 状态、面板路由与最近错误')
        } catch (diagnosticsError) {
          setNotice(`导出诊断失败：${diagnosticsError?.message || '无法连接插件面板接口'}`)
        } finally {
          setDiagnosing(false)
        }
      }, [data])

      // Re-run a recorded operation with the parameters the host logged for it.
      // The panel sends only the operation id; the host decides what may be
      // replayed (`rerunable`) and what a rerun means for each tool. Accepts
      // both a timeline operation (`id`) and a task-command entry
      // (`operationId`) so chips and rows share one callback.
      //
      // C1: the host answers `{queued:true}` when AutoCAD is busy. That is a
      // success for the page, not a failure, and several requests may overlap:
      // the guard below is per operation id, not a single global "one rerun".
      const rerunOperation = React.useCallback(async (operation) => {
        const operationId = typeof operation?.operationId === 'string' && operation.operationId
          ? operation.operationId
          : (typeof operation?.id === 'string' ? operation.id : '')
        // `rerunEndpoint` is advertised by newer hosts only; the chips row and
        // the row buttons are not rendered when it is missing, so this is a
        // guard for a stale click rather than a normal path.
        const endpoint = typeof data?.rerunEndpoint === 'string' ? data.rerunEndpoint : ''
        if (!operationId) return
        if (!endpoint) {
          setNotice('重跑失败：当前插件版本不支持重跑')
          return
        }
        if (rerunInFlight.current.has(operationId)) return
        // A delete in flight removes the task records and its output folder;
        // rerunning into that state would rewrite a folder that is being
        // deleted. The host also rejects this, but the panel should not offer
        // the click at all.
        if (taskDeleteBusy.current) {
          setNotice('正在删除任务，等删除完成后再重跑')
          return
        }
        const queueEnabled = commandQueueState(data)?.available === true
        if (!queueEnabled) {
          // Older host / queue switched off: keep the old click guards so the
          // button explains why instead of failing with a bare 409.
          if (snapshotRestoreBusy.current) {
            setNotice('正在处理快照请求（预演/回滚），等它完成后再重跑')
            return
          }
          if (packaging) {
            setNotice('正在打包当前任务，等它完成后再重跑')
            return
          }
        }
        rerunInFlight.current.add(operationId)
        setRerunPendingIds(current => (current.includes(operationId) ? current : [...current, operationId]))
        try {
          const response = await panelFetch(endpoint, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ operationId }),
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok === false) {
            // The host refuses to enqueue the same operation twice (double click /
            // second tab): that is not a failure the user must retry, so say what
            // happened instead of "重跑失败" (review M3).
            if (payload?.code === 'QUEUE_DUPLICATE') {
              setNotice(`这条命令已在队列中，未重复排队：${panelHttpError(response, payload)}`)
              load(true)
              return
            }
            const reason = panelHttpError(response, payload,
              response.status === 404 ? '当前插件版本不支持重跑' : undefined)
            throw new Error(reason)
          }
          const summary = typeof payload?.summary === 'string' && payload.summary.trim()
            ? payload.summary.trim()
            : (typeof operation?.summary === 'string' ? operation.summary : '')
          if (payload?.queued === true) {
            // C1: the command waits for the busy AutoCAD. The host sends a noun
            // phrase as the wait reason ("有长任务进行中"), never the old action
            // text that told the user to retry a rerun that is already queued.
            const position = Number(payload?.command?.position)
            const waitingFor = typeof payload?.command?.waitingFor === 'string' ? payload.command.waitingFor.trim() : ''
            const positionText = Number.isFinite(position) && position > 0 ? `（第 ${position} 位）` : ''
            setNotice(`已加入命令队列${positionText}${waitingFor ? `，等待原因：${waitingFor}` : ''}`)
          } else {
            setNotice(summary ? `已重跑：${summary}` : '已重跑')
          }
          // Refresh so the new operation (or the queued entry) shows up in the
          // lists; the refresh result is what the notice refers to.
          load(true)
        } catch (rerunError) {
          setNotice(`重跑失败：${rerunError?.message || '无法连接插件面板接口'}`)
        } finally {
          // Always re-arm the controls, including on network failure, so the
          // user can retry instead of being left with a dead button.
          rerunInFlight.current.delete(operationId)
          setRerunPendingIds(current => current.filter(id => id !== operationId))
        }
      }, [data, load, packaging])

      // C1: cancel the head of the command queue. The host refuses non-head ids
      // with `QUEUE_HEAD_ONLY`; the queue rows disable them anyway.
      const cancelQueuedCommand = React.useCallback(async (command) => {
        const commandId = typeof command?.id === 'string' ? command.id : ''
        if (!commandId || queueCancelBusy.current) return null
        const endpoint = commandQueueState(data)?.cancelEndpoint || COMMAND_QUEUE_CANCEL_ENDPOINT
        queueCancelBusy.current = true
        setCancellingCommand(commandId)
        try {
          await requestQueueCancel(endpoint, commandId)
          const label = [command?.tool, command?.summary].filter(item => typeof item === 'string' && item.trim()).join(' · ')
          setNotice(`已取消排队命令：${label || commandId}`)
          load(true)
          return true
        } catch (error) {
          setNotice(`取消排队命令失败：${error?.message || '无法连接插件面板接口'}`)
          return null
        } finally {
          queueCancelBusy.current = false
          setCancellingCommand(null)
        }
      }, [data, load])

      // C3 (shallow): fetch the host-built prompt for one recorded operation and
      // copy it to the clipboard. Nothing is executed here — the user pastes the
      // prompt into the main conversation to reproduce the call (with the same
      // workspace/context the agent can see).
      const copyOperationPrompt = React.useCallback(async (operation) => {
        const operationId = typeof operation?.id === 'string' && operation.id
          ? operation.id
          : (typeof operation?.operationId === 'string' ? operation.operationId : '')
        if (!operationId || promptCopyInFlight.current.has(operationId)) return
        const endpoint = typeof data?.operationPromptEndpoint === 'string' && data.operationPromptEndpoint
          ? data.operationPromptEndpoint
          : OPERATION_PROMPT_ENDPOINT
        promptCopyInFlight.current.add(operationId)
        setCopyingPromptId(operationId)
        try {
          const result = await requestOperationPrompt(endpoint, operationId)
          const copied = await copyTextToClipboard(result.prompt)
          if (!copied) {
            setNotice('提示词已生成，但写入剪贴板失败：请允许页面访问剪贴板后重试')
            return
          }
          const label = [operation?.tool, operation?.summary].filter(item => typeof item === 'string' && item.trim()).join(' · ')
          setNotice(`已复制可复现提示词${label ? `：${label}` : ''}，粘贴到主对话即可重跑${result.truncated ? '（参数过长，已截断）' : ''}`)
        } catch (promptError) {
          setNotice(`复制提示词失败：${promptError?.message || '无法连接插件面板接口'}`)
        } finally {
          promptCopyInFlight.current.delete(operationId)
          setCopyingPromptId(current => (current === operationId ? null : current))
        }
      }, [data])

      // task folder under CAD输出/<task>; the host enforces the path boundary.
      const deleteTask = React.useCallback(async (taskName, deleteFiles) => {
        const task = typeof taskName === 'string' ? taskName.trim() : ''
        if (!task) return null
        const endpoint = typeof data?.taskDeleteEndpoint === 'string' && data.taskDeleteEndpoint
          ? data.taskDeleteEndpoint
          : TASK_DELETE_ENDPOINT
        if (taskDeleteBusy.current) return null
        // Deleting while a rerun is in flight (especially the per-drawing
        // cad_package phase, which has no activeJob) would remove the output
        // folder the rerun is still writing to. Keep deletion and rerun
        // mutually exclusive in the panel.
        if (rerunInFlight.current.size > 0) {
          setNotice('有重跑请求进行中，等它完成后再删除任务')
          return null
        }
        if (snapshotRestoreBusy.current) {
          setNotice('正在处理快照请求（预演/回滚），等它完成后再删除任务')
          return null
        }
        if (packaging) {
          setNotice('正在打包当前任务（会写入 交付/），等它完成后再删除任务')
          return null
        }
        taskDeleteBusy.current = true
        setDeletingTask(task)
        try {
          const response = await panelFetch(endpoint, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ task, deleteFiles: deleteFiles === true }),
          })
          const payload = await response.json().catch(() => null)
          const warnings = Array.isArray(payload?.warnings)
            ? payload.warnings.map(item => String(item ?? '').trim()).filter(Boolean)
            : []
          const folder = typeof payload?.folder === 'string' ? payload.folder : ''
          if (!response.ok || payload?.ok === false) {
            // A failed folder delete keeps the history so the user can retry;
            // the host's warnings say what is still there. Show both instead of
            // collapsing everything into a bare HTTP status.
            const reason = [
              panelHttpError(response, payload),
              folder ? `目录：${folder}` : '',
              ...(warnings.length > 0 ? [`宿主提醒：${warnings.join('；')}`] : []),
            ].filter(Boolean).join('；')
            throw new Error(reason)
          }
          const removed = Number(payload?.removedOperations) || 0
          const removedPlots = Number(payload?.removedPlots) || 0
          const queueCleared = Number(payload?.queueCleared) || 0
          const plotsText = removedPlots > 0 ? `、${removedPlots} 条出图记录` : ''
          const queueText = queueCleared > 0 ? `，清空 ${queueCleared} 条排队命令` : ''
          // The host returns ok:true even when the output folder is already gone
          // or the workspace "current task" marker could not be cleared; the
          // reasons are in payload.warnings. Never show a plain success banner
          // in that case (audit: deleting a task must not look fully clean when
          // the output files are still on disk).
          const filesKept = deleteFiles === true && payload?.folderDeleted !== true
          const filesText = deleteFiles === true
            ? (payload?.folderDeleted === true
              ? '，输出文件已删除'
              : `；记录已移除，但输出文件未删除${folder ? `（目录：${folder}）` : ''}`)
            : ''
          const filesReason = filesKept && warnings.length === 0
            ? '；原因：输出目录不存在（没有文件需要删除）'
            : ''
          const warningText = warnings.length > 0 ? `；宿主提醒：${warnings.join('；')}` : ''
          setNotice(`${warnings.length > 0 || filesKept ? '⚠ ' : ''}已删除任务「${task}」（移除 ${removed} 条调用记录${plotsText}${queueText}）${filesText}${filesReason}${warningText}`)
          load(true)
          return payload
        } catch (deleteError) {
          setNotice(`删除任务失败：${deleteError?.message || '无法连接插件面板接口'}`)
          return null
        } finally {
          taskDeleteBusy.current = false
          setDeletingTask(null)
        }
      }, [data, load, packaging])

      // A1: roll a snapshot back. `dryRun !== false` only asks the host for the
      // plan + planToken (no file is touched); the confirm bar then calls again
      // with `dryRun:false` AND that token. The host owns the safety checks (the
      // snapshot must live in the current task's backup folder, the target comes
      // from the snapshot metadata, active jobs), so the panel never sends a path.
      const restoreSnapshot = React.useCallback(async (snapshot, dryRun, planToken) => {
        const id = typeof snapshot?.id === 'string' ? snapshot.id : ''
        if (!id) return null
        if (snapshotRestoreBusy.current) return null
        // A restore closes/reopens a drawing and writes into the task folder:
        // it must not race a delete or a rerun (vice versa in both callbacks).
        if (taskDeleteBusy.current) {
          setNotice('正在删除任务，等删除完成后再回滚快照')
          return null
        }
        if (rerunInFlight.current.size > 0) {
          setNotice('有重跑请求进行中，等它完成后再回滚快照')
          return null
        }
        if (data?.activeJob) {
          setNotice('有长任务进行中，等它完成后再回滚快照')
          return null
        }
        if (data?.snapshots?.toolActive === true) {
          setNotice('有工具正在执行，等它结束后再回滚快照')
          return null
        }
        if (packaging) {
          setNotice('正在打包当前任务（会写入 交付/），等它完成后再回滚快照')
          return null
        }
        const endpoint = typeof data?.snapshots?.restoreEndpoint === 'string' && data.snapshots.restoreEndpoint
          ? data.snapshots.restoreEndpoint
          : SNAPSHOT_RESTORE_ENDPOINT
        const applying = dryRun === false
        const token = typeof planToken === 'string' ? planToken.trim() : ''
        if (applying && !token) {
          setNotice('回滚预演已失效：请重新点「回滚」预演后再确认')
          return null
        }
        snapshotRestoreBusy.current = true
        setRestoreFailure(null)
        setRestoringSnapshot(id)
        setRestorePhase(applying ? 'apply' : 'preview')
        let failureCode = null
        try {
          const response = await panelFetch(endpoint, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(applying ? { snapshot: id, dryRun: false, planToken: token } : { snapshot: id, dryRun: true }),
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok === false) {
            failureCode = typeof payload?.code === 'string' ? payload.code : null
            const reason = panelHttpError(response, payload,
              response.status === 404 ? '快照不存在（可能已被清理）' : undefined)
            throw new Error(reason)
          }
          if (applying) {
            const target = typeof payload?.target === 'string' ? payload.target : ''
            const backup = typeof payload?.backup === 'string' ? payload.backup : ''
            const opened = payload?.opened === true
            const warnings = Array.isArray(payload?.warnings)
              ? payload.warnings.map(item => String(item ?? '').trim()).filter(Boolean)
              : []
            setNotice(`${warnings.length > 0 ? '⚠ ' : ''}已回滚快照${target ? `：${target}` : ''}`
              + (backup ? `（回滚前的文件已备份到 ${backup}）` : '')
              + (opened ? '；已在 AutoCAD 中重新打开' : '')
              + (warnings.length > 0 ? `；宿主提醒：${warnings.join('；')}` : ''))
            // Refresh so the new cad_snapshot operation and the restore-before
            // safety copy show up in the timeline / snapshot list.
            load(true)
          }
          return payload
        } catch (restoreError) {
          // A stale/failed preview token must invalidate the open confirm bar:
          // re-clicking 确认回滚 with the same token can only fail again.
          if (failureCode === 'PLAN_TOKEN_STALE' || failureCode === 'PLAN_TOKEN_REQUIRED') {
            setRestoreFailure({ code: failureCode, at: Date.now() })
          }
          setNotice(`${applying ? '回滚失败' : '读取回滚预演失败'}：${restoreError?.message || '无法连接插件面板接口'}`)
          return null
        } finally {
          snapshotRestoreBusy.current = false
          setRestoringSnapshot('')
          setRestorePhase(null)
        }
      }, [data, load, packaging])

      // B1: one round-trip for a deliverable row. `mode === 'preview'` only
      // probes the file (and returns the host's name/size/mtime/pages); a
      // download probes first as well, then triggers a token-carrying <a>
      // download. The probe is what turns a file deleted after the last poll into
      // an inline row error instead of a blank page / silent no-op.
      const probeDeliverable = React.useCallback(async (file, mode) => {
        const id = typeof file?.id === 'string' ? file.id : ''
        if (!id) return null
        if (deliverableBusyRef.current) return null
        const preview = mode === 'preview'
        const expectedTask = data && data.deliverables && typeof data.deliverables.task === 'string'
          ? data.deliverables.task
          : ''
        deliverableBusyRef.current = true
        setDeliverableBusy({ id, mode: preview ? 'preview' : 'download' })
        setDeliverableError(null)
        const expectedWorkspaceToken = data && data.deliverables && typeof data.deliverables.workspaceToken === 'string'
          ? data.deliverables.workspaceToken
          : ''
        try {
          const result = await fetchDeliverableProbe(id, panelFetch, expectedTask, expectedWorkspaceToken)
          if (!result.ok) {
            throw new Error(result.message)
          }
          const payload = result.payload
          if (!preview) {
            const anchor = document.createElement('a')
            anchor.href = deliverableDownloadUrl(id)
            anchor.download = typeof payload?.name === 'string' && payload.name
              ? payload.name
              : (typeof file?.name === 'string' && file.name ? file.name : 'download')
            anchor.rel = 'noreferrer'
            document.body.appendChild(anchor)
            anchor.click()
            anchor.remove()
            setNotice(`已开始下载：${anchor.download}`)
          }
          return payload
        } catch (probeError) {
          setDeliverableError({
            id,
            // Keep the file's mtime so a re-created same-named file can clear a
            // stale "file no longer exists" error on the next refresh.
            mtime: typeof file?.mtime === 'string' ? file.mtime : '',
            message: String(probeError?.message || '读取文件失败'),
          })
          return null
        } finally {
          deliverableBusyRef.current = false
          setDeliverableBusy(null)
        }
      }, [data])

      // B3: package the current task from the panel. The page sends only the task
      // it is showing; the host resolves the DWG sources, runs cad_package with
      // `forceTask` and writes into that task's 交付/. Failures stay in the notice
      // (the tree refresh afterwards shows whatever was actually produced).
      const packageTask = React.useCallback(async () => {
        if (packageBusyRef.current) return null
        const current = data && data.deliverables && typeof data.deliverables === 'object'
          ? data.deliverables
          : null
        const task = current && typeof current.task === 'string' ? current.task : ''
        // One shared predicate for the button state and the click guard, so the two
        // can never disagree. The refs cover a request that starts in the same tick
        // as another panel action (state may lag one render).
        const reason = packageTaskBlockReason(data, {
          activeJob: Boolean(data?.activeJob),
          toolActive: data?.snapshots?.toolActive === true,
          deletingTask: Boolean(deletingTask) || taskDeleteBusy.current,
          rerunning: rerunPendingIds.length > 0,
          restoringSnapshot: Boolean(restoringSnapshot) || snapshotRestoreBusy.current,
          reloading: Boolean(reloading),
          preflighting: preflighting === true || preflightBusyRef.current,
        })
        if (reason) {
          setNotice(reason)
          return null
        }
        const endpoint = current && typeof current.packageEndpoint === 'string' && current.packageEndpoint
          ? current.packageEndpoint
          : PACKAGE_TASK_ENDPOINT
        const workspaceToken = current && typeof current.workspaceToken === 'string' ? current.workspaceToken : ''
        packageBusyRef.current = true
        setPackaging(true)
        setNotice('正在打包当前任务：收集 DWG → 出 PDF → 转换 DWG（/DXF）→ 打 ZIP；PDF 阶段可在上方进度卡片取消。')
        try {
          const result = await requestPackageTask(endpoint, task, workspaceToken, panelFetch)
          if (!result.ok) throw new Error(result.message)
          setNotice(packageResultText(result.payload))
          // Refresh so the new folder/zip appears in the deliverable tree (and the
          // operation shows up in the timeline).
          load(true)
          return result.payload
        } catch (packageError) {
          setNotice(`打包失败：${packageError?.message || '无法连接插件面板接口'}`)
          return null
        } finally {
          packageBusyRef.current = false
          setPackaging(false)
        }
      }, [data, load, deletingTask, rerunPendingIds, restoringSnapshot, reloading])

      // B2: run the 交付体检 checklist. The page sends only the task + workspace
      // token it is showing; the host resolves the drawing (active document) and
      // the task folders, then returns the checklist.
      const runPreflight = React.useCallback(async () => {
        if (preflightBusyRef.current) return null
        const reason = preflightBlockReason(data, {
          activeJob: Boolean(data?.activeJob),
          toolActive: data?.snapshots?.toolActive === true,
          packaging: packaging === true || packageBusyRef.current,
          deletingTask: Boolean(deletingTask) || taskDeleteBusy.current,
          rerunning: rerunPendingIds.length > 0,
          restoringSnapshot: Boolean(restoringSnapshot) || snapshotRestoreBusy.current,
          reloading: Boolean(reloading),
        })
        if (reason) {
          setNotice(reason)
          return null
        }
        const current = data && data.preflight && typeof data.preflight === 'object' ? data.preflight : null
        const task = current && typeof current.task === 'string' ? current.task : ''
        const endpoint = current && typeof current.endpoint === 'string' && current.endpoint
          ? current.endpoint
          : PREFLIGHT_ENDPOINT
        const workspaceToken = current && typeof current.workspaceToken === 'string' ? current.workspaceToken : ''
        preflightBusyRef.current = true
        setPreflighting(true)
        setNotice('正在做交付体检：9 项只读检查（字体 / GB 样式 / 标题栏 / 图幅 / 外部参照 / 交付物 / 快照 / 明细表）…')
        try {
          const result = await requestPreflight(endpoint, task, workspaceToken, panelFetch)
          if (!result.ok) throw new Error(result.message)
          setPreflightResult(result.payload)
          setNotice(preflightResultText(result.payload))
          // Refresh so the host's `preflight.busy` (still true in the last poll)
          // clears and its copy of the checklist lines up with the local one.
          load(true)
          return result.payload
        } catch (preflightError) {
          setNotice(`体检失败：${preflightError?.message || '无法连接插件面板接口'}`)
          return null
        } finally {
          preflightBusyRef.current = false
          setPreflighting(false)
        }
      }, [data, load, packaging, deletingTask, rerunPendingIds, restoringSnapshot, reloading])

      // B2: the "让 AI 修" button copies the host's ready-made prompt. The panel
      // deliberately has no AI dialog (it would fight the conversation for
      // context), so the prompt goes to the clipboard instead.
      const copyPreflightPrompt = React.useCallback(async (fix) => {
        const prompt = fix && typeof fix.prompt === 'string' ? fix.prompt : ''
        if (!prompt) return
        const copied = await copyPromptText(prompt)
        setNotice(copied
          ? '已复制修复提示词：粘贴到对话里让 AI 按提示处理。'
          : '复制失败：浏览器拒绝了剪贴板写入。请在对话里直接说明要修哪一项（例如「体检里字体缺 gbenor.shx」），让 AI 用对应工具修复。')
      }, [])

      // A3: flip the 预演模式 switch. The host is authoritative (it answers with the
      // new value); the notice states the consequence, because this switch changes
      // what every later write call does.
      const toggleDryRun = React.useCallback(async () => {
        if (dryRunBusyRef.current) return
        const slice = dryRunBarState(data)
        if (!slice || !slice.endpoint) {
          setNotice('当前插件版本不支持预演模式：刷新页面或重载插件后再试。')
          return
        }
        const fromHost = dryRunOptimistic === null ? slice.enabled : dryRunOptimistic
        const next = !fromHost
        dryRunBusyRef.current = true
        setDryRunPending(true)
        setDryRunError('')
        try {
          const result = await requestDryRunToggle(slice.endpoint, next, panelFetch)
          if (!result.ok) {
            setDryRunError(result.message)
            return
          }
          setDryRunOptimistic(result.enabled)
          if (dryRunOptimisticTimer.current) window.clearTimeout(dryRunOptimisticTimer.current)
          // Do not let an optimistic value survive an unconfirming host (another
          // tab may have flipped the switch back): fall back to the host's answer.
          dryRunOptimisticTimer.current = window.setTimeout(() => setDryRunOptimistic(null), DRY_RUN_OPTIMISTIC_TTL_MS)
          setNotice(result.enabled
            ? '预演模式已开启：支持 dryRun 的写操作默认只预演、不会落盘；要真正执行请关闭开关或显式传 dryRun:false。'
            : '预演模式已关闭：写操作恢复默认执行。')
          // A failed state-file write still leaves the switch active in memory: say
          // so instead of letting a reload silently turn it off.
          if (result.message) setDryRunError(result.message)
        } catch (dryRunFailure) {
          setDryRunError(`切换预演模式失败：${dryRunFailure?.message || '无法连接插件面板接口'}`)
        } finally {
          dryRunBusyRef.current = false
          setDryRunPending(false)
        }
      }, [data, dryRunOptimistic])

      const reloadPlugin = React.useCallback(async () => {
        setConfirming(false)
        if (confirmTimer.current) window.clearTimeout(confirmTimer.current)
        setReloading(true)
        setError('')
        setNotice('正在重载插件…')
        try {
          const response = await panelFetch(RELOAD_ENDPOINT, { method: 'POST', cache: 'no-store' })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok === false) throw new Error(panelHttpError(response, payload))
          setNotice('插件已重载，正在刷新页面…')
          window.setTimeout(() => {
            try { window.location.reload() } catch { /* 页面刷新被阻止时保留提示，用户可手动刷新 */ }
          }, 1000)
          window.setTimeout(() => {
            setReloading(false)
            setNotice('插件已重载。如果页面没有自动刷新，请按 Ctrl+R 手动刷新。')
          }, 4000)
        } catch (reloadError) {
          setNotice(`重载失败：${reloadError?.message || '未知错误'}`)
          setReloading(false)
        }
      }, [])

      // Two-step confirmation instead of window.confirm(): the desktop shell may
      // disable native dialogs, and a button that silently does nothing is worse
      // than one that asks again.
      const requestReload = React.useCallback(() => {
        if (confirming) {
          if (confirmTimer.current) window.clearTimeout(confirmTimer.current)
          reloadPlugin()
          return
        }
        setConfirming(true)
        if (confirmTimer.current) window.clearTimeout(confirmTimer.current)
        confirmTimer.current = window.setTimeout(() => setConfirming(false), 5000)
      }, [confirming, reloadPlugin])

      return {
        data, error, loading, manual, refreshedAt, flash, reloading, confirming,
        cancelling: cancelPending,
        exporting, diagnosing,
        // C1: operation ids with a rerun request in flight (a list: several may
        // overlap because a busy rerun returns "queued" at once).
        rerunning: rerunPendingIds,
        cancellingCommand,
        // C3 (shallow): prompt copy state + handler (row button fetches via the host).
        copyingPromptId,
        copyOperationPrompt,
        deletingTask, restoringSnapshot, restorePhase, restoreFailure, deliverableBusy, deliverableError,
        packaging, preflighting, preflightResult, dryRun, dryRunPending, dryRunError, toggleDryRun,
        notice, load, requestReload, cancelJob, exportReport, downloadDiagnostics,
        // B5: CadPanel's snapshot-confirm effects call setNotice; without it here the
        // effect threw a ReferenceError instead of closing a stale confirmation.
        setNotice,
        rerunOperation, cancelQueuedCommand, copyOperationPrompt, deleteTask, restoreSnapshot, probeDeliverable,
        packageTask, runPreflight, copyPreflightPrompt,
      }
    }

    function RefreshIcon({ spinning }) {
      return h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: spinning ? 'cadp-spin' : undefined,
      },
      h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.6' }),
      h('path', { d: 'M20 4v7h-7' }))
    }

    function ReloadIcon({ spinning }) {
      return h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: spinning ? 'cadp-spin' : undefined,
      },
      h('path', { d: 'M21 12a9 9 0 1 1-2.6-6.4' }),
      h('path', { d: 'M21 3v6h-6' }))
    }

    function ExportIcon({ spinning }) {
      return h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: spinning ? 'cadp-spin' : undefined,
      },
      h('path', { d: 'M12 3v11' }),
      h('path', { d: 'M7.5 9.5 12 14l4.5-4.5' }),
      h('path', { d: 'M4.5 17.5V19a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-1.5' }))
    }

    function DocGlyph({ size }) {
      const px = typeof size === 'number' ? size : 30
      return h('svg', {
        width: px,
        height: px,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M6 2.5h7l5 5v14H6z' }),
      h('path', { d: 'M13 2.5v5h5' }),
      h('path', { d: 'M8.5 13h7M8.5 16.5h7' }))
    }

    // Glyph for the 最近出图 search field; sits inside the input, so it is
    // decorative and must not take pointer events.
    function SearchIcon() {
      return h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: 'cadp-search-icon',
      },
      h('circle', { cx: 11, cy: 11, r: 6.4 }),
      h('path', { d: 'M16 16l4.6 4.6' }))
    }

    // The card only exists while the host reports an `activeJob`, so every
    // caller may pass `undefined`; the component renders nothing in that case.
    // Elapsed time is computed during render: the panel re-renders on each fast
    // poll anyway, so no extra ticking timer is needed.
    function ActiveJobCard({ job, cancelling, onCancel }) {
      if (!job) return null
      const total = Math.max(0, Number(job.total) || 0)
      const done = Math.max(0, Number(job.done) || 0)
      const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
      const title = ACTIVE_JOB_TITLE[job.kind] || '正在执行长任务'
      // The drawing at hand (`current`) beats the generic label, which in turn
      // beats the raw worker phase string.
      const detail = String(job.current || job.label || job.phase || '')
      const startedText = formatTime(job.startedAt)
      const elapsedText = formatDuration(elapsedSeconds(job.startedAt))
      const cancelPending = Boolean(cancelling) || Boolean(job.cancelRequested)
      const showCounts = typeof job.ok === 'number' || typeof job.failed === 'number'
      const cancelHint = cancelPending
        ? (job.cancelRequested ? CANCEL_REQUESTED_NOTICE : '正在发送取消请求…')
        : '请求取消当前长任务，当前这张图完成后停止'
      const metaItems = []
      if (startedText) metaItems.push(h('span', { key: 'started', className: 'cadp-job-meta-item' }, `开始 ${startedText}`))
      metaItems.push(h('span', { key: 'elapsed', className: 'cadp-job-meta-item' }, `已用 ${elapsedText}`))
      if (showCounts) metaItems.push(h('span', { key: 'counts', className: 'cadp-job-meta-item' }, `成功 ${Number(job.ok) || 0} · 失败 ${Number(job.failed) || 0}`))

      return h('section', { className: 'cadp-job', 'aria-label': '长任务进度' },
        h('div', { className: 'cadp-job-head' },
          h('div', { className: 'cadp-job-title' },
            h('span', { className: 'cadp-job-pulse', 'aria-hidden': 'true' }),
            h('span', { className: 'cadp-job-name', title }, title)),
          h('span', { className: 'cadp-job-count' },
            h('span', null, `${done}/${total}`),
            h('span', { className: 'cadp-job-percent' }, `${percent}%`)),
          h('button', {
            type: 'button',
            className: 'cadp-btn',
            onClick: onCancel,
            disabled: cancelPending,
            title: cancelHint,
          }, cancelPending ? '取消中…' : '取消任务')),
        h('div', {
          className: 'cadp-job-bar',
          role: 'progressbar',
          'aria-label': `${title}进度`,
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': percent,
          'aria-valuetext': `${done}/${total}，${percent}%`,
        },
        h('div', { className: 'cadp-job-fill', style: { width: `${percent}%` } })),
        h('div', { className: 'cadp-job-meta' },
          detail ? h('span', { className: 'cadp-job-detail', title: detail }, detail) : null,
          metaItems))
    }

    // C1: the panel command queue. Renders only while the host reports a running
    // queued command or pending ones — a busy rerun lands here instead of failing
    // with 409. `showRunning` is false while an `activeJob` progress card already
    // describes the running command (a batch-plot rerun), so the same work is not
    // drawn twice. Only the head (position 1) gets an enabled cancel button; the
    // host refuses anything else with `QUEUE_HEAD_ONLY`.
    function CommandQueueSection({ commands, cancelling, showRunning, onCancel }) {
      const queue = commandQueueState({ commands })
      if (!queue || !queue.available) return null
      const running = queue.running && showRunning !== false ? queue.running : null
      const pending = queue.pending
      // A failed queued command stays visible for a few minutes even after the queue
      // drained, so a page refresh does not hide what just went wrong (review M1).
      const recentFailure = queueLastFailure(queue.lastFailure ?? queue.last)
      if (!running && pending.length === 0 && !recentFailure) return null
      const rows = []
      if (running) {
        rows.push(h('div', {
          key: `run:${running.id}`,
          className: 'cadp-queue-row cadp-queue-row-run',
          title: running.queued === true
            ? `正在执行队列里的重跑：${running.tool}${running.summary ? ` · ${running.summary}` : ''}`
            : `正在执行一条当场发起的重跑（不在队列里）：${running.tool}${running.summary ? ` · ${running.summary}` : ''}`,
        },
        h('span', { className: 'cadp-queue-pos cadp-queue-pos-run' }, '执行中'),
        h('span', { className: 'cadp-queue-tool' }, running.tool),
        h('span', { className: 'cadp-queue-summary', title: running.summary ?? '' }, String(running.summary ?? '')),
        running.task ? h('span', { className: 'cadp-queue-task', title: `任务：${running.task}` }, running.task) : null,
        h('span', { className: 'cadp-queue-wait' }, `已用 ${formatWait(running.elapsedMs)}`)))
      }
      pending.forEach((item, index) => {
        // A malformed entry without `position` still gets a stable 1-based number.
        const position = Number(item.position) > 0 ? Number(item.position) : index + 1
        const head = index === 0
        const cancellingThis = cancelling === item.id
        rows.push(h('div', { key: item.id, className: 'cadp-queue-row' },
          h('span', { className: 'cadp-queue-pos cadp-queue-pos-num' }, `#${position}`),
          h('span', { className: 'cadp-queue-tool' }, item.tool),
          h('span', { className: 'cadp-queue-summary', title: typeof item.summary === 'string' ? item.summary : '' }, String(item.summary ?? '')),
          item.task ? h('span', { className: 'cadp-queue-task', title: `任务：${item.task}` }, item.task) : null,
          h('span', { className: 'cadp-queue-wait' }, `等待 ${formatWait(item.waitMs)}`),
          h('button', {
            type: 'button',
            className: 'cadp-btn cadp-queue-cancel',
            onClick: () => onCancel(item),
            disabled: !head || cancellingThis || Boolean(cancelling),
            title: head
              ? '取消这条排队命令（不影响后面的命令）'
              : '只有队首（第 1 位）可以取消；等它前面的命令执行完或先取消队首',
            'aria-label': head ? `取消排队命令 ${item.tool}` : `第 ${position} 位排队命令不可取消（只能取消队首）`,
            'aria-busy': cancellingThis ? 'true' : undefined,
          }, cancellingThis ? '取消中…' : '取消')))
      })
      if (recentFailure) {
        const label = [recentFailure.tool, recentFailure.summary]
          .filter(item => typeof item === 'string' && item.trim())
          .join(' · ')
        rows.push(h('div', {
          key: `failed:${recentFailure.id}`,
          className: 'cadp-queue-row cadp-queue-row-failed',
          role: 'alert',
          title: '最近一次排队命令执行失败；完整记录在操作时间线里',
        },
        h('span', { className: 'cadp-queue-pos cadp-queue-pos-fail' }, '失败'),
        h('span', { className: 'cadp-queue-tool' }, String(recentFailure.tool ?? '')),
        h('span', { className: 'cadp-queue-summary', title: typeof recentFailure.summary === 'string' ? recentFailure.summary : '' }, String(recentFailure.summary ?? '')),
        h('span', { className: 'cadp-queue-error' }, String(recentFailure.error ?? '未知错误'))))
      }
      const countText = pending.length > 0
        ? `${pending.length} 条等待 · 最多 ${queue.limit}`
        : (running ? '执行中' : '最近一次排队失败')
      return h('section', { className: 'cadp-section cadp-queue', 'aria-label': '命令队列' },
        h('div', { className: 'cadp-section-head' },
          h('h2', { className: 'cadp-h2' }, '命令队列'),
          // The count changes as commands start/finish; announce it for screen
          // readers instead of leaving a silently mutating number.
          h('span', { className: 'cadp-count', 'aria-live': 'polite' }, countText)),
        rows,
        h('div', { className: 'cadp-queue-note' },
          'AutoCAD 忙时重跑自动排队，按位次依次执行；只有队首可以取消。正在跑的长任务请用上方进度卡片取消。'))
    }

    // Newer hosts explain why the background thumbnail generation keeps failing
    // (paper space only, AutoCAD not connected, worker timeout) through
    // `drawingThumbStatus`; older hosts only omit the thumbnail, so the card
    // falls back to a timeout-based downgrade instead of lying forever.
    function thumbStatusInfo(status) {
      const source = status && typeof status === 'object' && !Array.isArray(status) ? status : null
      if (!source) return { failed: false, error: '', at: '' }
      const state = String(source.state ?? '').toLowerCase()
      const error = typeof source.error === 'string' ? source.error.trim() : ''
      const at = typeof source.at === 'string' || typeof source.at === 'number' ? source.at : ''
      return {
        // A status object that only carries an error still counts as a failure.
        failed: THUMB_FAILED_STATES.includes(state) || (state === '' && Boolean(error)),
        error,
        at,
      }
    }

    // The host generates one preview of the drawing currently being worked on
    // and refreshes it in the background, so `drawingThumb` can be null on the
    // first poll. The card is rendered regardless and shows a placeholder that
    // the next poll replaces with the image — no extra request from the panel.
    // A failed image retries once (the host may be busy or the cache entry may
    // have been pruned) and then explains the failure, including the most common
    // reasons; an older host never reports the background error, so "生成中"
    // also downgrades to "暂不可用" after a while instead of lying forever.
    function CurrentDrawingCard({ thumb, status, onRetry }) {
      const name = typeof thumb?.name === 'string' ? thumb.name : ''
      const at = typeof thumb?.at === 'string' ? thumb.at : ''
      const statusInfo = thumbStatusInfo(status)
      const baseSrc = drawingThumbUrl(thumb)
      const [broken, setBroken] = React.useState(false)
      const [retry, setRetry] = React.useState(0)
      const [waitedLong, setWaitedLong] = React.useState(false)
      // A new generation (`at`) or drawing gets a fresh attempt; a stale broken
      // flag must not hide a preview that has since been regenerated.
      React.useEffect(() => {
        setBroken(false)
        setRetry(0)
      }, [baseSrc])
      const hasThumb = Boolean(name || at)
      React.useEffect(() => {
        setWaitedLong(false)
        if (hasThumb || statusInfo.failed) return undefined
        // `status.at` marks when the current attempt started: a panel reload
        // must not restart the full wait window from zero.
        const startedAt = typeof statusInfo.at === 'number' ? statusInfo.at : Date.parse(statusInfo.at)
        const elapsed = Number.isNaN(startedAt) ? 0 : Math.max(0, Date.now() - startedAt)
        const timer = window.setTimeout(() => setWaitedLong(true), Math.max(0, THUMB_GENERATING_TIMEOUT_MS - elapsed))
        return () => window.clearTimeout(timer)
      }, [hasThumb, statusInfo.failed, statusInfo.at])
      const retryCurrent = React.useCallback(() => {
        setBroken(false)
        setRetry(current => current + 1)
      }, [])
      // `retry` is part of the query string so the browser cannot serve the same
      // failed response from its cache.
      const src = retry > 0 ? `${baseSrc}${baseSrc.includes('?') ? '&' : '?'}retry=${retry}` : baseSrc
      const showImage = hasThumb && !broken
      const atText = at ? formatTime(at) : ''
      // A missing payload and a failed image are different situations: the host
      // is still generating, the background generation reported an error, or
      // the image itself could not be loaded.
      const placeholder = hasThumb
        ? '缩略图加载失败（可能仅支持模型空间，或 AutoCAD 未连接/图纸未保存）；稍后会自动重试'
        : statusInfo.failed
          ? `缩略图生成失败${statusInfo.error ? `：${statusInfo.error}` : '（仅支持模型空间；AutoCAD 未连接或图纸未保存时也会失败）'}，稍后会自动重试`
          : waitedLong
            ? '缩略图暂时不可用（仅支持模型空间；可能生成失败或 AutoCAD 未连接），稍后会自动重试'
            : '缩略图生成中…'
      const canRetry = broken || (!hasThumb && statusInfo.failed)
      // A background retry needs a fresh poll (the host regenerates the image on
      // its own); a broken <img> just needs the same URL requested again.
      const retryAction = broken || typeof onRetry !== 'function' ? retryCurrent : onRetry
      // A stale preview can stay on screen while its refresh keeps failing;
      // surface the reason instead of silently serving the old image.
      const staleNote = statusInfo.failed && hasThumb && !broken
        ? `缩略图刷新失败${statusInfo.error ? `：${statusInfo.error}` : ''}（当前显示上次成功生成的图）`
        : ''
      return h('section', { className: 'cadp-section cadp-thumb-section', 'aria-label': '当前图纸' },
        h('div', { className: 'cadp-section-head' },
          h('h2', { className: 'cadp-h2' }, '当前图纸'),
          h('span', { className: 'cadp-count' }, hasThumb ? '自动缩略图' : '')),
        h('div', { className: 'cadp-thumb-card' },
          showImage
            ? h('img', {
              className: 'cadp-thumb-img',
              src,
              alt: name || '当前图纸缩略图',
              loading: 'lazy',
              decoding: 'async',
              onError: () => {
                // One automatic retry; then show the error instead of a forever
                // "generating" placeholder.
                if (retry < IMAGE_RETRY_LIMIT) setRetry(current => current + 1)
                else setBroken(true)
              },
            })
            : h('div', {
              className: !hasThumb && statusInfo.failed ? 'cadp-thumb-empty cadp-thumb-empty-warn' : 'cadp-thumb-empty',
              role: 'status',
            },
              h('span', null, placeholder),
              canRetry
                ? h('button', {
                  type: 'button',
                  className: 'cadp-btn',
                  style: { marginTop: 8, padding: '3px 10px', fontSize: 11 },
                  onClick: retryAction,
                }, '重试')
                : null),
          name
            ? h('div', { className: 'cadp-thumb-meta' },
              h('span', { className: 'cadp-thumb-name', title: name }, name),
              atText ? h('span', { className: 'cadp-thumb-at' }, `生成于 ${atText}`) : null)
            : null,
          staleNote ? h('div', { className: 'cadp-thumb-note' }, staleNote) : null))
    }

    function PlotCard({ plot, onOpen, terms }) {
      const meta = plotMeta(plot)
      const image = isImagePlot(plot)
      const pdf = isPdfPlot(plot)
      const [imageBroken, setImageBroken] = React.useState(false)
      const [pdfThumbBroken, setPdfThumbBroken] = React.useState(false)
      // A transient image failure (host busy rendering, sleep/wake, a PDF page
      // render that timed out once) used to leave the card on "文件已删除"
      // forever because the browser does not retry the same <img> src. Retry
      // once with a cache-busting query before showing the failure placeholder.
      const [imageRetry, setImageRetry] = React.useState(0)
      const [pdfThumbRetry, setPdfThumbRetry] = React.useState(0)
      React.useEffect(() => {
        setImageBroken(false)
        setPdfThumbBroken(false)
        setImageRetry(0)
        setPdfThumbRetry(0)
      }, [plot?.id])
      const canPreviewInline = (image && !imageBroken) || (pdf && !pdfThumbBroken)
      const retrySuffix = value => (value > 0 ? `&retry=${value}` : '')
      const failedThumb = imageBroken || pdfThumbBroken
      return h('button', {
        type: 'button',
        className: image ? 'cadp-card' : 'cadp-card cadp-card-doc',
        title: canPreviewInline ? `在面板内查看 ${plot.name}` : `查看 ${plot.name} 的打开方式`,
        'aria-label': `查看 ${plot.name}`,
        onClick: () => onOpen(plot),
      },
      image && !imageBroken
        ? h('img', {
          className: 'cadp-thumb',
          src: `${fileUrl(plot.id)}${retrySuffix(imageRetry)}`,
          alt: plot.name,
          loading: 'lazy',
          onError: () => {
            if (imageRetry < IMAGE_RETRY_LIMIT) setImageRetry(current => current + 1)
            else setImageBroken(true)
          },
        })
        : pdf && !pdfThumbBroken
          ? h('img', {
            className: 'cadp-thumb',
            src: `${pdfPageUrl(plot.id, 1, 480)}${retrySuffix(pdfThumbRetry)}`,
            alt: plot.name,
            loading: 'lazy',
            onError: () => {
              if (pdfThumbRetry < IMAGE_RETRY_LIMIT) setPdfThumbRetry(current => current + 1)
              else setPdfThumbBroken(true)
            },
          })
          : h('div', { className: 'cadp-thumb cadp-thumb-doc' },
            h(DocGlyph, null),
            h('span', null, failedThumb
              ? '预览加载失败（文件可能被移动/删除、位于任务输出目录之外，或渲染超时/被占用）'
              : (KIND_LABEL[plot.kind] || 'PDF'))),
      h('div', { className: 'cadp-card-body' },
        h('div', { className: 'cadp-card-name' }, h(Highlight, { text: plot.name, terms })),
        h('div', { className: 'cadp-card-meta' },
          h('span', null, KIND_LABEL[plot.kind] || '出图'),
          h('span', null, formatTime(plot.at))),
        meta.length > 0 ? h('div', { className: 'cadp-card-extra' }, meta.join(' · ')) : null,
      ))
    }

    // Host-rendered PDF page viewer: one PNG per page from the pdf-preview
    // route, with a pager. Works in the desktop shell (no PDF plugin needed).
    function PdfPageViewer({ plot }) {
      const pages = Math.max(1, Math.trunc(Number(plot?.pages) || 1))
      const [page, setPage] = React.useState(1)
      const [loading, setLoading] = React.useState(true)
      const [failed, setFailed] = React.useState(false)
      React.useEffect(() => {
        setPage(1)
        setLoading(true)
        setFailed(false)
      }, [plot?.id])
      React.useEffect(() => {
        setLoading(true)
        setFailed(false)
      }, [page])
      const go = next => {
        if (next === page) return
        setPage(Math.max(1, Math.min(pages, next)))
      }
      return h('div', { className: 'cadp-pdf' },
        failed
          ? h('div', { className: 'cadp-dialog-note' },
            h(DocGlyph, { size: 34 }),
            h('div', { className: 'cadp-dialog-note-main' }, 'PDF 页面渲染失败（文件可能已被移动/损坏，或位于任务输出目录之外）。'),
            h('div', null, '可以先「下载」到本地再打开。'))
          : h('div', { className: 'cadp-pdf-stage' },
            loading
              ? h('div', { className: 'cadp-pdf-loading' },
                h(RefreshIcon, { spinning: true }),
                h('span', null, `正在渲染第 ${page} 页…`))
              : null,
            h('img', {
              className: 'cadp-pdf-page',
              src: pdfPageUrl(plot, page, 1600),
              alt: `${plot.name} 第 ${page} 页`,
              style: loading ? { visibility: 'hidden' } : undefined,
              onLoad: () => setLoading(false),
              onError: () => { setLoading(false); setFailed(true) },
            })),
        h('div', { className: 'cadp-pdf-pager' },
          pages > 1 ? h('button', { type: 'button', disabled: page <= 1, onClick: () => go(page - 1) }, '‹ 上一页') : null,
          h('span', { className: 'cadp-pdf-pageinfo' }, `第 ${page} / ${pages} 页`),
          pages > 1 ? h('button', { type: 'button', disabled: page >= pages, onClick: () => go(page + 1) }, '下一页 ›') : null))
    }

    function PreviewDialog({ plot, onClose }) {
      const [broken, setBroken] = React.useState(false)
      const plotId = plot?.id ?? ''
      const closeRef = React.useRef(null)
      const dialogRef = React.useRef(null)
      const restoreFocusRef = React.useRef(null)

      React.useEffect(() => { setBroken(false) }, [plotId])

      // Esc closes the dialog, Tab cycles inside it, and closing puts focus
      // back on the card that opened the preview.
      React.useEffect(() => {
        if (!plotId) return undefined
        try { restoreFocusRef.current = document.activeElement } catch { }
        const onKeyDown = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
            return
          }
          if (event.key !== 'Tab') return
          const dialog = dialogRef.current
          if (!dialog) return
          const focusables = Array.from(dialog.querySelectorAll('a[href],button:not([disabled]),[tabindex]:not([tabindex="-1"])'))
            .filter(node => node.offsetParent !== null || node === document.activeElement)
          if (focusables.length === 0) {
            event.preventDefault()
            return
          }
          const first = focusables[0]
          const last = focusables[focusables.length - 1]
          if (!dialog.contains(document.activeElement)) {
            event.preventDefault()
            first.focus()
          } else if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        try { closeRef.current?.focus() } catch { }
        return () => {
          window.removeEventListener('keydown', onKeyDown, true)
          try { restoreFocusRef.current?.focus?.() } catch { }
        }
      }, [plotId, onClose])

      if (!plot) return null
      const image = isImagePlot(plot) && !broken
      const pdf = isPdfPlot(plot)
      const meta = [KIND_LABEL[plot.kind] || '出图', formatTime(plot.at)].concat(plotMeta(plot)).filter(Boolean)
      const noteText = broken
        ? '图片加载失败，文件可能已被移动/删除，或位于任务输出目录之外（面板只预览任务目录内的出图/交付文件）。'
        : '这个文件无法在面板内直接预览。'
      const noteHint = IS_DESKTOP_APP
        ? '用「下载」保存到本地后再打开。'
        : '用「下载」保存，或用「在浏览器中打开」。'

      return h('div', {
        className: 'cadp-overlay',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': `查看 ${plot.name}`,
        onMouseDown: event => { if (event.target === event.currentTarget) onClose() },
      },
      h('div', { className: 'cadp-dialog', ref: dialogRef },
        h('div', { className: 'cadp-dialog-head' },
          h('div', { className: 'cadp-dialog-titles' },
            h('div', { className: 'cadp-dialog-title', title: plot.name }, plot.name),
            h('div', { className: 'cadp-dialog-sub' }, meta.join(' · '))),
          h('button', {
            type: 'button',
            className: 'cadp-close',
            title: '关闭（Esc）',
            'aria-label': '关闭预览',
            onClick: onClose,
            ref: closeRef,
          }, h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true },
            h('path', { d: 'M6 6l12 12M18 6L6 18' })))),
        h('div', { className: 'cadp-dialog-body' },
          image
            ? h('img', {
              className: 'cadp-dialog-img',
              src: fileUrl(plot),
              alt: plot.name,
              onError: () => setBroken(true),
            })
            : pdf
              ? h(PdfPageViewer, { plot })
              : h('div', { className: 'cadp-dialog-note' },
                h(DocGlyph, { size: 34 }),
                h('div', { className: 'cadp-dialog-note-main' }, noteText),
                h('div', null, noteHint))),
        h('div', { className: 'cadp-dialog-foot' },
          h('a', { className: 'cadp-btn cadp-btn-accent', href: `${fileUrl(plot)}&download=1`, download: plot.name }, '下载'),
          IS_DESKTOP_APP ? null : h('a', { className: 'cadp-btn', href: fileUrl(plot), target: '_blank', rel: 'noreferrer' }, '在浏览器中打开'),
          h('button', { type: 'button', className: 'cadp-btn', onClick: onClose }, '关闭'))))
    }

    // A row stays presentational: the rerun callback is passed down from
    // CadPanel, and the button exists only when the host marks the operation
    // replayable and advertises a rerun endpoint. `lockReason` disables every
    // rerun button while the host would refuse it (older host or the queue kill
    // switch); with the queue available the button stays clickable and the host
    // answers "queued" instead of 409.
    function TimelineRow({ operation, rerunning, lockReason, queuedPosition, copyingPrompt, onRerun, onCopyPrompt }) {
      const status = operation.ok ? '成功' : '失败'
      const canRerun = operation.rerunable === true && typeof onRerun === 'function'
      // C3 (shallow): a row can be reproduced in the conversation only when the host
      // kept replay args for it — the same `rerunable` flag the ↻ button uses.
      const canCopyPrompt = operation.rerunable === true && typeof onCopyPrompt === 'function'
      // `rerunning` is a list of operation ids (C1: several requests may overlap).
      const rerunningIds = Array.isArray(rerunning) ? rerunning : []
      const isRerunning = canRerun && rerunningIds.includes(operation.id)
      // Already waiting in the host queue (or running from it): never offer a second
      // enqueue; the cell shows where this replay sits (review M3).
      const queuedAt = Number.isFinite(Number(queuedPosition)) ? Number(queuedPosition) : null
      const isQueued = queuedAt !== null
      const blocked = Boolean(lockReason) || isRerunning || isQueued
      const rerunTitle = isRerunning
        ? '正在重跑…'
        : isQueued
          ? (queuedAt === 0 ? '这条命令已在队列里执行' : `已排队（第 ${queuedAt} 位），等前面的命令执行完`)
          : lockReason || '用上次记录的参数重跑'
      // A2: what the call changed ("图元 ↓2"), kept before the free-text summary
      // so a long summary can never truncate the numbers away.
      const chips = deltaChips(operationDelta(operation))
      return h('div', { className: 'cadp-row', title: `${status} · ${operation.tool} · ${operation.ms} ms` },
        h('span', { className: 'cadp-row-time' }, formatTime(operation.at).split(' ').pop()),
        h('div', { className: 'cadp-row-main' },
          h('span', {
            className: 'cadp-dot',
            role: 'img',
            'aria-label': status,
            style: { background: operation.ok ? 'var(--dsw-alias-state-success-primary,#16a34a)' : 'var(--dsw-alias-state-error-primary,#dc2626)' },
          }),
          h('span', { className: 'cadp-row-tool' }, operation.tool),
          !operation.ok && operation.code ? h('span', { className: 'cadp-row-code', title: `错误码 ${operation.code}；摘要里是失败原因` }, operation.code) : null,
          operation.task ? h('span', { className: 'cadp-row-task', title: `任务：${operation.task}` }, operation.task) : null,
          // A3: the tool itself reported that it only previewed (explicit dryRun or
          // the panel switch). A preview row must never look like a real write.
          operation.dryRun === true ? h('span', {
            className: 'cadp-row-dryrun',
            title: '这次调用只预演、没有落盘（显式 dryRun 或面板的「预演模式」）',
          }, '预演') : null,
          isQueued ? h('span', {
            className: 'cadp-row-queue',
            title: queuedAt === 0 ? '这条命令正在队列里执行' : `等待位次：第 ${queuedAt} 位`,
          }, queuedAt === 0 ? '队列执行中' : `已排队 #${queuedAt}`) : null,
          chips.map(chip => h('span', {
            key: chip.key,
            className: chip.zero ? 'cadp-delta cadp-delta-zero' : 'cadp-delta',
            title: chip.title,
            'aria-label': chip.aria,
          }, chip.label)),
          h('span', { className: 'cadp-row-summary', title: operation.summary }, operation.summary)),
        h('div', { className: 'cadp-row-end' },
          h('span', {
            className: operation.ok ? 'cadp-row-ms' : 'cadp-row-ms cadp-row-ms-bad',
          }, `${operation.ms} ms`),
          // C3 (shallow): copy the same tool + parameters as a paste-ready prompt.
          // The label is deliberately action-free: nothing is executed on click.
          canCopyPrompt ? h('button', {
            type: 'button',
            className: 'cadp-row-copy',
            onClick: () => onCopyPrompt(operation),
            disabled: copyingPrompt === true,
            title: '复制可复现提示词（粘贴到主对话即可重跑这条操作）',
            'aria-label': `复制 ${operation.tool} 的可复现提示词`,
            'aria-busy': copyingPrompt === true ? 'true' : undefined,
          }, h('span', { 'aria-hidden': 'true' }, copyingPrompt === true ? '…' : '⧉')) : null,
          canRerun ? h('button', {
            type: 'button',
            className: 'cadp-row-rerun',
            onClick: () => onRerun(operation),
            disabled: blocked,
            title: rerunTitle,
            'aria-label': isRerunning
              ? `正在重跑 ${operation.tool}`
              : isQueued
                ? `已排队 ${operation.tool}，不会重复入队`
                : `重跑 ${operation.tool}，用上次记录的参数`,
            'aria-busy': isRerunning ? 'true' : undefined,
          }, isRerunning
            ? h(RefreshIcon, { spinning: true })
            : h('span', { 'aria-hidden': 'true' }, '↻')) : null))
    }

    // `actions` is an optional row of buttons under the text; the plots search
    // uses it to offer clearing the query or jumping to the other tasks.
    function EmptyState({ text, actions }) {
      const buttons = Array.isArray(actions) ? actions.filter(Boolean) : []
      return h('div', { className: 'cadp-empty' },
        text,
        buttons.length > 0 ? h('div', { className: 'cadp-empty-actions' }, buttons) : null)
    }

    // A3: the 预演模式 switch. A single row: a real switch (role=switch) + what it
    // covers. When ON it turns into a warning-toned banner, because a forgotten
    // switch means every write silently previews — the page must be loud about it.
    function DryRunBar({ dryRun, pending, error, onToggle }) {
      if (!dryRun) return null
      const enabled = dryRun.enabled === true
      const endpoint = typeof dryRun.endpoint === 'string' ? dryRun.endpoint : ''
      const tools = Array.isArray(dryRun.tools) ? dryRun.tools : []
      const supported = endpoint !== ''
      const busy = pending === true
      // Unknown tool list must not print covers undefined tools: drop the
      // parenthetical entirely when the host did not advertise the tools.
      const covers = tools.length > 0 ? `（覆盖 ${tools.length} 个工具：${tools.join(' / ')}）` : ''
      const hint = enabled
        ? `写操作默认只预演、不落盘${covers}。要真正执行请关闭开关，或在调用里显式传 dryRun:false；cad_draw / cad_edit 等没有 dryRun 的工具不受影响。`
        : `打开后，支持 dryRun 的写操作会默认只预演、不落盘${covers}。`
      const title = supported
        ? hint
        : '当前插件版本不支持预演模式（缺少接口）：刷新页面或重载插件'
      return h('div', {
        className: enabled ? 'cadp-dryrun cadp-dryrun-on' : 'cadp-dryrun',
        role: 'group',
        'aria-label': '预演模式',
      },
        h('button', {
          type: 'button',
          className: 'cadp-dryrun-switch',
          role: 'switch',
          'aria-checked': enabled ? 'true' : 'false',
          'aria-label': '预演模式：写操作默认只预演、不落盘',
          title,
          disabled: busy || !supported,
          onClick: () => { if (typeof onToggle === 'function') onToggle() },
        }),
        h('span', { className: 'cadp-dryrun-label' }, enabled ? '预演模式已开启' : '预演模式'),
        h('span', { className: 'cadp-dryrun-hint', title }, hint),
        busy ? h('span', { className: 'cadp-dryrun-pending' }, '切换中…') : null,
        error ? h('span', { className: 'cadp-dryrun-err', role: 'alert' }, error) : null)
    }

    // C2: environment health bar. `health` is the host's cached aggregate; the bar
    // is a single row until expanded. It auto-expands once when the overall state
    // is an error so the actionable hints are visible without a click (a manual
    // collapse is respected: the user touched it).
    function HealthBar({ health }) {
      const [open, setOpen] = React.useState(false)
      const touched = React.useRef(false)
      const autoOpened = React.useRef(false)
      const rawOverall = health && typeof health.overall === 'string' ? health.overall : 'unknown'
      const overall = ['ok', 'warn', 'error', 'unknown'].includes(rawOverall) ? rawOverall : 'unknown'
      const items = health && Array.isArray(health.items)
        ? health.items.filter(item => item && typeof item.label === 'string')
        : []
      React.useEffect(() => {
        if (touched.current) return
        if (overall === 'error') {
          // Expand once so the actionable hints are visible without a click.
          autoOpened.current = true
          setOpen(true)
        } else if (autoOpened.current) {
          // The problem cleared: fold the details back (unless the user opened
          // them by hand, which sets `touched` and is respected above).
          autoOpened.current = false
          setOpen(false)
        }
      }, [overall])
      if (items.length === 0) return null
      const errors = items.filter(item => item.status === 'error')
      const warns = items.filter(item => item.status === 'warn')
      const probing = Boolean(health && health.refreshing)
      const summary = overall === 'error'
        ? `环境异常：${errors.length || 1} 项需要处理`
        : overall === 'warn'
          ? `环境可用：${warns.length || 1} 项需要注意`
          : overall === 'ok' ? '环境正常，可以开始'
            : probing ? '正在探测环境…' : '环境状态未知（部分检查尚未完成）'
      // Only advertise the probe while the result is still unknown: during the
      // periodic re-probe of a known state the label must not flicker.
      const showRefreshing = probing && overall === 'unknown'
      const toggle = () => {
        touched.current = true
        setOpen(value => !value)
      }
      return h('div', { className: `cadp-health cadp-health-${overall}` },
        h('button', {
          type: 'button',
          className: 'cadp-health-summary',
          onClick: toggle,
          'aria-expanded': open ? 'true' : 'false',
          'aria-controls': 'cadp-health-details',
          title: open ? '收起环境详情' : '展开环境详情（检查项与操作建议）',
        },
        h('span', { className: `cadp-health-dot cadp-health-dot-${overall}`, 'aria-hidden': 'true' }),
        h('span', { className: 'cadp-health-text', 'aria-live': 'polite' }, summary),
        showRefreshing ? h('span', { className: 'cadp-health-refreshing' }, '探测中…') : null,
        h('span', { className: 'cadp-health-chevron', 'aria-hidden': 'true' }, open ? '▴ 收起' : '▾ 详情')),
        open
          ? h('div', { className: 'cadp-health-list', id: 'cadp-health-details', role: 'region', 'aria-label': '环境检查明细' }, items.map(item => {
            const status = typeof item.status === 'string' && HEALTH_STATUS_TEXT[item.status] ? item.status : 'unknown'
            return h('div', { key: item.id || item.label, className: 'cadp-health-item' },
              h('span', { className: `cadp-health-dot cadp-health-dot-${status}`, 'aria-hidden': 'true' }),
              h('div', { className: 'cadp-health-item-body' },
                h('div', { className: 'cadp-health-item-head' },
                  h('span', { className: 'cadp-health-label' }, item.label),
                  h('span', { className: `cadp-health-status cadp-health-status-${status}` },
                    HEALTH_STATUS_TEXT[status] || HEALTH_STATUS_TEXT.unknown)),
                h('div', { className: 'cadp-health-detail' }, String(item.detail ?? '')),
                Array.isArray(item.hints) && item.hints.length > 0
                  ? h('ul', { className: 'cadp-health-hints' },
                    item.hints.map((hint, index) => h('li', { key: index }, String(hint))))
                  : null))
          }))
          : null)
    }

    // D1: call statistics. The host derives `stats` from the same history window
    // (100 records); this component only formats it. The four headline numbers
    // stay visible, the tables/trend expand on demand so the panel stays short.
    function StatsSection({ stats }) {
      const [open, setOpen] = React.useState(false)
      if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return null
      const windowInfo = stats.window && typeof stats.window === 'object' ? stats.window : {}
      const totals = stats.totals && typeof stats.totals === 'object' ? stats.totals : {}
      const records = Number.isFinite(Number(windowInfo.records)) ? Number(windowInfo.records) : 0
      const calls = Number.isFinite(Number(totals.calls)) ? Number(totals.calls) : 0
      const limit = Number.isFinite(Number(windowInfo.limit)) ? Number(windowInfo.limit) : 100
      const days = Number.isFinite(Number(windowInfo.days)) ? Number(windowInfo.days) : 7
      const failed = Number.isFinite(Number(totals.failed)) ? Number(totals.failed) : 0
      const failRate = Number.isFinite(Number(totals.failRate)) ? Number(totals.failRate) : 0
      if (calls === 0) {
        return h('div', { className: 'cadp-section' },
          h('div', { className: 'cadp-section-head' },
            h('div', { className: 'cadp-section-titles' }, h('h2', { className: 'cadp-h2' }, '调用统计'))),
          h(EmptyState, { text: '还没有 CAD 调用记录；调用 cad_* 工具后这里会显示工具失败率、P50/P95 耗时与错误码统计。' }))
      }
      const toolRows = Array.isArray(stats.tools) ? stats.tools.filter(row => row && typeof row.tool === 'string') : []
      const errorRows = Array.isArray(stats.errorCodes) ? stats.errorCodes.filter(row => row && typeof row.code === 'string') : []
      const daily = Array.isArray(stats.daily)
        ? stats.daily.filter(day => day && typeof day.date === 'string' && day.date)
        : []
      const maxCalls = daily.reduce((max, day) => Math.max(max, Number(day.calls) || 0), 0)
      const dayLabel = key => {
        const parts = String(key).split('-')
        return parts.length === 3 ? `${Number(parts[1])}/${Number(parts[2])}` : String(key)
      }
      const toolLabel = name => String(name).replace(/^cad_/, '')
      const dateOnly = value => {
        const text = formatTime(value)
        return text ? text.split(' ')[0] : ''
      }
      const toolsTruncated = stats.toolsTruncated === true
      const rangeText = windowInfo.oldestAt && windowInfo.newestAt
        ? `（数据范围 ${dateOnly(windowInfo.oldestAt)} 至 ${dateOnly(windowInfo.newestAt)}）`
        : ''
      return h('div', { className: 'cadp-section' },
        h('div', { className: 'cadp-section-head' },
          h('div', { className: 'cadp-section-titles' },
            h('h2', { className: 'cadp-h2' }, '调用统计'),
            h('span', { className: 'cadp-count' }, `最近 ${records} 条操作（窗口上限 ${limit} 条）· 最多 ${days} 天`)),
          h('button', {
            type: 'button',
            className: 'cadp-btn',
            onClick: () => setOpen(value => !value),
            'aria-expanded': open ? 'true' : 'false',
            'aria-controls': 'cadp-stats-details',
            title: open ? '收起调用统计详情' : '展开工具失败率、错误码与每日趋势',
          }, open ? '收起详情' : '展开详情')),
        h('div', { className: 'cadp-stats-grid' },
          h('div', { className: 'cadp-stat' },
            h('div', { className: 'cadp-stat-label' }, '调用总数'),
            h('div', { className: 'cadp-stat-value' }, String(calls)),
            h('div', { className: 'cadp-stat-sub' }, `成功 ${Math.max(0, calls - failed)} 次`)),
          h('div', { className: 'cadp-stat' },
            h('div', { className: 'cadp-stat-label' }, '失败率'),
            h('div', { className: `cadp-stat-value${failed > 0 ? ' cadp-stat-value-bad' : ''}` }, formatPercent(failRate)),
            h('div', { className: 'cadp-stat-sub' }, `失败 ${failed} 次`)),
          h('div', { className: 'cadp-stat' },
            h('div', { className: 'cadp-stat-label' }, 'P50 耗时'),
            h('div', { className: 'cadp-stat-value' }, formatMilliseconds(totals.p50)),
            h('div', { className: 'cadp-stat-sub' }, '窗口内有效耗时（中位数）')),
          h('div', { className: 'cadp-stat' },
            h('div', { className: 'cadp-stat-label' }, 'P95 耗时'),
            h('div', { className: 'cadp-stat-value' }, formatMilliseconds(totals.p95)),
            h('div', { className: 'cadp-stat-sub' }, `平均 ${formatMilliseconds(totals.avgMs)}`))),
        open
          ? h('div', { id: 'cadp-stats-details' },
            toolRows.length > 0
              ? h('div', { className: 'cadp-stats-block' },
                h('h3', { className: 'cadp-stats-title' },
                  `按工具${toolsTruncated ? '（按调用数前 12）' : '（按调用数排序）'}`),
                h('div', { className: 'cadp-stats-tablewrap' },
                  h('table', { className: 'cadp-stats-table' },
                    h('thead', null, h('tr', null,
                      h('th', { scope: 'col' }, '工具'), h('th', { scope: 'col', className: 'cadp-stats-num' }, '调用'),
                      h('th', { scope: 'col', className: 'cadp-stats-num' }, '失败率'), h('th', { scope: 'col', className: 'cadp-stats-num' }, 'P50'),
                      h('th', { scope: 'col', className: 'cadp-stats-num' }, 'P95'))),
                    h('tbody', null, toolRows.map(row => {
                      const rowRate = Number(row.failRate) || 0
                      return h('tr', { key: row.tool },
                        h('td', { className: 'cadp-stats-tool', title: row.tool }, toolLabel(row.tool)),
                        h('td', { className: 'cadp-stats-num' }, String(Number(row.calls) || 0)),
                        h('td', { className: `cadp-stats-num${rowRate > 0 ? ' cadp-stats-bad' : ''}` }, formatPercent(rowRate)),
                        h('td', { className: 'cadp-stats-num' }, formatMilliseconds(row.p50)),
                        h('td', { className: 'cadp-stats-num' }, formatMilliseconds(row.p95)))
                    })))))
              : null,
            h('div', { className: 'cadp-stats-block' },
              h('h3', { className: 'cadp-stats-title' }, '错误码 Top'),
              errorRows.length > 0
                ? errorRows.map(row => h('div', { key: row.code, className: 'cadp-error-row' },
                  h('span', { className: 'cadp-error-code' }, row.code),
                  h('span', { className: 'cadp-error-meta' },
                    `${Number(row.count) || 0} 次 · ${Array.isArray(row.tools) ? row.tools.map(toolLabel).join('、') : '—'}`
                    + (row.lastAt ? ` · 最近 ${formatTime(row.lastAt)}` : ''))))
                : h('div', { className: 'cadp-stats-note' }, '窗口内没有失败调用。')),
            h('div', { className: 'cadp-stats-block' },
              h('h3', { className: 'cadp-stats-title' },
                `最近 ${days} 天趋势`,
                h('span', { className: 'cadp-stats-legend' }, '蓝色=调用 · 红色=失败')),
              daily.length > 0
                ? h('div', {
                  className: 'cadp-days',
                  style: { gridTemplateColumns: `repeat(${Math.max(1, daily.length)}, minmax(0, 1fr))` },
                }, daily.map(day => {
                  const dayCalls = Math.max(0, Number(day.calls) || 0)
                  const dayFailed = Math.max(0, Math.min(dayCalls, Number(day.failed) || 0))
                  const heightPx = maxCalls > 0 && dayCalls > 0
                    ? Math.max(3, Math.round((dayCalls / maxCalls) * 60))
                    : 0
                  const failPx = dayCalls > 0 ? Math.round(heightPx * (dayFailed / dayCalls)) : 0
                  const dayText = `${day.date}：调用 ${dayCalls} 次，失败 ${dayFailed} 次`
                  return h('div', {
                    key: day.date,
                    className: 'cadp-day',
                    role: 'img',
                    'aria-label': dayText,
                    title: dayText,
                  },
                  h('div', { className: 'cadp-day-track' },
                    heightPx > 0
                      ? h('div', { className: 'cadp-day-fill', style: { height: `${heightPx}px` } },
                        failPx > 0 ? h('div', { className: 'cadp-day-fail', style: { height: `${failPx}px` } }) : null)
                      : null),
                  h('span', { className: 'cadp-day-label' }, dayLabel(day.date)),
                  h('span', { className: 'cadp-day-count' }, String(dayCalls)),
                  dayFailed > 0
                    ? h('span', { className: 'cadp-day-failed' }, `失败 ${dayFailed}`)
                    : null)
                }))
                : null),
            h('div', { className: 'cadp-stats-note' },
              `统计窗口：面板只保留最近 ${limit} 条操作（时间线展示最近 50 条）${rangeText}；`
              + '统计为「全部任务」口径，不受上方任务筛选影响。'
              + ' P50/P95 为窗口内有效耗时的 nearest-rank 值；'
              + `趋势按本地日期统计最近 ${days} 天，超出最近 ${days} 天的记录仍计入总计/P50/P95，但不计入趋势`
              + `${toolsTruncated ? '；按工具表只显示调用数前 12 个工具' : ''}。`))
          : null)
    }

    // A1: version snapshots of the current task. Presentational on purpose — the
    // host payload decides what is shown (task / count / groups / hint) and
    // CadPanel owns the preview -> confirm -> apply flow. A click on 回滚 only
    // asks the host for a dry-run plan; the file is overwritten only from the
    // confirm bar, so nothing destructive happens on a single click.
    function SnapshotRow({ record, disabledReason, previewing, applying, onPreview }) {
      const savedText = formatTime(record.savedAt)
      const busy = previewing || applying
      return h('div', { className: 'cadp-snap-row' },
        h('span', {
          className: 'cadp-snap-time',
          title: savedText,
          'aria-label': `快照时间 ${savedText || '未知'}`,
        }, savedText.split(' ').pop() || savedText),
        h('div', { className: 'cadp-snap-main' },
          h('span', { className: 'cadp-snap-label' }, record.labelText || record.label || '快照'),
          record.dirty === true
            ? h('span', {
              className: 'cadp-snap-dirty',
              title: '拍快照时图纸有未保存修改；快照只包含磁盘上最后一次保存的版本',
            }, '有未保存修改')
            : null,
          h('span', { className: 'cadp-snap-name', title: record.id }, record.id)),
        h('span', { className: 'cadp-snap-bytes' }, formatBytes(record.bytes)),
        h('button', {
          type: 'button',
          className: 'cadp-snap-restore',
          disabled: busy || Boolean(disabledReason),
          title: previewing ? '正在读取回滚预演…'
            : applying ? '正在回滚…'
              : (disabledReason || '回滚到这份快照（先看预演，再二次确认）'),
          'aria-label': `回滚快照 ${record.id}`,
          'aria-busy': busy ? 'true' : undefined,
          onClick: () => onPreview(record),
        },
        busy ? h(RefreshIcon, { spinning: true }) : null,
        h('span', null, applying ? '回滚中…' : previewing ? '预演中…' : '回滚')))
    }

    function SnapshotGroup({ group, records, rowDisabledReason, previewingId, applyingId, onPreview }) {
      const drawing = typeof group.drawing === 'string' && group.drawing ? group.drawing : '未命名图纸'
      const groupMeta = [
        `${Number(group.count) || records.length} 份`,
        group.latest ? `最新 ${formatTime(group.latest)}` : '',
        formatBytes(group.bytes),
      ].filter(Boolean).join(' · ')
      return h('div', { className: 'cadp-snap' },
        h('div', { className: 'cadp-snap-head' },
          h('span', { className: 'cadp-snap-drawing', title: `图纸：${drawing}` }, `图纸：${drawing}`),
          h('span', { className: 'cadp-snap-meta' }, groupMeta)),
        records.map(record => h(SnapshotRow, {
          key: record.id,
          record,
          // A backup without a usable source path cannot be restored from the
          // panel; say why instead of letting the click fail with a 409.
          disabledReason: record.restorable === false
            ? '该快照没有记录可用的源图纸路径（旧版备份或路径不可用），不能从面板回滚；请让 AI 用 cad_snapshot 指定 target'
            : rowDisabledReason,
          previewing: previewingId === record.id,
          applying: applyingId === record.id,
          onPreview,
        })))
    }

    // The confirmation bar reuses the task-delete vocabulary; it is the only
    // control that actually calls the restore route with dryRun:false (plus the
    // planToken from the preview). It scrolls itself into view and focuses the
    // SAFE action: on a long list the bar can be off-screen, and a destructive
    // confirm must not be the first thing a keyboard user lands on.
    function SnapshotConfirmBar({ plan, lockReason, applying, onConfirm, onCancel }) {
      const barRef = React.useRef(null)
      const cancelRef = React.useRef(null)
      const restoreFocusRef = React.useRef(null)
      React.useEffect(() => {
        try { restoreFocusRef.current = document.activeElement } catch { /* test harness */ }
        try { barRef.current?.scrollIntoView({ block: 'nearest' }) } catch { /* older shells */ }
        try { cancelRef.current?.focus() } catch { /* not focusable */ }
        // Closing the bar (confirmed, cancelled or auto-closed after a refresh)
        // puts keyboard focus back on the control that opened it.
        return () => {
          try { restoreFocusRef.current?.focus?.() } catch { /* element unmounted */ }
        }
      }, [])
      const target = typeof plan.target === 'string' ? plan.target : ''
      const label = typeof plan.labelText === 'string' && plan.labelText
        ? plan.labelText
        : (plan.label ? String(plan.label) : '快照')
      const savedAt = formatTime(plan.savedAt)
      const missingTarget = plan.targetExists === false
      return h('div', { className: 'cadp-task-confirm', role: 'alert', ref: barRef },
        h('span', { className: 'cadp-task-confirm-text' },
          `回滚到「${label}」拍于 ${savedAt || '（时间未知）'} 的快照？`
          + `将用该快照覆盖：${target || '（快照未记录目标路径）'}${missingTarget ? '（目标文件当前不存在，会新建）' : ''}。`
          + '执行前会先把当前文件（若存在）和已打开的该图纸备份到 中间/备份；'
          + '该图纸若在 AutoCAD 中打开会先关闭（未保存的修改会丢失），回滚后在 AutoCAD 中重新打开。'),
        h('button', {
          type: 'button',
          disabled: Boolean(applying),
          onClick: onCancel,
          ref: cancelRef,
        }, '取消'),
        h('button', {
          type: 'button',
          className: 'cadp-danger',
          disabled: Boolean(lockReason) || Boolean(applying),
          title: lockReason || (applying ? '正在回滚…' : '确认后会真正覆盖目标图纸'),
          onClick: onConfirm,
        }, applying ? '回滚中…' : '确认回滚'))
    }

    function SnapshotSection({ snapshots, fallbackTask, activeJob, deletingTask, rerunning, restoringSnapshot, restorePhase, confirmRestore, packaging, onPreview, onConfirm, onCancel }) {
      if (!snapshots || typeof snapshots !== 'object' || Array.isArray(snapshots)) return null
      const task = typeof snapshots.task === 'string' ? snapshots.task : ''
      const hint = typeof snapshots.hint === 'string' ? snapshots.hint : ''
      const records = Array.isArray(snapshots.records)
        ? snapshots.records.filter(record => record && typeof record.id === 'string' && record.id)
        : []
      const groups = Array.isArray(snapshots.groups)
        ? snapshots.groups.filter(group => group && typeof group.key === 'string' && group.key)
        : []
      const count = Number.isFinite(Number(snapshots.count)) ? Number(snapshots.count) : records.length
      // No recorded task: hide on a truly fresh panel, but when the header already
      // shows a workspace task the host's "panel history has no record yet" hint
      // explains why the section is empty instead of vanishing silently.
      if (!task && count === 0 && !fallbackTask) return null
      const byGroup = new Map()
      for (const record of records) {
        const key = typeof record.groupKey === 'string' ? record.groupKey : ''
        if (!byGroup.has(key)) byGroup.set(key, [])
        byGroup.get(key).push(record)
      }
      // Fallback grouping when the host sent records without groups (older/
      // partial payload): keep the rows visible instead of rendering nothing.
      let groupList = groups
      if (groupList.length === 0 && records.length > 0) {
        const fallback = new Map()
        for (const record of records) {
          const key = typeof record.groupKey === 'string' ? record.groupKey : 'g0'
          if (!fallback.has(key)) fallback.set(key, { key, drawing: record.drawing, count: 0, latest: null, bytes: 0 })
          const group = fallback.get(key)
          group.count += 1
          group.bytes += Number(record.bytes) || 0
        }
        groupList = [...fallback.values()]
      }
      const previewingId = restorePhase === 'preview' ? restoringSnapshot : ''
      const applyingId = restorePhase === 'apply' ? restoringSnapshot : ''
      // One reason string for every disabled control; the host refuses these
      // cases too (409/400), the panel just does not offer the click. A request
      // that is already in flight disables the other rows as well (the host
      // allows one restore at a time), while the affected row shows its spinner.
      const requestBusy = Boolean(restoringSnapshot)
      const busyReason = requestBusy ? '快照请求进行中，等它完成' : ''
      // `busy` comes first: while a restore runs the tool window is also active,
      // and "another rollback is running" is the more precise reason.
      const lockReason = activeJob ? '有长任务进行中，暂不能回滚快照'
        : packaging ? '正在打包当前任务，暂不能回滚快照'
          : deletingTask ? '正在删除任务，暂不能回滚快照'
            : rerunning ? '有重跑请求进行中，暂不能回滚快照'
              : snapshots.busy === true ? '另一次快照回滚正在进行，等它完成'
                : snapshots.preflightBusy === true ? '正在做交付体检，暂不能回滚快照'
                  : snapshots.toolActive === true ? '有工具正在执行，暂不能回滚快照' : ''
      const rowDisabledReason = lockReason || busyReason
      const plan = confirmRestore && confirmRestore.plan && typeof confirmRestore.plan === 'object'
        ? confirmRestore.plan
        : null
      const countText = [task ? `任务「${task}」` : '', count > 0 ? `${count} 份` : ''].filter(Boolean).join(' · ')
      // Groups whose records were cut by the payload limit still show a count in
      // the meta line but have no rows; the note below explains how to see them.
      const visibleGroups = groupList.filter(group => (byGroup.get(group.key) ?? []).length > 0)
      const cut = count > records.length
      return h('div', { className: 'cadp-section' },
        h('div', { className: 'cadp-section-head' },
          h('div', { className: 'cadp-section-titles' },
            h('h2', { className: 'cadp-h2' }, '版本快照'),
            countText ? h('span', { className: 'cadp-count', 'aria-live': 'polite' }, countText) : null)),
        plan ? h(SnapshotConfirmBar, {
          // Re-key on the plan token: a new preview must remount the bar so its
          // scroll-into-view/focus effect runs again.
          key: typeof plan.planToken === 'string' && plan.planToken ? plan.planToken : 'plan',
          plan,
          lockReason,
          applying: Boolean(applyingId),
          onConfirm,
          onCancel,
        }) : null,
        count === 0
          ? h(EmptyState, { text: hint || '当前任务还没有快照。' })
          : h(React.Fragment, null,
            // A truncation note comes from `cut` below; rendering the host hint
            // too would show the same message twice.
            hint && !cut ? h('div', { className: 'cadp-snap-note' }, hint) : null,
            visibleGroups.length === 0
              ? h('div', { className: 'cadp-snap-note' }, cut
                ? `快照较多，面板只展开最近 ${records.length} 份；更早的用 cad_snapshot {action:"list"} 查看。`
                : '没有可显示的快照记录。')
              : visibleGroups.map(group => h(SnapshotGroup, {
                key: group.key,
                group,
                records: byGroup.get(group.key) ?? [],
                rowDisabledReason,
                previewingId,
                applyingId,
                onPreview,
              })),
            cut && visibleGroups.length > 0
              ? h('div', { className: 'cadp-snap-note' }, `快照较多，只展开最近 ${records.length} 份；更早的用 cad_snapshot {action:"list"} 查看。`)
              : null))
    }

    // B1: current-task deliverables (交付/) plus process files (中间/, folded by
    // default). Presentational on purpose: the host payload decides what is
    // listed (task/count/hint/truncation) and CadPanel owns the probe/preview flow.
    function deliverableBadge(file) {
      const kind = deliverableKindValue(file)
      return h('span', {
        className: `cadp-dl-badge cadp-dl-badge-${kind}`,
        'aria-hidden': 'true',
        title: kind === 'manifest' ? '交付清单（manifest）' : deliverableBadgeText(file),
      }, deliverableBadgeText(file))
    }

    function DeliverableRow({ file, busy, error, onPreview, onDownload }) {
      const name = typeof file?.name === 'string' && file.name ? file.name : '未命名文件'
      const dir = typeof file?.dir === 'string' ? file.dir : ''
      const label = dir ? `${dir}/${name}` : name
      const meta = deliverableMeta(file)
      const manifest = file?.manifest === true || file?.kind === 'manifest'
      // The manifest is text/JSON, never a drawing: even a malformed payload
      // must not turn it into a PDF/image preview target.
      const previewable = !manifest && (file?.preview === 'pdf' || file?.preview === 'image')
      const isBusy = Boolean(busy) && busy.id === file.id
      const busyMode = isBusy ? busy.mode : ''
      // The clicked row's buttons stay focusable while its own probe is in flight
      // (a disabled focused button loses focus, so the preview dialog would restore
      // focus to <body> instead of the row). deliverableBusyRef blocks re-entry;
      // the other rows are disabled to prevent a second request.
      const otherBusy = Boolean(busy) && !isBusy
      return h('div', { className: error ? 'cadp-dl-row cadp-dl-row-error' : 'cadp-dl-row' },
        deliverableBadge(file),
        h('div', { className: 'cadp-dl-main' },
          h('span', { className: 'cadp-dl-name', title: name }, name),
          meta.length > 0 ? h('div', { className: 'cadp-dl-meta' }, meta.join(' · ')) : null,
          error ? h('div', { className: 'cadp-dl-error', role: 'alert' }, error) : null),
        h('div', { className: 'cadp-dl-actions' },
          previewable
            ? h('button', {
              type: 'button',
              className: 'cadp-dl-btn',
              disabled: otherBusy,
              title: file.preview === 'pdf' ? '在面板内预览 PDF（服务端逐页渲染）' : '在面板内预览图片',
              'aria-label': `预览 ${label}`,
              'aria-busy': isBusy && busyMode === 'preview' ? 'true' : undefined,
              onClick: () => onPreview(file),
            }, isBusy && busyMode === 'preview' ? '读取中…' : '预览')
            : null,
          h('button', {
            type: 'button',
            className: 'cadp-dl-btn',
            disabled: otherBusy,
            title: '下载到本地（保留原文件名）',
            'aria-label': `下载 ${label}`,
            'aria-busy': isBusy && busyMode === 'download' ? 'true' : undefined,
            onClick: () => onDownload(file),
          }, isBusy && busyMode === 'download' ? '下载中…' : '下载')))
    }

    function DeliverableGroup({ group, busy, error, onPreview, onDownload, folderBase }) {
      const dir = typeof group?.dir === 'string' ? group.dir : ''
      const files = Array.isArray(group?.files) ? group.files : []
      const errorId = error && typeof error.id === 'string' ? error.id : ''
      const base = folderBase === '中间' ? '中间' : '交付'
      return h('div', { className: 'cadp-dl-group' },
        h('div', { className: 'cadp-dl-group-head' },
          h('span', {
            className: dir ? 'cadp-dl-folder' : 'cadp-dl-folder cadp-dl-folder-root',
            title: dir ? `${base}/${dir}/` : `${base}/ 根目录`,
          }, dir ? `${dir}/` : `${base}/`)),
        files.map(file => h(DeliverableRow, {
          key: file.id,
          file,
          busy,
          error: errorId && errorId === file.id ? error.message : '',
          onPreview,
          onDownload,
        })))
    }

    // `Number(null) === 0` would turn a missing host field into a real zero and
    // hide a non-empty tree behind the empty state; only real numbers count.
    function deliverableCount(value, fallback) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
    }

    function DeliverablesSection({ deliverables, fallbackTask, busy, error, packaging, activeJob, packageLockReason, onPreview, onDownload, onPackage }) {
      // 中间/ is folded by default: it holds process files, while the thing the
      // user hands over is 交付/ (and backups live in the snapshot section). The
      // host advertises the default (`testHiddenByDefault`); an older host field
      // is treated as folded. The initializer covers a mount that already has the
      // payload; the effect covers the real panel, where the first render has no
      // data yet and the payload arrives a moment later. The user's manual toggle
      // is never overwritten afterwards (the ref latches on the first payload).
      const [showTest, setShowTest] = React.useState(deliverables && typeof deliverables === 'object'
        ? deliverables.testHiddenByDefault === false
        : false)
      const hostDefaultApplied = React.useRef(Boolean(deliverables && typeof deliverables === 'object'))
      React.useEffect(() => {
        if (hostDefaultApplied.current) return
        if (!deliverables || typeof deliverables !== 'object') return
        hostDefaultApplied.current = true
        if (deliverables.testHiddenByDefault === false) setShowTest(true)
      }, [deliverables])
      if (!deliverables || typeof deliverables !== 'object' || Array.isArray(deliverables)) return null
      const task = typeof deliverables.task === 'string' ? deliverables.task : ''
      const hint = typeof deliverables.hint === 'string' ? deliverables.hint : ''
      const files = Array.isArray(deliverables.files)
        ? deliverables.files.filter(file => file && typeof file.id === 'string' && file.id)
        : []
      const testFiles = Array.isArray(deliverables.testFiles)
        ? deliverables.testFiles.filter(file => file && typeof file.id === 'string' && file.id)
        : []
      // `count` is the legacy count of listed rows (manifest included). The
      // header/count decision uses deliverableCount when the C3 host provides it,
      // so delivery.json shows up without inflating the deliverable total.
      const count = deliverableCount(deliverables.count, files.length)
      const inferredManifestCount = files.filter(file => file.manifest === true || file.kind === 'manifest').length
      const manifestCount = deliverableCount(deliverables.manifestCount, inferredManifestCount)
      const deliverableFileCount = deliverableCount(
        deliverables.deliverableCount,
        Math.max(0, files.length - inferredManifestCount),
      )
      const testCount = deliverableCount(deliverables.testCount, testFiles.length)
      const totalBytes = deliverableCount(deliverables.deliverableBytes, deliverableCount(deliverables.totalBytes, 0))
      const testTotalBytes = deliverableCount(deliverables.testTotalBytes, 0)
      const truncated = deliverables.truncated === true
      const testTruncated = deliverables.testTruncated === true
      // No recorded task: hide on a truly fresh panel, but when the header already
      // shows a workspace task the host hint explains why the section is empty.
      if (!task && count === 0 && testCount === 0 && !fallbackTask) return null
      const groups = groupDeliverableFiles(files)
      const testGroups = groupDeliverableFiles(testFiles)
      const countText = [
        task ? `任务「${task}」` : '',
        deliverableFileCount > 0 ? `${deliverableFileCount} 个` : '',
        manifestCount > 0 ? `${manifestCount} 个清单` : '',
        totalBytes > 0 ? formatBytes(totalBytes) : '',
        truncated ? '已截断' : '',
      ].filter(Boolean).join(' · ')
      const empty = count === 0 && testCount === 0
      const testLabel = `中间文件 ${testCount} 个${testTotalBytes > 0 ? ` · ${formatBytes(testTotalBytes)}` : ''}${testTruncated ? ' · 已截断' : ''}`
      // B3: the package button. The host advertises the route and how many
      // top-level 交付/*.dwg will be packaged; with none it falls back to the
      // saved active drawing, which the title/empty hint says explicitly.
      const packageSources = Array.isArray(deliverables.packageSources)
        ? deliverables.packageSources.filter(item => typeof item === 'string' && item)
        : []
      const packageSourceCount = deliverableCount(deliverables.packageSourceCount, packageSources.length)
      const packageSourcesTruncated = deliverables.packageSourcesTruncated === true
      const packageEndpoint = typeof deliverables.packageEndpoint === 'string' ? deliverables.packageEndpoint : ''
      const packageFallback = deliverables.packageFallback === 'active-drawing'
      const packageLocked = packaging === true || Boolean(packageLockReason)
      const canPackage = Boolean(task) && Boolean(packageEndpoint)
      const packageDwgVersionText = deliverables.packageDwgVersion === 'native'
        ? 'DWG'
        : `DWG ${deliverables.packageDwgVersion ?? '2013'}`
      const showActiveDrawingTitle = packageFallback || (packageSourceCount === 0 && !packageSourcesTruncated)
      const packageTitle = !canPackage
        ? '没有可打包的当前任务'
        : packaging
          ? '正在打包…（PDF 阶段可在上方进度卡片取消）'
          : packageLockReason
            ? packageLockReason
            : packageSourcesTruncated
              ? `交付/ 根目录的 DWG 超过 ${deliverables.packageSourceLimit ?? 500} 张，一键打包会提示分批`
              : showActiveDrawingTitle
                ? `交付/ 根目录没有 DWG：将打包 AutoCAD 当前已保存的图纸（PDF + ${packageDwgVersionText} + ZIP）`
                : `把 交付/ 根目录下的 ${packageSourceCount} 张 DWG 打成交付包（PDF + ${packageDwgVersionText} + ZIP）`
      return h('div', { className: 'cadp-section' },
        h('div', { className: 'cadp-section-head' },
          h('div', { className: 'cadp-section-titles' },
            h('h2', { className: 'cadp-h2' }, '交付文件'),
            countText ? h('span', { className: 'cadp-count', 'aria-live': 'polite' }, countText) : null),
          canPackage
            ? h('div', { className: 'cadp-dl-head-actions' },
              h('button', {
                type: 'button',
                className: 'cadp-btn cadp-btn-accent',
                disabled: packageLocked,
                title: packageTitle,
                'aria-label': `打包当前任务「${task}」的交付物`,
                'aria-busy': packaging === true ? 'true' : undefined,
                onClick: onPackage,
              },
              packaging === true ? h(RefreshIcon, { spinning: true }) : null,
              h('span', null, packaging === true ? '打包中…' : '打包交付')))
            : null),
        empty
          ? h(EmptyState, { text: hint || '当前任务还没有交付文件。' })
          : h(React.Fragment, null,
            // On truncation the host hint is the "more files exist" note; the
            // header already says 已截断, so it is still worth showing once.
            hint ? h('div', { className: 'cadp-dl-note' }, hint) : null,
            count > 0 && groups.length > 0
              ? h('div', { className: 'cadp-dl' }, groups.map(group => h(DeliverableGroup, {
                // A real folder cannot contain ":" on Windows, so "dir::root" can
                // never collide with a user-created folder named "__root__".
                key: group.dir ? `dir:${group.dir}` : 'dir::root',
                group,
                busy,
                error,
                folderBase: '交付',
                onPreview,
                onDownload,
              })))
              : null),
        testCount > 0
          ? h(React.Fragment, null,
            h('button', {
              type: 'button',
              className: 'cadp-dl-toggle',
              onClick: () => setShowTest(value => !value),
              'aria-expanded': showTest ? 'true' : 'false',
              'aria-controls': 'cadp-dl-test-files',
              title: showTest
                ? '收起中间文件'
                : '展开 中间/ 里的过程文件（预览 PNG、出图中间文件、临时副本等）；快照备份见上方「版本快照」',
            }, showTest
              ? `▾ 收起 ${testLabel}`
              : `▸ 展开 ${testLabel}（过程产物，默认折叠）`),
            showTest
              ? h('div', { className: 'cadp-dl', id: 'cadp-dl-test-files' }, testGroups.map(group => h(DeliverableGroup, {
                key: group.dir ? `tdir:${group.dir}` : 'tdir::root',
                group,
                busy,
                error,
                folderBase: '中间',
                onPreview,
                onDownload,
              })))
              : null)
          : null)
    }

    /**
     * B2: 交付体检 checklist. The host owns every status; this component only
     * renders the nine rows, the verdict banner, the live progress of a running
     * check and the "让 AI 修" copy button (the panel has no AI dialog).
     */
    function PreflightSection({ preflight, result, running, progress, lockReason, onRun, onCopy }) {
      // Hooks must run on every render: the two early `return null` paths below
      // hide the section when the payload has no preflight slice or no task and
      // no rows, and React counts hooks before those returns. Keeping the ref
      // and effect here (above every return) prevents the live "React error
      // #300 / Rendered fewer hooks than expected" when that state changes.
      const progressRef = React.useRef(null)
      // The button disables itself while running, so it loses focus; move focus to
      // the progress region instead of dropping the keyboard user on <body>.
      React.useEffect(() => {
        if (!running) return
        try { progressRef.current?.focus?.() } catch { /* older shells */ }
      }, [running])
      if (!preflight || typeof preflight !== 'object' || Array.isArray(preflight)) return null
      const task = typeof preflight.task === 'string' ? preflight.task : ''
      const items = result && Array.isArray(result.items)
        ? result.items.filter(item => item && typeof item.id === 'string' && typeof item.label === 'string')
        : []
      // A fresh panel with neither a task nor a checklist hides the block; a
      // recorded task shows it with a disabled button and the reason.
      if (!task && items.length === 0) return null
      const endpointMissing = typeof preflight.endpoint !== 'string' || !preflight.endpoint
      const total = Number.isFinite(Number(preflight.total)) && Number(preflight.total) > 0
        ? Number(preflight.total)
        : 9
      // Counts come from the rows that are actually rendered, never from a summary
      // whose numbers could disagree with them (review L10).
      const counts = { ok: 0, warn: 0, fail: 0, unknown: 0 }
      for (const item of items) counts[preflightStatusOf(item.status)] += 1
      const summaryVerdict = preflightVerdictOf(result?.summary).verdict
      const verdict = items.length > 0
        ? (counts.unknown > 0 ? 'unknown' : counts.fail > 0 ? 'blocked' : counts.warn > 0 ? 'review' : 'ready')
        : summaryVerdict
      const runningTotal = progress && Number.isFinite(Number(progress.total)) && Number(progress.total) > 0
        ? Number(progress.total)
        : total
      const runningDone = progress && Number.isFinite(Number(progress.done)) ? Math.max(0, Number(progress.done)) : 0
      // One convention for the header, the line and the bar: `done` checks have
      // finished, the current one is number done+1 (review L1).
      const currentIndex = Math.min(runningDone + 1, runningTotal)
      const progressText = `正在检查：${(progress && progress.stepLabel) || '准备中'}（第 ${currentIndex} 项 / 共 ${runningTotal} 项）`
      const headCount = running
        ? `已检查 ${Math.min(runningDone, runningTotal)}/${runningTotal}`
        : items.length > 0
          ? `${items.length} 项 · 通过 ${counts.ok} · 建议 ${counts.warn} · 阻断 ${counts.fail}`
            + `${counts.unknown > 0 ? ` · 未查 ${counts.unknown}` : ''}`
          : `${total} 项只读检查`
      const buttonTitle = endpointMissing
        ? '当前插件版本不支持交付体检（缺少 preflight 接口）：刷新页面或重载插件'
        : running
          ? '正在体检…'
          : lockReason || `对当前图纸跑 ${total} 项只读检查（不会修改图纸）`
      const buttonLabel = running ? '体检中…' : '开始体检'
      const percent = Math.min(100, Math.round((Math.min(runningDone, runningTotal) / runningTotal) * 100))
      return h('div', { className: 'cadp-section' },
        h('div', { className: 'cadp-section-head' },
          h('div', { className: 'cadp-section-titles' },
            h('h2', { className: 'cadp-h2' }, '交付体检'),
            // Only the progress region is live: two live regions announcing two
            // numbers for the same block is noise for a screen reader (review L2).
            h('span', { className: 'cadp-count' }, headCount)),
          h('div', { className: 'cadp-dl-head-actions' },
            h('button', {
              type: 'button',
              className: 'cadp-btn cadp-btn-accent',
              disabled: running || Boolean(lockReason) || endpointMissing,
              title: buttonTitle,
              'aria-label': running ? '正在做交付体检' : '对当前图纸做交付体检',
              'aria-busy': running ? 'true' : undefined,
              onClick: onRun,
            },
            running ? h(RefreshIcon, { spinning: true }) : null,
            h('span', null, buttonLabel)))),
        running
          ? h('div', {
            className: 'cadp-pf-progress',
            role: 'status',
            'aria-live': 'polite',
            tabIndex: -1,
            ref: progressRef,
          },
          h('span', { className: 'cadp-pf-progress-text' }, progressText),
          h('div', { className: 'cadp-pf-bar', 'aria-hidden': 'true' },
            h('div', { className: 'cadp-pf-bar-fill', style: { width: `${percent}%` } })))
          : null,
        items.length === 0
          ? h('div', { className: 'cadp-pf-note' },
            lockReason || '交付前跑一遍只读体检：当前图纸本身与它的字体、GB 图层/样式、标题栏图名、图幅/打印样式、外部参照，'
              + '加上本任务的交付产物、版本快照与明细表。检查不会修改图纸，通常 3–30 秒。')
          : h(React.Fragment, null,
            // A blocked button whose reason only lives in `title` is unreachable by
            // keyboard/SR: repeat the reason in the body when rows are shown.
            lockReason ? h('div', { className: 'cadp-pf-note', role: 'status' }, lockReason) : null,
            h('div', { className: `cadp-pf-summary cadp-pf-summary-${verdict}`, role: 'status' },
              h('span', {
                className: `cadp-pf-dot cadp-pf-dot-${verdict === 'unknown' ? 'unknown' : verdict === 'blocked' ? 'fail' : verdict === 'review' ? 'warn' : 'ok'}`,
                'aria-hidden': 'true',
              }),
              h('span', null, `${PREFLIGHT_VERDICT_TEXT[verdict]}：${items.length} 项中 ${counts.ok} 通过`
                + `${counts.warn > 0 ? ` · ${counts.warn} 条建议` : ''}${counts.fail > 0 ? ` · ${counts.fail} 项阻断` : ''}`
                + `${counts.unknown > 0 ? ` · ${counts.unknown} 项未查` : ''}`),
              result && result.at ? h('span', { className: 'cadp-pf-meta' }, formatTime(result.at)) : null),
            h('div', { className: 'cadp-pf-list' }, items.map(item => {
              const status = preflightStatusOf(item.status)
              const hints = Array.isArray(item.hints)
                ? item.hints.filter(hint => typeof hint === 'string' && hint)
                : []
              const fix = item.fix && typeof item.fix.prompt === 'string' && item.fix.prompt ? item.fix : null
              const ms = Number(item.ms)
              return h('div', { key: item.id, className: 'cadp-pf-item' },
                h('span', { className: `cadp-pf-dot cadp-pf-dot-${status}`, 'aria-hidden': 'true' }),
                h('div', { className: 'cadp-pf-body' },
                  h('div', { className: 'cadp-pf-head' },
                    h('span', { className: 'cadp-pf-label' }, item.label),
                    h('span', { className: `cadp-pf-chip cadp-pf-chip-${status}` }, PREFLIGHT_STATUS_TEXT[status]),
                    typeof item.tool === 'string' && item.tool ? h('span', { className: 'cadp-pf-tool' }, item.tool) : null,
                    Number.isFinite(ms) && ms > 0 ? h('span', { className: 'cadp-pf-ms' }, formatMilliseconds(ms)) : null),
                  h('div', { className: 'cadp-pf-detail' }, String(item.detail ?? '')),
                  hints.length > 0
                    ? h('ul', { className: 'cadp-pf-hints' }, hints.map((hint, index) => h('li', { key: index }, hint)))
                    : null),
                fix
                  ? h('div', { className: 'cadp-pf-actions' },
                    h('button', {
                      type: 'button',
                      className: 'cadp-pf-fix',
                      title: '复制修复提示词，粘贴到对话里让 AI 处理',
                      'aria-label': `复制「${item.label}」的修复提示词`,
                      onClick: () => onCopy(fix),
                    }, fix.label || '让 AI 修'))
                  : null)
            }))))
    }

    // ------------------------------------------------ B5 panel page states
    // The panel used to render every section unconditionally: before the first
    // payload arrived it showed three empty boxes pinned to "还没有…", and a
    // brand-new install (or one whose last task had just been removed) showed the
    // same mostly-blank page with no way to learn what to do next. The page-level
    // state machine below picks between a skeleton, an onboarding guide and the
    // normal page; each section keeps its own finer-grained EmptyState for the
    // "task exists, this block is empty" case.
    const PANEL_GUIDE_STEPS = [
      { key: 'connect', label: '连接 AutoCAD', command: 'cad_connect {start:true}', copyLabel: '复制' },
      { key: 'workspace', label: '建一个任务', command: 'cad_workspace begin', copyLabel: '复制' },
      { key: 'draw', label: '直接说要画什么', example: 'A3 图框 + 标题栏，画一个 m2 z20 齿轮', copyLabel: '复制示例' },
    ]

    // The exact text a guide button writes to the clipboard: a step with a command
    // copies the command, the "直接说要画什么" step copies its example prompt.
    function panelGuideCopyText(step) {
      if (!step || typeof step !== 'object') return ''
      if (typeof step.command === 'string' && step.command) return step.command
      if (typeof step.example === 'string' && step.example) return step.example
      return ''
    }

    /**
     * Decide the page-level state. `skeleton` only before the very first payload
     * (data === null while the initial read is in flight); an error without data
     * keeps the normal page so its error banner and retry button stay reachable.
     * `guide` requires a loaded payload, no current task and no record at all —
     * "删光全部任务" therefore lands on the guide only when the history is really
     * empty (records without a task are still records and keep the normal page).
     */
    function panelPageState(data, loading, plots, operations) {
      if (data === null || data === undefined) return loading === true ? 'skeleton' : 'ready'
      const currentTask = typeof data.currentTask === 'string' ? data.currentTask.trim() : ''
      const plotCount = Array.isArray(plots) ? plots.length : 0
      const operationCount = Array.isArray(operations) ? operations.length : 0
      return !currentTask && plotCount === 0 && operationCount === 0 ? 'guide' : 'ready'
    }

    // The brand mark is shared by the normal header and the reduced headers, so the
    // skeleton/guide still look like the CAD panel instead of a different page.
    function PanelBrandIcon() {
      return h('svg', {
        width: 21, height: 21, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('rect', { x: 2.8, y: 4.8, width: 18.4, height: 14.4, rx: 2 }),
      h('path', { d: 'M7 15.5v-7h3.1l2.2 2.7 2.2-2.7H18v7M7 11.6h3.1M13.9 11.6H18' }))
    }

    // Reduced header of the page-level states: brand + subtitle. No action row —
    // the skeleton has nothing to act on and the guide carries its own refresh
    // button inside the card.
    function PanelReducedHead({ sub }) {
      return h('div', { className: 'cadp-head' },
        h('div', { className: 'cadp-brand' },
          h('div', { className: 'cadp-brand-icon' }, h(PanelBrandIcon)),
          h('div', { style: { minWidth: 0 } },
            h('h1', { className: 'cadp-title' }, 'CAD 出图面板'),
            h('div', { className: 'cadp-sub' }, sub))))
    }

    function PanelSkeleton() {
      return h(React.Fragment, null,
        h('style', { key: 'cadp-style' }, PANEL_CSS),
        h('div', { className: 'cadp-root' },
          h('div', { className: 'cadp-wrap' },
            h(PanelReducedHead, { sub: 'dsh-auto-cad · 首次读取中' }),
            h('div', { className: 'cadp-skeleton', role: 'status', 'aria-live': 'polite' },
              h('div', { className: 'cadp-skeleton-note' },
                h('span', { className: 'cadp-skeleton-dot', 'aria-hidden': 'true' }),
                h('span', null, '正在读取面板数据…')),
              h('div', { className: 'cadp-skeleton-bar cadp-skeleton-bar-wide', 'aria-hidden': 'true' }),
              h('div', { className: 'cadp-skeleton-bar cadp-skeleton-bar-mid', 'aria-hidden': 'true' }),
              h('div', { className: 'cadp-skeleton-bar cadp-skeleton-bar-short', 'aria-hidden': 'true' })))))
    }

    // Notice/error banners shared by the normal page and the guide page: the guide
    // replaces every section, but a "task deleted with warnings" notice or a failed
    // /panel poll must not vanish with them (and the error must stay retryable).
    function PanelNoticeBanners({ notice, noticeIsWarning, error }) {
      return h(React.Fragment, null,
        notice ? h('div', {
          className: noticeIsWarning ? 'cadp-banner cadp-banner-warn' : 'cadp-banner',
          role: 'status',
          'aria-live': 'polite',
        },
        h('span', {
          className: 'cadp-dot',
          style: {
            background: noticeIsWarning
              ? 'var(--dsw-alias-state-warning-primary,#b45309)'
              : 'var(--dsw-alias-state-business-primary,#2563eb)',
            marginTop: '5px',
          },
        }),
        h('span', null, notice)) : null,
        error ? h('div', { className: 'cadp-banner cadp-banner-error', role: 'alert' },
          h('span', null, `面板数据读取失败：${error}。可点「刷新」重试；如果一直失败，确认插件已启用并刷新页面。`)) : null)
    }

    // Onboarding guide for a panel with no task and no record. The panel has no
    // tool-call channel, so each button only copies text (paste into the chat);
    // the live /panel polling switches back to the normal page on the first cad_*
    // call without a manual refresh.
    function PanelGuide({ copiedKey, copyError, notice, noticeIsWarning, error, onCopy, onRefresh, refreshing }) {
      return h(React.Fragment, null,
        h('style', { key: 'cadp-style' }, PANEL_CSS),
        h('div', { className: 'cadp-root' },
          h('div', { className: 'cadp-wrap' },
            h(PanelReducedHead, { sub: '还没有记录 · 从这里开始' }),
            h(PanelNoticeBanners, { notice, noticeIsWarning, error }),
            h('div', { className: 'cadp-guide', role: 'region', 'aria-label': '开始使用 CAD 面板' },
              h('div', { className: 'cadp-guide-head' },
                h('h2', { className: 'cadp-guide-title' }, '还没有开始画图'),
                h('button', {
                  type: 'button',
                  className: 'cadp-btn',
                  onClick: () => { if (typeof onRefresh === 'function') onRefresh() },
                  disabled: refreshing === true,
                  title: '重新读取面板数据',
                }, h(RefreshIcon, { spinning: refreshing === true }), h('span', null, refreshing === true ? '刷新中…' : '刷新'))),
              h('ol', { className: 'cadp-guide-steps' }, PANEL_GUIDE_STEPS.map((step, index) => {
                const copyText = panelGuideCopyText(step)
                const copied = copiedKey === step.key
                return h('li', { key: step.key, className: 'cadp-guide-step' },
                  h('span', { className: 'cadp-guide-num', 'aria-hidden': 'true' }, '①②③'[index] ?? String(index + 1)),
                  h('div', { className: 'cadp-guide-body' },
                    h('div', { className: 'cadp-guide-label' }, step.label),
                    step.command
                      ? h('code', { className: 'cadp-guide-cmd' }, step.command)
                      : h('span', { className: 'cadp-guide-example' }, `例：${step.example}`)),
                  h('button', {
                    type: 'button',
                    className: 'cadp-guide-copy',
                    onClick: () => (typeof onCopy === 'function' ? onCopy(step) : undefined),
                    title: copyText ? `复制：${copyText}` : `复制：${step.label}`,
                    'aria-label': `复制：${step.label}`,
                  }, copied ? '已复制' : (step.copyLabel || '复制')))
              })),
              copyError ? h('div', { className: 'cadp-guide-err', role: 'alert' }, copyError) : null,
              h('p', { className: 'cadp-guide-tip' }, '提示：第一次调用 cad_* 后，这里会自动出现任务、进度与交付。')))))
    }

    // Text the crash page copies: message + stack + component stack. Kept pure so
    // the offline suite can assert the clipboard content without a browser.
    function panelErrorReport(error, componentStack) {
      const message = error && typeof error.message === 'string' && error.message ? error.message : String(error ?? '未知错误')
      const stack = error && typeof error.stack === 'string' ? error.stack.trim() : ''
      const component = typeof componentStack === 'string' ? componentStack.trim() : ''
      const lines = ['【CAD 面板渲染失败】', `错误：${message}`]
      lines.push(stack ? `堆栈：\n${stack}` : '堆栈：（浏览器未提供）')
      if (component) lines.push(`组件栈：\n${component}`)
      return lines.join('\n\n')
    }

    /**
     * Error boundary around the panel slot entry. React 18 (the DSH web frontend
     * ships react-dom 18.3.1) requires a class component with
     * getDerivedStateFromError; the crash page shows the message and a copyable
     * stack instead of a silently blank slot. It reads no panel data and makes no
     * network call — it must keep rendering when everything else is broken.
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null, componentStack: '', copied: false, copyFailed: false, copySelected: false }
        this.stackNode = null
      }

      static getDerivedStateFromError(error) {
        // A cross-realm thrown value (iframe/vm or an error created by another
        // bundle) is not `instanceof` this realm's Error, so normalize by shape and
        // keep the stack when the value has one.
        if (error instanceof Error) return { error }
        const message = error && typeof error.message === 'string' && error.message
          ? error.message
          : String(error ?? '未知错误')
        const wrapped = new Error(message)
        if (error && typeof error.stack === 'string' && error.stack) wrapped.stack = error.stack
        return { error: wrapped }
      }

      componentDidCatch(_error, info) {
        const stack = info && typeof info.componentStack === 'string' ? info.componentStack : ''
        if (stack) this.setState({ componentStack: stack })
      }

      // Select the visible stack so Ctrl+C still works when the clipboard API is
      // blocked (loopback is usually a secure context, but a desktop shell may
      // refuse writeText). Returns whether a selection was actually made; the
      // failure hint must not claim it when the selection API is unavailable.
      selectStackText() {
        try {
          if (!this.stackNode) return false
          if (typeof window === 'undefined' || typeof document === 'undefined') return false
          const range = document.createRange()
          range.selectNodeContents(this.stackNode)
          const selection = window.getSelection()
          if (!selection) return false
          selection.removeAllRanges()
          selection.addRange(range)
          if (typeof this.stackNode.focus === 'function') this.stackNode.focus()
          return true
        } catch { return false }
      }

      async copyReport() {
        const report = panelErrorReport(this.state.error, this.state.componentStack)
        let copied = false
        try { copied = await copyTextToClipboard(report) } catch { copied = false }
        if (copied) {
          this.setState({ copied: true, copyFailed: false, copySelected: false })
          return
        }
        const selected = this.selectStackText()
        this.setState({ copied: false, copyFailed: true, copySelected: selected })
      }

      reloadPage() {
        try {
          if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
            window.location.reload()
          }
        } catch { /* a blocked reload leaves the copy button available */ }
      }

      render() {
        const { error, componentStack, copied, copyFailed, copySelected } = this.state
        if (!error) {
          const children = this.props ? this.props.children : null
          return children === undefined ? null : children
        }
        const message = typeof error.message === 'string' && error.message ? error.message : '未知错误'
        return h(React.Fragment, null,
          h('style', { key: 'cadp-boundary-style' }, PANEL_BOUNDARY_CSS),
          h('div', { className: 'cadp-crash', role: 'alert' },
            h('div', { className: 'cadp-crash-card' },
              h('div', { className: 'cadp-crash-badge', 'aria-hidden': 'true' }, '!'),
              h('h1', { className: 'cadp-crash-title' }, 'CAD 面板渲染失败'),
              h('p', { className: 'cadp-crash-sub' }, '这个错误只影响 CAD 面板，对话和其它面板不受影响。请复制下面的信息反馈，或刷新页面重试。'),
              h('div', { className: 'cadp-crash-msg' }, message),
              h('pre', {
                className: 'cadp-crash-stack',
                tabIndex: 0,
                ref: node => { this.stackNode = node },
                'aria-label': '错误堆栈（可选中复制）',
              }, panelErrorReport(error, componentStack)),
              copyFailed
                ? h('p', { className: 'cadp-crash-hint', role: 'status' }, copySelected
                  ? '复制失败：已选中堆栈文本，请按 Ctrl+C 手动复制；也可以直接刷新页面重试。'
                  : '复制失败：请手动选中下方堆栈文本后按 Ctrl+C 复制；也可以直接刷新页面重试。')
                : null,
              h('div', { className: 'cadp-crash-actions' },
                h('button', { type: 'button', className: 'cadp-crash-btn', onClick: () => { void this.copyReport() } }, copied ? '已复制' : '复制错误信息'),
                h('button', { type: 'button', className: 'cadp-crash-btn cadp-crash-btn-primary', onClick: () => this.reloadPage() }, '刷新页面')))))
      }
    }

    // The slot registration renders this wrapper: one boundary around the panel
    // today, and the v0.52 right-column tab reuses the same PanelBoundary.
    function CadPanelSlotEntry() {
      return h(PanelBoundary, null, h(CadPanel))
    }

    function CadPanel() {
      const { data, error, loading, manual, refreshedAt, flash, reloading, confirming, cancelling, exporting, diagnosing, rerunning, cancellingCommand, copyingPromptId, deletingTask, restoringSnapshot, restorePhase, restoreFailure, deliverableBusy, deliverableError, packaging, preflighting, preflightResult, dryRun, dryRunPending, dryRunError, toggleDryRun, notice, setNotice, load, requestReload, cancelJob, exportReport, downloadDiagnostics, rerunOperation, cancelQueuedCommand, copyOperationPrompt, deleteTask, restoreSnapshot, probeDeliverable, packageTask, runPreflight, copyPreflightPrompt } = usePanelData()
      // C1: the hook returns a list of operation ids with a rerun request in
      // flight; a single boolean is all the lock predicates need.
      const rerunPendingIds = Array.isArray(rerunning) ? rerunning : []
      const rerunPendingCount = rerunPendingIds.length
      // The queue slice drives both the queue section and the rerun button
      // behaviour: an older host (or the env kill switch) has no usable queue and
      // keeps the old "disabled while busy" UI.
      const commandQueue = commandQueueState(data)
      const queueEnabled = commandQueue?.available === true
      const queuePendingCount = commandQueue?.count ?? 0
      const queueRunning = Boolean(commandQueue?.running)
      // `commands.running` also covers an INLINE rerun (it is not in the queue), so
      // button titles must not claim the queue is running in that case (review Low-3).
      const queueRunningQueued = queueEnabled && commandQueue?.running?.queued === true
      // operationId → position (0 = running) for the "已排队（第 N 位）" annotation.
      const queuedOperations = React.useMemo(() => queueOperationMap(commandQueue), [data])
      const [preview, setPreview] = React.useState(null)
      const [taskFilter, setTaskFilter] = React.useState(TASK_FILTER_ALL)
      // Text filter of the 最近出图 section (empty = no filter). It composes with
      // the task filter: the list shows this task's plots that also match.
      const [plotQuery, setPlotQuery] = React.useState('')
      // Task whose delete confirmation bar is open (null when closed).
      const [confirmDeleteTask, setConfirmDeleteTask] = React.useState(null)
      // A1: snapshot whose preview/confirm bar is open, with the dry-run plan the
      // host returned. The file is only overwritten from the confirm button.
      const [confirmRestore, setConfirmRestore] = React.useState(null)
      // B5: the guide command whose copy succeeded (button shows 已复制) and the
      // inline hint when the browser refuses the clipboard write.
      const [guideCopied, setGuideCopied] = React.useState('')
      const [guideCopyError, setGuideCopyError] = React.useState('')
      const copyGuideCommand = React.useCallback(async (step) => {
        const text = panelGuideCopyText(step)
        let copied = false
        try { copied = text ? await copyTextToClipboard(text) : false } catch { copied = false }
        if (copied) {
          setGuideCopied(step?.key ?? '')
          setGuideCopyError('')
          return
        }
        setGuideCopied('')
        setGuideCopyError('复制失败：浏览器不允许访问剪贴板，请手动选中命令文本复制。')
      }, [])
      const closePreview = React.useCallback(() => setPreview(null), [])
      const rootRef = React.useRef(null)
      const drawingThumb = data?.drawingThumb ?? null
      const dshCheck = data?.dsh && typeof data.dsh === 'object' ? data.dsh : null
      const plots = data?.plots ?? []
      const operations = data?.operations ?? []
      // B5: page-level state (skeleton / guide / ready). Computed here so the
      // effects below can react to it; the early returns wait until after every
      // hook has run (hooks rules).
      const pageState = panelPageState(data, loading, plots, operations)
      // Host-advertised A1 slice; an older host omits it and the section stays
      // hidden instead of rendering a dead list.
      const snapshots = data && data.snapshots && typeof data.snapshots === 'object' && !Array.isArray(data.snapshots)
        ? data.snapshots
        : null
      // Host-advertised B1 slice (current task 交付/ + 中间/). Older host: hidden.
      const deliverables = data && data.deliverables && typeof data.deliverables === 'object' && !Array.isArray(data.deliverables)
        ? data.deliverables
        : null
      // Host-advertised B2 slice (交付体检). Older host: hidden.
      const preflight = data && data.preflight && typeof data.preflight === 'object' && !Array.isArray(data.preflight)
        ? data.preflight
        : null
      // A preflight may be running in ANOTHER tab: trust the host flag for the
      // button state, the progress line and the mutual exclusions (review M4/L6).
      const preflightBusy = preflighting === true || (preflight && preflight.busy === true)
      // The POST response is the checklist the user just ran; the host keeps the
      // last finished one in memory so a page refresh still shows a verdict. Both
      // are bound to (task, workspace token) — see selectPreflightResult().
      const localPreflight = preflightResult && typeof preflightResult === 'object' ? preflightResult : null
      const effectivePreflight = selectPreflightResult(localPreflight, preflight && preflight.last, preflight)
      const preflightProgress = preflight && preflight.state && typeof preflight.state === 'object'
        ? preflight.state
        : null
      // B1 click flow: probe first (so a file deleted after the last poll reports
      // on its row), then either open the shared preview dialog or download.
      const openDeliverablePreview = React.useCallback(async (file) => {
        const probe = await probeDeliverable(file, 'preview')
        if (!probe) return
        setPreview(deliverablePreviewTarget(file, probe))
      }, [probeDeliverable])
      const downloadDeliverable = React.useCallback((file) => {
        probeDeliverable(file, 'download')
      }, [probeDeliverable])
      // B3 button state: one shared predicate with usePanelData's click guard, so
      // the button cannot look clickable while the host would refuse it.
      const packageLockReason = packageTaskBlockReason(data, {
        activeJob: Boolean(data?.activeJob),
        toolActive: data?.snapshots?.toolActive === true,
        deletingTask: Boolean(deletingTask),
        rerunning: rerunPendingCount > 0,
        restoringSnapshot: Boolean(restoringSnapshot),
        reloading: Boolean(reloading),
        preflighting: preflighting === true,
      })
      // B2 button state: same shared predicate as usePanelData's click guard.
      const preflightLockReason = preflightBlockReason(data, {
        activeJob: Boolean(data?.activeJob),
        toolActive: data?.snapshots?.toolActive === true,
        packaging: packaging === true,
        deletingTask: Boolean(deletingTask),
        rerunning: rerunPendingCount > 0,
        restoringSnapshot: Boolean(restoringSnapshot),
        reloading: Boolean(reloading),
      })
      // The 当前图纸 preview is only useful next to a history. With nothing
      // recorded (fresh panel, or the last task was deleted) it would be a big
      // blank card, so the whole section is dropped instead of rendered empty.
      const hasRecords = plots.length > 0 || operations.length > 0
      const tasks = React.useMemo(() => {
        const seen = []
        const source = Array.isArray(data?.tasks) ? data.tasks : []
        for (const name of source) {
          if (typeof name === 'string' && name && !seen.includes(name)) seen.push(name)
        }
        return seen
      }, [data])
      const matchesTask = React.useCallback(item => {
        if (taskFilter === TASK_FILTER_ALL) return true
        return (item?.task ?? '') === taskFilter
      }, [taskFilter])
      // Task filter first, text filter second: the header count can then read
      // "匹配 3 / 11 条" without mixing in tasks the user filtered out.
      const scopedPlots = React.useMemo(() => plots.filter(matchesTask), [plots, matchesTask])
      const plotTerms = React.useMemo(() => searchTerms(plotQuery), [plotQuery])
      const visiblePlots = React.useMemo(() => (plotTerms.length === 0
        ? scopedPlots
        : scopedPlots.filter(plot => matchesSearchTerms(plotSearchText(plot), plotTerms))), [scopedPlots, plotTerms])
      // Hits that exist but live in another task: the empty state offers the jump
      // instead of leaving the user guessing which project holds the drawing.
      const plotHitsInOtherTasks = React.useMemo(() => {
        if (plotTerms.length === 0 || taskFilter === TASK_FILTER_ALL) return 0
        return plots.filter(plot => (plot?.task ?? '') !== taskFilter && matchesSearchTerms(plotSearchText(plot), plotTerms)).length
      }, [plots, plotTerms, taskFilter])
      const plotSearchActive = plotTerms.length > 0
      const visibleOperations = React.useMemo(() => operations.filter(matchesTask), [operations, matchesTask])
      // Rerun is a host-advertised extra: both `rerunEndpoint` (the POST route)
      // and `taskCommands` (the per-task frequent commands) are new fields, and
      // without them the whole rerun UI stays hidden on older hosts.
      const rerunEndpoint = typeof data?.rerunEndpoint === 'string' ? data.rerunEndpoint : ''
      const canRerun = Boolean(rerunEndpoint)
      // C3 (shallow): the host advertises the token-protected prompt route. Older
      // hosts do not have it, so the copy button stays hidden there (no dead click).
      const canCopyPrompt = typeof data?.operationPromptEndpoint === 'string' && Boolean(data.operationPromptEndpoint)
      const taskCommands = data && typeof data.taskCommands === 'object' && !Array.isArray(data.taskCommands)
        ? data.taskCommands
        : null
      const taskCommandList = React.useMemo(() => {
        if (!canRerun || !taskCommands || taskFilter === TASK_FILTER_ALL) return []
        const list = taskCommands[taskFilter]
        if (!Array.isArray(list)) return []
        return list.filter(command => command && typeof command.operationId === 'string' && command.operationId)
      }, [canRerun, taskCommands, taskFilter])
      // C1 changed the rule: with the command queue available, a long job / package
      // / preflight no longer disables the rerun buttons — clicking one queues it
      // and the panel shows the waiting position. Only an older host (or
      // DSH_AUTO_CAD_NO_PANEL_QUEUE=1) keeps the old "disabled while busy" behaviour,
      // so the button never lies about what the host will do.
      const legacyCommandsLocked = !queueEnabled && (Boolean(data?.activeJob) || packaging || preflightBusy)
      const commandsLocked = legacyCommandsLocked
      const restoreInFlight = Boolean(restoringSnapshot)
      const snapshotBusyLabel = restoreInFlight
        ? (restorePhase === 'preview' ? '正在预演快照' : '正在回滚快照')
        : ''
      // Legacy mode (queue unavailable) disables every rerun while another rerun
      // request is in flight — exactly v0.42.0's behaviour. With the queue the
      // other requests must stay clickable so they can be queued.
      const legacyRerunLock = !queueEnabled && rerunPendingCount > 0
      const timelineLockReason = commandsLocked
        ? (packaging ? '正在打包当前任务，暂不能重跑' : preflightBusy ? '正在做交付体检，暂不能重跑' : '有长任务进行中，暂不能重跑')
        : deletingTask ? '正在删除任务，暂不能重跑'
          : legacyRerunLock ? '有重跑请求进行中，暂不能重跑'
            : !queueEnabled && restoreInFlight ? `${snapshotBusyLabel}，暂不能重跑`
              : ''
      const plotGroups = React.useMemo(() => {
        const groups = []
        const byTask = new Map()
        for (const plot of visiblePlots) {
          const key = plot?.task || ''
          if (!byTask.has(key)) {
            const group = { task: key, plots: [] }
            byTask.set(key, group)
            groups.push(group)
          }
          byTask.get(key).plots.push(plot)
        }
        return groups
      }, [visiblePlots])
      const showPlotGroups = plotGroups.length > 1 || plotGroups.some(group => group.task)
      // Header count: the plain total when idle, matched·total while filtering.
      const plotCountText = plotSearchActive
        ? (visiblePlots.length === 0 ? '没有匹配' : `匹配 ${visiblePlots.length} / ${scopedPlots.length} 条`)
        : (scopedPlots.length ? `最近 ${scopedPlots.length} 条` : '')
      // The field appears once there is something to search; it stays up while a
      // query is typed so a refresh that empties the list cannot strand it.
      const showPlotSearch = plots.length > 0 || plotSearchActive
      const taskCounts = React.useMemo(() => {
        const counts = new Map()
        for (const operation of operations) {
          const name = operation?.task ?? ''
          if (!name) continue
          counts.set(name, (counts.get(name) || 0) + 1)
        }
        return counts
      }, [operations])
      React.useEffect(() => {
        // Also reset when the task list becomes empty: the task bar is hidden
        // then, so without this the panel would stay stuck on a task that no
        // longer exists with no way back to "全部".
        if (taskFilter !== TASK_FILTER_ALL && !tasks.includes(taskFilter)) setTaskFilter(TASK_FILTER_ALL)
      }, [tasks, taskFilter])
      // Close an open delete confirmation when the selected task changes or
      // disappears from the refreshed payload.
      React.useEffect(() => {
        if (confirmDeleteTask && (confirmDeleteTask !== taskFilter || !tasks.includes(confirmDeleteTask))) {
          setConfirmDeleteTask(null)
        }
      }, [confirmDeleteTask, taskFilter, tasks])
      const selectedTask = taskFilter !== TASK_FILTER_ALL && tasks.includes(taskFilter) ? taskFilter : null
      // Deleting is a destructive, irreversible operation on the output folder;
      // it must not race a long job, a running command, a rerun request, a snapshot
      // restore, a package run or another delete request. Pending (not yet started)
      // queue commands do NOT block a delete: the host drops that task's entries.
      const deleteDisabled = Boolean(data?.activeJob) || packaging || preflightBusy || (queueEnabled && queueRunning)
        || Boolean(deletingTask) || rerunPendingCount > 0 || Boolean(restoringSnapshot)
      // A task delete is refused by the host while a command is running; the title
      // must say which condition is blocking instead of a generic "暂不能删除".
      const queueRunningTitle = queueEnabled && queueRunning && !commandsLocked
        ? (queueRunningQueued
          ? '有排队命令正在执行，等它结束后再删除任务'
          : '有重跑正在执行，等它结束后再删除任务')
        : ''
      const deleteTitle = commandsLocked
        ? (packaging ? '正在打包当前任务，暂不能删除任务' : preflightBusy ? '正在做交付体检，暂不能删除任务' : '有长任务进行中，暂不能删除任务')
        : queueRunningTitle
          || (rerunPendingCount > 0 ? '有重跑请求进行中，暂不能删除任务'
            : restoringSnapshot ? `${restorePhase === 'preview' ? '正在预演快照' : '正在回滚快照'}，暂不能删除任务`
              : `删除任务「${selectedTask ?? ''}」（会先二次确认；该任务排队中的命令会一并清空）`)
      // A1: 回滚 only asks the host for a dry-run plan (and a planToken); 确认回滚
      // is the only call that touches files and it must carry that token. Both go
      // through the hook so the in-flight/notice/reload behaviour matches delete
      // and rerun.
      const requestRestorePreview = React.useCallback(async (record) => {
        // A new preview replaces any open confirm: the old plan's token is bound
        // to the old snapshot and must not stay clickable.
        setConfirmRestore(null)
        const plan = await restoreSnapshot(record, true)
        if (plan) setConfirmRestore({ record, plan })
      }, [restoreSnapshot])
      const applyRestore = React.useCallback(async () => {
        if (!confirmRestore) return
        const token = confirmRestore.plan && typeof confirmRestore.plan.planToken === 'string'
          ? confirmRestore.plan.planToken
          : ''
        const applied = await restoreSnapshot(confirmRestore.record, false, token)
        if (applied) setConfirmRestore(null)
      }, [confirmRestore, restoreSnapshot])
      const cancelRestore = React.useCallback(() => setConfirmRestore(null), [])
      // A confirmation for a snapshot that disappeared from the refreshed payload
      // (pruned by another session) or a newly started long job must not survive:
      // the confirm would be refused by the host (404/409) or target a stale plan.
      React.useEffect(() => {
        if (!confirmRestore || !data) return
        if (data.activeJob) {
          setConfirmRestore(null)
          setNotice('有长任务开始，回滚确认已关闭；等它完成后再重新预演。')
          return
        }
        const stillListed = (Array.isArray(snapshots?.records) ? snapshots.records : [])
          .some(record => record?.id === confirmRestore.record?.id)
        if (!stillListed) {
          setConfirmRestore(null)
          setNotice('快照列表已变化，回滚确认已关闭；请重新点「回滚」预演。')
        }
      }, [confirmRestore, data, snapshots])
      // A stale/forged preview token (e.g. the task or snapshot changed between
      // preview and confirm) invalidates the open bar; retrying the same plan can
      // only fail, so close it and let the notice point at a fresh preview.
      React.useEffect(() => {
        if (!restoreFailure) return
        if (restoreFailure.code === 'PLAN_TOKEN_STALE' || restoreFailure.code === 'PLAN_TOKEN_REQUIRED') {
          setConfirmRestore(null)
        }
      }, [restoreFailure])
      const updatedText = flash ? '已刷新' : refreshedAt ? `更新于 ${formatClock(refreshedAt)}` : (loading ? '读取中…' : '')
      // A delete can succeed while the host reports warnings (output folder or
      // workspace current-task cleanup failed); those notices start with ⚠ and
      // are rendered on the warning surface instead of a neutral success banner.
      const noticeIsWarning = isWarningNotice(notice)

      // Keep the list behind the preview from scrolling under the dialog.
      React.useEffect(() => {
        const root = rootRef.current
        if (!root) return undefined
        if (!preview) return undefined
        const previous = root.style.overflowY
        root.style.overflowY = 'hidden'
        return () => { root.style.overflowY = previous }
      }, [preview])

      // A preview belongs to the loaded page only: if the history is emptied while
      // one is open (another session deleted the last task), the guide/skeleton page
      // replaces everything and the stale dialog must not pop back later.
      React.useEffect(() => {
        if (pageState !== 'ready' && preview) setPreview(null)
      }, [pageState, preview])

      // B5: page-level state machine, evaluated before any section is built and
      // after every hook, so both early returns below follow the hooks rules. The
      // first paint has no payload yet (skeleton); a panel with no current task and
      // no record at all gets the onboarding guide instead of three empty boxes.
      if (pageState === 'skeleton') return h(PanelSkeleton)
      if (pageState === 'guide') {
        return h(PanelGuide, {
          copiedKey: guideCopied,
          copyError: guideCopyError,
          notice,
          noticeIsWarning,
          error,
          onCopy: copyGuideCommand,
          onRefresh: () => load(true),
          refreshing: manual,
        })
      }

      return h(React.Fragment, null,
        h('style', { key: 'cadp-style' }, PANEL_CSS),
        h('div', { className: 'cadp-root', ref: rootRef },
          h('div', { className: 'cadp-wrap' },
            h('div', { className: 'cadp-head' },
              h('div', { className: 'cadp-brand' },
                h('div', { className: 'cadp-brand-icon' }, h(PanelBrandIcon)),
                h('div', { style: { minWidth: 0 } },
                  h('h1', { className: 'cadp-title' }, 'CAD 出图面板'),
                  h('div', { className: 'cadp-sub' },
                    `dsh-auto-cad v${data?.version ?? '…'} · 常驻 worker ${data?.daemon === 'running' ? '运行中' : '空闲'}`,
                    data?.currentTask
                      ? h('span', null, ' · 当前任务 ', h('span', { className: 'cadp-current-task' }, data.currentTask))
                      : null))),
              h('div', { className: 'cadp-actions' },
                updatedText ? h('span', { className: 'cadp-updated' }, updatedText) : null,
                h('button', {
                  type: 'button',
                  className: 'cadp-btn',
                  onClick: () => load(true),
                  disabled: manual,
                  title: '重新读取面板数据',
                }, h(RefreshIcon, { spinning: manual }), h('span', null, manual ? '刷新中…' : '刷新')),
                h('button', {
                  type: 'button',
                  className: 'cadp-btn',
                  onClick: exportReport,
                  disabled: exporting,
                  title: '把面板里的 CAD 调用记录导出成 Markdown 报告（长任务进行中也可以导出已完成的记录）',
                }, h(ExportIcon, { spinning: exporting }), h('span', null, exporting ? '导出中…' : '导出操作报告')),
                h('button', {
                  type: 'button',
                  className: 'cadp-btn',
                  onClick: downloadDiagnostics,
                  disabled: diagnosing,
                  title: '导出诊断 JSON：环境自检、常驻 worker 状态、面板路由挂载情况与最近失败调用（不包含图纸内容）',
                }, h(ExportIcon, { spinning: diagnosing }), h('span', null, diagnosing ? '导出中…' : '导出诊断')),
                h('button', {
                  type: 'button',
                  className: 'cadp-btn cadp-btn-accent',
                  onClick: requestReload,
                  // A reload disposes the plugin and stops the worker; while a
                  // snapshot rollback is closing/reopening a drawing that could
                  // leave the file half-written, so it is disabled here too (the
                  // host also refuses with 409). C1: the host refuses while queued
                  // commands are pending/running (a reload would drop the queue), so
                  // the button is disabled for those states as well.
                  disabled: reloading || Boolean(restoringSnapshot) || packaging || preflightBusy
                    || (queueEnabled && (queueRunning || queuePendingCount > 0))
                    || (!queueEnabled && rerunPendingCount > 0),
                  title: confirming
                    ? '会先检查：有长任务/工具正在执行、队列里还有待执行命令、回滚快照或打包任务时拒绝（409）；空闲时会短暂停用插件并中断正在执行的 CAD 调用，再点一次确认'
                    : packaging
                      ? '正在打包当前任务，等它完成后再重载插件'
                      : restoringSnapshot
                        ? `${snapshotBusyLabel}，等它完成后再重载插件`
                        : queueEnabled && queueRunningQueued
                          ? '命令队列里有一条命令正在执行，等它结束后再重载插件'
                          : queueEnabled && queueRunning
                            ? '有重跑正在执行，等它完成后再重载插件'
                            : queueEnabled && queuePendingCount > 0
                              ? `命令队列里还有 ${queuePendingCount} 条待执行命令；等它们执行完或先取消队首后再重载插件`
                              : !queueEnabled && rerunPendingCount > 0
                                ? '有重跑请求进行中，等它完成后再重载插件'
                                : '停用并重新启用 dsh-auto-cad，然后刷新页面（有 CAD 操作在执行时会拒绝）',
                }, h(ReloadIcon, { spinning: reloading }), h('span', null, reloading ? '重载中…' : confirming ? '确认重载？' : '重载插件')))),
            h(DryRunBar, { dryRun, pending: dryRunPending, error: dryRunError, onToggle: toggleDryRun }),
            h(HealthBar, { health: data?.health }),
            h(ActiveJobCard, { job: data?.activeJob, cancelling, onCancel: cancelJob }),
            // C1: the command queue sits directly under the long-job card. The
            // running row is hidden when the long-job card already describes it
            // (batch-plot rerun) so the same work is not shown twice.
            h(CommandQueueSection, {
              commands: data?.commands,
              cancelling: cancellingCommand,
              showRunning: !data?.activeJob,
              onCancel: cancelQueuedCommand,
            }),
            h(PanelNoticeBanners, { notice, noticeIsWarning, error }),
            dshCheck && dshCheck.status !== 'ok' ? h('div', { className: 'cadp-banner cadp-banner-error', role: 'alert' },
              h('span', { className: 'cadp-dot', style: { background: 'var(--dsw-alias-state-error-primary,#dc2626)', marginTop: '5px' } }),
              h('span', null, `DSH 版本检查：${dshCheck.message || '当前 DSH 版本与本插件验证版本不匹配'}`)) : null,
            hasRecords ? h(CurrentDrawingCard, {
              thumb: drawingThumb,
              status: data?.drawingThumbStatus,
              onRetry: () => load(true),
            }) : null,
            tasks.length > 0 ? h('div', { className: 'cadp-taskbar', role: 'group', 'aria-label': '按任务筛选' },
              h('button', {
                type: 'button',
                className: taskFilter === TASK_FILTER_ALL ? 'cadp-taskchip cadp-taskchip-active' : 'cadp-taskchip',
                onClick: () => setTaskFilter(TASK_FILTER_ALL),
                title: '显示所有任务的操作和出图',
              }, `全部 ${tasks.length} 个项目`),
              tasks.map(task => h('button', {
                key: task,
                type: 'button',
                className: taskFilter === task ? 'cadp-taskchip cadp-taskchip-active' : 'cadp-taskchip',
                onClick: () => setTaskFilter(task),
                title: `只看任务「${task}」的操作和出图`,
              }, `${task} ${taskCounts.get(task) || 0}`)),
              selectedTask ? h('button', {
                type: 'button',
                className: 'cadp-task-delete',
                disabled: deleteDisabled,
                onClick: () => setConfirmDeleteTask(selectedTask),
                title: deleteTitle,
              }, deletingTask === selectedTask ? '删除中…' : '删除任务') : null) : null,
            confirmDeleteTask ? h('div', { className: 'cadp-task-confirm', role: 'alert' },
              h('span', { className: 'cadp-task-confirm-text' },
                `删除任务「${confirmDeleteTask}」？默认只从面板移除记录；也可以连同 CAD输出/${confirmDeleteTask}/ 的输出文件一起删除。该任务排队中的重跑命令会一并清空（有命令正在执行时删除会被拒绝）。`),
              h('button', {
                type: 'button',
                disabled: deleteDisabled,
                onClick: async () => {
                  const result = await deleteTask(confirmDeleteTask, false)
                  if (result) { setConfirmDeleteTask(null); setTaskFilter(TASK_FILTER_ALL) }
                },
              }, deletingTask ? '处理中…' : '仅移除记录'),
              h('button', {
                type: 'button',
                className: 'cadp-danger',
                disabled: deleteDisabled,
                onClick: async () => {
                  const result = await deleteTask(confirmDeleteTask, true)
                  if (result) { setConfirmDeleteTask(null); setTaskFilter(TASK_FILTER_ALL) }
                },
              }, deletingTask ? '处理中…' : '连同输出文件删除'),
              // The close button must never be disabled: disposing the bar is the
              // only escape when a queued command starts running mid-confirmation
              // (review M4).
              h('button', {
                type: 'button',
                onClick: () => setConfirmDeleteTask(null),
              }, '取消')) : null,
            taskCommandList.length > 0 ? h('div', {
              className: 'cadp-commands',
              role: 'group',
              'aria-label': `任务「${taskFilter}」的常用命令`,
            },
            h('span', { className: 'cadp-commands-label' }, '常用命令'),
            taskCommandList.map(command => {
              const commandId = command.operationId
              const runningThis = rerunPendingIds.includes(commandId)
              // C1: with the queue available only this chip's own request disables
              // it (another rerun or a long job must stay clickable so the host can
              // queue it). Legacy mode keeps v0.42.0's "any rerun/restore disables
              // all chips" behaviour.
              const legacyBusy = !queueEnabled && (legacyRerunLock || restoreInFlight)
              const queuedAt = queuedOperations.get(commandId)
              const isQueued = queuedAt !== undefined
              const disabled = runningThis || commandsLocked || Boolean(deletingTask) || legacyBusy || isQueued
              const toolLabel = String(command.tool ?? '').replace(/^cad_/, '') || '命令'
              const summaryText = typeof command.summary === 'string' ? command.summary : ''
              const label = summaryText ? `${toolLabel} · ${summaryText}` : toolLabel
              const queuedText = queuedAt === 0
                ? `${toolLabel} · 执行中`
                : `${toolLabel} · 已排队${queuedAt > 0 ? `（第 ${queuedAt} 位）` : ''}`
              const text = runningThis ? `${toolLabel} · 重跑中…` : (isQueued ? queuedText : label)
              const title = runningThis
                ? '正在重跑…'
                : commandsLocked
                  ? '有长任务进行中，暂不能重跑'
                  : deletingTask ? '正在删除任务，暂不能重跑'
                    : isQueued
                      ? (queuedAt === 0 ? '这条命令已在队列里执行' : `这条命令已在队列里（第 ${queuedAt} 位），等它执行完`)
                      : legacyRerunLock ? '已有重跑请求进行中'
                        : !queueEnabled && restoreInFlight ? `${snapshotBusyLabel}，暂不能重跑`
                          : queueEnabled
                            ? '用上次记录的参数重跑；AutoCAD 忙时自动排队'
                            : `用上次记录的参数重跑${commandQueue?.disabledReason ? '（命令队列已被环境变量关闭：忙时直接拒绝）' : ''}`
              return h('button', {
                key: commandId,
                type: 'button',
                className: 'cadp-cmdchip',
                onClick: () => rerunOperation(command),
                disabled,
                title,
                'aria-label': `${label}，用上次记录的参数重跑`,
                'aria-busy': runningThis ? 'true' : undefined,
              },
              runningThis ? h(RefreshIcon, { spinning: true }) : null,
              h('span', { className: 'cadp-cmdchip-text' }, text))
            })) : null,
            h(SnapshotSection, {
              snapshots,
              fallbackTask: data?.currentTask ?? '',
              activeJob: data?.activeJob ?? null,
              deletingTask,
              // A pending queue entry is not a running tool: the host lets a
              // deliberate restore overtake it. Only a still-open rerun request
              // (which may be an inline long run) blocks the row here.
              rerunning: rerunPendingCount > 0,
              restoringSnapshot,
              restorePhase,
              confirmRestore,
              packaging,
              onPreview: requestRestorePreview,
              onConfirm: applyRestore,
              onCancel: cancelRestore,
            }),
            h(DeliverablesSection, {
              deliverables,
              fallbackTask: data?.currentTask ?? '',
              busy: deliverableBusy,
              error: deliverableError,
              packaging,
              activeJob: Boolean(data?.activeJob),
              packageLockReason,
              packageSourcesTruncated: deliverables?.packageSourcesTruncated === true,
              onPreview: openDeliverablePreview,
              onDownload: downloadDeliverable,
              onPackage: packageTask,
            }),
            h(PreflightSection, {
              preflight,
              result: effectivePreflight,
              // A run started in another tab / before a refresh only shows up in
              // the host payload — rendering it keeps the progress line honest.
              running: preflightBusy,
              progress: preflightProgress,
              lockReason: preflightLockReason,
              onRun: runPreflight,
              onCopy: copyPreflightPrompt,
            }),
            h('div', { className: 'cadp-section' },
              h('div', { className: 'cadp-section-head' },
                h('div', { className: 'cadp-section-titles' },
                  h('h2', { className: 'cadp-h2' }, '最近出图'),
                  h('span', { className: 'cadp-count', 'aria-live': 'polite' }, plotCountText)),
                showPlotSearch
                  ? h('div', { className: 'cadp-search', role: 'search', 'aria-label': '搜索出图记录' },
                    h(SearchIcon, null),
                    h('input', {
                      className: 'cadp-search-input',
                      type: 'text',
                      value: plotQuery,
                      placeholder: '搜索图名 / 任务…',
                      'aria-label': '搜索出图记录：按图名、任务或布局过滤，多个关键字用空格分隔',
                      autoComplete: 'off',
                      spellCheck: false,
                      onChange: event => setPlotQuery(event.target.value),
                      onKeyDown: event => {
                        if (event.key === 'Escape' && plotQuery) {
                          event.preventDefault()
                          event.stopPropagation()
                          setPlotQuery('')
                        }
                      },
                    }),
                    plotQuery
                      ? h('button', {
                        type: 'button',
                        className: 'cadp-search-clear',
                        onClick: () => setPlotQuery(''),
                        title: '清除搜索（Esc）',
                        'aria-label': '清除搜索',
                      }, '✕')
                      : null)
                  : null),
              loading && visiblePlots.length === 0 ? h(EmptyState, { text: '正在读取面板数据…' })
                : visiblePlots.length === 0 ? h(EmptyState, {
                  text: error ? '暂时读不到出图记录，点「刷新」重试。'
                    : plotSearchActive
                      ? `没有匹配「${plotQuery.trim()}」的出图记录。`
                      : taskFilter === TASK_FILTER_ALL
                        ? '还没有出图记录。调用 cad_preview、cad_batch_plot 或 cad_file export_pdf 后会出现在这里。'
                        : `任务「${taskFilter}」下还没有出图记录。`,
                  actions: !error && plotSearchActive
                    ? [
                      h('button', { key: 'clear', type: 'button', onClick: () => setPlotQuery('') }, '清除搜索'),
                      plotHitsInOtherTasks > 0
                        ? h('button', {
                          key: 'all-tasks',
                          type: 'button',
                          onClick: () => setTaskFilter(TASK_FILTER_ALL),
                        }, `在全部任务中查找（${plotHitsInOtherTasks} 条）`)
                        : null,
                    ]
                    : null,
                })
                  : showPlotGroups
                    ? plotGroups.map(group => {
                      const thumb = group.plots.find(item => item.thumbnail)
                      return h(React.Fragment, { key: group.task ? `${TASK_GROUP_PREFIX}${group.task}` : UNGROUPED_KEY },
                        h('div', { className: 'cadp-group-head' },
                          h('div', { className: 'cadp-group-left' },
                            thumb ? h('img', { className: 'cadp-group-thumb', src: fileUrl(thumb.id), alt: '', onError: event => { event.currentTarget.style.visibility = 'hidden' } }) : null,
                            h('span', { className: 'cadp-group-name' },
                              group.task
                                ? h(React.Fragment, null, '任务：', h(Highlight, { text: group.task, terms: plotTerms }))
                                : '未分组')),
                          h('span', { className: 'cadp-group-count' }, `${group.plots.length} 条`)),
                        h('div', { className: 'cadp-grid' }, group.plots.map(plot => h(PlotCard, { key: plot.id, plot, onOpen: setPreview, terms: plotTerms }))))
                    })
                    : h('div', { className: 'cadp-grid' }, visiblePlots.map(plot => h(PlotCard, { key: plot.id, plot, onOpen: setPreview, terms: plotTerms })))),
            h('div', { className: 'cadp-section' },
              h('div', { className: 'cadp-section-head' },
                h('h2', { className: 'cadp-h2' }, '操作时间线'),
                h('span', { className: 'cadp-count' }, visibleOperations.length ? `最近 ${visibleOperations.length} 条` : '')),
              loading && visibleOperations.length === 0 ? h(EmptyState, { text: '正在读取调用记录…' })
                : visibleOperations.length === 0 ? h(EmptyState, {
                  text: error ? '暂时读不到调用记录，点「刷新」重试。'
                    : taskFilter === TASK_FILTER_ALL ? '还没有 CAD 调用记录。' : `任务「${taskFilter}」下还没有调用记录。`,
                })
                  : h('div', { className: 'cadp-timeline' }, visibleOperations.map(operation => h(TimelineRow, {
                    key: operation.id,
                    operation,
                    rerunning,
                    lockReason: timelineLockReason,
                    queuedPosition: queuedOperations.get(operation.id),
                    copyingPrompt: copyingPromptId === operation.id,
                    onRerun: canRerun ? rerunOperation : null,
                    onCopyPrompt: canCopyPrompt ? copyOperationPrompt : null,
                  })))), // TimelineRow -> map -> .cadp-timeline -> .cadp-section
            h(StatsSection, { stats: data?.stats }),
          )), // .cadp-wrap -> .cadp-root
        h(PreviewDialog, { plot: preview, onClose: closePreview }))
    }

    function CadIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      const color = props?.active ? 'var(--dsw-alias-brand-primary,#2563eb)' : 'var(--dsw-alias-label-secondary,#6b7280)'
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: color,
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      },
      h('rect', { x: 2.8, y: 4.8, width: 18.4, height: 14.4, rx: 2 }),
      h('path', { d: 'M7 15.5v-7h3.1l2.2 2.7 2.2-2.7H18v7M7 11.6h3.1M13.9 11.6H18' }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const disposers = [
          // B5: the slot entry is wrapped in PanelBoundary so a render crash shows
          // the crash page instead of a silently blank main slot.
          ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, CadPanelSlotEntry)),
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => 'CAD',
          }, CadIcon)),
        ]
        return () => {
          for (const dispose of disposers) {
            try { dispose() } catch { }
          }
        }
      },
      // Test-only surface for scripts/test-catalog.mjs: the offline suite renders
      // CadPanel with a fake React to assert the DOM nesting the string checks
      // cannot see (e.g. sections accidentally placed outside .cadp-wrap), checks
      // the B1 URL builders / probe branches, and renders the preview dialog.
      __test: {
        CadPanel,
        // B5: panel error boundary + page-level states (skeleton / onboarding guide)
        // and the registration wrapper the slots entry goes through.
        PanelBoundary,
        CadPanelSlotEntry,
        PanelSkeleton,
        PanelGuide,
        PanelReducedHead,
        PanelNoticeBanners,
        panelPageState,
        panelGuideCopyText,
        panelErrorReport,
        PANEL_GUIDE_STEPS,
        PANEL_BOUNDARY_CSS,
        StatsSection,
        HealthBar,
        SnapshotSection,
        DeliverablesSection,
        DeliverableGroup,
        DeliverableRow,
        PreviewDialog,
        // A2: timeline change summary (render + counter formatting).
        TimelineRow,
        operationDelta,
        deltaChips,
        // C1: panel command queue (render, slice normalization, cancel request).
        CommandQueueSection,
        commandQueueState,
        formatWait,
        requestQueueCancel,
        // C1 review fixes: persistent queued-failure row + notice decision + the
        // operation→position map used to disable an already queued replay.
        queueLastFailure,
        nextQueueNotice,
        queueOperationMap,
        QUEUE_FAILURE_NOTICE_TTL_MS,
        // C3 (shallow): copy-reproducible-prompt request shape + clipboard fallback.
        requestOperationPrompt,
        copyTextToClipboard,
        OPERATION_PROMPT_ENDPOINT,
        // A3: 预演模式 switch (render, slice normalization, request shape).
        DryRunBar,
        dryRunBarState,
        requestDryRunToggle,
        formatMilliseconds,
        formatPercent,
        deliverablePreviewTarget,
        deliverableBadgeText,
        deliverableKindValue,
        deliverableMeta,
        deliverableTaskMismatch,
        packageResultText,
        packageTaskBlockReason,
        requestPackageTask,
        // B2: 交付体检 checklist (render, guard matrix, request shape, summary).
        PreflightSection,
        selectPreflightResult,
        preflightBlockReason,
        requestPreflight,
        preflightResultText,
        preflightVerdictOf,
        preflightStatusOf,
        copyPromptText,
        isWarningNotice,
        fileUrl,
        pdfPageUrl,
        deliverableProbeUrl,
        deliverableDownloadUrl,
        fetchDeliverableProbe,
        setPanelTokenForTest: value => { panelToken = typeof value === 'string' ? value : '' },
      },
    }
  },
})
