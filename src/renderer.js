const $ = (id) => document.getElementById(id);
let S = null;            // latest state from main
let pc = null;           // WebRTC connection to partner (audio only)
let sender = null;       // our audio sender (track is null unless talking)
let micTrack = null;
let talking = false;
let pressId = 0;
let incoming = false;
let incomingAllowed = false;
let recording = null;    // { recorder, stream, chunks, started, timer } while leaving a voice message
let toast = '';          // short-lived message shown in the hint area
let toastTimer = null;
const MAX_MESSAGE_SECS = 120;

// ---------- sounds (radio-style chirps, generated, no files) ----------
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
  waitingSince = Date.now();
  pc = new RTCPeerConnection({ iceServers: [] }); // same LAN, no servers needed
  pc.onicecandidate = (e) => { if (e.candidate) homechat.signal({ candidate: e.candidate.toJSON() }); };
  pc.ontrack = (e) => { $('remote').srcObject = e.streams[0] || new MediaStream([e.track]); };
  pc.onconnectionstatechange = () => { console.log('[homechat] audio link', pc.connectionState); render(); };
  return pc;
}
async function sendOffer() {
  newPc();
  const tr = pc.addTransceiver('audio', { direction: 'sendrecv' });
  sender = tr.sender;
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  homechat.signal({ sdp: pc.localDescription.toJSON() });
}
homechat.onPeerConnected(({ iAmOfferer }) => {
  waitingSince = Date.now();
  if (iAmOfferer) sendOffer();
  else resetPc(); // wait for their offer
});
homechat.onPeerDisconnected(() => { stopTalking(); resetPc(); setIncoming(false); });
homechat.onSignal(async (d) => {
  try {
    if (d.restart) {
      if (S?.offerer) sendOffer();
    } else if (d.sdp?.type === 'offer') {
      askedForOffer = false;
      newPc();
      await pc.setRemoteDescription(d.sdp);
      const tr = pc.getTransceivers()[0];
      tr.direction = 'sendrecv';
      sender = tr.sender;
      await pc.setLocalDescription(await pc.createAnswer());
      homechat.signal({ sdp: pc.localDescription.toJSON() });
    } else if (d.sdp?.type === 'answer' && pc) {
      await pc.setRemoteDescription(d.sdp);
    } else if (d.candidate && pc) {
      await pc.addIceCandidate(d.candidate);
    }
  } catch (e) { console.error('signal error', e); }
});

const audioReady = () => pc && pc.connectionState === 'connected' && sender;

// If the audio link hasn't come up within 10s (say a firewall prompt was still open on the first try), start over.
// The side that makes offers redoes it. The other side asks it to, and if no new offer comes, makes one itself.
let waitingSince = Date.now();
let askedForOffer = false;
setInterval(() => {
  if (!S?.peer.online || audioReady()) { waitingSince = Date.now(); askedForOffer = false; return; }
  if (Date.now() - waitingSince < 10000) return;
  waitingSince = Date.now();
  console.log('[homechat] audio link stuck, retrying');
  if (S.offerer || askedForOffer) sendOffer();
  else { askedForOffer = true; homechat.signal({ restart: true }); }
}, 2000);

// ---------- push to talk ----------
function canTalk() {
  return S && S.peer.online && S.peer.status === 'free' && audioReady() && !incoming;
}
async function startTalking() {
  if (talking || !canTalk()) return;
  talking = true;
  const id = ++pressId;
  $('ptt').classList.add('down');
  homechat.talk(true);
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
    $('hint').innerHTML = '<b>Couldn\'t use your microphone.</b> Check microphone permission for HomeChat in your system settings.';
  }
}
function stopTalking() {
  if (!talking) return;
  talking = false;
  $('ptt').classList.remove('down', 'live');
  homechat.talk(false);
  if (sender) sender.replaceTrack(null).catch(() => {});
  if (micTrack) { micTrack.stop(); micTrack = null; chirpEnd(); }
  render();
}

// ---------- voice messages (when they're busy or away) ----------
function showToast(html, ms = 3500) {
  toast = html; render();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast = ''; render(); }, ms);
}
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

