import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

process.env.TOKEN_MONITOR_NO_START = '1';

const {
  buildCurrentSnapshot,
  buildPricingResponse,
  findAppDataDirs,
  flushObservedDurations,
  loadPricing,
  locateConversation,
  parsePricingPayload,
  parseTranscript,
  recordObservedDuration,
  resetPricing,
  ruleForModel,
  savePricing,
} = await import('./main.mjs');

const ORIGINAL_DATA_DIR = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
const tempDirs = [];

function makeTempDir(prefix = 'tm-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTranscript(appData, convId, content, mtimeMs = null) {
  const fp = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(fp), { recursive: true });
  writeFileSync(fp, content, 'utf-8');
  if (mtimeMs !== null) {
    const sec = mtimeMs / 1000;
    utimesSync(fp, sec, sec);
  }
  return fp;
}

after(() => {
  flushObservedDurations();
  if (ORIGINAL_DATA_DIR === undefined) {
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  } else {
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = ORIGINAL_DATA_DIR;
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('多目录发现与跨目录定位', () => {
  it('findAppDataDirs 优先返回宿主目录并按字典序去重同级目录', () => {
    const root = makeTempDir('tm-dirs-');
    const hostApp = join(root, 'antigravity');
    const agyApp = join(root, 'agy');
    const zApp = join(root, 'z-cli');
    const noBrain = join(root, 'other');
    mkdirSync(join(hostApp, 'brain'), { recursive: true });
    mkdirSync(join(agyApp, 'brain'), { recursive: true });
    mkdirSync(join(zApp, 'brain'), { recursive: true });
    mkdirSync(noBrain, { recursive: true });

    const dataDir = join(hostApp, 'sidecar_data', 'token_monitor');
    mkdirSync(dataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;

    const dirs = findAppDataDirs();
    assert.deepEqual(dirs, [hostApp, agyApp, zApp]);
  });

  it('locateConversation 跳过 0 字节空文件并命中同级目录非空日志', () => {
    const root = makeTempDir('tm-loc-');
    const hostApp = join(root, 'antigravity');
    const agyApp = join(root, 'agy');
    const convId = '11111111-1111-4111-8111-111111111111';
    const dataDir = join(hostApp, 'sidecar_data', 'token_monitor');
    mkdirSync(dataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;

    writeTranscript(hostApp, convId, '');
    writeTranscript(
      agyApp,
      convId,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        model: 'gemini-3-flash',
        input_tokens: 100,
        cache_read_tokens: 50,
        output_tokens: 20,
      }) + '\n',
    );

    const located = locateConversation(convId);
    assert.equal(located.appData, agyApp);
    assert.equal(located.convId, convId);

    // 全部为空时兜底返回首个存在目录
    const emptyConvId = '22222222-2222-4222-8222-222222222222';
    writeTranscript(hostApp, emptyConvId, '');
    writeTranscript(agyApp, emptyConvId, '');
    const fallbackLoc = locateConversation(emptyConvId);
    assert.equal(fallbackLoc.appData, hostApp);
  });

  it('buildCurrentSnapshot 支持跨同级目录递归聚合子会话并防止成环', () => {
    const root = makeTempDir('tm-sub-');
    const hostApp = join(root, 'antigravity');
    const agyApp = join(root, 'agy');
    const mainId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const subId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const dataDir = join(hostApp, 'sidecar_data', 'token_monitor');
    mkdirSync(dataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;

    writeTranscript(
      hostApp,
      mainId,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          created_at: '2026-12-01T10:00:00.000Z',
          model: 'gemini-3-pro',
          input_tokens: 1000,
          cache_read_tokens: 2000,
          output_tokens: 100,
          tool_calls: [{ name: 'send_message', args: { Recipient: subId } }],
        }),
      ].join('\n') + '\n',
    );

    // 子会话故意落盘在同级目录 agyApp，且反过来引用 mainId 验证防环
    writeTranscript(
      agyApp,
      subId,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          created_at: '2026-12-01T10:00:05.000Z',
          model: 'gemini-3-flash',
          input_tokens: 400,
          cache_read_tokens: 600,
          output_tokens: 50,
          tool_calls: [{ name: 'send_message', args: { Recipient: mainId } }],
        }),
      ].join('\n') + '\n',
    );

    const snap = buildCurrentSnapshot(mainId, loadPricing());
    assert.equal(snap.found, true);
    assert.equal(snap.totals.subagentCount, 1);
    assert.equal(snap.totals.callCount, 2);
    assert.equal(snap.totals.input, 1400);
    assert.equal(snap.totals.cache, 2600);
    assert.equal(snap.totals.output, 150);
  });
});

