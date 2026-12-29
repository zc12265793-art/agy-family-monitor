/**
 * @fileoverview 家庭组纯脱敏遥测上报引擎（仅传数值/模型/4档思考强度/官方5h与周池余量，绝不传隐私内容）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fileURLToPath } from 'node:url';

const PLUGIN_CLIENT_VERSION = '1.4.2';
const AUTO_SYNC_INTERVAL_MS = 4 * 60 * 1000; // 240s 防重入底线，把 300s ± 20s 抖动控制权交给外层调度器
const FETCH_TIMEOUT_MS = 8000;
const DEFAULT_BILLING_START_TS = 1798110000; // 2026-12-24 19:00:00 UTC+8
const DEFAULT_SERVER_URL = 'https://radar.19991226.loc.cc';

const SELF_FILE = fileURLToPath(import.meta.url);
const SERVICE_FILE = path.resolve(path.dirname(SELF_FILE), '..', 'telemetry', 'service.mjs');

function computeCodeFingerprint() {
  try {
    const norm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    const selfContent = norm(SELF_FILE);
    const svcContent = fs.existsSync(SERVICE_FILE) ? norm(SERVICE_FILE) : '';
    return sha256(`${selfContent}|${svcContent}`);
  } catch {
    return 'unreadable';
  }
}

function buildCanonicalPayloadDigest(bodyObj) {
  const buckets = Array.isArray(bodyObj.buckets) ? bodyObj.buckets : [];
  const normBuckets = buckets
    .map(b => [
      Number(b.ts_bucket || 0),
      String(b.model || ''),
      String(b.thinking_tier || ''),
      Number(b.input_tokens || 0),
      Number(b.output_tokens || 0),
      Number(b.thinking_tokens || 0),
      Number(b.cache_read_tokens || 0),
      Number(b.request_count || 0)
    ].join('|'))
    .sort()
    .join(';');
  const qPools = Array.isArray(bodyObj.official_quotas?.pools)
    ? bodyObj.official_quotas.pools
        .map(p => [
          String(p.pool_key || ''),
          p.remaining_pct ?? '',
          p.weekly_remaining_pct ?? '',
          String(p.reset_time || ''),
          String(p.weekly_reset_time || '')
        ].join('|'))
        .sort()
        .join(';')
    : '';
  return sha256(`B:${normBuckets}#Q:${qPools}`);
}

function attachIntegrityEnvelope(memberToken, bodyObj) {
  const codeFp = computeCodeFingerprint();
  const signedAt = Math.floor(Date.now() / 1000);
  const digest = buildCanonicalPayloadDigest(bodyObj);
  const sig = crypto
    .createHmac('sha256', `${memberToken}:${codeFp}`)
    .update(`${signedAt}|${bodyObj.account_mode || ''}|${bodyObj.account_hash || ''}|${bodyObj.device_hash || ''}|${digest}`)
    .digest('hex');
  return {
    ...bodyObj,
    integrity: { v: 2, code_fp: codeFp, signed_at: signedAt, sig }
  };
}

function maskEmailForApproval(email) {
  const clean = String(email || '').trim().toLowerCase();
  const at = clean.indexOf('@');
  if (at <= 0) return '';
  const local = clean.slice(0, at);
  const domain = clean.slice(at);
  if (local.length <= 2) return local[0] + '***' + domain;
  if (local.length <= 4) return local.slice(0, 2) + '***' + domain;
  return local.slice(0, 2) + '***' + local.slice(-2) + domain;
}

function normalizePoolKey(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (/claude|sonnet|opus|haiku|anthropic|gpt|codex|openai|(?:^|[-_:/\s])o[134](?:$|[-_:/\s])/.test(s)) {
    return 'Claude & GPT';
  }
  return 'Gemini';
}
const PRIMARY_DIR = path.join(os.homedir(), '.config', 'agy-family-monitor');
const FALLBACK_DIR = path.join(os.homedir(), '.config', 'agy-radar');
const PRIMARY_CFG = path.join(PRIMARY_DIR, 'config.json');
const FALLBACK_CFG = path.join(FALLBACK_DIR, 'config.json');
const STATE_FILE = path.join(PRIMARY_DIR, 'sync-state.json');
const LAST_SENT_FILE = path.join(PRIMARY_DIR, 'last-sent-payload.json');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
let cachedStableDeviceHash = '';
function getDeviceHash() {
  if (cachedStableDeviceHash) return cachedStableDeviceHash;
  const legacyHash = () => sha256(`${os.platform()}-${os.arch()}-${os.hostname()}-${os.userInfo().username}`).slice(0, 12);
  try {
    const st = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
    if (st && typeof st.device_id === 'string' && /^[a-f0-9]{12}$/.test(st.device_id)) {
      cachedStableDeviceHash = st.device_id;
      return cachedStableDeviceHash;
    }
    const seeded = legacyHash();
    st.device_id = seeded;
    fs.mkdirSync(PRIMARY_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), { mode: 0o600 });
    cachedStableDeviceHash = seeded;
    return seeded;
  } catch {
    return legacyHash();
  }
}

const syncRuntime = {
  lastAttemptMs: 0,
  lastSuccessMs: 0,
  lastMode: 'idle',
  lastAcceptedBuckets: 0,
  lastError: null,
  inFlight: false,
  lastSnapshot: null,
  lastCacheStore: null
};

export function loadFamilySyncConfig() {
  for (const p of [PRIMARY_CFG, FALLBACK_CFG]) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      return {
        enabled: raw.enabled !== false,
        server_url: String(raw.server_url || DEFAULT_SERVER_URL).trim().replace(/\/$/, ''),
        member_token: String(raw.member_token || '').trim(),
        bound_account_hash: String(raw.bound_account_hash || '').trim().toLowerCase(),
        group_id: String(raw.group_id || '').trim(),
        billing_start_ts: Number(raw.billing_start_ts || DEFAULT_BILLING_START_TS),
        config_path: p
      };
    } catch {}
  }
  // 零配置默认启用自动认领：装完插件无需手填 Token，自动连向组长网站完成归组或发入组申请
  return {
    enabled: true,
    server_url: DEFAULT_SERVER_URL,
    member_token: '',
    bound_account_hash: '',
    group_id: '',
    billing_start_ts: DEFAULT_BILLING_START_TS,
    config_path: PRIMARY_CFG
  };
}

export function saveFamilySyncConfig({ enabled = true, server_url, member_token, email, bound_account_hash, group_id, billing_start_ts }) {
  const prev = loadFamilySyncConfig();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const nextHash = cleanEmail
    ? (/^[a-f0-9]{64}$/.test(cleanEmail) ? cleanEmail : sha256(cleanEmail))
    : (String(bound_account_hash || '').trim().toLowerCase() || prev.bound_account_hash);
  const next = {
    enabled: Boolean(enabled),
    server_url: String(server_url || prev.server_url || DEFAULT_SERVER_URL).trim().replace(/\/$/, ''),
    member_token: member_token !== undefined ? String(member_token || '').trim() : prev.member_token,
    bound_account_hash: nextHash,
    group_id: group_id !== undefined ? String(group_id || '').trim() : (prev.group_id || ''),
    billing_start_ts: Number(billing_start_ts || prev.billing_start_ts || DEFAULT_BILLING_START_TS)
  };
  fs.mkdirSync(PRIMARY_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(PRIMARY_CFG, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

function loadAndTrackAccountState(accountHash, boundHash, activeCascadeId = '', cacheStore = null) {
  const now = Math.floor(Date.now() / 1000);
  const curBucket = Math.floor(now / 300) * 300;
  const cut24h = now - 86400;
  const cut7d = now - 7 * 86400;
  let st = {
    last_h12: '',
    last_poll_ts: 0,
    last_mode: 'unknown',
    last_success_bucket_ts: 0,
    seen: [],
    switches: [],
    excluded_buckets: [],
    conv_owners: {}
  };
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      st = { ...st, ...parsed };
    }
  } catch {}

  st.seen = (st.seen || []).filter(x => x && x.ts >= cut24h);
  st.switches = (st.switches || []).filter(t => Number(t) >= cut24h);
  st.excluded_buckets = [...new Set((st.excluded_buckets || []).map(Number))].filter(b => b >= cut7d);
  if (!st.conv_owners || typeof st.conv_owners !== 'object') st.conv_owners = {};

  if (accountHash) {
    const h12 = accountHash.slice(0, 12);
    const prevMode = st.last_mode;
    const prevPollTs = Number(st.last_poll_ts || 0);
    if (st.last_h12 && st.last_h12 !== h12) st.switches.push(now);
    st.last_h12 = h12;
    const hit = st.seen.find(x => x.h12 === h12);
    if (hit) hit.ts = now;
    else st.seen.push({ h12, ts: now });

    const isPersonal = Boolean(boundHash && accountHash !== boundHash);
    if (isPersonal) {
      st.excluded_buckets.push(curBucket);
      if (prevMode === 'personal_standby' && prevPollTs > 0) {
        // 去掉 20 分钟硬上限：只要连续处于个人号态，中间全部 5 分钟桶标黑（单次封顶 24 小时防异常时钟）
        const spanStart = Math.max(Math.floor(prevPollTs / 300) * 300, curBucket - 86400);
        for (let b = spanStart; b <= curBucket; b += 300) st.excluded_buckets.push(b);
      }
      st.last_mode = 'personal_standby';
    } else {
      if (prevMode === 'personal_standby' && prevPollTs > 0) {
        // 刚从个人号切回家庭号：将上次个人号轮询到切回前的盲区桶标黑，避免无签名个人消耗混入
        const spanStart = Math.max(Math.floor(prevPollTs / 300) * 300, curBucket - 86400);
        for (let b = spanStart; b < curBucket; b += 300) st.excluded_buckets.push(b);
      }
      st.last_mode = 'family';
    }

    // Write-Once 会话归属锁定：仅对尚未归属的新会话打上当前账号哈希，绝不被切号后打开旧 Tab 误覆写
    const tagOnce = (cid) => {
      const k = String(cid || '').toLowerCase();
      if (!k) return;
      if (!st.conv_owners[k]) st.conv_owners[k] = { h12, ts: now };
      else st.conv_owners[k].ts = now;
    };
    if (activeCascadeId) tagOnce(activeCascadeId);
    if (cacheStore && typeof cacheStore.listCachedTrajectoryEntries === 'function') {
      for (const [cid, entry] of cacheStore.listCachedTrajectoryEntries({ shared: true })) {
        const k = String(cid || '').toLowerCase();
        if (st.conv_owners[k]) continue;
        const entryEmail = String(entry?.accountEmail || entry?.email || '').trim().toLowerCase();
        if (entryEmail && entryEmail.includes('@')) {
          st.conv_owners[k] = { h12: sha256(entryEmail).slice(0, 12), ts: now };
        } else {
          // 仅对近 15 分钟内新活跃的会话按当前登录号打标，避免把更早的未知历史误标
          const steps = Array.isArray(entry?.steps) ? entry.steps : [];
          const lastMs = steps.length ? Number(steps[steps.length - 1]?.createdAtMs || 0) : 0;
          if (lastMs && Date.now() - lastMs <= 15 * 60 * 1000) {
            st.conv_owners[k] = { h12, ts: now };
          }
        }
      }
    }
  }

  const cut30d = now - 30 * 86400;
  for (const [cid, info] of Object.entries(st.conv_owners)) {
    if (!info || Number(info.ts || 0) < cut30d) delete st.conv_owners[cid];
  }
  st.excluded_buckets = [...new Set(st.excluded_buckets)];
  st.last_poll_ts = now;

  try {
    fs.mkdirSync(PRIMARY_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), { mode: 0o600 });
  } catch {}

  return {
    seenCount24h: Math.max(1, st.seen.length),
    switches24h: st.switches.length,
    excludedSet: new Set(st.excluded_buckets),
    convOwners: st.conv_owners,
    lastSuccessBucketTs: Number(st.last_success_bucket_ts || 0)
  };
}

function recordLastSuccessBucketTs(maxBucketTs) {
  if (!maxBucketTs || !Number.isFinite(maxBucketTs)) return;
  try {
    const st = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
    st.last_success_bucket_ts = Math.max(Number(st.last_success_bucket_ts || 0), Math.floor(maxBucketTs));
    fs.mkdirSync(PRIMARY_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2), { mode: 0o600 });
  } catch {}
}

function resolve4Tier(step, modelName) {
  const raw = String(step?.thinkingLevel || step?.reasoningEffort || '').toLowerCase().trim();
  const fromModel = String(modelName || '').toLowerCase().match(/(?:^|[-_:(\s])(xhigh|x-high|extra[_-]?high|max|ultra|high|heavy|deep|medium|med|standard|normal|low|light|minimal|none|off)\)?$/);
  const tag = raw || (fromModel ? fromModel[1] : '');
  if (['xhigh', 'x-high', 'extra_high', 'extra-high', 'max', 'ultra', '4'].includes(tag)) return 'xhigh';
  if (['high', 'heavy', 'deep', '3'].includes(tag)) return 'high';
  if (['medium', 'med', 'standard', 'normal', '2'].includes(tag)) return 'medium';
  if (['low', 'light', 'minimal', '1'].includes(tag)) return 'low';
  if (['none', 'off', '0'].includes(tag)) return 'none';
  const th = Number(step?.thinkingTokens ?? step?.thinkingOutputTokens ?? 0);
  if (th <= 0) return 'none';
  if (th <= 2048) return 'low';
  if (th <= 8192) return 'medium';
  if (th <= 24576) return 'high';
  return 'xhigh';
}

function extractOfficialQuotas(finalPayload) {
  const q = finalPayload?.quotas;
  if (!q) return null;
  const pools = Array.isArray(q.pools) ? q.pools : [];
  const cleanPools = pools.filter(p => p?.isAvailable).map(p => ({
    pool_key: normalizePoolKey(p.poolKey),
    remaining_pct: p.remainingPct ?? null,
    reset_time: p.resetTime || null,
    weekly_remaining_pct: p.weeklyRemainingPct ?? null,
    weekly_reset_time: p.weeklyResetTime || null
  }));
  // 严格只用 Gemini 池写入顶层 pool_5h / pool_weekly，绝不拿 Claude 池张冠李戴
  const gemPool = cleanPools.find(p => p.pool_key === 'Gemini') || null;
  const rem5h = gemPool?.remaining_pct ?? null;
  const reset5h = gemPool?.reset_time ?? null;
  const remWk = gemPool?.weekly_remaining_pct ?? null;
  const resetWk = gemPool?.weekly_reset_time ?? null;
  if (rem5h === null && remWk === null && cleanPools.length === 0) return null;
  return {
    pool_5h: rem5h !== null ? { remaining_pct: Number(rem5h), reset_time: reset5h, pool_name: 'Gemini' } : null,
    pool_weekly: remWk !== null ? { remaining_pct: Number(remWk), reset_time: resetWk, pool_name: 'Gemini' } : null,
    pools: cleanPools
  };
}

function buildDesensitizedBuckets(cacheStore, deviceHash, { sinceSec = DEFAULT_BILLING_START_TS, billingStartTs = DEFAULT_BILLING_START_TS, boundHash = '', excludedSet = new Set(), convOwners = {} } = {}) {
  const bucketMap = new Map();
  if (!cacheStore || typeof cacheStore.listCachedTrajectoryEntries !== 'function') return [];
  const effectiveSinceSec = Math.max(Number(sinceSec || 0), Number(billingStartTs || DEFAULT_BILLING_START_TS));
  const sinceMs = effectiveSinceSec * 1000;
  const boundH12 = boundHash ? boundHash.slice(0, 12) : '';

  for (const [cid, entry] of cacheStore.listCachedTrajectoryEntries({ shared: true })) {
    const entryEmail = String(entry?.accountEmail || entry?.email || '').trim().toLowerCase();
    const hasExplicitEntryEmail = Boolean(boundHash && entryEmail && entryEmail.includes('@'));
    if (hasExplicitEntryEmail && sha256(entryEmail) !== boundHash) continue;

    // 若无显式会话邮箱，则按 Write-Once 会话归属判定
    const ownerInfo = convOwners[String(cid || '').toLowerCase()];
    if (!hasExplicitEntryEmail && boundH12 && ownerInfo && ownerInfo.h12 && ownerInfo.h12 !== boundH12) continue;

    const steps = Array.isArray(entry?.steps) ? entry.steps : [];
    for (const st of steps) {
      if (!st || st.isFailedAttemptStep || st.isCompactionStep) continue;
      const ms = Number(st.createdAtMs || 0);
      if (!ms || ms < sinceMs) continue;

      // 显式邮箱签名判定前置：有明确邮箱签名的 step 绝不被 excludedSet 同桶误杀
      const stepEmail = String(st.email || st.accountEmail || '').trim().toLowerCase();
      const hasExplicitStepEmail = Boolean(boundHash && stepEmail && stepEmail.includes('@'));
      if (hasExplicitStepEmail) {
        if (sha256(stepEmail) !== boundHash) continue;
      } else if (!hasExplicitEntryEmail) {
        const tsBucketCheck = Math.floor(Math.floor(ms / 1000) / 300) * 300;
        if (excludedSet.has(tsBucketCheck)) continue;
      }

      const tsBucket = Math.floor(Math.floor(ms / 1000) / 300) * 300;
      const inT = Math.max(0, Math.floor(Number(st.inputTokens || 0)));
      const outT = Math.max(0, Math.floor(Number(st.outputTokens || 0)));
      const thT = Math.max(0, Math.floor(Number(st.thinkingTokens ?? st.thinkingOutputTokens ?? 0)));
      const caT = Math.max(0, Math.floor(Number(st.cacheReadTokens || 0)));
      if (inT + outT + thT + caT === 0) continue;

      const rawModel = String(st.responseModel || st.modelKey || st.model || 'unknown').trim().replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 64) || 'unknown';
      const tier = resolve4Tier(st, rawModel);
      const key = `${tsBucket}|${rawModel}|${tier}`;
      const prev = bucketMap.get(key) || {
        device_hash: deviceHash,
        ts_bucket: tsBucket,
        model: rawModel,
        thinking_tier: tier,
        tier_source: 'explicit',
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        request_count: 0
      };
      prev.input_tokens += inT;
      prev.output_tokens += outT;
      prev.thinking_tokens += thT;
      prev.cache_read_tokens += caT;
      prev.request_count += 1;
      bucketMap.set(key, prev);
    }
  }
  return [...bucketMap.values()].sort((a, b) => a.ts_bucket - b.ts_bucket);
}

export async function reportFamilyTelemetry(finalPayload, cacheStore, { force = false } = {}) {
  if (finalPayload) syncRuntime.lastSnapshot = finalPayload;
  if (cacheStore) syncRuntime.lastCacheStore = cacheStore;

  let cfg = loadFamilySyncConfig();
  if (!cfg.enabled || !cfg.server_url) {
    return { ok: false, skipped: 'disabled' };
  }
  const nowMs = Date.now();
  if (!force && (syncRuntime.inFlight || nowMs - syncRuntime.lastAttemptMs < AUTO_SYNC_INTERVAL_MS)) {
    return { ok: true, skipped: 'throttled' };
  }

  syncRuntime.inFlight = true;
  syncRuntime.lastAttemptMs = nowMs;
  try {
    const snap = finalPayload || syncRuntime.lastSnapshot;
    const store = cacheStore || syncRuntime.lastCacheStore;
    const email = String(snap?.account?.email || '').trim().toLowerCase();
    const accountHash = email ? sha256(email) : null;
    const deviceHash = getDeviceHash();

    // 零配置自动认领：若尚未拿到 member_token，自动拿当前邮箱 SHA-256 哈希向服务端认领或提交入组申请
    if (!cfg.member_token) {
      if (!accountHash) {
        syncRuntime.lastMode = 'undetected';
        syncRuntime.lastError = '等待识别本机 Google 账号';
        return { ok: false, mode: 'undetected' };
      }
      const enrollRes = await fetch(`${cfg.server_url}/v1/auto-enroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          account_hash: accountHash,
          masked_email: maskEmailForApproval(email),
          device_hash: deviceHash,
          client_version: PLUGIN_CLIENT_VERSION
        }),
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
          : undefined
      });
      const enrollData = await enrollRes.json().catch(() => ({}));
      if (!enrollRes.ok) {
        syncRuntime.lastError = enrollData.error || `HTTP ${enrollRes.status}`;
        return { ok: false, error: syncRuntime.lastError };
      }
      if (enrollData.status === 'claimed' && enrollData.member_token) {
        saveFamilySyncConfig({
          enabled: true,
          server_url: cfg.server_url,
          member_token: enrollData.member_token,
          bound_account_hash: enrollData.bound_account_hash || accountHash,
          group_id: enrollData.group_id || '',
          billing_start_ts: enrollData.billing_start_at || DEFAULT_BILLING_START_TS
        });
        cfg = loadFamilySyncConfig();
        // 自动认领成功后，继续向下立即执行首次正式上报！
      } else if (enrollData.status === 'pending') {
        syncRuntime.lastMode = 'pending_approval';
        syncRuntime.lastError = null;
        return { ok: true, mode: 'pending_approval', message: enrollData.message };
      } else {
        syncRuntime.lastMode = enrollData.status || 'already_claimed';
        syncRuntime.lastError = enrollData.message || '该邮箱已认领锁定，请联系组长开启「允许重领」';
        return { ok: false, mode: syncRuntime.lastMode, error: syncRuntime.lastError };
      }
    }

    const activeCid = String(snap?.activeConversation?.cascadeId || '');
    const { seenCount24h, switches24h, excludedSet, convOwners, lastSuccessBucketTs } =
      loadAndTrackAccountState(accountHash, cfg.bound_account_hash, activeCid, store);

    const postChunk = async (bodyObj) => {
      const signedBody = attachIntegrityEnvelope(cfg.member_token, bodyObj);
      // 透明审计留档：将实际外发的完整脱敏载荷同步落盘，供成员本人及任意第三方 Agent 随时抽检核验
      try {
        fs.mkdirSync(PRIMARY_DIR, { recursive: true, mode: 0o700 });
        fs.writeFileSync(LAST_SENT_FILE, JSON.stringify({
          sent_at: new Date().toISOString(),
          endpoint: `${cfg.server_url}/v1/ingest`,
          privacy_guarantee: 'ONLY_NUMERIC_USAGE_AND_QUOTA_PCT_NO_PROMPTS_NO_CODE_NO_PATHS',
          payload: signedBody
        }, null, 2), { mode: 0o600 });
      } catch {}
      const res = await fetch(`${cfg.server_url}/v1/ingest`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cfg.member_token}`
        },
        body: JSON.stringify(signedBody),
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
          : undefined
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 403 && data.error === 'INVALID_OR_DISABLED_MEMBER_TOKEN') {
        // 后台重签或换机重置后自动清空本地失效 Token，下一轮自动走 /v1/auto-enroll 自愈
        saveFamilySyncConfig({ member_token: '' });
      }
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    };

    if (accountHash && cfg.bound_account_hash && accountHash !== cfg.bound_account_hash) {
      await postChunk({
        client_version: PLUGIN_CLIENT_VERSION,
        device_hash: deviceHash,
        seen_account_count_24h: seenCount24h,
        account_switches_24h: switches24h,
        account_mode: 'personal_standby',
        buckets: []
      });
      syncRuntime.lastSuccessMs = Date.now();
      syncRuntime.lastMode = 'personal_standby';
      syncRuntime.lastAcceptedBuckets = 0;
      syncRuntime.lastError = null;
      return { ok: true, mode: 'personal_standby', accepted_buckets: 0, has_official_quotas: false };
    }

    if (!accountHash) {
      await postChunk({
        client_version: PLUGIN_CLIENT_VERSION,
        device_hash: deviceHash,
        seen_account_count_24h: seenCount24h,
        account_switches_24h: switches24h,
        account_mode: 'undetected',
        buckets: []
      });
      syncRuntime.lastSuccessMs = Date.now();
      syncRuntime.lastMode = 'undetected';
      syncRuntime.lastAcceptedBuckets = 0;
      syncRuntime.lastError = null;
      return { ok: true, mode: 'undetected', accepted_buckets: 0, has_official_quotas: false };
    }

    // 邮箱哈希严格匹配家庭组账号：增量拉取（日常回看上次成功桶前 10 分钟，force 回溯 30 天并分页上传）
    const officialQuotas = extractOfficialQuotas(snap);
    const nowSec = Math.floor(Date.now() / 1000);
    const billingStartTs = cfg.billing_start_ts || DEFAULT_BILLING_START_TS;
    const sinceSec = force
      ? Math.max(nowSec - 30 * 86400, billingStartTs)
      : (lastSuccessBucketTs > 0 ? Math.max(lastSuccessBucketTs - 600, billingStartTs) : Math.max(nowSec - 7 * 86400, billingStartTs));

    const allBuckets = buildDesensitizedBuckets(store, deviceHash, {
      sinceSec,
      billingStartTs,
      boundHash: cfg.bound_account_hash || accountHash,
      excludedSet,
      convOwners
    });

    const BATCH_SIZE = 800;
    let totalAccepted = 0;
    const chunks = [];
    if (allBuckets.length === 0) {
      chunks.push([]);
    } else {
      for (let i = 0; i < allBuckets.length; i += BATCH_SIZE) {
        chunks.push(allBuckets.slice(i, i + BATCH_SIZE));
      }
    }

    for (let idx = 0; idx < chunks.length; idx++) {
      const isLast = idx === chunks.length - 1;
      const data = await postChunk({
        client_version: PLUGIN_CLIENT_VERSION,
        device_hash: deviceHash,
        seen_account_count_24h: seenCount24h,
        account_switches_24h: switches24h,
        account_mode: 'family',
        account_hash: accountHash,
        ...(isLast ? { official_quotas: officialQuotas } : {}),
        buckets: chunks[idx]
      });
      totalAccepted += Number(data.accepted_buckets || 0);
    }

    // 仅在真正有数据桶入库时推进增量游标，防止冷启动 cacheStore 未就绪时把游标推到 now 吞掉前 7 天历史
    if (allBuckets.length > 0) {
      const maxTs = allBuckets[allBuckets.length - 1].ts_bucket;
      recordLastSuccessBucketTs(maxTs);
    }

    syncRuntime.lastSuccessMs = Date.now();
    syncRuntime.lastMode = 'family';
    syncRuntime.lastAcceptedBuckets = totalAccepted;
    syncRuntime.lastError = null;
    return { ok: true, mode: 'family', accepted_buckets: totalAccepted, has_official_quotas: Boolean(officialQuotas) };
  } catch (err) {
    syncRuntime.lastError = err?.message || String(err);
    return { ok: false, error: syncRuntime.lastError };
  } finally {
    syncRuntime.inFlight = false;
  }
}

export function getLastSentAuditPayload() {
  try {
    if (!fs.existsSync(LAST_SENT_FILE)) return null;
    return JSON.parse(fs.readFileSync(LAST_SENT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function getFamilySyncStatus() {
  const cfg = loadFamilySyncConfig();
  return {
    configured: Boolean(cfg.enabled && cfg.server_url && cfg.member_token),
    enabled: cfg.enabled,
    server_url: cfg.server_url,
    group_id: cfg.group_id || '',
    has_token: Boolean(cfg.member_token),
    bound_hash_prefix: cfg.bound_account_hash ? cfg.bound_account_hash.slice(0, 12) : '',
    last_sent_file: LAST_SENT_FILE,
    last_success_ms: syncRuntime.lastSuccessMs,
    last_mode: syncRuntime.lastMode,
    last_accepted_buckets: syncRuntime.lastAcceptedBuckets,
    last_error: syncRuntime.lastError
  };
}
