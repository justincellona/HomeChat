// Finds the other HomeChat on the home network and keeps one WebSocket open to it.
//  - Discovery: every 2s each app shouts a small UDP broadcast "I'm here" on the LAN.
//  - Connection: the app with the smaller id dials the other (or anyone can dial a manually entered address).
//  - If two connections ever exist at once, both sides keep the one dialed by the smaller id.
const dgram = require('dgram');
const os = require('os');
const { EventEmitter } = require('events');
const { WebSocketServer, WebSocket } = require('ws');

const WS_PORT = Number(process.env.HOMECHAT_PORT) || 47810;
const UDP_PORT = 47811;

function broadcastAddrs() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((b, i) => (b | (~mask[i] & 255))).join('.'));
    }
  }
  return [...out];
}

class Link extends EventEmitter {
  constructor(getSettings) {
    super();
    this.getSettings = getSettings;
    this.conn = null; // { ws, peerId, outgoing }
    this.dialing = new Set();
    this.lastPeerHost = null;
  }

  get me() { return this.getSettings(); }
  get connected() { return !!(this.conn && this.conn.ws.readyState === WebSocket.OPEN && this.conn.peerId); }

  start() {
    this.wss = new WebSocketServer({ port: WS_PORT });
    this.wss.on('connection', (ws, req) => this._adopt(ws, false, req.socket.remoteAddress));
    this.wss.on('error', (e) => console.error('ws server:', e.message));

    this.udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.udp.on('message', (buf, rinfo) => this._onBeacon(buf, rinfo));
    this.udp.on('error', (e) => console.error('udp:', e.message));
    this.udp.bind(UDP_PORT, () => {
      this.udp.setBroadcast(true);
      this._beacon();
      this.beaconTimer = setInterval(() => this._beacon(), 2000);
    });

    // Fallback for networks that block broadcast: dial a manually entered address.
    this.manualTimer = setInterval(() => {
      const host = (this.me.peerHost || '').trim();
      if (host && !this.connected) this._dial(host);
    }, 4000);

    this.pingTimer = setInterval(() => {
      const c = this.conn;
      if (!c) return;
      if (Date.now() - c.lastSeen > 12000) return c.ws.terminate();
      this.send({ t: 'ping' });
    }, 4000);
  }

  _beacon() {
    const msg = Buffer.from(JSON.stringify({ app: 'homechat', v: 1, id: this.me.id, channel: this.me.channel, port: WS_PORT }));
    for (const addr of broadcastAddrs()) this.udp.send(msg, UDP_PORT, addr, () => {});
  }

  _onBeacon(buf, rinfo) {
    let m;
    try { m = JSON.parse(buf.toString()); } catch { return; }
    if (!['homechat', 'walkie'].includes(m.app) || m.id === this.me.id || m.channel !== this.me.channel) return;
    this.lastPeerHost = rinfo.address;
    if (process.env.HOMECHAT_DEBUG) console.log('[homechat] beacon from', rinfo.address, m.port);
    if (!this.connected && this.me.id < m.id) this._dial(rinfo.address, m.port);
  }

  _dial(host, port = WS_PORT) {
    const key = `${host}:${port}`;
    if (this.dialing.has(key)) return;
    this.dialing.add(key);
    const url = host.includes(':') && !host.startsWith('[') ? `ws://[${host}]:${port}` : `ws://${host}:${port}`;
    const ws = new WebSocket(url, { handshakeTimeout: 3000 });
    const done = () => this.dialing.delete(key);
    ws.on('open', () => { done(); this._adopt(ws, true, host); });
    ws.on('error', done);
    ws.on('close', done);
  }

  _adopt(ws, outgoing, host) {
    const c = { ws, outgoing, peerId: null, host, lastSeen: Date.now() };
    ws.on('message', (data) => {
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; }
      c.lastSeen = Date.now();
      if (m.t === 'hello') return this._onHello(c, m);
      if (m.t === 'ping') return;
      if (this.conn === c) this.emit('message', m);
    });
    ws.on('close', () => {
      if (this.conn === c) {
        this.conn = null;
        this.emit('disconnected');
      }
    });
    ws.on('error', () => {});
    ws.send(JSON.stringify({ t: 'hello', id: this.me.id, channel: this.me.channel }));
  }

  _onHello(c, m) {
    if (m.channel !== this.me.channel || m.id === this.me.id) return c.ws.close();
    c.peerId = m.id;
    const dialer = (x) => (x.outgoing ? this.me.id : x.peerId);
    const winner = this.me.id < m.id ? this.me.id : m.id;
    if (this.conn && this.conn !== c && this.conn.peerId) {
      if (dialer(this.conn) === winner) return c.ws.close(); // keep existing
      const old = this.conn;
      this.conn = c;
      old.ws.close();
    } else {
      this.conn = c;
    }
    this.emit('connected', { peerId: m.id, host: c.host, iAmOfferer: this.me.id < m.id });
  }

  send(obj) {
    if (this.conn && this.conn.ws.readyState === WebSocket.OPEN) this.conn.ws.send(JSON.stringify(obj));
  }

  myAddresses() {
    const out = [];
    for (const list of Object.values(os.networkInterfaces()))
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    return out;
  }
}

module.exports = { Link };
