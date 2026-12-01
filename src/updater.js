// Updates from the GitHub releases of github.com/justincellona/HomeChat.
//  - Windows (installed version): electron-updater downloads the new installer in the background,
//    then the app offers "Restart to update", which installs it silently and reopens HomeChat.
//  - Mac (the app in Applications): the new DMG downloads in the background too, then "Restart to
//    update" swaps in the new app (see macupdate.js).
//  - The Windows portable .exe, or a Mac copy that can't be replaced, only offer a Download button.
const { app, shell } = require('electron');
const macupdate = require('./macupdate');
const { EventEmitter } = require('events');

const OWNER = 'justincellona';
const REPO = 'HomeChat';
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

function newer(a, b) { // is version a newer than b?
  const pa = String(a).replace(/^v/, '').split('.').map(Number);
  const pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

class Updater extends EventEmitter {
  constructor() {
    super();
    // status: idle | checking | latest | downloading | ready | available | error
    this.state = { status: 'idle', version: null, percent: 0, manual: false };
    this.current = process.env.HOMECHAT_FAKE_VERSION || app.getVersion(); // dev: pretend to be older
    this.selfInstall = process.platform === 'win32' && app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR;
    this.macSelf = macupdate.canSelfUpdate();
    this.downloadUrl = null;
    this.au = null;
    this.staged = null; // Mac: the new app, ready to swap in
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('change', this.state);
  }

  start() {
    if (this.selfInstall) {
      const { autoUpdater } = require('electron-updater');
      this.au = autoUpdater;
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true; // if they never click Restart, it installs on the next quit
      autoUpdater.on('update-available', (i) => this._set({ status: 'downloading', version: i.version, percent: 0 }));
      autoUpdater.on('download-progress', (p) => this._set({ status: 'downloading', percent: Math.round(p.percent) }));
      autoUpdater.on('update-downloaded', (i) => this._set({ status: 'ready', version: i.version }));
      autoUpdater.on('update-not-available', () => this._set({ status: 'latest' }));
      autoUpdater.on('error', (e) => { console.error('[homechat] update failed:', e?.message || e); this._set({ status: 'error' }); });
    }
    setTimeout(() => this.check(false), 15000);
    setInterval(() => this.check(false), CHECK_EVERY_MS);
  }

  async check(manual) {
    if (['checking', 'downloading', 'ready'].includes(this.state.status)) {
      if (manual) this._set({ manual: true });
      return;
    }
    this._set({ status: 'checking', manual });
    if (this.au) {
      try { await this.au.checkForUpdates(); } catch { /* reported through the 'error' event */ }
      return;
    }
    try {
      const res = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'HomeChat' },
      });
      if (!res.ok) throw new Error('GitHub said ' + res.status);
      const rel = await res.json();
      const version = String(rel.tag_name || '').replace(/^v/, '');
      if (!newer(version, this.current)) return this._set({ status: 'latest' });
      const want = process.platform === 'darwin' ? /\.dmg$/i : /portable\.exe$/i;
      const asset = (rel.assets || []).find((a) => want.test(a.name));
      this.downloadUrl = asset?.browser_download_url || rel.html_url;
      if (this.macSelf && asset) return this._macDownload(asset.browser_download_url, version);
      this._set({ status: 'available', version });
    } catch (e) {
      console.error('[homechat] update check failed:', e.message);
      this._set({ status: 'error' });
    }
  }

  async _macDownload(url, version) {
    try {
      this._set({ status: 'downloading', version, percent: 0 });
      const dl = await macupdate.download(url, (percent) => this._set({ percent }));
      this.staged = await macupdate.prepare(dl);
      this._set({ status: 'ready', version });
    } catch (e) {
      console.error('[homechat] Mac update failed:', e.message);
      this._set({ status: 'available', version }); // fall back to the Download button
    }
  }

  // "Restart to update", or "Download" when this copy can't update itself.
  act() {
    if (this.state.status === 'ready' && this.au) this.au.quitAndInstall(true, true);
    else if (this.state.status === 'ready' && this.staged) { macupdate.installOnQuit(this.staged); app.quit(); }
    else if (this.state.status === 'available' && this.downloadUrl) shell.openExternal(this.downloadUrl);
  }

  dismiss() { this._set({ manual: false }); }
}

module.exports = { Updater, newer };