describe('转录日志解析与增量状态机', () => {
  it('正确推导多工具末条 GENERIC 耗时、USER_INPUT 清空、同秒估算及 model 双向补齐', () => {
    const root = makeTempDir('tm-parse-');
    const hostApp = join(root, 'antigravity');
    const dataDir = join(hostApp, 'sidecar_data', 'token_monitor');
    mkdirSync(dataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;

    const convId = '33333333-3333-4333-8333-333333333333';
    const lines = [
      // 缺省 model，应向前补齐为后续首个已知模型 gemini-3-pro
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-01T10:00:00.000Z',
        input_tokens: 100,
        cache_read_tokens: 0,
        output_tokens: 40,
        tool_calls: [{ name: 'read_file' }, { name: 'read_file' }],
      }),
      JSON.stringify({ type: 'GENERIC', created_at: '2026-12-01T10:00:01.000Z', content: 'first' }),
      JSON.stringify({ type: 'GENERIC', created_at: '2026-12-01T10:00:04.000Z', content: 'second' }),
      // 同秒极快工具调用，兜底 1000ms 且 durationEstimated = true
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-01T10:00:10.000Z',
        model: 'gemini-3-pro',
        input_tokens: 120,
        cache_read_tokens: 80,
        output_tokens: 50,
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({ type: 'GENERIC', created_at: '2026-12-01T10:00:10.000Z', content: 'fast' }),
      // USER_INPUT 应清空挂起状态，后续缺省 model 应向后继承 gemini-3-pro
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 3,
        created_at: '2026-12-01T10:00:20.000Z',
        input_tokens: 200,
        cache_read_tokens: 100,
        output_tokens: 60,
        tool_calls: [{ name: 'run_command' }],
      }),
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-01T10:00:50.000Z', content: 'stop' }),
      JSON.stringify({ type: 'GENERIC', created_at: '2026-12-01T10:00:55.000Z', content: 'late' }),
    ];

    writeTranscript(hostApp, convId, lines.join('\n') + '\n', Date.parse('2026-12-01T10:01:00.000Z'));
    const parsed = parseTranscript(hostApp, convId);
    assert.equal(parsed.calls.length, 3);
    assert.equal(parsed.calls[0].model, 'gemini-3-pro');
    assert.equal(parsed.calls[0].durationMs, 4000);
    assert.equal(parsed.calls[0].durationEstimated, false);
    assert.equal(parsed.calls[0].tps, 10);

    assert.equal(parsed.calls[1].model, 'gemini-3-pro');
    assert.equal(parsed.calls[1].durationMs, 1000);
    assert.equal(parsed.calls[1].durationEstimated, true);

    assert.equal(parsed.calls[2].model, 'gemini-3-pro');
    assert.equal(parsed.calls[2].durationMs, null);
    assert.equal(parsed.calls[2].tps, null);
  });

  it('增量解析在追加、不完整尾行续写及截断重写时与全量解析完全一致', () => {
    const root = makeTempDir('tm-inc-');
    const hostApp = join(root, 'antigravity');
    const freshApp = join(root, 'fresh');
    const dataDir = join(hostApp, 'sidecar_data', 'token_monitor');
    mkdirSync(dataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;

    const convId = '44444444-4444-4444-8444-444444444444';
    const fixedMtime = Date.parse('2026-12-01T12:00:00.000Z');
    const l1 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-01T11:58:00.000Z',
      input_tokens: 150,
      cache_read_tokens: 0,
      output_tokens: 50,
      tool_calls: [{ name: 'read_file' }],
    });
    const l2 = JSON.stringify({ type: 'GENERIC', created_at: '2026-12-01T11:58:02.000Z', content: 'ok' });
    const l3 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 2,
      created_at: '2026-12-01T11:58:10.000Z',
      model: 'gemini-2.5-flash',
      input_tokens: 200,
      cache_read_tokens: 300,
      output_tokens: 80,
      tool_calls: [{ name: 'run_command' }],
    });
    const l4 = JSON.stringify({ type: 'GENERIC', created_at: '2026-12-01T11:58:14.000Z', content: 'done' });

    // 第 1 次写入：仅 l1
    writeTranscript(hostApp, convId, l1 + '\n', fixedMtime + 100);
    const p1 = parseTranscript(hostApp, convId, [hostApp]);
    assert.equal(p1.calls.length, 1);
    assert.equal(p1.calls[0].model, 'unknown');

    // 第 2 次写入：追加 l2 与截断一半的 l3（无换行）
    const splitAt = Math.floor(l3.length / 2);
    writeTranscript(hostApp, convId, `${l1}\n${l2}\n${l3.slice(0, splitAt)}`, fixedMtime + 200);
    const p2 = parseTranscript(hostApp, convId, [hostApp]);
    assert.equal(p2.calls.length, 1);
    assert.equal(p2.calls[0].durationMs, 2000);

    // 第 3 次写入：补全 l3 与 l4，并与全量解析对比
    const fullContent = `${l1}\n${l2}\n${l3}\n${l4}\n`;
    writeTranscript(hostApp, convId, fullContent, fixedMtime + 300);
    const incremental = parseTranscript(hostApp, convId, [hostApp]);

    writeTranscript(freshApp, convId, fullContent, fixedMtime + 300);
    const full = parseTranscript(freshApp, convId, [freshApp]);
    assert.deepEqual(incremental, full);

    // 第 4 次写入：文件截断重写，应自动回退全量解析
    const shorter = `${l3}\n${l4}\n`;
    writeTranscript(hostApp, convId, shorter, fixedMtime + 400);
    const afterTruncate = parseTranscript(hostApp, convId, [hostApp]);
    assert.equal(afterTruncate.calls.length, 1);
    assert.equal(afterTruncate.calls[0].step, 2);
    assert.equal(afterTruncate.calls[0].durationMs, 4000);
  });
});

