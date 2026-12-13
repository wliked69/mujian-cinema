import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isPrivateLanAddress, networkSettings, tokenAccessAllowed } from '../lib/network.mjs';
import { createClient } from '../scripts/client.mjs';
import { createApp } from '../server.mjs';

test('局域网令牌默认关闭，兼容旧配置，关闭局域网清除授权', () => {
  const legacy = networkSettings({ allowLan: true });
  assert.equal(legacy.allowLanTokens, false);
  const enabled = networkSettings({ allowLan: true, allowLanTokens: true });
  assert.equal(networkSettings({ allowLan: true }, enabled).allowLanTokens, true);
  assert.equal(networkSettings({ allowLan: false }, enabled).allowLanTokens, false);
  assert.equal(networkSettings({ allowLan: false, allowLanTokens: true }).allowLanTokens, false);
  for (const value of ['true', 1, null]) {
    assert.throws(() => networkSettings({ allowLan: true, allowLanTokens: value }), /令牌/);
  }
});

test('令牌只允许直连环回或显式开启的私有地址，不能靠请求头放行', () => {
  const allowed = (remoteAddress, localAddress, enabled, headers = {}) =>
    tokenAccessAllowed({ socket: { remoteAddress, localAddress }, headers }, enabled);
  for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.2.7', '::ffff:192.168.1.1',
    '::ffff:a01:203', 'fc00::1', '[FDAB:1234::3]']) {
    assert.equal(isPrivateLanAddress(ip), true, ip);
    assert.equal(allowed(ip, ip, false), false);
    assert.equal(allowed(ip, ip, true), true);
  }
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateLanAddress(ip), false);
    assert.equal(allowed(ip, ip, false), true);
    assert.equal(allowed(ip, ip, true, { forwarded: 'for=10.0.0.3' }), false);
  }
  for (const ip of ['172.15.255.255', '172.32.0.1', '192.169.1.1', '203.0.113.2', '::ffff:203.0.113.4',
    '0.0.0.0', '::', 'fe80::1', '2001:db8::1', '169.254.0.2', '192.168.evil', '', undefined]) {
    assert.equal(isPrivateLanAddress(ip), false, ip);
    assert.equal(allowed(ip, '10.0.0.1', true), false);
    assert.equal(allowed('10.0.0.1', ip, true), false);
  }
  assert.equal(allowed('10.0.0.2', '10.0.0.1', true, { 'x-forwarded-for': '127.0.0.1' }), false);
});

test('MCP / CLI 共用的客户端只接受本机和内网源，禁止跨源路由和重定向', async t => {
  const client = SCREENROOM_URL => createClient({ SCREENROOM_URL, SCREENROOM_TOKEN: randomUUID() });
  for (const address of ['http://localhost:3210/', 'http://127.0.0.1', 'http://[::1]:3210',
    'http://10.1.1.1:80', 'http://[fd12::1]:4321']) assert.equal(typeof client(address), 'function');
  for (const address of ['http://domain.test', 'http://192.168.1.2.test', 'http://203.0.113.5', 'http://[2001:db8::1]',
    'http://[::ffff:203.0.113.3]', 'http://192.168.1.2@localhost', 'http://10.0.0.1/path', 'http://localhost/?a=1',
    'http://127.0.0.1#hash', 'http://10.0.1', 'http://0xc0a80101', 'http://localhost:0', 'http://localhost:65536',
    'https://10.0.0.1', 'file:///test']) assert.throws(() => client(address), /SCREENROOM_URL/);
  const request = client('http://192.168.1.3:3210');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    assert.equal(url.href, 'http://192.168.1.3:3210/api/job');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization.startsWith('Bearer '), true);
    return Response.json({ status: 'idle' });
  });
  for (const route of ['//10.0.0.5/api/job', 'http://example.test/api/job', '/api/../play/anything', '/media/a']) {
    await assert.rejects(request(route), /当前服务器/);
  }
  assert.equal((await request('/api/job')).status, 'idle');
  assert.equal(calls, 1);
});

