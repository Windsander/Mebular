// #417：服务状态缓存 + /admin/api/service 去重测试。
import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServiceStatusCache } from '../../packages/mcp/src/service-status-cache.mjs';
import { buildServiceView } from '../../packages/mcp/src/admin.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('service status cache（#417）', () => {
  it('TTL 内复用、过期重载、refresh 绕过并更新缓存', async () => {
    let clock = 1000;
    const cache = createServiceStatusCache({ ttlMs: 1000, now: () => clock });
    let calls = 0;
    const load = () => cache.load('k', async () => ({ seq: ++calls }));

    expect(await load()).toEqual({ seq: 1 });
    expect(await load()).toEqual({ seq: 1 });
    expect(calls).toBe(1);

    clock += 999;
    expect(await load()).toEqual({ seq: 1 });
    expect(calls).toBe(1);

    clock += 1;
    expect(await load()).toEqual({ seq: 2 });
    expect(await load()).toEqual({ seq: 2 });
    expect(calls).toBe(2);

    expect(await cache.load('k', async () => ({ seq: ++calls }), { refresh: true })).toEqual({ seq: 3 });
    expect(await load()).toEqual({ seq: 3 });
    expect(calls).toBe(3);
  });

  it('并发请求单飞：同一 key 只执行一次 loader', async () => {
    const cache = createServiceStatusCache({ ttlMs: 1000 });
    const gate = deferred();
    let calls = 0;
    const loader = async () => {
      calls += 1;
      return gate.promise;
    };
    const a = cache.load('k', loader);
    const b = cache.load('k', loader);
    await Promise.resolve();
    expect(calls).toBe(1);
    gate.resolve({ ok: true });
    await expect(Promise.all([a, b])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(await cache.load('k', loader)).toEqual({ ok: true });
    expect(calls).toBe(1);
  });

  it('invalidate 清空缓存并阻止失效前在途探测回填旧值', async () => {
    const cache = createServiceStatusCache({ ttlMs: 1000 });
    let calls = 0;
    const staleGate = deferred();
    const stale = cache.load('k', async () => {
      calls += 1;
      return staleGate.promise;
    });
    cache.invalidate();
    const fresh = cache.load('k', async () => {
      calls += 1;
      return { fresh: true };
    });
    await expect(fresh).resolves.toEqual({ fresh: true });
    staleGate.resolve({ stale: true });
    await expect(stale).resolves.toEqual({ stale: true });
    await expect(cache.load('k', async () => {
      calls += 1;
      return { other: true };
    })).resolves.toEqual({ fresh: true });
    expect(calls).toBe(2);
  });

  it('有界淘汰旧 key；ttl=0 不缓存', async () => {
    const cache = createServiceStatusCache({ ttlMs: 1000, maxEntries: 2 });
    let calls = { a: 0, b: 0, c: 0 };
    const load = (key) => cache.load(key, async () => {
      calls[key] += 1;
      return key;
    });
    await load('a');
    await load('b');
    await load('c');
    expect(cache.size).toBe(2);
    await load('a');
    expect(calls.a).toBe(2);
    await load('c');
    expect(calls.c).toBe(1);

    const disabled = createServiceStatusCache({ ttlMs: 0 });
    let n = 0;
    const get = () => disabled.load('k', async () => ++n);
    expect(await get()).toBe(1);
    expect(await get()).toBe(2);
  });
});

