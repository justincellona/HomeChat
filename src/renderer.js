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

// ---------- sound (radio-style chirps when talking starts and stops, generated, no files) ----------
const ac = new AudioContext();
function tone(freq, start, dur, vol = 0.12, type = 'square') {
  const o = ac.createOscillator(), g = ac.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(vol, ac.currentTime + start);
  g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + start + dur);
  o.connect(g).connect(ac.destination);
  o.start(ac.currentTime + start); o.stop(ac.currentTime + start + dur + 0.02);
}
// Two tones that run straight into each other (the second starts before the first has faded).
const chirpStart = () => { ac.resume(); tone(1200, 0, 0.05); tone(1800, 0.035, 0.08); };
const chirpEnd = () => { ac.resume(); tone(1800, 0, 0.05); tone(1200, 0.035, 0.08); }; // the start chirp in reverse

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
homechat.onPeerDisconnected(() => { stopTalking(true); resetPc(); setIncoming(false, false); closeMic(true); });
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
// The mic is opened as soon as a conversation starts and kept open for a while after each exchange, so a quick
// reply isn't lost while the microphone (or a Bluetooth headset) wakes up. Nothing is sent unless the button is held.
const MIC_KEEP_MS = 30000;
const TAIL_MS = 300; // keep sending / playing a moment after letting go, so the last word isn't clipped
let micPromise = null, micIdleTimer = null, stopTimer = null, muteTimer = null;
// ---------- which microphone (Settings → Advanced; empty = the system default) ----------
// Device ids can change (unplugged, reconnected), so fall back to the same name, then to the default.
async function micDeviceId() {
  const want = S?.settings.micId;
  if (!want) return null;
  const mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  return (mics.find((d) => d.deviceId === want) || mics.find((d) => d.label && d.label === S.settings.micLabel))?.deviceId || null;
}
async function openMic(echoCancellation) {
  const audio = { echoCancellation, noiseSuppression: true, autoGainControl: true };
  const id = await micDeviceId().catch(() => null);
  if (id) {
    try { return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: id } } }); } catch {}
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}

function getMic() {
  clearTimeout(micIdleTimer);
  if (!micPromise) {
    micPromise = openMic(true)
      .then((stream) => stream.getAudioTracks()[0]);
    micPromise.catch(() => { micPromise = null; });
  }
  const p = micPromise;
  return p.then((t) => {
    if (t.readyState === 'live') return t;
    if (micPromise === p) micPromise = null; // the device went away; open it again
    return getMic();
  });
}
const conversationPossible = () => S && S.peer.online && S.peer.status === 'free' && S.me.status === 'free';
function keepMicWarm() {
  if (!conversationPossible()) return closeMic(true);
  getMic().then(() => { clearTimeout(micIdleTimer); micIdleTimer = setTimeout(() => closeMic(), MIC_KEEP_MS); }).catch(() => {});
}
// force: close even though they might be about to reply. Never while we're talking, though: someone in
// a meeting can still talk to someone free, and closing the mic mid-talk would send silence.
function closeMic(force = false) {
  clearTimeout(micIdleTimer);
  if (talking || stopTimer || (!force && incoming)) { micIdleTimer = setTimeout(() => closeMic(), MIC_KEEP_MS); return; }
  const p = micPromise;
  micPromise = null;
  p?.then((t) => t.stop()).catch(() => {});
}

