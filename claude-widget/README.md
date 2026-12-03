# Claude Widget

A small floating window for claude.ai that you can drag anywhere on your screen,
so you don't need a whole browser tab open.

- **Drag** the top bar to move it; drag any edge to resize.
- **Stays on top** of other windows (toggle with the 📌 button).
- **Ctrl+Shift+Space** (Windows/Linux) or **Cmd+Shift+Space** (Mac) shows/hides it from anywhere.
- **Hides on screen edges:** drag it against any edge or corner and it slides off the screen
  when your mouse leaves, leaving a glowing orange strip (or an L-shaped bracket in a corner). Point at the strip to slide it back out.
  If you clicked into it, it stays open until you click somewhere else. Drag it away from the edge to undock.
- **Fling it:** let go of the bar while the mouse is still moving and it keeps gliding.
  If it glides into an edge it docks there; flung hard enough, it slams in and hides straight away.
  Diagonal flings scrape along an edge into the corner.
  Grab it mid-glide to catch it. Animations are synced to your monitor's refresh rate.
- **Turn into the real Claude app:** the ⤢ button opens the chat you're on in the Claude desktop app
  (Windows), in the same spot and size, and the widget hides. Click the orange **↩ Widget** tab on the
  app's top edge (or minimize the app, or press the hotkey) to turn back. Use this for things only the
  app can do, like watching Claude use its browser. Without the app installed, it opens the chat in your browser.
- Remembers where you put it and keeps you signed in.
- Uses your normal Claude account, so it needs no API key and costs nothing extra.

Buttons: ← back · + new chat · ↻ reload · ⤢ real Claude app · 📌 keep on top · – minimize · × quit

## Install

Download **Claude-Widget-Setup-x.y.z.exe** from the
[Claude Widget release](https://github.com/YUWR-MUTHA/Little-Projects/releases/tag/claude-widget)
and run it. (It isn't signed, so Windows may say "Windows protected your PC": click
More info, then Run anyway.)

## Updates

The installed widget checks for a new version every hour and downloads it in the background.
When one is ready, an orange **Update** button appears in the bar. Click it to restart into the
new version, or just keep going and it installs the next time you quit.

To publish a new version: bump `version` in `package.json` and push to `main`.
GitHub Actions (`.github/workflows/claude-widget-release.yml`) builds the installer and
uploads it to the release. Updates need this repository to be public.

## Run from source (for development)

You need [Node.js](https://nodejs.org) (LTS). In this folder:

```bash
npm install
```

On newer npm, if it warns about `electron` install scripts, also run:

```bash
npm install-scripts approve electron
```

```bash
node node_modules/electron/install.js
```

```bash
npm start
```

## Signing in

Signing in with your **email** works best. **"Continue with Google"** may be refused
by Google because it doesn't allow sign-in from apps like this one. If so, use the email option with your
Google address. Claude will email you a login link or code.
