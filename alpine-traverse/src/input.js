// Live input: WASD steps, mouse look (pointer lock when available), left
// mouse to hold the axe, R to restart.
const SENS = 0.0021; // radians per pixel of mouse travel

export class Input {
  constructor(canvas) {
    this.canvas = canvas;
    this.keys = new Set();
    this.dx = 0; this.dy = 0;
    this.axe = false;
    this.restart = false;
    this.activity = false; // set by any live input; used to take over from a replay
    this.onGesture = null;
    this.onKey = null;
    const move = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
    addEventListener('keydown', (e) => {
      if (e.repeat) return;
      if (move.has(e.code)) { this.keys.add(e.code); this.activity = true; e.preventDefault(); }
      else if (e.code === 'KeyR') { this.restart = true; this.activity = true; }
      else if (this.onKey) this.onKey(e);
      if (this.onGesture) this.onGesture();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => { this.keys.clear(); this.axe = false; });
    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (document.pointerLockElement !== canvas && canvas.requestPointerLock) {
        try { const p = canvas.requestPointerLock({ unadjustedMovement: true }); if (p && p.catch) p.catch(() => canvas.requestPointerLock()); } catch { /* not available */ }
      }
      this.axe = true; this.activity = true;
      if (this.onGesture) this.onGesture();
    });
    addEventListener('mouseup', (e) => { if (e.button === 0) this.axe = false; });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    addEventListener('mousemove', (e) => {
      const locked = document.pointerLockElement === canvas;
      if (!locked && e.target !== canvas) { this.lastX = null; return; }
      // Locked: relative motion. Not locked yet: follow the cursor over the canvas.
      let mx = e.movementX, my = e.movementY;
      if (!locked) {
        mx = this.lastX == null ? 0 : e.clientX - this.lastX; my = this.lastX == null ? 0 : e.clientY - this.lastY;
        this.lastX = e.clientX; this.lastY = e.clientY;
      } else this.lastX = null;
      // Browsers can report one huge jump when the pointer lock engages.
      if (Math.abs(mx) > 300 || Math.abs(my) > 300) return;
      this.dx += mx; this.dy += my;
      if (Math.abs(mx) + Math.abs(my) > 2) this.activity = true;
    });
  }

  // Fill an input frame for one tick; mouse travel is consumed.
  sample(inp) {
    const k = this.keys;
    inp.fwd = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0);
    inp.strafe = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
    inp.yaw = -this.dx * SENS; inp.pitch = -this.dy * SENS;
    this.dx = 0; this.dy = 0;
    inp.axe = this.axe;
    inp.restart = this.restart;
    this.restart = false;
    return inp;
  }
}
