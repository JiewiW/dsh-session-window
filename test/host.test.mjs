/**
 * dsh-session-window 的 Host 侧单元测试。
 *
 * 验证 host 半边的配置归一与调试路由注册，不依赖真实 webServer。
 *
 * 运行：node test/host.test.mjs
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const assert = require('node:assert');

const host = await import('../lib/index.js');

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

check('导出 Loader 四件套形态', () => {
  assert.strictEqual(typeof host.name, 'string');
  assert.strictEqual(host.name, 'dsh-session-window');
  assert.ok(Array.isArray(host.inject));
  assert.strictEqual(typeof host.apply, 'function');
});

check('inject 声明 webServer（Cordis 要求先声明再读属性）', () => {
  assert.ok(host.inject.includes('webServer'), 'ctx.webServer 必须先 inject，否则 Cordis 抛错');
});

check('apply 在无 webServer 时安全返回', () => {
  const logs = [];
  const ctx = { logger: { info: (...args) => logs.push(args), warn: () => {} } };
  assert.doesNotThrow(() => host.apply(ctx, {}));
  assert.strictEqual(logs.length, 1, '应打印一行预算日志');
});

check('apply 注册调试路由', () => {
  const registered = [];
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    webServer: { register: (route) => registered.push(route) },
  };
  host.apply(ctx, { maxMegabytes: 4 });
  assert.strictEqual(registered.length, 1);
  assert.strictEqual(registered[0].path, '/plugins/session-window/info');
});

check('调试路由返回生效配置', () => {
  let route;
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    webServer: { register: (r) => { route = r } },
  };
  host.apply(ctx, { maxMegabytes: 4, minKept: 5 });
  let body = '';
  route.handler({}, { writeHead: () => {}, end: (text) => { body = text } });
  const parsed = JSON.parse(body);
  assert.strictEqual(parsed.maxBytes, 4 * 1024 * 1024);
  assert.strictEqual(parsed.minKept, 5);
});

check('webServer.register 抛错时不阻断加载', () => {
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    webServer: { register: () => { throw new Error('boom') } },
  };
  assert.doesNotThrow(() => host.apply(ctx, {}));
});

const failed = results.filter(([, ok]) => !ok);
console.log('');
if (failed.length === 0) {
  console.log(`ALL PASS (${results.length})`);
  process.exit(0);
}
console.log(`${failed.length} FAILED / ${results.length}`);
process.exit(1);