async function startTalking() {
  if (stopTimer && canTalk()) { // pressed again right after letting go: just carry on
    clearTimeout(stopTimer); stopTimer = null; talking = true;
    $('ptt').classList.add('down', 'live'); render();
    return;
  }
  if (talking || !canTalk()) return;
  talking = true;
  const id = ++pressId;
  $('ptt').classList.add('down');
  homechat.talk(true);
  try {
    const track = await getMic();
    if (!talking || id !== pressId) return; // released already
    micTrack = track;
    await sender.replaceTrack(micTrack);
    chirpStart();
    $('ptt').classList.add('live');
    render();
  } catch (e) {
    console.error(e);
    stopTalking(true);
    $('hint').innerHTML = '<b>Couldn\'t use your microphone.</b> Check microphone permission for HomeChat in your system settings.';
  }
}
// immediate: cut off right away (they joined a meeting, they started talking, the link dropped).
function stopTalking(immediate = false) {
  if (!talking && !(immediate && stopTimer)) return;
  const wasLive = talking && !!micTrack;
  talking = false;
  $('ptt').classList.remove('down', 'live');
  clearTimeout(stopTimer);
  const finish = () => {
    stopTimer = null;
    homechat.talk(false);
    if (sender) sender.replaceTrack(null).catch(() => {});
    micTrack = null;
    keepMicWarm();
    render();
  };
  if (wasLive && !immediate) { chirpEnd(); stopTimer = setTimeout(finish, TAIL_MS); } // beep right away; the mic runs a moment longer
  else finish();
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
  // Beep first, before the mic is even open, so the recording doesn't pick it up.
  chirpStart();
  try {
    // No echo cancellation: nothing else is playing while you record, and reacting to the beep is
    // what made the "puff of air" at the start.
    rec.stream = await openMic(false);
  } catch (e) {
    recording = null;
    $('ptt').classList.remove('down');
    return showToast('<b>Couldn\'t use your microphone.</b> Check microphone permission for HomeChat in your system settings.', 6000);
  }
  if (rec.cancelled) { rec.stream.getTracks().forEach((t) => t.stop()); return; } // let go before the mic opened
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  // Record through a short fade-in, past the click of the mic switching on.
  await ac.resume();
  if (rec.cancelled) { rec.stream.getTracks().forEach((t) => t.stop()); return; }
  rec.src = ac.createMediaStreamSource(rec.stream);
  const fade = ac.createGain(), t = ac.currentTime;
  fade.gain.setValueAtTime(0, t);
  fade.gain.setValueAtTime(0, t + 0.15);
  fade.gain.linearRampToValueAtTime(1, t + 0.25);
  const out = ac.createMediaStreamDestination();
  rec.src.connect(fade).connect(out);
  rec.recorder = new MediaRecorder(out.stream, { mimeType: mime, audioBitsPerSecond: 32000 });
  rec.recorder.ondataavailable = (e) => { if (e.data.size) rec.chunks.push(e.data); };
  rec.recorder.onstop = () => finishRecording(rec);
  rec.recorder.start(250);
  rec.started = performance.now();
  rec.timer = setInterval(() => {
    if ((performance.now() - rec.started) / 1000 >= MAX_MESSAGE_SECS) stopRecording();
    render();
  }, 250);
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
  rec.src.disconnect();
  rec.stream.getTracks().forEach((t) => t.stop());
  chirpEnd(); // after the mic is off, so it isn't recorded
  render();
}
async function finishRecording(rec) {
  if (rec.dur < 0.8) return showToast('Too short — <b>hold</b> the button while you talk.');
  const blob = new Blob(rec.chunks, { type: rec.recorder.mimeType });
  const ok = await homechat.sendVoiceMessage(await blob.arrayBuffer(), rec.dur, rec.recorder.mimeType);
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
async function togglePlay(id, received = true) {
  if (playingId === id) { player.pause(); playingId = null; return renderInbox(); }
  const a = await homechat.voiceMessageAudio(id);
  if (!a) return;
  if (player.src) URL.revokeObjectURL(player.src);
  player.src = URL.createObjectURL(new Blob([a.data], { type: a.mime }));
  playingId = id;
  player.play();
  if (received) homechat.markHeard(id);
  renderInbox();
}
const ICON_PLAY = '<svg viewBox="0 0 12 12"><path d="M3 1.5v9l7.5-4.5z" fill="currentColor"/></svg>';
const ICON_X = '<svg viewBox="0 0 12 12"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 12 12"><path d="M2.5 1.5h2.5v9H2.5zM7 1.5h2.5v9H7z" fill="currentColor"/></svg>';
function renderInbox() {
  const list = S?.messages || [];
  const out = S?.outbox || [];
  $('inbox').classList.toggle('show', list.length + out.length > 0);
  document.body.classList.toggle('has-inbox', list.length + out.length > 0);
  $('inbox').querySelector('.inbox-head').style.display = list.length ? '' : 'none';
  $('outHead').style.display = out.length ? '' : 'none';
  const to = S?.peer.name || S?.lastPeerName;
  $('outTitle').textContent = to ? `Waiting for ${to}` : 'Waiting to send';
  $('outCount').textContent = out.length;
  $('outList').innerHTML = out.map((m) => `<li class="${playingId === m.id ? 'playing' : ''}" data-id="${esc(m.id)}">
      <button class="play" data-act="play" title="Play">${playingId === m.id ? ICON_PAUSE : ICON_PLAY}</button>
      <div class="meta"><b>${fmtDur(m.dur)}</b><small>${msgWhen(m.ts)}</small></div>
      <button class="del" data-act="del" title="Don't send">${ICON_X}</button></li>`).join('');
  const unheard = list.filter((m) => !m.heard).length;
  $('inboxBadge').textContent = unheard ? `${unheard} new` : '';
  $('inboxBadge').style.display = unheard ? '' : 'none';
  $('inboxList').innerHTML = list.map((m) => {
    return `<li class="${m.heard ? '' : 'new'} ${playingId === m.id ? 'playing' : ''}" data-id="${esc(m.id)}">
      <button class="play" data-act="play" title="Play">${playingId === m.id ? ICON_PAUSE : ICON_PLAY}</button>
      <div class="meta"><b>${esc(m.from || 'Message')}</b><small>${msgWhen(m.ts)} · ${fmtDur(m.dur)}</small></div>
      <button class="del" data-act="del" title="Delete">${ICON_X}</button></li>`;
  }).join('');
  updateInboxFade();
}
function msgWhen(ts) {
  const when = new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = new Date(ts).toDateString() === new Date().toDateString() ? '' : new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ';
  return day + when;
}
// Fade the bottom of the message card while there's more to scroll to.
function updateInboxFade() {
  const el = $('inboxScroll');
  el.classList.toggle('more', el.scrollHeight - el.scrollTop - el.clientHeight > 4);
}
$('inboxScroll').addEventListener('scroll', updateInboxFade);
window.addEventListener('resize', updateInboxFade);
$('outList').addEventListener('click', (e) => {
  const btn = e.target.closest('button'); if (!btn) return;
  const id = btn.closest('li').dataset.id;
  if (btn.dataset.act === 'play') togglePlay(id, false);
  else { if (playingId === id) { player.pause(); playingId = null; } homechat.unsendMessage(id); }
});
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
// Several things can hold the button: the mouse, space, the global talk key, the mini window.
// It's pressed while any of them is down.
const holders = new Set();
function hold(src, on) {
  const was = holders.size > 0;
  if (on) holders.add(src); else holders.delete(src);
  if (!was && holders.size) press();
  else if (was && !holders.size) release();
}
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
ptt.addEventListener('pointerdown', (e) => { ptt.setPointerCapture(e.pointerId); hold('mouse', true); });
ptt.addEventListener('pointerup', () => hold('mouse', false));
ptt.addEventListener('pointercancel', () => hold('mouse', false));
ptt.addEventListener('lostpointercapture', () => hold('mouse', false));
homechat.onPtt(({ src, on }) => hold(src, on)); // the global talk key and the mini window
let spaceDown = false;
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || $('settings').open || e.target.closest?.('button.play, button.del')) return;
  e.preventDefault();
  if (!spaceDown) { spaceDown = true; hold('space', true); }
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space' && spaceDown) { spaceDown = false; hold('space', false); } });
window.addEventListener('blur', () => { if (spaceDown) { spaceDown = false; hold('space', false); } });
window.addEventListener('focus', () => homechat.stopFlash());

