const {
  app, BaseWindow, BrowserWindow, WebContentsView, globalShortcut, ipcMain, shell, session, screen,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { watchClaudeApp } = require('./claude-app');

// Don't let Chromium pause screen refreshes for windows it thinks are covered or hidden:
// the frame clock needs them every refresh while something is moving.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

const BAR_HEIGHT = 32;
const MIN_SIZE = [300, 250];
const HOTKEY = 'CommandOrControl+Shift+Space';
const HOME_URL = 'https://claude.ai/new';
// Hosts allowed to load inside the widget (claude.ai itself plus sign-in providers).
const IN_APP_HOSTS = ['claude.ai', 'anthropic.com', 'accounts.google.com', 'appleid.apple.com'];

// Edge docking
const SNAP = 30;          // px from a screen edge that counts as "docked"
const PEEK = 6;           // thickness of the strip left showing on an edge
const CORNER_ARM = 46;    // length of each arm of the L-shaped corner tab
const TAB_GLOW = 14;      // extra transparent room around the strip for its glow
const SLIDE_OUT_MS = 280; // sliding off the screen edge
const SLIDE_IN_MS = 260;  // sliding back in
const BACK_TAB = [118, 26]; // the "↩ Widget" tab shown over the Claude app
const PLACE_AGAIN_AT = [500, 1500]; // ms after the app shows up: re-check its spot and size
const BACK_TAB_SETTLE = 120; // ms the app window must sit still before the tab comes back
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

let win, bar, chat, tab, ticker; // tab = the transparent overlay that draws the edge strip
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
    const bounds = appLink ? appLink.bounds : collapsed ? fullBounds : win.getBounds();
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

// The area of the strip/corner tab you point at to bring the widget back.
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

// ---------- the frame clock ----------
// An invisible 1x1 window that times animations to the screen's refresh rate.
// It lives in its own always-visible window: Windows stops screen refreshes for a
// window that is hidden or off screen, which the widget is while it slides in and out.
function createTicker() {
  ticker = new BrowserWindow({
    show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, thickFrame: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true,
    webPreferences: { preload: path.join(__dirname, 'ticker-preload.js'), backgroundThrottling: false },
  });
  ticker.setIgnoreMouseEvents(true);
  ticker.setAlwaysOnTop(true, 'screen-saver');
  ticker.webContents.loadURL('data:text/html,<title>ticker</title><body style="background:transparent">');
  ticker.webContents.on('did-finish-load', () => ticker.webContents.send('frames', frameSubs.size > 0));
  placeTicker();
  ticker.showInactive();
  screen.on('display-metrics-changed', placeTicker);
  screen.on('display-removed', placeTicker);
}

// Keep it in the top-left corner of the main monitor (the one Windows syncs to).
function placeTicker() {
  if (!ticker || ticker.isDestroyed()) return;
  const a = screen.getPrimaryDisplay().bounds;
  ticker.setBounds({ x: a.x, y: a.y, width: 1, height: 1 });
}

// ---------- the edge strip (a separate, fully transparent, click-through overlay) ----------
function createTab() {
  tab = new BrowserWindow({
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    thickFrame: false,   // no Windows minimum size / resize border
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
  });
  tab.setIgnoreMouseEvents(true); // never blocks clicks; hovering is detected by watching the mouse
  tab.loadFile(path.join(__dirname, 'handle.html'));
}

// Where the overlay window goes: the strip plus transparent room for its glow.
function tabBounds() {
  const f = fullBounds;
  const a = screen.getDisplayMatching(f).workArea;
  const { h, v } = dock;
  const T = PEEK + TAB_GLOW;
  if (h && v) {
    const S = CORNER_ARM + TAB_GLOW;
    return { x: h === 'left' ? a.x : a.x + a.width - S, y: v === 'top' ? a.y : a.y + a.height - S, width: S, height: S };
  }
  if (h) return { x: h === 'left' ? a.x : a.x + a.width - T, y: f.y, width: T, height: f.height };
  return { x: f.x, y: v === 'top' ? a.y : a.y + a.height - T, width: f.width, height: T };
}

const runInTab = (js) => (tab && !tab.isDestroyed() ? tab.webContents.executeJavaScript(js).catch(() => {}) : Promise.resolve());

function showTab() {
  const { h, v } = dock;
  const mode = h && v ? 'corner' : h ? 'v' : 'h';
  placeTab();
  tab.setAlwaysOnTop(true, 'floating');
  runInTab(`showStrip(${JSON.stringify({ mode, h, v, thick: PEEK, arm: CORNER_ARM })})`).then(() => {
    tab.showInactive();
    placeTab(); // check again once shown: Windows may only enforce its size limits then
  });
}

// Put the strip window against the edge. Windows can refuse very thin windows and make
// them bigger than asked; if that happens, shift it back so it still ends exactly at the
// screen edge (otherwise the strip itself lands off screen and only its glow shows).
function placeTab() {
  const want = tabBounds();
  tab.setBounds(want);
  const got = tab.getBounds();
  if (got.width === want.width && got.height === want.height && got.x === want.x && got.y === want.y) return;
  const dw = got.width - want.width;
  const dh = got.height - want.height;
  let x = want.x;
  let y = want.y;
  if (dock.h === 'right') x = want.x - dw;
  else if (!dock.h) x = want.x - Math.round(dw / 2);
  if (dock.v === 'bottom') y = want.y - dh;
  else if (!dock.v) y = want.y - Math.round(dh / 2);
  tab.setPosition(x || 0, y || 0);
}

function hideTab() {
  setTabHover(false);
  if (tab && !tab.isDestroyed()) tab.hide();
}

let tabHover = false;
function setTabHover(on) {
  if (on === tabHover) return;
  tabHover = on;
  runInTab(`setHover(${on})`);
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
    win.hide();  // fully off screen now; hide it so nothing is left behind
    showTab();
  });
}