async function startRecording() {
  if (recording) return;
  const rec = { chunks: [], started: 0, cancelled: false };
  recording = rec;
  $('ptt').classList.add('down');
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    recording = null;
    $('ptt').classList.remove('down');
    return showToast('<b>Couldn\'t use your microphone.</b> Check microphone permission for HomeChat in your system settings.', 6000);
  }
  if (rec.cancelled) { rec.stream.getTracks().forEach((t) => t.stop()); return; } // let go before the mic opened
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  rec.recorder = new MediaRecorder(rec.stream, { mimeType: mime, audioBitsPerSecond: 32000 });
  rec.recorder.ondataavailable = (e) => { if (e.data.size) rec.chunks.push(e.data); };
  rec.recorder.onstop = () => finishRecording(rec);
  rec.recorder.start(250);
  rec.started = performance.now();
  rec.timer = setInterval(() => {
    if ((performance.now() - rec.started) / 1000 >= MAX_MESSAGE_SECS) stopRecording();
    render();
  }, 250);
  chirpStart();
  $('ptt').classList.add('live');
  render();
}
function stopRecording() {
  const rec = recording;
  if (!rec) return;
  recording = null;
  $('ptt').classList.remove('down', 'live');
  if (!rec.recorder) { rec.cancelled = true; return render(); }
  clearInterval(rec.timer);
  rec.dur = (performance.now() - rec.started) / 1000;
  rec.recorder.stop();
  rec.stream.getTracks().forEach((t) => t.stop());
  render();
}
async function finishRecording(rec) {
  if (rec.dur < 0.8) return showToast('Too short — <b>hold</b> the button while you talk.');
  const blob = new Blob(rec.chunks, { type: rec.recorder.mimeType });
  const ok = await homechat.sendVoiceMessage(await blob.arrayBuffer(), rec.dur, rec.recorder.mimeType);
  chirpEnd();
  const who = esc(S.peer.name || S.lastPeerName || 'them');
  if (!ok) showToast('<b>Couldn\'t save that message.</b> Try a shorter one.');
  else if (S.peer.online) showToast(`Message sent. <b>${who}</b> will get it when their meeting ends.`);
  else showToast(`Message saved. It'll reach <b>${who}</b> when their computer is back on.`, 5000);
}
homechat.onVmWaiting(() => { ac.resume(); tone(880, 0, 0.12, 0.08, 'sine'); tone(1320, 0.14, 0.18, 0.08, 'sine'); });

// Inbox playback
const player = new Audio();
let playingId = null;
player.onended = () => { playingId = null; renderInbox(); };
async function togglePlay(id) {
  if (playingId === id) { player.pause(); playingId = null; return renderInbox(); }
  const a = await homechat.voiceMessageAudio(id);
  if (!a) return;
  if (player.src) URL.revokeObjectURL(player.src);
  player.src = URL.createObjectURL(new Blob([a.data], { type: a.mime }));
  playingId = id;
  player.play();
  homechat.markHeard(id);
  renderInbox();
}
const ICON_PLAY = '<svg viewBox="0 0 12 12"><path d="M3 1.5v9l7.5-4.5z" fill="currentColor"/></svg>';
const ICON_X = '<svg viewBox="0 0 12 12"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 12 12"><path d="M2.5 1.5h2.5v9H2.5zM7 1.5h2.5v9H7z" fill="currentColor"/></svg>';
function renderInbox() {
  const list = S?.messages || [];
  $('inbox').classList.toggle('show', list.length > 0);
  document.body.classList.toggle('has-inbox', list.length > 0);
  const unheard = list.filter((m) => !m.heard).length;
  $('inboxBadge').textContent = unheard ? `${unheard} new` : '';
  $('inboxBadge').style.display = unheard ? '' : 'none';
  $('inboxList').innerHTML = list.map((m) => {
    const when = new Date(m.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const day = new Date(m.ts).toDateString() === new Date().toDateString() ? '' : new Date(m.ts).toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ';
    return `<li class="${m.heard ? '' : 'new'} ${playingId === m.id ? 'playing' : ''}" data-id="${esc(m.id)}">
      <button class="play" data-act="play" title="Play">${playingId === m.id ? ICON_PAUSE : ICON_PLAY}</button>
      <div class="meta"><b>${esc(m.from || 'Message')}</b><small>${day}${when} · ${fmtDur(m.dur)}</small></div>
      <button class="del" data-act="del" title="Delete">${ICON_X}</button></li>`;
  }).join('');
}
$('inboxList').addEventListener('click', (e) => {
  const btn = e.target.closest('button'); if (!btn) return;
  const id = btn.closest('li').dataset.id;
  if (btn.dataset.act === 'play') togglePlay(id);
  else { if (playingId === id) { player.pause(); playingId = null; } homechat.deleteMessage(id); }
});

// ---------- the big button: live talk when they're free, voice message when they're not ----------
function buttonMode() {
  if (!S || incoming) return 'off';
  const p = S.peer;
  if (p.online && p.status === 'free') return audioReady() ? 'talk' : 'off';
  if (p.online && p.status === 'meeting') return 'message';
  if (!p.online && S.peerKnown) return 'message';
  return 'off';
}
let pressMode = null;
function press() {
  pressMode = buttonMode();
  if (pressMode === 'talk') startTalking();
  else if (pressMode === 'message') startRecording();
}
function release() {
  if (pressMode === 'talk') stopTalking();
  else if (pressMode === 'message') stopRecording();
  pressMode = null;
}

const ptt = $('ptt');
ptt.addEventListener('pointerdown', (e) => { ptt.setPointerCapture(e.pointerId); press(); });
ptt.addEventListener('pointerup', release);
ptt.addEventListener('pointercancel', release);
ptt.addEventListener('lostpointercapture', release);
let spaceDown = false;
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || $('settings').open || e.target.closest?.('button.play, button.del')) return;
  e.preventDefault();
  if (!spaceDown) { spaceDown = true; press(); }
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space' && spaceDown) { spaceDown = false; release(); } });
window.addEventListener('blur', () => { if (spaceDown) { spaceDown = false; release(); } });
window.addEventListener('focus', () => homechat.stopFlash());

