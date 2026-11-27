const $ = (id) => document.getElementById(id);
let S = null;            // latest state from main
let pc = null;           // WebRTC connection to partner (audio only)
let sender = null;       // our audio sender (track is null unless talking)
let micTrack = null;
let talking = false;
let pressId = 0;
let incoming = false;
let incomingAllowed = false;

// ---------- sounds (walkie-talkie chirps, generated, no files) ----------
const ac = new AudioContext();
function tone(freq, start, dur, vol = 0.12, type = 'square') {
  const o = ac.createOscillator(), g = ac.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(vol, ac.currentTime + start);
  g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + start + dur);
  o.connect(g).connect(ac.destination);
  o.start(ac.currentTime + start); o.stop(ac.currentTime + start + dur + 0.02);
}
function squelch(start, dur, vol = 0.05) {
  const len = Math.floor(ac.sampleRate * dur);
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = ac.createBufferSource(), g = ac.createGain(), f = ac.createBiquadFilter();
  f.type = 'bandpass'; f.frequency.value = 2200; g.gain.value = vol;
  src.buffer = buf; src.connect(f).connect(g).connect(ac.destination);
  src.start(ac.currentTime + start);
}
const chirpStart = () => { ac.resume(); tone(1200, 0, 0.06); tone(1800, 0.07, 0.08); };
const chirpEnd = () => { ac.resume(); tone(1500, 0, 0.09); squelch(0.09, 0.18); };

// ---------- WebRTC ----------
function resetPc() {
  if (pc) { try { pc.close(); } catch {} }
  pc = null; sender = null;
}
function newPc() {
  resetPc();
  pc = new RTCPeerConnection({ iceServers: [] }); // same LAN, no servers needed
  pc.onicecandidate = (e) => { if (e.candidate) walkie.signal({ candidate: e.candidate.toJSON() }); };
  pc.ontrack = (e) => { $('remote').srcObject = e.streams[0] || new MediaStream([e.track]); };
  pc.onconnectionstatechange = () => { console.log('[walkie] audio link', pc.connectionState); render(); };
  return pc;
}
walkie.onPeerConnected(async ({ iAmOfferer }) => {
  if (!iAmOfferer) return resetPc(); // wait for their offer
  newPc();
  const tr = pc.addTransceiver('audio', { direction: 'sendrecv' });
  sender = tr.sender;
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  walkie.signal({ sdp: pc.localDescription.toJSON() });
});
walkie.onPeerDisconnected(() => { stopTalking(); resetPc(); setIncoming(false); });
walkie.onSignal(async (d) => {
  try {
    if (d.sdp?.type === 'offer') {
      newPc();
      await pc.setRemoteDescription(d.sdp);
      const tr = pc.getTransceivers()[0];
      tr.direction = 'sendrecv';
      sender = tr.sender;
      await pc.setLocalDescription(await pc.createAnswer());
      walkie.signal({ sdp: pc.localDescription.toJSON() });
    } else if (d.sdp?.type === 'answer' && pc) {
      await pc.setRemoteDescription(d.sdp);
    } else if (d.candidate && pc) {
      await pc.addIceCandidate(d.candidate);
    }
  } catch (e) { console.error('signal error', e); }
});

const audioReady = () => pc && pc.connectionState === 'connected' && sender;

// ---------- push to talk ----------
function canTalk() {
  return S && S.peer.online && S.peer.status === 'free' && audioReady() && !incoming;
}
async function startTalking() {
  if (talking || !canTalk()) return;
  talking = true;
  const id = ++pressId;
  $('ptt').classList.add('down');
  walkie.talk(true);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (!talking || id !== pressId) { stream.getTracks().forEach((t) => t.stop()); return; } // released already
    micTrack = stream.getAudioTracks()[0];
    await sender.replaceTrack(micTrack);
    chirpStart();
    $('ptt').classList.add('live');
    render();
  } catch (e) {
    console.error(e);
    stopTalking();
    $('hint').innerHTML = '<b>Couldn\'t use your microphone.</b> Check microphone permission for Walkie in your system settings.';
  }
}
function stopTalking() {
  if (!talking) return;
  talking = false;
  $('ptt').classList.remove('down', 'live');
  walkie.talk(false);
  if (sender) sender.replaceTrack(null).catch(() => {});
  if (micTrack) { micTrack.stop(); micTrack = null; chirpEnd(); }
  render();
}

