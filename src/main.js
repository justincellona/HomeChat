const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, Notification, session, systemPreferences, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const { CameraWatcher } = require('./camera');
const { Link } = require('./link');
const { dotPng } = require('./dot');
const { Messages } = require('./messages');
const { Updater } = require('./updater');

// Let WebRTC use plain LAN IPs (Chromium hides them behind .local names by default, which can fail on Windows).
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

// Allow running two copies on one machine for testing: HOMECHAT_PROFILE=b npm start
// Dev only: a fake microphone (beeps) so recording can be tested without a real mic.
if (process.env.HOMECHAT_FAKE_MIC) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
}
if (process.env.HOMECHAT_PROFILE) app.setPath('userData', app.getPath('userData') + '-' + process.env.HOMECHAT_PROFILE);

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
let updater; // created once the app is ready
let peer = { online: false, name: '', status: 'offline' };
let win, tray;
let notifyWhenFree = false;
let msgs; // voice messages (created once the app's data folder is known)
let lastMyStatus = null;
let quitting = false;
let localNetworkBlocked = false;

function myStatus() { return settings.dnd || camera.inUse ? 'meeting' : 'free'; }

function state() {
  return {
    me: { name: settings.name, status: myStatus(), camera: camera.inUse, busyWhy: camera.why, dnd: settings.dnd },
    peer,
    offerer: link.connected ? settings.id < link.conn.peerId : null,
    settings: { name: settings.name, channel: settings.channel, peerHost: settings.peerHost, alwaysOnTop: settings.alwaysOnTop },
    addresses: link.myAddresses(),
    notifyWhenFree,
    peerKnown: !!settings.lastPeerName,
    lastPeerName: settings.lastPeerName || '',
    messages: msgs ? msgs.list() : [],
    outboxCount: msgs ? msgs.outbox.length : 0,
    platform: process.platform,
    localNetworkBlocked,
    firstRun,
    version: app.getVersion(),
    update: updater ? updater.state : null,
  };
}

function pushState() {
  checkMyStatusChange();
  if (win && !win.isDestroyed()) win.webContents.send('state', state());
  updateTray();
  const unheard = msgs ? msgs.unheard.length : 0;
  app.setBadgeCount?.(unheard);
}

// When OUR meeting ends and messages are waiting, tell us.
function checkMyStatusChange() {
  const now = myStatus();
  if (lastMyStatus === 'meeting' && now === 'free' && msgs && msgs.unheard.length) {
    const n = msgs.unheard.length;
    const who = msgs.unheard[0].from || settings.lastPeerName || 'Your partner';
    notify(`${n} voice message${n > 1 ? 's' : ''} from ${who}`, 'Left while you were in your meeting. Open HomeChat to listen.');
    win?.webContents.send('vm-waiting');
  }
  lastMyStatus = now;
}

function notify(title, body) {
  const n = new Notification({ title, body });
  n.on('click', showWindow);
  n.show();
  if (win && (!win.isVisible() || win.isMinimized())) win.showInactive();
  if (process.platform === 'darwin') app.dock?.bounce('informational');
  else win?.flashFrame(true);
}

