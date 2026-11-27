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

    /** 诊断用：提取 turn id。data.turn 非单调，只用于日志，不参与对齐判定。 */
    function turnOf(entry) {
      var data = entry === undefined || entry === null || entry.event === undefined
        ? undefined : entry.event.data
      if (data === undefined || data === null) return -1
      return typeof data.turn === 'number' ? data.turn : -1
    }

    /**
     * 给一个会话的事件窗口装上预算控制。
     * @param eventSource - 该会话的 MutableSessionEventSource（binding.eventSource）。
     * @param session - 该会话对象（binding.session），用于读取流式状态与回拨游标。
     * @param config - 已归一化的配置。
     * @returns 卸载函数；重复调用安全。
     */
    function installWindow(eventSource, session, config) {
      if (eventSource === undefined || eventSource === null) return function () {}
      if (eventSource.__dshSessionWindow === true) return function () {}

      var residentBytes = 0
      var suspended = false
      var disposed = false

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
        // 整页替换（打开会话、重建历史）后立刻按预算裁一次：首屏一次拉回的
        // 历史可能是几十 MB，不在这里裁就要等下一次 append 才处理，而用户
        // 打开长会话时最痛的正是「首屏卡住」这一刻。这是冷路径。
        trim()
        return result
      }

      eventSource.settleAssistant = function settleAssistant(attemptId, entry) {
        var result = originalSettle.call(this, attemptId, entry)
        residentBytes = sumBytes(this.getSnapshot().entries)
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
      return {
        enabled: source.enabled === false ? false : DEFAULTS.enabled,
        maxBytes: Math.floor(maxBytes),
        targetRatio: ratio,
        minKept: Math.floor(minKept),
        minFreeRatio: minFreeRatio,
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

      /** 对单个 binding 安装；重复调用安全。 */
      function adopt(binding) {
        if (binding === undefined || binding === null) return
        var source = binding.eventSource
        if (source === undefined || source === null) return
        if (installed.has(source)) return
        installed.add(source)
        disposals.push(installWindow(source, binding.session, config))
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
    }
    return module.exports
  },
})
