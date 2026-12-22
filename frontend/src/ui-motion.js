// @ts-check
/**
 * Shared damped-spring physics engine (same feel as the Dynamic Island sidebar).
 * Zero external dependencies and zero DOM mutations.
 */

/**
 * @typedef {object} SpringState
 * @property {number} x
 * @property {number} v
 * @property {number} target
 * @property {number} k
 * @property {number} c
 * @property {number} eps
 */

/**
 * Detects whether reduced motion is currently active.
 * @returns {boolean}
 */
export function prefersReducedMotion() {
  if (typeof document !== 'undefined') {
    if (document.body && document.body.classList && document.body.classList.contains('reduce-motion')) return true;
    if (document.documentElement && document.documentElement.classList && document.documentElement.classList.contains('reduce-motion')) return true;
  }
  try {
    return !!(
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  } catch (_) {
    return false;
  }
}

/**
 * @param {number} initial
 * @param {number} stiffness
 * @param {number} damping
 * @param {number} [epsilon=0.002]
 * @returns {SpringState}
 */
export function createSpring(initial, stiffness, damping, epsilon = 0.002) {
  return {
    x: initial,
    v: 0,
    target: initial,
    k: stiffness,
    c: damping,
    eps: epsilon,
  };
}

/**
 * Advances a damped spring by `dt` seconds with adaptive sub-stepping for
 * consistent feel across 30/60/120/144Hz monitors.
 *
 * @param {SpringState} s
 * @param {number} dt
 * @returns {boolean} True if still moving, false once settled.
 */
export function stepSpring(s, dt) {
  const steps = dt > 0.014 ? 2 : 1;
  const h = dt / steps;
  for (let i = 0; i < steps; i++) {
    const acc = -s.k * (s.x - s.target) - s.c * s.v;
    s.v += acc * h;
    s.x += s.v * h;
  }
  if (Math.abs(s.x - s.target) < s.eps && Math.abs(s.v) < s.eps * 12) {
    s.x = s.target;
    s.v = 0;
    return false;
  }
  return true;
}

export const UIMotion = {
  createSpring,
  stepSpring,
  prefersReducedMotion,
};