// ---------- incoming ----------
function setIncoming(on, allowed = true) {
  const wasAudible = incomingAllowed;
  clearTimeout(muteTimer);
  incoming = on; incomingAllowed = on && allowed;
  if (incomingAllowed) {
    $('remote').muted = false;
    if (!wasAudible) chirpStart();
  } else if (!on && allowed && wasAudible) {
    // They let go: their last word is still a moment behind, so let it finish playing.
    muteTimer = setTimeout(() => { $('remote').muted = true; chirpEnd(); }, TAIL_MS);
  } else {
    $('remote').muted = true; // we're in a meeting, or the link dropped
  }
  if (on || allowed) keepMicWarm(); // get ready to reply
  render();
}
homechat.onTalk(({ on, allowed }) => {
  if (on) { stopTalking(true); stopRecording(); }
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
  const callApp = { teams: 'Teams', zoom: 'Zoom' }[me.busyWhy];
  const why = callApp ? `You · in a ${callApp} call` : me.camera ? 'You · camera on' : 'You'; // Busy is already shown by the switch
  $('meTxt').innerHTML = `<b>${me.status === 'meeting' ? 'In a meeting' : 'Free'}</b><small>${why}</small>`;
  // While the camera is on you're busy no matter what, so the switch shows that and can't be turned off.
  $('dnd').checked = me.dnd || me.camera;
  $('dnd').disabled = me.camera;
  $('dnd').parentElement.title = me.camera ? (callApp ? `Busy while you’re in a ${callApp} call` : 'Busy while your camera is on') : 'Show as in a meeting even when your camera is off';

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
  else if (!p.online && S.peerKnown) hint = `<b>${away}</b> is offline. Messages go out as soon as their computer is back.`;
  else if (!p.online) hint = 'Open HomeChat on the other computer. Both need to be on the same Wi‑Fi.';
  else if (!audioReady()) hint = 'Connecting…';
  else hint = S.talkKey?.status === 'on' ? `Hold the button or <kbd>space</kbd>, or hold <kbd>${esc(S.talkKey.label)}</kbd> from any app.` : 'Hold the button, or hold <kbd>space</kbd>.';
  $('hint').innerHTML = hint;
  renderInbox();
  renderUpdate();
  renderTalkKey();
  reportActivity(mode);

  $('incoming').classList.toggle('show', incomingAllowed);
  $('incomingWho').textContent = `${pname} is talking…`;

  const n = $('notify');
  n.style.display = p.online && p.status === 'meeting' ? 'grid' : 'none';
  n.classList.toggle('on', S.notifyWhenFree);
  n.title = S.notifyWhenFree ? "You'll be notified when they're free (click to cancel)" : "Notify me when they're free";
}
// Tell the main process what we're doing, for the mini window.
let lastActivity = '';
function reportActivity(mode) {
  const a = { talking: !!talking, recording: !!recording, incoming: !!incomingAllowed, mode };
  const j = JSON.stringify(a);
  if (j !== lastActivity) { lastActivity = j; homechat.reportActivity(a); }
}

// ---------- talk key (Settings → Advanced) ----------
function renderTalkKey() {
  const k = S.talkKey;
  if (!k) return;
  const sel = $('sKey');
  if (!sel.options.length) {
    for (const c of k.choices) sel.add(new Option(c.label, c.id));
    sel.add(new Option('Off', 'off'));
  }
  $('sKeyNote').innerHTML = k.status === 'needs-permission'
    ? 'Your Mac needs to allow HomeChat to see this key. <button class="linkbtn" id="sKeyAllow">Allow…</button> then turn on HomeChat under <b>Accessibility</b>.'
    : k.status === 'error' ? "Couldn't watch the keyboard. Try another key, or restart HomeChat."
    : k.key === 'off' ? 'Pick a key to talk from any app, even when HomeChat is in the background.'
    : 'Hold it to talk from any app, even when HomeChat is in the background.';
}
// ---------- microphone picker and test (Settings → Advanced) ----------
async function fillMics() {
  const sel = $('sMic');
  let mics = [];
  try { mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && !['default', 'communications'].includes(d.deviceId)); } catch {}
  sel.innerHTML = '';
  sel.add(new Option('System default', ''));
  mics.forEach((d, i) => sel.add(new Option(d.label || `Microphone ${i + 1}`, d.deviceId)));
  const want = S.settings.micId;
  const match = mics.find((d) => d.deviceId === want) || mics.find((d) => d.label && d.label === S.settings.micLabel);
  sel.value = match ? match.deviceId : '';
}
navigator.mediaDevices.addEventListener('devicechange', () => { if ($('settings').open) fillMics(); });

