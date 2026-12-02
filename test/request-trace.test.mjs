// 「CC request trace」请求级缓存日志的回归护栏。
//
// 为什么要有这组测试：2026-12-02 早上出现过「51 次调用 cache 全 0」，
// 当时 proxy 没有任何请求级日志，无法判断是「我们自己换了缓存桶」还是
// 「上游那段时间不给缓存」，只能靠事后跑一堆探针推断。
// 这行日志就是为了让下次同类现象十分钟内可定性：
//   sysChanged=false 且 cachedTokens=0  → 前缀没动，上游没给（客户端无解）
//   sysChanged=true                     → 我们自己换了桶（如跨天 resume 的日期行）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };

// 带 usage 的 NDJSON：cachedInputTokens 是判定命中的唯一依据
function ndjson(cached = 8192, input = 10000) {
  return [
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"hi"}',
    `{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":${input},"outputTokens":3,"cachedInputTokens":${cached}}}`,
  ];
}

// 抓出所有 trace 行并解析成对象
function traces(logs) {
  return logs.split('\n')
    .filter(l => l.includes('CC request trace'))
    .map(l => JSON.parse(l.slice(l.indexOf('{'))));
}

// trace 挂在 res 的 finish/close 上：客户端 fetch 拿到 body 之后服务端才 flush 完，
// 因此日志行通常会晚于 r.text() 一小会儿。等够行数再断言，别用固定 sleep 抢时序。
async function waitTraces(proxy, n, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const t = traces(proxy.logs());
    if (t.length >= n) return t;
    if (Date.now() > deadline) {
      throw new Error(`等 ${n} 行 trace 超时，只拿到 ${t.length} 行。日志尾部：\n${proxy.logs().slice(-1500)}`);
    }
    await sleep(25);
  }
}

const CHAT = (sys) => ({
  model: 'm', stream: false,
  messages: [{ role: 'system', content: sys }, { role: 'user', content: 'hi' }],
});

test('trace: 每个请求恰好打一行，含 session 来源与用量', async () => {
  const s = await setup({ ndjson: ndjson() });
  try {
    await (await s.proxy.post('/v1/chat/completions', CHAT('SYS-A'), AUTH)).text();
    const t = await waitTraces(s.proxy, 1);
    await sleep(100);   // 留出重复打点的机会：finish 与 close 各注册过一次，必须只出一行
    assert.equal(traces(s.proxy.logs()).length, 1,
      '一次请求只允许一行 trace（finish 与 close 不能重复打）');
    const row = t[0];
    assert.equal(row.path, '/v1/chat/completions');
    assert.equal(row.sessionSource, 'derived', '没带 session 头时应标记为内容派生');
    assert.equal(row.threadIdSent, true, '派生值是合法 UUID，因此 threadId 会写进信封');
    assert.equal(row.n, 1, '该 session 的第一次请求');
    assert.equal(row.sysChanged, null, '没有上一次可对比时置 null，不能谎报 false');
    assert.equal(row.inputTokens, 10000);
    assert.equal(row.cachedTokens, 8192);
    assert.equal(row.cacheHitPct, 81.92);
    assert.match(row.sysSha, /^[0-9a-f]{10}$/);
    assert.equal(row.sysChars, 5);
  } finally { await s.close(); }
});

