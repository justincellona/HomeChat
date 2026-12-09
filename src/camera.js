// Detects whether ANY app is using a webcam right now.
//  - macOS: a tiny Swift helper (native/camwatch) asks CoreMediaIO if any camera "is running somewhere".
//    It's started fresh for every check, since a long-running one can get stuck on an old answer.
//  - Windows: reads the privacy "last used" registry entries Windows keeps for every app that uses the camera.
//    An entry with a start time but a stop time of 0 means that app has the camera open right now.
//    That only catches calls with the camera on (and some work PCs never write it for Teams), so on
//    Windows we also look for the meeting windows of Teams and Zoom, camera or not
//    (see isTeamsCallTitle and isZoomMeetingWindow).
const { execFile, spawn } = require('child_process');
const path = require('path');
const { EventEmitter } = require('events');

class CameraWatcher extends EventEmitter {
  constructor(app) {
    super();
    this.app = app;
    this.inUse = false;
    this.why = null; // 'camera', 'teams' or 'zoom'
    this.camOn = false;
    this.teamsCall = false;
    this.zoomCall = false;
    this.timer = null;
    this.ps = null;
  }

  _set(v) {
    this.camOn = v;
    this._update();
  }

  _update() {
    const why = this.camOn ? 'camera' : this.teamsCall ? 'teams' : this.zoomCall ? 'zoom' : null;
    if (why !== this.why) {
      this.why = why;
      this.inUse = !!why;
      this.emit('change', this.inUse);
    }
  }

  start() {
    if (process.platform === 'darwin') this._startMac();
    else if (process.platform === 'win32') this._startWin();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.ps) { this.ps.removeAllListeners(); this.ps.kill(); this.ps = null; }
  }

  _startMac() {
    const bin = this.app.isPackaged
      ? path.join(process.resourcesPath, 'camwatch')
      : path.join(__dirname, '..', 'native', 'camwatch');
    let busy = false;
    const poll = () => {
      if (busy) return;
      busy = true;
      execFile(bin, [], { timeout: 5000 }, (err, out) => {
        busy = false;
        if (err) return console.error('camwatch failed:', err.message);
        this._set(out.trim() === '1');
      });
    };
    poll();
    this.timer = setInterval(poll, 2000);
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
    this._watchMeetingWindows();
  }

  // One long-lived PowerShell lists the visible windows of Teams (new Teams, ms-teams.exe) and Zoom
  // every 2s, as a JSON array of { app, cls, title }.
  _watchMeetingWindows() {
    const script = TEAMS_WINDOWS_PS.replace('PARENT_PID', String(process.pid));
    const ps = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.ps = ps;
    let buf = '';
    let last = '';
    ps.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('[')) continue;
        let wins;
        try { wins = JSON.parse(line); } catch { continue; }
        if (line !== last) { last = line; console.log('[homechat] meeting app windows:', line); }
        this.teamsCall = wins.some((w) => w.app === 'teams' && w.cls === 'TeamsWebView' && isTeamsCallTitle(w.title));
        this.zoomCall = wins.some((w) => w.app === 'zoom' && isZoomMeetingWindow(w.cls, w.title));
        this._update();
      }
    });
    ps.stderr.on('data', (d) => console.error('meeting window watcher:', d.toString().trim()));
    ps.on('exit', () => {
      if (this.ps !== ps) return;
      this.ps = null;
      this.teamsCall = this.zoomCall = false;
      this._update();
      setTimeout(() => { if (!this.ps && this.timer) this._watchMeetingWindows(); }, 10000);
    });
  }
}

// Teams' main window is always titled after the page it shows ("Calendar | Microsoft Teams",
// "Chat | Carla | Microsoft Teams"). A meeting or call opens its own window titled with the meeting's
// name ("Test meeting | Microsoft Teams"), so any Teams window not named after a page means a call.
const TEAMS_PAGES = /^(activity|chat|teams|calendar|calls|onedrive|files|apps|copilot|communities|meet|people|planner|tasks|approvals|shifts|bookings|workflows|assignments|notifications|search|settings|help|viva\b.*|microsoft teams)$/i;

function isTeamsCallTitle(title) {
  const parts = String(title).split(' | ').map((x) => x.trim());
  if (parts.length < 2 || !/teams/i.test(parts[parts.length - 1])) return false; // toasts, blank helper windows
  return !TEAMS_PAGES.test(parts[0]);
}

// Zoom on Windows shows a meeting in its own window, class ZPContentViewWndClass, titled "Zoom Meeting"
// (or "Zoom Webinar"); the main Zoom window ("Zoom Workplace") has a different class and title.
function isZoomMeetingWindow(cls, title) {
  return cls === 'ZPContentViewWndClass' || /^zoom (meeting|webinar)\b/i.test(String(title).trim());
}

const TEAMS_WINDOWS_PS = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class HomeChatWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  // Visible, titled windows of the given processes, as [class, title] pairs.
  public static List<string[]> Windows(int[] pids) {
    var want = new HashSet<uint>();
    foreach (var p in pids) want.Add((uint)p);
    var list = new List<string[]>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (want.Contains(pid) && IsWindowVisible(h)) {
        var c = new StringBuilder(256);
        GetClassName(h, c, 256);
        var sb = new StringBuilder(512);
        if (GetWindowText(h, sb, 512) > 0) list.Add(new string[] { c.ToString(), sb.ToString() });
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
while ($true) {
  if (-not (Get-Process -Id PARENT_PID)) { exit }
  $out = @()
  foreach ($app in @(@('teams', 'ms-teams'), @('zoom', 'Zoom'))) {
    $ids = @(Get-Process -Name $app[1] | ForEach-Object { $_.Id })
    if ($ids.Count -gt 0) {
      foreach ($w in [HomeChatWin]::Windows([int[]]$ids)) { $out += [pscustomobject]@{ app = $app[0]; cls = $w[0]; title = $w[1] } }
    }
  }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @($out)))
  [Console]::Out.Flush()
  Start-Sleep -Seconds 2
}
`;

module.exports = { CameraWatcher, isTeamsCallTitle, isZoomMeetingWindow };
