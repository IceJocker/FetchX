import fs from 'fs';
import path from 'path';
import { execFile as defaultExecFile } from 'child_process';

export const NATIVE_HOST_NAME = 'com.tonec.idm';

// Official IDM browser extension IDs: Chrome/Chromium and Edge builds.
export const IDM_EXTENSION_IDS = Object.freeze([
  'ngpampappnmepgilojfohadhhmbhlaek',
  'llbjbkhnmlidjebalopleeepgdfgcpec'
]);

// Browser native-messaging host registry locations (per-user HKCU).
export const NATIVE_HOST_REGISTRY_KEYS = Object.freeze([
  'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.tonec.idm',
  'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.tonec.idm',
  'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.tonec.idm'
]);

export function buildNativeHostManifest(hostBatPath) {
  return {
    name: NATIVE_HOST_NAME,
    description: 'FetchX Native Messaging Bridge for IDM Extension',
    type: 'stdio',
    path: hostBatPath,
    allowed_origins: IDM_EXTENSION_IDS.map((id) => `chrome-extension://${id}/`)
  };
}

export function parseRegistryDefaultValue(stdout) {
  const match = /REG_SZ\s+(.+?)\s*$/im.exec(String(stdout || ''));
  return match ? match[1].trim() : null;
}

function runReg(execFileImpl, args) {
  return new Promise((resolve) => {
    try {
      execFileImpl('reg.exe', args, { windowsHide: true }, (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || '') });
      });
    } catch (e) {
      resolve({ ok: false, stdout: '' });
    }
  });
}

/**
 * Keep the official IDM extension pointed at FetchX's native host.
 *
 * IDM re-registers itself whenever IDMan.exe starts, which silently takes the
 * extension back. FetchX is resident, so on startup and periodically we refresh
 * the manifest and restore the browser registry entries if they changed.
 */
export async function syncNativeHostRegistration(options = {}) {
  const {
    rootDir,
    platform = process.platform,
    execFileImpl = defaultExecFile,
    log = () => {}
  } = options;

  if (platform !== 'win32') return { supported: false, changed: false };
  if (!rootDir) throw new Error('rootDir is required');

  const nativeDir = path.join(rootDir, 'native_host');
  const hostBat = path.join(nativeDir, 'host.bat');
  const manifestPath = path.join(nativeDir, 'com.tonec.idm.json');
  if (!fs.existsSync(hostBat)) {
    return { supported: true, changed: false, skipped: true };
  }

  const manifestJson = `${JSON.stringify(buildNativeHostManifest(hostBat), null, 4)}\n`;
  let manifestChanged = false;
  try {
    let current = null;
    try {
      current = fs.readFileSync(manifestPath, 'utf8');
    } catch (e) {
      // Missing manifest gets created below.
    }
    if (current !== manifestJson) {
      fs.writeFileSync(manifestPath, manifestJson, 'utf8');
      manifestChanged = true;
    }
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    log(`Native host manifest update failed: ${message}`);
    return { supported: true, changed: false, error: message };
  }

  const changedKeys = [];
  const errors = [];
  for (const key of NATIVE_HOST_REGISTRY_KEYS) {
    const query = await runReg(execFileImpl, ['query', key, '/ve']);
    const current = query.ok ? parseRegistryDefaultValue(query.stdout) : null;
    if (current && current.toLowerCase() === manifestPath.toLowerCase()) continue;

    const add = await runReg(execFileImpl, ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f']);
    if (add.ok) changedKeys.push(key);
    else errors.push(key);
  }

  if (manifestChanged || changedKeys.length) {
    log(`Native messaging bridge registered (${changedKeys.length} browser key(s) restored, manifest ${manifestChanged ? 'updated' : 'ok'}).`);
  }
  if (errors.length) {
    log(`Native host registry update failed for ${errors.length} browser key(s).`);
  }
  return {
    supported: true,
    changed: manifestChanged || changedKeys.length > 0,
    manifestChanged,
    manifestPath,
    changedKeys,
    errors
  };
}
