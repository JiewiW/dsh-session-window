/**
 * dsh-session-window — client half.
 *
 * DSH 常开时，会话历史会随对话工作源源不断流进浏览器：
 * `MutableSessionEventSource` 的 append/prepend 只增不删，全代码没有任何
 * evict / trim / maxWindow，窗口无上限。而正文没有虚拟化——每条 surface
 * 事件都会物化成 chat node 与 DOM，所以开着越久越卡，直到只能重开页面。
 *
 * 本插件给「常驻事件窗口」加一个字节预算：超过预算时从最老一端丢弃，
 * 并置 hasMore 让「加载更早历史」与右侧轮次导航条仍能把内容拉回来。
 *
 * ── 为什么按字节而不是条数 ──────────────────────────────────────────────
 * 实测 176 个会话：6382 条事件的会话只有 11.3MB，615 条的却有 19.8MB；
 * 同样 105 条事件，轻会话 0.61MB、重会话 3.38MB，差 5.5 倍。条数与体量
 * 几乎不相关，按条数封顶会漏掉「单条工具结果巨大」那类会话。
 *
 * ── 为什么预算只计「可渲染」字节 ────────────────────────────────────────
 * 窗口里 `trace/*`（dsh-derive-watcher 写入的 ignorable 事件）与
 * `semantic-watcher/*` 实测占 91.6%~95.2%（大会话 52.12MB 中 trace
 * 47.74MB，可见事件仅 4.17MB = 8.0%）。它们不进 chat 节点树、不产生任何
 * DOM，却会把预算吃光，于是真正的内容被当成超重裁掉，而保留下来的部分
 * 里仍有九成是噪音（实测保留 1547 条 / 1.400MB，其中可见事件仅 27 条 /
 * 68.3KB = 4.76%）。所以 ignorable 条目恒计 0 字节：多数会话因此根本
 * 不再触发裁剪。
 *
 * ── 为什么按 turn/start 对齐 ────────────────────────────────────────────
 * 旧做法靠 `data.turn` 相等性向前回溯 turn 边界，但日志中 data.turn 非
 * 单调：`semantic-watcher/*` 会带着陈旧 turn 值落在新 turn 之后（实测
 * seq 25644/25645 标 turn=3，而 turn=4 已从 seq 24948 开始）。回溯在半路
 * 撞上陈旧标记就停住，没回到真实起点，结果 `turn/start` 被裁掉、turn 内容
 * 留下 —— 表现为「有内容在跑、上文全没」，而且因为折叠条挂不到已被裁掉的
 * `turn/start` 上，连可展开的把手都没有。改以 `turn/start` 事件本身为唯一
 * 可信锚点后，窗口第一件事永远是某个 turn 的起点。
 *
 * ── 为什么流式期间暂停 ──────────────────────────────────────────────────
 * 流式巨型输出实为多条小 transient 行（每收一个 chunk 产出一条 delta 型
 * transient entry），尾部单条从不超重，若此时照常裁剪，裁剪速度会远快于
 * transient 累积速度，历史被逐轮啃光。`activeAttempt` / `retainedAttempt`
 * 非空期间完全跳过裁剪，settlement 把 transient 合并成 durable 后恢复。
 *
 * 格式说明：dsh 的 web client 模块必须手写
 * `window.__ModuleLoader__.load({ id, factory })` 外壳。打包器把各插件的
 * client.js 原样拼进 `/plugins/??` combo，不会再补函数壳；若在文件顶层
 * 直接 `return {...}`，拼进 bundle 后会落在脚本顶层作用域 →
 * `SyntaxError: Illegal return statement` → 整个 client bundle 解析失败 →
 * 页面「Failed to load plugins」。故此处必须保持 shell 形态。
 *
 * @module dsh-session-window
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-window',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    // ---- 默认配置（可由 cordis.patch.yml 的 config 覆盖） ----
    var DEFAULTS = {
      // 常驻窗口可渲染字节上限；<= 0 关闭裁剪。2MB ≈ 256K 上下文，留一点余量。
      maxBytes: 2 * 1024 * 1024,
      // 裁剪目标：丢到「预算 × 该比例」以下，避免每次 append 都触发一次裁剪。
      targetRatio: 0.7,
      // 裁剪后至少保留的条目数；不足则放弃本次裁剪。
      minKept: 2,
      // turn 对齐后至少要释放掉预算的这个比例才动手；不足则跳过本次裁剪，
      // 避免「对齐把边界拉回来 → 几乎没裁掉 → 下次 append 再算一遍」的抖动。
      minFreeRatio: 0.15,
      // 关闭后本插件完全不接管窗口。
      enabled: true,
      // 总结识别器（事件层）：按三条件精确识别每个 turn 的最终总结消息。
      summaryDetect: {
        enabled: true,
      },
      // 首行对齐滚动器（DOM 层）：答案文本首行触顶即钉住，用户滚回底部才恢复跟随。
      summaryPin: {
        enabled: true,
        // 兼容旧字段：legacy 模式下作为首行距顶留白；glyph 模式下仅用于 spacer 计算。
        topGap: 24,
        // glyph：用 Range 量首个字形的实际顶边对齐（默认，消除半行距/字号差异导致的“歪”）；
        // legacy：沿用旧行为，按首行父元素行盒顶对齐。
        alignMode: 'glyph',
        // glyph 模式下首行字形顶距 scroller 顶端的呼吸留白 px（与字号解耦）。
        visualGap: 24,
      },
    }

    /** 调试开关：console 输出识别统计与锁定事件（默认关闭）。 */
    var DEBUG = false

    /** 统一调试输出前缀。 */
    function debugLog() {
      if (!DEBUG) return
      var args = Array.prototype.slice.call(arguments)
      args.unshift('[dsh-session-window]')
      console.log.apply(console, args)
    }

    /** 读取一个 entry 是否可渲染（决定它是否占用常驻预算）。 */
    function entryCounts(entry) {
      if (entry === undefined || entry === null) return false
      var event = entry.event
      if (event !== undefined && event !== null && event.ignorable === true) return false
      return true
    }

    /** 一个 entry 的 JSON 字节数；序列化失败按 0 计。 */
    function entryBytes(entry) {
      try {
        var text = JSON.stringify(entry)
        return text === undefined ? 0 : text.length
      } catch (error) {
        return 0
      }
    }

    /** 计入预算的字节数：不可渲染条目（trace/* 等 ignorable）恒为 0。 */
    function entryCost(entry) {
      return entryCounts(entry) ? entryBytes(entry) : 0
    }

    /** 一组 entry 的预算占用。 */
    function sumBytes(entries) {
      var total = 0
      for (var index = 0; index < entries.length; index += 1) total += entryCost(entries[index])
      return total
    }

    /** 该 entry 是否是一个 turn 的起点。 */
    function isTurnStart(entry) {
      return entry !== undefined && entry !== null
        && entry.event !== undefined && entry.event !== null
        && entry.event.type === 'turn/start'
    }

    /** 该 entry 是否是用户消息（新一轮输入进入的最早信号）。 */
    function isUserMessage(entry) {
      return entry !== undefined && entry !== null
        && entry.event !== undefined && entry.event !== null
        && entry.event.type === 'user/message'
    }

    /** 诊断用：提取 turn id。data.turn 非单调，只用于日志，不参与对齐判定。 */
    function turnOf(entry) {
      var data = entry === undefined || entry === null || entry.event === undefined
        ? undefined : entry.event.data
      if (data === undefined || data === null) return -1
      return typeof data.turn === 'number' ? data.turn : -1
    }

    /**
     * 模块 A：总结识别器（事件层）。
     *
     * 三条件精确识别 turn 的最终总结，零误报：
     *   1. assistant/message 的 stopReason === "stop"（排除 toolUse 与 soft-cut 残留）；
     *   2. content 中无 tool-call 块；
     *   3. 同 turn 的 turn/end.data.reason.kind === "completed"。
     * 另要求 data.interrupted !== true（排除 interrupted 落盘）。
     *
     * durable 的 assistant/message 经 settleAssistant 进入，故 append 与
     * settleAssistant 两个入口都观察。ignorable 事件不参与。
     *
     * @returns {{observe:Function, isSummary:Function, stats:Function, dispose:Function}}
     */
    function createSummaryDetector(onConfirm) {
      /** seq/key -> { turn, seq, msgKey }；等待同 turn 的完成确认。 */
      var candidates = new Map()
      /** 已确认的总结锚点：key -> { turn, seq, msgKey }。 */
      var anchors = new Map()
      /** attemptId -> Set(msgKey)：settleAssistant 时清理同名 transient 候选。 */
      var transientByAttempt = new Map()
      var counters = { observed: 0, candidate: 0, confirmed: 0, dropped: 0, softCut: 0 }

      function keyOf(event, data) {
        if (data === undefined || data === null) return undefined
        if (typeof data.seq === 'number') return 'seq:' + data.seq
        if (typeof event.seq === 'number') return 'seq:' + event.seq
        var message = data.message
        if (message !== undefined && message !== null && message.id !== undefined) {
          return 'mid:' + message.id
        }
        return undefined
      }

      /**
       * 在线事件源喂进来的是 SessionEventLikeEntry 包装：
       *   { type: 'event', event: SessionEvent }  或  { type: 'transient', event: ... }
       * 离线回归喂的是扁平 SessionEvent。统一在此解包，识别器内部只认扁平事件。
       */
      function unwrap(entry) {
        if (entry === undefined || entry === null) return entry
        if (entry.event !== undefined && entry.event !== null
          && (entry.type === 'event' || entry.type === 'transient')) {
          return entry.event
        }
        return entry
      }

      function turnOfEvent(event) {
        var data = event === undefined || event === null ? undefined : event.data
        if (data === undefined || data === null) return -1
        return typeof data.turn === 'number' ? data.turn : -1
      }

      function isIgnorable(event) {
        return event !== undefined && event !== null && event.ignorable === true
      }

      function observeAssistant(event, attemptId) {
        if (event === undefined || event === null || isIgnorable(event)) return
        var data = event.data
        if (data === undefined || data === null) return
        var message = data.message
        if (message === undefined || message === null) return

        // 条件 1：stopReason === "stop"。soft-cut 残留为 undefined，在这里挡掉。
        var source = message.source
        var response = source === undefined || source === null ? undefined
          : source.replayState === undefined || source.replayState === null ? undefined
            : source.replayState.response
        var stopReason = response === undefined || response === null ? undefined : response.stopReason
        if (stopReason !== 'stop') {
          if (stopReason === undefined) counters.softCut += 1
          return
        }
        // interrupted 落盘排除。
        if (data.interrupted === true) return

        // 条件 2：content 中无 tool-call 块。compact stream 结构退化时按数组处理。
        var content = message.content
        if (!Array.isArray(content)) return
        for (var index = 0; index < content.length; index += 1) {
          var block = content[index]
          if (block !== undefined && block !== null && block.type === 'tool-call') return
        }

        var key = keyOf(event, data)
        if (key === undefined) return
        var turn = turnOfEvent(event)
        counters.candidate += 1
        candidates.set(key, { turn: turn, seq: typeof event.seq === 'number' ? event.seq : data.seq, msgKey: key, attemptId: attemptId })
        if (attemptId !== undefined && attemptId !== null) {
          var prior = transientByAttempt.get(attemptId)
          if (prior === undefined) {
            transientByAttempt.set(attemptId, new Set([key]))
          } else {
            prior.add(key)
          }
        }
        debugLog('candidate', { key: key, turn: turn, attemptId: attemptId })
      }

      function observe(entry, attemptId) {
        var event = unwrap(entry)
        if (event === undefined || event === null || isIgnorable(event)) return
        counters.observed += 1
        if (event.type === 'assistant/message') {
          observeAssistant(event, attemptId)
          return
        }
        if (event.type === 'turn/end') {
          var data = event.data
          var reason = data === undefined || data === null ? undefined : data.reason
          var completed = reason !== undefined && reason !== null && reason.kind === 'completed'
          var turn = turnOfEvent(event)
          var toRemove = []
          candidates.forEach(function (candidate, key) {
            if (candidate.turn !== turn) return
            toRemove.push(key)
            if (completed) {
              anchors.set(key, candidate)
              counters.confirmed += 1
              // 决策②：统计走 client console（跳过 client→host 上报）。
              // 每 turn 仅一次，开销可忽略；无条件输出以便用户核对识别结果。
              if (typeof console !== 'undefined' && typeof console.info === 'function') {
                console.info('[dsh-session-window] summary anchor confirmed', {
                  turn: candidate.turn, seq: candidate.seq,
                  counters: { observed: counters.observed, candidate: counters.candidate,
                    confirmed: counters.confirmed, dropped: counters.dropped, softCut: counters.softCut },
                })
              }
              debugLog('summary anchor confirmed', candidate)
            } else {
              counters.dropped += 1
              debugLog('candidate dropped (turn/end not completed)', candidate)
            }
          })
          for (var index = 0; index < toRemove.length; index += 1) candidates.delete(toRemove[index])
          // 本轮确认了总结锚点且 turn 正常完成：通知模块 B 定位总结首行。
          if (completed && toRemove.length > 0 && typeof onConfirm === 'function') {
            onConfirm()
          }
        }
      }

      /** settleAssistant 时按 attemptId 清理同名 transient 候选，避免残留。 */
      function dropTransient(attemptId) {
        if (attemptId === undefined || attemptId === null) return
        var keys = transientByAttempt.get(attemptId)
        if (keys === undefined) return
        keys.forEach(function (key) { candidates.delete(key) })
        transientByAttempt.delete(attemptId)
      }

      /** replace（重开会话/重建历史）清空全部状态；prepend 不动。 */
      function reset() {
        candidates.clear()
        anchors.clear()
        transientByAttempt.clear()
        counters = { observed: 0, candidate: 0, confirmed: 0, dropped: 0, softCut: 0 }
      }

      function isSummary(seqOrKey) {
        if (typeof seqOrKey === 'number') return anchors.has('seq:' + seqOrKey)
        if (typeof seqOrKey === 'string') return anchors.has(seqOrKey) || anchors.has('seq:' + seqOrKey)
        return false
      }

      function stats() {
        return {
          counters: { observed: counters.observed, candidate: counters.candidate, confirmed: counters.confirmed, dropped: counters.dropped, softCut: counters.softCut },
          anchors: Array.from(anchors.values()),
          pending: Array.from(candidates.values()),
        }
      }

      return { observe: observe, dropTransient: dropTransient, reset: reset, isSummary: isSummary, stats: stats }
    }

    /**
     * 模块 B：总结首行对齐滚动器（DOM 层，方案 B）。
     *
     * 流式输出过程中不干预滚动（交给内核原生跟随）。当一轮 turn 结束、
     * 模块 A 确认总结锚点后，由 notifyTurnEnd() 触发：把当前会话最后一个
     * response 节点（即总结 text）的首行滚到距顶 topGap 处。为对抗 turn 结束
     * 瞬间内核 followTail 可能的回底，在一个短 rAF 窗口内持续覆写，随后停止。
     * 用户主动滚动（wheel/touchstart/scroller 内 pointerdown）时立即放弃本次定位。
     *
     * 依据：内核把一轮回复的所有内容（含中间步骤正文与最终总结）都渲染成
     * assistant-step 节点，无独立总结节点类型；但 turn 结束后最后一个
     * data-chat-group-part="response" 节点即总结 text（已实测验证）。
     *
     * 滚动空间（v0.2.1 根因修复）：总结是会话最后一块内容，其下方空间不足以把
     * 首行推到顶部——3099 逐帧实测：需总结高 ≥ 视口高 − topGap（≈805px），常见
     * 总结仅 24~240px，scrollTop 写到最大值仍差数百 px。此前两轮修「选节点 /
     * 排除 reasoning」均无效，因为节点从未选错。现钉住期间用 CSS 给目标座位补
     * padding-bottom（spacer），窗口结束后保留，直到新一轮 / 用户让出 / 换会话。
     *
     * @param config - normalizeConfig 的结果。
     * @returns {{setSession:Function, beginTurn:Function, clearSpacer:Function, notifyTurnEnd:Function, dispose:Function, stats:Function}}
     */
    function createSummaryPinner(config) {
      var topGap = config.summaryPin.topGap
      var alignMode = config.summaryPin.alignMode
      var visualGap = config.summaryPin.visualGap
      var sessionId = undefined
      var disposed = false
      var rafId = 0
      var mutationObserver = null
      var resizeObserver = null
      /** 用户主动滚动后放弃本次定位。 */
      var userOverride = false
      /** 总结定位的 rAF 覆写窗口截止时间；0 表示未在定位。 */
      var pinUntil = 0
      /** 本次定位的目标首行元素。 */
      var pinTarget = null
      /** 目标座位的 data-chat-node-key，用于节点被 React 换实例后重查。 */
      var pinKey = null
      var stats = { detected: 0, locks: 0, writes: 0, yields: 0, releases: 0, rebinds: 0 }

      function onUserInput(event) {
        // pointerdown 只在会话滚动区内发起才算用户滚动意图；在输入框打字、
        // 点侧栏按钮不应取消钉住（实测：window 级 keydown 会被合成键盘事件触发）。
        if (event !== undefined && event !== null && event.type === 'pointerdown') {
          var scroller = findScroller()
          if (scroller === undefined || !scroller.contains(event.target)) return
        }
        userOverride = true
        stats.lastYield = { type: event && event.type, target: event && event.target && (event.target.tagName + (event.target.getAttribute && event.target.getAttribute('data-dsh-part') ? '[' + event.target.getAttribute('data-dsh-part') + ']' : '')), trusted: event ? event.isTrusted : null, t: Math.round(performance.now()) }
        pinUntil = 0
        pinTarget = null
        pinKey = null
        clearSpacer()
        stats.yields += 1
        debugLog('pinner yield to user input')
      }

      // ---- 总结下方滚动空间（spacer）----
      // 总结是会话最后一块内容，其下方空间不足以把首行推到顶部（实测：需总结高 ≥ 视口高 − topGap）。
      // 用 CSS 规则 + 目标座位上的 data 属性/CSS 变量补 padding-bottom，不插入 DOM 节点、
      // 不触碰 React 管理的子树；窗口结束/用户让出/换会话时移除。
      var PIN_STYLE_ID = 'dsh-session-window-pin-style'
      var SPACER_ATTR = 'data-dsh-sw-pin-spacer'
      var SPACER_VAR = '--dsh-sw-pin-spacer'
      var pinStyleEl = null

      function ensurePinStyle() {
        if (pinStyleEl !== null && pinStyleEl.isConnected) return
        if (typeof document === 'undefined') return
        var existing = document.getElementById(PIN_STYLE_ID)
        if (existing !== null) { pinStyleEl = existing; return }
        pinStyleEl = document.createElement('style')
        pinStyleEl.id = PIN_STYLE_ID
        pinStyleEl.textContent = '[' + SPACER_ATTR + ']{padding-bottom:var(' + SPACER_VAR + ',0px) !important;}'
        ;(document.head || document.documentElement).appendChild(pinStyleEl)
      }

      function applySpacer(target, need) {
        ensurePinStyle()
        target.setAttribute(SPACER_ATTR, '')
        target.style.setProperty(SPACER_VAR, Math.max(0, Math.round(need)) + 'px')
      }

      function clearSpacer() {
        if (typeof document === 'undefined') return
        var nodes = document.querySelectorAll('[' + SPACER_ATTR + ']')
        for (var index = 0; index < nodes.length; index += 1) {
          nodes[index].removeAttribute(SPACER_ATTR)
          nodes[index].style.removeProperty(SPACER_VAR)
        }
      }

      function isVisible(element) {
        if (element === undefined || element === null) return false
        var rect = element.getBoundingClientRect ? element.getBoundingClientRect() : undefined
        return rect !== undefined && rect.width > 0 && rect.height > 0
      }

      /** 找当前会话的主 scroller；作用域用 data-conversation-session 收窄。 */
      function findScroller() {
        if (typeof document === 'undefined') return undefined
        var all = document.querySelectorAll('[data-conversation-scroll]')
        var fallback = undefined
        for (var index = 0; index < all.length; index += 1) {
          var node = all[index]
          if (!isVisible(node)) continue
          if (fallback === undefined) fallback = node
          if (sessionId === undefined || sessionId === null) continue
          var scope = node.closest ? node.closest('[data-conversation-session]') : undefined
          if (scope !== undefined && scope !== null && scope.getAttribute('data-conversation-session') === sessionId) {
            return node
          }
        }
        return fallback
      }

      /**
       * 找当前正在流式输出的答案根节点。
       * AssistantMarkdown 根带 data-streaming；ReasoningRow 的摘要也带
       * data-streaming，但它在 data-variant="think" 内，需排除。
       */
      /**
       * 找当前会话最后一个 response 节点（turn 结束后即总结 text）。
       * 排除 reasoning 组；取 DOM 顺序最后一个可见的 response。
       */
      function findSummaryRoot(scroller) {
        var seats = scroller.querySelectorAll('[data-chat-group-part="response"]')
        var last = undefined
        for (var index = 0; index < seats.length; index += 1) {
          var seat = seats[index]
          if (!isVisible(seat)) continue
          last = seat
        }
        return last
      }

      /** 找答案根内第一个可见文本行的元素，用于取首行上边缘。 */
      function findFirstLine(answerRoot) {
        if (typeof document === 'undefined' || document.createTreeWalker === undefined) return answerRoot
        var walker = document.createTreeWalker(answerRoot, NodeFilter.SHOW_TEXT, null, false)
        var textNode
        while ((textNode = walker.nextNode()) !== null) {
          var value = textNode.nodeValue
          if (value === undefined || value.trim() === '') continue
          var parent = textNode.parentElement
          if (parent === undefined || parent === null || !isVisible(parent)) continue
          if (parent.closest && parent.closest('[data-variant="think"]')) continue
          var seat = parent.closest ? parent.closest('[data-chat-group-part]') : undefined
          if (seat !== undefined && seat !== null
            && seat.getAttribute('data-chat-group-part') === 'reasoning') continue
          var rect = parent.getBoundingClientRect()
          if (rect.height <= 0) continue
          return parent
        }
        return answerRoot
      }

      /**
       * 量首个“字形”的顶边，而非父元素行盒顶。行盒顶含 half-leading，且不同
       * 元素（p/h2/strong）行高不同，直接对齐行盒顶会造成视觉上“歪/露出上一行”。
       * 用 Range 精确框住第一个非空白字符，取其 getBoundingClientRect().top，
       * 该值随字号/行高自动变化，无需读取任何字号配置数字。
       * @returns {number|null} 首字形顶边视口坐标；量不到返回 null。
       */
      function findFirstTextTop(answerRoot) {
        if (typeof document === 'undefined' || document.createTreeWalker === undefined) return null
        var walker = document.createTreeWalker(answerRoot, NodeFilter.SHOW_TEXT, null, false)
        var textNode
        while ((textNode = walker.nextNode()) !== null) {
          var value = textNode.nodeValue
          if (value === undefined || value.trim() === '') continue
          var parent = textNode.parentElement
          if (parent === undefined || parent === null || !isVisible(parent)) continue
          if (parent.closest && parent.closest('[data-variant="think"]')) continue
          var seat = parent.closest ? parent.closest('[data-chat-group-part]') : undefined
          if (seat !== undefined && seat !== null
            && seat.getAttribute('data-chat-group-part') === 'reasoning') continue
          var index = value.search(/\S/)
          if (index < 0) continue
          if (typeof document.createRange !== 'function') return parent.getBoundingClientRect().top
          var range = document.createRange()
          range.setStart(textNode, index)
          range.setEnd(textNode, index + 1)
          var rect = range.getBoundingClientRect()
          if (rect.height <= 0) continue
          return rect.top
        }
        return null
      }

      function tick() {
        if (disposed) return
        rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(tick) : 0
        // 方案 B：只在总结定位窗口内覆写；窗口外完全不干预滚动。
        if (pinUntil === 0 || Date.now() >= pinUntil) {
          if (pinUntil !== 0) {
            pinUntil = 0
            // 注意：spacer 保留。窗口关闭后若移除 padding，页面高度缩回、scrollTop 被 clamp，
            // 总结会再次掉下去（与原 bug 同机制）。spacer 由下一轮 notifyTurnEnd / 用户让出 / 换会话清理。
            pinTarget = null
            stats.releases += 1
            debugLog('pinner summary pin window closed (spacer kept)')
          }
          return
        }
        if (userOverride || pinTarget === null) return

        var scroller = findScroller()
        if (scroller === undefined) return
        // 目标座位失联：transient→durable 转换时 React 会用同一 key 的新实例替换旧节点，
        // 此时按 key 重查而不是放弃；只有确实找不到才结束本次钉住。
        if (pinTarget.isConnected !== true) {
          var refound = pinKey !== null ? scroller.querySelector('[data-chat-node-key="' + pinKey + '"]') : null
          stats.rebinds += 1
          if (refound === null || !isVisible(refound)) { pinTarget = null; pinUntil = 0; clearSpacer(); return }
          pinTarget = refound
        }
        var scrollerRect = scroller.getBoundingClientRect()
        var targetRect = pinTarget.getBoundingClientRect()
        // 每帧重算 spacer。注意必须扣掉当前已生效的 padding：否则量到的是含 spacer 的盒子高度，
        // 第二帧算出 need=0 写回 0px，与第三帧的 709px 逐帧互斥（实测 15ms 一个来回）。
        var padNow = 0
        if (typeof getComputedStyle === 'function') {
          var padValue = parseFloat(getComputedStyle(pinTarget).paddingBottom)
          if (!isNaN(padValue)) padNow = padValue
        }
        var contentHeight = Math.max(0, targetRect.height - padNow)
        // glyph 模式字形顶要落在 visualGap 处；legacy 模式行盒顶落在 topGap 处。
        // spacer 仍需把总结整体推到足够高，两者用同一“目标顶距”基准。
        var targetTopGap = alignMode === 'legacy' ? topGap : visualGap
        var need = scrollerRect.height - targetTopGap - contentHeight
        applySpacer(pinTarget, need)
        stats.spacerPx = Math.max(0, Math.round(need))
        var measuredTop = null
        if (alignMode !== 'legacy') measuredTop = findFirstTextTop(pinTarget)
        if (measuredTop === null) {
          // legacy 模式或量不到字形时回退到父元素行盒顶。
          var firstLine = findFirstLine(pinTarget)
          var lineRect = firstLine.getBoundingClientRect()
          measuredTop = lineRect.top
        }
        var delta = measuredTop - scrollerRect.top - targetTopGap
        if (Math.abs(delta) > 0.5) {
          scroller.scrollTop = scroller.scrollTop + delta
          stats.writes += 1
        }
      }

      /**
       * turn 结束、模块 A 确认总结锚点后调用：把最后一个 response 节点
       * （总结 text）的首行滚到距顶 topGap 处，短窗口内覆写对抗内核回底。
       */
      function notifyTurnEnd() {
        if (disposed) return
        // 新一轮开始：复位用户让出标记；清掉上一轮的 spacer（新一轮内容会接在后面）。
        userOverride = false
        clearSpacer()
        var scroller = findScroller()
        if (scroller === undefined) return
        var summaryRoot = findSummaryRoot(scroller)
        if (summaryRoot === undefined) return
        pinTarget = summaryRoot
        // 诊断：记录本次锁定时选中的节点身份与当时 DOM 概况（只读，不影响行为）。
        var seatEl = summaryRoot.querySelector('[data-chat-node-key]') || summaryRoot.closest('[data-chat-node-key]')
        pinKey = seatEl ? seatEl.getAttribute('data-chat-node-key') : null
        var allSeats = scroller.querySelectorAll('[data-chat-group-part="response"]')
        stats.lastLock = {
          key: pinKey,
          turn: summaryRoot.getAttribute('data-chat-turn'),
          nSeats: allSeats.length,
          scrollTop: Math.round(scroller.scrollTop),
          scrollH: scroller.scrollHeight,
          t: Math.round(performance.now()),
        }
        // 600ms 覆写窗口：足够压住 turn 结束瞬间的内核 followTail 回底。
        // 窗口关闭后 spacer 保留（见上方「滚动空间」说明），位置不会回落。
        pinUntil = Date.now() + 600
        stats.locks += 1
        debugLog('pinner summary pin start', { sessionId: sessionId })
      }

      function observeDom() {
        if (typeof document === 'undefined' || document.body === undefined) return
        if (typeof MutationObserver === 'function') {
          mutationObserver = new MutationObserver(function () {
            // DOM 变化只用来唤醒；真正的写入统一走 rAF，避免同帧抖动。
            stats.detected += 1
          })
          mutationObserver.observe(document.body, { childList: true, subtree: true })
        }
        if (typeof ResizeObserver === 'function') {
          resizeObserver = new ResizeObserver(function () {
            stats.detected += 1
          })
          resizeObserver.observe(document.body)
        }
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(tick)
        }
        // 不监听 keydown：在输入框打字不应取消钉住；window 级 keydown 会被合成键盘事件触发
        // （实测 userOverride 在无输入时自行变 true）。pointerdown 在 onUserInput 内按 scroller 收窄。
        var events = ['wheel', 'touchstart', 'pointerdown']
        for (var index = 0; index < events.length; index += 1) {
          window.addEventListener(events[index], onUserInput, { passive: true })
        }
      }

      function dispose() {
        if (disposed) return
        disposed = true
        if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        if (mutationObserver !== null) mutationObserver.disconnect()
        if (resizeObserver !== null) resizeObserver.disconnect()
        clearSpacer()
        var events = ['wheel', 'touchstart', 'pointerdown']
        for (var index = 0; index < events.length; index += 1) {
          window.removeEventListener(events[index], onUserInput, { passive: true })
        }
      }

      observeDom()

      return {
        setSession: function (id) {
          if (sessionId !== id) {
            // 换会话：复位定位状态，避免跨会话残留的覆写或损坏滚动位置。
            userOverride = false
            pinUntil = 0
            pinTarget = null
            pinKey = null
            clearSpacer()
          }
          sessionId = id
        },
        /** 新一轮开始：结束当前钉住并清 spacer。 */
        beginTurn: function () {
          pinUntil = 0
          pinTarget = null
          pinKey = null
          clearSpacer()
        },
        clearSpacer: clearSpacer,
        notifyTurnEnd: notifyTurnEnd,
        dispose: dispose,
        stats: function () {
          return { pinning: pinUntil !== 0, userOverride: userOverride, topGap: topGap, alignMode: alignMode, visualGap: visualGap, sessionId: sessionId, counters: {
            detected: stats.detected, locks: stats.locks, writes: stats.writes,
            yields: stats.yields, releases: stats.releases, rebinds: stats.rebinds,
          }, lastLock: stats.lastLock === undefined ? null : stats.lastLock,
          lastYield: stats.lastYield === undefined ? null : stats.lastYield,
          spacerPx: stats.spacerPx === undefined ? 0 : stats.spacerPx }
        },
      }
    }

    /**
     * 给一个会话的事件窗口装上预算控制。
     * @param eventSource - 该会话的 MutableSessionEventSource（binding.eventSource）。
     * @param session - 该会话对象（binding.session），用于读取流式状态与回拨游标。
     * @param config - 已归一化的配置。
     * @returns 卸载函数；重复调用安全。
     */
    function installWindow(eventSource, session, config, pinner) {
      if (eventSource === undefined || eventSource === null) return function () {}
      if (eventSource.__dshSessionWindow === true) return function () {}

      var residentBytes = 0
      var suspended = false
      var disposed = false
      /** 模块 A：总结识别器实例（由 config.summaryDetect.enabled 控制）。
       *  确认总结锚点后回调模块 B 定位总结首行（方案 B）。 */
      var detector = config.summaryDetect.enabled
        ? createSummaryDetector(pinner !== undefined ? function () { pinner.notifyTurnEnd() } : undefined)
        : undefined

      /** 流式期间暂停：activeAttempt / retainedAttempt 非空时完全不裁。 */
      function streaming() {
        var stream = session === undefined || session === null ? undefined : session.assistantStream
        if (stream === undefined || stream === null) return false
        return stream.activeAttempt !== undefined && stream.activeAttempt !== null
          || stream.retainedAttempt !== undefined && stream.retainedAttempt !== null
      }

      /**
       * 可渲染字节超预算时，从最老一端丢到 floor(maxBytes × targetRatio)，
       * 对齐到最近的 turn/start，并置 hasMore。
       * @returns 新的最老 entry；未裁剪时返回 null。
       */
      function trim() {
        if (disposed || suspended) return null
        if (config.maxBytes <= 0) return null
        if (residentBytes <= config.maxBytes) return null
        if (streaming()) return null

        var snapshot = eventSource.getSnapshot()
        var entries = snapshot.entries
        if (entries.length <= 1) return null

        var targetBytes = Math.floor(config.maxBytes * config.targetRatio)
        var needed = residentBytes - targetBytes
        var drop = 0
        var freed = 0
        while (drop < entries.length - 1 && freed < needed) {
          freed += entryCost(entries[drop])
          drop += 1
        }
        // 丢光「最后一条以外」的全部条目仍压不到目标 → 尾部自身超重，
        // 放弃本次裁剪，避免每次 append 都把用户拉回的旧页再次丢弃。
        if (freed < needed) return null
        if (drop <= 0) return null

        // 向前找最近一个 turn/start 作为新窗口起点。找不到边界就整轮放弃：
        // 宁可暂时不裁，也不能留下「有 turn 内容、无 turn 起点」的半截窗口。
        var aligned = drop
        while (aligned > 0 && !isTurnStart(entries[aligned])) aligned -= 1
        if (aligned <= 0) return null
        drop = aligned

        // 对齐会把边界往前拉，实际释放量可能远小于目标（极端情况：单个 turn
        // 本身就接近预算，回退后几乎没裁掉）。此时若照常裁剪，每次 append 都
        // 会重算一遍却裁不动，形成无效裁剪抖动。要求至少释放 minFreeRatio 的
        // 预算才动手；否则等尾部继续长大、turn 自然滑出窗口后再裁。
        var alignedFreed = 0
        for (var index = 0; index < drop; index += 1) alignedFreed += entryCost(entries[index])
        if (alignedFreed < config.maxBytes * config.minFreeRatio) return null

        var kept = entries.slice(drop)
        if (kept.length < config.minKept) return null

        var head = kept[0]
        residentBytes = sumBytes(kept)

        // 直接替换窗口内容。MutableSessionEventSource 的 publish 会带上
        // replace 变更，订阅方（ui-conversation）据此重建视图。
        var leafEntries = kept
        eventSource.window = {
          kind: 'leaf',
          entries: leafEntries,
          length: leafEntries.length,
        }
        eventSource.publish(true, { kind: 'replace', entries: leafEntries })

        // 回拨渲染层基序号，让「加载更早」从新的最老条目往前翻。
        var seq = head.event === undefined ? undefined : head.event.seq
        if (typeof seq === 'number') {
          if (session !== undefined && session !== null && 'baseSeq' in session) session.baseSeq = seq
          // 同步回拨网关层一等游标：RemoteJournalStream.prepend 会把「不早于
          // firstCursor」的条目整体过滤成空页，只回拨 baseSeq 而不动
          // firstCursor 时，loadOlder / loadThrough 拉回的页全部被过滤成空，
          // 表现为「加载更早」点了没反应，刷新重建 Session 后才恢复。
          var events = session === undefined || session === null ? undefined : session.events
          if (events !== undefined && events !== null) events.firstCursor = seq
        }
        return head
      }

      // ---- 记账：包住四个改动窗口的方法 ----
      var originalAppend = eventSource.append
      var originalPrepend = eventSource.prepend
      var originalReplace = eventSource.replace
      var originalSettle = eventSource.settleAssistant

      eventSource.append = function append(entry) {
        var result = originalAppend.call(this, entry)
        residentBytes += entryCost(entry)
        // 模块 A：transient 与 durable 的 assistant/message 都经 append 进入。
        if (detector !== undefined) {
          var appended = Array.isArray(entry) ? entry : [entry]
          for (var index = 0; index < appended.length; index += 1) {
            detector.observe(appended[index], undefined)
          }
        }
        // 新一轮开始（用户消息 / turn/start 进入）：立刻清掉上一轮总结下方的 spacer，
        // 否则 padding 会把新消息往下推出一大段空白。
        if (pinner !== undefined) {
          var items = Array.isArray(entry) ? entry : [entry]
          for (var i = 0; i < items.length; i += 1) {
            if (isTurnStart(items[i]) || isUserMessage(items[i])) { pinner.beginTurn(); break }
          }
        }
        trim()
        return result
      }

      eventSource.prepend = function prepend(entries, hasMore) {
        var result = originalPrepend.call(this, entries, hasMore)
        residentBytes += sumBytes(entries)
        // 用户显式加载历史后停用自动裁剪，直到整页 replace（重开会话/重建历史）
        // 恢复：裁剪从最老端开刀，而 prepend 正把页加到最老端，不挂起就会
        // 「拉回即被裁掉」，按钮永远打不开。
        suspended = true
        return result
      }

      eventSource.replace = function replace(entries, hasMore) {
        var result = originalReplace.call(this, entries, hasMore)
        residentBytes = sumBytes(entries)
        suspended = false
        // 模块 A：整页 replace 重建历史，候选/锚点全部清空（prepend 不碰）。
        if (detector !== undefined) detector.reset()
        // 整页替换（打开会话、重建历史）后立刻按预算裁一次：首屏一次拉回的
        // 历史可能是几十 MB，不在这里裁就要等下一次 append 才处理，而用户
        // 打开长会话时最痛的正是「首屏卡住」这一刻。这是冷路径。
        trim()
        return result
      }

      eventSource.settleAssistant = function settleAssistant(attemptId, entry) {
        var result = originalSettle.call(this, attemptId, entry)
        residentBytes = sumBytes(this.getSnapshot().entries)
        // 模块 A：durable assistant/message 经 settleAssistant 进入；同名 transient
        // 候选先按 attemptId 清理，再观察 durable 事件。
        if (detector !== undefined) {
          detector.dropTransient(attemptId)
          detector.observe(entry, attemptId)
        }
        return result
      }

      eventSource.__dshSessionWindow = true
      residentBytes = sumBytes(eventSource.getSnapshot().entries)

      return function dispose() {
        if (disposed) return
        disposed = true
        eventSource.append = originalAppend
        eventSource.prepend = originalPrepend
        eventSource.replace = originalReplace
        eventSource.settleAssistant = originalSettle
        try {
          delete eventSource.__dshSessionWindow
        } catch (error) {
          eventSource.__dshSessionWindow = false
        }
      }
    }

    /** 归一化外部传入的配置。 */
    function normalizeConfig(raw) {
      var source = raw === undefined || raw === null ? {} : raw
      var maxBytes = source.maxBytes
      if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes)) {
        var megabytes = source.maxMegabytes
        maxBytes = typeof megabytes === 'number' && Number.isFinite(megabytes)
          ? megabytes * 1024 * 1024
          : DEFAULTS.maxBytes
      }
      var ratio = source.targetRatio
      if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
        ratio = DEFAULTS.targetRatio
      }
      var minKept = source.minKept
      if (typeof minKept !== 'number' || !Number.isFinite(minKept) || minKept < 1) {
        minKept = DEFAULTS.minKept
      }
      var minFreeRatio = source.minFreeRatio
      if (typeof minFreeRatio !== 'number' || !Number.isFinite(minFreeRatio)
        || minFreeRatio < 0 || minFreeRatio >= 1) {
        minFreeRatio = DEFAULTS.minFreeRatio
      }
      var rawDetect = source.summaryDetect === undefined || source.summaryDetect === null
        ? {} : source.summaryDetect
      var rawPin = source.summaryPin === undefined || source.summaryPin === null
        ? {} : source.summaryPin
      var pinTopGap = rawPin.topGap
      if (typeof pinTopGap !== 'number' || !Number.isFinite(pinTopGap) || pinTopGap < 0) {
        pinTopGap = DEFAULTS.summaryPin.topGap
      }
      var pinVisualGap = rawPin.visualGap
      if (typeof pinVisualGap !== 'number' || !Number.isFinite(pinVisualGap) || pinVisualGap < 0) {
        pinVisualGap = DEFAULTS.summaryPin.visualGap
      }
      var pinAlignMode = rawPin.alignMode
      if (pinAlignMode !== 'glyph' && pinAlignMode !== 'legacy') {
        pinAlignMode = DEFAULTS.summaryPin.alignMode
      }
      return {
        enabled: source.enabled === false ? false : DEFAULTS.enabled,
        maxBytes: Math.floor(maxBytes),
        targetRatio: ratio,
        minKept: Math.floor(minKept),
        minFreeRatio: minFreeRatio,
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
     * 插件入口。
     * @param ctx - 客户端 Cordis 上下文。
     * @param rawConfig - cordis.patch.yml 行上的 config。
     */
    function apply(ctx, rawConfig) {
      var config = normalizeConfig(rawConfig)
      if (!config.enabled) return

      /** 已装控制的 eventSource 集合（WeakSet 避免持有会话）。 */
      var installed = new WeakSet()
      /** 卸载函数集合，dispose 时统一清理。 */
      var disposals = []
      /** 模块 B：首行对齐滚动器（单例，跟随当前聚焦会话）。 */
      var pinner = config.summaryPin.enabled && typeof document !== 'undefined'
        ? createSummaryPinner(config) : undefined
      if (pinner !== undefined) {
        disposals.push(function disposePinner() { pinner.dispose() })
        window.__dshSessionWindowPinner = pinner
      }

      /** 对单个 binding 安装；重复调用安全。 */
      function adopt(binding) {
        if (binding === undefined || binding === null) return
        var source = binding.eventSource
        if (source === undefined || source === null) return
        // 模块 B：把当前会话 id 交给滚动器做作用域收窄。
        if (pinner !== undefined && binding.session !== undefined && binding.session !== null) {
          var sessionId = binding.session.id
          if (sessionId === undefined) sessionId = binding.session.sessionId
          if (sessionId !== undefined) pinner.setSession(sessionId)
        }
        if (installed.has(source)) return
        installed.add(source)
        disposals.push(installWindow(source, binding.session, config, pinner))
      }

      // 主通道：包住 binding()。任何消费方（ui-conversation 建视图、其他插件
      // 取会话）拿到 binding 的那一刻就完成安装，不依赖轮询。
      var sessions = ctx.sessions
      if (sessions === undefined || sessions === null) return
      var originalBinding = sessions.binding
      if (typeof originalBinding === 'function') {
        sessions.binding = function binding(id) {
          var record = originalBinding.call(this, id)
          adopt(record)
          return record
        }
        disposals.push(function restoreBinding() {
          sessions.binding = originalBinding
        })
      }

      // 兜底通道：binding 已在插件加载前建立过的会话，用 list 快照补装。
      var list = sessions.list
      if (list !== undefined && list !== null && typeof list.subscribe === 'function') {
        var scan = function scan() {
          var snapshot = list.getSnapshot()
          var ids = snapshot === undefined || snapshot === null ? [] : snapshot.ids
          if (!Array.isArray(ids)) return
          for (var index = 0; index < ids.length; index += 1) {
            var id = ids[index]
            var record = typeof originalBinding === 'function'
              ? originalBinding.call(sessions, id)
              : undefined
            adopt(record)
          }
        }
        scan()
        disposals.push(list.subscribe(scan))
      }

      ctx.effect(function () {
        return function cleanup() {
          for (var index = disposals.length - 1; index >= 0; index -= 1) {
            try {
              disposals[index]()
            } catch (error) {
              // 卸载失败不应阻断其余清理。
            }
          }
          disposals.length = 0
        }
      }, 'dsh-session-window')
    }

    exports.name = 'dsh-session-window'
    exports.inject = ['sessions']
    exports.apply = apply
    // 供测试直接引用内部工具（不参与 Loader 装配）。
    exports.__internal = {
      entryCounts: entryCounts,
      entryBytes: entryBytes,
      entryCost: entryCost,
      sumBytes: sumBytes,
      isTurnStart: isTurnStart,
      turnOf: turnOf,
      normalizeConfig: normalizeConfig,
      installWindow: installWindow,
      createSummaryDetector: createSummaryDetector,
      createSummaryPinner: createSummaryPinner,
    }
    return module.exports
  },
})
