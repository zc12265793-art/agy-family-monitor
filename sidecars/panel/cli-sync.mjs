#!/usr/bin/env node
/**
 * @fileoverview 无头 Linux / VPS 服务器纯 `agy` CLI 环境一键绑定、30 天离线账本补传与 5 分钟轻量 Cron 保活入口。
 *
 * 用法：
 *   node ~/.gemini/config/plugins/agy-family-monitor/sidecars/panel/cli-sync.mjs [--email xxx@gmail.com] [--install-cron] [--quiet]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCliUsageDataset } from './backend/cli/usage-dataset.mjs';
import { loadFamilySyncConfig, reportFamilyTelemetry } from './backend/family/reporter.mjs';
import { buildTelemetryPayload } from './backend/telemetry/service.mjs';
import { ensureLsEndpointDiscovered } from './backend/upstream/discovery.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const args = process.argv.slice(2);
const isQuiet = args.includes('--quiet');
const wantCron = args.includes('--install-cron');
const emailIdx = args.indexOf('--email');
const cliEmailArg = emailIdx >= 0 && args[emailIdx + 1] ? String(args[emailIdx + 1]).trim().toLowerCase() : '';

function log(...msgs) {
  if (!isQuiet) console.log('[agy-family-cli]', ...msgs);
}

function detectLocalCliEmailOffline() {
  if (cliEmailArg && cliEmailArg.includes('@')) return cliEmailArg;
  // 1. 从本地 CLI 会话数据集最近步骤提取 accountName
  try {
    const ds = loadCliUsageDataset({ range: '30d', maxLiveDbScans: 64 });
    const sorted = (ds?.entries || []).slice().sort((a, b) => Number(b?.lastModifiedMs || 0) - Number(a?.lastModifiedMs || 0));
    for (const e of sorted) {
      const em = String(e?.accountName || '').trim().toLowerCase();
      if (em.includes('@')) return em;
    }
  } catch {}
  // 2. 从 ~/.gemini/google_accounts.json 提取当前 active 邮箱名（仅读邮箱字符串，绝不读取任何凭证）
  try {
    const accFile = path.join(os.homedir(), '.gemini', 'google_accounts.json');
    if (fs.existsSync(accFile)) {
      const parsed = JSON.parse(fs.readFileSync(accFile, 'utf8'));
      const active = String(parsed?.active || '').trim().toLowerCase();
      if (/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(active)) return active;
    }
  } catch {}
  return '';
}

function ensureFiveMinUserCron() {
  if (os.platform() === 'win32') return false;
  try {
    let existing = '';
    try {
      existing = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) || '';
    } catch {}
    const marker = '# agy-family-monitor-cli-sync';
    const nodeBin = process.execPath;
    const cronLine = `*/5 * * * * "${nodeBin}" "${SELF_PATH}" --quiet >/dev/null 2>&1 ${marker}`;
    const filtered = existing
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.includes(marker) && !line.includes('cli-sync.mjs'));
    filtered.push(cronLine);
    execFileSync('crontab', ['-'], { input: filtered.join('\n') + '\n', encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

(async () => {
  if (wantCron) {
    const ok = ensureFiveMinUserCron();
    log(ok ? '✅ 已配置每 5 分钟后台自动同步定时任务 (crontab)' : '⚠️ 未检测到 crontab，将仅依靠 agy CLI 运行期 MCP 自动同步');
  }

  let snap = null;
  const lsAlive = await ensureLsEndpointDiscovered({ force: true }).catch(() => false);
  if (lsAlive) {
    snap = await buildTelemetryPayload('', true, { range: 'today' }).catch(() => null);
  }

  const cfg = loadFamilySyncConfig();
  const detectedEmail = String(snap?.account?.email || '').trim().toLowerCase() || detectLocalCliEmailOffline();
  if (!snap) {
    snap = { account: { email: detectedEmail } };
  } else if (!snap.account?.email && detectedEmail) {
    snap = { ...snap, account: { ...(snap.account || {}), email: detectedEmail } };
  }

  if (!detectedEmail && !cfg.bound_account_hash) {
    console.error('[agy-family-cli] ⚠️ 当前 agy CLI 未在运行且未从历史缓存识别到邮箱，请附带邮箱执行一次：\n  node "' + SELF_PATH + '" --install-cron --email 你的家庭组谷歌邮箱');
    process.exit(1);
  }

  const res = await reportFamilyTelemetry(snap, null, {
    force: !isQuiet,
    includeCliDiskDataset: true,
    allowBoundAccountFallback: !lsAlive && Boolean(cfg.bound_account_hash),
  });

  if (res.ok) {
    log(`✅ 同步成功！模式: ${res.mode}｜本次上传/更新 5 分钟桶数: ${res.accepted_buckets ?? 0}｜官方实时配额: ${res.has_official_quotas ? '已附带' : '离线账本模式'}`);
  } else {
    console.error(`[agy-family-cli] ❌ 同步未完成: ${res.error || res.mode || 'unknown'}`);
    process.exit(1);
  }
})();
