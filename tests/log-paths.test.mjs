import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { mkdtemp, rm, readdir, readFile, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { setTimeout as delay } from 'timers/promises';
import { resolveLogPaths } from '../log-paths.js';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * P3-11：日志目录没有完全跟随 LOG_DIR。
 *
 * server.js 顶部早就有 LOG_DIR 覆盖入口（测试隔离、部署挂盘都靠它），
 * 但日志落盘那段另起了一套 join(__dirname, 'logs')，于是配了 LOG_DIR 之后
 * 语音日志 / 音频 / VAD 日志照样写进仓库里的 logs/ —— 隔离失效，还会污染工作区。
 * 先测路径解析这个纯函数，再真起一次 server 确认落盘位置。
 */

test('resolveLogPaths derives every log path from LOG_DIR', () => {
  const dir = resolve(tmpdir(), 'llm-logs-unit');
  const paths = resolveLogPaths({ env: { LOG_DIR: dir }, appDir: APP_DIR });
  assert.equal(paths.root, dir);
  assert.equal(paths.audioDir, join(dir, 'audio'));
  assert.equal(paths.wsAsrDir, join(dir, 'ws-asr'));
  assert.equal(paths.vadServiceLog, join(dir, 'vad-service.log'));
  // 所有路径都必须落在同一个根下，否则 LOG_DIR 就只是部分生效
  for (const p of [paths.audioDir, paths.wsAsrDir, paths.vadServiceLog]) {
    assert.ok(p.startsWith(dir), `${p} 应位于 ${dir} 下`);
  }
});

test('resolveLogPaths falls back to the project logs dir when LOG_DIR is absent', () => {
  const paths = resolveLogPaths({ env: {}, appDir: APP_DIR });
  assert.equal(paths.root, join(APP_DIR, 'logs'));
  assert.equal(paths.audioDir, join(APP_DIR, 'logs', 'audio'));
  assert.equal(paths.vadServiceLog, join(APP_DIR, 'logs', 'vad-service.log'));
});

test('resolveLogPaths treats an empty LOG_DIR as unset', () => {
  // 空字符串在容器里很常见（`-e LOG_DIR=`），当成「没配」而不是 resolve('')（= cwd）
  const paths = resolveLogPaths({ env: { LOG_DIR: '' }, appDir: APP_DIR });
  assert.equal(paths.root, join(APP_DIR, 'logs'));
});

test('resolveLogPaths resolves a relative LOG_DIR against the process cwd', () => {
  const paths = resolveLogPaths({ env: { LOG_DIR: 'tmp-logs-check' }, appDir: APP_DIR });
  assert.ok(paths.root.startsWith(resolve('.')), '相对路径应被解析成绝对路径');
  assert.ok(!paths.root.startsWith(APP_DIR) || paths.root === resolve(APP_DIR, 'tmp-logs-check'));
});

/**
 * 源码级兜底断言：行为测试只覆盖了本用例走到的写入口（流式 ASR 日志、音频、/api/logs），
 * 定时语音日志、VAD 日志、ws-asr 流水这些要么要真上游要么要 Python 侧车，跑不起来。
 * 它们全都只是「用哪个根目录」这一件事，所以在源码上确认没有人再自己拼一份 logs 路径 ——
 * 这样将来新增写入口时，只要照抄了硬编码就会在这里被拦住。
 */
test('server.js keeps a single log root derived from LOG_DIR', async () => {
  const src = await readFile(join(APP_DIR, 'server.js'), 'utf8');
  // 先剥掉注释：解释「不要这么写」的注释里本来就会带上这个字面量
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // 只允许 log-paths.js 里出现 join(<项目根>, 'logs') 这种兜底拼法
  assert.ok(!/join\(__dirname, 'logs'\)/.test(code), 'server.js 不应再出现 join(__dirname, logs)');
  assert.ok(!/join\(__dirname, 'logs', /.test(code), 'server.js 不应再拼接 __dirname/logs 的子目录');
  assert.match(code, /const LOG_ROOT = LOG_PATHS\.root;/, 'LOG_ROOT 应派生自 LOG_PATHS');
  assert.match(code, /const LOG_AUDIO_DIR = LOG_PATHS\.audioDir;/, '音频目录应派生自 LOG_PATHS');
  assert.match(code, /const WS_ASR_DIR = LOG_PATHS\.wsAsrDir;/, '实时 ASR 流水应派生自 LOG_PATHS');
  assert.match(code, /const VAD_SERVICE_LOG = LOG_PATHS\.vadServiceLog;/, 'VAD 日志应派生自 LOG_PATHS');
});

/** 先占一个空闲端口再放掉：并发跑测试时固定端口段会撞上别人起的服务 */
async function freePort() {
  const net = await import('net');
  return new Promise((resolvePort, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

/** 起一份真实 server（临时 LOG_DIR），返回 base / dir / stop */
async function startServer() {
  const dir = await mkdtemp(join(tmpdir(), 'llm-logdir-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      // 关掉监控调度与 VAD 拉起，让这次启动只验证日志路径，别引入无关的副作用
      MONITOR_DATA_DIR: join(dir, 'monitor'),
      LOG_DIR: dir
    },
    stdio: 'ignore'
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(base + '/api/health')).ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    await delay(200);
  }
  if (!ready) {
    child.kill();
    await rm(dir, { recursive: true, force: true });
    throw new Error('服务端启动超时（20s）');
  }
  return {
    base,
    dir,
    stop: () => new Promise((r) => {
      child.kill();
      rm(dir, { recursive: true, force: true }).then(r, r);
    })
  };
}

test('a real server writes run logs under LOG_DIR, not into the project', async (t) => {
  const before = await snapshotProjectLogs();
  const app = await startServer();
  t.after(() => app.stop());

  // /api/logs/stream-log 是最轻的写日志入口：不碰网络、不需要 ASR 上游
  const res = await fetch(app.base + '/api/asr/stream-log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '你好', model: 'asr-test', totalMs: 100, startedAtMs: Date.now() - 100 })
  });
  assert.equal(res.status, 200);
  const { logId } = await res.json();
  assert.ok(logId, '应返回日志 ID');

  // 落盘位置：LOG_DIR/<YYYY-MM-DD>/<runId>.json
  const days = (await readdir(app.dir, { withFileTypes: true })).filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name));
  assert.ok(days.length >= 1, `LOG_DIR 下应有按天分的日志目录，实际：${days.map((d) => d.name).join(',') || '（空）'}`);
  const found = [];
  for (const d of days) {
    for (const f of await readdir(join(app.dir, d.name))) {
      if (f === `${logId}.json`) found.push(join(app.dir, d.name, f));
    }
  }
  assert.equal(found.length, 1, '日志文件应落在 LOG_DIR 下');
  const doc = JSON.parse(await readFile(found[0], 'utf8'));
  assert.equal(doc.runId, logId);

  // /api/logs 的 dir 字段也要报出真实根目录，否则「打开文件夹」类入口会指错地方
  const list = await (await fetch(app.base + '/api/logs')).json();
  assert.equal(resolve(list.dir), resolve(app.dir));
  assert.ok(list.items.some((i) => i.runId === logId), '新写的日志应出现在列表里');

  // 音频目录也必须在 LOG_DIR 下：上传一份 PCM，看 .in.wav 落在哪
  const pcm = Buffer.alloc(2400);
  const audio = await fetch(`${app.base}/api/logs/${logId}/audio?channel=in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: pcm
  });
  assert.equal(audio.status, 200);
  assert.ok(existsSync(join(app.dir, 'audio', `${logId}.in.wav`)), '音频应写进 LOG_DIR/audio');
  assert.ok(!existsSync(join(APP_DIR, 'logs', 'audio', `${logId}.in.wav`)), '不应写进项目内的 logs/audio');

  // 兜底：项目内的 logs/ 不能因为这次启动新增任何文件
  assert.deepEqual(await snapshotProjectLogs(), before, '项目内 logs/ 不应有新增文件');
});

/** 项目内 logs/ 的浅层快照（只到第二层，避免把历史大目录整个扫一遍） */
async function snapshotProjectLogs() {
  const root = join(APP_DIR, 'logs');
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 2) return;
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else {
        let size = 0;
        try { size = (await stat(p)).size; } catch { /* 并发删除 */ }
        out.push(`${p}:${size}`);
      }
    }
  };
  await walk(root, 0);
  return out.sort();
}