// ---------- incoming ----------
function setIncoming(on, allowed = true) {
  const wasAudible = incomingAllowed;
  incoming = on; incomingAllowed = on && allowed;
  $('remote').muted = !incomingAllowed;
  if (incomingAllowed && !wasAudible) chirpStart();
  if (!on && wasAudible) chirpEnd();
  render();
}
homechat.onTalk(({ on, allowed }) => {
  if (on) { stopTalking(); stopRecording(); }
  setIncoming(on, allowed);
});

// ---------- rendering ----------
function render() {
  if (!S) return;
  const p = S.peer, me = S.me;
  const pname = p.name || 'Partner';
  $('peerDot').className = 'dot ' + (p.online ? p.status : '');
  const shownName = p.online ? pname : S.lastPeerName || '';
  $('peerInitial').textContent = (shownName.trim()[0] || '?').toUpperCase();
  $('peerName').textContent = shownName || 'Waiting for partner…';
  $('peerStatus').className = 'peer-status ' + (p.online ? p.status : '');
  $('peerStatus').textContent = !p.online ? (S.peerKnown ? 'Offline' : 'Looking on your home network')
    : p.status === 'meeting' ? 'In a meeting' : (audioReady() ? 'Free' : 'Free · connecting…');

  $('meDot').className = 'dot ' + me.status;
  const why = me.camera ? 'You · camera on' : 'You'; // Busy is already shown by the switch
  $('meTxt').innerHTML = `<b>${me.status === 'meeting' ? 'In a meeting' : 'Free'}</b><small>${why}</small>`;
  $('dnd').checked = me.dnd;

  const mode = recording ? 'message' : talking ? 'talk' : buttonMode();
  ptt.disabled = mode === 'off' && !talking && !recording;
  ptt.classList.toggle('vm', mode === 'message');
  const recSecs = recording?.started ? (performance.now() - recording.started) / 1000 : 0;
  $('pttLabel').innerHTML = recording ? `Recording<span class="time">${fmtDur(recSecs)}</span>`
    : talking ? 'Talking…'
    : mode === 'message' ? 'Hold to leave<br>a message' : 'Hold to talk';
  $('pttWrap').classList.toggle('live', ptt.classList.contains('live'));
  const away = esc(p.name || S.lastPeerName || 'Partner');
  let hint = '';
  if (recording) hint = `Recording for <b>${away}</b>. Let go to send.`;
  else if (talking) hint = `<b>${esc(pname)}</b> can hear you. Let go to stop.`;
  else if (toast) hint = toast;
  else if (S.localNetworkBlocked && !(p.online && audioReady())) hint = 'Your Mac is blocking HomeChat from your home network. '
    + '<button class="linkbtn" id="fixLan">Open Settings</button> and turn on HomeChat under <b>Local Network</b>.';
  else if (p.online && p.status === 'meeting') hint = `<b>${esc(pname)}</b> is in a meeting. Leave a voice message and they'll hear it after.`
    + (S.notifyWhenFree ? `<span class="sub">You'll get a notification when they're free</span>` : '');
  else if (!p.online && S.peerKnown) hint = `<b>${away}</b>'s computer isn't connected. Messages are delivered when it's back.`;
  else if (!p.online) hint = 'Open HomeChat on the other computer. Both need to be on the same Wi‑Fi.';
  else if (!audioReady()) hint = 'Connecting…';
  else hint = 'Hold the button, or hold <kbd>space</kbd>.';
  if (S.outboxCount && !recording && !talking && !toast) hint += `<span class="sub">${S.outboxCount} message${S.outboxCount > 1 ? 's' : ''} waiting to be delivered</span>`;
  $('hint').innerHTML = hint;
  renderInbox();

  $('incoming').classList.toggle('show', incomingAllowed);
  $('incomingWho').textContent = `${pname} is talking…`;

  const n = $('notify');
  n.style.display = p.online && p.status === 'meeting' ? 'grid' : 'none';
  n.classList.toggle('on', S.notifyWhenFree);
  n.title = S.notifyWhenFree ? "You'll be notified when they're free (click to cancel)" : "Notify me when they're free";
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

homechat.onState((s) => {
  S = s;
  if (talking && (s.peer.status !== 'free' || !s.peer.online)) stopTalking(); // they just joined a meeting
  if (incoming && s.me.status === 'meeting') setIncoming(true, false);       // we just joined one
  render();
});
homechat.getState().then((s) => { S = s; render(); if (s.firstRun) $('settingsBtn').click(); });

$('dnd').addEventListener('change', (e) => homechat.setDnd(e.target.checked));
$('hint').addEventListener('click', (e) => { if (e.target.id === 'fixLan') homechat.openLocalNetworkSettings(); });
$('notify').addEventListener('click', () => homechat.notifyWhenFree(!S.notifyWhenFree));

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
  homechat.saveSettings({ name: $('sName').value, channel: $('sChannel').value, peerHost: $('sHost').value, alwaysOnTop: $('sTop').checked });
  $('settings').close();
});
