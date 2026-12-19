#!/usr/bin/env node
// Generates apps/macos/Rei/Chat/BotArt.swift from the built-in bot artwork in
// apps/web/src/components/BotAvatar.tsx, so macOS draws the same six cut-paper bots as web.
// Run from anywhere: `node apps/macos/tools/generate-bots.mjs`. The generated file is checked in.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const source = readFileSync(join(root, "apps/web/src/components/BotAvatar.tsx"), "utf8");
const out = join(here, "../Rei/Chat/BotArt.swift");

const art = source.match(/const ART: Record<BotId, ReactNode> = \{([\s\S]*?)\n\};/);
if (!art) throw new Error("Could not find ART in BotAvatar.tsx");
const bots = [...art[1].matchAll(/^ {2}(\w+): \(\n\s*<>([\s\S]*?)<\/>\n\s*\),/gm)];
if (bots.length === 0) throw new Error("No bots found");

const fmt = (v) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};

// Standard W3C SVG 1.1 Appendix F.6 endpoint-to-center arc converted to cubic Bézier segments.
function arcToCubics(x1, y1, rxIn, ryIn, phiDeg, largeArcFlag, sweepFlag, x2, y2) {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (x1 === x2 && y1 === y2) return [];
  if (rx === 0 || ry === 0) return [{ kind: "line", x: x2, y: y2 }];

  const phi = (phiDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;

  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) {
    const s = Math.sqrt(lam);
    rx *= s;
    ry *= s;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = rx2 * y1p2 + ry2 * x1p2;
  const sign = largeArcFlag === sweepFlag ? -1 : 1;
  const coef = den === 0 ? 0 : sign * Math.sqrt(num / den);
  const cxp = (coef * (rx * y1p)) / ry;
  const cyp = (coef * -(ry * x1p)) / rx;
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const angle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    let a = Math.acos(Math.max(-1, Math.min(1, dot / (len || 1))));
    if (ux * vy - uy * vx < 0) a = -a;
    return a;
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;
  const theta1 = angle(1, 0, ux, uy);
  let dTheta = angle(ux, uy, vx, vy);
  if (!sweepFlag && dTheta > 0) dTheta -= Math.PI * 2;
  if (sweepFlag && dTheta < 0) dTheta += Math.PI * 2;

  const segs = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
  const step = dTheta / segs;
  const k = (4 / 3) * Math.tan(step / 4);
  const point = (t) => {
    const ct = Math.cos(t);
    const st = Math.sin(t);
    return [cx + rx * cosPhi * ct - ry * sinPhi * st, cy + rx * sinPhi * ct + ry * cosPhi * st];
  };
  const deriv = (t) => {
    const ct = Math.cos(t);
    const st = Math.sin(t);
    return [-rx * cosPhi * st - ry * sinPhi * ct, -rx * sinPhi * st + ry * cosPhi * ct];
  };

  const out = [];
  for (let i = 0; i < segs; i++) {
    const t0 = theta1 + i * step;
    const t1 = t0 + step;
    const [p0x, p0y] = point(t0);
    const [p1x, p1y] = point(t1);
    const [d0x, d0y] = deriv(t0);
    const [d1x, d1y] = deriv(t1);
    out.push({
      kind: "curve",
      c1x: p0x + k * d0x,
      c1y: p0y + k * d0y,
      c2x: p1x - k * d1x,
      c2y: p1y - k * d1y,
      x: i === segs - 1 ? x2 : p1x,
      y: i === segs - 1 ? y2 : p1y,
    });
  }
  return out;
}

function parsePathD(d) {
  const tokens = d.match(/[A-Za-z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  let i = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastQ = null;
  let lastC = null;
  const ops = [];
  const isCmd = (t) => /^[A-Za-z]$/.test(t);
  const num = () => Number(tokens[i++]);
  const flag = () => {
    const t = tokens[i++];
    if (t !== "0" && t !== "1") throw new Error(`Expected arc flag, got ${t} in ${d}`);
    return Number(t);
  };

  while (i < tokens.length) {
    if (isCmd(tokens[i])) cmd = tokens[i++];
    switch (cmd) {
      case "M":
      case "m": {
        const rel = cmd === "m";
        const x = num() + (rel ? cx : 0);
        const y = num() + (rel ? cy : 0);
        ops.push({ kind: "move", x, y });
        cx = sx = x;
        cy = sy = y;
        lastQ = lastC = null;
        cmd = rel ? "l" : "L";
        break;
      }
      case "L":
      case "l": {
        const rel = cmd === "l";
        const x = num() + (rel ? cx : 0);
        const y = num() + (rel ? cy : 0);
        ops.push({ kind: "line", x, y });
        cx = x;
        cy = y;
        lastQ = lastC = null;
        break;
      }
      case "H":
      case "h": {
        const rel = cmd === "h";
        const x = num() + (rel ? cx : 0);
        ops.push({ kind: "line", x, y: cy });
        cx = x;
        lastQ = lastC = null;
        break;
      }
      case "V":
      case "v": {
        const rel = cmd === "v";
        const y = num() + (rel ? cy : 0);
        ops.push({ kind: "line", x: cx, y });
        cy = y;
        lastQ = lastC = null;
        break;
      }
      case "C":
      case "c": {
        const rel = cmd === "c";
        const c1x = num() + (rel ? cx : 0);
        const c1y = num() + (rel ? cy : 0);
        const c2x = num() + (rel ? cx : 0);
        const c2y = num() + (rel ? cy : 0);
        const x = num() + (rel ? cx : 0);
        const y = num() + (rel ? cy : 0);
        ops.push({ kind: "curve", c1x, c1y, c2x, c2y, x, y });
        lastC = [c2x, c2y];
        lastQ = null;
        cx = x;
        cy = y;
        break;
      }
      case "S":
      case "s": {
        const rel = cmd === "s";
        const c1x = lastC ? 2 * cx - lastC[0] : cx;
        const c1y = lastC ? 2 * cy - lastC[1] : cy;
        const c2x = num() + (rel ? cx : 0);
        const c2y = num() + (rel ? cy : 0);
        const x = num() + (rel ? cx : 0);
        const y = num() + (rel ? cy : 0);
        ops.push({ kind: "curve", c1x, c1y, c2x, c2y, x, y });
        lastC = [c2x, c2y];
        lastQ = null;
        cx = x;
        cy = y;
        break;
      }
      case "Q":
      case "q": {
        const rel = cmd === "q";
        const qx = num() + (rel ? cx : 0);
        const qy = num() + (rel ? cy : 0);
        const x = num() + (rel ? cx : 0);
        const y = num() + (rel ? cy : 0);
        ops.push({ kind: "quad", qx, qy, x, y });
        lastQ = [qx, qy];
        lastC = null;
        cx = x;
        cy = y;
        break;
      }
      case "T":
      case "t": {
        const rel = cmd === "t";
        const qx = lastQ ? 2 * cx - lastQ[0] : cx;
        const qy = lastQ ? 2 * cy - lastQ[1] : cy;
        const x = num() + (rel ? cx : 0);
        const y = num() + (rel ? cy : 0);
        ops.push({ kind: "quad", qx, qy, x, y });
        lastQ = [qx, qy];
        lastC = null;
        cx = x;
        cy = y;
        break;
      }
      case "A":
      case "a": {
        const rel = cmd === "a";
        const rx = num();
        const ry = num();
        const rot = num();
        const large = flag();
        const sweep = flag();
        const x = num() + (rel ? cx : 0);
        const y = num() + (rel ? cy : 0);
        ops.push(...arcToCubics(cx, cy, rx, ry, rot, large, sweep, x, y));
        cx = x;
        cy = y;
        lastQ = lastC = null;
        break;
      }
      case "Z":
      case "z": {
        ops.push({ kind: "close" });
        cx = sx;
        cy = sy;
        lastQ = lastC = null;
        break;
      }
      default:
        throw new Error(`Unsupported SVG path command "${cmd}" in ${d}`);
    }
  }
  return ops;
}

function opsToSwift(ops) {
  return ops
    .map((op) => {
      switch (op.kind) {
        case "move":
          return `.move(${fmt(op.x)}, ${fmt(op.y)})`;
        case "line":
          return `.line(${fmt(op.x)}, ${fmt(op.y)})`;
        case "quad":
          return `.quad(${fmt(op.qx)}, ${fmt(op.qy)}, ${fmt(op.x)}, ${fmt(op.y)})`;
        case "curve":
          return `.curve(${fmt(op.c1x)}, ${fmt(op.c1y)}, ${fmt(op.c2x)}, ${fmt(op.c2y)}, ${fmt(op.x)}, ${fmt(op.y)})`;
        case "rect":
          return `.rect(${fmt(op.x)}, ${fmt(op.y)}, ${fmt(op.w)}, ${fmt(op.h)}, ${fmt(op.r)})`;
        case "ellipse":
          return `.ellipse(${fmt(op.cx)}, ${fmt(op.cy)}, ${fmt(op.rx)}, ${fmt(op.ry)})`;
        case "close":
          return `.close`;
        default:
          throw new Error(`Unsupported path op "${op.kind}"`);
      }
    })
    .join(", ");
}

const attrs = (text) => Object.fromEntries([...text.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
const swiftEntries = [];

for (const [, id, body] of bots) {
  const shapes = [];
  for (const [, tag, rest] of body.matchAll(/<(path|rect|ellipse)\s+([\s\S]*?)\/>/g)) {
    const a = attrs(rest);
    const classes = (a.className ?? "").split(/\s+/);
    let ops;
    if (tag === "path") {
      ops = parsePathD(a.d);
    } else if (tag === "rect") {
      ops = [
        {
          kind: "rect",
          x: Number(a.x ?? 0),
          y: Number(a.y ?? 0),
          w: Number(a.width),
          h: Number(a.height),
          r: Number(a.rx ?? a.ry ?? 0),
        },
      ];
    } else if (tag === "ellipse") {
      ops = [
        {
          kind: "ellipse",
          cx: Number(a.cx),
          cy: Number(a.cy),
          rx: Number(a.rx),
          ry: Number(a.ry),
        },
      ];
    } else {
      throw new Error(`Unsupported SVG element <${tag}>`);
    }

    const eye = classes.includes("bot-eye");
    const line = classes.includes("bot-line")
      ? classes.includes("bot-strong")
        ? ".strong"
        : classes.includes("bot-light")
          ? ".light"
          : classes.includes("bot-fold")
            ? ".fold"
            : ".ink"
      : "nil";
    const fill = eye
      ? ".eye"
      : classes.includes("bot-main")
        ? ".main"
        : classes.includes("bot-shade")
          ? ".shade"
          : classes.includes("bot-paper")
            ? ".paper"
            : "nil";
    const edge = classes.includes("bot-edge");
    shapes.push(`      BotShape(ops: [${opsToSwift(ops)}], fill: ${fill}, line: ${line}, edge: ${edge}, eye: ${eye}),`);
  }
  swiftEntries.push(`    "${id}": [\n${shapes.join("\n")}\n    ],`);
}

writeFileSync(
  out,
  `// GENERATED by apps/macos/tools/generate-bots.mjs from apps/web/src/components/BotAvatar.tsx. Do not edit by hand.
// Regenerate with: node apps/macos/tools/generate-bots.mjs
import SwiftUI

/// What a shape is filled with (the \`bot-*\` classes in web's app.css).
enum BotFill { case main, shade, paper, eye }

/// The look of a stroked shape: ink, a heavier ink, paper, or a darker fold of the bot's own tint.
enum BotLine { case ink, strong, light, fold }

enum BotOp {
  case move(CGFloat, CGFloat)
  case line(CGFloat, CGFloat)
  case quad(CGFloat, CGFloat, CGFloat, CGFloat)
  case curve(CGFloat, CGFloat, CGFloat, CGFloat, CGFloat, CGFloat)
  case rect(CGFloat, CGFloat, CGFloat, CGFloat, CGFloat)
  case ellipse(CGFloat, CGFloat, CGFloat, CGFloat)
  case close
}

struct BotShape {
  let ops: [BotOp]
  let fill: BotFill?
  let line: BotLine?
  let edge: Bool
  let eye: Bool

  func makePath() -> Path {
    var path = Path()
    for op in ops {
      switch op {
      case .move(let x, let y):
        path.move(to: CGPoint(x: x, y: y))
      case .line(let x, let y):
        path.addLine(to: CGPoint(x: x, y: y))
      case .quad(let qx, let qy, let x, let y):
        path.addQuadCurve(to: CGPoint(x: x, y: y), control: CGPoint(x: qx, y: qy))
      case .curve(let c1x, let c1y, let c2x, let c2y, let x, let y):
        path.addCurve(to: CGPoint(x: x, y: y), control1: CGPoint(x: c1x, y: c1y), control2: CGPoint(x: c2x, y: c2y))
      case .rect(let x, let y, let w, let h, let r):
        let rect = CGRect(x: x, y: y, width: w, height: h)
        if r > 0 {
          path.addRoundedRect(in: rect, cornerSize: CGSize(width: r, height: r))
        } else {
          path.addRect(rect)
        }
      case .ellipse(let cx, let cy, let rx, let ry):
        path.addEllipse(in: CGRect(x: cx - rx, y: cy - ry, width: rx * 2, height: ry * 2))
      case .close:
        path.closeSubpath()
      }
    }
    return path
  }
}

/// Artwork on a 64 x 64 grid, keyed by the id after \`bot:\`, drawn back to front.
enum BotArt {
  static let shapes: [String: [BotShape]] = [
${swiftEntries.join("\n")}
  ]
}
`,
);
console.log(`Wrote ${bots.length} bots to ${out}`);
