// Optional human-paced pointer and typing helpers for the device browser (ticket 04). Pure math: a minimum-jerk
// trajectory along a cubic Bezier, quantized to integer CSS pixels, and bounded per-character typing cadence.

export interface HumanPoint {
  x: number;
  y: number;
}

export interface PointerPathOptions {
  /** Maximum number of segments (the path has segments + 1 points). */
  maxSteps?: number;
  /** Perpendicular bow as a fraction of the start→target distance (default 0.12). */
  curve?: number;
  random?: () => number;
}

export interface TypingDelaysOptions {
  baseMs?: number;
  minMs?: number;
  maxMs?: number;
  random?: () => number;
}

/** Minimum-jerk progress: zero velocity and acceleration at both ends. */
export function minimumJerk(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  return u * u * u * (10 + u * (-15 + 6 * u));
}

function cubic(start: number, c1: number, c2: number, end: number, s: number): number {
  const inv = 1 - s;
  return inv * inv * inv * start + 3 * inv * inv * s * c1 + 3 * inv * s * s * c2 + s * s * s * end;
}

/**
 * A human-like pointer path from `from` to `to`: cubic Bezier with a slight perpendicular bow, sampled with a
 * minimum-jerk velocity profile, rounded to integer CSS pixels. The last point is exactly the rounded target, and
 * there is always at least one intermediate point when start and target differ.
 */
export function humanPointerPath(from: HumanPoint, to: HumanPoint, options: PointerPathOptions = {}): HumanPoint[] {
  const start = { x: Math.round(from.x), y: Math.round(from.y) };
  const end = { x: Math.round(to.x), y: Math.round(to.y) };
  if (start.x === end.x && start.y === end.y) return [start];
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distance = Math.hypot(dx, dy);
  const maxSteps = Math.max(2, Math.floor(options.maxSteps ?? 24));
  const segments = Math.min(maxSteps, Math.max(2, Math.round(distance / 45)));
  const random = options.random ?? Math.random;
  const sign = random() < 0.5 ? -1 : 1;
  const bow = distance * (options.curve ?? 0.12) * sign;
  const nx = distance === 0 ? 0 : -dy / distance;
  const ny = distance === 0 ? 0 : dx / distance;
  const c1 = { x: start.x + dx / 3 + nx * bow, y: start.y + dy / 3 + ny * bow };
  const c2 = { x: start.x + (dx * 2) / 3 + nx * bow, y: start.y + (dy * 2) / 3 + ny * bow };
  const points: HumanPoint[] = [start];
  for (let i = 1; i <= segments; i++) {
    const progress = i === segments ? 1 : minimumJerk(i / segments);
    if (i === segments) {
      points.push(end);
    } else {
      points.push({
        x: Math.round(cubic(start.x, c1.x, c2.x, end.x, progress)),
        y: Math.round(cubic(start.y, c1.y, c2.y, end.y, progress)),
      });
    }
  }
  return points;
}

/** Per-character typing pauses with bounded cadence variation, slightly slower on spaces and punctuation. */
export function humanTypingDelays(text: string, options: TypingDelaysOptions = {}): number[] {
  const base = options.baseMs ?? 62;
  const min = options.minMs ?? 28;
  const max = Math.max(min, options.maxMs ?? 140);
  const random = options.random ?? Math.random;
  return [...text].map((char) => {
    let delay = base + (random() * 2 - 1) * 26;
    if (char === " ") delay += 18;
    else if (/[.,;:!?]/.test(char)) delay += 32;
    else if (/[A-Z@#]/.test(char)) delay += 16;
    return Math.round(Math.min(max, Math.max(min, delay)));
  });
}

/** A bounded human-like delay between mouse down and mouse up. */
export function humanClickDelay(random: () => number = Math.random): number {
  return Math.round(35 + random() * 45);
}
