/**
 * dsh-session-window —— 总结首行对齐滚动器（pinner）测试。
 *
 * 关注 v0.2.2 的修复：首行对齐从“父元素行盒顶”改为“首字形顶（Range）”。
 * 行盒顶含 half-leading，且随元素类型/行高变化，导致视觉上“歪/露出上一行”；
 * 字形顶由 Range.getBoundingClientRect() 量得，随字号/行高自动变化。
 *
 * 运行：node test/pinner.test.mjs
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const assert = require('node:assert');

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

/**
 * 造一套最小 DOM，让 createSummaryPinner 的 tick() 能在 node 里跑。
 * 关键：父元素 rect.top（行盒顶）与首字符 Range rect.top（字形顶）刻意不同，
 * 以此验证对齐用的是哪一个。
 */
function makeDom({ lineTop = 100, glyphTop = 108, scrollerTop = 0, scrollerHeight = 800, seatHeight = 300 } = {}) {
  // ── 文本节点：nodeValue 里首字符前有空格，验证 search(/\S/) 定位 ──
  const textNode = {
    nodeValue: '  这是总结第一行',
    parentElement: null,
  };

  const rangeRect = { top: glyphTop, height: 18, width: 100, bottom: glyphTop + 18 };
  const range = {
    setStart(node, i) { this._start = [node, i]; },
    setEnd(node, i) { this._end = [node, i]; },
    getBoundingClientRect() { return rangeRect; },
  };

  const lineEl = {
    getBoundingClientRect() { return { top: lineTop, height: 24, width: 400, bottom: lineTop + 24 }; },
    closest(selector) {
      if (selector === '[data-variant="think"]') return null;
      if (selector === '[data-chat-group-part]') return seat;
      return null;
    },
  };
  textNode.parentElement = lineEl;

  const seat = {
    _attrs: {},
    style: {
      _props: {},
      setProperty(k, v) { this._props[k] = v; },
      removeProperty(k) { delete this._props[k]; },
    },
    isConnected: true,
    getAttribute(k) { return this._attrs[k] ?? null; },
    setAttribute(k, v) { this._attrs[k] = v; },
    removeAttribute(k) { delete this._attrs[k]; },
    getBoundingClientRect() {
      const pad = parseFloat(this.style._props['--dsh-sw-pin-spacer'] || '0');
      return { top: 0, height: seatHeight + pad, width: 400, bottom: seatHeight + pad };
    },
    querySelector() { return null; },
    closest() { return null; },
  };

  const scroller = {
    scrollTop: 0,
    getBoundingClientRect() {
      return { top: scrollerTop, height: scrollerHeight, width: 400, bottom: scrollerTop + scrollerHeight };
    },
    querySelectorAll(selector) {
      if (selector === '[data-chat-group-part="response"]') return [seat];
      return [];
    },
    querySelector() { return null; },
    contains() { return true; },
  };

  const styleEl = { id: '', textContent: '', isConnected: true };

  globalThis.document = {
    createTreeWalker(root) {
      let done = false;
      return {
        nextNode() {
          if (done) return null;
          done = true;
          return textNode;
        },
      };
    },
    createRange() { return range; },
    createElement() { return styleEl; },
    getElementById() { return null; },
    querySelectorAll(selector) {
      if (selector === '[data-conversation-scroll]') return [scroller];
      if (selector === '[data-dsh-sw-pin-spacer]') return [];
      return [];
    },
    head: { appendChild() {} },
    documentElement: {},
    body: {},
  };
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  globalThis.getComputedStyle = () => ({ paddingBottom: '0px' });
  globalThis.performance = globalThis.performance ?? { now: () => 0 };
  globalThis.Date = Date;

  let rafCb = null;
  globalThis.requestAnimationFrame = (cb) => { rafCb = cb; return 1; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };

  return {
    scroller,
    seat,
    range,
    textNode,
    /** 手动推进一帧 tick。 */
    tick() { if (rafCb) rafCb(); },
  };
}

