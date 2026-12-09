window.__ModuleLoader__.load({
  id: 'dsh-auto-cad',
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
/* Right end of a timeline row: elapsed time plus the optional rerun button. */
.cadp-row-end{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0}
.cadp-row-rerun{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 auto;padding:0;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease,opacity .15s ease}
.cadp-row-rerun:hover{background:var(--dsw-alias-bg-layer-2,#f5f6f8);border-color:var(--dsw-alias-border-l2,#d1d5db);color:var(--dsw-alias-label-primary,#111827)}
.cadp-row-rerun:focus-visible{outline:2px solid var(--dsw-alias-label-primary,#111827);outline-offset:2px}
.cadp-row-rerun[disabled]{opacity:.5;cursor:default;background:transparent;border-color:transparent}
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

    // Resource URLs go through `withPanelToken`: <img src> and download links
    // cannot carry the token header, so the host accepts the query parameter.
    function fileUrl(id) {
      return withPanelToken(`${FILE_ENDPOINT}?id=${encodeURIComponent(id)}`)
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
    // the URL is stable for a given file mtime, so <img> caching is safe.
    function pdfPageUrl(id, page, width) {
      return withPanelToken(`${PDF_PREVIEW_ENDPOINT}?id=${encodeURIComponent(id)}&page=${encodeURIComponent(page)}&width=${encodeURIComponent(width)}`)
    }

    function plotMeta(plot) {
      const meta = []
      if (plot.width && plot.height) meta.push(`${plot.width}×${plot.height}`)
      if (plot.pages) meta.push(`${plot.pages} 页`)
      if (plot.bytes) meta.push(formatBytes(plot.bytes))
      if (plot.layout) meta.push(plot.layout)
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
      // The id of the operation whose rerun request is in flight (null when
      // idle); one at a time, so every rerun control can be disabled.
      const [rerunning, setRerunning] = React.useState(null)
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
      const flashTimer = React.useRef(0)
      const confirmTimer = React.useRef(0)
      const loadSeq = React.useRef(0)
      // A slow /panel must not stack requests: a sleeping laptop or a host busy
      // with a network workspace could otherwise leave many fetches in flight
      // and starve the same-origin connection pool used by previews/downloads.
      const loadInFlight = React.useRef(false)
      // State alone cannot stop two clicks dispatched before the next render;
      // the ref makes the "only one rerun at a time" rule hold within a tick.
      const rerunBusy = React.useRef(false)
      const taskDeleteBusy = React.useRef(false)
      // One snapshot rollback at a time. The host enforces this too (409), but a
      // double click before the next render must not fire two confirm requests.
      const snapshotRestoreBusy = React.useRef(false)
      // Poll faster only while a long job is live. The job id (not the whole
      // payload) is the dependency: ordinary data updates keep the same id and
      // must not rebuild the interval and reset its cadence.
      const activeJobId = data?.activeJob?.id ?? null
      // The cancel button is pending only while the cancellation belongs to the
      // job the host is currently reporting; a new job re-enables it immediately.
      const cancelPending = cancellingJobId !== null && cancellingJobId === activeJobId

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
      React.useEffect(() => {
        const timer = setInterval(() => {
          // No polling while the page is hidden (a background tab or a sleeping
          // laptop must not queue catch-up requests); `load` itself drops a tick
          // while the previous /panel request is still in flight.
          try {
            if (document.visibilityState === 'hidden') return
          } catch { /* document may be unavailable in a test harness */ }
          load(false)
        }, activeJobId ? 1000 : 5000)
        return () => clearInterval(timer)
      }, [load, activeJobId])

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
        if (rerunBusy.current) return
        // A delete in flight removes the task records and its output folder;
        // rerunning into that state would rewrite a folder that is being
        // deleted. The host also rejects this, but the panel should not offer
        // the click at all.
        if (taskDeleteBusy.current) {
          setNotice('正在删除任务，等删除完成后再重跑')
          return
        }
        if (snapshotRestoreBusy.current) {
          setNotice('正在处理快照请求（预演/回滚），等它完成后再重跑')
          return
        }
        rerunBusy.current = true
        setRerunning(operationId)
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
            const reason = panelHttpError(response, payload,
              response.status === 404 ? '当前插件版本不支持重跑' : undefined)
            throw new Error(reason)
          }
          const summary = typeof payload?.summary === 'string' && payload.summary.trim()
            ? payload.summary.trim()
            : (typeof operation?.summary === 'string' ? operation.summary : '')
          setNotice(summary ? `已重跑：${summary}` : '已重跑')
          // Refresh so the new operation and its plots show up in the lists;
          // the refresh result is what the notice refers to.
          load(true)
        } catch (rerunError) {
          setNotice(`重跑失败：${rerunError?.message || '无法连接插件面板接口'}`)
        } finally {
          // Always re-arm the controls, including on network failure, so the
          // user can retry instead of being left with a dead button.
          rerunBusy.current = false
          setRerunning(null)
        }
      }, [data, load])

      // Delete a task from the panel history. `deleteFiles` also removes the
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
        if (rerunBusy.current) {
          setNotice('有重跑请求进行中，等它完成后再删除任务')
          return null
        }
        if (snapshotRestoreBusy.current) {
          setNotice('正在处理快照请求（预演/回滚），等它完成后再删除任务')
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
          const plotsText = removedPlots > 0 ? `、${removedPlots} 条出图记录` : ''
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
          setNotice(`${warnings.length > 0 || filesKept ? '⚠ ' : ''}已删除任务「${task}」（移除 ${removed} 条调用记录${plotsText}）${filesText}${filesReason}${warningText}`)
          load(true)
          return payload
        } catch (deleteError) {
          setNotice(`删除任务失败：${deleteError?.message || '无法连接插件面板接口'}`)
          return null
        } finally {
          taskDeleteBusy.current = false
          setDeletingTask(null)
        }
      }, [data, load])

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
        if (rerunBusy.current) {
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
      }, [data, load])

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

      return { data, error, loading, manual, refreshedAt, flash, reloading, confirming, cancelling: cancelPending, exporting, diagnosing, rerunning, deletingTask, restoringSnapshot, restorePhase, restoreFailure, notice, load, requestReload, cancelJob, exportReport, downloadDiagnostics, rerunOperation, deleteTask, restoreSnapshot }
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
              src: pdfPageUrl(plot.id, page, 1600),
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
        ? '图片加载失败，文件可能已被移动/删除，或位于任务输出目录之外（面板只预览任务目录内的出图）。'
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
              src: fileUrl(plot.id),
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
          h('a', { className: 'cadp-btn cadp-btn-accent', href: `${fileUrl(plot.id)}&download=1`, download: plot.name }, '下载'),
          IS_DESKTOP_APP ? null : h('a', { className: 'cadp-btn', href: fileUrl(plot.id), target: '_blank', rel: 'noreferrer' }, '在浏览器中打开'),
          h('button', { type: 'button', className: 'cadp-btn', onClick: onClose }, '关闭'))))
    }

    // A row stays presentational: the rerun callback is passed down from
    // CadPanel, and the button exists only when the host marks the operation
    // replayable and advertises a rerun endpoint. `lockReason` disables every
    // rerun button while a long job runs (or a task delete is in flight): the
    // host answers 409 in that case, and guide.md promises the button is
    // disabled rather than failing with "重跑失败".
    function TimelineRow({ operation, rerunning, lockReason, onRerun }) {
      const status = operation.ok ? '成功' : '失败'
      const canRerun = operation.rerunable === true && typeof onRerun === 'function'
      const isRerunning = canRerun && rerunning === operation.id
      const busy = Boolean(rerunning)
      const blocked = busy || Boolean(lockReason)
      const rerunTitle = isRerunning
        ? '正在重跑…'
        : busy ? '已有重跑请求进行中'
          : lockReason || '用上次记录的参数重跑'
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
          h('span', { className: 'cadp-row-summary', title: operation.summary }, operation.summary)),
        h('div', { className: 'cadp-row-end' },
          h('span', {
            className: operation.ok ? 'cadp-row-ms' : 'cadp-row-ms cadp-row-ms-bad',
          }, `${operation.ms} ms`),
          canRerun ? h('button', {
            type: 'button',
            className: 'cadp-row-rerun',
            onClick: () => onRerun(operation),
            disabled: blocked,
            title: rerunTitle,
            'aria-label': isRerunning ? `正在重跑 ${operation.tool}` : `重跑 ${operation.tool}，用上次记录的参数`,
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

    function SnapshotSection({ snapshots, fallbackTask, activeJob, deletingTask, rerunning, restoringSnapshot, restorePhase, confirmRestore, onPreview, onConfirm, onCancel }) {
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
        : deletingTask ? '正在删除任务，暂不能回滚快照'
          : rerunning ? '有重跑请求进行中，暂不能回滚快照'
            : snapshots.busy === true ? '另一次快照回滚正在进行，等它完成'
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
    function CadPanel() {
      const { data, error, loading, manual, refreshedAt, flash, reloading, confirming, cancelling, exporting, diagnosing, rerunning, deletingTask, restoringSnapshot, restorePhase, restoreFailure, notice, load, requestReload, cancelJob, exportReport, downloadDiagnostics, rerunOperation, deleteTask, restoreSnapshot } = usePanelData()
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
      const closePreview = React.useCallback(() => setPreview(null), [])
      const rootRef = React.useRef(null)
      const drawingThumb = data?.drawingThumb ?? null
      const dshCheck = data?.dsh && typeof data.dsh === 'object' ? data.dsh : null
      const plots = data?.plots ?? []
      const operations = data?.operations ?? []
      // Host-advertised A1 slice; an older host omits it and the section stays
      // hidden instead of rendering a dead list.
      const snapshots = data && data.snapshots && typeof data.snapshots === 'object' && !Array.isArray(data.snapshots)
        ? data.snapshots
        : null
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
      const taskCommands = data && typeof data.taskCommands === 'object' && !Array.isArray(data.taskCommands)
        ? data.taskCommands
        : null
      const taskCommandList = React.useMemo(() => {
        if (!canRerun || !taskCommands || taskFilter === TASK_FILTER_ALL) return []
        const list = taskCommands[taskFilter]
        if (!Array.isArray(list)) return []
        return list.filter(command => command && typeof command.operationId === 'string' && command.operationId)
      }, [canRerun, taskCommands, taskFilter])
      // Chips and row buttons are disabled while a long job runs: a rerun queues
      // another worker call, and stacking it behind a batch would only fight for
      // AutoCAD. A task delete or a snapshot restore in flight also blocks reruns
      // (and vice versa in usePanelData): those rewrite the same files/folders.
      const commandsLocked = Boolean(data?.activeJob)
      const rerunBusy = Boolean(rerunning)
      const restoreInFlight = Boolean(restoringSnapshot)
      const snapshotBusyLabel = restoreInFlight
        ? (restorePhase === 'preview' ? '正在预演快照' : '正在回滚快照')
        : ''
      const timelineLockReason = commandsLocked
        ? '有长任务进行中，暂不能重跑'
        : deletingTask ? '正在删除任务，暂不能重跑'
          : restoreInFlight ? `${snapshotBusyLabel}，暂不能重跑` : ''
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
      // it must not race a long job, a rerun, a snapshot restore or another
      // delete request.
      const deleteDisabled = Boolean(data?.activeJob) || Boolean(deletingTask) || Boolean(rerunning) || Boolean(restoringSnapshot)
      const deleteTitle = commandsLocked
        ? '有长任务进行中，暂不能删除任务'
        : rerunning ? '有重跑请求进行中，暂不能删除任务'
          : restoringSnapshot ? `${restorePhase === 'preview' ? '正在预演快照' : '正在回滚快照'}，暂不能删除任务`
            : `删除任务「${selectedTask ?? ''}」（会先二次确认）`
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
      const noticeIsWarning = notice.startsWith('⚠ ')

      // Keep the list behind the preview from scrolling under the dialog.
      React.useEffect(() => {
        const root = rootRef.current
        if (!root) return undefined
        if (!preview) return undefined
        const previous = root.style.overflowY
        root.style.overflowY = 'hidden'
        return () => { root.style.overflowY = previous }
      }, [preview])

      return h(React.Fragment, null,
        h('style', { key: 'cadp-style' }, PANEL_CSS),
        h('div', { className: 'cadp-root', ref: rootRef },
          h('div', { className: 'cadp-wrap' },
            h('div', { className: 'cadp-head' },
              h('div', { className: 'cadp-brand' },
                h('div', { className: 'cadp-brand-icon' },
                  h('svg', { width: 21, height: 21, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
                    h('rect', { x: 2.8, y: 4.8, width: 18.4, height: 14.4, rx: 2 }),
                    h('path', { d: 'M7 15.5v-7h3.1l2.2 2.7 2.2-2.7H18v7M7 11.6h3.1M13.9 11.6H18' }))),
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
                  // host also refuses with 409).
                  disabled: reloading || Boolean(restoringSnapshot),
                  title: confirming
                    ? '会先检查：有长任务/工具正在执行或回滚快照时拒绝（409）；空闲时会短暂停用插件并中断正在执行的 CAD 调用，再点一次确认'
                    : restoringSnapshot
                      ? `${snapshotBusyLabel}，等它完成后再重载插件`
                      : '停用并重新启用 dsh-auto-cad，然后刷新页面（有 CAD 操作在执行时会拒绝）',
                }, h(ReloadIcon, { spinning: reloading }), h('span', null, reloading ? '重载中…' : confirming ? '确认重载？' : '重载插件')))),
            h(HealthBar, { health: data?.health }),
            h(ActiveJobCard, { job: data?.activeJob, cancelling, onCancel: cancelJob }),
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
              h('span', null, `面板数据读取失败：${error}。可点「刷新」重试；如果一直失败，确认插件已启用并刷新页面。`)) : null,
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
                `删除任务「${confirmDeleteTask}」？默认只从面板移除记录；也可以连同 CAD输出/${confirmDeleteTask}/ 的输出文件一起删除。`),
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
              h('button', {
                type: 'button',
                disabled: deleteDisabled,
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
              const runningThis = rerunning === commandId
              const disabled = rerunBusy || commandsLocked || Boolean(deletingTask) || Boolean(restoringSnapshot)
              const toolLabel = String(command.tool ?? '').replace(/^cad_/, '') || '命令'
              const summaryText = typeof command.summary === 'string' ? command.summary : ''
              const label = summaryText ? `${toolLabel} · ${summaryText}` : toolLabel
              const text = runningThis ? `${toolLabel} · 重跑中…` : label
              const title = runningThis
                ? '正在重跑…'
                : commandsLocked
                  ? '有长任务进行中，暂不能重跑'
                  : deletingTask ? '正在删除任务，暂不能重跑'
                    : restoringSnapshot ? `${snapshotBusyLabel}，暂不能重跑`
                      : rerunBusy ? '已有重跑请求进行中' : '用上次记录的参数重跑'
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
              rerunning,
              restoringSnapshot,
              restorePhase,
              confirmRestore,
              onPreview: requestRestorePreview,
              onConfirm: applyRestore,
              onCancel: cancelRestore,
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
                    onRerun: canRerun ? rerunOperation : null,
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
          ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, CadPanel)),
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
      // cannot see (e.g. sections accidentally placed outside .cadp-wrap).
      __test: { CadPanel, StatsSection, HealthBar, SnapshotSection, formatMilliseconds, formatPercent },
    }
  },
})

