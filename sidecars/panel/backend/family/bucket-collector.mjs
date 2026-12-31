/**
 * @fileoverview 跨端同源（Desktop + VS Code + JetBrains + agy CLI）官方订阅通道脱敏分桶采集与增量摘要对比。
 */
import crypto from 'node:crypto';
import { PLACEHOLDER_MAP } from '../pricing/catalog.mjs';
import { classifyModelBillingChannel, createStepModelResolver } from '../pricing/model-pricing.mjs';
import { normalizeUsageOwnerAccount, resolveStepQuotaBillingMs } from '../usage/calculation.mjs';
import { collectUsageEntriesToAggregate } from '../usage/snapshots.mjs';
import { loadCliUsageDataset } from '../cli/usage-dataset.mjs';

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

export function resolve4Tier(step, modelName = '', displayLabel = '') {
  const raw = String(step?.thinkingLevel || step?.reasoningEffort || '').toLowerCase().trim();
  const tailRe = /(?:^|[-_:(\s])(xhigh|x-high|extra[_-\s]?high|max|ultra|high|heavy|deep|medium|med|standard|normal|low|light|minimal|extra[_-\s]?low|none|off)\)?$/i;
  const fromLabel = String(displayLabel || '').match(tailRe);
  const fromModel = String(modelName || '').match(tailRe);
  const tag = (raw || (fromLabel ? fromLabel[1] : '') || (fromModel ? fromModel[1] : '')).toLowerCase().replace(/\s+/g, '_');
  if (['xhigh', 'x-high', 'extra_high', 'extra-high', 'max', 'ultra', '4'].includes(tag)) return 'xhigh';
  if (['high', 'heavy', 'deep', '3'].includes(tag)) return 'high';
  if (['medium', 'med', 'standard', 'normal', '2'].includes(tag)) return 'medium';
  if (['low', 'light', 'minimal', 'extra_low', 'extra-low', '1'].includes(tag)) return 'low';
  if (['none', 'off', '0'].includes(tag)) return 'none';
  const th = Number(step?.thinkingTokens ?? step?.thinkingOutputTokens ?? 0);
  if (th <= 0) return 'none';
  if (th <= 2048) return 'low';
  if (th <= 8192) return 'medium';
  if (th <= 24576) return 'high';
  return 'xhigh';
}

function resolveCanonicalModelSlug(st, mInfo) {
  const resp = String(st?.responseModel || '').trim();
  if (resp && !/^MODEL_PLACEHOLDER_/i.test(resp) && resp.toLowerCase() !== 'unknown') {
    const phResp = PLACEHOLDER_MAP[resp] || PLACEHOLDER_MAP[resp.toUpperCase()];
    return phResp?.modelId || resp;
  }
  const mId = String(mInfo?.modelId || '').trim();
  if (mId && !/^MODEL_PLACEHOLDER_/i.test(mId) && mId.toLowerCase() !== 'unknown') {
    return mId;
  }
  const rawKey = String(st?.modelKey || st?.model || '').trim();
  const ph = PLACEHOLDER_MAP[rawKey] || PLACEHOLDER_MAP[rawKey.toUpperCase()];
  if (ph?.modelId) return ph.modelId;
  return rawKey || 'unknown';
}

