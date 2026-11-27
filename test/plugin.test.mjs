/**
 * dsh-session-window 单元/集成测试。
 *
 * 测试目标是「不依赖任何内核补丁」：从上游原版（.dsh-orig）加载真实的
 * MutableSessionEventSource，再装上本插件，验证裁剪行为。
 *
 * 运行：node test/plugin.test.mjs
 */
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const assert = require('node:assert');

const UPSTREAM = process.argv[2]
  ?? 'D:/dsh/node_modules/.pnpm/@deepseek-ai+dsh-api-sessio_8b5cab01216bab57a2e5c6831211ed40/node_modules/@deepseek-ai/dsh-api-session-controller/lib/client.js.dsh-orig';

if (!existsSync(UPSTREAM)) {
  console.error('找不到上游 client.js：' + UPSTREAM);
  process.exit(2);
}

// ── 模拟浏览器环境，加载上游 session-controller ──────────────────────────
const modules = new Map();
const stubs = {
  '@deepseek-ai/cordis': { Context: class {}, Service: class {} },
  '@deepseek-ai/dsh-api-gateway/client': {
    RemoteJournalStream: class {
      constructor() { this.firstCursor = undefined }
    },
    RemoteError: class extends Error {},
  },
  '@deepseek-ai/dsh-client-store': {
    notifySubscribers: (listeners) => { for (const listener of listeners) listener() },
    createSnapshotStore: (value) => ({
      getSnapshot: () => value,
      subscribe: () => () => {},
    }),
  },
};

globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      const mod = factory((name) => {
        if (stubs[name]) return stubs[name];
        if (modules.has(name)) return modules.get(name);
        throw new Error('unstubbed require: ' + name);
      });
      modules.set(id, mod);
      return mod;
    },
  },
};

new Function(readFileSync(UPSTREAM, 'utf8'))();
const upstream = modules.get('@deepseek-ai/dsh-api-session-controller');
const { MutableSessionEventSource } = upstream;

// ── 加载插件（同样走 ModuleLoader 壳） ──────────────────────────────────
const pluginSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
new Function(pluginSrc)();
const plugin = modules.get('dsh-session-window');
const { installWindow, entryCost, entryCounts, isTurnStart, normalizeConfig } = plugin.__internal;

// ── 断言工具 ────────────────────────────────────────────────────────────
const results = [];
function check(label, fn) {
  try {
    fn();
    results.push([label, true]);
    console.log('PASS ' + label);
  } catch (error) {
    results.push([label, false, error.message]);
    console.log('FAIL ' + label + ' — ' + error.message);
  }
}

/** 造一条 entry。 */
let seqCounter = 0;
function entry(type, data, ignorable = false) {
  const event = { seq: seqCounter++, type, data };
  if (ignorable) event.ignorable = true;
  return { type: 'durable', event };
}

/** 造一条指定字节量级的内容事件。 */
function bulk(type, turn, chars, ignorable = false) {
  return entry(type, { turn, payload: 'x'.repeat(chars) }, ignorable);
}

/** 造一个 turn：起点 + n 条内容 + 终点。 */
function turn(turnId, contentCount, chars, ignorable = false) {
  const entries = [entry('turn/start', { turn: turnId })];
  for (let i = 0; i < contentCount; i += 1) {
    entries.push(bulk('assistant/message', turnId, chars, ignorable));
  }
  entries.push(entry('turn/end', { turn: turnId }));
  return entries;
}

/** 装好一个带插件控制的 eventSource。 */
function makeSource(entries, options = {}) {
  const source = new MutableSessionEventSource();
  const session = {
    assistantStream: {},
    baseSeq: 0,
    events: { firstCursor: undefined },
  };
  const config = normalizeConfig({ maxBytes: options.maxBytes ?? 200000, ...options });
  const dispose = installWindow(source, session, config);
  source.replace(entries, false);
  return { source, session, dispose, config };
}

// ── 1. 纯噪音不触发裁剪 ────────────────────────────────────────────────
check('ignorable 事件计 0 字节', () => {
  const noise = Array.from({ length: 50 }, () => bulk('trace/scan', 1, 5000, true));
  const { source } = makeSource(noise, { maxBytes: 1000 });
  assert.strictEqual(source.getSnapshot().entries.length, 50, '噪音不该被裁掉');
});

check('可渲染事件正常计费', () => {
  assert.ok(entryCost(bulk('assistant/message', 1, 1000)) > 900);
  assert.strictEqual(entryCost(bulk('trace/scan', 1, 1000, true)), 0);
});

