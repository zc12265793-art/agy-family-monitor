/**
 * @fileoverview 家庭组纯脱敏遥测上报引擎（仅传数值/模型/4档思考强度/官方5h与周池余量，绝不传隐私内容）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLUGIN_CLIENT_VERSION = '1.0.2';
const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const DEFAULT_BILLING_START_TS = 1798110000; // 2026-12-24 19:00:00 UTC+8
const DEFAULT_SERVER_URL = 'https://radar.19991226.loc.cc';
const PRIMARY_DIR = path.join(os.homedir(), '.config', 'agy-family-monitor');
const FALLBACK_DIR = path.join(os.homedir(), '.config', 'agy-radar');
const PRIMARY_CFG = path.join(PRIMARY_DIR, 'config.json');
const FALLBACK_CFG = path.join(FALLBACK_DIR, 'config.json');
const STATE_FILE = path.join(PRIMARY_DIR, 'sync-state.json');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const getDeviceHash = () => sha256(`${os.platform()}-${os.arch()}-${os.hostname()}-${os.userInfo().username}`).slice(0, 12);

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
        billing_start_ts: Number(raw.billing_start_ts || DEFAULT_BILLING_START_TS),
        config_path: p
      };
    } catch {}
  }
  return {
    enabled: false,
    server_url: DEFAULT_SERVER_URL,
    member_token: '',
    bound_account_hash: '',
    config_path: PRIMARY_CFG
  };
}

export function saveFamilySyncConfig({ enabled = true, server_url, member_token, email, bound_account_hash }) {
  const prev = loadFamilySyncConfig();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const nextHash = cleanEmail
    ? (/^[a-f0-9]{64}$/.test(cleanEmail) ? cleanEmail : sha256(cleanEmail))
    : (String(bound_account_hash || '').trim().toLowerCase() || prev.bound_account_hash);
  const next = {
    enabled: Boolean(enabled),
    server_url: String(server_url || prev.server_url || DEFAULT_SERVER_URL).trim().replace(/\/$/, ''),
    member_token: String(member_token || prev.member_token || '').trim(),
    bound_account_hash: nextHash
  };
  fs.mkdirSync(PRIMARY_DIR, { recursive: true });
  fs.writeFileSync(PRIMARY_CFG, JSON.stringify(next, null, 2));
  return next;
}

function loadAndTrackAccountState(accountHash, boundHash, activeCascadeId = '') {
  const now = Math.floor(Date.now() / 1000);
  const curBucket = Math.floor(now / 300) * 300;
  const cut24h = now - 86400;
  const cut7d = now - 7 * 86400;
  let st = { last_h12: '', last_poll_ts: 0, last_mode: 'unknown', seen: [], switches: [], excluded_buckets: [], conv_owners: {} };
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
    if (st.last_h12 && st.last_h12 !== h12) st.switches.push(now);
    st.last_h12 = h12;
    const hit = st.seen.find(x => x.h12 === h12);
    if (hit) hit.ts = now;
    else st.seen.push({ h12, ts: now });

    const isPersonal = Boolean(boundHash && accountHash !== boundHash);
    if (isPersonal) {
      st.excluded_buckets.push(curBucket);
      // 若上一轮也是个人号且间隔 <= 20 分钟，将中间的 5 分钟桶全部标黑，防止切回家庭号时误扫
      if (st.last_mode === 'personal_standby' && st.last_poll_ts > now - 1200) {
        for (let b = Math.floor(st.last_poll_ts / 300) * 300; b <= curBucket; b += 300) {
          st.excluded_buckets.push(b);
        }
      }
      st.last_mode = 'personal_standby';
    } else {
      st.last_mode = 'family';
    }

    if (activeCascadeId) {
      st.conv_owners[String(activeCascadeId).toLowerCase()] = { h12, ts: now };
    }
  }

  // 清理超过 30 天的会话归属记录，防止状态文件膨胀
  const cut30d = now - 30 * 86400;
  for (const [cid, info] of Object.entries(st.conv_owners)) {
    if (!info || Number(info.ts || 0) < cut30d) delete st.conv_owners[cid];
  }
  st.excluded_buckets = [...new Set(st.excluded_buckets)];
  st.last_poll_ts = now;

  try {
    fs.mkdirSync(PRIMARY_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
  } catch {}

  return {
    seenCount24h: Math.max(1, st.seen.length),
    switches24h: st.switches.length,
    excludedSet: new Set(st.excluded_buckets),
    convOwners: st.conv_owners
  };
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
  const primary = pools.find(p => p?.poolKey === 'Gemini' && p?.isAvailable)
    || pools.find(p => p?.isAvailable)
    || q.activePool
    || null;
  const rem5h = primary?.remainingPct ?? q.activePool?.remainingPct ?? null;
  const reset5h = primary?.resetTime ?? q.activePool?.resetTime ?? null;
  const remWk = primary?.weeklyRemainingPct ?? q.weekly?.remainingPct ?? null;
  const resetWk = primary?.weeklyResetTime ?? q.weekly?.resetTime ?? null;
  if (rem5h === null && remWk === null) return null;
  return {
    pool_5h: rem5h !== null ? { remaining_pct: Number(rem5h), reset_time: reset5h, pool_name: primary?.poolKey || 'Gemini' } : null,
    pool_weekly: remWk !== null ? { remaining_pct: Number(remWk), reset_time: resetWk, pool_name: primary?.poolKey || 'Gemini' } : null,
    pools: pools.filter(p => p?.isAvailable).map(p => ({
      pool_key: p.poolKey,
      remaining_pct: p.remainingPct ?? null,
      reset_time: p.resetTime || null,
      weekly_remaining_pct: p.weeklyRemainingPct ?? null,
      weekly_reset_time: p.weeklyResetTime || null
    }))
  };
}

function buildDesensitizedBuckets(cacheStore, deviceHash, { daysBack = 7, billingStartTs = DEFAULT_BILLING_START_TS, boundHash = '', excludedSet = new Set(), convOwners = {} } = {}) {
  const bucketMap = new Map();
  if (!cacheStore || typeof cacheStore.listCachedTrajectoryEntries !== 'function') return [];
  const sinceSec = Math.max(Math.floor(Date.now() / 1000) - daysBack * 86400, Number(billingStartTs || DEFAULT_BILLING_START_TS));
  const sinceMs = sinceSec * 1000;
  const boundH12 = boundHash ? boundHash.slice(0, 12) : '';

  for (const [cid, entry] of cacheStore.listCachedTrajectoryEntries({ shared: true })) {
    // 1. 会话级邮箱哈希隔离：若记录了该会话归属于其他账号，整段会话直接跳过
    const ownerInfo = convOwners[String(cid || '').toLowerCase()];
    if (boundH12 && ownerInfo && ownerInfo.h12 && ownerInfo.h12 !== boundH12) continue;
    const entryEmail = String(entry?.accountEmail || entry?.email || '').trim().toLowerCase();
    if (boundHash && entryEmail && entryEmail.includes('@') && sha256(entryEmail) !== boundHash) continue;

    const steps = Array.isArray(entry?.steps) ? entry.steps : [];
    for (const st of steps) {
      if (!st || st.isFailedAttemptStep || st.isCompactionStep) continue;
      const ms = Number(st.createdAtMs || 0);
      if (!ms || ms < sinceMs) continue;

      const tsBucket = Math.floor(Math.floor(ms / 1000) / 300) * 300;
      // 2. 时段黑名单隔离：个人号活跃期间产生的 5 分钟桶永久跳过
      if (excludedSet.has(tsBucket)) continue;

      const stepEmail = String(st.email || st.accountEmail || '').trim().toLowerCase();
      if (boundHash && stepEmail && stepEmail.includes('@') && sha256(stepEmail) !== boundHash) continue;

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
  return [...bucketMap.values()].sort((a, b) => b.ts_bucket - a.ts_bucket).slice(0, 1800);
}

export async function reportFamilyTelemetry(finalPayload, cacheStore, { force = false } = {}) {
  if (finalPayload) syncRuntime.lastSnapshot = finalPayload;
  if (cacheStore) syncRuntime.lastCacheStore = cacheStore;

  const cfg = loadFamilySyncConfig();
  if (!cfg.enabled || !cfg.server_url || !cfg.member_token) {
    return { ok: false, skipped: 'not_configured' };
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
    const activeCid = String(snap?.activeConversation?.cascadeId || '');
    const { seenCount24h, switches24h, excludedSet, convOwners } = loadAndTrackAccountState(accountHash, cfg.bound_account_hash, activeCid);

    let payload;
    if (accountHash && cfg.bound_account_hash && accountHash !== cfg.bound_account_hash) {
      // 切到个人/其他账号：绝不上报 buckets 和 official_quotas，仅发待机心跳
      payload = {
        client_version: PLUGIN_CLIENT_VERSION,
        device_hash: deviceHash,
        seen_account_count_24h: seenCount24h,
        account_switches_24h: switches24h,
        account_mode: 'personal_standby',
        buckets: []
      };
    } else if (!accountHash) {
      payload = {
        client_version: PLUGIN_CLIENT_VERSION,
        device_hash: deviceHash,
        seen_account_count_24h: seenCount24h,
        account_switches_24h: switches24h,
        account_mode: 'undetected',
        buckets: []
      };
    } else {
      // 邮箱哈希严格匹配家庭组账号，才允许采集并上报官方配额与脱敏桶
      const officialQuotas = extractOfficialQuotas(snap);
      const daysBack = force ? 30 : 7;
      const buckets = buildDesensitizedBuckets(store, deviceHash, {
        daysBack,
        billingStartTs: cfg.billing_start_ts || DEFAULT_BILLING_START_TS,
        boundHash: cfg.bound_account_hash || accountHash,
        excludedSet,
        convOwners
      });
      payload = {
        client_version: PLUGIN_CLIENT_VERSION,
        device_hash: deviceHash,
        seen_account_count_24h: seenCount24h,
        account_switches_24h: switches24h,
        account_mode: 'family',
        account_hash: accountHash,
        official_quotas: officialQuotas,
        buckets
      };
    }

    const res = await fetch(`${cfg.server_url}/v1/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cfg.member_token}`
      },
      body: JSON.stringify(payload),
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
        : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      syncRuntime.lastError = data.error || `HTTP ${res.status}`;
      return { ok: false, error: syncRuntime.lastError };
    }
    syncRuntime.lastSuccessMs = Date.now();
    syncRuntime.lastMode = payload.account_mode;
    syncRuntime.lastAcceptedBuckets = Number(data.accepted_buckets || 0);
    syncRuntime.lastError = null;
    return { ok: true, mode: payload.account_mode, accepted_buckets: syncRuntime.lastAcceptedBuckets, has_official_quotas: Boolean(payload.official_quotas) };
  } catch (err) {
    syncRuntime.lastError = err?.message || String(err);
    return { ok: false, error: syncRuntime.lastError };
  } finally {
    syncRuntime.inFlight = false;
  }
}

export function getFamilySyncStatus() {
  const cfg = loadFamilySyncConfig();
  return {
    configured: Boolean(cfg.enabled && cfg.server_url && cfg.member_token),
    enabled: cfg.enabled,
    server_url: cfg.server_url,
    has_token: Boolean(cfg.member_token),
    bound_hash_prefix: cfg.bound_account_hash ? cfg.bound_account_hash.slice(0, 12) : '',
    last_success_ms: syncRuntime.lastSuccessMs,
    last_mode: syncRuntime.lastMode,
    last_accepted_buckets: syncRuntime.lastAcceptedBuckets,
    last_error: syncRuntime.lastError
  };
}
