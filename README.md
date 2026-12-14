# dsh-session-window

给 DSH 的**常驻会话事件窗口**加一个字节预算。DSH 常开时历史会不断流进浏览器，
这个插件在超过预算时从最老一端裁剪，并对齐到 `turn/start`，让长会话不再越用越卡。

A byte budget for DSH's resident session event window.

## 解决什么问题

DSH 的客户端事件窗口只增不删：`MutableSessionEventSource` 的 `append` / `prepend`
永远 `concat`，全代码没有任何 evict / trim / maxWindow。而聊天正文没有虚拟化——
每条 surface 事件都会物化成 chat node 和 DOM。于是**开着越久越卡，直到只能重开页面**。

折叠（把过程收起来）帮不上忙：它只给节点加 `hidden` 属性，DOM 节点照样创建、
照样占内存。

## 三个关键设计

### 1. 按字节封顶，不按条数

实测 176 个会话：6382 条事件的会话只有 11.3 MB，615 条的却有 19.8 MB；同样 105 条
事件，轻会话 0.61 MB、重会话 3.38 MB，差 5.5 倍。**条数与体量几乎不相关**，按条数
封顶会整个漏掉「单条工具结果巨大」那类会话。

### 2. 预算只计「可渲染」字节

窗口里 `trace/*`（`dsh-derive-watcher` 写入的 `ignorable` 事件）与
`semantic-watcher/*` 实测占 **91.6% ~ 98.0%**：

| 会话 | 总字节 | 其中 ignorable | 可渲染 |
|---|---|---|---|
| 52.12 MB 大会话 | 52.12 MB | 47.74 MB（91.6%） | 4.17 MB（8.0%） |
| 24.96 MB 会话 | 25.10 MB | 23.93 MB（98.0%） | 1.17 MB（4.6%） |

这些事件**不进 chat 节点树、不产生任何 DOM**，却会把预算吃光。旧口径下，24.96 MB
的会话会因 25 MB 噪音触发裁剪，把真正的内容裁掉，而保留下来的 1.4 MB 里仍有 95%
是噪音（实测：保留 1547 条 / 1.400 MB，可见事件仅 27 条 / 68.3 KB）。

本插件给 `ignorable === true` 的条目计 **0 字节**——多数会话因此**根本不再触发裁剪**。

### 3. 按 `turn/start` 对齐

旧做法靠 `data.turn` 相等性向前回溯 turn 边界，但日志中 `data.turn` **非单调**：
`semantic-watcher/*` 会带着陈旧 turn 值落在新 turn 之后（实测 seq 25644/25645 标
`turn=3`，而 turn=4 已从 seq 24948 开始）。回溯在半路撞上陈旧标记就停住，没回到
真实起点，结果 `turn/start` 被裁掉、turn 内容留下——表现为**「有内容在跑、上文全没」**，
而且因为折叠条挂不到已被裁掉的 `turn/start` 上，连可展开的把手都没有。

本插件以 `turn/start` 事件本身为唯一可信锚点，保证窗口第一件事永远是某个 turn 的起点。
找不到边界就整轮放弃——宁可暂时不裁，也不留半截窗口。

## 安装

```sh
dsh plugin --profile web add github:JiewiW/dsh-session-window
```

或从本地 checkout 链接：

```sh
dsh plugin --profile web add /path/to/dsh-session-window
```

重启 dsh 后生效。确认插件已挂载：

```sh
curl http://127.0.0.1:3080/plugins/session-window/info
```

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖本插件行（patch 会**替换整个 config**，
不是深合并，所以要写全需要的键）：