// Test, like the talk button: hold to record from the chosen mic (the meter shows the level), let go
// to hear it back. Recorded the same way as voice messages. Click during playback to stop it.
const MIC_TEST_MAX_MS = 10000;
const testPlayer = new Audio();
let testOut = null;   // playback → analyser, so the meter follows the playback too
let micTest = null;   // { stream, src, recorder, chunks, timer, maxTimer } while recording
let meterTimer = null;
function runMeter(an, color) {
  clearInterval(meterTimer);
  const buf = new Float32Array(an.fftSize);
  $('sMicLevel').style.background = color;
  meterTimer = setInterval(() => {
    an.getFloatTimeDomainData(buf);
    let sum = 0; for (const x of buf) sum += x * x;
    const level = Math.min(1, Math.sqrt(Math.sqrt(sum / buf.length)) * 1.6); // rough loudness, 0–1
    $('sMicLevel').style.width = `${Math.round(level * 100)}%`;
  }, 50);
}
function micTestUi(mode) { // idle | recording | playing
  const b = $('sMicTest');
  b.textContent = mode === 'idle' ? 'Hold to test' : mode === 'recording' ? 'Recording…' : 'Stop';
  b.className = mode === 'recording' ? 'on' : mode === 'playing' ? 'playing' : '';
  $('sMicTestNote').textContent = mode === 'recording' ? 'Let go to hear it back.'
    : mode === 'playing' ? 'Playing back…' : '';
  if (mode === 'idle') { clearInterval(meterTimer); $('sMicLevel').style.width = '0'; }
}
async function startMicTest() {
  resetMicTest();
  const id = $('sMic').value;
  const t = { chunks: [], started: performance.now() };
  micTest = t;
  micTestUi('recording');
  try {
    t.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true, ...(id ? { deviceId: { exact: id } } : {}) } });
  } catch {
    if (micTest === t) { resetMicTest(); showToast("<b>Couldn't open that microphone.</b> Try another one.", 4000); }
    return;
  }
  if (micTest !== t) { t.stream.getTracks().forEach((x) => x.stop()); return; } // stopped while it opened
  await ac.resume();
  t.src = ac.createMediaStreamSource(t.stream);
  const an = ac.createAnalyser(); an.fftSize = 1024;
  t.src.connect(an);
  runMeter(an, 'var(--free)');
  t.recorder = new MediaRecorder(t.stream);
  t.recorder.ondataavailable = (e) => { if (e.data.size) t.chunks.push(e.data); };
  t.recorder.start(250);
  t.maxTimer = setTimeout(() => finishMicTest(), MIC_TEST_MAX_MS);
}
// Stop recording and play it back (a tap too short to hear anything is just dropped).
function finishMicTest() {
  const t = micTest;
  if (!t) return;
  if (performance.now() - t.started < 500) return resetMicTest();
  micTest = null;
  clearTimeout(t.maxTimer);
  t.src?.disconnect();
  if (!t.recorder) { t.stream?.getTracks().forEach((x) => x.stop()); return micTestUi('idle'); }
  t.recorder.onstop = () => {
    t.stream.getTracks().forEach((x) => x.stop());
    if (!t.chunks.length || micTest) return micTestUi('idle');
    if (testPlayer.src) URL.revokeObjectURL(testPlayer.src);
    testPlayer.src = URL.createObjectURL(new Blob(t.chunks, { type: t.recorder.mimeType }));
    if (!testOut) {
      testOut = ac.createAnalyser(); testOut.fftSize = 1024;
      ac.createMediaElementSource(testPlayer).connect(testOut).connect(ac.destination);
    }
    micTestUi('playing');
    runMeter(testOut, 'var(--msg)');
    testPlayer.play().catch(() => micTestUi('idle'));
  };
  t.recorder.stop();
}
testPlayer.onended = () => micTestUi('idle');
// Stop everything without playing (Settings closed, another mic picked).
function resetMicTest() {
  const t = micTest;
  micTest = null;
  if (t) { clearTimeout(t.maxTimer); t.src?.disconnect(); if (t.recorder?.state === 'recording') { t.recorder.onstop = null; t.recorder.stop(); } t.stream?.getTracks().forEach((x) => x.stop()); }
  testPlayer.pause();
  micTestUi('idle');
}
const testBtn = $('sMicTest');
testBtn.addEventListener('pointerdown', (e) => {
  if (!testPlayer.paused) return resetMicTest(); // playing back: a click stops it
  testBtn.setPointerCapture(e.pointerId);
  startMicTest();
});
const letGo = () => { if (micTest) finishMicTest(); };
testBtn.addEventListener('pointerup', letGo);
testBtn.addEventListener('pointercancel', letGo);
testBtn.addEventListener('lostpointercapture', letGo);
$('sMic').addEventListener('change', (e) => {
  const opt = e.target.selectedOptions[0];
  homechat.saveSettings({ micId: e.target.value, micLabel: e.target.value ? opt.textContent : '' });
  closeMic(true); // next time talking starts, open the new one
  resetMicTest();
});