const ptt = $('ptt');
ptt.addEventListener('pointerdown', (e) => { ptt.setPointerCapture(e.pointerId); startTalking(); });
ptt.addEventListener('pointerup', stopTalking);
ptt.addEventListener('pointercancel', stopTalking);
ptt.addEventListener('lostpointercapture', stopTalking);
let spaceDown = false;
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || $('settings').open) return;
  e.preventDefault();
  if (!spaceDown) { spaceDown = true; startTalking(); }
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space') { spaceDown = false; stopTalking(); } });
window.addEventListener('blur', () => { spaceDown = false; stopTalking(); });
window.addEventListener('focus', () => walkie.stopFlash());

// ---------- incoming ----------
function setIncoming(on, allowed = true) {
  const wasAudible = incomingAllowed;
  incoming = on; incomingAllowed = on && allowed;
  $('remote').muted = !incomingAllowed;
  if (incomingAllowed && !wasAudible) chirpStart();
  if (!on && wasAudible) chirpEnd();
  render();
}
walkie.onTalk(({ on, allowed }) => {
  if (on) stopTalking();
  setIncoming(on, allowed);
});

// ---------- rendering ----------
function render() {
  if (!S) return;
  const p = S.peer, me = S.me;
  const pname = p.name || 'Partner';
  $('peerDot').className = 'dot ' + (p.online ? p.status : '');
  $('peerName').textContent = p.online ? pname : 'Waiting for partner…';
  $('peerStatus').textContent = !p.online ? 'Looking on your home network'
    : p.status === 'meeting' ? 'In a meeting' : (audioReady() ? 'Free — go ahead' : 'Free · connecting audio…');

  $('meDot').className = 'dot ' + me.status;
  $('meTxt').innerHTML = `You · ${me.status === 'meeting' ? 'In a meeting' : 'Free'} <span>${me.dnd ? '(busy on)' : me.camera ? '(camera on)' : ''}</span>`;
  $('dnd').checked = me.dnd;

  const ok = canTalk() || talking;
  ptt.disabled = !ok;
  $('pttLabel').textContent = talking ? 'TALKING…' : 'HOLD TO TALK';
  let hint = '';
  if (talking) hint = `<b>${esc(pname)}</b> can hear you. Let go to stop.`;
  else if (!p.online) hint = 'Open Walkie on the other computer. Both need to be on the same Wi‑Fi.';
  else if (p.status === 'meeting') hint = `<b>${esc(pname)}</b> is in a meeting. Talking is off until they're done.`;
  else if (!audioReady()) hint = 'Connecting…';
  else hint = 'Hold the button, or hold <kbd>space</kbd>.';
  $('hint').innerHTML = hint;

  $('incoming').classList.toggle('show', incomingAllowed);
  $('incomingWho').textContent = `${pname} is talking…`;

  const n = $('notify');
  n.style.display = p.online && p.status === 'meeting' ? 'inline-block' : 'none';
  n.classList.toggle('on', S.notifyWhenFree);
  n.textContent = S.notifyWhenFree ? "🔔 I'll tell you when they're free" : "🔔 Tell me when they're free";
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

walkie.onState((s) => {
  S = s;
  if (talking && (s.peer.status !== 'free' || !s.peer.online)) stopTalking(); // they just joined a meeting
  if (incoming && s.me.status === 'meeting') setIncoming(true, false);       // we just joined one
  render();
});
walkie.getState().then((s) => { S = s; render(); if (s.firstRun) $('settingsBtn').click(); });

$('dnd').addEventListener('change', (e) => walkie.setDnd(e.target.checked));
$('notify').addEventListener('click', () => walkie.notifyWhenFree(!S.notifyWhenFree));

// ---------- settings ----------
$('settingsBtn').addEventListener('click', () => {
  $('sName').value = S.settings.name;
  $('sChannel').value = S.settings.channel;
  $('sHost').value = S.settings.peerHost;
  $('sTop').checked = S.settings.alwaysOnTop;
  $('myIps').textContent = S.addresses.join(', ') || 'unknown';
  $('settings').showModal();
});
$('sCancel').addEventListener('click', () => $('settings').close());
$('sSave').addEventListener('click', () => {
  walkie.saveSettings({ name: $('sName').value, channel: $('sChannel').value, peerHost: $('sHost').value, alwaysOnTop: $('sTop').checked });
  $('settings').close();
});
