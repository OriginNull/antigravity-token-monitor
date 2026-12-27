/**
 * Antigravity Token Monitor Sidecar Backend
 *
 * Read-only scanner for Antigravity conversation transcripts:
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Persists user-customized model pricing & currency settings in:
 *   <ANTIGRAVITY_EXECUTABLE_DATA_DIR>/pricing.json (or alongside main.mjs standalone)
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __selfFile = fileURLToPath(import.meta.url);
const __dirname = dirname(__selfFile);
const BOOT_ID = `${process.pid}-${Date.now().toString(36)}`;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_GLOBAL_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const DELEGATION_TOOLS = new Set(['invoke_subagent', 'send_message', 'manage_subagents', 'swarm', 'run_workflow']);
const DELEGATION_RESPONSE_HINT_RE = /conversationId|conversation_id|conversation:\/\/|subagent|swarm|worker|workflow/i;
const MAX_TRANSCRIPT_CACHE = 1000;
const MAX_OVERVIEW_CACHE = 16;
const MAX_RECENT_CALLS = 100;
const MAX_TIMING_ENTRIES = 12_000;
const MAX_LIVE_TOOL_DURATIONS = 500;
const MIN_DURATION_MS = 150;
const MIN_AVG_DURATION_MS = 400;
const MAX_DURATION_MS = 180_000;
const EXTENDED_MAX_DURATION_MS = 600_000;
const LONG_STEP_MIN_OUTPUT_TOKENS = 2000;
const LONG_STEP_MIN_TPS = 5;
const MIN_AVG_OUTPUT_TOKENS = 20;
const AVG_TIER_HIGH_OUTPUT_TOKENS = 500;
const AVG_TIER_MID_OUTPUT_TOKENS = 150;
const MAX_VALID_TPS = 1500;
const MAX_PRICING_BODY_BYTES = 64 * 1024;
const MAX_CUSTOM_MODEL_KEYS = 200;
const MAX_MODEL_KEY_LEN = 128;
const TIMINGS_FLUSH_DEBOUNCE_MS = 1500;
const FULL_SCAN_INTERVAL_MS = 8000;
const ANCHOR_SAMPLE_BYTES = 256;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

// Default pricing (USD per 1M tokens) & context limits.
// Users can override any model or currency in the settings drawer.
const DEFAULT_PRICING = {
  currency: 'USD', // 'USD' | 'CNY'
  cnyRate: 7.25,
  fallback: {
    contextLimit: 512000,
    input: 1.25,
    cache: 0.3125,
    output: 10.0,
  },
  models: {
    'gemini-4-neon-xhigh': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-4-neon-high': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-4-neon': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-4-hydrogen': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-4-argon': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-helium': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-3.8-flash': { contextLimit: 512000, input: 0.15, cache: 0.0375, output: 0.6 },
    'gemini-3-pro': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-3-flash': { contextLimit: 512000, input: 0.15, cache: 0.0375, output: 0.6 },
    'gemini-2.5-pro': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-2.5-flash': { contextLimit: 512000, input: 0.15, cache: 0.0375, output: 0.6 },
    'gemini-2.5-flash-lite': { contextLimit: 512000, input: 0.075, cache: 0.01875, output: 0.3 },
    'claude-opus-5-5': { contextLimit: 512000, input: 15.0, cache: 1.5, output: 75.0 },
    'claude-opus-5': { contextLimit: 512000, input: 15.0, cache: 1.5, output: 75.0 },
    'claude-opus-4': { contextLimit: 200000, input: 15.0, cache: 1.5, output: 75.0 },
    'claude-sonnet-4': { contextLimit: 200000, input: 3.0, cache: 0.3, output: 15.0 },
  },
};

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function statOf(filePath) {
  try {
    const s = statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size, ino: s.ino };
  } catch {
    return { mtime: 0, size: -1, ino: 0 };
  }
}

function findAppDataDirs() {
  const dirs = [];
  const seen = new Set();
  const addIfValid = (candidate) => {
    if (!candidate || seen.has(candidate)) return;
    if (existsSync(join(candidate, 'brain'))) {
      seen.add(candidate);
      dirs.push(candidate);
    }
  };

  let root = join(homedir(), '.gemini');
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) !== 'sidecar_data') continue;
      const appData = dirname(d);
      addIfValid(appData);
      root = dirname(appData);
      break;
    }
  }

  for (const name of safeReaddir(root).sort()) {
    addIfValid(join(root, name));
  }
  return dirs;
}

function dataFilePath(filename) {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    try {
      mkdirSync(dataDir, { recursive: true });
      return join(dataDir, filename);
    } catch {
      // fall through
    }
  }
  return join(__dirname, filename);
}

function pricingFilePath() {
  return dataFilePath('pricing.json');
}

function timingsFilePath() {
  return dataFilePath('timings.json');
}

function writeFileAtomic(fp, content) {
  const tmp = `${fp}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmp, content, 'utf-8');
    renameSync(tmp, fp);
  } catch {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    writeFileSync(fp, content, 'utf-8');
  }
}

// ---------------------------------------------------------------------------
// Observed step duration store (captures live mtime for text-only responses)
// ---------------------------------------------------------------------------

let timingsLoadedPath = null;
let timingsDirty = false;
let timingsFlushTimer = null;
let exitHooksRegistered = false;
const observedDurations = new Map(); // `${convId}:${step}` -> durationMs（仅持久化纯文本/压缩步骤）
const liveToolDurations = new Map(); // `${convId}:${step}` -> durationMs（纯内存瞬态观测，仅用于带工具步骤在 GENERIC 落盘前的实时展示）

function flushObservedDurations() {
  if (timingsFlushTimer) {
    clearTimeout(timingsFlushTimer);
    timingsFlushTimer = null;
  }
  if (!timingsDirty) return;
  const fp = timingsLoadedPath || timingsFilePath();
  timingsDirty = false;
  try {
    writeFileAtomic(fp, JSON.stringify(Object.fromEntries(observedDurations)) + '\n');
  } catch {
    // ignore write failure in read-only env
  }
}

function scheduleTimingsFlush() {
  if (timingsFlushTimer) return;
  timingsFlushTimer = setTimeout(() => {
    timingsFlushTimer = null;
    flushObservedDurations();
  }, TIMINGS_FLUSH_DEBOUNCE_MS);
  if (typeof timingsFlushTimer.unref === 'function') timingsFlushTimer.unref();
}

function ensureTimingsLoaded() {
  const fp = timingsFilePath();
  if (timingsLoadedPath === fp) return;
  if (timingsDirty && timingsLoadedPath) {
    flushObservedDurations();
  }
  timingsLoadedPath = fp;
  observedDurations.clear();
  liveToolDurations.clear();
  timingsDirty = false;
  try {
    if (!existsSync(fp)) return;
    const raw = JSON.parse(readFileSync(fp, 'utf-8'));
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        const ms = Number(v);
        if (k && Number.isFinite(ms) && ms >= MIN_DURATION_MS && ms <= EXTENDED_MAX_DURATION_MS) {
          observedDurations.set(k, Math.round(ms));
        }
      }
    }
  } catch {
    // ignore corrupt cache
  }
}

function isValidStepDuration(output, durationMs) {
  if (!(output > 0) || !(durationMs >= MIN_DURATION_MS)) return false;
  if (durationMs <= MAX_DURATION_MS) return true;
  if (durationMs <= EXTENDED_MAX_DURATION_MS) {
    const tps = output / (durationMs / 1000);
    return Number.isFinite(tps) && output >= LONG_STEP_MIN_OUTPUT_TOKENS && tps >= LONG_STEP_MIN_TPS;
  }
  return false;
}

function getObservedDuration(convId, step) {
  ensureTimingsLoaded();
  return observedDurations.get(`${convId}:${step}`) ?? null;
}

function recordObservedDuration(convId, step, durationMs, output = null) {
  const ms = Math.round(Number(durationMs));
  if (!Number.isFinite(ms) || ms < MIN_DURATION_MS || ms > EXTENDED_MAX_DURATION_MS) return;
  if (output !== null && !isValidStepDuration(output, ms)) return;
  ensureTimingsLoaded();
  const key = `${convId}:${step}`;
  // 保留首次落盘时捕获的精准耗时，避免后续文件 mtime 漂移覆盖
  if (observedDurations.has(key)) return;
  observedDurations.set(key, ms);
  while (observedDurations.size > MAX_TIMING_ENTRIES) {
    const oldest = observedDurations.keys().next().value;
    observedDurations.delete(oldest);
  }
  timingsDirty = true;
  scheduleTimingsFlush();
}

function deleteObservedDuration(convId, step) {
  ensureTimingsLoaded();
  const key = `${convId}:${step}`;
  if (!observedDurations.delete(key)) return;
  timingsDirty = true;
  scheduleTimingsFlush();
}

function getLiveToolDuration(convId, step) {
  return liveToolDurations.get(`${convId}:${step}`) ?? null;
}

function recordLiveToolDuration(convId, step, durationMs, output) {
  const ms = Math.round(Number(durationMs));
  if (!Number.isFinite(ms) || !isValidStepDuration(output, ms)) return;
  const key = `${convId}:${step}`;
  // 锁定首次落盘观测耗时，避免工具执行期间文件状态变化引起耗时漂移
  if (liveToolDurations.has(key)) return;
  liveToolDurations.set(key, ms);
  while (liveToolDurations.size > MAX_LIVE_TOOL_DURATIONS) {
    const oldest = liveToolDurations.keys().next().value;
    liveToolDurations.delete(oldest);
  }
}

function deleteLiveToolDuration(convId, step) {
  liveToolDurations.delete(`${convId}:${step}`);
}

function calcStepTps(output, durationMs) {
  if (!isValidStepDuration(output, durationMs)) return null;
  const tps = output / (durationMs / 1000);
  if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_VALID_TPS) return null;
  return tps;
}

function isAvgSpeedSample(output, durationMs, tps, estimated = false) {
  return (
    !estimated &&
    tps !== null &&
    output >= MIN_AVG_OUTPUT_TOKENS &&
    durationMs >= MIN_AVG_DURATION_MS &&
    isValidStepDuration(output, durationMs)
  );
}

function createAvgSpeedAccumulator() {
  return {
    high: { output: 0, durationMs: 0, count: 0 },
    mid: { output: 0, durationMs: 0, count: 0 },
    all: { output: 0, durationMs: 0, count: 0 },
  };
}

function addAvgSpeedSample(acc, output, durationMs, tps, estimated = false) {
  if (!isAvgSpeedSample(output, durationMs, tps, estimated)) return;
  acc.all.output += output;
  acc.all.durationMs += durationMs;
  acc.all.count += 1;
  if (output >= AVG_TIER_MID_OUTPUT_TOKENS) {
    acc.mid.output += output;
    acc.mid.durationMs += durationMs;
    acc.mid.count += 1;
  }
  if (output >= AVG_TIER_HIGH_OUTPUT_TOKENS) {
    acc.high.output += output;
    acc.high.durationMs += durationMs;
    acc.high.count += 1;
  }
}

function finalizeAvgSpeed(acc) {
  // 优先采用长输出样本（>=500 Token）计算加权均速以显著削弱长上下文 TTFT 稀释；样本不足时逐级优雅降级
  const tiers = [
    ['high', acc.high],
    ['mid', acc.mid],
    ['all', acc.all],
  ];
  for (const [tier, bucket] of tiers) {
    if (bucket.durationMs > 0 && bucket.count > 0) {
      return {
        avgTps: bucket.output / (bucket.durationMs / 1000),
        sampleCount: bucket.count,
        avgTier: tier,
      };
    }
  }
  return { avgTps: null, sampleCount: 0, avgTier: null };
}

function sanitizeModelRule(rule, base) {
  const num = (v, fb) => {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return fb;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fb;
  };
  const rawLimit = rule?.contextLimit;
  const limit =
    rawLimit === null || rawLimit === undefined || rawLimit === '' || typeof rawLimit === 'boolean'
      ? NaN
      : Number(rawLimit);
  return {
    contextLimit: Number.isFinite(limit) && limit >= 1000 ? Math.round(limit) : base.contextLimit,
    input: num(rule?.input, base.input),
    cache: num(rule?.cache, base.cache),
    output: num(rule?.output, base.output),
  };
}

function isSafeModelKey(k) {
  if (typeof k !== 'string') return false;
  const trimmed = k.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_MODEL_KEY_LEN && !FORBIDDEN_KEYS.has(k) && !FORBIDDEN_KEYS.has(trimmed);
}

function parsePricingPayload(data) {
  let body = data;
  if (typeof data === 'string') {
    if (Buffer.byteLength(data, 'utf-8') > MAX_PRICING_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    try {
      body = data ? JSON.parse(data) : {};
    } catch (parseErr) {
      const err = new Error(`Invalid JSON payload: ${parseErr.message}`);
      err.statusCode = 400;
      throw err;
    }
  } else if (data === null || data === undefined) {
    body = {};
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const err = new Error('Pricing payload must be a JSON object');
    err.statusCode = 400;
    throw err;
  }
  return body;
}

function loadPricing() {
  const fp = pricingFilePath();
  let saved = null;
  try {
    if (existsSync(fp)) {
      saved = JSON.parse(readFileSync(fp, 'utf-8'));
    }
  } catch {
    saved = null;
  }

  const currency = saved?.currency === 'CNY' ? 'CNY' : 'USD';
  const rateNum = Number(saved?.cnyRate);
  const cnyRate = Number.isFinite(rateNum) && rateNum > 0 ? rateNum : DEFAULT_PRICING.cnyRate;
  const fallback = sanitizeModelRule(saved?.fallback, DEFAULT_PRICING.fallback);
  const models = {};
  for (const [k, v] of Object.entries(DEFAULT_PRICING.models)) {
    models[k] = { ...v };
  }
  if (saved?.models && typeof saved.models === 'object' && !Array.isArray(saved.models)) {
    for (const [k, v] of Object.entries(saved.models)) {
      if (!isSafeModelKey(k)) continue;
      const exists = Object.prototype.hasOwnProperty.call(models, k);
      if (!exists && Object.keys(models).length >= MAX_CUSTOM_MODEL_KEYS) continue;
      models[k] = sanitizeModelRule(v, exists ? models[k] : fallback);
    }
  }
  return { currency, cnyRate, fallback, models };
}

function savePricing(payload) {
  const current = loadPricing();
  const rawRate = payload?.cnyRate;
  const parsedRate =
    rawRate === null || rawRate === undefined || rawRate === '' || typeof rawRate === 'boolean'
      ? NaN
      : Number(rawRate);
  const next = {
    currency: payload?.currency === 'CNY' ? 'CNY' : payload?.currency === 'USD' ? 'USD' : current.currency,
    cnyRate: Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : current.cnyRate,
    fallback:
      payload?.fallback && typeof payload.fallback === 'object' && !Array.isArray(payload.fallback)
        ? sanitizeModelRule(payload.fallback, current.fallback)
        : current.fallback,
    models: { ...current.models },
  };
  if (payload?.models && typeof payload.models === 'object' && !Array.isArray(payload.models)) {
    for (const [k, v] of Object.entries(payload.models)) {
      if (!isSafeModelKey(k)) continue;
      const exists = Object.prototype.hasOwnProperty.call(next.models, k);
      if (!exists && Object.keys(next.models).length >= MAX_CUSTOM_MODEL_KEYS) continue;
      next.models[k] = sanitizeModelRule(v, exists ? next.models[k] : next.fallback);
    }
  }
  writeFileAtomic(pricingFilePath(), JSON.stringify(next, null, 2) + '\n');
  overviewCache.clear();
  return next;
}

function resetPricing() {
  const fp = pricingFilePath();
  const next = structuredClone(DEFAULT_PRICING);
  writeFileAtomic(fp, JSON.stringify(next, null, 2) + '\n');
  overviewCache.clear();
  return next;
}

function extractRawModelName(obj) {
  const candidates = [obj?.model, obj?.model_name, obj?.modelId];
  for (const val of candidates) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && trimmed.toLowerCase() !== 'unknown') return trimmed;
    }
  }
  return '';
}

function formatModelName(raw) {
  if (!raw || typeof raw !== 'string') return '未知模型';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown') return '未知模型';
  const parts = trimmed.split(/[-_]+/).filter(Boolean);
  if (!parts.length) return trimmed;
  const qualifiers = new Set(['xhigh', 'high', 'low', 'medium', 'fast', 'thinking', 'preview', 'exp']);
  const qualifierLabels = { xhigh: 'XHigh' };
  const main = [];
  const tags = [];
  for (const p of parts) {
    const lower = p.toLowerCase();
    if (qualifiers.has(lower)) {
      tags.push(qualifierLabels[lower] || lower.charAt(0).toUpperCase() + lower.slice(1));
    } else if (/^\d+(\.\d+)?$/.test(p)) {
      if (main.length > 0 && /^\d$/.test(p) && /^\d$/.test(main[main.length - 1])) {
        main[main.length - 1] = `${main[main.length - 1]}.${p}`;
      } else {
        main.push(p);
      }
    } else {
      main.push(lower.charAt(0).toUpperCase() + lower.slice(1));
    }
  }
  return tags.length ? `${main.join(' ')} (${tags.join(' ')})` : main.join(' ');
}

function ruleForModel(modelId, pricing) {
  const id = String(modelId || '').toLowerCase();
  if (id && pricing.models[id]) return pricing.models[id];
  if (modelId && pricing.models[modelId]) return pricing.models[modelId];
  // Fuzzy prefix match: longest prefix wins (e.g. gemini-2.5-flash-lite over gemini-2.5-flash)
  if (id) {
    let bestRule = null;
    let bestScore = -1;
    for (const [k, v] of Object.entries(pricing.models)) {
      const kl = k.toLowerCase();
      if (id.startsWith(kl)) {
        const score = kl.length * 2 + 1;
        if (score > bestScore) {
          bestScore = score;
          bestRule = v;
        }
      } else if (kl.startsWith(id)) {
        const score = id.length * 2;
        if (score > bestScore) {
          bestScore = score;
          bestRule = v;
        }
      }
    }
    if (bestRule) return bestRule;
  }
  if (id.includes('flash-lite') || id.includes('lite')) {
    return { contextLimit: 512000, input: 0.075, cache: 0.01875, output: 0.3 };
  }
  if (id.includes('flash')) {
    return { contextLimit: 512000, input: 0.15, cache: 0.0375, output: 0.6 };
  }
  if (id.includes('opus')) {
    return { contextLimit: 200000, input: 15.0, cache: 1.5, output: 75.0 };
  }
  if (id.includes('sonnet')) {
    return { contextLimit: 200000, input: 3.0, cache: 0.3, output: 15.0 };
  }
  return pricing.fallback;
}

function calcCostUsd(input, cache, output, rule) {
  const cost = (input * rule.input + cache * rule.cache + output * rule.output) / 1_000_000;
  const saved = (cache * Math.max(0, rule.input - rule.cache)) / 1_000_000;
  return { cost, saved };
}

function shortHash(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 16);
}

function pricingHash(pricing) {
  return shortHash(
    JSON.stringify({
      currency: pricing.currency,
      cnyRate: pricing.cnyRate,
      fallback: pricing.fallback,
      models: pricing.models,
    }),
  );
}

// ---------------------------------------------------------------------------
// Transcript parser with mtime+size LRU cache
// ---------------------------------------------------------------------------

const transcriptCache = new Map(); // filePath -> { key, state, parsed }
const overviewCache = new Map(); // range -> { etag, snapshot }
let discoveredModelsCache = { etag: '', models: [] };

function transcriptPath(appData, convId) {
  return join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
}

function collectRegisteredSubagents(appData, convId) {
  if (!appData || !convId) return [];
  const subDir = join(appData, 'brain', convId, '.system_generated', 'subagents');
  const selfLower = convId.toLowerCase();
  const ids = [];
  for (const entry of safeReaddir(subDir)) {
    if (!entry.endsWith('.json')) continue;
    const rawId = entry.slice(0, -5);
    if (!ID_RE.test(rawId)) continue;
    const norm = rawId.toLowerCase();
    if (norm !== selfLower) ids.push(norm);
  }
  return ids;
}

function getCachedTranscriptEntry(fp) {
  const cached = transcriptCache.get(fp);
  if (!cached) return null;
  transcriptCache.delete(fp);
  transcriptCache.set(fp, cached);
  return cached;
}

function setCachedTranscript(fp, key, state, parsed) {
  if (transcriptCache.has(fp)) {
    transcriptCache.delete(fp);
  }
  transcriptCache.set(fp, { key, state, parsed });
  while (transcriptCache.size > MAX_TRANSCRIPT_CACHE) {
    const oldestKey = transcriptCache.keys().next().value;
    transcriptCache.delete(oldestKey);
  }
}

function extractUuids(value, selfLower, targetSet) {
  if (typeof value !== 'string' || !value) return;
  const matches = value.match(UUID_GLOBAL_RE) || [];
  for (const id of matches) {
    const norm = id.toLowerCase();
    if (norm !== selfLower) {
      targetSet.add(norm);
    }
  }
}

function resolveConversationLocation(convId, dirs = findAppDataDirs(), preferredAppData = null) {
  if (!convId || !ID_RE.test(convId)) return null;
  const ordered = [];
  const seen = new Set();
  if (preferredAppData) {
    seen.add(preferredAppData);
    ordered.push(preferredAppData);
  }
  for (const d of dirs) {
    if (d && !seen.has(d)) {
      seen.add(d);
      ordered.push(d);
    }
  }
  let firstExisting = null;
  for (const appData of ordered) {
    const st = statOf(transcriptPath(appData, convId));
    if (st.size > 0) {
      return { appData, convId };
    }
    if (st.size >= 0 && !firstExisting) {
      firstExisting = appData;
    }
  }
  return firstExisting ? { appData: firstExisting, convId } : null;
}

function createParserState(selfLower) {
  return {
    selfLower,
    rawCalls: [],
    subagentIds: new Set(),
    lastKnownModel: null,
    firstKnownModel: null,
    // 记录当前 PLANNER_RESPONSE 派发后待匹配的工具响应队列（每项表示该响应是否属于委派类工具）
    pendingToolFlags: [],
    // 用于推导单步端到端耗时（流式多工具调用时取最后一条对应 GENERIC 的起始时间戳）
    pendingDurationCall: null,
    pendingDurationRemaining: 0,
    // 用于推导自动压缩 CHECKPOINT 耗时（紧跟自动续跑 PLANNER_RESPONSE 时取其起始时间）
    pendingCheckpointCall: null,
    // 指向末尾刚落盘的完成回复：无工具/压缩持久化到 timings.json；带工具仅作纯内存瞬态观测，消除工具执行真空期无速率问题
    lastRecordCall: null,
    byteOffset: 0,
    ino: 0,
    headSample: Buffer.alloc(0),
    tailSample: Buffer.alloc(0),
  };
}

function cloneParserState(state) {
  const rawCalls = state.rawCalls.map((c) => ({ ...c }));
  const remapRef = (ref) => {
    if (!ref) return null;
    const idx = state.rawCalls.lastIndexOf(ref);
    return idx >= 0 ? rawCalls[idx] : null;
  };
  return {
    selfLower: state.selfLower,
    rawCalls,
    subagentIds: new Set(state.subagentIds),
    lastKnownModel: state.lastKnownModel,
    firstKnownModel: state.firstKnownModel,
    pendingToolFlags: [...state.pendingToolFlags],
    pendingDurationCall: remapRef(state.pendingDurationCall),
    pendingDurationRemaining: state.pendingDurationRemaining,
    pendingCheckpointCall: remapRef(state.pendingCheckpointCall),
    lastRecordCall: remapRef(state.lastRecordCall),
    byteOffset: state.byteOffset,
    ino: state.ino,
    headSample: state.headSample,
    tailSample: state.tailSample,
  };
}

function feedTranscriptLines(state, text, fallbackMtime) {
  if (!text) return;
  const resolveDurationByNextTs = (target, nextTs, allowFallback = true) => {
    if (!target || target.rawTs === null) return;
    if (!Number.isFinite(nextTs)) return;
    const dt = Math.round(nextTs - target.rawTs);
    if (isValidStepDuration(target.output, dt)) {
      target.durationMs = dt;
      target.fallbackDurationMs = null;
    } else if (
      allowFallback &&
      target.durationMs === null &&
      dt >= 0 &&
      dt < MIN_DURATION_MS &&
      target.output > 0 &&
      target.output <= MAX_VALID_TPS
    ) {
      // ISO 时间戳精度为整秒，极快工具调用与下一条 GENERIC 同秒时兜底 1s（不计入均速分母）
      target.fallbackDurationMs = 1000;
    }
  };

  const lines = text.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      const input = Number(obj.input_tokens) || 0;
      const cache = Number(obj.cache_read_tokens) || 0;
      const output = Number(obj.output_tokens) || 0;
      const rawModel = extractRawModelName(obj);
      if (rawModel) {
        state.lastKnownModel = rawModel;
        if (!state.firstKnownModel) {
          state.firstKnownModel = rawModel;
          // 若会话开头几条调用缺省 model、后续才出现显式模型名，则向前补全
          for (const c of state.rawCalls) {
            if (c.model === 'unknown') c.model = rawModel;
          }
        }
      }
      // 部分 SYSTEM_MESSAGE 唤醒或分支重试步骤会缺省 model 字段，回退继承同会话最近已知模型
      const model = rawModel || state.lastKnownModel || 'unknown';
      const rawTs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      const isDone = !obj.status || obj.status === 'DONE';

      // 若前一条是自动压缩 CHECKPOINT 且紧跟本条续跑 PLANNER_RESPONSE，可据此推导压缩耗时
      if (state.pendingCheckpointCall) {
        resolveDurationByNextTs(state.pendingCheckpointCall, rawTs, false);
        state.pendingCheckpointCall = null;
      }

      // 不使用下一条 PLANNER_RESPONSE 推导前一条普通调用耗时，避免将轮间等待或工具执行时间计入生成速率
      state.pendingDurationCall = null;
      state.pendingDurationRemaining = 0;
      state.lastRecordCall = null;

      if (input > 0 || cache > 0 || output > 0) {
        const callItem = {
          step: Number(obj.step_index) || 0,
          ts: Number.isFinite(rawTs) ? rawTs : fallbackMtime,
          rawTs: Number.isFinite(rawTs) ? rawTs : null,
          model,
          input,
          cache,
          output,
          hasTools,
          isCheckpoint: false,
          durationMs: null,
          fallbackDurationMs: null,
          durationEstimated: false,
          tps: null,
        };
        state.rawCalls.push(callItem);
        if (isDone) {
          if (hasTools) {
            state.pendingDurationCall = callItem;
            state.pendingDurationRemaining = obj.tool_calls.length;
          }
          // 带工具步骤在工具执行期间（GENERIC 尚未落盘）走纯内存瞬态观测，无工具步骤走 timings.json 持久化
          state.lastRecordCall = callItem;
        }
      }
      state.pendingToolFlags = [];
      if (hasTools) {
        for (const tc of obj.tool_calls) {
          const name = tc?.name;
          const isDelegation = typeof name === 'string' && DELEGATION_TOOLS.has(name);
          state.pendingToolFlags.push(isDelegation);
          if (!isDelegation) continue;
          // 从 send_message / manage_subagents 等工具入参直接提取关联子会话 ID
          const args = tc?.args;
          if (args && typeof args === 'object') {
            if (name === 'send_message' && typeof args.Recipient === 'string') {
              extractUuids(args.Recipient, state.selfLower, state.subagentIds);
            } else if (name === 'manage_subagents' && args.ConversationIds !== undefined) {
              extractUuids(
                typeof args.ConversationIds === 'string' ? args.ConversationIds : JSON.stringify(args.ConversationIds),
                state.selfLower,
                state.subagentIds,
              );
            }
          }
        }
      }
    } else if (obj.type === 'CHECKPOINT') {
      // 上下文压缩（自动压缩或 /compact）是一次真实 LLM 摘要调用，需计入 Token 与费用
      const input = Number(obj.input_tokens) || 0;
      const cache = Number(obj.cache_read_tokens) || 0;
      const output = Number(obj.output_tokens) || 0;
      const rawModel = extractRawModelName(obj);
      if (rawModel) {
        state.lastKnownModel = rawModel;
        if (!state.firstKnownModel) {
          state.firstKnownModel = rawModel;
          for (const c of state.rawCalls) {
            if (c.model === 'unknown') c.model = rawModel;
          }
        }
      }
      const model = rawModel || state.lastKnownModel || 'unknown';
      const rawTs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
      const isDone = !obj.status || obj.status === 'DONE';

      state.pendingDurationCall = null;
      state.pendingDurationRemaining = 0;
      state.pendingCheckpointCall = null;
      state.lastRecordCall = null;
      state.pendingToolFlags = [];

      if (input > 0 || cache > 0 || output > 0) {
        const callItem = {
          step: Number(obj.step_index) || 0,
          ts: Number.isFinite(rawTs) ? rawTs : fallbackMtime,
          rawTs: Number.isFinite(rawTs) ? rawTs : null,
          model,
          input,
          cache,
          output,
          hasTools: false,
          isCheckpoint: true,
          durationMs: null,
          fallbackDurationMs: null,
          durationEstimated: false,
          tps: null,
        };
        state.rawCalls.push(callItem);
        if (isDone) {
          state.pendingCheckpointCall = callItem;
          state.lastRecordCall = callItem;
        }
      }
    } else {
      state.lastRecordCall = null;
      state.pendingCheckpointCall = null;
      // 流式多工具调用时宿主会在首个工具生成完毕后就写入第一条 GENERIC，
      // 持续消费直到本轮工具对应的全部 GENERIC 结束（最后一条的起始时间即模型生成完毕时刻）
      if (state.pendingDurationCall && state.pendingDurationRemaining > 0 && obj.type === 'GENERIC') {
        const nextTs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
        resolveDurationByNextTs(state.pendingDurationCall, nextTs, true);
        state.pendingDurationRemaining -= 1;
        if (state.pendingDurationRemaining <= 0) {
          state.pendingDurationCall = null;
          state.pendingDurationRemaining = 0;
        }
      } else if (obj.type === 'USER_INPUT') {
        state.pendingDurationCall = null;
        state.pendingDurationRemaining = 0;
      }

      if (obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
        // 匹配系统转发的 subagent / swarm / workflow 回传消息（例如 sender=<uuid>）
        const senderMatches = obj.content.matchAll(/\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi);
        for (const m of senderMatches) {
          const norm = m[1].toLowerCase();
          if (norm !== state.selfLower) state.subagentIds.add(norm);
        }
        if (DELEGATION_RESPONSE_HINT_RE.test(obj.content)) {
          const refMatches = obj.content.matchAll(/(?:conversation:\/\/|conversationId["']?\s*[:=]\s*["']?)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi);
          for (const m of refMatches) {
            const norm = m[1].toLowerCase();
            if (norm !== state.selfLower) state.subagentIds.add(norm);
          }
        }
      } else if (state.pendingToolFlags.length > 0 && obj.type !== 'USER_INPUT') {
        const isDelegationResp = state.pendingToolFlags.shift();
        if (isDelegationResp && typeof obj.content === 'string' && DELEGATION_RESPONSE_HINT_RE.test(obj.content)) {
          extractUuids(obj.content, state.selfLower, state.subagentIds);
        }
      } else if (obj.type === 'USER_INPUT') {
        state.pendingToolFlags = [];
      }
    }
  }
}

function readExact(fd, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = readSync(fd, buf, totalRead, length - totalRead, position + totalRead);
    if (n <= 0) break;
    totalRead += n;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

function verifyAppendAnchor(fd, cachedState) {
  if (cachedState.byteOffset <= 0) return false;
  const headLen = cachedState.headSample.length;
  const tailLen = cachedState.tailSample.length;
  if (headLen <= 0 || tailLen <= 0 || tailLen > cachedState.byteOffset) return false;
  const headBuf = readExact(fd, headLen, 0);
  if (headBuf.length !== headLen || Buffer.compare(headBuf, cachedState.headSample) !== 0) return false;
  const tailBuf = readExact(fd, tailLen, cachedState.byteOffset - tailLen);
  if (tailBuf.length !== tailLen || Buffer.compare(tailBuf, cachedState.tailSample) !== 0) return false;
  return true;
}

function finalizeTranscript(state, st, key, appData, dirs) {
  const selfLower = state.selfLower;
  let lastObservedOverride = null;
  let lastObservedEstimated = false;

  // 文件最后一条有效记录是刚写完落盘的 PLANNER_RESPONSE 或 CHECKPOINT 时，文件 mtime 即落盘完成时间：
  // - 无工具调用 / CHECKPOINT：持久化到 timings.json
  // - 带工具调用（工具正在后台运行、GENERIC 尚未落盘）：仅记录到纯内存 liveToolDurations，消除实时空白且绝不污染 timings.json
  if (state.lastRecordCall && state.lastRecordCall.durationMs === null && state.lastRecordCall.rawTs !== null) {
    const target = state.lastRecordCall;
    if (target.hasTools) {
      const existingLive = getLiveToolDuration(selfLower, target.step);
      if (existingLive !== null) {
        lastObservedOverride = existingLive;
      } else {
        const dt = Math.round(st.mtime - target.rawTs);
        if (isValidStepDuration(target.output, dt)) {
          lastObservedOverride = dt;
          recordLiveToolDuration(selfLower, target.step, dt, target.output);
        } else if (dt >= 0 && dt < MIN_DURATION_MS && target.output > 0 && target.output <= MAX_VALID_TPS) {
          lastObservedOverride = 1000;
          lastObservedEstimated = true;
        }
      }
    } else {
      const existingObs = getObservedDuration(selfLower, target.step);
      if (existingObs !== null) {
        lastObservedOverride = existingObs;
      } else {
        const dt = Math.round(st.mtime - target.rawTs);
        if (isValidStepDuration(target.output, dt)) {
          lastObservedOverride = dt;
          recordObservedDuration(selfLower, target.step, dt, target.output);
        } else if (dt >= 0 && dt < MIN_DURATION_MS && target.output > 0 && target.output <= MAX_VALID_TPS) {
          lastObservedOverride = 1000;
          lastObservedEstimated = true;
        }
      }
    }
  }

  // 生成对外只读副本，绝不破坏内部 state.rawCalls 中的 rawTs / fallbackDurationMs 供后续增量解析使用
  const calls = state.rawCalls.map((c) => {
    const model = c.model === 'unknown' && state.firstKnownModel ? state.firstKnownModel : c.model;
    let durationMs = c.durationMs;
    let durationEstimated = false;
    if (durationMs !== null) {
      // 若已由 GENERIC / 自动压缩精确推导耗时，回收旧版 timings.json 冗余条目并释放内存瞬态观测
      deleteObservedDuration(selfLower, c.step);
      deleteLiveToolDuration(selfLower, c.step);
    } else if (c === state.lastRecordCall && lastObservedOverride !== null) {
      durationMs = lastObservedOverride;
      durationEstimated = lastObservedEstimated;
    } else {
      const obs = c.hasTools
        ? (getLiveToolDuration(selfLower, c.step) ?? getObservedDuration(selfLower, c.step))
        : getObservedDuration(selfLower, c.step);
      if (obs !== null && isValidStepDuration(c.output, obs)) {
        durationMs = obs;
      } else if (c.fallbackDurationMs !== null) {
        durationMs = c.fallbackDurationMs;
        durationEstimated = true;
      }
    }
    return {
      step: c.step,
      ts: c.ts,
      model,
      input: c.input,
      cache: c.cache,
      output: c.output,
      isCheckpoint: Boolean(c.isCheckpoint),
      durationMs,
      durationEstimated,
      tps: calcStepTps(c.output, durationMs),
    };
  });

  // 合并转录日志提取与原生 .system_generated/subagents 注册目录，仅保留磁盘真实存在日志的子会话
  const lookupDirs = dirs || findAppDataDirs();
  const candidateSubagents = new Set(state.subagentIds);
  for (const regId of collectRegisteredSubagents(appData, selfLower)) {
    candidateSubagents.add(regId);
  }
  const validSubagents = [];
  for (const sid of candidateSubagents) {
    if (resolveConversationLocation(sid, lookupDirs, appData)) {
      validSubagents.push(sid);
    }
  }

  return {
    convId: selfLower,
    key,
    mtime: st.mtime,
    calls,
    subagents: validSubagents,
  };
}

function parseTranscript(appData, convId, dirs = null) {
  if (!appData || !convId) return null;
  const fp = transcriptPath(appData, convId);
  const st = statOf(fp);
  if (st.size < 0) return null;

  const key = `${st.mtime}:${st.size}`;
  const cached = getCachedTranscriptEntry(fp);
  if (cached && cached.key === key) return cached.parsed;

  const selfLower = convId.toLowerCase();
  let state = null;
  let workingState = null;

  // 尝试基于字节偏移量与首尾指纹锚点进行增量解析
  if (cached?.state && cached.state.ino === st.ino && cached.state.byteOffset > 0 && st.size >= cached.state.byteOffset) {
    let fd = null;
    try {
      fd = openSync(fp, 'r');
      if (verifyAppendAnchor(fd, cached.state)) {
        state = cached.state;
        const deltaLen = st.size - state.byteOffset;
        if (deltaLen > 0) {
          const deltaBuf = readExact(fd, deltaLen, state.byteOffset);
          const lastNl = deltaBuf.lastIndexOf(0x0a);
          if (lastNl >= 0) {
            const committedBuf = deltaBuf.subarray(0, lastNl + 1);
            feedTranscriptLines(state, committedBuf.toString('utf-8'), st.mtime);
            state.byteOffset += lastNl + 1;
            const headLen = Math.min(state.byteOffset, ANCHOR_SAMPLE_BYTES);
            const tailLen = Math.min(state.byteOffset, ANCHOR_SAMPLE_BYTES);
            if (state.headSample.length < headLen) {
              state.headSample = Buffer.from(readExact(fd, headLen, 0));
            }
            state.tailSample = Buffer.from(readExact(fd, tailLen, state.byteOffset - tailLen));
          }
          if (lastNl < deltaBuf.length - 1) {
            const trailing = deltaBuf.subarray(lastNl + 1).toString('utf-8');
            workingState = cloneParserState(state);
            feedTranscriptLines(workingState, trailing, st.mtime);
          }
        }
      }
    } catch {
      state = null;
      workingState = null;
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  // 首次解析或检测到文件截断/替换/锚点不一致时回退到全量解析
  if (!state) {
    let fullBuf;
    try {
      fullBuf = readFileSync(fp);
    } catch {
      return null;
    }
    state = createParserState(selfLower);
    state.ino = st.ino;
    const lastNl = fullBuf.lastIndexOf(0x0a);
    if (lastNl >= 0) {
      const committedBuf = fullBuf.subarray(0, lastNl + 1);
      feedTranscriptLines(state, committedBuf.toString('utf-8'), st.mtime);
      state.byteOffset = lastNl + 1;
      state.headSample = Buffer.from(fullBuf.subarray(0, Math.min(state.byteOffset, ANCHOR_SAMPLE_BYTES)));
      state.tailSample = Buffer.from(fullBuf.subarray(Math.max(0, state.byteOffset - ANCHOR_SAMPLE_BYTES), state.byteOffset));
    }
    if (lastNl < fullBuf.length - 1) {
      const trailing = fullBuf.subarray(lastNl + 1).toString('utf-8');
      workingState = cloneParserState(state);
      feedTranscriptLines(workingState, trailing, st.mtime);
    }
  }

  const parsed = finalizeTranscript(workingState || state, st, key, appData, dirs);
  setCachedTranscript(fp, key, state, parsed);
  return parsed;
}

function locateConversation(convId, dirs = findAppDataDirs()) {
  const resolved = resolveConversationLocation(convId, dirs);
  if (resolved) return resolved;
  return { appData: dirs[0] || null, convId: convId || '' };
}

function findLatestConversation(dirs = findAppDataDirs()) {
  let best = null;
  for (const appData of dirs) {
    const brainDir = join(appData, 'brain');
    for (const entry of safeReaddir(brainDir)) {
      if (!ID_RE.test(entry)) continue;
      const st = statOf(transcriptPath(appData, entry));
      if (st.size > 0 && (!best || st.mtime > best.mtime)) {
        best = { appData, convId: entry, mtime: st.mtime };
      }
    }
  }
  return best;
}

function buildCurrentSnapshot(requestedConvId, pricing) {
  const dirs = findAppDataDirs();
  let { appData, convId } = locateConversation(requestedConvId, dirs);
  let fallbackUsed = false;

  if ((!appData || !convId || statOf(transcriptPath(appData, convId)).size <= 0) && !requestedConvId) {
    const latest = findLatestConversation(dirs);
    if (latest) {
      appData = latest.appData;
      convId = latest.convId;
      fallbackUsed = true;
    }
  }

  const pHash = pricingHash(pricing);

  if (!appData || !convId) {
    return { found: false, conversationId: requestedConvId || null, etag: `empty:${pHash}` };
  }

  const main = parseTranscript(appData, convId, dirs);
  if (!main) {
    return { found: false, conversationId: convId, etag: `missing:${convId.toLowerCase()}:${pHash}` };
  }

  // Gather transitive subagents safely across sibling appData dirs (case-insensitive dedupe)
  // 实时合并原生 .system_generated/subagents 注册目录，即使主日志未新增行也能立即发现新派发子助手
  const visited = new Set([convId.toLowerCase()]);
  const queue = [...main.subagents, ...collectRegisteredSubagents(appData, convId)];
  const subParsed = [];
  while (queue.length) {
    const rawSid = queue.shift();
    const sid = typeof rawSid === 'string' ? rawSid.toLowerCase() : '';
    if (!sid || visited.has(sid)) continue;
    visited.add(sid);
    const subLoc = resolveConversationLocation(sid, dirs, appData);
    if (!subLoc) continue;
    const sp = parseTranscript(subLoc.appData, sid, dirs);
    if (!sp) continue;
    subParsed.push(sp);
    for (const nextId of [...sp.subagents, ...collectRegisteredSubagents(subLoc.appData, sid)]) {
      const nextNorm = typeof nextId === 'string' ? nextId.toLowerCase() : '';
      if (nextNorm && !visited.has(nextNorm)) queue.push(nextNorm);
    }
  }

  // 新建对话仅有 USER_INPUT、尚未产生任何模型调用时，返回空态而非全 0 与 Unknown Model
  const hasAnyCall = main.calls.length > 0 || subParsed.some((s) => s.calls.length > 0);
  if (!hasAnyCall) {
    return {
      found: false,
      conversationId: convId,
      etag: `nocalls:${convId.toLowerCase()}:${main.key}:${pHash}`,
    };
  }

  let input = 0;
  let cache = 0;
  let output = 0;
  let callCount = 0;
  let costUsd = 0;
  let savedUsd = 0;
  const speedAcc = createAvgSpeedAccumulator();
  const modelsSeen = new Set();
  const allCalls = [];
  let seq = 0;

  const accumulate = (tr, isSubagent) => {
    let prevCtx = null;
    for (let i = 0; i < tr.calls.length; i += 1) {
      const c = tr.calls[i];
      input += c.input;
      cache += c.cache;
      output += c.output;
      callCount += 1;
      modelsSeen.add(c.model);
      const rule = ruleForModel(c.model, pricing);
      const { cost, saved } = calcCostUsd(c.input, c.cache, c.output, rule);
      costUsd += cost;
      savedUsd += saved;

      addAvgSpeedSample(speedAcc, c.output, c.durationMs, c.tps, c.durationEstimated);

      const ctxNow = c.input + c.cache;
      const contextDelta = prevCtx !== null ? ctxNow - prevCtx : null;
      prevCtx = ctxNow;

      allCalls.push({
        id: `${tr.convId}:${c.step}:${i}`,
        ts: c.ts,
        step: c.step,
        seq: seq++,
        isSubagent,
        isCheckpoint: Boolean(c.isCheckpoint),
        convShort: tr.convId.slice(0, 6),
        model: c.model,
        modelDisplay: formatModelName(c.model),
        input: c.input,
        cache: c.cache,
        output: c.output,
        total: c.input + c.cache + c.output,
        cacheHitRate: ctxNow > 0 ? (c.cache / ctxNow) * 100 : 0,
        costUsd: cost,
        contextDelta,
        durationMs: c.durationMs,
        durationEstimated: Boolean(c.durationEstimated),
        tps: c.tps,
      });
    }
  };

  accumulate(main, false);
  for (const sp of subParsed) {
    accumulate(sp, true);
  }

  // 按时间倒序排列（同时间戳下按 step / 原始顺序倒序），保留最近 MAX_RECENT_CALLS 条
  allCalls.sort((a, b) => b.ts - a.ts || b.step - a.step || b.seq - a.seq);
  const recentCalls = allCalls.slice(0, MAX_RECENT_CALLS).map(({ seq: _seq, ...item }) => item);
  const mainCallCount = main.calls.length;
  const subagentCallCount = callCount - mainCallCount;

  const latestSpeedCall =
    allCalls.find((c) => !c.isSubagent && c.tps !== null) ||
    allCalls.find((c) => c.tps !== null) ||
    null;
  const { avgTps, sampleCount: speedSamples, avgTier } = finalizeAvgSpeed(speedAcc);

  const lastCall = main.calls.length ? main.calls[main.calls.length - 1] : null;
  const activeModel = lastCall?.model || [...modelsSeen][0] || 'unknown';
  const activeRule = ruleForModel(activeModel, pricing);
  // 若最新记录恰好是 CHECKPOINT 压缩，原满载上下文已折叠为摘要输出，避免进度条误停在压缩前红线
  const contextCache = lastCall ? (lastCall.isCheckpoint ? 0 : lastCall.cache) : 0;
  const contextInput = lastCall ? (lastCall.isCheckpoint ? lastCall.output : lastCall.input) : 0;
  const contextUsed = contextCache + contextInput;
  const contextLimit = activeRule.contextLimit;
  const contextPct = contextLimit > 0 ? Math.min(100, (contextUsed / contextLimit) * 100) : 0;

  const totalInputAll = input + cache;
  const cacheHitRate = totalInputAll > 0 ? (cache / totalInputAll) * 100 : 0;
  const totalTokens = input + cache + output;

  const subKeys = subParsed.map((s) => `${s.convId}:${s.key}`).join(',');
  const etag = `${convId.toLowerCase()}|${main.key}|${subKeys}|${pHash}`;

  return {
    found: true,
    conversationId: convId,
    fallbackUsed,
    etag,
    model: activeModel,
    modelDisplay: formatModelName(activeModel),
    context: {
      used: contextUsed,
      cache: contextCache,
      input: contextInput,
      limit: contextLimit,
      pct: contextPct,
    },
    speed: {
      lastTps: latestSpeedCall ? latestSpeedCall.tps : null,
      lastDurationMs: latestSpeedCall ? latestSpeedCall.durationMs : null,
      lastEstimated: latestSpeedCall ? Boolean(latestSpeedCall.durationEstimated) : false,
      lastOutput: latestSpeedCall ? latestSpeedCall.output : 0,
      avgTps,
      avgTier,
      sampleCount: speedSamples,
    },
    totals: {
      totalTokens,
      input,
      cache,
      output,
      callCount,
      mainCallCount,
      subagentCallCount,
      subagentCount: subParsed.length,
      cacheHitRate,
      costUsd,
      savedUsd,
    },
    recentCalls,
    currency: pricing.currency,
    cnyRate: pricing.cnyRate,
  };
}

function rangeStartMs(range) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (range === 'today') return startOfToday;
  if (range === '7d') return startOfToday - 6 * 24 * 60 * 60 * 1000;
  if (range === '30d') return startOfToday - 29 * 24 * 60 * 60 * 1000;
  return 0;
}

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function formatLocalDateKey(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseLocalDateRange(dateKey) {
  if (typeof dateKey !== 'string') return null;
  const m = DATE_KEY_RE.exec(dateKey.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mon = Number(m[2]);
  const day = Number(m[3]);
  const start = new Date(y, mon - 1, day);
  if (start.getFullYear() !== y || start.getMonth() !== mon - 1 || start.getDate() !== day) {
    return null;
  }
  const end = new Date(y, mon - 1, day + 1);
  return {
    key: `${m[1]}-${m[2]}-${m[3]}`,
    year: y,
    startMs: start.getTime(),
    endMs: end.getTime(),
  };
}

function buildOverviewSnapshot(range, pricing, requestedEtag = '', options = {}) {
  const validRange = ['today', '7d', '30d', 'all'].includes(range) ? range : 'today';
  const now = new Date();
  const currentYear = now.getFullYear();
  const todayKey = formatLocalDateKey(now.getTime());

  const dateFilter = parseLocalDateRange(options?.date);
  const rawYear = Number(options?.year);
  const targetYear =
    Number.isInteger(rawYear) && rawYear >= 2000 && rawYear <= 2100
      ? rawYear
      : dateFilter
        ? dateFilter.year
        : currentYear;

  const minTs = dateFilter ? dateFilter.startMs : rangeStartMs(validRange);
  const maxTs = dateFilter ? dateFilter.endMs : Infinity;
  const dirs = findAppDataDirs();

  // 先扫描文件元数据生成轻量指纹，未变化时直接命中 ETag 或内存缓存
  const entries = [];
  const seenConvs = new Set();
  const statParts = [];
  for (const appData of dirs) {
    const brainDir = join(appData, 'brain');
    for (const entry of safeReaddir(brainDir)) {
      if (!ID_RE.test(entry)) continue;
      const norm = entry.toLowerCase();
      if (seenConvs.has(norm)) continue;
      const st = statOf(transcriptPath(appData, entry));
      if (st.size <= 0) continue;
      seenConvs.add(norm);
      entries.push({ appData, entry });
      statParts.push(`${norm}:${st.mtime}:${st.size}`);
    }
  }
  statParts.sort();

  const pHash = pricingHash(pricing);
  const cacheKey = `${validRange}|${dateFilter ? dateFilter.key : ''}|${targetYear}`;
  const etag = shortHash(`${cacheKey}|${todayKey}|${minTs}|${pHash}|${statParts.join(',')}`);
  if (requestedEtag && requestedEtag === etag) {
    return { unchanged: true, etag };
  }

  const cachedOverview = overviewCache.get(cacheKey);
  if (cachedOverview && cachedOverview.etag === etag) {
    return cachedOverview.snapshot;
  }

  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let totalCostUsd = 0;
  let totalSavedUsd = 0;
  let totalCalls = 0;
  let sessionCount = 0;

  const byModel = new Map(); // modelId -> { model, display, input, cache, output, total, costUsd, calls }
  const discoveredModels = new Set();
  const byYear = new Map(); // year -> { year, total, costUsd, calls, activeDays: Set<string> }
  const yearDays = new Map(); // YYYY-MM-DD -> { total, input, cache, output, costUsd, calls }
  let recentPool = [];
  let recentCutoffTs = -Infinity;
  let seq = 0;

  const sortRecent = (a, b) => b.ts - a.ts || b.step - a.step || b.seq - a.seq;

  for (const { appData, entry } of entries) {
    const tr = parseTranscript(appData, entry, dirs);
    if (!tr || !tr.calls.length) continue;

    let convMatched = false;
    let prevCtx = null;
    for (let i = 0; i < tr.calls.length; i += 1) {
      const c = tr.calls[i];
      const ctxNow = c.input + c.cache;
      const contextDelta = prevCtx !== null ? ctxNow - prevCtx : null;
      prevCtx = ctxNow;

      discoveredModels.add(c.model);
      const rule = ruleForModel(c.model, pricing);
      const { cost, saved } = calcCostUsd(c.input, c.cache, c.output, rule);
      const callTotal = c.input + c.cache + c.output;

      // 一次遍历同步聚合全年每日热力图与各年汇总（不受 range/date 筛选限制）
      const dayKey = formatLocalDateKey(c.ts);
      if (dayKey) {
        const y = Number(dayKey.slice(0, 4));
        let yb = byYear.get(y);
        if (!yb) {
          yb = { year: y, total: 0, costUsd: 0, calls: 0, activeDays: new Set() };
          byYear.set(y, yb);
        }
        yb.total += callTotal;
        yb.costUsd += cost;
        yb.calls += 1;
        if (callTotal > 0) yb.activeDays.add(dayKey);

        if (y === targetYear) {
          let db = yearDays.get(dayKey);
          if (!db) {
            db = { total: 0, input: 0, cache: 0, output: 0, costUsd: 0, calls: 0 };
            yearDays.set(dayKey, db);
          }
          db.total += callTotal;
          db.input += c.input;
          db.cache += c.cache;
          db.output += c.output;
          db.costUsd += cost;
          db.calls += 1;
        }
      }

      if (minTs > 0 && c.ts < minTs) continue;
      if (c.ts >= maxTs) continue;
      convMatched = true;

      totalInput += c.input;
      totalCache += c.cache;
      totalOutput += c.output;
      totalCostUsd += cost;
      totalSavedUsd += saved;
      totalCalls += 1;

      let bucket = byModel.get(c.model);
      if (!bucket) {
        bucket = {
          model: c.model,
          display: formatModelName(c.model),
          input: 0,
          cache: 0,
          output: 0,
          total: 0,
          costUsd: 0,
          savedUsd: 0,
          calls: 0,
          speedAcc: createAvgSpeedAccumulator(),
        };
        byModel.set(c.model, bucket);
      }
      bucket.input += c.input;
      bucket.cache += c.cache;
      bucket.output += c.output;
      bucket.total += callTotal;
      bucket.costUsd += cost;
      bucket.savedUsd += saved;
      bucket.calls += 1;
      addAvgSpeedSample(bucket.speedAcc, c.output, c.durationMs, c.tps, c.durationEstimated);

      if (c.ts >= recentCutoffTs) {
        recentPool.push({
          id: `${tr.convId}:${c.step}:${i}`,
          ts: c.ts,
          step: c.step,
          seq: seq++,
          isCheckpoint: Boolean(c.isCheckpoint),
          convId: tr.convId,
          convShort: tr.convId.slice(0, 6),
          model: c.model,
          modelDisplay: formatModelName(c.model),
          input: c.input,
          cache: c.cache,
          output: c.output,
          total: callTotal,
          cacheHitRate: ctxNow > 0 ? (c.cache / ctxNow) * 100 : 0,
          costUsd: cost,
          contextDelta,
          durationMs: c.durationMs,
          durationEstimated: Boolean(c.durationEstimated),
          tps: c.tps,
        });
        if (recentPool.length > MAX_RECENT_CALLS * 4) {
          recentPool.sort(sortRecent);
          recentPool = recentPool.slice(0, MAX_RECENT_CALLS);
          recentCutoffTs = recentPool[recentPool.length - 1].ts;
        }
      }
    }

    if (convMatched) sessionCount += 1;
  }

  recentPool.sort(sortRecent);
  const recentCalls = recentPool.slice(0, MAX_RECENT_CALLS).map(({ seq: _seq, ...item }) => item);

  const totalTokens = totalInput + totalCache + totalOutput;
  const totalInAll = totalInput + totalCache;
  const avgCacheHitRate = totalInAll > 0 ? (totalCache / totalInAll) * 100 : 0;

  const models = [...byModel.values()]
    .sort((a, b) => b.total - a.total)
    .map(({ speedAcc: mAcc, ...m }) => {
      const mInAll = m.input + m.cache;
      const { avgTps, avgTier, sampleCount: avgSamples } = finalizeAvgSpeed(mAcc);
      return {
        ...m,
        pct: totalTokens > 0 ? (m.total / totalTokens) * 100 : 0,
        cacheHitRate: mInAll > 0 ? (m.cache / mInAll) * 100 : 0,
        avgTps,
        avgTier,
        avgSamples,
      };
    });

  // 保证年份列表至少包含当前年与目标年，按年份升序排列
  if (!byYear.has(currentYear)) {
    byYear.set(currentYear, { year: currentYear, total: 0, costUsd: 0, calls: 0, activeDays: new Set() });
  }
  if (!byYear.has(targetYear)) {
    byYear.set(targetYear, { year: targetYear, total: 0, costUsd: 0, calls: 0, activeDays: new Set() });
  }
  const years = [...byYear.values()]
    .sort((a, b) => a.year - b.year)
    .map((y) => ({
      year: y.year,
      total: y.total,
      costUsd: y.costUsd,
      calls: y.calls,
      activeDays: y.activeDays.size,
    }));

  const daysObj = {};
  let activeDays = 0;
  for (const [k, v] of yearDays.entries()) {
    daysObj[k] = v;
    if (v.total > 0) activeDays += 1;
  }

  const snapshot = {
    range: validRange,
    date: dateFilter ? dateFilter.key : null,
    etag,
    totals: {
      totalTokens,
      input: totalInput,
      cache: totalCache,
      output: totalOutput,
      sessionCount,
      callCount: totalCalls,
      avgCacheHitRate,
      costUsd: totalCostUsd,
      savedUsd: totalSavedUsd,
    },
    models,
    recentCalls,
    heatmap: {
      year: targetYear,
      today: todayKey,
      activeDays,
      years,
      days: daysObj,
    },
    discoveredModels: [...discoveredModels].sort(),
    currency: pricing.currency,
    cnyRate: pricing.cnyRate,
  };

  if (overviewCache.has(cacheKey)) {
    overviewCache.delete(cacheKey);
  }
  overviewCache.set(cacheKey, { etag, snapshot });
  while (overviewCache.size > MAX_OVERVIEW_CACHE) {
    const oldestKey = overviewCache.keys().next().value;
    overviewCache.delete(oldestKey);
  }

  return snapshot;
}

function collectDiscoveredModels() {
  const dirs = findAppDataDirs();
  const entries = [];
  const seenConvs = new Set();
  const statParts = [];
  for (const appData of dirs) {
    const brainDir = join(appData, 'brain');
    for (const entry of safeReaddir(brainDir)) {
      if (!ID_RE.test(entry)) continue;
      const norm = entry.toLowerCase();
      if (seenConvs.has(norm)) continue;
      const st = statOf(transcriptPath(appData, entry));
      if (st.size <= 0) continue;
      seenConvs.add(norm);
      entries.push({ appData, entry });
      statParts.push(`${norm}:${st.mtime}:${st.size}`);
    }
  }
  statParts.sort();
  const statSig = shortHash(statParts.join(','));
  if (discoveredModelsCache.etag === statSig) {
    return discoveredModelsCache.models;
  }

  const models = new Set();
  for (const { appData, entry } of entries) {
    const tr = parseTranscript(appData, entry, dirs);
    if (!tr || !tr.calls.length) continue;
    for (const c of tr.calls) {
      if (c.model && c.model !== 'unknown') models.add(c.model);
    }
  }
  const sorted = [...models].sort();
  discoveredModelsCache = { etag: statSig, models: sorted };
  return sorted;
}

function buildPricingResponse() {
  const pricing = loadPricing();
  // Also include every model seen in local transcripts using lightweight stat-cached discovery
  const discoveredModels = collectDiscoveredModels();
  const discoveredSet = new Set(discoveredModels);
  const allModelIds = new Set([...Object.keys(pricing.models), ...discoveredModels]);
  const modelList = [...allModelIds]
    .filter((id) => id && id !== 'unknown')
    .sort()
    .map((id) => ({
      id,
      display: formatModelName(id),
      usedLocally: discoveredSet.has(id),
      ...ruleForModel(id, pricing),
    }));

  return {
    currency: pricing.currency,
    cnyRate: pricing.cnyRate,
    fallback: pricing.fallback,
    modelList,
  };
}

// ---------------------------------------------------------------------------
// Background timing watcher (brain dir watch + tracked active set + fs.watch)
// ---------------------------------------------------------------------------

const WATCH_INTERVAL_MS = 1000;
const ACTIVE_WINDOW_MS = 90_000;
const WATCHER_IDLE_MS = 300_000;
const MAX_FILE_WATCHERS = 24;
const lastWatchedStats = new Map(); // filePath -> `${mtime}:${size}`
const activeFileWatchers = new Map(); // filePath -> { watcher, lastActiveMs }
const trackedActiveConvs = new Map(); // filePath -> { appData, entry, lastActiveMs }
const brainDirWatchers = new Map(); // brainDir -> watcher
let lastFullScanAt = 0;
let forceFullScan = true;

function ensureBrainDirWatcher(appData) {
  const brainDir = join(appData, 'brain');
  if (brainDirWatchers.has(brainDir)) return;
  try {
    const watcher = watch(brainDir, { persistent: false }, (_eventType, filename) => {
      forceFullScan = true;
      if (typeof filename === 'string' && ID_RE.test(filename)) {
        const fp = transcriptPath(appData, filename);
        trackedActiveConvs.set(fp, { appData, entry: filename, lastActiveMs: Date.now() });
      }
    });
    watcher.on('error', () => {
      try { watcher.close(); } catch {}
      brainDirWatchers.delete(brainDir);
    });
    brainDirWatchers.set(brainDir, watcher);
  } catch {
    // fs.watch 不可用时自动依赖周期全量扫描兜底
  }
}

function ensureFileWatcher(appData, entry, fp, now) {
  const existing = activeFileWatchers.get(fp);
  if (existing) {
    existing.lastActiveMs = now;
    return;
  }
  if (activeFileWatchers.size >= MAX_FILE_WATCHERS) {
    // 淘汰最久未活跃的 watcher
    let oldestPath = null;
    let oldestTs = Infinity;
    for (const [p, info] of activeFileWatchers) {
      if (info.lastActiveMs < oldestTs) {
        oldestTs = info.lastActiveMs;
        oldestPath = p;
      }
    }
    if (oldestPath) {
      try { activeFileWatchers.get(oldestPath)?.watcher?.close(); } catch {}
      activeFileWatchers.delete(oldestPath);
    }
  }
  try {
    const watcher = watch(fp, { persistent: false }, (eventType) => {
      const st = statOf(fp);
      if (st.size > 0) {
        const sig = `${st.mtime}:${st.size}`;
        if (lastWatchedStats.get(fp) !== sig) {
          lastWatchedStats.set(fp, sig);
          const info = activeFileWatchers.get(fp);
          if (info) info.lastActiveMs = Date.now();
          parseTranscript(appData, entry);
        }
      }
      if (eventType === 'rename') {
        try { watcher.close(); } catch {}
        activeFileWatchers.delete(fp);
        // 原子写入替换 inode 后立即重绑监听，避免 1 秒采样真空期漏抓落盘耗时
        const rebind = setTimeout(() => {
          if (existsSync(fp)) {
            ensureFileWatcher(appData, entry, fp, Date.now());
            const latest = statOf(fp);
            if (latest.size > 0) {
              const latestSig = `${latest.mtime}:${latest.size}`;
              if (lastWatchedStats.get(fp) !== latestSig) {
                lastWatchedStats.set(fp, latestSig);
                parseTranscript(appData, entry);
              }
            }
          }
        }, 60);
        if (typeof rebind.unref === 'function') rebind.unref();
      }
    });
    watcher.on('error', () => {
      try { watcher.close(); } catch {}
      activeFileWatchers.delete(fp);
    });
    activeFileWatchers.set(fp, { watcher, lastActiveMs: now });
  } catch {
    // fs.watch 不可用时静默回退到定时采样
  }
}

function sampleActiveTranscripts() {
  const now = Date.now();
  const dirs = findAppDataDirs();
  const activeBrainDirs = new Set();
  for (const appData of dirs) {
    activeBrainDirs.add(join(appData, 'brain'));
    ensureBrainDirWatcher(appData);
  }
  for (const [brainDir, watcher] of brainDirWatchers) {
    if (!activeBrainDirs.has(brainDir)) {
      try { watcher.close(); } catch {}
      brainDirWatchers.delete(brainDir);
    }
  }

  const doFullScan = forceFullScan || now - lastFullScanAt >= FULL_SCAN_INTERVAL_MS;
  if (doFullScan) {
    forceFullScan = false;
    lastFullScanAt = now;
    for (const appData of dirs) {
      const brainDir = join(appData, 'brain');
      for (const entry of safeReaddir(brainDir)) {
        if (!ID_RE.test(entry)) continue;
        const fp = transcriptPath(appData, entry);
        const st = statOf(fp);
        if (st.size <= 0 || now - st.mtime > ACTIVE_WINDOW_MS) continue;
        trackedActiveConvs.set(fp, { appData, entry, lastActiveMs: now });
        ensureFileWatcher(appData, entry, fp, now);
        const sig = `${st.mtime}:${st.size}`;
        if (lastWatchedStats.get(fp) === sig) continue;
        lastWatchedStats.set(fp, sig);
        parseTranscript(appData, entry, dirs);
      }
    }
  } else {
    for (const [fp, info] of trackedActiveConvs) {
      const st = statOf(fp);
      if (st.size <= 0 || now - st.mtime > WATCHER_IDLE_MS) {
        trackedActiveConvs.delete(fp);
        continue;
      }
      if (now - st.mtime > ACTIVE_WINDOW_MS) continue;
      info.lastActiveMs = now;
      ensureFileWatcher(info.appData, info.entry, fp, now);
      const sig = `${st.mtime}:${st.size}`;
      if (lastWatchedStats.get(fp) === sig) continue;
      lastWatchedStats.set(fp, sig);
      parseTranscript(info.appData, info.entry, dirs);
    }
  }

  for (const [fp, info] of activeFileWatchers) {
    if (now - info.lastActiveMs > WATCHER_IDLE_MS) {
      try { info.watcher.close(); } catch {}
      activeFileWatchers.delete(fp);
    }
  }
  for (const [fp, info] of trackedActiveConvs) {
    if (now - info.lastActiveMs > WATCHER_IDLE_MS) {
      trackedActiveConvs.delete(fp);
    }
  }
  if (lastWatchedStats.size > MAX_TRANSCRIPT_CACHE) {
    lastWatchedStats.clear();
  }
}

function startTimingWatcher() {
  sampleActiveTranscripts();
  const timer = setInterval(sampleActiveTranscripts, WATCH_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

const ASSET_FILES = ['index.html', 'styles.css', 'app.js'];

function getAssetVersion() {
  const parts = [BOOT_ID];
  for (const file of ASSET_FILES) {
    const st = statOf(join(__dirname, file));
    parts.push(`${file}:${Math.trunc(st.mtime)}:${st.size}`);
  }
  return shortHash(parts.join('|'));
}

function renderIndexHtml() {
  const ver = getAssetVersion();
  const cssVer = Math.trunc(statOf(join(__dirname, 'styles.css')).mtime) || ver;
  const jsVer = Math.trunc(statOf(join(__dirname, 'app.js')).mtime) || ver;
  let html = readFileSync(join(__dirname, 'index.html'), 'utf-8');
  html = html.replace('href="/styles.css"', `href="/styles.css?v=${cssVer}"`);
  html = html.replace('src="/app.js"', `src="/app.js?v=${jsVer}"`);
  const verScript = `<script>window.__TM_ASSET_VER__=${JSON.stringify(ver)};</script>`;
  if (html.includes('<script src="/preload.js"></script>')) {
    html = html.replace('<script src="/preload.js"></script>', `<script src="/preload.js"></script>\n  ${verScript}`);
  } else if (html.includes('</head>')) {
    html = html.replace('</head>', `  ${verScript}\n</head>`);
  }
  return html;
}

function attachAssetVer(payload) {
  if (payload && typeof payload === 'object') {
    return { ...payload, assetVer: getAssetVersion() };
  }
  return payload;
}

function startSelfReloadWatcher() {
  const initialSt = statOf(__selfFile);
  if (initialSt.size <= 0) return;
  const initialSig = `${initialSt.mtime}:${initialSt.size}`;
  let pendingTimer = null;
  let checking = false;
  let restarting = false;

  const scheduleCheck = () => {
    if (restarting || checking) return;
    const st = statOf(__selfFile);
    if (st.size <= 0) return;
    const sig = `${st.mtime}:${st.size}`;
    if (sig === initialSig) return;
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (restarting || checking) return;
      const latest = statOf(__selfFile);
      if (latest.size <= 0 || `${latest.mtime}:${latest.size}` === initialSig) return;
      checking = true;
      // 异步执行语法校验，避免阻塞事件循环；仅在语法合法时触发自重启
      execFile(process.execPath, ['--check', __selfFile], { timeout: 5000 }, (err) => {
        checking = false;
        if (err || restarting) return;
        restarting = true;
        flushObservedDurations();
        console.log('[antigravity-token-monitor] main.mjs updated on disk, exiting for auto-restart...');
        process.exit(0);
      });
    }, 600);
    if (typeof pendingTimer.unref === 'function') pendingTimer.unref();
  };

  try {
    // 监听目录以兼容 git pull / 原子 rename 替换文件 inode
    const watcher = watch(__dirname, { persistent: false }, (_evt, filename) => {
      if (!filename || filename === basename(__selfFile)) scheduleCheck();
    });
    watcher.on('error', () => {
      try { watcher.close(); } catch {}
    });
  } catch {
    // 忽略不支持 fs.watch 的环境，依赖下方定时兜底
  }

  const timer = setInterval(scheduleCheck, 2000);
  if (typeof timer.unref === 'function') timer.unref();
}

// ---------------------------------------------------------------------------
// Server bootstrap (SidecarApp in Antigravity, HTTP fallback standalone)
// ---------------------------------------------------------------------------

async function start() {
  if (!exitHooksRegistered) {
    exitHooksRegistered = true;
    process.once('beforeExit', flushObservedDurations);
    process.once('SIGINT', () => {
      flushObservedDurations();
      process.exit(0);
    });
    process.once('SIGTERM', () => {
      flushObservedDurations();
      process.exit(0);
    });
  }
  startTimingWatcher();
  let sdk = null;
  try {
    sdk = await import('sidecar_sdk');
  } catch {
    sdk = null;
  }

  if (sdk?.SidecarApp) {
    startSelfReloadWatcher();
    const { SidecarApp, Response } = sdk;
    const app = new SidecarApp();

    app.page('/', () => {
      try {
        return renderIndexHtml();
      } catch (err) {
        return `<!DOCTYPE html><html lang="zh-CN"><body><pre>Failed to load UI: ${String(err?.message || err)}</pre></body></html>`;
      }
    });

    for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
      app.api(
        route,
        () => {
          try {
            return new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType });
          } catch (err) {
            return new Response(`/* Failed to read ${file}: ${String(err?.message || err)} */\n`, {
              contentType: 'text/plain; charset=utf-8',
              status: 500,
            });
          }
        },
        'GET',
      );
    }

    app.api(
      '/api/current',
      (data) => {
        const pricing = loadPricing();
        const conv = data?.conversationId || app.config?.conversationId || '';
        const snap = buildCurrentSnapshot(conv, pricing);
        if (data?.etag && data.etag === snap.etag) {
          return attachAssetVer({ unchanged: true, etag: snap.etag });
        }
        return attachAssetVer(snap);
      },
      'GET',
    );

    app.api(
      '/api/overview',
      (data) => {
        const pricing = loadPricing();
        return attachAssetVer(
          buildOverviewSnapshot(data?.range || 'today', pricing, data?.etag || '', {
            year: data?.year,
            date: data?.date,
          }),
        );
      },
      'GET',
    );

    app.api('/api/pricing', () => buildPricingResponse(), 'GET');

    app.api(
      '/api/pricing',
      (data) => {
        try {
          const body = parsePricingPayload(data);
          if (body.reset === true) {
            resetPricing();
          } else {
            savePricing(body);
          }
          return buildPricingResponse();
        } catch (err) {
          return { error: String(err?.message || err) };
        }
      },
      'POST',
    );

    console.log(`[antigravity-token-monitor] started via sidecar_sdk; app data dirs: ${findAppDataDirs().join(', ')}`);
    app.run();
    return;
  }

  // Standalone Node HTTP fallback for local preview / testing
  const port = Number(process.env.PORT || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 3456);
  const server = http.createServer((req, res) => {
    const send = (status, body, contentType = 'application/json; charset=utf-8') => {
      if (res.headersSent) return;
      res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

      if (req.method === 'GET' && url.pathname === '/') {
        return send(200, renderIndexHtml(), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/preload.js') {
        return send(200, '/* standalone stub */\n', 'application/javascript; charset=utf-8');
      }
      if (req.method === 'GET' && STATIC_FILES[url.pathname]) {
        const [file, type] = STATIC_FILES[url.pathname];
        return send(200, readFileSync(join(__dirname, file), 'utf-8'), type);
      }
      if (req.method === 'GET' && url.pathname === '/api/current') {
        const pricing = loadPricing();
        const conv = url.searchParams.get('conversationId') || '';
        const snap = buildCurrentSnapshot(conv, pricing);
        if (url.searchParams.get('etag') && url.searchParams.get('etag') === snap.etag) {
          return send(200, attachAssetVer({ unchanged: true, etag: snap.etag }));
        }
        return send(200, attachAssetVer(snap));
      }
      if (req.method === 'GET' && url.pathname === '/api/overview') {
        const pricing = loadPricing();
        const range = url.searchParams.get('range') || 'today';
        const etag = url.searchParams.get('etag') || '';
        const year = url.searchParams.get('year') || '';
        const date = url.searchParams.get('date') || '';
        return send(200, attachAssetVer(buildOverviewSnapshot(range, pricing, etag, { year, date })));
      }
      if (req.method === 'GET' && url.pathname === '/api/pricing') {
        return send(200, buildPricingResponse());
      }
      if (req.method === 'POST' && url.pathname === '/api/pricing') {
        let raw = '';
        let rawBytes = 0;
        let tooLarge = false;
        req.on('data', (chunk) => {
          rawBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
          if (rawBytes > MAX_PRICING_BODY_BYTES) {
            tooLarge = true;
            send(413, { error: 'Payload too large' });
            req.destroy();
            return;
          }
          raw += chunk;
        });
        req.on('end', () => {
          if (tooLarge) return;
          try {
            const body = parsePricingPayload(raw);
            if (body.reset === true) {
              resetPricing();
            } else {
              savePricing(body);
            }
            send(200, buildPricingResponse());
          } catch (err) {
            send(err?.statusCode || 400, { error: String(err?.message || err) });
          }
        });
        return;
      }
      send(404, { error: 'Not found' });
    } catch (err) {
      send(500, { error: String(err?.message || err) });
    }
  });

  server.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') {
      console.error(
        `[antigravity-token-monitor] 端口 ${port} 已被占用，请通过 PORT=<新端口> node sidecars/token_monitor/main.mjs 指定其他端口。`,
      );
    } else {
      console.error(`[antigravity-token-monitor] 独立 HTTP 服务启动失败: ${String(err?.message || err)}`);
    }
    process.exitCode = 1;
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[antigravity-token-monitor] standalone server running at http://127.0.0.1:${port}`);
  });
}

export {
  buildCurrentSnapshot,
  buildOverviewSnapshot,
  buildPricingResponse,
  calcStepTps,
  findAppDataDirs,
  flushObservedDurations,
  formatModelName,
  loadPricing,
  locateConversation,
  parsePricingPayload,
  parseTranscript,
  recordObservedDuration,
  resetPricing,
  ruleForModel,
  savePricing,
  start,
};

if (process.env.TOKEN_MONITOR_NO_START !== '1') {
  start();
}
