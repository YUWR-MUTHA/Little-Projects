const {
  app, BaseWindow, WebContentsView, globalShortcut, ipcMain, shell, session, screen,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');

const BAR_HEIGHT = 32;
const MIN_SIZE = [300, 250];
const HOTKEY = 'CommandOrControl+Shift+Space';
const HOME_URL = 'https://claude.ai/new';
// Hosts allowed to load inside the widget (claude.ai itself plus sign-in providers).
const IN_APP_HOSTS = ['claude.ai', 'anthropic.com', 'accounts.google.com', 'appleid.apple.com'];

// Edge docking
const SNAP = 30;          // px from a screen edge that counts as "docked"
const PEEK = 6;           // thickness of the strip left showing on an edge
// Corner tab: an L-shaped bracket hugging the corner (window shaping works on Windows/Linux;
// macOS can't shape windows, so it gets a small square instead).
const CAN_SHAPE = process.platform !== 'darwin';
const CORNER_ARM = CAN_SHAPE ? 46 : 18; // length of each arm of the bracket
const CORNER_THICK = PEEK;              // same thickness as the edge strips
const SLIDE_OUT_MS = 280;  // sliding off the screen edge
const SLIDE_IN_MS = 260;   // sliding back in
const STRIP_GROW_MS = 200; // the strip growing out along the edge
const QUIET_MS = 120;     // after we move the window ourselves, ignore its move events this long
const HIDE_DELAY = 700;   // ms the mouse must be away before it tucks away
const SHOW_DELAY = 150;   // ms the mouse must rest on the strip before it slides out

// Flinging (let go of the bar while the mouse is moving)
const FLING_MIN = 0.6;    // px/ms release speed needed to start a fling (~600 px/s)
const FLING_HARD = 2.0;   // px/ms speed on hitting an edge that tucks it straight away
const FRICTION = 0.0045;  // how quickly a fling slows down (higher = stops sooner)
const WALL_FRICTION = 4;  // extra drag while scraping along a screen edge
const UPDATE_CHECK_EVERY = 60 * 60 * 1000; // check for a new version hourly
const ACCENT = '#d97757';
const DARK = '#262624';

let win, bar, chat, handle, ticker;
let pinned = true;

let dock = null;          // { h: 'left'|'right'|null, v: 'top'|'bottom'|null }
let collapsed = false;    // tucked away into the edge strip
let fullBounds = null;    // window size/position while open (remembered when collapsed)
let animating = false;
let userMoving = false;
let moveTimer = null;
let quietUntil = 0;       // ignore move/resize events we caused ourselves
let outsideSince = 0;
let overStripSince = 0;
let samples = [];         // recent window positions while you drag, to measure speed
let flingTimer = null;

// ---------- remember position / size between launches ----------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return {}; }
}

function saveState() {
  try {
    const bounds = collapsed ? fullBounds : win.getBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({ bounds, pinned }));
  } catch { /* not critical */ }
}

function onScreen(b) {
  return b && screen.getAllDisplays().some(({ workArea: a }) =>
    b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y);
}

// ---------- helpers ----------
const isInApp = (url) => {
  try {
    const host = new URL(url).hostname;
    return IN_APP_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  } catch { return false; }
};

const contains = (r, p) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;

function layout() {
  const [w, h] = win.getContentSize();
  if (collapsed) {
    handle.setBounds({ x: 0, y: 0, width: w, height: h });
    return;
  }
  bar.setBounds({ x: 0, y: 0, width: w, height: BAR_HEIGHT });
  chat.setBounds({ x: 0, y: BAR_HEIGHT, width: w, height: Math.max(0, h - BAR_HEIGHT) });
}

function setBoundsQuietly(b) {
  quietUntil = Date.now() + QUIET_MS;
  win.setBounds(b);
}

function setPinned(value) {
  pinned = value;
  win.setAlwaysOnTop(pinned, 'floating');
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(pinned, { visibleOnFullScreen: true });
  bar.webContents.send('pinned', pinned);
}

