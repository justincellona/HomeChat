// The mini window: the other person's status at a glance, plus a hold-to-talk button.
// Drag it anywhere; click it (without dragging) to open the full window.
const $ = (id) => document.getElementById(id);
let S = null;

function render() {
  if (!S) return;
  const p = S.peer, a = S.activity || {};
  const name = (p.online ? p.name : S.lastPeerName) || 'Partner';
  $('initial').textContent = (name.trim()[0] || '?').toUpperCase();
  $('name').textContent = S.peerKnown || p.online ? name : 'HomeChat';
  $('dot').className = 'dot ' + (p.online ? p.status : '');
  const unheard = S.messages.filter((m) => !m.heard).length;
  $('badge').textContent = unheard;
  $('badge').classList.toggle('show', unheard > 0);

  const st = $('status');
  st.className = 'status';
  if (a.incoming) { st.textContent = 'Talking to you…'; st.classList.add('live'); }
  else if (a.talking) { st.textContent = 'Can hear you'; st.classList.add('live'); }
  else if (a.recording) { st.textContent = 'Recording message…'; st.classList.add('live'); }
  else if (!p.online) st.textContent = S.peerKnown ? 'Offline' : 'Looking…';
  else { st.textContent = p.status === 'meeting' ? 'In a meeting' : 'Free'; st.classList.add(p.status); }
  $('pill').classList.toggle('incoming', !!a.incoming);

  const b = $('ptt');
  b.className = a.talking || a.recording ? 'live' : a.mode === 'talk' ? 'talk' : a.mode === 'message' ? 'message' : '';
  b.disabled = a.mode === 'off' && !a.talking && !a.recording;
  const key = S.talkKey?.status === 'on' && S.talkKey.label ? ` (or hold ${S.talkKey.label})` : '';
  b.title = (a.mode === 'message' ? 'Hold to leave a message' : 'Hold to talk') + key;
}

homechat.onState((s) => { S = s; render(); });
homechat.getState().then((s) => { S = s; render(); });

// Hold the mic button to talk (the full window does the actual audio).
const ptt = $('ptt');
let holding = false;
const up = () => { if (holding) { holding = false; homechat.miniPtt(false); } };
ptt.addEventListener('pointerdown', (e) => { e.stopPropagation(); ptt.setPointerCapture(e.pointerId); holding = true; homechat.miniPtt(true); });
ptt.addEventListener('pointerup', up);
ptt.addEventListener('pointercancel', up);
ptt.addEventListener('lostpointercapture', up);

// The pill itself drags the window (a native drag area); the avatar opens HomeChat.
$('open').addEventListener('click', () => homechat.openMain());
