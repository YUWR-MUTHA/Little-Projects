// Runs in a tiny hidden view. While an animation is playing, it sends a 'frame'
// message on every screen refresh (requestAnimationFrame), so the widget moves
// in step with your monitor instead of with Windows' coarse ~15.6 ms timers.
const { ipcRenderer } = require('electron');

let running = false;

function loop() {
  if (!running) return;
  ipcRenderer.send('frame');
  requestAnimationFrame(loop);
}

ipcRenderer.on('frames', (_event, on) => {
  const start = on && !running;
  running = on;
  if (start) requestAnimationFrame(loop);
});
