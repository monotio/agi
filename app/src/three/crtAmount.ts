/** Stage ranges shared by the shader and pointer mapping. */
export const CRT_STAGES = {
  phosphor: [0, 0.3],
  light: [0.3, 0.7],
  glass: [0.7, 1],
} as const;

/** Full tube geometry, measured in centred frame coordinates. */
export const CRT_GLASS = { curveX: 0.035, curveY: 0.045, overscan: 0.04, cornerRadius: 0.03 };

/** Cubic smoothstep, matching TSL's smoothstep at each stage boundary. */
export function crtStage(amount: number, start: number, end: number): number {
  const t = Math.min(1, Math.max(0, (amount - start) / (end - start)));
  return t * t * (3 - 2 * t);
}

/** Top-left screen UV to the frame position sampled by the CRT, unclamped. */
function crtFramePosition(u: number, v: number, amount: number): { x: number; y: number } {
  const glass = crtStage(amount, ...CRT_STAGES.glass);
  const cx = u * 2 - 1;
  const cy = v * 2 - 1;
  const overscan = CRT_GLASS.overscan * glass;
  const scale = (1 + overscan) * (1 + 2 * overscan);
  const x = ((cx * (1 + cy * cy * CRT_GLASS.curveX * glass) * scale + 1) / 2) * 320;
  const y = ((cy * (1 + cx * cx * CRT_GLASS.curveY * glass) * scale + 1) / 2) * 200;
  return { x, y };
}

/** Where the CRT shows a frame position, on a 320x200 screen: what `crtFramePosition` undoes. */
export function crtScreenPoint(x: number, y: number, amount: number): { x: number; y: number } {
  let u = x / 320;
  let v = y / 200;
  // The glass moves a point by a few percent, so each step leaves about a fifth of the error.
  for (let step = 0; step < 6; step++) {
    const at = crtFramePosition(u, v, amount);
    u += (x - at.x) / 320;
    v += (y - at.y) / 200;
  }
  return { x: u * 320, y: v * 200 };
}

/** Top-left screen UV to the frame sampled by the CRT; border clicks are outside. */
export function crtFramePoint(
  u: number,
  v: number,
  amount: number,
): { x: number; y: number } | null {
  const point = crtFramePosition(u, v, amount);
  if (point.x < 0 || point.x >= 320 || point.y < 0 || point.y >= 200) return null;
  return point;
}

/**
 * The frame pixel a screen UV lands on under the CRT, clamped to the frame:
 * Intuition's own pointer never leaves the screen, so the menu strip reads the
 * edge rows even when the glass puts the pointer past them.
 */
export function crtFramePixel(u: number, v: number, amount: number): { x: number; y: number } {
  const point = crtFramePosition(u, v, amount);
  return {
    x: Math.min(319, Math.max(0, Math.floor(point.x))),
    y: Math.min(199, Math.max(0, Math.floor(point.y))),
  };
}
