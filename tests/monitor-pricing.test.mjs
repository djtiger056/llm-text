/**
 * 费用折算：口径一旦算错，用户看到的就是「明明在烧钱却显示 ¥0」或者「凭空多出几倍」。
 * 这里只测纯函数，落库与接口在 monitor-cost.test.mjs。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  costCents, centsToYuan, yuanToCents, cleanPrice, parseCostTz,
  dayStart, dayKeyOf, dayRange, usageOf, estimateTokens, DAY_MS
} from '../monitor/pricing.js';

test('按 token 折算费用：输入输出分别计价，单位是分', () => {
  // 351 in @ ¥2/M + 3 out @ ¥8/M = 0.000702 + 0.000024 = 0.000726 元 = 0.0726 分
  const cents = costCents({ tokensIn: 351, tokensOut: 3, priceIn: 2, priceOut: 8 });
  assert.ok(Math.abs(cents - 0.0726) < 1e-9, `实际 ${cents}`);
  assert.ok(Math.abs(centsToYuan(cents) - 0.000726) < 1e-12);
});

test('价目为空或 token 为 0 时费用为 0，不产生 NaN', () => {
  assert.equal(costCents({ tokensIn: 100, tokensOut: 10 }), 0);
  assert.equal(costCents({ tokensIn: 0, tokensOut: 0, priceIn: 5, priceOut: 5 }), 0);
  assert.equal(costCents({}), 0);
  assert.equal(costCents(null), 0);
  assert.equal(costCents({ tokensIn: -50, tokensOut: -1, priceIn: 5, priceOut: 5 }), 0);
});

test('极小额度不被舍入成 0（一次探测常常只有几毫厘）', () => {
  const cents = costCents({ tokensIn: 30, tokensOut: 1, priceIn: 0.1, priceOut: 0.4 });
  assert.ok(cents > 0, '只要有 token 有价格，就不能算成 0');
  // 30 × 0.1 + 1 × 0.4 = 3.4 → 3.4e-6 元 = 0.00034 分
  assert.ok(Math.abs(cents - 0.00034) < 1e-9, `实际 ${cents}`);
});

test('价格清洗：负数 / NaN / 超大值都收敛到安全区间', () => {
  assert.equal(cleanPrice(-3), 0);
  assert.equal(cleanPrice('abc'), 0);
  assert.equal(cleanPrice(null), 0);
  assert.equal(cleanPrice(2.5), 2.5);
  assert.equal(cleanPrice(1e9), 1e6);
  assert.equal(cleanPrice(0.123456789), 0.123457, '保留 6 位小数，避免把浮点噪声存进库');
});

test('元 ↔ 分互转是无损的（落库用分）', () => {
  assert.equal(yuanToCents(1), 100);
  assert.equal(centsToYuan(123.45), 1.2345);
  assert.equal(yuanToCents(0), 0);
});

test('日界解析：固定偏移、local、UTC+n 都认，非法值回落 local', () => {
  assert.equal(parseCostTz('+08:00'), 8 * 3600_000);
  assert.equal(parseCostTz('-05:30'), -(5 * 3600_000 + 30 * 60_000));
  assert.equal(parseCostTz('UTC+8'), 8 * 3600_000);
  assert.equal(parseCostTz('8'), 8 * 3600_000);
  assert.equal(parseCostTz('local'), 'local');
  assert.equal(parseCostTz(''), 'local');
  assert.equal(parseCostTz('Asia/Shanghai'), 'local', 'IANA 名字不在支持范围，回落进程时区');
  assert.equal(parseCostTz('+25:00'), 'local');
});

test('按 +08:00 切天：UTC 前一天 16:00 之后算「今天」', () => {
  const tz = 8 * 3600_000;
  // 2026-12-13T15:00:00Z = 2026-12-13 23:00 +08:00 → 当天
  const ts = Date.parse('2026-12-13T15:00:00Z');
  assert.equal(dayStart(ts, tz), Date.parse('2026-12-12T16:00:00Z'));
  // 再往后 2 小时 = 2026-12-14T01:00 +08:00 → 次日
  assert.equal(dayStart(ts + 2 * 3600_000, tz), Date.parse('2026-12-13T16:00:00Z'));
  // 日键是「自 1970 起的第几天」，按目标时区口径
  assert.equal(dayKeyOf(ts, tz) - dayKeyOf(ts - DAY_MS, tz), 1);
});

test('按本地时区切天：与 Date 的本地 0 点一致', () => {
  // 取一个「本地日」的中点，避免恰好在日界上做跨时区断言（测试机不一定是 +08:00）
  const mid = dayStart(Date.now() - 3600_000, 'local') + 12 * 3600_000;
  const d = new Date(dayStart(mid, 'local'));
  assert.equal(d.getHours(), 0);
  assert.equal(d.getMinutes(), 0);
  assert.equal(d.getSeconds(), 0);
  // 同一天内任意时刻，日起点不变
  assert.equal(dayStart(mid + 3600_000, 'local'), dayStart(mid, 'local'));
});

test('dayRange 返回连续日期且按时间升序，超上限截断', () => {
  const tz = 8 * 3600_000;
  const to = Date.parse('2026-12-13T04:00:00Z');
  const list = dayRange(to - 3 * DAY_MS, to, tz, 30);
  assert.equal(list.length, 4);
  assert.deepEqual(list, [...list].sort((a, b) => a - b));
  assert.equal(list.at(-1), dayStart(to, tz));
  assert.equal(dayRange(to, to - DAY_MS, tz).length, 0, '反向区间返回空');
  assert.equal(dayRange(to - 100 * DAY_MS, to, tz, 10).length, 10);
});

test('usageOf：卡流兜底的两条请求都要计入', () => {
  // 主流已经出字，兜底也完成了 → probe.js 把主流用量放进 streamTokens*
  const both = usageOf({
    level: 'l3',
    tokens_in: 400, tokens_out: 20,
    flags: { hedgeSalvaged: true, streamTokensIn: 380, streamTokensOut: 5 }
  });
  assert.equal(both.tokensIn, 780);
  assert.equal(both.tokensOut, 25);
  assert.equal(both.billedRequests, 2);

  // 主流一个 token 都没出、被兜底取代 → 只有一笔
  const onlyHedge = usageOf({ level: 'l3', tokens_in: 400, tokens_out: 20, flags: { hedge: true, hedgeSalvaged: true } });
  assert.equal(onlyHedge.tokensIn, 400);
  assert.equal(onlyHedge.billedRequests, 1);

  // 普通探测
  const plain = usageOf({ level: 'l3', tokens_in: 351, tokens_out: 3 });
  assert.deepEqual(plain, { tokensIn: 351, tokensOut: 3, estimated: false, billedRequests: 1 });

  // 上游没回 usage → 标记估算
  const est = usageOf({ level: 'l3', tokens_in: 351, tokens_out: 3, flags: { tokensEstimated: true } });
  assert.equal(est.estimated, true);
});

test('estimateTokens 与 speed-metrics 同口径（中文 1.5 字符/token）', () => {
  assert.equal(estimateTokens({ contentChars: 15, reasoningChars: 0 }), 10);
  assert.equal(estimateTokens({ contentChars: 0, reasoningChars: 3 }), 2);
  assert.equal(estimateTokens({}), 0);
});
