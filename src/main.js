const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, Notification, session, systemPreferences, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { CameraWatcher } = require('./camera');
const { Link } = require('./link');
const { dotPng } = require('./dot');

// Let WebRTC use plain LAN IPs (Chromium hides them behind .local names by default, which can fail on Windows).
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

// Allow running two copies on one machine for testing: WALKIE_PROFILE=b npm start
if (process.env.WALKIE_PROFILE) app.setPath('userData', app.getPath('userData') + '-' + process.env.WALKIE_PROFILE);

if (!app.requestSingleInstanceLock()) app.quit();

// ---------- settings ----------
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings;
let firstRun = false;
function loadSettings() {
  try { settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { settings = {}; firstRun = true; }
  settings.id ||= crypto.randomUUID();
  settings.name ||= (os.userInfo().username || 'Me').replace(/^./, (c) => c.toUpperCase());
  settings.channel ||= 'home';
  settings.peerHost ??= '';
  settings.dnd ??= false;
  settings.alwaysOnTop ??= false;
  saveSettings();
}
function saveSettings() {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

// ---------- state ----------
const camera = new CameraWatcher(app);
const link = new Link(() => settings);
let peer = { online: false, name: '', status: 'offline' };
let win, tray;
let notifyWhenFree = false;
let quitting = false;

function myStatus() { return settings.dnd || camera.inUse ? 'meeting' : 'free'; }

function state() {
  return {
    me: { name: settings.name, status: myStatus(), camera: camera.inUse, dnd: settings.dnd },
    peer,
    settings: { name: settings.name, channel: settings.channel, peerHost: settings.peerHost, alwaysOnTop: settings.alwaysOnTop },
    addresses: link.myAddresses(),
    notifyWhenFree,
    platform: process.platform,
    firstRun,
  };
}

function pushState() {
  if (win && !win.isDestroyed()) win.webContents.send('state', state());
  updateTray();
}

function announce() {
  link.send({ t: 'status', name: settings.name, status: myStatus() });
}

// ---------- tray (menu bar dot shows the OTHER person's status) ----------
const COLORS = { free: [52, 199, 89], meeting: [255, 69, 58], offline: [142, 142, 147] };
function trayIcon(status) {
  const img = nativeImage.createEmpty();
  img.addRepresentation({ scaleFactor: 1, width: 16, height: 16, buffer: dotPng(16, COLORS[status], status === 'offline') });
  img.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: dotPng(32, COLORS[status], status === 'offline') });
  return img;
}
function updateTray() {
  if (!tray) return;
  const who = peer.name || 'Partner';
  const label = !peer.online ? `${who}: offline` : peer.status === 'meeting' ? `${who}: in a meeting` : `${who}: free`;
  tray.setImage(trayIcon(peer.online ? peer.status : 'offline'));
  tray.setToolTip(`Walkie — ${label}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label, enabled: false },
    { label: `You: ${myStatus() === 'meeting' ? 'in a meeting' : 'free'}`, enabled: false },
    { type: 'separator' },
    { label: 'Do not disturb', type: 'checkbox', checked: settings.dnd, click: (i) => setDnd(i.checked) },
    { label: 'Open Walkie', click: showWindow },
    { type: 'separator' },
    { label: 'Quit Walkie', click: () => { quitting = true; app.quit(); } },
  ]));
}

function setDnd(v) {
  settings.dnd = v; saveSettings(); announce(); pushState();
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 340, height: 540, minWidth: 300, minHeight: 480,
    resizable: true, autoHideMenuBar: true, title: 'Walkie',
    backgroundColor: '#16181d', alwaysOnTop: settings.alwaysOnTop,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  // Closing the window just hides it — the app keeps running in the menu bar / tray.
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
}

app.on('second-instance', showWindow);
app.on('activate', showWindow);
app.on('before-quit', () => { quitting = true; camera.stop(); });

app.whenReady().then(async () => {
  loadSettings();

  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media' || perm === 'notifications'));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'media' || perm === 'notifications');
  if (process.platform === 'darwin') {
    systemPreferences.askForMediaAccess('microphone').catch(() => {}); // don't block startup on the prompt
  }
  // Start automatically at login once installed (on Mac: only when it lives in /Applications).
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: process.platform !== 'darwin' || app.isInApplicationsFolder() });

  tray = new Tray(trayIcon('offline'));
  tray.on('click', () => { if (process.platform === 'win32') showWindow(); });
  createWindow();

  camera.on('change', () => { announce(); pushState(); });
  camera.start();

  link.on('connected', ({ iAmOfferer }) => {
    console.log('[walkie] connected to peer, offerer =', iAmOfferer);
    peer = { ...peer, online: true };
    announce();
    pushState();
    win.webContents.send('peer-connected', { iAmOfferer });
  });
  link.on('disconnected', () => {
    peer = { ...peer, online: false, status: 'offline' };
    pushState();
    win.webContents.send('peer-disconnected');
  });
  link.on('message', (m) => {
    if (m.t === 'status') {
      console.log('[walkie] peer status', m.name, m.status);
      const was = peer.status;
      peer = { online: true, name: String(m.name || '').slice(0, 40), status: m.status === 'meeting' ? 'meeting' : 'free' };
      if (notifyWhenFree && was === 'meeting' && peer.status === 'free') {
        notifyWhenFree = false;
        new Notification({ title: `${peer.name} is free`, body: 'Their meeting just ended — go ahead and buzz them.' }).show();
      }
      pushState();
    } else if (m.t === 'signal') {
      win.webContents.send('signal', m.data);
    } else if (m.t === 'talk') {
      // Never play into a meeting, even if the sender's view of us was a second out of date.
      const allowed = myStatus() !== 'meeting';
      win.webContents.send('talk', { on: !!m.on, allowed });
      if (m.on && allowed) {
        if (!win.isVisible() || win.isMinimized()) win.showInactive();
        if (process.platform === 'darwin') app.dock?.bounce('informational');
        else win.flashFrame(true);
      }
    }
  });
  link.start();
  pushState();
});

// ---------- IPC from the window ----------
ipcMain.handle('get-state', () => state());
ipcMain.on('signal', (_e, data) => link.send({ t: 'signal', data }));
ipcMain.on('talk', (_e, on) => link.send({ t: 'talk', on: !!on }));
ipcMain.on('set-dnd', (_e, v) => setDnd(!!v));
ipcMain.on('notify-when-free', (_e, v) => { notifyWhenFree = !!v; pushState(); });
ipcMain.on('save-settings', (_e, s) => {
  const channelChanged = s.channel && s.channel !== settings.channel;
  settings.name = String(s.name || settings.name).trim().slice(0, 40) || settings.name;
  settings.channel = String(s.channel || settings.channel).trim().slice(0, 40) || settings.channel;
  settings.peerHost = String(s.peerHost || '').trim();
  settings.alwaysOnTop = !!s.alwaysOnTop;
  win.setAlwaysOnTop(settings.alwaysOnTop);
  saveSettings();
  if (channelChanged && link.conn) link.conn.ws.close();
  announce();
  pushState();
});
ipcMain.on('stop-flash', () => win.flashFrame(false));

// Dev only: WALKIE_SNAP=/path/to.png saves a screenshot of the window a few seconds after launch.
if (process.env.WALKIE_SNAP) app.whenReady().then(() => setTimeout(async () => {
  const img = await win.webContents.capturePage();
  fs.writeFileSync(process.env.WALKIE_SNAP, img.toPNG());
}, 7000));