describe('buildServiceView：registeredForHome 去重 + 缓存（#417）', () => {
  let instanceHome;
  let serviceHome;
  let savedUnitHome;

  async function setup() {
    instanceHome = await mkdtemp(join(tmpdir(), 'svc-view-instance-'));
    serviceHome = await mkdtemp(join(tmpdir(), 'svc-view-service-'));
    savedUnitHome = process.env.MEBULAR_SERVICE_UNIT_HOME;
    process.env.MEBULAR_SERVICE_UNIT_HOME = serviceHome;
  }

  afterEach(async () => {
    if (savedUnitHome === undefined) delete process.env.MEBULAR_SERVICE_UNIT_HOME;
    else process.env.MEBULAR_SERVICE_UNIT_HOME = savedUnitHome;
    if (instanceHome) await rm(instanceHome, { recursive: true, force: true });
    if (serviceHome) await rm(serviceHome, { recursive: true, force: true });
    instanceHome = undefined;
    serviceHome = undefined;
    savedUnitHome = undefined;
  });

  it('status 已含 boolean registered 时不调用 registeredForHome；单次请求只探测一次', async () => {
    await setup();
    const cache = createServiceStatusCache({ ttlMs: 1000, now: () => 5000 });
    let statusCalls = 0;
    let registeredCalls = 0;
    const view = await buildServiceView({
      home: instanceHome,
      platform: 'win32',
      cache,
      statusLoader: async () => {
        statusCalls += 1;
        return {
          ok: true,
          registered: true,
          running: true,
          autostart: true,
          label: 'com.mebular.mebular-serve.test',
          unitPath: join(serviceHome, '.mebular', 'services', 'tasks', 'mebular-serve.xml'),
          heartbeat: { present: true, fresh: true },
        };
      },
      registeredKindsLoader: () => {
        registeredCalls += 1;
        return ['mebular-serve'];
      },
    });
    expect(view.registered).toBe(true);
    expect(view.running).toBe(true);
    expect(statusCalls).toBe(1);
    expect(registeredCalls).toBe(0);

    // 同 key TTL 内命中缓存：不再探测、不再 registeredForHome
    await buildServiceView({
      home: instanceHome,
      platform: 'win32',
      cache,
      statusLoader: async () => { statusCalls += 1; return { ok: true, registered: false }; },
      registeredKindsLoader: () => { registeredCalls += 1; return []; },
    });
    expect(statusCalls).toBe(1);
    expect(registeredCalls).toBe(0);
  });

  it('?refresh=1 绕过缓存；显式失效后重新探测', async () => {
    await setup();
    const cache = createServiceStatusCache({ ttlMs: 1000, now: () => 5000 });
    let statusCalls = 0;
    const loader = async () => {
      statusCalls += 1;
      return { ok: true, registered: true, running: statusCalls > 1 };
    };
    await buildServiceView({ home: instanceHome, platform: 'win32', cache, statusLoader: loader });
    expect(statusCalls).toBe(1);
    const refreshed = await buildServiceView({
      home: instanceHome,
      platform: 'win32',
      cache,
      statusLoader: loader,
      url: new URL('http://127.0.0.1/admin/api/service?refresh=1'),
    });
    expect(statusCalls).toBe(2);
    expect(refreshed.running).toBe(true);
    await buildServiceView({ home: instanceHome, platform: 'win32', cache, statusLoader: loader });
    expect(statusCalls).toBe(2);
    cache.invalidate();
    await buildServiceView({ home: instanceHome, platform: 'win32', cache, statusLoader: loader });
    expect(statusCalls).toBe(3);
  });

  it('status 缺少 boolean registered 时保留 fallback 查询（且只查一次）', async () => {
    await setup();
    const cache = createServiceStatusCache({ ttlMs: 1000, now: () => 5000 });
    let registeredCalls = 0;
    const view = await buildServiceView({
      home: instanceHome,
      platform: 'win32',
      cache,
      statusLoader: async () => ({ ok: true }), // 无 registered 字段
      registeredKindsLoader: () => {
        registeredCalls += 1;
        return ['mebular-serve'];
      },
    });
    expect(registeredCalls).toBe(1);
    expect(view.registered).toBe(true);

    let fallback2 = 0;
    const view2 = await buildServiceView({
      home: instanceHome,
      platform: 'win32',
      cache: createServiceStatusCache({ ttlMs: 0 }),
      statusLoader: async () => ({ ok: true, registered: false }),
      registeredKindsLoader: () => { fallback2 += 1; return ['mebular-serve']; },
    });
    expect(fallback2).toBe(0);
    expect(view2.registered).toBe(false);
  });

  it('statusLoader 抛错时返回 error 且不使 /admin/api/service 崩溃', async () => {
    await setup();
    const cache = createServiceStatusCache({ ttlMs: 0 });
    let registeredCalls = 0;
    const view = await buildServiceView({
      home: instanceHome,
      platform: 'win32',
      cache,
      statusLoader: async () => { throw new Error('probe boom'); },
      registeredKindsLoader: () => { registeredCalls += 1; return []; },
    });
    expect(view.error).toContain('probe boom');
    expect(view.registered).toBe(false);
    expect(registeredCalls).toBe(1);
  });
});