export function collectDesensitizedOfficialBuckets({
  cacheStore = null,
  endpoint = null,
  includeExternalDeepStats = true,
  includeCliDiskDataset = false,
  resolveStepModel = null,
  modelInputs = null,
  deviceHash,
  sinceSec,
  billingStartTs,
  boundHash = '',
  excludedSet = new Set(),
  convOwners = {},
  nowMs = Date.now(),
}) {
  const bucketMap = new Map();
  const effectiveSinceMs = Math.max(Number(sinceSec || 0), Number(billingStartTs || 0)) * 1000;
  const boundH12 = boundHash ? boundHash.slice(0, 12) : '';
  const stepResolver = typeof resolveStepModel === 'function' ? resolveStepModel : createStepModelResolver();

  let entries = [];
  const byCid = new Map();
  if (includeExternalDeepStats !== false) {
    try {
      const agg = collectUsageEntriesToAggregate(new Set(), endpoint);
      if (Array.isArray(agg)) {
        for (const item of agg) {
          const k = String(item?.rawCascadeId || item?.cascadeId || '').toLowerCase();
          if (k) byCid.set(k, item);
          else entries.push(item);
        }
      }
    } catch {}
  }
  if (includeCliDiskDataset) {
    try {
      const cliDs = loadCliUsageDataset({ range: '30d', maxLiveDbScans: 256, nowMs });
      if (Array.isArray(cliDs?.entries)) {
        for (const item of cliDs.entries) {
          const k = String(item?.rawCascadeId || item?.cascadeId || '').toLowerCase();
          const prev = k ? byCid.get(k) : null;
          const eSteps = Array.isArray(item?.steps) ? item.steps : [];
          if (prev && (prev.steps?.length || 0) >= eSteps.length) continue;
          if (k) byCid.set(k, item);
          else entries.push(item);
        }
      }
    } catch {}
  }
  if (cacheStore && typeof cacheStore.listCachedTrajectoryEntries === 'function') {
    for (const [cid, e] of cacheStore.listCachedTrajectoryEntries({ shared: true })) {
      const k = String(cid || '').toLowerCase();
      const prev = k ? byCid.get(k) : null;
      const eSteps = Array.isArray(e?.steps) ? e.steps : [];
      if (prev && (prev.steps?.length || 0) >= eSteps.length) continue;
      const wrapped = {
        cascadeId: k,
        rawCascadeId: k,
        accountName: e?.accountName || e?.accountEmail || e?.email || prev?.accountName || '',
        steps: eSteps,
      };
      if (k) byCid.set(k, wrapped);
      else entries.push(wrapped);
    }
  }
  if (byCid.size > 0) entries = [...byCid.values(), ...entries];

  for (let eIdx = 0; eIdx < entries.length; eIdx++) {
    const entry = entries[eIdx];
    if (!entry) continue;
    const cidKey = String(entry.rawCascadeId || entry.cascadeId || '').toLowerCase();
    const entryOwner = normalizeUsageOwnerAccount(entry.accountName || entry.accountEmail || entry.email);
    const hasExplicitEntryEmail = Boolean(boundHash && entryOwner && entryOwner.includes('@'));
    if (hasExplicitEntryEmail && sha256(entryOwner) !== boundHash) continue;

    const ownerInfo = cidKey ? convOwners[cidKey] : null;
    if (!hasExplicitEntryEmail && boundH12 && ownerInfo?.h12 && ownerInfo.h12 !== boundH12) continue;

    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    for (let sIdx = 0; sIdx < steps.length; sIdx++) {
      const st = steps[sIdx];
      if (!st || typeof st !== 'object' || st.isFailedAttemptStep) continue;
      const nextSt = steps[sIdx + 1] || null;
      const qMs = resolveStepQuotaBillingMs(st, nextSt, nowMs);
      const effectiveMs = qMs > 0 ? qMs : Number(st.createdAtMs || 0);
      if (!effectiveMs || effectiveMs < effectiveSinceMs || effectiveMs > nowMs + 300_000) continue;

      const stepOwner = normalizeUsageOwnerAccount(st.accountName || st.accountEmail || st.email) || entryOwner;
      const hasExplicitStepEmail = Boolean(boundHash && stepOwner && stepOwner.includes('@'));
      const tsBucket = Math.floor(Math.floor(effectiveMs / 1000) / 300) * 300;
      if (hasExplicitStepEmail) {
        if (sha256(stepOwner) !== boundHash) continue;
      } else if (!hasExplicitEntryEmail && excludedSet.has(tsBucket)) {
        continue;
      }

      const mInfo = stepResolver(st) || {};
      const chInfo = classifyModelBillingChannel({
        rawModelKey: String(st.modelKey || st.model || ''),
        modelId: String(mInfo.modelId || ''),
        responseModel: String(st.responseModel || ''),
        displayLabel: String(mInfo.label || ''),
        apiProvider: String(st.apiProvider || ''),
        stepBillingChannel: String(st.billingChannel || ''),
        dynEntry: mInfo.dynEntry || null,
        runtimeBillingMode: modelInputs?.runtimeBillingMode || '',
        hasOfficialSubscriptionBuckets: modelInputs?.hasOfficialSubscriptionBuckets !== false,
      });
      // 严格只统计消耗家庭组共享配额池的官方订阅请求，自动剔除个人 BYOK API Key / Vertex ADC
      if (chInfo.billingChannel !== 'official') continue;

      const inT = Math.max(0, Math.floor(Number(st.inputTokens || 0)));
      const outT = Math.max(0, Math.floor(Number(st.outputTokens || 0)));
      const thT = Math.max(0, Math.floor(Number(st.thinkingTokens ?? st.thinkingOutputTokens ?? 0)));
      const caT = Math.max(0, Math.floor(Number(st.cacheReadTokens || 0)));
      if (inT + outT + thT + caT === 0) continue;

      const cleanModel = resolveCanonicalModelSlug(st, mInfo).replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 64) || 'unknown';
      const tier = resolve4Tier(st, cleanModel, mInfo.label || '');
      const key = `${tsBucket}|${cleanModel}|${tier}`;
      const prev = bucketMap.get(key) || {
        device_hash: deviceHash,
        ts_bucket: tsBucket,
        model: cleanModel,
        thinking_tier: tier,
        tier_source: 'explicit',
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        request_count: 0,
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

export function diffBucketsAgainstDigestCache(allBuckets, prevDigests = {}, { forceAll = false, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const minKeepTs = nowSec - 35 * 86400;
  const base = !forceAll && prevDigests && typeof prevDigests === 'object' ? prevDigests : {};
  const nextDigests = {};
  for (const [k, v] of Object.entries(base)) {
    const ts = Number(String(k).split('|')[0] || 0);
    if (ts >= minKeepTs && typeof v === 'string') nextDigests[k] = v;
  }
  const toUpload = [];
  const pendingDigests = {};
  for (const b of allBuckets) {
    const k = `${b.ts_bucket}|${b.model}|${b.thinking_tier}`;
    const sig = `${b.input_tokens}|${b.output_tokens}|${b.thinking_tokens}|${b.cache_read_tokens}|${b.request_count}`;
    if (forceAll || base[k] !== sig) {
      toUpload.push(b);
      pendingDigests[k] = sig;
    }
  }
  return { toUpload, nextDigests, pendingDigests };
}