// ---------- smooth animation frames ----------
// Animations run once per screen refresh, timed by the hidden ticker view
// (see ticker-preload.js). A plain timer is only a backup in case it stalls.
const frameSubs = new Set();
let lastFrameAt = 0;
let backupTimer = null;
let screenFrames = [];    // timestamps of screen-synced frames in the current animation
let backupFrames = 0;     // frames the backup timer had to fill in

function runFrames(now) {
  for (const cb of [...frameSubs]) cb(now);
}

// Calls cb(now) every frame until the returned stop() is called.
function onEveryFrame(cb) {
  frameSubs.add(cb);
  if (frameSubs.size === 1) {
    screenFrames = [];
    backupFrames = 0;
    ticker.webContents.send('frames', true);
    backupTimer = setInterval(() => {
      const now = performance.now();
      if (now - lastFrameAt > 50) { backupFrames += 1; runFrames(now); }
    }, 16);
  }
  return () => {
    if (!frameSubs.delete(cb) || frameSubs.size) return;
    ticker.webContents.send('frames', false);
    clearInterval(backupTimer);
    reportFrameRate();
  };
}

ipcMain.on('frame', (event) => {
  if (!ticker || event.sender !== ticker.webContents) return;
  lastFrameAt = performance.now();
  if (frameSubs.size) screenFrames.push(lastFrameAt);
  runFrames(lastFrameAt);
});

// Tell the bar how many frames per second the last animation actually ran at.
function reportFrameRate() {
  const n = screenFrames.length;
  if (n < 10) return; // too short to measure
  const fps = ((n - 1) * 1000) / (screenFrames[n - 1] - screenFrames[0]);
  bar.webContents.send('fps', { fps: Math.round(fps * 10) / 10, backup: backupFrames });
}


// ---------- edge docking ----------

// Is there another monitor on the other side of this edge? (Then it's not a real edge.)
function hasNeighbor(edge, display, b) {
  const a = display.bounds;
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  const p = {
    left: { x: a.x - 2, y: cy },
    right: { x: a.x + a.width + 1, y: cy },
    top: { x: cx, y: a.y - 2 },
    bottom: { x: cx, y: a.y + a.height + 1 },
  }[edge];
  return screen.getAllDisplays().some((d) => d.id !== display.id && contains(d.bounds, p));
}

// After the user drops the window: snap it to a nearby edge/corner, or undock it.
function checkDock() {
  if (collapsed || animating || flingTimer) return;
  const b = win.getBounds();
  const display = screen.getDisplayMatching(b);
  const a = display.workArea;

  let h = null;
  let v = null;
  if (b.x <= a.x + SNAP) h = 'left';
  else if (b.x + b.width >= a.x + a.width - SNAP) h = 'right';
  if (b.y <= a.y + SNAP) v = 'top';
  else if (b.y + b.height >= a.y + a.height - SNAP) v = 'bottom';
  if (h && hasNeighbor(h, display, b)) h = null;
  if (v && hasNeighbor(v, display, b)) v = null;

  dock = h || v ? { h, v } : null;
  outsideSince = 0;
  if (!dock) return;

  const n = { ...b };
  if (h === 'left') n.x = a.x;
  if (h === 'right') n.x = a.x + a.width - b.width;
  if (v === 'top') n.y = a.y;
  if (v === 'bottom') n.y = a.y + a.height - b.height;
  if (n.x !== b.x || n.y !== b.y) setBoundsQuietly(n);
}

// Where the little strip/square goes when tucked away.
function stripBounds() {
  const f = fullBounds;
  const a = screen.getDisplayMatching(f).workArea;
  const { h, v } = dock;
  if (h && v) {
    return {
      x: h === 'left' ? a.x : a.x + a.width - CORNER_ARM,
      y: v === 'top' ? a.y : a.y + a.height - CORNER_ARM,
      width: CORNER_ARM,
      height: CORNER_ARM,
    };
  }
  if (h) {
    return { x: h === 'left' ? a.x : a.x + a.width - PEEK, y: f.y, width: PEEK, height: f.height };
  }
  return { x: f.x, y: v === 'top' ? a.y : a.y + a.height - PEEK, width: f.width, height: PEEK };
}

