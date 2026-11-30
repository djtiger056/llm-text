/**
 * 官方 QQ 机器人（QQ 开放平台 v2）：token、发送参数、被动回复降级、网关握手与 openid 采集。
 *
 * 官方接口最容易踩的三件事：
 *   1. access_token 要自己换、自己续，业务错误还是 HTTP 200；
 *   2. 发消息要求机器人保持 WebSocket 在线；
 *   3. group_openid 只能从消息事件里拿，手动填基本填不对。
 * 这里把三个都钉住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { MonitorStore } from '../monitor/store.js';
import {
  getAccessToken, clearToken, formatQQContent, sendQQOfficial, QQGateway, qqSecret
} from '../monitor/qq-official.js';
import { encrypt } from '../monitor/crypto.js';

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-qq-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  try {
    return fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withStoreAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-qq-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  try {
    return await fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data)
  };
}

test('消息体：去掉 markdown 星号与链接，过长截断', () => {
  const s = formatQQContent('**渠道告警**\n详情见 https://example.com/a?b=1 结束');
  assert.equal(s.includes('**'), false);
  assert.equal(s.includes('https://'), false);
  assert.match(s, /\[链接\]/);
  assert.ok(formatQQContent('x'.repeat(4000)).length <= 1501);
});

test('access_token：缓存复用、过期强制刷新、业务错误码能识别', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  let expires = 7200;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return jsonResponse({ access_token: 'tk-' + calls.length, expires_in: String(expires) });
  };
  try {
    clearToken('app-cache');
    const a = await getAccessToken('app-cache', 'sec');
    const b = await getAccessToken('app-cache', 'sec');
    assert.equal(a, b);
    assert.equal(calls.length, 1, '有效期内的第二次调用应命中缓存');

    const c = await getAccessToken('app-cache', 'sec', { force: true });
    assert.notEqual(c, a);
    assert.equal(calls.length, 2);

    // 快过期（60 秒内）应主动续期
    expires = 30;
    clearToken('app-expire');
    await getAccessToken('app-expire', 'sec');
    await getAccessToken('app-expire', 'sec');
    assert.equal(calls.length, 4, 'expires_in=30 时不应命中缓存');

    // 官方业务错误也返回 HTTP 200，必须看 body
    globalThis.fetch = async () => jsonResponse({ code: 100007, message: 'appid 不合法' });
    clearToken('app-bad');
    await assert.rejects(() => getAccessToken('app-bad', 'sec'), /100007|appid/);

    await assert.rejects(() => getAccessToken('', ''), /AppID/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('官方 QQ 群消息：地址、鉴权头、纯文本消息体', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('getAppAccessToken')) return jsonResponse({ access_token: 'tk1', expires_in: 7200 });
    calls.push({ url: u, headers: init.headers, body: JSON.parse(init.body) });
    return jsonResponse({ id: 'msg-1', timestamp: '2026-11-30T17:00:00+08:00' });
  };
  try {
    clearToken('app-send');
    const r = await sendQQOfficial({
      type: 'qq-official',
      config: JSON.stringify({
        appId: 'app-send', appSecret: 'sec', targetType: 'group', targetId: 'GROUP_OPENID_1'
      })
    }, '标题', '**渠道告警**\n渠道：a/b');

    assert.equal(r.ok, true);
    assert.equal(calls[0].url, 'https://api.sgroup.qq.com/v2/groups/GROUP_OPENID_1/messages');
    assert.equal(calls[0].headers.Authorization, 'QQBot tk1');
    assert.equal(calls[0].headers['X-Union-Appid'], 'app-send');
    assert.deepEqual(calls[0].body, { content: '渠道告警\n渠道：a/b', msg_type: 0 });

    // 单聊 + 沙箱走另一个域名
    const r2 = await sendQQOfficial({
      type: 'qq-official',
      config: JSON.stringify({
        appId: 'app-send', appSecret: 'sec', targetType: 'c2c', targetId: 'USER_OPENID', sandbox: true
      })
    }, 't', 'x');
    assert.equal(r2.ok, true);
    assert.equal(calls[1].url, 'https://sandbox.api.sgroup.qq.com/v2/users/USER_OPENID/messages');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('业务错误码转成人话：没有主动消息权限时提示去开放平台申请', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('getAppAccessToken')) return jsonResponse({ access_token: 'tk', expires_in: 7200 });
    return jsonResponse({ code: 40034105, message: 'no permission' }, 403);
  };
  try {
    clearToken('app-denied');
    const r = await sendQQOfficial({
      type: 'qq-official',
      config: JSON.stringify({ appId: 'app-denied', appSecret: 'sec', targetType: 'group', targetId: 'G' })
    }, 't', 'x');
    assert.equal(r.ok, false);
    assert.equal(r.code, 40034105);
    assert.match(r.error, /主动消息权限/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('被动回复：55 分钟内收到过消息就带 msg_id，超时/超次数回退主动消息', async () => {
  await withStoreAsync(async (store) => {
    const sends = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('getAppAccessToken')) return jsonResponse({ access_token: 'tk-p', expires_in: 7200 });
      sends.push(JSON.parse(init.body));
      // 第一次（被动）超次数，第二次（主动）成功
      return sends.length === 1
        ? jsonResponse({ code: 40034128, message: '回复次数超限' })
        : jsonResponse({ id: 'ok' });
    };
    try {
      clearToken('app-passive');
      store.upsertQQChat({
        appId: 'app-passive', kind: 'group', openid: 'G1', msgId: 'incoming-1', at: Date.now()
      });
      const target = {
        type: 'qq-official',
        config: JSON.stringify({ appId: 'app-passive', appSecret: 's', targetType: 'group', targetId: 'G1' })
      };
      const r = await sendQQOfficial(target, 't', 'x', { store, requireGateway: false });
      assert.equal(r.ok, true);
      assert.equal(sends.length, 2);
      assert.equal(sends[0].msg_id, 'incoming-1');
      assert.equal(typeof sends[0].msg_seq, 'number');
      assert.equal(sends[1].msg_id, undefined, '回退后不能再带 msg_id');
      assert.match(r.note || '', /主动消息/);

      // 消息太旧就不再尝试被动回复
      store.upsertQQChat({
        appId: 'app-passive', kind: 'group', openid: 'G2', msgId: 'old', at: Date.now() - 61 * 60_000
      });
      sends.length = 0;
      await sendQQOfficial({
        type: 'qq-official',
        config: JSON.stringify({ appId: 'app-passive', appSecret: 's', targetType: 'group', targetId: 'G2' })
      }, 't', 'x', { store, requireGateway: false });
      assert.equal(sends[0].msg_id, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('AppSecret 加密存储：能解密，兼容旧明文记录', () => {
  const enc = encrypt('SECRET-XYZ-123');
  assert.match(enc, /^v1:/);
  assert.equal(qqSecret({ appSecretEnc: enc }), 'SECRET-XYZ-123');
  assert.equal(qqSecret({ appSecret: 'plain-old' }), 'plain-old');
  assert.equal(qqSecret({}), '');
  // 密钥不对时不能抛异常，按空处理，让上层给出「AppSecret 没填全」
  assert.equal(qqSecret({ appSecretEnc: 'v1:bad:bad:bad' }), '');
});

test('openid 采集：标题与最近消息保留，空标题不覆盖旧值', () => {
  withStore((store) => {
    store.upsertQQChat({ appId: 'a1', kind: 'c2c', openid: 'U1', title: '小明', msgId: 'm1', at: 1000 });
    store.upsertQQChat({ appId: 'a1', kind: 'c2c', openid: 'U1', title: '', msgId: 'm2', at: 2000 });
    const row = store.getQQChat('a1', 'c2c', 'U1');
    assert.equal(row.title, '小明');
    assert.equal(row.last_msg_id, 'm2');
    assert.equal(row.last_msg_at, 2000);

    store.upsertQQChat({ appId: 'a2', kind: 'group', openid: 'G1' });
    assert.equal(store.listQQChats('a1').length, 1, '不同 AppID 的会话互不干扰');
    assert.equal(store.listQQChats('a2')[0].openid, 'G1');
  });
});

test('网关：hello → identify → READY，并从群消息事件里采集 group_openid 与 msg_id', async () => {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const port = wss.address().port;
  const seen = { identify: null, identified: false };

  wss.on('connection', (socket) => {
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
    socket.on('message', (buf) => {
      const msg = JSON.parse(String(buf));
      if (msg.op === 2) {
        seen.identify = msg.d;
        seen.identified = true;
        socket.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { user: { id: 'bot' } } }));
        socket.send(JSON.stringify({
          op: 0,
          t: 'GROUP_AT_MESSAGE_CREATE',
          s: 2,
          d: { id: 'incoming-msg', group_openid: 'GROUP-1', content: '<@!bot> 在吗', author: { member_openid: 'U1' } }
        }));
      }
    });
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('getAppAccessToken')) return jsonResponse({ access_token: 'tk-gw', expires_in: 7200 });
    return jsonResponse({});
  };

  const dir = mkdtempSync(join(tmpdir(), 'monitor-qq-gw-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  const gw = new QQGateway({
    appId: 'app-gw', appSecret: 'sec', store, logger: { warn() {} },
    gatewayUrl: `ws://127.0.0.1:${port}`
  });
  try {
    gw.start();
    const ok = await gw.waitOnline(5000);
    assert.equal(ok, true, '网关应在 READY 后判定在线');
    assert.equal(gw.online, true);
    assert.equal(seen.identified, true);
    assert.equal(seen.identify.token, 'QQBot tk-gw');
    assert.equal(seen.identify.intents, 1 << 25);
    assert.deepEqual(seen.identify.shard, [0, 1]);

    // 等消息事件落库
    await new Promise((r) => setTimeout(r, 100));
    const chat = store.getQQChat('app-gw', 'group', 'GROUP-1');
    assert.ok(chat, '群消息应被记录为可选择的会话');
    assert.equal(chat.last_msg_id, 'incoming-msg');
  } finally {
    gw.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    globalThis.fetch = originalFetch;
    await new Promise((resolve) => wss.close(resolve));
  }
});