describe('单价规则、载荷安全防护与耗时持久化', () => {
  it('ruleForModel 遵循精确匹配 > 最长前缀 > 关键词 > fallback 顺序', () => {
    const pricing = {
      currency: 'USD',
      cnyRate: 7.25,
      fallback: { contextLimit: 512000, input: 9, cache: 2, output: 18 },
      models: {
        'gemini-2.5-flash': { contextLimit: 512000, input: 0.15, cache: 0.0375, output: 0.6 },
        'gemini-2.5-flash-lite': { contextLimit: 512000, input: 0.075, cache: 0.01875, output: 0.3 },
        'custom-exact': { contextLimit: 128000, input: 1, cache: 0.1, output: 2 },
      },
    };
    assert.equal(ruleForModel('custom-exact', pricing).contextLimit, 128000);
    assert.equal(ruleForModel('gemini-2.5-flash-lite-preview', pricing).input, 0.075);
    assert.equal(ruleForModel('my-claude-sonnet-next', pricing).contextLimit, 200000);
    assert.equal(ruleForModel('completely-unknown-model', pricing).input, 9);
  });

  it('savePricing 保留空值、支持更新 fallback 并过滤危险键与超限键数', () => {
    const root = makeTempDir('tm-pricing-');
    const dataDir = join(root, 'antigravity', 'sidecar_data', 'token_monitor');
    mkdirSync(dataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;

    resetPricing();
    const saved = savePricing({
      currency: 'CNY',
      cnyRate: 7.5,
      fallback: { contextLimit: 256000, input: 2, cache: 0.5, output: 8 },
      models: {
        'gemini-3-pro': { contextLimit: 900000, input: '', cache: null, output: undefined },
        __proto__: { contextLimit: 1000, input: 1, cache: 1, output: 1 },
        constructor: { contextLimit: 1000, input: 1, cache: 1, output: 1 },
        ['a'.repeat(130)]: { contextLimit: 1000, input: 1, cache: 1, output: 1 },
      },
    });
    assert.equal(saved.currency, 'CNY');
    assert.equal(saved.cnyRate, 7.5);
    assert.equal(saved.fallback.contextLimit, 256000);
    assert.equal(saved.models['gemini-3-pro'].contextLimit, 900000);
    assert.equal(saved.models['gemini-3-pro'].input, 1.25);
    assert.equal(Object.prototype.hasOwnProperty.call(saved.models, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(saved.models, 'a'.repeat(130)), false);

    // 批量注入 250 个模型键，总量应受 MAX_CUSTOM_MODEL_KEYS (200) 限制
    const many = {};
    for (let i = 0; i < 250; i += 1) {
      many[`test-model-${i}`] = { contextLimit: 64000, input: 1, cache: 0.1, output: 2 };
    }
    const capped = savePricing({ models: many });
    assert.equal(Object.keys(capped.models).length, 200);
  });

  it('parsePricingPayload 拦截超大载荷、非法 JSON 与非对象类型', () => {
    assert.throws(
      () => parsePricingPayload('x'.repeat(65 * 1024)),
      (err) => err.statusCode === 413,
    );
    assert.throws(
      () => parsePricingPayload('{bad json'),
      (err) => err.statusCode === 400,
    );
    assert.throws(
      () => parsePricingPayload('[]'),
      (err) => err.statusCode === 400,
    );
    assert.deepEqual(parsePricingPayload(''), {});
  });

  it('recordObservedDuration 锁定首次观测值并在 flushObservedDurations 后落盘', () => {
    const root = makeTempDir('tm-timings-');
    const dataDir = join(root, 'antigravity', 'sidecar_data', 'token_monitor');
    mkdirSync(dataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;

    const convId = '55555555-5555-4555-8555-555555555555';
    recordObservedDuration(convId, 7, 1500);
    recordObservedDuration(convId, 7, 9999);
    flushObservedDurations();

    const persisted = JSON.parse(readFileSync(join(dataDir, 'timings.json'), 'utf-8'));
    assert.equal(persisted[`${convId}:7`], 1500);
  });

  it('buildPricingResponse 发现本地模型并在保存设置后复用缓存', () => {
    const root = makeTempDir('tm-discover-');
    const hostApp = join(root, 'antigravity');
    const dataDir = join(hostApp, 'sidecar_data', 'token_monitor');
    mkdirSync(dataDir, { recursive: true });
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;

    const convId = '66666666-6666-4666-8666-666666666666';
    writeTranscript(
      hostApp,
      convId,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-01T12:00:00.000Z',
        model: 'my-local-model-x',
        input_tokens: 100,
        cache_read_tokens: 50,
        output_tokens: 25,
      }) + '\n',
    );

    const resp1 = buildPricingResponse();
    const found1 = resp1.modelList.find((m) => m.id === 'my-local-model-x');
    assert.ok(found1);
    assert.equal(found1.usedLocally, true);

    savePricing({ models: { 'my-local-model-x': { contextLimit: 128000, input: 0.5, cache: 0.1, output: 1.5 } } });
    const resp2 = buildPricingResponse();
    const found2 = resp2.modelList.find((m) => m.id === 'my-local-model-x');
    assert.ok(found2);
    assert.equal(found2.usedLocally, true);
    assert.equal(found2.contextLimit, 128000);
  });
});