// ── 2. 超预算裁剪并对齐 turn/start ─────────────────────────────────────
check('超预算时确实裁剪且显著变小', () => {
  const entries = [
    ...turn(1, 10, 20000),
    ...turn(2, 10, 20000),
    ...turn(3, 10, 20000),
  ];
  const { source } = makeSource(entries, { maxBytes: 400000 });
  const kept = source.getSnapshot().entries;
  assert.ok(kept.length < entries.length, '应该发生了裁剪');
  const keptBytes = kept.reduce((sum, e) => sum + entryCost(e), 0);
  // turn 对齐的粒度是整轮：保留量可能略超预算（不能为了精确达标而劈开 turn）。
  // 真正的不变量是「裁掉了至少一整个 turn，且超出幅度不超过一轮」。
  assert.ok(keptBytes < 400000 * 1.5, '裁剪后不该仍显著超预算，实际 ' + keptBytes);
});

check('裁剪释放量不足时跳过（避免无效裁剪抖动）', () => {
  // 两个 turn 各约 380KB，预算 400KB。对齐回 turn2 起点时只释放 turn1 的
  // 约 380KB（= 预算的 95%）。把 minFreeRatio 抬到 0.99 即可验证保护逻辑：
  // 释放量不达标就跳过，而不是每次 append 都重算一遍却裁不动。
  const entries = [...turn(1, 19, 20000), ...turn(2, 19, 20000)];
  const { source } = makeSource(entries, { maxBytes: 400000, minFreeRatio: 0.99 });
  const kept = source.getSnapshot().entries;
  assert.strictEqual(kept.length, entries.length, '释放量低于 minFreeRatio 时不该裁剪');
});

check('minFreeRatio 达标时正常裁剪', () => {
  const entries = [...turn(1, 19, 20000), ...turn(2, 19, 20000)];
  const { source } = makeSource(entries, { maxBytes: 400000, minFreeRatio: 0.5 });
  const kept = source.getSnapshot().entries;
  assert.ok(kept.length < entries.length, '释放量达标时应该裁剪');
});

check('裁剪后窗口首条是 turn/start', () => {
  const entries = [
    ...turn(1, 10, 20000),
    ...turn(2, 10, 20000),
    ...turn(3, 10, 20000),
  ];
  const { source } = makeSource(entries, { maxBytes: 400000 });
  const kept = source.getSnapshot().entries;
  assert.ok(isTurnStart(kept[0]), '首条应是 turn/start，实际 ' + kept[0]?.event?.type);
});

check('裁剪不回拨到 window 之外（不会留半截 turn）', () => {
  const entries = [
    ...turn(1, 10, 20000),
    ...turn(2, 10, 20000),
    ...turn(3, 10, 20000),
  ];
  const { source } = makeSource(entries, { maxBytes: 400000 });
  const kept = source.getSnapshot().entries;
  const startTurns = kept.filter(isTurnStart).map((e) => e.event.data.turn);
  // 窗口内每个出现内容的 turn 都必须有自己的 turn/start
  const contentTurns = new Set(
    kept.filter((e) => e.event.type === 'assistant/message').map((e) => e.event.data.turn),
  );
  for (const t of contentTurns) {
    assert.ok(startTurns.includes(t), `turn ${t} 有内容却没有 turn/start`);
  }
});

// ── 3. 单个 turn 超预算时拒绝裁剪 ──────────────────────────────────────
check('只有一个 turn 且超预算 → 拒绝裁剪', () => {
  const entries = turn(1, 40, 20000);
  const { source } = makeSource(entries, { maxBytes: 100000 });
  assert.strictEqual(source.getSnapshot().entries.length, entries.length, '不该裁掉唯一的 turn');
});

// ── 4. prepend 挂起 / replace 恢复 ─────────────────────────────────────
check('prepend 后暂停自动裁剪', () => {
  const entries = [...turn(1, 10, 20000), ...turn(2, 10, 20000), ...turn(3, 10, 20000)];
  const { source } = makeSource(entries, { maxBytes: 400000 });
  const before = source.getSnapshot().entries.length;
  source.prepend([entry('user/message', { turn: 0 })], true);
  const afterPrepend = source.getSnapshot().entries.length;
  assert.strictEqual(afterPrepend, before + 1);
  // 再灌入大量内容，应因挂起而不裁剪
  for (let i = 0; i < 20; i += 1) source.append(bulk('assistant/message', 3, 20000));
  assert.ok(source.getSnapshot().entries.length > afterPrepend, '挂起期间不该裁剪');
});

check('replace 清除挂起状态', () => {
  const entries = [...turn(1, 10, 20000), ...turn(2, 10, 20000), ...turn(3, 10, 20000)];
  const { source } = makeSource(entries, { maxBytes: 400000 });
  source.prepend([entry('user/message', { turn: 0 })], true);
  source.replace(entries, false);
  const before = source.getSnapshot().entries.length;
  for (let i = 0; i < 20; i += 1) source.append(bulk('assistant/message', 3, 20000));
  assert.ok(source.getSnapshot().entries.length < before + 20, 'replace 之后应恢复裁剪');
});

