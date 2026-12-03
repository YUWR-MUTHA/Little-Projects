# Claude Widget

A small floating window for claude.ai that you can drag anywhere on your screen,
so you don't need a whole browser tab open.

- **Drag** the top bar to move it; drag any edge to resize.
- **Stays on top** of other windows (toggle with the 📌 button).
- **Ctrl+Shift+Space** (Windows/Linux) or **Cmd+Shift+Space** (Mac) shows/hides it from anywhere.
- **Hides on screen edges:** drag it against any edge or corner and it tucks away into a
  thin orange strip when your mouse leaves. Point at the strip to slide it back out.
  If you clicked into it, it stays open until you click somewhere else. Drag it away from the edge to undock.
- Remembers where you put it and keeps you signed in.
- Uses your normal Claude account, so it needs no API key and costs nothing extra.

Buttons: ← back · + new chat · ↻ reload · 📌 keep on top · – minimize · × quit

## Run it

You need [Node.js](https://nodejs.org) (the LTS version) installed. Then, in a terminal:

```bash
git clone https://github.com/YUWR-MUTHA/Little-Projects.git
```

```bash
cd Little-Projects/claude-widget
```

```bash
npm install
```

Newer versions of npm don't let Electron finish setting itself up until you approve it.
If `npm install` printed an `install-scripts` warning about `electron`, run these two:

```bash
npm install-scripts approve electron
```

```bash
node node_modules/electron/install.js
```

Then start it:

```bash
npm start
```

After the first time, you only need `npm start` from the `claude-widget` folder.

## Make it a double-click app (optional)

```bash
npx electron-builder --win
```

(On Mac use `--mac`.)

This builds an installer in the `dist/` folder (`.dmg` on Mac, `.exe` on Windows).
The app isn't signed, so the first time you open it:
- **Mac:** right-click the app → Open → Open.
- **Windows:** "Windows protected your PC" → More info → Run anyway.

## Signing in

Signing in with your **email** works best. **"Continue with Google"** may be refused
by Google because it doesn't allow sign-in from apps like this one. If so, use the email option with your
Google address. Claude will email you a login link or code.
