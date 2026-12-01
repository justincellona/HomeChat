// Voice messages left while the other person is busy (or their computer is off).
//  - outbox: messages we recorded that the other computer hasn't confirmed yet. Re-sent every time we reconnect.
//  - inbox: messages we received. Kept until deleted; "heard" once played.
// Audio is stored as files in the app's data folder; small JSON files hold the lists.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 8 * 1024 * 1024;

class Messages {
  constructor(dir) {
    this.dir = dir;
    this.audioDir = path.join(dir, 'audio');
    fs.mkdirSync(this.audioDir, { recursive: true });
    this.inbox = this._load('inbox.json');
    this.outbox = this._load('outbox.json');
    this.inflight = new Set();
  }

  _load(name) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch { return []; }
  }
  _save() {
    fs.writeFileSync(path.join(this.dir, 'inbox.json'), JSON.stringify(this.inbox, null, 1));
    fs.writeFileSync(path.join(this.dir, 'outbox.json'), JSON.stringify(this.outbox, null, 1));
  }
  _file(id) { return path.join(this.audioDir, id.replace(/[^a-f0-9-]/gi, '') + '.webm'); }

  // ----- sending side -----
  queue(buf, dur, mime) {
    if (!buf || buf.length === 0 || buf.length > MAX_BYTES) return null;
    const id = crypto.randomUUID();
    fs.writeFileSync(this._file(id), buf);
    this.outbox.push({ id, ts: Date.now(), dur: Math.round(dur * 10) / 10, mime: String(mime || 'audio/webm').slice(0, 60) });
    this._save();
    return id;
  }

  // Send everything not yet confirmed. send(obj) returns nothing; acks come back via ack().
  flush(send, fromName) {
    for (const m of this.outbox) {
      if (this.inflight.has(m.id)) continue;
      let data;
      try { data = fs.readFileSync(this._file(m.id)).toString('base64'); } catch { this.ack(m.id); continue; }
      this.inflight.add(m.id);
      send({ t: 'vm', id: m.id, ts: m.ts, dur: m.dur, mime: m.mime, from: fromName, data });
    }
  }
  resetInflight() { this.inflight.clear(); }

  // Delete a message we haven't delivered yet, so it's never sent. (One already on its way can't be
  // called back; if it arrives anyway, its confirmation is simply ignored.)
  unsend(id) {
    const i = this.outbox.findIndex((m) => m.id === id);
    if (i === -1) return false;
    this.outbox.splice(i, 1);
    this.inflight.delete(id);
    try { fs.unlinkSync(this._file(id)); } catch {}
    this._save();
    return true;
  }
  listOutbox() { return this.outbox.slice().sort((a, b) => b.ts - a.ts).map(({ id, ts, dur }) => ({ id, ts, dur })); }

  ack(id) {
    const i = this.outbox.findIndex((m) => m.id === id);
    if (i === -1) return false;
    this.outbox.splice(i, 1);
    this.inflight.delete(id);
    try { fs.unlinkSync(this._file(id)); } catch {}
    this._save();
    return true;
  }

  // ----- receiving side -----
  // Returns true if this is a new message (false for a duplicate re-send).
  receive(m) {
    if (typeof m.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(m.id)) return false;
    if (this.inbox.some((x) => x.id === m.id)) return false;
    const buf = Buffer.from(String(m.data || ''), 'base64');
    if (buf.length === 0 || buf.length > MAX_BYTES) return false;
    fs.writeFileSync(this._file(m.id), buf);
    this.inbox.push({
      id: m.id, ts: Number(m.ts) || Date.now(), dur: Number(m.dur) || 0,
      mime: String(m.mime || 'audio/webm').slice(0, 60), from: String(m.from || '').slice(0, 40), heard: false,
    });
    this._save();
    return true;
  }

  audio(id) { // a received message, or one of ours still waiting to send
    const m = this.inbox.find((x) => x.id === id) || this.outbox.find((x) => x.id === id);
    if (!m) return null;
    try { return { data: fs.readFileSync(this._file(id)), mime: m.mime }; } catch { return null; }
  }
  markHeard(id) {
    const m = this.inbox.find((x) => x.id === id);
    if (m && !m.heard) { m.heard = true; this._save(); }
  }
  remove(id) {
    const i = this.inbox.findIndex((x) => x.id === id);
    if (i === -1) return;
    this.inbox.splice(i, 1);
    try { fs.unlinkSync(this._file(id)); } catch {}
    this._save();
  }

  get unheard() { return this.inbox.filter((m) => !m.heard); }
  list() { return this.inbox.slice().sort((a, b) => b.ts - a.ts); }
}

module.exports = { Messages };