// Cut the tucked-away corner tab into an L that hugs the corner (arms of length `arm`).
let shaped = false;
function shapeCornerTab(arm = CORNER_ARM) {
  if (!CAN_SHAPE || !dock || !dock.h || !dock.v) return;
  shaped = true;
  const A = CORNER_ARM;
  const T = CORNER_THICK;
  const left = dock.h === 'left';
  const top = dock.v === 'top';
  win.setShape([
    { x: left ? 0 : A - T, y: top ? 0 : A - arm, width: T, height: arm }, // arm along the side edge
    { x: left ? 0 : A - arm, y: top ? 0 : A - T, width: arm, height: T }, // arm along the top/bottom edge
  ]);
}

// Back to a normal rectangle. (An empty list would make the window invisible on
// some systems, so use one rectangle far bigger than any screen instead.)
function unshape() {
  if (!shaped) return;
  shaped = false;
  win.setShape([{ x: 0, y: 0, width: 20000, height: 20000 }]);
}

// Move the window, skipping no-op moves (some window systems stall on those).
function moveTo(x, y) {
  x = Math.round(x) || 0;
  y = Math.round(y) || 0;
  const [cx, cy] = win.getPosition();
  if (cx !== x || cy !== y) win.setPosition(x, y);
}

const easeOut = (p) => 1 - Math.pow(1 - p, 3);
const easeInOut = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
// (`|| 0` turns -0 into 0: Electron rejects -0 as a window coordinate.)
const lerp = (a, b, k) => Math.round(a + (b - a) * k) || 0;

// Runs step(k) every frame for `duration` ms, with k going 0 -> 1 along the easing curve.
function tween(duration, ease, step, done) {
  animating = true;
  quietUntil = Infinity;
  const begin = performance.now();
  const stop = onEveryFrame((now) => {
    const p = Math.min(1, (now - begin) / duration);
    step(ease(p));
    if (p >= 1) {
      stop();
      quietUntil = Date.now() + QUIET_MS;
      animating = false;
      if (done) done();
    }
  });
}

// Full-size position just past the docked edge(s), completely off screen.
function offscreenBounds() {
  const f = fullBounds;
  const d = screen.getDisplayMatching(f).bounds;
  const o = { ...f };
  if (dock.h === 'left') o.x = d.x - f.width - 4;
  if (dock.h === 'right') o.x = d.x + d.width + 4;
  if (dock.v === 'top') o.y = d.y - f.height - 4;
  if (dock.v === 'bottom') o.y = d.y + d.height + 4;
  return o;
}

// Style the edge strip for where it is.
let handleHover = false;
function setHandleMode() {
  const { h, v } = dock;
  const mode = h && v ? 'corner' : h ? 'v' : 'h';
  const cx = h === 'right' ? '100%' : '0%';
  const cy = v === 'bottom' ? '100%' : '0%';
  handle.webContents.executeJavaScript(`setMode('${mode}', '${cx}', '${cy}')`).catch(() => {});
}
function setHandleHover(on) {
  if (on === handleHover) return;
  handleHover = on;
  handle.webContents.executeJavaScript(`setHover(${on})`).catch(() => {});
}

// Tuck away: slide the whole window off the edge like a drawer, then grow the strip.
// Is the window really sitting against the edge(s) it thinks it's docked to?
function stillDocked() {
  const b = win.getBounds();
  const a = screen.getDisplayMatching(b).workArea;
  const near = (p, q) => Math.abs(p - q) <= 2;
  if (dock.h === 'left' && !near(b.x, a.x)) return false;
  if (dock.h === 'right' && !near(b.x + b.width, a.x + a.width)) return false;
  if (dock.v === 'top' && !near(b.y, a.y)) return false;
  if (dock.v === 'bottom' && !near(b.y + b.height, a.y + a.height)) return false;
  return true;
}