```yaml
- id: dsh-session-window
  name: dsh-session-window
  config:
    maxMegabytes: 4        # 常驻窗口预算，默认 2（≈256K 上下文）
    targetRatio: 0.7       # 裁剪目标：丢到预算的这个比例以下
    minKept: 2             # 裁剪后至少保留的条目数
    minFreeRatio: 0.15     # turn 对齐后至少释放预算的这个比例才动手
    summaryDetect:         # 总结识别器（事件层）
      enabled: true        # 精确识别每轮总结消息，统计见浏览器 console
    summaryPin:            # 首行对齐滚动器（DOM 层）
      enabled: true        # 流式答案首行触顶钉住，turn 结束不回底
      topGap: 24           # legacy 模式下的距顶留白；glyph 模式下仅用于 spacer
      alignMode: glyph     # glyph=按首字形顶对齐（默认）；legacy=按行盒顶对齐
      visualGap: 24        # glyph 模式下首字形顶距顶留白 px（与字号解耦）
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `maxMegabytes` / `maxBytes` | `2` MB | 常驻可渲染字节上限；`<= 0` 关闭裁剪 |
| `targetRatio` | `0.7` | 裁剪目标比例，避免每次 append 都触发一次裁剪 |
| `minKept` | `2` | 裁剪后最少保留条目数，不足则放弃本次裁剪 |
| `minFreeRatio` | `0.15` | turn 对齐后释放量低于此比例就跳过，避免无效裁剪抖动 |
| `enabled` | `true` | 设为 `false` 完全不接管窗口 |
| `summaryDetect.enabled` | `true` | 总结识别：三条件（stopReason=stop + 无 tool-call + turn/end completed）精确识别每轮最终总结；`console.info` 输出锚点统计 |
| `summaryPin.enabled` | `true` | 首行对齐：turn 结束且确认总结后，把总结首行钉到顶部；用户主动滚动（wheel/touchstart/滚动区 pointerdown）让出控制 |
| `summaryPin.topGap` | `24` | `legacy` 模式首行距顶留白；`glyph` 模式下仅作 spacer 计算基准 |
| `summaryPin.alignMode` | `glyph` | `glyph`（默认）：用 `Range` 量首个字形实际顶边对齐，随 DSH 会话字号/行高自动变化，消除半行距导致的“歪/露出上一行”；`legacy`：旧行为，按首行父元素行盒顶对齐 |
| `summaryPin.visualGap` | `24` | `glyph` 模式下首字形顶距 scroller 顶端的留白像素，与字号设置解耦 |

### 为什么需要「总结下方留白」（v0.2.1）

总结是会话最后一块内容，它下面的空间不够把首行推到顶部：要把首行推到距顶 24px，
需要总结**本身高度 ≥ 视口高 − 24**（1080p 下约 805px），而常见总结只有 24~240px。
此时 `scrollTop` 已是最大值，再怎么写也差几百像素——这是 v0.2.0「钉不住」的真实根因
（节点选择、位置计算都是对的）。

v0.2.1 起钉住期间给总结座位补 `padding-bottom`（CSS 变量 `--dsh-sw-pin-spacer`，
不插入 DOM 节点），窗口结束后**保留**，直到下一轮消息进入 / 用户滚动 / 切换会话才移除。
副作用：钉住后总结下方会有一段空白，这是刻意的。

### 为什么改为字形顶对齐（v0.2.2）

旧版按首行父元素的 `getBoundingClientRect().top`（行盒顶）对齐，行盒顶含 half-leading，
且不同元素（`p` / `h2` / `strong`）、不同字号下差异明显，视觉上会“歪”或露出上一行一截。
v0.2.2 默认 `alignMode: glyph`：用 `Range.setStart/setEnd` 框住第一个非空白字符，
取其 `getBoundingClientRect().top`（字形顶）对齐——该值直接跟随 DSH「会话内容字号」设置，
无需读取任何配置数字，字号变大/变小都能精确贴合。留白由 `visualGap`（默认 24px，v0.2.3 从 8 调回，视觉等同旧版、避免贴顶）控制。
旧行为可用 `alignMode: legacy` 恢复。

## 行为细节

- **流式期间暂停**：`activeAttempt` / `retainedAttempt` 非空时完全不裁。流式巨型输出
  实为多条小 transient 行，尾部单条从不超重；若此时照常裁剪，裁剪速度会远快于
  transient 累积速度，历史被逐轮啃光。settlement 合并成 durable 后自动恢复。
- **点过「加载更早」后暂停**：`prepend` 会把页加到最老端，而裁剪正从最老端开刀，
  不挂起就会「拉回即被裁掉」，按钮永远打不开。挂起持续到整页 `replace`（重开会话/
  重建历史）才恢复。
- **回拨网关游标**：裁剪后同步回拨 `Session.baseSeq` 与网关层 `firstCursor`。
  只回拨 `baseSeq` 而不动 `firstCursor` 时，`RemoteJournalStream.prepend` 会把
  「不早于 firstCursor」的条目整体过滤成空页，表现为「加载更早」点了没反应。
- **裁掉的内容可拉回**：顶部「加载更早历史」与右侧轮次导航条仍可把内容取回
  （导航条来自 host 投影 `turnOutline`，不依赖常驻窗口）。

## 与内核补丁的关系

本插件**不需要任何内核补丁**，也不修改 `node_modules` 里的任何文件。它只在运行时
包住每个会话的 `MutableSessionEventSource`（通过 `ctx.sessions.binding(id)` 拿到），
装控制逻辑，卸载时原样恢复。

测试直接跑在**未打补丁的上游原版** `client.js` 上，以此证明这一点。

## 已知取舍

- **turn 对齐的粒度是整轮**：裁剪后保留量可能略超预算。这是有意的——为了精确达标
  而劈开 turn，会得到「有内容、无起点」的畸形窗口。
- **单个超大 turn 不裁**：如果当前只有一个 turn 且它自己就超预算，找不到第二个
  `turn/start`，本次裁剪放弃。等下一轮开始、旧 turn 自然滑出窗口后恢复。
- **裁剪不可逆（就客户端而言）**：被裁掉的内容要从服务端重新拉。这是「常驻窗口
  封顶」这个取舍的必然代价。

## 开发

```sh
node test/plugin.test.mjs   # 客户端行为（18 项）
node test/host.test.mjs     # host 半边（6 项）
```

客户端测试默认读取上游 `client.js.dsh-orig`，可用第一个参数指定其它路径。

## License

MIT