// Come back: the window is waiting just off screen at full size; slide it in.
function expand(focus) {
  if (!collapsed || animating) return;
  hideTab();
  const from = offscreenBounds();
  const to = fullBounds;
  quietUntil = Infinity;
  win.setBounds(from);
  collapsed = false;
  win.showInactive();
  if (pinned) win.setAlwaysOnTop(true, 'floating');
  tween(SLIDE_IN_MS, easeOut, (k) => moveTo(lerp(from.x, to.x, k), lerp(from.y, to.y, k)), () => {
    outsideSince = 0;
    if (focus) { win.focus(); chat.webContents.focus(); }
  });
}

// Watch the mouse: slide out when it rests on the strip, tuck away when it leaves.
function pollMouse() {
  if (!dock || animating || userMoving || flingTimer) return;
  const p = screen.getCursorScreenPoint();
  const now = Date.now();

  if (collapsed) {
    const s = stripBounds();
    const over = contains({ x: s.x - 2, y: s.y - 2, width: s.width + 4, height: s.height + 4 }, p);
    setTabHover(over);
    if (!over) { overStripSince = 0; return; }
    if (!overStripSince) overStripSince = now;
    if (now - overStripSince >= SHOW_DELAY) expand(false);
    return;
  }

  if (!win.isVisible() || win.isMinimized()) return;
  const b = win.getBounds();
  const near = { x: b.x - 2, y: b.y - 2, width: b.width + 4, height: b.height + 4 };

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

// ---------- turn into the real Claude desktop app and back ----------
// The widget hides and the Claude app opens on the same chat, in the same spot and size.
// A small "↩ Widget" tab floats on the app's top edge to turn it back.
let appLink = null; // while the real Claude app is standing in for the widget

const hasClaudeApp = () => process.platform === 'win32' && !!app.getApplicationNameForProtocol('claude://');
const toDip = (r) => (process.platform === 'win32' ? screen.screenToDipRect(null, r) : r);
const toPhysical = (r) => (process.platform === 'win32' ? screen.dipToScreenRect(null, r) : r);

function intoClaudeApp() {
  if (appLink || animating) return;
  if (flingTimer) stopFling();
  const page = new URL(chat.webContents.getURL() || HOME_URL);
  if (!hasClaudeApp()) { // no desktop app: the browser is the next best thing
    shell.openExternal(page.href);
    return;
  }
  if (collapsed) { hideTab(); collapsed = false; win.setBounds(fullBounds); }
  const bounds = win.getBounds();
  appLink = {
    bounds, dock, pinned,
    target: toPhysical(bounds),
    started: Date.now(),
    placedAt: 0,  // when we first put the app window in place
    lastRect: null,
  };
  dock = null;
  win.hide();
  // Open the chat you're on (or a new one if you're not in a chat).
  const where = /^\/(chat|project)\//.test(page.pathname) ? page.pathname : '/new';
  shell.openExternal('claude://claude.ai' + where);
  appLink.helper = watchClaudeApp(onClaudeApp);
}

function onClaudeApp({ state, front, rect }) {
  const link = appLink;
  if (!link) return;
  const now = Date.now();
  if (state === 'error' || (state !== 'shown' && !link.placedAt && now - link.started > 20000)) {
    backToWidget(false); // the app never showed up
    return;
  }
  if (state === 'shown') {
    // Put it where the widget was, then check twice more in case the app was still
    // restoring its own saved size while it started up. After that, leave it alone.
    if (!link.placedAt) { link.placedAt = now; link.placeTimes = PLACE_AGAIN_AT.slice(); link.helper.place(link.target); }
    if (link.placeTimes.length && now - link.placedAt >= link.placeTimes[0]) {
      link.placeTimes.shift();
      const t = link.target;
      if (rect.x !== t.x || rect.y !== t.y || rect.width !== t.width || rect.height !== t.height) link.helper.place(t);
    }
    const r = toDip(rect);
    const moved = link.lastRect && (r.x !== link.lastRect.x || r.y !== link.lastRect.y ||
      r.width !== link.lastRect.width || r.height !== link.lastRect.height);
    link.lastRect = r;
    if (moved) {
      // Being dragged or resized: tuck the tab away so it doesn't trail behind,
      // and bring it back as soon as the window settles.
      hideBackTab();
      clearTimeout(link.settle);
      link.settle = setTimeout(() => { if (appLink === link) showBackTab(link.lastRect, link.front); }, BACK_TAB_SETTLE);
    } else if (!link.settle || now - link.movedAt > BACK_TAB_SETTLE) {
      showBackTab(r, front);
    }
    if (moved) link.movedAt = now;
    link.front = front;
  } else {
    hideBackTab();
    // The app was minimized or closed after it was up: come back as the widget.
    if (link.placedAt && now - link.placedAt > 2500) backToWidget(false);
  }
}

function backToWidget(minimizeApp) {
  const link = appLink;
  if (!link) return;
  appLink = null;
  clearTimeout(link.settle);
  hideBackTab();
  if (minimizeApp) link.helper.minimize();
  link.helper.stop();
  // Come back in the app's spot and size, so it really feels like one window.
  const r = link.lastRect && onScreen(link.lastRect) ? link.lastRect : link.bounds;
  win.setBounds({ x: r.x, y: r.y, width: Math.max(MIN_SIZE[0], r.width), height: Math.max(MIN_SIZE[1], r.height) });
  setPinned(link.pinned);
  win.show();
  win.focus();
  chat.webContents.reload(); // pick up anything you did in the app
  quietUntil = Date.now() + QUIET_MS;
  outsideSince = 0;
  dock = null;
  checkDock();
}

let backTab = null;
function createBackTab() {
  backTab = new BrowserWindow({
    show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, thickFrame: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true,
  });
  backTab.setAlwaysOnTop(true, 'pop-up-menu');
  backTab.loadFile(path.join(__dirname, 'back.html'));
  // The page asks to go back by changing its title (no extra plumbing needed).
  backTab.webContents.on('page-title-updated', (event, title) => {
    event.preventDefault();
    if (title.startsWith('back')) backToWidget(true);
  });
}

function showBackTab(r, front) {
  if (!backTab || backTab.isDestroyed()) return;
  if (!front) { hideBackTab(); return; } // only over the app while you're using it
  const b = { x: Math.round(r.x + r.width / 2 - BACK_TAB[0] / 2), y: Math.round(r.y + 6), width: BACK_TAB[0], height: BACK_TAB[1] };
  const c = backTab.getBounds();
  if (c.x !== b.x || c.y !== b.y || c.width !== b.width || c.height !== b.height) backTab.setBounds(b);
  if (!backTab.isVisible()) { backTab.webContents.executeJavaScript('pop()').catch(() => {}); backTab.showInactive(); }
}

function hideBackTab() {
  if (backTab && !backTab.isDestroyed() && backTab.isVisible()) backTab.hide();
}

// ---------- show / hide ----------
function showWidget() {
  if (collapsed) { expand(true); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  chat.webContents.focus();
}

function toggleWidget() {
  if (appLink) { backToWidget(true); return; }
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
  // Pages that need the room of the full Claude (like settings) grow it automatically.
  chat.webContents.on('will-navigate', (event, url) => {
    if (!isInApp(url)) { event.preventDefault(); shell.openExternal(url); }
  });

  createTicker();
  createBackTab();
  win.contentView.addChildView(bar);
  win.contentView.addChildView(chat);
  layout();
  setPinned(pinned);

  win.on('resize', () => { layout(); onUserMoveOrResize(); });
  win.on('move', () => { recordSample(); onUserMoveOrResize(); });
  // Grabbing it while it's gliding catches it.
  win.on('will-move', () => { if (flingTimer) { stopFling(); quietUntil = 0; } });
  win.on('moved', endUserMove);     // Windows / macOS: fired when the drag ends
  win.on('resized', endUserMove);
  win.on('close', saveState);
  win.on('closed', () => {
    if (appLink) { appLink.helper.stop(); appLink = null; }
    for (const w of [tab, ticker, backTab]) if (w && !w.isDestroyed()) w.destroy();
  });

  createTab();

  checkDock();
  setInterval(pollMouse, 100);
}

// ---------- buttons in the bar ----------
ipcMain.on('bar', (_event, cmd) => {
  switch (cmd) {
    case 'pin': setPinned(!pinned); break;
    case 'app': intoClaudeApp(); break;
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