$('sKeyNote').addEventListener('click', (e) => { if (e.target.id === 'sKeyAllow') homechat.askTalkKeyPermission(); });

// ---------- updates (shown at the bottom of Settings; a dot on the gear when there's one) ----------
let updateNoteTimer = null;
function renderUpdate() {
  const u = S.update || {};
  // "Up to date" / "Couldn't check" from a manual check go back to the link after a few seconds.
  if (u.manual && (u.status === 'latest' || u.status === 'error')) {
    if (!updateNoteTimer) updateNoteTimer = setTimeout(() => { updateNoteTimer = null; homechat.dismissUpdate(); }, 4000);
  }
  const waiting = u.status === 'ready' || u.status === 'available';
  $('settingsBtn').classList.toggle('has-update', waiting);
  $('settingsBtn').title = u.status === 'ready' ? `Settings · HomeChat ${u.version} is ready to install`
    : u.status === 'available' ? `Settings · HomeChat ${u.version} is available` : 'Settings';

  const v = esc(u.version || '');
  const link = (id, text) => `<button class="linkbtn" id="${id}">${text}</button>`;
  // Kept short so the line never wraps; the new version number is in the tooltip.
  $('sUpdateArea').innerHTML =
      u.status === 'ready' ? link('sUpdateGo', 'Restart to update')
    : u.status === 'available' ? link('sUpdateGo', `Download ${v}`)
    : u.status === 'downloading' ? `Downloading… <span class="pct">${u.percent || 0}%</span>`
    : u.status === 'checking' ? 'Checking…'
    : u.manual && u.status === 'latest' ? 'Up to date'
    : u.manual && u.status === 'error' ? `Couldn't check · ${link('sUpdate', 'Retry')}`
    : link('sUpdate', 'Check for updates');
  $('sUpdateArea').title = u.version && ['ready', 'downloading'].includes(u.status) ? `HomeChat ${u.version}` : '';
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

homechat.onState((s) => {
  S = s;
  if (talking && (s.peer.status !== 'free' || !s.peer.online)) stopTalking(true); // they just joined a meeting
  if (!conversationPossible()) closeMic(true);
  if (incoming && s.me.status === 'meeting') setIncoming(true, false);       // we just joined one
  render();
});
homechat.getState().then((s) => { S = s; render(); if (s.firstRun) $('settingsBtn').click(); });

$('dnd').addEventListener('change', (e) => homechat.setDnd(e.target.checked));
$('hint').addEventListener('click', (e) => { if (e.target.id === 'fixLan') homechat.openLocalNetworkSettings(); });
$('notify').addEventListener('click', () => homechat.notifyWhenFree(!S.notifyWhenFree));

// ---------- settings ----------
$('sUpdateArea').addEventListener('click', (e) => {
  if (e.target.id === 'sUpdate') homechat.checkForUpdates();
  else if (e.target.id === 'sUpdateGo') homechat.updateAction();
});
$('settingsBtn').addEventListener('click', () => {
  $('sName').value = S.settings.name;
  $('sChannel').value = S.settings.channel;
  $('sHost').value = S.settings.peerHost;
  $('sMini').checked = S.settings.mini;
  renderTalkKey();
  $('sKey').value = S.settings.talkKey;
  fillMics();
  // Advanced starts open only when something in it was changed from the default.
  $('sAdvanced').open = S.settings.channel !== 'home' || !!S.settings.peerHost;
  $('myIps').textContent = S.addresses.join(', ') || 'unknown';
  $('sVersion').textContent = S.version;
  $('settings').showModal();
});
// Everything saves by itself: switches and pickers the moment they change, typed fields when you
// click away from them (or press Return). Closing Settings saves them too, in case one is still focused.
$('sMini').addEventListener('change', (e) => homechat.saveSettings({ mini: e.target.checked }));
$('sKey').addEventListener('change', (e) => homechat.saveSettings({ talkKey: e.target.value }));
$('sName').addEventListener('change', (e) => homechat.saveSettings({ name: e.target.value }));
$('sChannel').addEventListener('change', (e) => homechat.saveSettings({ channel: e.target.value }));
$('sHost').addEventListener('change', (e) => homechat.saveSettings({ peerHost: e.target.value }));
$('sBack').addEventListener('click', () => $('settings').close());
$('settings').addEventListener('close', () => {
  resetMicTest();
  homechat.saveSettings({ name: $('sName').value, channel: $('sChannel').value, peerHost: $('sHost').value });
});
