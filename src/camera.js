// Detects whether ANY app is using a webcam right now.
//  - macOS: a tiny Swift helper (native/camwatch) asks CoreMediaIO if any camera "is running somewhere".
//  - Windows: reads the privacy "last used" registry entries Windows keeps for every app that uses the camera.
//    An entry with a start time but a stop time of 0 means that app has the camera open right now.
const { spawn, execFile } = require('child_process');
const path = require('path');
const { EventEmitter } = require('events');

class CameraWatcher extends EventEmitter {
  constructor(app) {
    super();
    this.app = app;
    this.inUse = false;
    this.timer = null;
    this.proc = null;
  }

  _set(v) {
    if (v !== this.inUse) {
      this.inUse = v;
      this.emit('change', v);
    }
  }

  start() {
    if (process.platform === 'darwin') this._startMac();
    else if (process.platform === 'win32') this._startWin();
  }

  stop() {
    if (this.proc) this.proc.kill();
    if (this.timer) clearInterval(this.timer);
  }

  _startMac() {
    const bin = this.app.isPackaged
      ? path.join(process.resourcesPath, 'camwatch')
      : path.join(__dirname, '..', 'native', 'camwatch');
    const run = () => {
      this.proc = spawn(bin, [], { stdio: ['ignore', 'pipe', 'ignore'] });
      let buf = '';
      this.proc.stdout.on('data', (d) => {
        buf += d.toString();
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const l of lines) if (l.trim()) this._set(l.trim() === '1');
      });
      this.proc.on('exit', () => setTimeout(run, 3000)); // restart if it ever dies
      this.proc.on('error', (e) => console.error('camwatch failed:', e.message));
    };
    run();
  }

  _startWin() {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\webcam';
    const poll = () => {
      execFile('reg', ['query', key, '/s'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
        if (err) return;
        // Group values by registry key; an app is using the camera if Start > 0 and Stop == 0.
        let start = null;
        let stop = null;
        let inUse = false;
        const check = () => {
          if (start !== null && stop !== null && start > 0n && stop === 0n) inUse = true;
          start = stop = null;
        };
        for (const raw of out.split(/\r?\n/)) {
          const line = raw.trim();
          if (line.startsWith('HKEY_')) { check(); continue; }
          const m = line.match(/^(LastUsedTimeStart|LastUsedTimeStop)\s+REG_QWORD\s+0x([0-9a-f]+)/i);
          if (!m) continue;
          const val = BigInt('0x' + m[2]);
          if (m[1] === 'LastUsedTimeStart') start = val;
          else stop = val;
        }
        check();
        this._set(inUse);
      });
    };
    poll();
    this.timer = setInterval(poll, 2000);
  }
}

module.exports = { CameraWatcher };