// macOS can block an app from the home network (Privacy & Security → Local Network). Connections coming in from
// the other computer still work then, so the two apps see each other but the audio link never connects.
// Spot it by trying to reach the other computer: a blocked app gets "host unreachable" straight away.
function checkLocalNetwork() {
  const host = String(link.conn?.host || link.lastPeerHost || '').replace(/^::ffff:/, '');
  if (process.platform !== 'darwin' || !host) return;
  const s = net.connect(47810, host);
  let finished = false;
  const done = (blocked) => {
    if (finished) return;
    finished = true;
    s.destroy();
    if (blocked !== localNetworkBlocked) { localNetworkBlocked = blocked; pushState(); }
  };
  s.setTimeout(3000, () => done(false));
  s.on('connect', () => done(false));
  s.on('error', (e) => done(e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH'));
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
  tray.setToolTip(`HomeChat — ${label}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label, enabled: false },
    { label: `You: ${myStatus() === 'meeting' ? 'in a meeting' : 'free'}`, enabled: false },
    ...(msgs && msgs.unheard.length ? [{ label: `🎙 ${msgs.unheard.length} new voice message${msgs.unheard.length > 1 ? 's' : ''}`, click: showWindow }] : []),
    { type: 'separator' },
    { label: 'Busy', type: 'checkbox', checked: settings.dnd || camera.inUse, enabled: !camera.inUse, click: (i) => setDnd(i.checked) },
    { label: 'Open HomeChat', click: showWindow },
    updateMenuItem(),
    { type: 'separator' },
    { label: 'Quit HomeChat', click: () => { quitting = true; app.quit(); } },
  ]));
}

function updateMenuItem() {
  const u = updater?.state || {};
  if (u.status === 'ready') return { label: `Restart to Update to ${u.version}`, click: () => { quitting = true; updater.act(); } };
  if (u.status === 'available') return { label: `Download HomeChat ${u.version}…`, click: () => updater.act() };
  if (u.status === 'downloading') return { label: `Downloading HomeChat ${u.version}…`, enabled: false };
  return { label: 'Check for Updates…', enabled: !!updater && u.status !== 'checking', click: () => { showWindow(); updater.check(true); } };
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
    width: 310, height: 600, minWidth: 300, minHeight: 520,
    resizable: true, autoHideMenuBar: true, title: 'HomeChat',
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
  msgs = new Messages(path.join(app.getPath('userData'), 'voicemail'));
  lastMyStatus = myStatus();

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

  updater = new Updater();
  updater.on('change', pushState);
  if (app.isPackaged || process.env.HOMECHAT_FAKE_VERSION) updater.start();

  camera.on('change', () => { announce(); pushState(); });
  camera.start();

  link.on('connected', ({ iAmOfferer }) => {
    console.log('[homechat] connected to peer, offerer =', iAmOfferer);
    peer = { ...peer, online: true };
    announce();
    pushState();
    win.webContents.send('peer-connected', { iAmOfferer });
    msgs.flush((o) => link.send(o), settings.name); // deliver anything recorded while they were away
  });
  link.on('disconnected', () => {
    peer = { ...peer, online: false, status: 'offline' };
    msgs.resetInflight();
    pushState();
    win.webContents.send('peer-disconnected');
  });
  link.on('message', (m) => {
    if (m.t === 'status') {
      console.log('[homechat] peer status', m.name, m.status);
      const was = peer.status;
      peer = { online: true, name: String(m.name || '').slice(0, 40), status: m.status === 'meeting' ? 'meeting' : 'free' };
      if (peer.name && settings.lastPeerName !== peer.name) { settings.lastPeerName = peer.name; saveSettings(); }
      if (notifyWhenFree && was === 'meeting' && peer.status === 'free') {
        notifyWhenFree = false;
        new Notification({ title: `${peer.name} is free`, body: 'Their meeting just ended — go ahead and buzz them.' }).show();
      }
      pushState();
    } else if (m.t === 'vm') {
      const isNew = msgs.receive(m);
      link.send({ t: 'vm-ack', id: m.id }); // ack duplicates too, so the sender stops re-sending
      if (isNew) {
        // In a meeting: stay quiet (badge only). We'll be told when the meeting ends.
        if (myStatus() !== 'meeting') {
          notify(`New voice message from ${m.from || peer.name || 'your partner'}`, 'Open HomeChat to listen.');
          win.webContents.send('vm-waiting');
        }
        pushState();
      }
    } else if (m.t === 'vm-ack') {
      if (msgs.ack(m.id)) { win.webContents.send('vm-delivered'); pushState(); }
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
  // Connect only once the window can receive the audio handshake.
  win.webContents.once('did-finish-load', () => link.start());
  setInterval(checkLocalNetwork, 10000);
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
ipcMain.on('open-local-network-settings', () => {
  shell.openExternal('x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_LocalNetwork');
});
ipcMain.on('update-check', () => updater?.check(true));
ipcMain.on('update-act', () => { if (updater?.state.status === 'ready') quitting = true; updater?.act(); });
ipcMain.on('update-dismiss', () => updater?.dismiss());
ipcMain.on('stop-flash', () => win.flashFrame(false));
ipcMain.handle('vm-send', (_e, { data, dur, mime }) => {
  const id = msgs.queue(Buffer.from(data), dur, mime);
  if (id && link.connected) msgs.flush((o) => link.send(o), settings.name);
  pushState();
  return !!id;
});
ipcMain.handle('vm-audio', (_e, id) => msgs.audio(id));
ipcMain.on('vm-heard', (_e, id) => { msgs.markHeard(id); pushState(); });
ipcMain.on('vm-delete', (_e, id) => { msgs.remove(id); pushState(); });

// Dev only: HOMECHAT_SNAP=/path/to.png saves a screenshot of the window a few seconds after launch.
if (process.env.HOMECHAT_SNAP) app.whenReady().then(() => setTimeout(async () => {
  const img = await win.webContents.capturePage();
  fs.writeFileSync(process.env.HOMECHAT_SNAP, img.toPNG());
}, 7000));