function collapse() {
  if (collapsed || animating || !dock) return;
  if (!stillDocked()) { checkDock(); return; } // it was moved; re-check before hiding
  fullBounds = win.getBounds();
  overStripSince = 0;
  const from = fullBounds;
  const to = offscreenBounds();
  tween(SLIDE_OUT_MS, easeInOut, (k) => moveTo(lerp(from.x, to.x, k), lerp(from.y, to.y, k)), () => {
    collapsed = true;
    bar.setVisible(false);
    chat.setVisible(false);
    win.setMinimumSize(1, 1);
    win.setResizable(false);
    setHandleMode();
    setHandleHover(false);
    handle.setVisible(true);
    revealStrip();
  });
}

// The strip grows out from the middle of the edge (or the bracket's arms grow out of the corner).
function revealStrip() {
  const s = stripBounds();
  if (dock.h && dock.v) {
    win.setBounds(s);
    layout();
    if (CAN_SHAPE) tween(STRIP_GROW_MS, easeOut, (k) => shapeCornerTab(Math.max(CORNER_THICK, lerp(0, CORNER_ARM, k))));
    return;
  }
  const vertical = !!dock.h;
  tween(STRIP_GROW_MS, easeOut, (k) => {
    if (vertical) {
      const len = Math.max(2, lerp(0, s.height, k));
      win.setBounds({ x: s.x, y: s.y + Math.round((s.height - len) / 2), width: s.width, height: len });
    } else {
      const len = Math.max(2, lerp(0, s.width, k));
      win.setBounds({ x: s.x + Math.round((s.width - len) / 2), y: s.y, width: len, height: s.height });
    }
    layout();
  });
}

// Come back: jump to just off screen at full size, then slide in.
function expand(focus) {
  if (!collapsed || animating) return;
  setHandleHover(false);
  unshape();
  handle.setVisible(false);
  const from = offscreenBounds();
  const to = fullBounds;
  quietUntil = Infinity;
  win.setMinimumSize(...MIN_SIZE);
  win.setBounds(from);
  collapsed = false;
  bar.setVisible(true);
  chat.setVisible(true);
  layout();
  tween(SLIDE_IN_MS, easeOut, (k) => moveTo(lerp(from.x, to.x, k), lerp(from.y, to.y, k)), () => {
    win.setResizable(true);
    outsideSince = 0;
    if (focus) { win.focus(); chat.webContents.focus(); }
  });
}

// Watch the mouse: slide out when it rests on the strip, tuck away when it leaves.
function pollMouse() {
  if (!dock || animating || userMoving || flingTimer || !win.isVisible() || win.isMinimized()) return;
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const near = { x: b.x - 2, y: b.y - 2, width: b.width + 4, height: b.height + 4 };
  const now = Date.now();

  if (collapsed) {
    setHandleHover(contains(near, p));
    if (!contains(near, p)) { overStripSince = 0; return; }
    if (!overStripSince) overStripSince = now;
    if (now - overStripSince >= SHOW_DELAY) expand(false);
    return;
  }

  // Stay open while the mouse is over it, or while you're typing in it.
  if (contains(near, p) || win.isFocused()) { outsideSince = 0; return; }
  if (!outsideSince) outsideSince = now;
  if (now - outsideSince >= HIDE_DELAY) collapse();
}

// Moving/resizing by the user (not by us) -> re-check docking once they let go.
function onUserMoveOrResize() {
  if (collapsed || animating || Date.now() < quietUntil) return;
  userMoving = true;
  clearTimeout(moveTimer);
  moveTimer = setTimeout(endUserMove, 500);
}

function endUserMove() {
  clearTimeout(moveTimer);
  if (!userMoving) return;
  userMoving = false;
  const v = releaseVelocity();
  samples = [];
  if (v && Math.hypot(v.x, v.y) >= FLING_MIN) fling(v);
  else checkDock();
}

// ---------- fling physics ----------

function recordSample() {
  if (collapsed || animating || flingTimer || Date.now() < quietUntil) return;
  const b = win.getBounds();
  const now = performance.now();
  const last = samples[samples.length - 1];
  // A pause or a resize starts a fresh measurement.
  if (last && (now - last.t > 150 || last.w !== b.width || last.h !== b.height)) samples = [];
  samples.push({ x: b.x, y: b.y, w: b.width, h: b.height, t: now });
  if (samples.length > 30) samples.shift();
}

