// Human-like mouse path: cubic Bezier with eased progress and small jitter.
// Pure functions so they can be unit-tested without X11.

export function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

// Deterministic PRNG (mulberry32) so tests and replays are reproducible.
export function makeRng(seed = 1) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build a curved path from (x1,y1) to (x2,y2).
 * Returns [{x,y,delayMs}] including the exact endpoint as the last point.
 * Progress along the path is monotonic (eased), speed rises then falls,
 * and control points bow perpendicular to the straight line.
 */
export function bezierPath(x1, y1, x2, y2, opts = {}) {
  const rng = opts.rng || Math.random;
  const dist = Math.hypot(x2 - x1, y2 - y1);
  const steps = opts.steps || Math.max(12, Math.min(90, Math.round(dist / 14)));
  const bow = opts.bow ?? Math.min(140, dist * (0.12 + rng() * 0.18));
  const dir = rng() < 0.5 ? -1 : 1;
  // Perpendicular unit vector.
  const px = dist === 0 ? 0 : (-(y2 - y1) / dist) * dir;
  const py = dist === 0 ? 0 : ((x2 - x1) / dist) * dir;
  const c1 = {
    x: x1 + (x2 - x1) * (0.25 + rng() * 0.15) + px * bow * (0.7 + rng() * 0.6),
    y: y1 + (y2 - y1) * (0.25 + rng() * 0.15) + py * bow * (0.7 + rng() * 0.6),
  };
  const c2 = {
    x: x1 + (x2 - x1) * (0.65 + rng() * 0.15) + px * bow * (0.4 + rng() * 0.6),
    y: y1 + (y2 - y1) * (0.65 + rng() * 0.15) + py * bow * (0.4 + rng() * 0.6),
  };
  const totalMs = opts.durationMs || Math.max(220, Math.min(1400, dist * 1.6));
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = easeInOutCubic(i / steps);
    const mt = 1 - t;
    let x = mt ** 3 * x1 + 3 * mt ** 2 * t * c1.x + 3 * mt * t ** 2 * c2.x + t ** 3 * x2;
    let y = mt ** 3 * y1 + 3 * mt ** 2 * t * c1.y + 3 * mt * t ** 2 * c2.y + t ** 3 * y2;
    if (i < steps) {
      // Small hand jitter, fading near the target so landing is precise.
      const j = (1 - t) * 1.6;
      x += (rng() - 0.5) * 2 * j;
      y += (rng() - 0.5) * 2 * j;
    } else {
      x = x2; y = y2;
    }
    points.push({ x: Math.round(x), y: Math.round(y), delayMs: Math.round(totalMs / steps) });
  }
  return points;
}
