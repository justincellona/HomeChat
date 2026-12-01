// The global hold-to-talk key: works while HomeChat is in the background.
// Electron's own globalShortcut only reports key presses, not releases, so this uses uiohook-napi,
// which watches every key down/up. On the Mac that needs Accessibility permission; we check for it
// first (starting the hook without it fails) and keep checking until it's granted.
const { systemPreferences } = require('electron');
const { EventEmitter } = require('events');

const KEYS = {
  darwin: [
    { id: 'AltRight', label: 'Right Option ⌥' },
    { id: 'MetaRight', label: 'Right Command ⌘' },
    { id: 'CtrlRight', label: 'Right Control' },
  ],
  other: [
    { id: 'CtrlRight', label: 'Right Ctrl' },
    { id: 'AltRight', label: 'Right Alt' },
  ],
};
const keyChoices = () => KEYS[process.platform === 'darwin' ? 'darwin' : 'other'];
const defaultKey = () => keyChoices()[0].id;

class TalkKey extends EventEmitter {
  constructor() {
    super();
    this.key = 'off';
    this.status = 'off'; // off | on | needs-permission | error
    this.held = false;
    this.hook = null;
    this.running = false;
    this.permTimer = null;
  }

  info() {
    const choice = keyChoices().find((k) => k.id === this.key);
    return { key: this.key, label: choice ? choice.label : '', status: this.status, choices: keyChoices() };
  }

  _status(s) {
    if (s !== this.status) { this.status = s; this.emit('change'); }
  }

  setKey(key) {
    this.key = key === 'off' || keyChoices().some((k) => k.id === key) ? key : defaultKey();
    this._release();
    if (this.key === 'off') { this._stopHook(); this._status('off'); }
    else this._startWhenAllowed();
    this.emit('change');
  }

  // Mac: shows the system's "allow Accessibility" prompt and adds HomeChat to the list.
  askPermission() {
    if (process.platform === 'darwin') systemPreferences.isTrustedAccessibilityClient(true);
  }

  _allowed() {
    return process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false);
  }

  _startWhenAllowed() {
    clearInterval(this.permTimer);
    if (this._allowed()) return this._startHook();
    this._status('needs-permission');
    this.permTimer = setInterval(() => {
      if (this.key === 'off') return clearInterval(this.permTimer);
      if (this._allowed()) { clearInterval(this.permTimer); this._startHook(); }
    }, 3000);
  }

  _startHook() {
    try {
      if (!this.hook) {
        const { uIOhook, UiohookKey } = require('uiohook-napi');
        this.hook = uIOhook;
        this.codes = UiohookKey;
        uIOhook.on('keydown', (e) => {
          if (this.key === 'off' || e.keycode !== this.codes[this.key]) return;
          if (!this.held) { this.held = true; this.emit('down'); } // ignore key-repeat
        });
        uIOhook.on('keyup', (e) => {
          if (e.keycode === this.codes[this.key]) this._release();
        });
      }
      if (!this.running) { this.hook.start(); this.running = true; }
      this._status('on');
    } catch (e) {
      console.error('[homechat] talk key failed:', e.message);
      this._status('error');
    }
  }

  _release() {
    if (this.held) { this.held = false; this.emit('up'); }
  }

  _stopHook() {
    clearInterval(this.permTimer);
    if (this.running) { try { this.hook.stop(); } catch {} this.running = false; }
  }

  stop() { this._release(); this._stopHook(); }
}

module.exports = { TalkKey, defaultKey };