// Speed (px/ms) of the window over the last ~100 ms before you let go.
function releaseVelocity() {
  if (samples.length < 2) return null;
  const last = samples[samples.length - 1];
  if (performance.now() - last.t > 60) return null; // mouse had stopped before letting go
  let ref = samples[samples.length - 2];
  for (const s of samples) {
    if (last.t - s.t <= 100) { ref = s; break; }
  }
  if (ref === last) ref = samples[samples.length - 2];
  const dt = last.t - ref.t;
  if (dt < 8) return null;
  return { x: (last.x - ref.x) / dt, y: (last.y - ref.y) / dt };
}

function stopFling() {
  if (flingTimer) flingTimer();
  flingTimer = null;
}

function fling(v) {
  stopFling();
  dock = null;
  const { width, height } = win.getBounds();
  let { x, y } = win.getBounds();
  let lastTick = performance.now();
  let wallH = null;   // 'left' | 'right' while against that edge
  let wallV = null;   // 'top' | 'bottom'
  let hardest = 0;    // fastest edge impact so far (px/ms)
  quietUntil = Infinity;

  const settle = () => {
    quietUntil = Date.now() + QUIET_MS;
    checkDock();
    if (!dock) return;
    win.blur(); // flung away: let it tuck in once the mouse isn't over it
    if (hardest >= FLING_HARD) collapse();
  };

  flingTimer = onEveryFrame((now) => {
    const dt = Math.min(40, now - lastTick);
    lastTick = now;
    x += v.x * dt;
    y += v.y * dt;

    const b = { x: Math.round(x) || 0, y: Math.round(y) || 0, width, height };
    const display = screen.getDisplayMatching(b);
    const a = display.workArea;
    const hit = (speed) => { hardest = Math.max(hardest, speed); };

    // Screen edges are walls (edges shared with another monitor are not).
    if (x < a.x && !hasNeighbor('left', display, b)) { x = a.x; hit(Math.abs(v.x)); v.x = 0; wallH = 'left'; }
    if (x + width > a.x + a.width && !hasNeighbor('right', display, b)) { x = a.x + a.width - width; hit(Math.abs(v.x)); v.x = 0; wallH = 'right'; }
    if (y < a.y && !hasNeighbor('top', display, b)) { y = a.y; hit(Math.abs(v.y)); v.y = 0; wallV = 'top'; }
    if (y + height > a.y + a.height && !hasNeighbor('bottom', display, b)) { y = a.y + a.height - height; hit(Math.abs(v.y)); v.y = 0; wallV = 'bottom'; }

    moveTo(Math.round(x), Math.round(y));

    if (wallH && wallV) { // reached a corner
      stopFling();
      settle();
      return;
    }

    // Slow down; scraping along an edge slows it much faster.
    const slow = Math.exp(-FRICTION * (wallH || wallV ? WALL_FRICTION : 1) * dt);
    v.x *= slow;
    v.y *= slow;
    if (Math.hypot(v.x, v.y) < 0.05) { stopFling(); settle(); }
  });
}

// ---------- automatic updates (from GitHub releases) ----------
let updateReady = false;

function setupUpdates() {
  if (!app.isPackaged) return; // only the installed app updates itself
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', () => {
    updateReady = true;
    bar.webContents.send('update-ready');
  });
  autoUpdater.on('error', () => { /* offline etc. - try again next time */ });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, UPDATE_CHECK_EVERY);
}

// ---------- show / hide ----------
function showWidget() {
  if (win.isMinimized()) win.restore();
  win.show();
  if (collapsed) { expand(true); return; }
  win.focus();
  chat.webContents.focus();
}

function toggleWidget() {
  if (collapsed) { showWidget(); return; }
  if (win.isVisible() && win.isFocused() && !win.isMinimized()) {
    if (dock) { collapse(); win.blur(); } else win.hide();
  } else showWidget();
}