// ── 加载插件（走 ModuleLoader 壳，与真实页面一致） ────────────────────────
const modules = new Map();
globalThis.window = globalThis.window ?? {};
globalThis.window.__ModuleLoader__ = {
  load({ id, factory }) {
    const mod = factory(() => { throw new Error('unstubbed require'); });
    modules.set(id, mod);
    return mod;
  },
};
new Function(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'))();
const plugin = modules.get('dsh-session-window');
const { normalizeConfig, createSummaryPinner } = plugin.__internal;

// ── 1. 配置归一 ──────────────────────────────────────────────────────────
check('默认 alignMode=glyph，visualGap=24', () => {
  const cfg = normalizeConfig({});
  assert.strictEqual(cfg.summaryPin.alignMode, 'glyph');
  assert.strictEqual(cfg.summaryPin.visualGap, 24);
  assert.strictEqual(cfg.summaryPin.topGap, 24);
});

check('非法 alignMode/visualGap 回落默认', () => {
  const cfg = normalizeConfig({ summaryPin: { alignMode: 'bogus', visualGap: -5, topGap: -3 } });
  assert.strictEqual(cfg.summaryPin.alignMode, 'glyph');
  assert.strictEqual(cfg.summaryPin.visualGap, 24);
  assert.strictEqual(cfg.summaryPin.topGap, 24);
});

check('显式 glyph/legacy 与合法数值被保留', () => {
  const cfg = normalizeConfig({ summaryPin: { alignMode: 'legacy', visualGap: 12, topGap: 30 } });
  assert.strictEqual(cfg.summaryPin.alignMode, 'legacy');
  assert.strictEqual(cfg.summaryPin.visualGap, 12);
  assert.strictEqual(cfg.summaryPin.topGap, 30);
});

// ── 2. 对齐行为：glyph 用字形顶，legacy 用行盒顶 ──────────────────────────
function runPin(options, domOpts) {
  const dom = makeDom(domOpts);
  const cfg = normalizeConfig({ summaryPin: options });
  const pinner = createSummaryPinner(cfg);
  pinner.setSession('s1');
  // 直接触发 notifyTurnEnd：findSummaryRoot 会挑到 seat，锁 600ms
  pinner.notifyTurnEnd();
  dom.tick();
  const stats = pinner.stats();
  pinner.dispose();
  return { dom, stats };
}

check('glyph 模式：字形顶落到 visualGap（scrollTop=100）', () => {
  const { dom, stats } = runPin({ alignMode: 'glyph', visualGap: 8 }, { lineTop: 100, glyphTop: 108 });
  // glyphTop(108) - visualGap(8) = 100
  assert.strictEqual(dom.scroller.scrollTop, 100, '应按字形顶而不是行盒顶对齐');
  assert.strictEqual(stats.alignMode, 'glyph');
  assert.strictEqual(stats.visualGap, 8);
});

check('legacy 模式：行盒顶落到 topGap（scrollTop=76）', () => {
  const { dom, stats } = runPin({ alignMode: 'legacy', topGap: 24 }, { lineTop: 100, glyphTop: 108 });
  // lineTop(100) - topGap(24) = 76
  assert.strictEqual(dom.scroller.scrollTop, 76, 'legacy 应回退到行盒顶对齐');
  assert.strictEqual(stats.alignMode, 'legacy');
});

check('字号变大（字形顶与行盒顶差值不同）时 glyph 仍按字形顶', () => {
  const { dom } = runPin({ alignMode: 'glyph', visualGap: 8 }, { lineTop: 100, glyphTop: 120 });
  assert.strictEqual(dom.scroller.scrollTop, 112, '应随字形顶变化：120-8=112');
});

check('stats 暴露 alignMode/visualGap', () => {
  const { stats } = runPin({ visualGap: 6 }, {});
  assert.strictEqual(stats.alignMode, 'glyph');
  assert.strictEqual(stats.visualGap, 6);
});

// ── 汇总 ─────────────────────────────────────────────────────────────────
const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exitCode = 1;
