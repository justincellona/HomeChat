// Mac self-update, without Apple's notarization: HomeChat downloads the new DMG itself, copies the
// new app out of it, checks it's signed with the same certificate as this one, and on restart a small
// script swaps it into place and opens it. Files HomeChat writes itself aren't flagged as "downloaded
// from the internet", so macOS doesn't show its malware warning for the new version.
const { app } = require('electron');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const run = promisify(execFile);

// The running .app, e.g. /Applications/HomeChat.app
function appPath() {
  return path.resolve(process.execPath, '..', '..', '..');
}

// Updating in place needs a real .app we can replace. Not possible when macOS runs it from a temporary
// read-only copy ("App Translocation", e.g. straight from the DMG) or the folder isn't writable.
function canSelfUpdate() {
  if (process.platform !== 'darwin' || !app.isPackaged) return false;
  const p = appPath();
  if (!p.endsWith('.app') || p.includes('/AppTranslocation/') || p.startsWith('/Volumes/')) return false;
  try { fs.accessSync(path.dirname(p), fs.constants.W_OK); fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; }
}

async function download(url, onProgress) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homechat-update-'));
  const file = path.join(dir, 'HomeChat.dmg');
  const res = await fetch(url, { headers: { 'User-Agent': 'HomeChat' } });
  if (!res.ok || !res.body) throw new Error('download failed: ' + res.status);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(file);
  let got = 0, lastPct = -1;
  for await (const chunk of res.body) {
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    const pct = total ? Math.floor((got / total) * 100) : 0;
    if (pct !== lastPct) { lastPct = pct; onProgress(pct); }
  }
  await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  return { dir, file };
}

// The running app's signing requirement ("this app ID, signed with this certificate").
async function myRequirement() {
  try {
    const { stdout, stderr } = await run('codesign', ['-d', '-r-', appPath()]);
    const m = (stdout + stderr).match(/designated => (.+)/);
    return m && m[1].includes('certificate leaf') ? m[1].trim() : null;
  } catch { return null; }
}

// Copy the new app out of the DMG and check its signature. Returns the staged .app path.
async function prepare({ dir, file }) {
  const mount = path.join(dir, 'mnt');
  fs.mkdirSync(mount);
  await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, file]);
  const staged = path.join(dir, 'HomeChat.app');
  try {
    await run('ditto', [path.join(mount, 'HomeChat.app'), staged]);
  } finally {
    await run('hdiutil', ['detach', mount, '-quiet']).catch(() => run('hdiutil', ['detach', mount, '-force', '-quiet']).catch(() => {}));
  }
  await run('codesign', ['--verify', '--deep', '--strict', staged]);
  // Only accept an app signed with the same certificate as this one (skipped if this one isn't).
  const req = await myRequirement();
  if (req) await run('codesign', ['--verify', `-R=${req}`, staged]);
  fs.rmSync(file, { force: true });
  return staged;
}

// After HomeChat quits: replace the app (putting the old one back if anything fails) and open it.
function installOnQuit(staged) {
  const target = appPath();
  const script = `
    while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done
    T="$1"; S="$2"
    rm -rf "$T.old"
    if mv "$T" "$T.old" && ditto "$S" "$T"; then rm -rf "$T.old"; else rm -rf "$T"; mv "$T.old" "$T"; fi
    xattr -dr com.apple.quarantine "$T" 2>/dev/null
    if [ -n "$HOMECHAT_PROFILE" ]; then "$T/Contents/MacOS/HomeChat" >/dev/null 2>&1 & else open "$T"; fi
    rm -rf "$(dirname "$S")"
  `;
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const k of ['HOMECHAT_PROFILE', 'HOMECHAT_PORT']) if (process.env[k]) env[k] = process.env[k]; // dev test copies
  spawn('/bin/bash', ['-c', script, 'homechat-update', target, staged], { detached: true, stdio: 'ignore', env }).unref();
}

module.exports = { canSelfUpdate, download, prepare, installOnQuit };