test('trace: system 变了 → sysChanged=true；system 未变 → false（判据核心）', async () => {
  const s = await setup({ ndjson: ndjson(0, 10000) });
  try {
    // 同一 session（用固定 session 头锁定），只改 system —— 模拟跨天 resume
    const H = { ...AUTH, 'x-session-id': 'sess-fixed-0001' };
    await (await s.proxy.post('/v1/chat/completions', CHAT('SYS-A'), H)).text();
    await (await s.proxy.post('/v1/chat/completions', CHAT('SYS-A'), H)).text();
    await (await s.proxy.post('/v1/chat/completions', CHAT('SYS-B'), H)).text();

    const t = await waitTraces(s.proxy, 3);
    assert.equal(t[0].sysChanged, null, '首见无基线');
    assert.equal(t[1].sysChanged, false, 'system 未变必须是 false —— 此时 cachedTokens=0 就是上游没给');
    assert.equal(t[1].sysSha, t[0].sysSha);
    assert.equal(t[2].sysChanged, true, 'system 改一个字节必须报 true');
    assert.notEqual(t[2].sysSha, t[0].sysSha);
    assert.deepEqual(t.map(x => x.n), [1, 2, 3], '同 session 计数应连续');
    // cachedTokens 全 0 时命中率必须是 0 而不是 null（有输入就该算得出）
    assert.equal(t[1].cachedTokens, 0);
    assert.equal(t[1].cacheHitPct, 0);
  } finally { await s.close(); }
});

test('trace: tools 变动单独可辨（不在 deriveSessionId 输入里，但会破坏前缀）', async () => {
  const s = await setup({ ndjson: ndjson() });
  try {
    const body = (desc) => ({
      model: 'm', stream: false,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 't1', description: desc, parameters: { type: 'object', properties: {} } } }],
    });
    await (await s.proxy.post('/v1/chat/completions', body('desc A'), AUTH)).text();
    await (await s.proxy.post('/v1/chat/completions', body('desc B'), AUTH)).text();
    const t = await waitTraces(s.proxy, 2);
    assert.equal(t[0].sysChanged, null, '首见无基线');
    assert.equal(t[1].sysChanged, false, '没有 system 时两边都是空串，不该报变');
    assert.equal(t[1].toolsChanged, true, 'tools 描述变了必须报 true');
    assert.notEqual(t[1].toolsSha, t[0].toolsSha);
    assert.equal(t[1].toolsCount, 1);
  } finally { await s.close(); }
});

test('trace: session 头非 UUID 时 threadIdSent=false（但 session 仍照用）', async () => {
  const s = await setup({ ndjson: ndjson() });
  try {
    await (await s.proxy.post('/v1/chat/completions', CHAT('SYS'),
      { ...AUTH, 'x-session-id': 'pck_0123456789abcdef01234567' })).text();
    const t = await waitTraces(s.proxy, 1);
    assert.equal(t[0].sessionSource, 'x-session-id');
    assert.equal(t[0].threadIdSent, false, '非 UUID 不写 threadId，日志要如实标 false');
  } finally { await s.close(); }
});

test('trace: /v1/responses 与 /v1/messages 也各打一行（三条链路都覆盖）', async () => {
  const s = await setup({
    ndjson: [
      '{"type":"text-start"}',
      '{"type":"text-delta","text":"hi"}',
      '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":5000,"outputTokens":2,"cachedInputTokens":4096}}',
    ],
  });
  try {
    await (await s.proxy.post('/v1/responses',
      { model: 'm', stream: false, input: 'hi' }, AUTH)).text();
    await (await s.proxy.post('/v1/messages',
      { model: 'm', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, AUTH)).text();

    const t = await waitTraces(s.proxy, 2);
    const paths = t.map(x => x.path).sort();
    assert.deepEqual(paths, ['/v1/messages', '/v1/responses']);
    for (const row of t) {
      assert.equal(row.inputTokens, 5000, row.path + ' 应回报上游 inputTokens');
      assert.equal(row.cachedTokens, 4096, row.path + ' 应回报上游 cachedInputTokens');
      assert.equal(row.cacheHitPct, 81.92, row.path);
    }
  } finally { await s.close(); }
});

test('trace: 关闭开关后一行都不打（CC_TRACE_REQUESTS=false）', async () => {
  const s = await setup({ ndjson: ndjson(), env: { CC_TRACE_REQUESTS: 'false' } });
  try {
    await (await s.proxy.post('/v1/chat/completions', CHAT('SYS'), AUTH)).text();
    await sleep(200);
    assert.equal(traces(s.proxy.logs()).length, 0, '显式关闭后必须完全静默');
  } finally { await s.close(); }
});
