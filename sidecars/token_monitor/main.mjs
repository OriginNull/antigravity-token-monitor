/**
 * Antigravity Token Monitor Sidecar Backend
 *
 * Read-only scanner for Antigravity conversation transcripts:
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Persists user-customized model pricing & currency settings in:
 *   <ANTIGRAVITY_EXECUTABLE_DATA_DIR>/pricing.json (or alongside main.mjs standalone)
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from 'node:fs';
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
const MAX_TIMING_ENTRIES = 4000;
const MIN_DURATION_MS = 150;
const MIN_AVG_DURATION_MS = 400;
const MAX_DURATION_MS = 180_000;
const MAX_AVG_DURATION_MS = 120_000;
const MIN_AVG_OUTPUT_TOKENS = 20;
const MAX_VALID_TPS = 1500;
const MAX_PRICING_BODY_BYTES = 64 * 1024;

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
    'gemini-4-neon-high': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-4-neon': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-3-pro': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-3-flash': { contextLimit: 512000, input: 0.15, cache: 0.0375, output: 0.6 },
    'gemini-2.5-pro': { contextLimit: 512000, input: 1.25, cache: 0.3125, output: 10.0 },
    'gemini-2.5-flash': { contextLimit: 512000, input: 0.15, cache: 0.0375, output: 0.6 },
    'gemini-2.5-flash-lite': { contextLimit: 512000, input: 0.075, cache: 0.01875, output: 0.3 },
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
    return { mtime: s.mtimeMs, size: s.size };
  } catch {
    return { mtime: 0, size: -1 };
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
const observedDurations = new Map(); // `${convId}:${step}` -> durationMs

function ensureTimingsLoaded() {
  const fp = timingsFilePath();
  if (timingsLoadedPath === fp) return;
  timingsLoadedPath = fp;
  observedDurations.clear();
  try {
    if (!existsSync(fp)) return;
    const raw = JSON.parse(readFileSync(fp, 'utf-8'));
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        const ms = Number(v);
        if (k && Number.isFinite(ms) && ms >= MIN_DURATION_MS && ms <= MAX_DURATION_MS) {
          observedDurations.set(k, Math.round(ms));
        }
      }
    }
  } catch {
    // ignore corrupt cache
  }
}

function getObservedDuration(convId, step) {
  ensureTimingsLoaded();
  return observedDurations.get(`${convId}:${step}`) ?? null;
}

function recordObservedDuration(convId, step, durationMs) {
  const ms = Math.round(Number(durationMs));
  if (!Number.isFinite(ms) || ms < MIN_DURATION_MS || ms > MAX_DURATION_MS) return;
  ensureTimingsLoaded();
  const key = `${convId}:${step}`;
  // 保留首次落盘时捕获的精准耗时，避免后续文件 mtime 漂移覆盖
  if (observedDurations.has(key)) return;
  observedDurations.set(key, ms);
  while (observedDurations.size > MAX_TIMING_ENTRIES) {
    const oldest = observedDurations.keys().next().value;
    observedDurations.delete(oldest);
  }
  try {
    writeFileAtomic(timingsFilePath(), JSON.stringify(Object.fromEntries(observedDurations)) + '\n');
  } catch {
    // ignore write failure in read-only env
  }
}

function calcStepTps(output, durationMs) {
  if (!(output > 0) || !(durationMs >= MIN_DURATION_MS) || durationMs > MAX_DURATION_MS) return null;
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
    durationMs <= MAX_AVG_DURATION_MS
  );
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
  if (saved?.models && typeof saved.models === 'object') {
    for (const [k, v] of Object.entries(saved.models)) {
      if (!k || typeof k !== 'string') continue;
      models[k] = sanitizeModelRule(v, models[k] || fallback);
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
    fallback: payload?.fallback ? sanitizeModelRule(payload.fallback, current.fallback) : current.fallback,
    models: { ...current.models },
  };
  if (payload?.models && typeof payload.models === 'object') {
    for (const [k, v] of Object.entries(payload.models)) {
      if (!k || typeof k !== 'string') continue;
      next.models[k] = sanitizeModelRule(v, next.models[k] || next.fallback);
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
  const qualifiers = new Set(['high', 'low', 'medium', 'fast', 'thinking', 'preview', 'exp']);
  const main = [];
  const tags = [];
  for (const p of parts) {
    const lower = p.toLowerCase();
    if (qualifiers.has(lower)) {
      tags.push(lower.charAt(0).toUpperCase() + lower.slice(1));
    } else if (/^\d+(\.\d+)?$/.test(p)) {
      main.push(p);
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

const transcriptCache = new Map(); // filePath -> { key, parsed }
const overviewCache = new Map(); // range -> { etag, snapshot }

function transcriptPath(appData, convId) {
  return join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
}

function getCachedTranscript(fp, key) {
  const cached = transcriptCache.get(fp);
  if (!cached || cached.key !== key) return null;
  // 刷新至 Map 尾部，维护 LRU 顺序
  transcriptCache.delete(fp);
  transcriptCache.set(fp, cached);
  return cached.parsed;
}

function setCachedTranscript(fp, key, parsed) {
  if (transcriptCache.has(fp)) {
    transcriptCache.delete(fp);
  }
  transcriptCache.set(fp, { key, parsed });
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

function parseTranscript(appData, convId) {
  if (!appData || !convId) return null;
  const fp = transcriptPath(appData, convId);
  const st = statOf(fp);
  if (st.size < 0) return null;

  const key = `${st.mtime}:${st.size}`;
  const cached = getCachedTranscript(fp, key);
  if (cached) return cached;

  let text = '';
  try {
    text = readFileSync(fp, 'utf-8');
  } catch {
    return null;
  }

  const selfLower = convId.toLowerCase();
  const calls = [];
  const subagentIds = new Set();
  let lastKnownModel = null;
  let firstKnownModel = null;
  // 记录当前 PLANNER_RESPONSE 派发后待匹配的工具响应队列（每项表示该响应是否属于委派类工具）
  let pendingToolFlags = [];
  // 用于推导单步端到端耗时（流式多工具调用时取最后一条对应 GENERIC 的起始时间戳）
  let pendingDurationCall = null;
  let pendingDurationRemaining = 0;
  let lastRecordCall = null;

  const resolvePendingByNextTs = (nextTs) => {
    if (!pendingDurationCall || pendingDurationCall.rawTs === null) {
      return;
    }
    if (!Number.isFinite(nextTs)) return;
    const dt = Math.round(nextTs - pendingDurationCall.rawTs);
    if (dt >= MIN_DURATION_MS && dt <= MAX_DURATION_MS) {
      pendingDurationCall.durationMs = dt;
      pendingDurationCall.fallbackDurationMs = null;
    } else if (
      pendingDurationCall.durationMs === null &&
      dt >= 0 &&
      dt < MIN_DURATION_MS &&
      pendingDurationCall.output > 0 &&
      pendingDurationCall.output <= 500
    ) {
      // ISO 时间戳精度为整秒，极快工具调用与下一条 GENERIC 同秒时兜底 1s（不计入均速分母）
      pendingDurationCall.fallbackDurationMs = 1000;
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
        lastKnownModel = rawModel;
        if (!firstKnownModel) firstKnownModel = rawModel;
      }
      // 部分 SYSTEM_MESSAGE 唤醒或分支重试步骤会缺省 model 字段，回退继承同会话最近已知模型
      const model = rawModel || lastKnownModel || 'unknown';
      const rawTs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      const isDone = !obj.status || obj.status === 'DONE';

      // 不使用下一条 PLANNER_RESPONSE 推导前一条耗时，避免将轮间等待或未记录的工具执行时间计入生成速率
      pendingDurationCall = null;
      pendingDurationRemaining = 0;
      lastRecordCall = null;

      if (input > 0 || cache > 0 || output > 0) {
        const callItem = {
          step: Number(obj.step_index) || 0,
          ts: Number.isFinite(rawTs) ? rawTs : st.mtime,
          rawTs: Number.isFinite(rawTs) ? rawTs : null,
          model,
          input,
          cache,
          output,
          durationMs: null,
          fallbackDurationMs: null,
          durationEstimated: false,
          tps: null,
        };
        calls.push(callItem);
        if (hasTools) {
          pendingDurationCall = callItem;
          pendingDurationRemaining = obj.tool_calls.length;
        }
        lastRecordCall = isDone ? callItem : null;
      }
      pendingToolFlags = [];
      if (hasTools) {
        for (const tc of obj.tool_calls) {
          const name = tc?.name;
          const isDelegation = typeof name === 'string' && DELEGATION_TOOLS.has(name);
          pendingToolFlags.push(isDelegation);
          if (!isDelegation) continue;
          // 从 send_message / manage_subagents 等工具入参直接提取关联子会话 ID
          const args = tc?.args;
          if (args && typeof args === 'object') {
            if (name === 'send_message' && typeof args.Recipient === 'string') {
              extractUuids(args.Recipient, selfLower, subagentIds);
            } else if (name === 'manage_subagents' && args.ConversationIds !== undefined) {
              extractUuids(
                typeof args.ConversationIds === 'string' ? args.ConversationIds : JSON.stringify(args.ConversationIds),
                selfLower,
                subagentIds,
              );
            }
          }
        }
      }
    } else {
      lastRecordCall = null;
      // 流式多工具调用时宿主会在首个工具生成完毕后就写入第一条 GENERIC，
      // 持续消费直到本轮工具对应的全部 GENERIC 结束（最后一条的起始时间即模型生成完毕时刻）
      if (pendingDurationCall && pendingDurationRemaining > 0 && obj.type === 'GENERIC') {
        const nextTs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
        resolvePendingByNextTs(nextTs);
        pendingDurationRemaining -= 1;
        if (pendingDurationRemaining <= 0) {
          pendingDurationCall = null;
          pendingDurationRemaining = 0;
        }
      } else if (obj.type === 'USER_INPUT') {
        pendingDurationCall = null;
        pendingDurationRemaining = 0;
      }

      if (obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
        // 匹配系统转发的 subagent / swarm / workflow 回传消息（例如 sender=<uuid>）
        const senderMatches = obj.content.matchAll(/\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi);
        for (const m of senderMatches) {
          const norm = m[1].toLowerCase();
          if (norm !== selfLower) subagentIds.add(norm);
        }
        if (DELEGATION_RESPONSE_HINT_RE.test(obj.content)) {
          const refMatches = obj.content.matchAll(/(?:conversation:\/\/|conversationId["']?\s*[:=]\s*["']?)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi);
          for (const m of refMatches) {
            const norm = m[1].toLowerCase();
            if (norm !== selfLower) subagentIds.add(norm);
          }
        }
      } else if (pendingToolFlags.length > 0 && obj.type !== 'USER_INPUT') {
        const isDelegationResp = pendingToolFlags.shift();
        if (isDelegationResp && typeof obj.content === 'string' && DELEGATION_RESPONSE_HINT_RE.test(obj.content)) {
          extractUuids(obj.content, selfLower, subagentIds);
        }
      } else if (obj.type === 'USER_INPUT') {
        pendingToolFlags = [];
      }
    }
  }

  // 若会话开头几条调用缺省 model、后续才出现显式模型名，则向前补全
  if (firstKnownModel) {
    for (const c of calls) {
      if (c.model === 'unknown') c.model = firstKnownModel;
    }
  }

  // 若文件最后一条有效记录就是 PLANNER_RESPONSE，文件 mtime 即该回复写完落盘的毫秒时间
  if (lastRecordCall && lastRecordCall.durationMs === null && lastRecordCall.rawTs !== null) {
    const existingObs = getObservedDuration(selfLower, lastRecordCall.step);
    if (existingObs !== null) {
      lastRecordCall.durationMs = existingObs;
    } else {
      const dt = Math.round(st.mtime - lastRecordCall.rawTs);
      if (dt >= MIN_DURATION_MS && dt <= MAX_DURATION_MS) {
        lastRecordCall.durationMs = dt;
        recordObservedDuration(selfLower, lastRecordCall.step, dt);
      }
    }
  }

  // 优先回填历史上已实时观测到的毫秒级耗时，其次使用推导值或同秒兜底值，最后计算端到端速度
  for (const c of calls) {
    const obs = getObservedDuration(selfLower, c.step);
    if (obs !== null && c.durationMs === null) {
      c.durationMs = obs;
    } else if (c.durationMs === null && c.fallbackDurationMs !== null) {
      c.durationMs = c.fallbackDurationMs;
      c.durationEstimated = true;
    }
    c.tps = calcStepTps(c.output, c.durationMs);
    delete c.rawTs;
    delete c.fallbackDurationMs;
  }

  // 仅保留磁盘上真实存在 transcript.jsonl 的子会话，避免误关联
  const validSubagents = [];
  for (const sid of subagentIds) {
    if (existsSync(transcriptPath(appData, sid))) {
      validSubagents.push(sid);
    }
  }

  const parsed = {
    convId: selfLower,
    key,
    mtime: st.mtime,
    calls,
    subagents: validSubagents,
  };

  setCachedTranscript(fp, key, parsed);
  return parsed;
}

function locateConversation(convId) {
  const dirs = findAppDataDirs();
  if (convId && ID_RE.test(convId)) {
    for (const appData of dirs) {
      if (existsSync(transcriptPath(appData, convId))) {
        return { appData, convId };
      }
    }
  }
  return { appData: dirs[0] || null, convId: convId || '' };
}

function findLatestConversation() {
  const dirs = findAppDataDirs();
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
  let { appData, convId } = locateConversation(requestedConvId);
  let fallbackUsed = false;

  if ((!appData || !convId || !existsSync(transcriptPath(appData, convId))) && !requestedConvId) {
    const latest = findLatestConversation();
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

  const main = parseTranscript(appData, convId);
  if (!main) {
    return { found: false, conversationId: convId, etag: `missing:${convId.toLowerCase()}:${pHash}` };
  }

  // Gather transitive subagents safely (case-insensitive dedupe)
  const visited = new Set([convId.toLowerCase()]);
  const queue = [...main.subagents];
  const subParsed = [];
  while (queue.length) {
    const rawSid = queue.shift();
    const sid = typeof rawSid === 'string' ? rawSid.toLowerCase() : '';
    if (!sid || visited.has(sid)) continue;
    visited.add(sid);
    const sp = parseTranscript(appData, sid);
    if (!sp) continue;
    subParsed.push(sp);
    for (const nextId of sp.subagents) {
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
  let speedOutput = 0;
  let speedDurationMs = 0;
  let speedSamples = 0;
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

      if (isAvgSpeedSample(c.output, c.durationMs, c.tps, c.durationEstimated)) {
        speedOutput += c.output;
        speedDurationMs += c.durationMs;
        speedSamples += 1;
      }

      const ctxNow = c.input + c.cache;
      const contextDelta = prevCtx !== null ? ctxNow - prevCtx : null;
      prevCtx = ctxNow;

      allCalls.push({
        id: `${tr.convId}:${c.step}:${i}`,
        ts: c.ts,
        step: c.step,
        seq: seq++,
        isSubagent,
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
  const avgTps = speedDurationMs > 0 ? speedOutput / (speedDurationMs / 1000) : null;

  const lastCall = main.calls.length ? main.calls[main.calls.length - 1] : null;
  const activeModel = lastCall?.model || [...modelsSeen][0] || 'unknown';
  const activeRule = ruleForModel(activeModel, pricing);
  const contextCache = lastCall ? lastCall.cache : 0;
  const contextInput = lastCall ? lastCall.input : 0;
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
    const tr = parseTranscript(appData, entry);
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
          speedOutput: 0,
          speedDurationMs: 0,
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
      if (isAvgSpeedSample(c.output, c.durationMs, c.tps, c.durationEstimated)) {
        bucket.speedOutput += c.output;
        bucket.speedDurationMs += c.durationMs;
      }

      if (c.ts >= recentCutoffTs) {
        recentPool.push({
          id: `${tr.convId}:${c.step}:${i}`,
          ts: c.ts,
          step: c.step,
          seq: seq++,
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
    .map(({ speedOutput: mOut, speedDurationMs: mDur, ...m }) => {
      const mInAll = m.input + m.cache;
      return {
        ...m,
        pct: totalTokens > 0 ? (m.total / totalTokens) * 100 : 0,
        cacheHitRate: mInAll > 0 ? (m.cache / mInAll) * 100 : 0,
        avgTps: mDur > 0 ? mOut / (mDur / 1000) : null,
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

function buildPricingResponse() {
  const pricing = loadPricing();
  // Also include every model seen in local transcripts so the user can edit their prices directly
  const overview = buildOverviewSnapshot('all', pricing);
  const allModelIds = new Set([...Object.keys(pricing.models), ...overview.discoveredModels]);
  const modelList = [...allModelIds]
    .filter((id) => id && id !== 'unknown')
    .sort()
    .map((id) => ({
      id,
      display: formatModelName(id),
      usedLocally: overview.discoveredModels.includes(id),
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
// Background timing watcher (fs.watch + 1s fallback captures live mtime at 0ms lag)
// ---------------------------------------------------------------------------

const WATCH_INTERVAL_MS = 1000;
const ACTIVE_WINDOW_MS = 90_000;
const WATCHER_IDLE_MS = 300_000;
const MAX_FILE_WATCHERS = 8;
const lastWatchedStats = new Map(); // filePath -> `${mtime}:${size}`
const activeFileWatchers = new Map(); // filePath -> { watcher, lastActiveMs }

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
  for (const appData of dirs) {
    const brainDir = join(appData, 'brain');
    for (const entry of safeReaddir(brainDir)) {
      if (!ID_RE.test(entry)) continue;
      const fp = transcriptPath(appData, entry);
      const st = statOf(fp);
      if (st.size <= 0 || now - st.mtime > ACTIVE_WINDOW_MS) continue;
      ensureFileWatcher(appData, entry, fp, now);
      const sig = `${st.mtime}:${st.size}`;
      if (lastWatchedStats.get(fp) === sig) continue;
      lastWatchedStats.set(fp, sig);
      parseTranscript(appData, entry);
    }
  }
  for (const [fp, info] of activeFileWatchers) {
    if (now - info.lastActiveMs > WATCHER_IDLE_MS) {
      try { info.watcher.close(); } catch {}
      activeFileWatchers.delete(fp);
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
  let restarting = false;

  const scheduleCheck = () => {
    if (restarting) return;
    const st = statOf(__selfFile);
    if (st.size <= 0) return;
    const sig = `${st.mtime}:${st.size}`;
    if (sig === initialSig) return;
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (restarting) return;
      const latest = statOf(__selfFile);
      if (latest.size <= 0 || `${latest.mtime}:${latest.size}` === initialSig) return;
      try {
        // 仅在语法完全合法时触发自重启，避免编辑中途语法错导致重启循环
        execFileSync(process.execPath, ['--check', __selfFile], { stdio: 'ignore', timeout: 5000 });
      } catch {
        return;
      }
      restarting = true;
      console.log('[antigravity-token-monitor] main.mjs updated on disk, exiting for auto-restart...');
      process.exit(0);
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

    app.page('/', () => renderIndexHtml());

    for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
      app.api(route, () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }), 'GET');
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
        const body = typeof data === 'string' ? JSON.parse(data) : data || {};
        if (body?.reset === true) {
          resetPricing();
        } else {
          savePricing(body);
        }
        return buildPricingResponse();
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
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const send = (status, body, contentType = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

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
          const body = raw ? JSON.parse(raw) : {};
          if (body?.reset === true) {
            resetPricing();
          } else {
            savePricing(body);
          }
          send(200, buildPricingResponse());
        } catch (err) {
          send(400, { error: String(err) });
        }
      });
      return;
    }
    send(404, { error: 'Not found' });
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[antigravity-token-monitor] standalone server running at http://127.0.0.1:${port}`);
  });
}

export {
  buildCurrentSnapshot,
  buildOverviewSnapshot,
  buildPricingResponse,
  findAppDataDirs,
  loadPricing,
  parseTranscript,
  resetPricing,
  savePricing,
  start,
};

if (process.env.TOKEN_MONITOR_NO_START !== '1') {
  start();
}
