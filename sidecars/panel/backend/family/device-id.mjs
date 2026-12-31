/**
 * @fileoverview 硬件级固有设备脱敏哈希（免疫 macOS/Windows 主机名随 Wi-Fi/DHCP/代理漂移）与旧哈希平滑迁移。
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

let cachedIds = null;

function readOsImmutableMachineId() {
  const plat = os.platform();
  try {
    if (plat === 'darwin') {
      const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/i.exec(out || '');
      if (m && m[1]) return m[1].trim().toLowerCase();
    } else if (plat === 'win32') {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const regExe = path.join(sysRoot, 'System32', 'reg.exe');
      const out = execFileSync(
        fs.existsSync(regExe) ? regExe : 'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const m = /MachineGuid\s+REG_SZ\s+([A-Za-z0-9-]+)/i.exec(out || '');
      if (m && m[1]) return m[1].trim().toLowerCase();
    } else {
      for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        if (fs.existsSync(p)) {
          const id = fs.readFileSync(p, 'utf8').trim().toLowerCase();
          if (id.length >= 16) return id;
        }
      }
    }
  } catch {
    // 无权限或受限沙箱环境静默回退持久化文件 ID
  }
  return '';
}

export function computeLegacyHostnameHash() {
  let user = 'user';
  try { user = os.userInfo().username || 'user'; } catch {}
  return sha256(`${os.platform()}-${os.arch()}-${os.hostname()}-${user}`).slice(0, 12);
}

/**
 * 返回恒定不变的 12 位本机脱敏哈希 `deviceHash`，以及当前基于 hostname 的 `legacyDeviceHash`（供服务端平滑归并旧桶）。
 */
export function resolveStableDeviceHashes(primaryDir, stateFile) {
  const legacyDeviceHash = computeLegacyHostnameHash();
  if (cachedIds) {
    return { deviceHash: cachedIds.deviceHash, legacyDeviceHash };
  }

  const deviceIdFile = path.join(primaryDir, 'device-id');
  try {
    if (fs.existsSync(deviceIdFile)) {
      const saved = fs.readFileSync(deviceIdFile, 'utf8').trim().toLowerCase();
      if (/^[a-f0-9]{12}$/.test(saved)) {
        cachedIds = { deviceHash: saved };
        return { deviceHash: saved, legacyDeviceHash };
      }
    }
  } catch {}

  let user = 'user';
  try { user = os.userInfo().username || 'user'; } catch {}
  const hwUuid = readOsImmutableMachineId();
  let chosen = '';

  if (hwUuid) {
    chosen = sha256(`agy-hw-v2:${os.platform()}:${hwUuid}:${user}`).slice(0, 12);
  } else {
    try {
      const st = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
      if (st && typeof st.device_id === 'string' && /^[a-f0-9]{12}$/.test(st.device_id)) {
        chosen = st.device_id;
      }
    } catch {}
    if (!chosen) chosen = legacyDeviceHash;
  }

  try {
    fs.mkdirSync(primaryDir, { recursive: true, mode: 0o700 });
    const tmp = `${deviceIdFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${chosen}\n`, { mode: 0o600 });
    fs.renameSync(tmp, deviceIdFile);
  } catch {}

  cachedIds = { deviceHash: chosen };
  return { deviceHash: chosen, legacyDeviceHash };
}
