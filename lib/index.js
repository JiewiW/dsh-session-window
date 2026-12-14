/**
 * dsh-session-window — host half.
 *
 * 这个插件的行为完全在浏览器侧（见 ./client）：它给每个会话的事件窗口
 * 加一个可渲染字节预算，超出时从最老一端裁剪并对齐到 turn/start。
 *
 * Host 半边只需要存在，让 Loader 有一行可挂载的模块；同时把实际生效的
 * 配置打到日志里，方便用户确认预算值，并提供一个只读的调试路由。
 *
 * @module dsh-session-window
 */

/** Loader 要求的插件名。 */
export const name = 'dsh-session-window'

/**
 * 本插件的行为全在浏览器侧，host 半边只提供可选的调试路由。Cordis 要求
 * 「先声明注入、再读属性」，否则读 ctx.webServer 会直接抛错；把 webServer
 * 列进 inject 后，缺失该服务的部署（例如无 Web 的 headless profile）会
 * 让本行保持等待而不是崩溃——这正是我们要的降级行为。
 */
export const inject = ['webServer']

/** 调试路由：报告当前插件版本与生效预算。 */
const ROUTE_PATH = '/plugins/session-window/info'

/** 默认设置（与 client 半边保持同一套值）。 */
const DEFAULTS = {
  enabled: true,
  maxBytes: 2 * 1024 * 1024,
  targetRatio: 0.7,
  minKept: 2,
  minFreeRatio: 0.15,
  summaryDetect: { enabled: true },
  summaryPin: { enabled: true, topGap: 24, alignMode: 'glyph', visualGap: 24 },
}

/**
 * 把外部配置归一成生效设置。
 * @param raw - patch 行上的 config。
 * @returns 归一后的设置。
 */
function normalize(raw) {
  const source = raw === undefined || raw === null ? {} : raw
  let maxBytes = source.maxBytes
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes)) {
    const megabytes = source.maxMegabytes
    maxBytes = typeof megabytes === 'number' && Number.isFinite(megabytes)
      ? megabytes * 1024 * 1024
      : DEFAULTS.maxBytes
  }
  let targetRatio = source.targetRatio
  if (typeof targetRatio !== 'number' || !Number.isFinite(targetRatio) || targetRatio <= 0 || targetRatio > 1) {
    targetRatio = DEFAULTS.targetRatio
  }
  let minKept = source.minKept
  if (typeof minKept !== 'number' || !Number.isFinite(minKept) || minKept < 1) minKept = DEFAULTS.minKept
  let minFreeRatio = source.minFreeRatio
  if (typeof minFreeRatio !== 'number' || !Number.isFinite(minFreeRatio)
    || minFreeRatio < 0 || minFreeRatio >= 1) {
    minFreeRatio = DEFAULTS.minFreeRatio
  }
  const rawDetect = source.summaryDetect === undefined || source.summaryDetect === null
    ? {} : source.summaryDetect
  const rawPin = source.summaryPin === undefined || source.summaryPin === null
    ? {} : source.summaryPin
  let pinTopGap = rawPin.topGap
  if (typeof pinTopGap !== 'number' || !Number.isFinite(pinTopGap) || pinTopGap < 0) {
    pinTopGap = DEFAULTS.summaryPin.topGap
  }
  let pinVisualGap = rawPin.visualGap
  if (typeof pinVisualGap !== 'number' || !Number.isFinite(pinVisualGap) || pinVisualGap < 0) {
    pinVisualGap = DEFAULTS.summaryPin.visualGap
  }
  let pinAlignMode = rawPin.alignMode
  if (pinAlignMode !== 'glyph' && pinAlignMode !== 'legacy') {
    pinAlignMode = DEFAULTS.summaryPin.alignMode
  }
  return {
    enabled: source.enabled === false ? false : DEFAULTS.enabled,
    maxBytes: Math.floor(maxBytes),
    targetRatio,
    minKept: Math.floor(minKept),
    minFreeRatio,
    summaryDetect: {
      enabled: rawDetect.enabled === false ? false : DEFAULTS.summaryDetect.enabled,
    },
    summaryPin: {
      enabled: rawPin.enabled === false ? false : DEFAULTS.summaryPin.enabled,
      topGap: Math.floor(pinTopGap),
      alignMode: pinAlignMode,
      visualGap: Math.round(pinVisualGap),
    },
  }
}

/**
 * 挂载 host 半边。
 * @param ctx - Cordis 上下文。
 * @param config - patch 行上的 config。
 */
export function apply(ctx, config) {
  const settings = normalize(config)
  ctx.logger?.info?.(
    `[dsh-session-window] resident window budget: ${settings.maxBytes} bytes`
    + ` (target ${Math.round(settings.targetRatio * 100)}%, minKept ${settings.minKept},`
    + ` minFree ${Math.round(settings.minFreeRatio * 100)}%)`
    + ` summaryDetect=${settings.summaryDetect.enabled}`
    + ` summaryPin=${settings.summaryPin.enabled}(topGap=${settings.summaryPin.topGap},`
    + ` alignMode=${settings.summaryPin.alignMode}, visualGap=${settings.summaryPin.visualGap})`,
  )

  const webServer = ctx.webServer
  if (webServer === undefined || webServer === null) return
  if (typeof webServer.register !== 'function') return

  try {
    webServer.register({
      path: ROUTE_PATH,
      method: 'GET',
      handler: (req, res) => {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(JSON.stringify({ name, ...settings }))
      },
    })
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-session-window] debug route not registered: ${error?.message ?? error}`)
  }
}
