// Half Awake, Fully Proud — a sleepy owl barista's first latte art,
// drawn entirely in code.
//
// The frozen moment: dawn light, one eye still half shut, feathers
// ruffled, the little owl pours with enormous concentration into an
// oversized mug — and the heart that surfaces is gloriously crooked,
// one lobe fat, the other pinched, tail bending sideways. The mug
// is pushed into the foreground so the crooked heart reads at a
// glance; everything else stays quiet around it.
//
// No image assets and no dependencies: a small signed-distance
// rasteriser renders the scene at 2x and box-downsamples to the
// 1024x1024 PNG the gate asks for, written to /output/entry.png
// (or $MAKEFUN_OUTPUT_DIR/entry.png for local verification).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const W = 1024;
const SS = 2; // supersampling factor for clean edges
const SW = W * SS;

type RGB = [number, number, number];
type Dist = (x: number, y: number) => number;
type Paint = RGB | ((x: number, y: number) => RGB);

function hex(s: string): RGB {
  return [
    parseInt(s.slice(1, 3), 16),
    parseInt(s.slice(3, 5), 16),
    parseInt(s.slice(5, 7), 16),
  ];
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

// Vertical two-stop gradient paint.
function vgrad(top: string, bottom: string, y0: number, y1: number): Paint {
  const a = hex(top);
  const b = hex(bottom);
  return (_x, y) => mix(a, b, clamp01((y - y0) / (y1 - y0)));
}

// Radial gradient paint, centre colour fading to edge colour.
function rgrad(
  inner: string,
  outer: string,
  cx: number,
  cy: number,
  r: number,
): Paint {
  const a = hex(inner);
  const b = hex(outer);
  return (x, y) => mix(a, b, clamp01(Math.hypot(x - cx, y - cy) / r));
}

// --- signed-distance shapes, all in 1024-space ---------------------------

function ellipse(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rot = 0,
): Dist {
  const cos = Math.cos(-rot);
  const sin = Math.sin(-rot);
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const px = dx * cos - dy * sin;
    const py = dx * sin + dy * cos;
    const k = Math.hypot(px / rx, py / ry);
    if (k === 0) return -Math.min(rx, ry);
    return (k - 1) * Math.min(rx, ry) * (Math.min(rx, ry) / Math.max(rx, ry) + 0.5);
  };
}

function circle(cx: number, cy: number, r: number): Dist {
  return (x, y) => Math.hypot(x - cx, y - cy) - r;
}

function rrect(
  cx: number,
  cy: number,
  w: number,
  h: number,
  r: number,
  rot = 0,
): Dist {
  const cos = Math.cos(-rot);
  const sin = Math.sin(-rot);
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const px = Math.abs(dx * cos - dy * sin) - (w / 2 - r);
    const py = Math.abs(dx * sin + dy * cos) - (h / 2 - r);
    const ax = Math.max(px, 0);
    const ay = Math.max(py, 0);
    return Math.hypot(ax, ay) + Math.min(Math.max(px, py), 0) - r;
  };
}

// Thick line segment with round caps — streams, feathers, steam.
function capsule(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  w: number,
): Dist {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const len2 = vx * vx + vy * vy;
  return (x, y) => {
    const t = clamp01(((x - x1) * vx + (y - y1) * vy) / len2);
    return Math.hypot(x - (x1 + vx * t), y - (y1 + vy * t)) - w / 2;
  };
}

// Closed polygon distance (sign from even-odd test), squared
// distances in the inner loop so big blobs stay fast.
function polygon(pts: [number, number][]): Dist {
  const n = pts.length;
  return (x, y) => {
    let d2 = Infinity;
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = pts[i][0];
      const yi = pts[i][1];
      const xj = pts[j][0];
      const yj = pts[j][1];
      const vx = xi - xj;
      const vy = yi - yj;
      let t = ((x - xj) * vx + (y - yj) * vy) / (vx * vx + vy * vy);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = x - (xj + vx * t);
      const ey = y - (yj + vy * t);
      const dd = ex * ex + ey * ey;
      if (dd < d2) d2 = dd;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    const d = Math.sqrt(d2);
    return inside ? -d : d;
  };
}

