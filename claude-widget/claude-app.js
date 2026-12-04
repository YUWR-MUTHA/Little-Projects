// Talks to the real Claude desktop app's window on Windows: finds it, moves/resizes it,
// minimizes it, and reports where it is. It runs a small PowerShell helper that uses the
// standard Windows window functions (nothing is installed).
const { spawn } = require('child_process');
const readline = require('readline');

const SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class W {
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int hh, uint f);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
}
"@
# (a StreamReader so reading commands doesn't block the loop)
$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
$task = $in.ReadLineAsync()
# Run at low priority so it never competes with the app you're using.
(Get-Process -Id $PID).PriorityClass = 'BelowNormal'
$h = [IntPtr]::Zero
$last = ''
$lastAt = 0
while ($true) {
  if ($h -eq [IntPtr]::Zero -or -not [W]::IsWindow($h)) {
    $p = Get-Process -Name claude | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($p) { $h = $p.MainWindowHandle } else { $h = [IntPtr]::Zero }
  }
  if ($task.IsCompleted) {
    $line = $task.Result
    if ($line -eq $null -or $line -eq 'quit') { break }
    $a = $line.Split(' ')
    if ($h -ne [IntPtr]::Zero) {
      if ($a[0] -eq 'place') {
        if ([W]::IsIconic($h) -or [W]::IsZoomed($h)) { [void][W]::ShowWindow($h, 9) }
        [void][W]::SetWindowPos($h, [IntPtr]::Zero, [int]$a[1], [int]$a[2], [int]$a[3], [int]$a[4], 0x0044)
        [void][W]::SetForegroundWindow($h)
      } elseif ($a[0] -eq 'min') {
        [void][W]::ShowWindow($h, 6)
      }
    }
    $task = $in.ReadLineAsync()
  }
  if ($h -ne [IntPtr]::Zero) {
    $r = New-Object W+R
    [void][W]::GetWindowRect($h, [ref]$r)
    if (-not [W]::IsWindowVisible($h)) { $s = 'hidden' } elseif ([W]::IsIconic($h)) { $s = 'min' } else { $s = 'shown' }
    $fg = [int]([W]::GetForegroundWindow() -eq $h)
    $msg = "win $s $fg $($r.L) $($r.T) $($r.Rt - $r.L) $($r.B - $r.T)"
  } else {
    $msg = 'none'
  }
  # Report right away when anything changes, and a few times a second regardless.
  $now = [Environment]::TickCount
  if ($msg -ne $last -or $now - $lastAt -ge 200) {
    [Console]::Out.WriteLine($msg)
    [Console]::Out.Flush()
    $last = $msg
    $lastAt = $now
  }
  [System.Threading.Thread]::Sleep(16)  # about 60 checks a second
}
`;

// Starts the helper. onState gets { state: 'none'|'shown'|'min'|'hidden', front, rect } a few
// times a second (rect in physical screen pixels). Returns { place(rect), minimize(), stop() }.
function watchClaudeApp(onState) {
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  // If the helper can't start or stops unexpectedly, report it so the widget comes back.
  ps.on('error', () => onState({ state: 'error' }));
  ps.on('exit', () => onState({ state: 'error' }));
  ps.stdin.on('error', () => {});
  readline.createInterface({ input: ps.stdout }).on('line', (line) => {
    const p = line.trim().split(' ');
    if (p[0] === 'none') onState({ state: 'none' });
    else if (p[0] === 'win') {
      const [x, y, width, height] = p.slice(3, 7).map(Number);
      onState({ state: p[1], front: p[2] === '1', rect: { x, y, width, height } });
    }
  });
  const send = (cmd) => { try { ps.stdin.write(cmd + '\n'); } catch { /* helper gone */ } };
  return {
    place: (r) => send(`place ${Math.round(r.x)} ${Math.round(r.y)} ${Math.round(r.width)} ${Math.round(r.height)}`),
    minimize: () => send('min'),
    stop: () => { send('quit'); setTimeout(() => { try { ps.kill(); } catch { /* already gone */ } }, 1500); },
  };
}

module.exports = { watchClaudeApp };