test('管理员确认后即时生效，LAN 令牌沿用三档权限、撤销及关停规则', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cinema-lan-tokens-'));
  const file = path.join(dataDir, 'library.json');
  await fs.writeFile(file, JSON.stringify({ movies: [], sources: [], network: { allowLan: true } }));
  const app = await createApp({ dataDir });
  t.after(async () => {
    await app.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  // Real HTTP over loopback only. Substitute the socket addresses in this fixture,
  // not via headers or any production switch that could be used to impersonate a peer.
  const local = '127.0.0.1', lan = '192.168.1.2', serverIp = '192.168.1.20';
  let peer = local;
  t.mock.method(os, 'networkInterfaces', () => ({
    test: [serverIp, '203.0.113.8'].map(address => ({ family: 'IPv4', address, internal: false }))
  }));
  app.server.prependListener('request', req => {
    Object.defineProperties(req.socket, {
      remoteAddress: { value: peer, configurable: true },
      localAddress: { value: peer === local ? local : serverIp, configurable: true }
    });
  });
  app.server.listen(0, local);
  await once(app.server, 'listening');
  const port = app.server.address().port;
  const base = 'http://' + local + ':' + port;
  let cookie = '';
  const request = (route, data, headers = {}, method = data === undefined ? 'GET' : 'POST') => fetch(base + route, {
    method, headers: { Cookie: cookie, 'X-Cinema-Client': 'local', 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data)
  });
  const setup = await request('/api/auth/setup', { username: 'lan-admin', password: randomUUID() });
  assert.equal(setup.status, 201);
  cookie = setup.headers.get('set-cookie').split(';')[0];
  const tokens = {};
  for (const scope of ['read', 'classify', 'write']) {
    const result = await request('/api/admin/tokens', { scope, days: 1 });
    assert.equal(result.status, 201);
    tokens[scope] = await result.json();
  }
  const call = (scope, route, data, extra) => request(route, data, {
    Cookie: '', Authorization: 'Bearer ' + tokens[scope].token, ...extra
  });
  const settings = '/api/admin/network';
  const save = changes => request(settings, { port, allowLan: true, ...changes });
  const enable = { allowLanTokens: true, confirmLanTokens: true };
  assert.equal((await call('read', '/api/job')).status, 200);
  peer = lan;
  assert.equal((await request('/api/job')).status, 200);
  assert.equal((await call('read', '/api/job')).status, 403);
  assert.equal((await save({ allowLanTokens: true })).status, 400);
  peer = '203.0.113.3';
  assert.equal((await save(enable)).status, 403);
  peer = lan;
  const enabled = await (await save(enable)).json();
  assert.equal(enabled.running.allowLanTokens, true);
  assert.equal(enabled.restartRequired, false);
  assert.deepEqual(enabled.tokenUrls, ['http://' + serverIp + ':' + port]);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).network.allowLanTokens, true);
  for (const scope of Object.keys(tokens)) {
    assert.equal((await call(scope, '/api/job')).status, 200);
    assert.equal((await call(scope, '/api/admin/users')).status, 403);
    assert.equal((await call(scope, settings, { allowLan: false })).status, 403);
    assert.equal((await call(scope, '/api/admin/tokens', {})).status, 403);
  }
  assert.equal((await call('read', '/api/movies/genres/batch', {})).status, 403);
  assert.equal((await call('classify', '/api/admin/diagnostics')).status, 403);
  assert.equal((await call('classify', '/api/sync', {})).status, 403);
  assert.equal((await call('write', '/api/admin/diagnostics')).status, 200);
  assert.equal((await call('read', '/api/job', undefined, { 'X-Forwarded-For': '127.0.0.1' })).status, 403);
  peer = '203.0.113.3';
  assert.equal((await call('write', '/api/job')).status, 403);
  peer = lan;
  const revoked = await request('/api/admin/tokens/' + tokens.read.id, {}, {}, 'DELETE');
  assert.equal(revoked.ok, true);
  assert.equal((await call('read', '/api/job')).status, 401);
  assert.equal((await save({ allowLanTokens: false })).status, 200);
  assert.equal((await call('write', '/api/job')).status, 403);
  assert.equal((await save(enable)).status, 200);
  const disabled = await (await save({ allowLan: false })).json();
  assert.equal(disabled.saved.allowLanTokens, false);
  assert.equal(disabled.running.allowLanTokens, false);
  assert.equal(disabled.restartRequired, true);
  assert.equal((await call('write', '/api/job')).status, 403);
  peer = local;
  assert.equal((await call('write', '/api/job')).status, 200);
});