// Smooth closed blob through control points (Catmull-Rom sampling).
function blob(pts: [number, number][], per = 6): Dist {
  const out: [number, number][] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i + n - 1) % n];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    const p3 = pts[(i + 2) % n];
    for (let k = 0; k < per; k++) {
      const t = k / per;
      const t2 = t * t;
      const t3 = t2 * t;
      out.push([
        0.5 *
          (2 * p1[0] +
            (-p0[0] + p2[0]) * t +
            (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
            (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        0.5 *
          (2 * p1[1] +
            (-p0[1] + p2[1]) * t +
            (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
            (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      ]);
    }
  }
  return polygon(out);
}

// Arc stroke: distance to a circular arc of radius r, width w.
function arc(
  cx: number,
  cy: number,
  r: number,
  a0: number,
  a1: number,
  w: number,
): Dist {
  return (x, y) => {
    let a = Math.atan2(y - cy, x - cx);
    while (a < a0) a += Math.PI * 2;
    while (a > a0 + Math.PI * 2) a -= Math.PI * 2;
    const ca = Math.min(Math.max(a, a0), a1);
    const px = cx + Math.cos(ca) * r;
    const py = cy + Math.sin(ca) * r;
    return Math.hypot(x - px, y - py) - w / 2;
  };
}

const union =
  (...ds: Dist[]): Dist =>
  (x, y) =>
    Math.min(...ds.map((d) => d(x, y)));

const intersect =
  (a: Dist, b: Dist): Dist =>
  (x, y) =>
    Math.max(a(x, y), b(x, y));

// A heart outline, deliberately crooked: the left lobe is fat, the
// right one pinched, and the tail bends sideways as it descends.
// Squashed vertically so it sits on the coffee surface in perspective.
function crookedHeart(cx: number, cy: number, s: number): Dist {
  const pts: [number, number][] = [];
  for (let i = 0; i < 64; i++) {
    const t = (i / 64) * Math.PI * 2;
    let hx = 16 * Math.pow(Math.sin(t), 3);
    let hy =
      13 * Math.cos(t) -
      5 * Math.cos(2 * t) -
      2 * Math.cos(3 * t) -
      Math.cos(4 * t);
    // Crookedness: widen the left, pinch the right, lean the tail.
    hx *= hx < 0 ? 1.18 : 0.82;
    hx += (17 - hy) * 0.07;
    pts.push([cx + hx * s, cy - hy * s * 0.8]);
  }
  return polygon(pts);
}

// --- canvas ---------------------------------------------------------------

class Canvas {
  buf = new Float32Array(SW * SW * 3);

  fill(dist: Dist, paint: Paint, opacity = 1, blur = 0): void {
    let minX = SW;
    let minY = SW;
    let maxX = -1;
    let maxY = -1;
    const step = 16;
    for (let sy = 0; sy < SW; sy += step) {
      for (let sx = 0; sx < SW; sx += step) {
        if (dist((sx + 0.5) / SS, (sy + 0.5) / SS) < blur + step) {
          if (sx < minX) minX = sx;
          if (sx > maxX) maxX = sx;
          if (sy < minY) minY = sy;
          if (sy > maxY) maxY = sy;
        }
      }
    }
    if (maxX < 0) return;
    const pad = Math.ceil((blur + 2) * SS) + step;
    minX = Math.max(0, minX - pad);
    minY = Math.max(0, minY - pad);
    maxX = Math.min(SW - 1, maxX + pad);
    maxY = Math.min(SW - 1, maxY + pad);
    const solid = Array.isArray(paint) ? (paint as RGB) : null;
    for (let sy = minY; sy <= maxY; sy++) {
      const y = (sy + 0.5) / SS;
      for (let sx = minX; sx <= maxX; sx++) {
        const x = (sx + 0.5) / SS;
        const d = dist(x, y);
        const a =
          blur > 0
            ? clamp01(0.5 - d / (2 * blur)) * opacity
            : clamp01(0.5 - d * SS) * opacity;
        if (a <= 0) continue;
        const c = solid ?? (paint as (x: number, y: number) => RGB)(x, y);
        const i = (sy * SW + sx) * 3;
        this.buf[i] += (c[0] - this.buf[i]) * a;
        this.buf[i + 1] += (c[1] - this.buf[i + 1]) * a;
        this.buf[i + 2] += (c[2] - this.buf[i + 2]) * a;
      }
    }
  }

  toPng(): Buffer {
    const raw = Buffer.alloc(W * (W * 3 + 1));
    for (let y = 0; y < W; y++) {
      const row = y * (W * 3 + 1);
      raw[row] = 0;
      for (let x = 0; x < W; x++) {
        for (let ch = 0; ch < 3; ch++) {
          let sum = 0;
          for (let dy = 0; dy < SS; dy++) {
            for (let dx = 0; dx < SS; dx++) {
              sum += this.buf[((y * SS + dy) * SW + x * SS + dx) * 3 + ch];
            }
          }
          raw[row + 1 + x * 3 + ch] = Math.round(sum / (SS * SS));
        }
      }
    }
    const idat = deflateSync(raw, { level: 9 });
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(body) >>> 0);
      return Buffer.concat([len, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0);
    ihdr.writeUInt32BE(W, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      chunk('IDAT', idat),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  }
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return c ^ 0xffffffff;
}

// --- the scene -------------------------------------------------------------
// Palette: dawn amber through an arched window, cocoa owl, sage apron,
// cream mug so the coffee and its crooked heart carry the contrast.

function draw(c: Canvas): void {
  // Cafe wall at dawn.
  c.fill(rrect(512, 512, 1400, 1400, 0), vgrad('#f3d9ae', '#e0a878', 0, 1024));
  // Arched window behind the owl, sunrise inside it.
  const windowShape = union(
    rrect(430, 470, 560, 720, 40),
    circle(430, 150, 280),
  );
  c.fill(windowShape, vgrad('#ffe9bd', '#ffb877', 0, 760));
  c.fill(circle(430, 560, 190), rgrad('#fff6d8', '#ffc98a', 430, 560, 190));
  // Distant rooftops in the window, kept pale and quiet.
  c.fill(
    intersect(
      windowShape,
      polygon([
        [150, 760], [150, 640], [250, 590], [350, 640], [350, 760],
        [470, 760], [470, 620], [570, 570], [680, 630], [710, 760],
      ]),
    ),
    hex('#e8a06c'),
    0.55,
  );
  // Window frame and mullions.
  c.fill(arc(430, 150, 280, Math.PI, Math.PI * 2, 26), hex('#8a5a34'));
  c.fill(capsule(150, 150, 150, 820, 26), hex('#8a5a34'));
  c.fill(capsule(710, 150, 710, 820, 26), hex('#8a5a34'));
  c.fill(capsule(430, -60, 430, 820, 16), hex('#8a5a34'), 0.8);
  c.fill(capsule(150, 430, 710, 430, 16), hex('#8a5a34'), 0.8);

  // Hanging lamps either side, warm pools of light.
  for (const lx of [96, 928]) {
    c.fill(capsule(lx, 0, lx, 150, 8), hex('#6b4423'));
    c.fill(circle(lx, 226, 92), hex('#ffd98a'), 0.35, 34);
    c.fill(
      polygon([
        [lx - 62, 216], [lx + 62, 216], [lx + 30, 146], [lx - 30, 146],
      ]),
      hex('#2f6f6a'),
    );
    c.fill(circle(lx, 226, 24), hex('#fff3c4'));
  }
  // A shelf of cups on the right wall, small and out of focus.
  c.fill(rrect(884, 430, 240, 18, 8), hex('#8a5a34'));
  for (const [cx, col] of [
    [812, '#e4572e'], [884, '#2a9d8f'], [952, '#f2c14e'],
  ] as [number, string][]) {
    c.fill(rrect(cx, 396, 52, 48, 10), hex(col), 0.9);
    c.fill(arc(cx + 32, 396, 16, -Math.PI / 2, Math.PI / 2, 9), hex(col), 0.9);
  }

  // Counter along the bottom.
  c.fill(rrect(512, 948, 1100, 200, 0), vgrad('#9c6640', '#77482a', 860, 1024));
  c.fill(rrect(512, 856, 1100, 24, 12), hex('#b07a4a'));

  // ---- THE OWL: round, ruffled, one eye still asleep ----
  const feather = '#8a5a3b';
  const featherDark = '#6e452a';
  // Body, mostly behind the mug, apron showing on the left.
  c.fill(ellipse(428, 640, 218, 252), vgrad('#9c6a44', featherDark, 400, 900));
  // Belly.
  c.fill(ellipse(408, 700, 138, 168), hex('#f3e2c4'));
  // Belly scallop feathers.
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 3; col++) {
      const fx = 330 + col * 78 + (row % 2) * 36;
      const fy = 620 + row * 62;
      c.fill(arc(fx, fy, 34, Math.PI * 0.1, Math.PI * 0.9, 8), hex('#dec49c'), 0.9);
    }
  }
  // Sage apron over the belly, strap and pocket.
  c.fill(
    intersect(ellipse(408, 700, 138, 168), rrect(408, 716, 300, 260, 60)),
    hex('#7d9b76'),
  );
  // Apron bib edge across the chest, visible above the mug.
  c.fill(capsule(316, 618, 500, 618, 14), hex('#68855f'));
  c.fill(capsule(320, 586, 408, 540, 18), hex('#68855f'));
  c.fill(capsule(496, 586, 408, 540, 18), hex('#68855f'));
  c.fill(rrect(408, 782, 104, 72, 16), hex('#68855f'));
  c.fill(capsule(408, 812, 408, 764, 8), hex('#f3e2c4'));
  c.fill(ellipse(392, 776, 15, 8, -0.7), hex('#f3e2c4'));
  c.fill(ellipse(424, 776, 15, 8, 0.7), hex('#f3e2c4'));

  // Head: big and round, tilted sleepily toward the mug.
  c.fill(ellipse(428, 392, 222, 202), vgrad('#a8744c', feather, 190, 600));
  // Ruffled ear tufts — one perked, one flopped right over.
  c.fill(
    blob([
      [262, 268], [226, 150], [300, 196], [330, 130], [352, 230],
      [316, 292],
    ]),
    hex(featherDark),
  );
  c.fill(
    blob([
      [540, 250], [612, 168], [640, 252], [700, 230], [648, 320],
      [566, 322],
    ]),
    hex(featherDark),
  );
  // Stray ruffled feathers sticking out at odd angles.
  for (const [x1, y1, x2, y2] of [
    [300, 210, 262, 150], [428, 196, 420, 128], [560, 216, 606, 162],
    [238, 380, 176, 356], [622, 400, 682, 384],
  ] as [number, number, number, number][]) {
    c.fill(capsule(x1, y1, x2, y2, 17), hex(featherDark));
  }
  // Heart-shaped facial disc, cream against the cocoa feathers.
  c.fill(
    blob([
      [428, 252], [540, 268], [592, 368], [540, 500], [428, 556],
      [316, 500], [264, 368], [316, 268],
    ]),
    hex('#f7ead0'),
  );
  // Left eye: half-shut, heavy lid, lashes drooping.
  c.fill(ellipse(352, 396, 52, 56), hex('#ffffff'));
  c.fill(circle(366, 420, 26), hex('#2b1c10'));
  c.fill(circle(376, 408, 9), hex('#ffffff'));
  c.fill(
    intersect(ellipse(352, 396, 52, 56), rrect(352, 356, 130, 84, 30, 0.14)),
    hex('#c99a68'),
  );
  c.fill(capsule(302, 392, 404, 404, 13), hex(featherDark));
  for (const [lx, ly] of [[316, 400], [352, 404], [388, 404]] as [
    number,
    number,
  ][]) {
    c.fill(capsule(lx, ly, lx - 4, ly + 20, 8), hex(featherDark));
  }
  // Right eye: wide open, staring down at the pour in concentration.
  c.fill(ellipse(508, 392, 56, 62), hex('#ffffff'));
  c.fill(circle(530, 420, 30), hex('#2b1c10'));
  c.fill(circle(542, 406, 11), hex('#ffffff'));
  c.fill(circle(518, 434, 5), hex('#ffffff'));
  // Brows: one sleepy-flat, one raised with effort.
  c.fill(capsule(300, 322, 402, 330, 15), hex(featherDark));
  c.fill(arc(508, 330, 58, Math.PI * 1.12, Math.PI * 1.8, 15), hex(featherDark));
  // Tiny beak, slightly open — mid-yawn or mid-count.
  c.fill(
    polygon([
      [402, 458], [458, 458], [430, 502],
    ]),
    hex('#e8873a'),
  );
  c.fill(ellipse(430, 478, 15, 9), hex('#b85c1e'));
  // Blush.
  c.fill(ellipse(302, 470, 30, 18), hex('#f2a07d'), 0.8, 6);
  c.fill(ellipse(560, 466, 30, 18), hex('#f2a07d'), 0.8, 6);
  // Sleep bubbles drifting from the droopy side.
  for (const [bx, by, br] of [
    [206, 300, 17], [164, 244, 25], [118, 176, 36],
  ] as [number, number, number][]) {
    c.fill(circle(bx, by, br), hex('#ffffff'), 0.4);
    c.fill(arc(bx, by, br, Math.PI * 0.9, Math.PI * 1.6, 6), hex('#ffffff'), 0.75);
  }

  // Left wing drooping, barely awake.
  c.fill(
    blob([
      [252, 560], [176, 640], [190, 780], [268, 820], [306, 690],
      [300, 590],
    ]),
    vgrad(feather, featherDark, 560, 820),
  );
  for (let i = 0; i < 3; i++) {
    c.fill(
      capsule(222 + i * 26, 660, 214 + i * 26, 786, 9),
      hex(featherDark),
      0.7,
    );
  }

  // ---- THE MUG: oversized, foreground, coffee surface tipped to us ----
  c.fill(ellipse(620, 884, 300, 40), hex('#5d3a20'), 0.35, 24);
  // Handle behind the body.
  c.fill(arc(856, 736, 96, -Math.PI * 0.52, Math.PI * 0.52, 46), hex('#e4572e'));
  // Mug body, coral with a cream band.
  const mugBody = blob([
    [392, 664], [848, 664], [826, 852], [740, 896], [500, 896],
    [414, 852],
  ]);
  c.fill(mugBody, vgrad('#f0714a', '#d14e28', 660, 900));
  c.fill(
    intersect(mugBody, rrect(620, 806, 520, 64, 20)),
    hex('#fff1dc'),
    0.95,
  );
  // A small sleepy moon printed on the mug.
  c.fill(circle(620, 806, 24), hex('#f2c14e'));
  c.fill(circle(634, 798, 20), hex('#fff1dc'));
  // Coffee surface: dark ellipse, crema ring, the crooked heart.
  c.fill(ellipse(620, 662, 232, 82), hex('#fff1dc'));
  c.fill(ellipse(620, 662, 214, 72), vgrad('#7a4a26', '#5d3418', 590, 740));
  c.fill(ellipse(620, 662, 188, 60), hex('#8a5a30'), 0.65);
  c.fill(crookedHeart(612, 656, 4.6), hex('#fff6e2'));
  // A stray milk drip escaping the heart's bent tail.
  c.fill(ellipse(700, 706, 18, 9, 0.5), hex('#fff6e2'));
  c.fill(circle(734, 716, 7), hex('#fff6e2'));
  // Steam curls above the mug.
  for (const [sx, ph] of [[520, 0], [640, 2], [748, 4]] as [number, number][]) {
    for (let k = 0; k < 3; k++) {
      const yy = 556 - k * 36;
      const xx = sx + Math.sin(ph + k * 1.5) * 18;
      c.fill(
        capsule(xx, yy, xx + Math.sin(ph + k * 1.5 + 1.2) * 20, yy - 32, 12),
        hex('#ffffff'),
        0.55 - k * 0.14,
        7,
      );
    }
  }

  // ---- THE POUR: wing, steel pitcher, thin milk stream ----
  // Right wing reaching out to hold the pitcher.
  c.fill(
    blob([
      [596, 548], [706, 506], [776, 556], [744, 622], [632, 628],
      [582, 592],
    ]),
    vgrad(feather, featherDark, 500, 630),
  );
  // Pitcher, tilted hard, spout pointing at the heart.
  const pitcher = blob([
    [742, 452], [852, 424], [888, 500], [856, 596], [772, 612],
    [724, 540],
  ]);
  c.fill(pitcher, vgrad('#cfd8dc', '#8fa3ab', 420, 620));
  c.fill(
    intersect(pitcher, ellipse(760, 520, 44, 96, 0.3)),
    hex('#ffffff'),
    0.65,
    12,
  );
  // Pitcher handle and the wing-tip gripping it.
  c.fill(arc(884, 516, 52, -Math.PI * 0.55, Math.PI * 0.55, 24), hex('#7d939d'));
  c.fill(ellipse(796, 584, 52, 36, -0.5), hex(featherDark));
  for (let i = 0; i < 3; i++) {
    c.fill(
      capsule(768 + i * 26, 562, 758 + i * 26, 604, 8),
      hex('#54341e'),
      0.8,
    );
  }
  // Milk surface inside the pitcher lip.
  c.fill(ellipse(800, 446, 58, 20, -0.24), hex('#fffaf0'));
  // The stream: a thin white thread from spout to crooked heart,
  // with one wobble in it — the owl's hand is not quite steady.
  c.fill(capsule(748, 478, 700, 566, 13), hex('#fffaf0'));
  c.fill(capsule(700, 566, 664, 646, 11), hex('#fffaf0'));
  c.fill(circle(660, 652, 12), hex('#fffaf0'));

  // Croissant on a plate, foreground left, waiting for its coffee.
  c.fill(ellipse(196, 892, 150, 30), hex('#5d3a20'), 0.3, 18);
  c.fill(ellipse(196, 876, 148, 34), hex('#fff1dc'));
  c.fill(ellipse(196, 870, 116, 26), hex('#f3ddba'));
  c.fill(
    blob([
      [104, 862], [140, 806], [196, 788], [254, 806], [290, 862],
      [238, 852], [196, 866], [152, 852],
    ]),
    vgrad('#e8a04c', '#b96a24', 790, 870),
  );
  for (const [x1, y1, x2, y2] of [
    [156, 812, 168, 852], [196, 800, 196, 856], [238, 812, 226, 852],
  ] as [number, number, number, number][]) {
    c.fill(capsule(x1, y1, x2, y2, 9), hex('#8a4a14'), 0.6);
  }
  // Scattered coffee beans on the counter.
  for (const [bx, by, ba] of [
    [372, 918, 0.6], [880, 922, -0.4], [930, 884, 0.9], [330, 884, -0.8],
  ] as [number, number, number][]) {
    c.fill(ellipse(bx, by, 21, 14, ba), hex('#5d3418'));
    c.fill(
      capsule(
        bx - Math.cos(ba) * 15,
        by - Math.sin(ba) * 15,
        bx + Math.cos(ba) * 15,
        by + Math.sin(ba) * 15,
        5,
      ),
      hex('#8a5a30'),
    );
  }
}

function main(): void {
  const canvas = new Canvas();
  draw(canvas);
  const png = canvas.toPng();
  if (png.length > 1048576) {
    throw new Error(`entry.png is ${png.length} bytes, gate allows 1048576`);
  }
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'entry.png'), png);
}

main();