// ---------- window ----------
function createWindow() {
  const state = loadState();
  pinned = state.pinned !== undefined ? state.pinned : true;
  const bounds = onScreen(state.bounds) ? state.bounds : { width: 420, height: 640 };

  win = new BaseWindow({
    ...bounds,
    minWidth: MIN_SIZE[0],
    minHeight: MIN_SIZE[1],
    frame: false,
    backgroundColor: DARK,
    title: 'Claude Widget',
  });

  // Top strip: our own drag handle + buttons.
  bar = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'bar-preload.js') },
  });
  bar.webContents.loadFile(path.join(__dirname, 'bar.html'));
  bar.webContents.on('did-finish-load', () => {
    bar.webContents.send('pinned', pinned);
    bar.webContents.send('version', app.getVersion());
    if (updateReady) bar.webContents.send('update-ready');
  });

  // Main area: claude.ai, with a persistent session so you stay signed in.
  const ses = session.fromPartition('persist:claude');
  // Look like a normal Chrome browser (some sign-in pages reject "Electron").
  ses.setUserAgent(ses.getUserAgent().replace(/\s*(Electron|claude-widget)\/\S+/g, ''));

  chat = new WebContentsView({ webPreferences: { session: ses } });
  chat.webContents.loadURL(HOME_URL);

  // Open outside links in your normal browser, keep claude.ai + sign-in inside.
  chat.webContents.setWindowOpenHandler(({ url }) => {
    if (isInApp(url)) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
  chat.webContents.on('will-navigate', (event, url) => {
    if (!isInApp(url)) { event.preventDefault(); shell.openExternal(url); }
  });

  // Invisible 1x1 view that times animations to the screen's refresh rate.
  ticker = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'ticker-preload.js'), backgroundThrottling: false },
  });
  ticker.webContents.loadURL('data:text/html,<title>ticker</title>');
  ticker.webContents.on('did-finish-load', () => ticker.webContents.send('frames', frameSubs.size > 0));

  // The coloured strip shown when tucked into an edge.
  handle = new WebContentsView();
  handle.setBackgroundColor(ACCENT);
  handle.webContents.loadFile(path.join(__dirname, 'handle.html'));
  handle.setVisible(false);

  win.contentView.addChildView(ticker); // bottom-most, hidden under the others
  ticker.setBounds({ x: 0, y: 0, width: 1, height: 1 });
  win.contentView.addChildView(bar);
  win.contentView.addChildView(chat);
  win.contentView.addChildView(handle);
  layout();
  setPinned(pinned);

  win.on('resize', () => { layout(); onUserMoveOrResize(); });
  win.on('move', () => { recordSample(); onUserMoveOrResize(); });
  // Grabbing it while it's gliding catches it.
  win.on('will-move', () => { if (flingTimer) { stopFling(); quietUntil = 0; } });
  win.on('moved', endUserMove);     // Windows / macOS: fired when the drag ends
  win.on('resized', endUserMove);
  win.on('close', saveState);

  checkDock();
  setInterval(pollMouse, 100);
}

// ---------- buttons in the bar ----------
ipcMain.on('bar', (_event, cmd) => {
  switch (cmd) {
    case 'pin': setPinned(!pinned); break;
    case 'new': chat.webContents.loadURL(HOME_URL); break;
    case 'back': if (chat.webContents.navigationHistory.canGoBack()) chat.webContents.navigationHistory.goBack(); break;
    case 'reload': chat.webContents.reload(); break;
    case 'hide': win.minimize(); break;
    case 'close': win.close(); break;
    case 'update': if (updateReady) { saveState(); autoUpdater.quitAndInstall(true, true); } break;
  }
});

// ---------- app lifecycle ----------
// Never let an unexpected error freeze the widget behind Electron's error popup.
process.on('uncaughtException', (err) => console.error('Claude Widget error:', err));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Launching it again just brings the existing widget back.
  app.on('second-instance', () => win && showWidget());

  app.whenReady().then(() => {
    createWindow();
    globalShortcut.register(HOTKEY, toggleWidget);
    setupUpdates();
  });

  app.on('activate', () => win && showWidget());
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => globalShortcut.unregisterAll());
}