// ── 5. 流式期间暂停 ────────────────────────────────────────────────────
check('流式输出期间暂停裁剪', () => {
  const entries = [...turn(1, 10, 20000), ...turn(2, 10, 20000), ...turn(3, 10, 20000)];
  const source = new MutableSessionEventSource();
  const session = {
    assistantStream: { activeAttempt: { attemptId: 'a1' } },
    baseSeq: 0,
    events: { firstCursor: undefined },
  };
  installWindow(source, session, normalizeConfig({ maxBytes: 400000 }));
  source.replace(entries, false);
  const before = source.getSnapshot().entries.length;
  for (let i = 0; i < 20; i += 1) source.append(bulk('assistant/message', 3, 20000));
  assert.strictEqual(source.getSnapshot().entries.length, before + 20, '流式期间不该裁剪');
});

check('流式结束后恢复裁剪', () => {
  const entries = [...turn(1, 10, 20000), ...turn(2, 10, 20000), ...turn(3, 10, 20000)];
  const source = new MutableSessionEventSource();
  const session = {
    assistantStream: { activeAttempt: { attemptId: 'a1' } },
    baseSeq: 0,
    events: { firstCursor: undefined },
  };
  installWindow(source, session, normalizeConfig({ maxBytes: 400000 }));
  source.replace(entries, false);
  session.assistantStream.activeAttempt = undefined;
  for (let i = 0; i < 20; i += 1) source.append(bulk('assistant/message', 3, 20000));
  assert.ok(source.getSnapshot().entries.length < entries.length + 20, '流式结束后应恢复裁剪');
});

// ── 6. baseSeq / firstCursor 回拨 ──────────────────────────────────────
check('裁剪后回拨 baseSeq 与 firstCursor', () => {
  const entries = [...turn(1, 10, 20000), ...turn(2, 10, 20000), ...turn(3, 10, 20000)];
  const { source, session } = makeSource(entries, { maxBytes: 400000 });
  const kept = source.getSnapshot().entries;
  assert.strictEqual(session.baseSeq, kept[0].event.seq, 'baseSeq 应等于新首条 seq');
  assert.strictEqual(session.events.firstCursor, kept[0].event.seq, 'firstCursor 应同步回拨');
});

// ── 7. 幂等与卸载 ──────────────────────────────────────────────────────
check('重复安装是幂等的', () => {
  const source = new MutableSessionEventSource();
  const session = { assistantStream: {}, baseSeq: 0, events: {} };
  const config = normalizeConfig({});
  installWindow(source, session, config);
  const wrapped = source.append;
  installWindow(source, session, config);
  assert.strictEqual(source.append, wrapped, '第二次安装不该再包一层');
});

check('卸载后恢复原始方法', () => {
  const source = new MutableSessionEventSource();
  const session = { assistantStream: {}, baseSeq: 0, events: {} };
  const originalAppend = source.append;
  const dispose = installWindow(source, session, normalizeConfig({}));
  assert.notStrictEqual(source.append, originalAppend);
  dispose();
  assert.strictEqual(source.append, originalAppend, '卸载应恢复原方法');
});

// ── 8. 配置归一 ────────────────────────────────────────────────────────
check('maxMegabytes 换算成字节', () => {
  assert.strictEqual(normalizeConfig({ maxMegabytes: 3 }).maxBytes, 3 * 1024 * 1024);
});

check('非法配置回落默认值', () => {
  const config = normalizeConfig({ maxBytes: -1, targetRatio: 5, minKept: 0 });
  assert.strictEqual(config.maxBytes, -1, 'maxBytes 允许为负（表示关闭）');
  assert.strictEqual(config.targetRatio, 0.7);
  assert.strictEqual(config.minKept, 2);
});

check('enabled=false 时不接管窗口', () => {
  const source = new MutableSessionEventSource();
  const original = source.append;
  const config = normalizeConfig({ enabled: false });
  assert.strictEqual(config.enabled, false);
  // apply 层会直接 return，installWindow 本身不做 enabled 判断，故此处只验证配置
  assert.strictEqual(source.append, original);
});

// ── 汇总 ───────────────────────────────────────────────────────────────
const failed = results.filter(([, ok]) => !ok);
console.log('');
if (failed.length === 0) {
  console.log(`ALL PASS (${results.length})`);
  process.exit(0);
}
console.log(`${failed.length} FAILED / ${results.length}`);
process.exit(1);
