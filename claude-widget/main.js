const {
  app, BaseWindow, WebContentsView, globalShortcut, ipcMain, shell, session, screen,
} = require('electron');
const path = require('path');
const fs = require('fs');

const BAR_HEIGHT = 32;
const HOTKEY = 'CommandOrControl+Shift+Space';
const HOME_URL = 'https://claude.ai/new';
// Hosts allowed to load inside the widget (claude.ai itself plus sign-in providers).
const IN_APP_HOSTS = ['claude.ai', 'anthropic.com', 'accounts.google.com', 'appleid.apple.com'];

let win, bar, chat;
let pinned = true;

// ---------- remember position / size between launches ----------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return {}; }
}

function saveState() {
  try {
    fs.writeFileSync(stateFile(), JSON.stringify({ bounds: win.getBounds(), pinned }));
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

function layout() {
  const [w, h] = win.getContentSize();
  bar.setBounds({ x: 0, y: 0, width: w, height: BAR_HEIGHT });
  chat.setBounds({ x: 0, y: BAR_HEIGHT, width: w, height: Math.max(0, h - BAR_HEIGHT) });
}

function setPinned(value) {
  pinned = value;
  win.setAlwaysOnTop(pinned, 'floating');
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(pinned, { visibleOnFullScreen: true });
  bar.webContents.send('pinned', pinned);
}

function showWidget() {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  chat.webContents.focus();
}

function toggleWidget() {
  if (win.isVisible() && win.isFocused() && !win.isMinimized()) win.hide();
  else showWidget();
}

// ---------- window ----------
function createWindow() {
  const state = loadState();
  pinned = state.pinned !== undefined ? state.pinned : true;
  const bounds = onScreen(state.bounds) ? state.bounds : { width: 420, height: 640 };

  win = new BaseWindow({
    ...bounds,
    minWidth: 300,
    minHeight: 250,
    frame: false,
    backgroundColor: '#262624',
    title: 'Claude Widget',
  });

  // Top strip: our own drag handle + buttons.
  bar = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'bar-preload.js') },
  });
  bar.webContents.loadFile(path.join(__dirname, 'bar.html'));
  bar.webContents.on('did-finish-load', () => bar.webContents.send('pinned', pinned));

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

  win.contentView.addChildView(bar);
  win.contentView.addChildView(chat);
  layout();
  setPinned(pinned);

  win.on('resize', layout);
  win.on('close', saveState);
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
  }
});

// ---------- app lifecycle ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Launching it again just brings the existing widget back.
  app.on('second-instance', () => win && showWidget());

  app.whenReady().then(() => {
    createWindow();
    globalShortcut.register(HOTKEY, toggleWidget);
  });

  app.on('activate', () => win && showWidget());
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => globalShortcut.unregisterAll());
}
