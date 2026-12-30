/**
 * Lays the drawing model out as a set of A1 or A3 sheets following common drafting practice:
 * line weights by what is cut, hatched cut materials, structural grid with bubbles, dimension
 * strings in millimetres, levels in metres, door swings and type marks, room names and areas,
 * section marks, door and window schedules and a title block.
 *
 * Each view is first built in model metres (that is what goes into the DXF for CAD), with
 * annotation sized for its scale, and then placed on paper. A sheet is plain data, so the
 * same sheet renders to an SVG preview and to a PDF.
 */
import type { Cut, DrawingModel, Elevation, Plan, Section } from './drawing/model.ts';
import type { Edge2 } from './drawing/project.ts';

export type Paper = 'A1' | 'A3';

interface Page {
  paper: Paper;
  w: number;
  h: number;
  /** width of the title block strip */
  strip: number;
  /** annotation size against A3: A1 sheets carry 2.5 mm lettering */
  note: number;
}

const PAGES: Record<Paper, Page> = {
  A1: { paper: 'A1', w: 841, h: 594, strip: 100, note: 1.3 },
  A3: { paper: 'A3', w: 420, h: 297, strip: 74, note: 1 },
};

export type Dash = 'dash' | 'chain';

export type DrawItem =
  | { t: 'line'; x1: number; y1: number; x2: number; y2: number; w: number; c?: string; dash?: Dash }
  | { t: 'poly'; loops: number[][]; c: string }
  | { t: 'circle'; x: number; y: number; r: number; w: number }
  | { t: 'text'; x: number; y: number; s: number; text: string; anchor?: 'start' | 'middle' | 'end'; bold?: boolean; c?: string; rot?: number; bg?: boolean };

/** One entity in model space (metres, y up). Line weights and dashes are paper values. */
export type Ent =
  | { k: 'line'; x1: number; y1: number; x2: number; y2: number; layer: string; w: number; dash?: Dash; c?: string }
  | { k: 'arc'; x: number; y: number; r: number; a0: number; a1: number; layer: string; w: number }
  | { k: 'circle'; x: number; y: number; r: number; layer: string; w: number }
  | { k: 'text'; x: number; y: number; h: number; text: string; anchor: 'start' | 'middle' | 'end'; layer: string; bold?: boolean; c?: string; rot?: number; bg?: boolean }
  | { k: 'fill'; loops: number[][]; c: string; layer: string };

export interface Sheet {
  number: string;
  title: string;
  scale: string;
  /** paper size in millimetres */
  w: number;
  h: number;
  items: DrawItem[];
  /** model space geometry for CAD export, absent on schedule sheets */
  cad?: { ents: Ent[]; den: number };
}

const SCALES = [50, 100, 200, 500, 1000, 2000, 5000];

/* ───────────────────────── a view under construction ───────────────────────── */

/** Collects entities; `mm` turns a size on paper into model metres at this scale. */
class Canvas {
  ents: Ent[] = [];
  den: number;
  note: number;
  constructor(den: number, note: number) {
    this.den = den;
    this.note = note;
  }
  mm(v: number): number {
    return (v * this.note * this.den) / 1000;
  }
  line(x1: number, y1: number, x2: number, y2: number, layer: string, w: number, dash?: Dash, c?: string) {
    this.ents.push({ k: 'line', x1, y1, x2, y2, layer, w, dash, c });
  }
  circle(x: number, y: number, rmm: number, layer: string, w = 0.25) {
    this.ents.push({ k: 'circle', x, y, r: this.mm(rmm), layer, w });
  }
  text(x: number, y: number, hmm: number, text: string, anchor: 'start' | 'middle' | 'end' = 'middle', layer = 'A-ANNO-TEXT', extra: { bold?: boolean; rot?: number; c?: string; bg?: boolean } = {}) {
    this.ents.push({ k: 'text', x, y, h: this.mm(hmm), text, anchor, layer, ...extra });
  }
  fill(loops: number[][], c: string, layer: string) {
    this.ents.push({ k: 'fill', loops, c, layer });
  }
}

const layerOf = (cls: string): string => {
  if (/Column/.test(cls)) return 'S-COLS';
  if (/Beam/.test(cls)) return 'S-BEAM';
  if (/Footing/.test(cls)) return 'S-FNDN';
  if (/Slab/.test(cls)) return 'S-SLAB';
  if (/Wall/.test(cls)) return 'A-WALL';
  if (/Roof/.test(cls)) return 'A-ROOF';
  if (/Door/.test(cls)) return 'A-DOOR';
  if (/Window/.test(cls)) return 'A-GLAZ';
  if (/Stair|Railing/.test(cls)) return 'A-STRS';
  if (/Sanitary|Pipe/.test(cls)) return 'P-FIXT';
  if (/Furni|Proxy|Accessory/.test(cls)) return 'A-FURN';
  return 'A-DETL';
};

/** Parallel lines inside closed outlines, at 45 degrees. */
function hatch(c: Canvas, loops: number[][], spacingMm: number, colour: string) {
  const step = c.mm(spacingMm) * Math.SQRT2;
  let lo = Infinity, hi = -Infinity;
  for (const l of loops) for (let i = 0; i < l.length; i += 2) {
    const k = l[i + 1] - l[i];
    lo = Math.min(lo, k);
    hi = Math.max(hi, k);
  }
  // lines y = x + k
  for (let k = Math.ceil(lo / step) * step; k < hi; k += step) {
    const xs: number[] = [];
    for (const l of loops) {
      for (let i = 0; i < l.length; i += 2) {
        const ax = l[i], ay = l[i + 1], bx = l[(i + 2) % l.length], by = l[(i + 3) % l.length];
        const da = ay - ax - k, db = by - bx - k;
        if (da > 0 !== db > 0) xs.push(ax + ((bx - ax) * da) / (da - db));
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) c.line(xs[i], xs[i] + k, xs[i + 1], xs[i + 1] + k, 'A-PATT', 0.09, undefined, colour);
  }
}

function drawCuts(c: Canvas, cuts: Cut[]) {
  for (const cut of cuts) {
    if (!cut.loops.length) continue;
    if (cut.poche === 'concrete') c.fill(cut.loops, '#9c9c9c', 'A-PATT');
    else if (cut.poche === 'solid') c.fill(cut.loops, '#d4d4d4', 'A-PATT');
    else if (cut.poche === 'masonry') {
      c.fill(cut.loops, '#ffffff', 'A-PATT');
      hatch(c, cut.loops, 1.1, '#555555');
    }
  }
  for (const cut of cuts) {
    const layer = layerOf(cut.cls);
    const w = cut.poche === 'none' ? 0.18 : cut.poche === 'glass' ? 0.25 : /Wall|Column|Slab|Footing/.test(cut.cls) ? 0.5 : 0.35;
    for (const l of cut.loops) {
      for (let i = 0; i < l.length; i += 2) c.line(l[i], l[i + 1], l[(i + 2) % l.length], l[(i + 3) % l.length], layer, w);
    }
    for (const s of cut.lines) c.line(s[0], s[1], s[2], s[3], layer, w);
  }
}

function drawSeen(c: Canvas, seen: Edge2[], w = 0.13, map: (x: number, y: number) => [number, number] = (x, y) => [x, y]) {
  for (const s of seen) {
    const [x1, y1] = map(s.x1, s.y1);
    const [x2, y2] = map(s.x2, s.y2);
    c.line(x1, y1, x2, y2, layerOf(s.cls), w);
  }
}

/** A string of dimensions through `points`, horizontal at height `at`, or vertical at x = `at`. */
function dimString(c: Canvas, points: number[], at: number, vertical: boolean, from: number) {
  const pts = [...points].sort((a, b) => a - b).filter((p, i, a) => i === 0 || p - a[i - 1] > 0.005);
  if (pts.length < 2) return;
  const P = (a: number, b: number): [number, number] => (vertical ? [b, a] : [a, b]);
  const line = (a1: number, b1: number, a2: number, b2: number, w: number) => c.line(...P(a1, b1), ...P(a2, b2), 'A-ANNO-DIMS', w);
  line(pts[0], at, pts[pts.length - 1], at, 0.18);
  const away = at >= from ? 1 : -1;
  for (const p of pts) {
    line(p, at - away * c.mm(3), p, at + away * c.mm(1), 0.13);
    line(p - c.mm(0.9), at - c.mm(0.9), p + c.mm(0.9), at + c.mm(0.9), 0.35); // oblique tick
  }
  let raised = false;
  for (let i = 0; i + 1 < pts.length; i++) {
    const length = pts[i + 1] - pts[i];
    const text = String(Math.round(length * 1000));
    const fits = length > c.mm(text.length * 1.15 + 1);
    raised = fits ? false : !raised;
    const off = c.mm(raised ? 3.2 : 0.8);
    const mid = (pts[i] + pts[i + 1]) / 2;
    const [x, y] = P(mid, vertical ? at - off : at + off);
    c.text(x, y, 1.9, text, 'middle', 'A-ANNO-DIMS', vertical ? { rot: 90 } : {});
  }
}

function bubble(c: Canvas, x: number, y: number, label: string) {
  c.circle(x, y, 3.6, 'S-GRID', 0.25);
  c.text(x, y - c.mm(1.05), 3, label, 'middle', 'S-GRID', { bold: true });
}

/* ───────────────────────── plans ───────────────────────── */

function drawDoors(c: Canvas, plan: Plan) {
  for (const d of plan.doors) {
    const nx = -d.uy, ny = d.ux;
    const at = (along: number, out: number): [number, number] => [d.cx + d.ux * along + nx * out, d.cy + d.uy * along + ny * out];
    const half = d.width / 2, t = d.thickness / 2;
    for (const e of [-half, half]) c.line(...at(e, -t), ...at(e, t), 'A-DOOR', 0.25);
    if (d.style === 'sliding') {
      c.line(...at(-half, 0.02), ...at(half * 0.1, 0.02), 'A-DOOR', 0.35);
      c.line(...at(-half * 0.1, -0.02), ...at(half, -0.02), 'A-DOOR', 0.35);
    } else {
      const leaves: (1 | -1)[] = d.style === 'double' ? [-1, 1] : [d.hinge];
      const length = d.style === 'double' ? d.width / 2 : d.width;
      for (const end of leaves) {
        const [hx, hy] = at(end * half, d.side * t);
        const open: [number, number] = [hx + nx * d.side * length, hy + ny * d.side * length];
        c.line(hx, hy, open[0], open[1], 'A-DOOR', 0.35);
        const aLeaf = Math.atan2(ny * d.side, nx * d.side);
        const aShut = Math.atan2(-d.uy * end, -d.ux * end);
        const ccw = Math.cos(aShut) * Math.sin(aLeaf) - Math.sin(aShut) * Math.cos(aLeaf) > 0;
        c.ents.push({ k: 'arc', x: hx, y: hy, r: length, a0: ccw ? aShut : aLeaf, a1: ccw ? aLeaf : aShut, layer: 'A-DOOR', w: 0.13 });
      }
    }
    const [tx, ty] = at(0, -d.side * (t + c.mm(4.2)));
    c.circle(tx, ty, 3, 'A-ANNO-TEXT', 0.18);
    c.text(tx, ty - c.mm(0.7), 1.9, d.tag, 'middle');
  }
}

function drawWindows(c: Canvas, plan: Plan, centre: [number, number]) {
  for (const win of plan.windows) {
    const nx = -win.uy, ny = win.ux;
    const at = (along: number, out: number): [number, number] => [win.cx + win.ux * along + nx * out, win.cy + win.uy * along + ny * out];
    const half = win.width / 2, t = win.thickness / 2;
    for (const o of [-t, t]) c.line(...at(-half, o), ...at(half, o), 'A-GLAZ', 0.25);
    c.line(...at(-half, 0), ...at(half, 0), 'A-GLAZ', 0.13);
    for (const e of [-half, half]) c.line(...at(e, -t), ...at(e, t), 'A-GLAZ', 0.25);
    const inward = (centre[0] - win.cx) * nx + (centre[1] - win.cy) * ny >= 0 ? 1 : -1;
    const [tx, ty] = at(0, inward * (t + c.mm(4)));
    const r = c.mm(3.3), h = c.mm(2);
    const corners: [number, number][] = [[-r, -h], [r, -h], [r, h], [-r, h]];
    corners.forEach(([x, y], i) => {
      const [x2, y2] = corners[(i + 1) % 4];
      c.line(tx + x, ty + y, tx + x2, ty + y2, 'A-ANNO-TEXT', 0.18);
    });
    c.text(tx, ty - c.mm(0.7), 1.9, win.tag, 'middle');
  }
}

function planView(model: DrawingModel, plan: Plan, c: Canvas): Canvas {
  const [x0, y0, x1, y1] = model.extent;
  drawCuts(c, plan.cuts);
  drawSeen(c, plan.seen);
  drawWindows(c, plan, [(x0 + x1) / 2, (y0 + y1) / 2]);
  drawDoors(c, plan);

  for (const s of plan.stairs) {
    const ax = s.x - s.dx / 2, ay = s.y - s.dy / 2, bx = s.x + s.dx / 2, by = s.y + s.dy / 2;
    c.line(ax, ay, bx, by, 'A-STRS', 0.25);
    const l = Math.hypot(s.dx, s.dy) || 1;
    const ux = s.dx / l, uy = s.dy / l, a = c.mm(2.5);
    c.line(bx, by, bx - ux * a - uy * a * 0.5, by - uy * a + ux * a * 0.5, 'A-STRS', 0.25);
    c.line(bx, by, bx - ux * a + uy * a * 0.5, by - uy * a - ux * a * 0.5, 'A-STRS', 0.25);
    c.text(ax, ay - c.mm(3), 2, s.up ? 'UP' : 'DN');
  }

  for (const r of plan.rooms) {
    c.text(r.x, r.y + c.mm(1.6), 2.3, r.name.toUpperCase(), 'middle', 'A-ANNO-TEXT', { bold: true, bg: true });
    c.text(r.x, r.y - c.mm(1.6), 1.9, `${r.number}   ${r.area.toFixed(1)} m²`, 'middle', 'A-ANNO-TEXT', { bg: true });
  }

  // structural grid with bubbles above and to the left
  const top = y1 + c.mm(31);
  const left = x0 - c.mm(31);
  for (const g of model.grid.x) {
    c.line(g.at, y0 - c.mm(6), g.at, top - c.mm(3.6), 'S-GRID', 0.13, 'chain');
    bubble(c, g.at, top, g.label);
  }
  for (const g of model.grid.y) {
    c.line(left + c.mm(3.6), g.at, x1 + c.mm(6), g.at, 'S-GRID', 0.13, 'chain');
    bubble(c, left, g.at, g.label);
  }

  // dimension strings: openings on each face, then grid and overall on the top and left
  const openings = [...plan.windows, ...plan.doors];
  const face = (horizontal: boolean, edge: number, lo: number, hi: number) => {
    const pts = [lo, hi];
    for (const o of openings) {
      const along = horizontal ? Math.abs(o.ux) > 0.9 : Math.abs(o.uy) > 0.9;
      const centre = horizontal ? o.cy : o.cx;
      if (!along || Math.abs(centre - edge) > 0.45) continue;
      const m = horizontal ? o.cx : o.cy;
      pts.push(m - o.width / 2, m + o.width / 2);
    }
    return pts;
  };
  dimString(c, face(true, y1, x0, x1), y1 + c.mm(9), false, y1);
  dimString(c, face(true, y0, x0, x1), y0 - c.mm(9), false, y0);
  dimString(c, face(false, x0, y0, y1), x0 - c.mm(9), true, x0);
  dimString(c, face(false, x1, y0, y1), x1 + c.mm(9), true, x1);
  if (model.grid.x.length) dimString(c, model.grid.x.map((g) => g.at), y1 + c.mm(16), false, y1);
  if (model.grid.y.length) dimString(c, model.grid.y.map((g) => g.at), x0 - c.mm(16), true, x0);
  dimString(c, [x0, x1], y1 + c.mm(23), false, y1);
  dimString(c, [y0, y1], x0 - c.mm(23), true, x0);

  // section marks
  const mark = (x: number, y: number, along: [number, number], look: [number, number], letter: string) => {
    c.line(x, y, x + along[0] * c.mm(7), y + along[1] * c.mm(7), 'A-ANNO-SYMB', 0.7);
    const tip: [number, number] = [x + look[0] * c.mm(5), y + look[1] * c.mm(5)];
    c.line(x, y, tip[0], tip[1], 'A-ANNO-SYMB', 0.35);
    c.line(tip[0], tip[1], x + along[0] * c.mm(3), y + along[1] * c.mm(3), 'A-ANNO-SYMB', 0.35);
    c.text(x + look[0] * c.mm(8), y + look[1] * c.mm(8) - c.mm(1), 3.2, letter, 'middle', 'A-ANNO-SYMB', { bold: true });
  };
  for (const s of model.sections) {
    const letter = s.name[0];
    if (s.axis === 'y') {
      mark(x0 - c.mm(42), s.at, [1, 0], [0, 1], letter);
      mark(x1 + c.mm(21), s.at, [-1, 0], [0, 1], letter);
    } else {
      mark(s.at, y0 - c.mm(21), [0, 1], [-1, 0], letter);
      mark(s.at, y1 + c.mm(42), [0, -1], [-1, 0], letter);
    }
  }
  return c;
}

/* ───────────────────────── sections and elevations ───────────────────────── */

const levelText = (z: number) => (Math.abs(z) < 0.0005 ? '±0.000' : `${z > 0 ? '+' : '−'}${Math.abs(z).toFixed(3)}`);

function levelMarks(c: Canvas, levels: DrawingModel['levels'], left: number, right: number, zMin: number, zMax: number) {
  let lastY = -Infinity;
  for (const l of levels) {
    if (l.elevation < zMin - 0.05 || l.elevation > zMax + 0.05 || l.elevation - lastY < c.mm(4)) continue;
    lastY = l.elevation;
    const y = l.elevation;
    c.line(left - c.mm(4), y, right + c.mm(12), y, 'A-ANNO-SYMB', 0.13, 'chain', '#555555');
    const tx = right + c.mm(12);
    c.line(tx, y, tx - c.mm(1.6), y + c.mm(2.2), 'A-ANNO-SYMB', 0.25);
    c.line(tx - c.mm(1.6), y + c.mm(2.2), tx + c.mm(1.6), y + c.mm(2.2), 'A-ANNO-SYMB', 0.25);
    c.line(tx + c.mm(1.6), y + c.mm(2.2), tx, y, 'A-ANNO-SYMB', 0.25);
    c.text(tx + c.mm(3), y + c.mm(0.8), 2.1, levelText(y), 'start', 'A-ANNO-SYMB', { bold: true });
    c.text(tx + c.mm(3), y - c.mm(2.4), 1.8, l.name, 'start', 'A-ANNO-SYMB');
  }
}

/** Ground line, grid bubbles, level marks and height dimensions shared by sections and elevations. */
function upright(c: Canvas, model: DrawingModel, lo: number, hi: number, zMin: number, zMax: number, gridAt: { label: string; at: number }[], ground: number) {
  c.line(lo - c.mm(6), ground, hi + c.mm(6), ground, 'A-ANNO-SYMB', 0.7);
  for (const g of gridAt) {
    c.line(g.at, zMax + c.mm(3), g.at, zMax + c.mm(8), 'S-GRID', 0.13, 'chain');
    bubble(c, g.at, zMax + c.mm(11.6), g.label);
  }
  levelMarks(c, model.levels, lo, hi, zMin, zMax);
  const heights = [...model.levels.map((l) => l.elevation).filter((z) => z >= ground - 0.05 && z <= zMax), ground, zMax];
  dimString(c, heights, lo - c.mm(10), true, lo);
  // with one level the chain already is the overall height
  if (new Set(heights.map((h) => Math.round(h * 200))).size > 2) dimString(c, [ground, zMax], lo - c.mm(17), true, lo);
}

function viewRange(cuts: Cut[], seen: Edge2[]) {
  let lo = Infinity, hi = -Infinity, z0 = Infinity, z1 = -Infinity;
  const take = (x: number, y: number) => {
    lo = Math.min(lo, x); hi = Math.max(hi, x); z0 = Math.min(z0, y); z1 = Math.max(z1, y);
  };
  for (const c of cuts) {
    for (const l of c.loops) for (let i = 0; i < l.length; i += 2) take(l[i], l[i + 1]);
    for (const s of c.lines) { take(s[0], s[1]); take(s[2], s[3]); }
  }
  for (const s of seen) { take(s.x1, s.y1); take(s.x2, s.y2); }
  return { lo, hi, z0, z1 };
}

const groundOf = (model: DrawingModel) => model.plans[0]?.elevation ?? model.levels[0].elevation;

function sectionView(model: DrawingModel, s: Section, c: Canvas): Canvas {
  const r = viewRange(s.cuts, s.seen);
  if (!Number.isFinite(r.lo)) return c;
  drawCuts(c, s.cuts);
  drawSeen(c, s.seen, 0.13);
  upright(c, model, r.lo, r.hi, r.z0, r.z1, s.axis === 'y' ? model.grid.x : model.grid.y, groundOf(model));
  return c;
}

function elevationView(model: DrawingModel, e: Elevation, c: Canvas): Canvas {
  const ground = groundOf(model);
  // the ground hides what is below it
  const above = e.seen.flatMap((s) => {
    if (s.y1 < ground - 0.02 && s.y2 < ground - 0.02) return [];
    const clip = (x: number, y: number, ox: number, oy: number): [number, number] =>
      y >= ground ? [x, y] : [x + ((ox - x) * (ground - y)) / (oy - y || 1), ground];
    const [x1, y1] = clip(s.x1, s.y1, s.x2, s.y2);
    const [x2, y2] = clip(s.x2, s.y2, s.x1, s.y1);
    return [{ ...s, x1, y1, x2, y2 }];
  });
  const r = viewRange([], above);
  if (!Number.isFinite(r.lo)) return c;
  drawSeen(c, above, 0.18);
  const alongX = e.name === 'South' || e.name === 'North';
  const grid = (alongX ? model.grid.x : model.grid.y).map((g) => ({ label: g.label, at: g.at * e.sense }));
  upright(c, model, r.lo, r.hi, r.z0, r.z1, grid, ground);
  return c;
}

/* ───────────────────────── placing on paper ───────────────────────── */

const FRAME = 10;
const areaOf = (p: Page) => ({ x: FRAME + 4, y: FRAME + 4, w: p.w - 2 * FRAME - p.strip - 8, h: p.h - 2 * FRAME - 8 });

function bounds(ents: Ent[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const take = (x: number, y: number) => {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  };
  for (const e of ents) {
    if (e.k === 'line') { take(e.x1, e.y1); take(e.x2, e.y2); }
    else if (e.k === 'circle') { take(e.x - e.r, e.y - e.r); take(e.x + e.r, e.y + e.r); }
    else if (e.k === 'text') {
      const w = e.text.length * e.h * 0.55;
      const left = e.anchor === 'start' ? e.x : e.anchor === 'end' ? e.x - w : e.x - w / 2;
      if (e.rot) { take(e.x - e.h, e.y - w / 2); take(e.x, e.y + w / 2); }
      else { take(left, e.y); take(left + w, e.y + e.h); }
    }
  }
  return { x0, y0, x1, y1 };
}

interface View {
  title: string;
  build: (c: Canvas) => Canvas;
  /** model size of the thing drawn, before annotation */
  w: number;
  h: number;
  /** paper millimetres the annotation needs on each axis */
  padW: number;
  padH: number;
}

const colourOf = (e: Ent) => ('c' in e && e.c ? e.c : '#111111');

/** Puts a view's model geometry into a box on the sheet. */
function place(items: DrawItem[], ents: Ent[], den: number, box: { x: number; y: number; w: number; h: number }) {
  const b = bounds(ents);
  const k = 1000 / den;
  const ox = box.x + (box.w - (b.x1 - b.x0) * k) / 2 - b.x0 * k;
  const oy = box.y + (box.h + (b.y1 - b.y0) * k) / 2 + b.y0 * k;
  const X = (x: number) => ox + x * k;
  const Y = (y: number) => oy - y * k;
  // fills underneath, then lines, then bubbles over the lines, then text
  for (const e of ents) {
    if (e.k === 'fill') items.push({ t: 'poly', c: e.c, loops: e.loops.map((l) => l.map((v, i) => (i % 2 ? Y(v) : X(v)))) });
  }
  for (const e of ents) {
    if (e.k === 'line') items.push({ t: 'line', x1: X(e.x1), y1: Y(e.y1), x2: X(e.x2), y2: Y(e.y2), w: e.w, c: colourOf(e), dash: e.dash });
    else if (e.k === 'arc') {
      let sweep = e.a1 - e.a0;
      while (sweep <= 0) sweep += 2 * Math.PI;
      const n = 12;
      for (let i = 0; i < n; i++) {
        const a = e.a0 + (sweep * i) / n, c = e.a0 + (sweep * (i + 1)) / n;
        items.push({ t: 'line', x1: X(e.x + e.r * Math.cos(a)), y1: Y(e.y + e.r * Math.sin(a)), x2: X(e.x + e.r * Math.cos(c)), y2: Y(e.y + e.r * Math.sin(c)), w: e.w });
      }
    }
  }
  for (const e of ents) if (e.k === 'circle') items.push({ t: 'circle', x: X(e.x), y: Y(e.y), r: e.r * k, w: e.w });
  for (const e of ents) {
    if (e.k === 'text') items.push({ t: 'text', x: X(e.x), y: Y(e.y), s: (e.h * k) / 0.3528, text: e.text, anchor: e.anchor, bold: e.bold, c: e.c, rot: e.rot, bg: e.bg });
  }
}

const pickScale = (views: View[], page: Page, boxW: number, boxH: number) =>
  SCALES.find((d) => views.every((v) => (v.w * 1000) / d + v.padW * page.note <= boxW && (v.h * 1000) / d + v.padH * page.note <= boxH)) ?? SCALES[SCALES.length - 1];

interface Meta {
  page: Page;
  project: string;
  date: string;
  north?: boolean;
  legend?: boolean;
}

function titleBlock(items: DrawItem[], meta: Meta, number: string, title: string, scale: string) {
  const line = (x1: number, y1: number, x2: number, y2: number, w = 0.25) => items.push({ t: 'line', x1, y1, x2, y2, w });
  const text = (x: number, y: number, s: number, t: string, extra: { bold?: boolean; c?: string; anchor?: 'start' | 'middle' | 'end' } = {}) =>
    items.push({ t: 'text', x, y, s, text: t, ...extra });
  const { w: W, h: H, strip: STRIP, paper } = meta.page;
  const L = W - FRAME - STRIP, R = W - FRAME, B = H - FRAME;
  line(FRAME, FRAME, R, FRAME, 0.7); line(R, FRAME, R, B, 0.7); line(R, B, FRAME, B, 0.7); line(FRAME, B, FRAME, FRAME, 0.7);
  line(L, FRAME, L, B, 0.5);

  const x = L + 3;
  let y = FRAME + 6;
  text(x, y, 6, 'NOTES', { bold: true });
  const notes = ['Dimensions in millimetres, levels in metres.', 'Do not scale from this drawing.', 'Generated from the IFC model. A registered', 'professional must check it before use.'];
  if (meta.north) notes.push('Room names not in the model are taken', 'from what the room contains.');
  for (const n of notes) {
    y += 3.6;
    text(x, y, 6, n);
  }
  if (meta.legend) {
    y += 8;
    text(x, y, 6, 'CUT MATERIALS', { bold: true });
    const swatch = (label: string, fill: string, hatched = false) => {
      y += 6;
      const loop = [x, y - 3.5, x + 9, y - 3.5, x + 9, y + 0.5, x, y + 0.5];
      items.push({ t: 'poly', loops: [loop], c: fill });
      if (hatched) for (let k = 1.5; k < 9; k += 2) line(x + k - 1.5, y + 0.5, Math.min(x + 9, x + k + 2.5), Math.max(y - 3.5, y - 3.5), 0.09);
      for (let i = 0; i < 8; i += 2) line(loop[i], loop[i + 1], loop[(i + 2) % 8], loop[(i + 3) % 8], 0.25);
      text(x + 12, y - 0.3, 6, label);
    };
    swatch('Concrete', '#9c9c9c');
    swatch('Brick, block or stone', '#ffffff', true);
    swatch('Other solid', '#d4d4d4');
  }
  if (meta.north) {
    const nx = L + STRIP / 2, ny = B - 112;
    line(nx, ny + 7, nx, ny - 7, 0.4); line(nx, ny - 7, nx - 2.5, ny - 1, 0.4); line(nx, ny - 7, nx + 2.5, ny - 1, 0.4);
    items.push({ t: 'circle', x: nx, y: ny, r: 9, w: 0.25 });
    line(nx, ny + 7, nx, ny - 7, 0.4); line(nx, ny - 7, nx - 2.5, ny - 1, 0.4); line(nx, ny - 7, nx + 2.5, ny - 1, 0.4);
    text(nx, ny - 11, 9, 'N', { bold: true, anchor: 'middle' });
  }

  const row = (top: number, label: string, value: string, size = 9, bold = false) => {
    line(L, top, R, top);
    text(x, top + 3.4, 5.5, label, { c: '#555555' });
    text(x, top + 9, size, value, { bold });
  };
  const words = (meta.project || 'Untitled project').match(/.{1,30}(\s|$)|.{1,30}/g) ?? [''];
  row(B - 94, 'PROJECT', words[0].trim(), 10, true);
  if (words[1]) text(x, B - 80, 10, words[1].trim(), { bold: true });
  row(B - 76, 'DRAWING TITLE', title, 10, true);
  row(B - 63, 'STATUS', 'PRELIMINARY, NOT FOR CONSTRUCTION', 8, true);
  row(B - 50, 'SCALE', scale ? `${scale} @ ${paper}` : 'Not to scale');
  row(B - 37, 'DATE', meta.date);
  line(L + STRIP / 2, B - 37, L + STRIP / 2, B - 24);
  text(L + STRIP / 2 + 3, B - 33.6, 5.5, 'DRAWN BY', { c: '#555555' });
  text(L + STRIP / 2 + 3, B - 28, 9, 'InfraStudio');
  row(B - 24, 'CHECKED / APPROVED', '');
  line(L, B - 13, R, B - 13);
  text(x, B - 9.6, 5.5, 'DRAWING NUMBER', { c: '#555555' });
  text(x, B - 2.6, 15, number, { bold: true });
  line(R - 18, B - 13, R - 18, B);
  text(R - 15, B - 9.6, 5.5, 'REV', { c: '#555555' });
  text(R - 15, B - 2.6, 13, 'P01', { bold: true });
}

function viewTitle(items: DrawItem[], cx: number, y: number, title: string, scale: string) {
  const half = Math.max(30, title.length * 1.6);
  items.push({ t: 'text', x: cx, y, s: 10, text: title.toUpperCase(), anchor: 'middle', bold: true });
  items.push({ t: 'line', x1: cx - half, y1: y + 1.5, x2: cx + half, y2: y + 1.5, w: 0.5 });
  items.push({ t: 'text', x: cx, y: y + 5.5, s: 7, text: `SCALE ${scale}`, anchor: 'middle' });
}

/** One sheet holding one or two views, stacked, at a common scale. */
function viewSheet(number: string, title: string, views: View[], meta: Meta): Sheet {
  const area = areaOf(meta.page);
  const boxH = area.h / views.length - 9;
  const den = pickScale(views, meta.page, area.w, boxH);
  const scale = `1:${den}`;
  const items: DrawItem[] = [];
  titleBlock(items, meta, number, title, scale);
  const cad: Ent[] = [];
  let shift = 0;
  views.forEach((v, i) => {
    const ents = v.build(new Canvas(den, meta.page.note)).ents;
    const box = { x: area.x, y: area.y + (i * area.h) / views.length, w: area.w, h: boxH };
    if (!ents.length) return;
    place(items, ents, den, box);
    viewTitle(items, box.x + box.w / 2, box.y + boxH + 3, v.title, scale);
    // in CAD the views sit under one another instead of on top of each other
    const b = bounds(ents);
    const dy = i === 0 ? 0 : shift - b.y1 - (den * 20) / 1000;
    cad.push(...ents.map((e) => moveY(e, dy)));
    shift = b.y0 + dy;
  });
  return { number, title, scale, w: meta.page.w, h: meta.page.h, items, cad: { ents: cad, den } };
}

function moveY(e: Ent, dy: number): Ent {
  if (!dy) return e;
  if (e.k === 'line') return { ...e, y1: e.y1 + dy, y2: e.y2 + dy };
  if (e.k === 'fill') return { ...e, loops: e.loops.map((l) => l.map((v, i) => (i % 2 ? v + dy : v))) };
  return { ...e, y: e.y + dy };
}

/* ───────────────────────── schedules ───────────────────────── */

function scheduleSheet(model: DrawingModel, number: string, meta: Meta): Sheet {
  const items: DrawItem[] = [];
  titleBlock(items, meta, number, 'Door and window schedules', '');
  const levels = [...new Set(model.openings.flatMap((o) => Object.keys(o.levels)))].slice(0, 6);
  const widths = [18, 46, 22, 22, ...levels.map(() => Math.min(30, 150 / Math.max(levels.length, 1))), 18];
  const total = widths.reduce((a, b) => a + b, 0);
  const area = areaOf(meta.page);
  const x0 = area.x + 4;
  let y = area.y + 6;
  const rowH = 6;
  const hline = (at: number, w = 0.18) => items.push({ t: 'line', x1: x0, y1: at, x2: x0 + total, y2: at, w });
  const row = (cells: string[], bold = false) => {
    let x = x0;
    cells.forEach((c, i) => {
      items.push({ t: 'text', x: x + 2, y: y + 4.2, s: 7.5, text: c.length > 26 ? `${c.slice(0, 25)}.` : c, bold });
      items.push({ t: 'line', x1: x, y1: y, x2: x, y2: y + rowH, w: 0.18 });
      x += widths[i];
    });
    items.push({ t: 'line', x1: x, y1: y, x2: x, y2: y + rowH, w: 0.18 });
    hline(y);
    y += rowH;
    hline(y);
  };
  for (const kind of ['door', 'window'] as const) {
    const list = model.openings.filter((o) => o.kind === kind);
    if (!list.length || y > area.y + area.h - 30) continue;
    items.push({ t: 'text', x: x0, y: y + 3, s: 10, text: `${kind.toUpperCase()} SCHEDULE`, bold: true });
    y += 6;
    row(['Mark', 'Description', 'Width', 'Height', ...levels, 'Total'], true);
    for (const o of list) {
      if (y > area.y + area.h - 8) break;
      row([o.tag, o.lift ? 'Lift landing door' : o.material ?? 'Material not specified', String(o.width), String(o.height), ...levels.map((l) => String(o.levels[l] ?? 0)), String(o.ids.length)]);
    }
    y += 10;
  }
  return { number, title: 'Door and window schedules', scale: '', w: meta.page.w, h: meta.page.h, items };
}

/* ───────────────────────── the set ───────────────────────── */

export function makeSheets(model: DrawingModel, date = new Date().toISOString().slice(0, 10), paper: Paper = 'A1'): Sheet[] {
  const meta: Meta = { page: PAGES[paper], project: model.project, date };
  const sheets: Sheet[] = [];
  const [x0, y0, x1, y1] = model.extent;

  model.plans.forEach((plan, i) => {
    const title = `${plan.name} plan`;
    sheets.push(viewSheet(`A-${101 + i}`, title, [{ title, build: (c) => planView(model, plan, c), w: x1 - x0, h: y1 - y0, padW: 82, padH: 92 }], { ...meta, north: true, legend: true }));
  });

  const height = (seen: Edge2[]) => {
    const r = viewRange([], seen);
    return { w: Number.isFinite(r.lo) ? r.hi - r.lo : 1, h: Number.isFinite(r.z0) ? r.z1 - Math.max(r.z0, groundOf(model)) : 1 };
  };
  const elevation = (e: Elevation): View => ({ title: `${e.name} elevation`, build: (c) => elevationView(model, e, c), ...height(e.seen), padW: 58, padH: 20 });
  const [south, north, east, west] = model.elevations;
  if (south) sheets.push(viewSheet('A-201', 'South and north elevations', [elevation(south), elevation(north)], meta));
  if (east) sheets.push(viewSheet('A-202', 'East and west elevations', [elevation(east), elevation(west)], meta));

  model.sections.forEach((s, i) => {
    const r = viewRange(s.cuts, s.seen);
    if (!Number.isFinite(r.lo)) return;
    const title = `Section ${s.name}`;
    sheets.push(viewSheet(`A-${301 + i}`, title, [{ title, build: (c) => sectionView(model, s, c), w: r.hi - r.lo, h: r.z1 - r.z0, padW: 58, padH: 22 }], { ...meta, legend: true }));
  });

  if (model.openings.length) sheets.push(scheduleSheet(model, 'A-601', meta));
  return sheets;
}

/* ───────────────────────── output ───────────────────────── */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const PT = 0.3528;
const DASH: Record<Dash, number[]> = { dash: [2, 1.2], chain: [6, 1.2, 0.8, 1.2] };
const f2 = (n: number) => n.toFixed(2);

export function sheetToSvg(sheet: Sheet): string {
  const out: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${sheet.w} ${sheet.h}" width="100%" style="background:#fff">`];
  out.push(`<rect width="${sheet.w}" height="${sheet.h}" fill="#ffffff"/>`);
  for (const it of sheet.items) {
    if (it.t === 'line') {
      out.push(`<line x1="${f2(it.x1)}" y1="${f2(it.y1)}" x2="${f2(it.x2)}" y2="${f2(it.y2)}" stroke="${it.c ?? '#111111'}" stroke-width="${it.w}"${it.dash ? ` stroke-dasharray="${DASH[it.dash].join(' ')}"` : ''}/>`);
    } else if (it.t === 'poly') {
      const d = it.loops.map((l) => `M${l.map(f2).join(' ')}Z`).join('');
      out.push(`<path d="${d}" fill="${it.c}" fill-rule="evenodd"/>`);
    } else if (it.t === 'circle') {
      out.push(`<circle cx="${f2(it.x)}" cy="${f2(it.y)}" r="${f2(it.r)}" fill="#ffffff" stroke="#111111" stroke-width="${it.w}"/>`);
    } else if (it.text) {
      const turn = it.rot ? ` transform="rotate(${-it.rot} ${f2(it.x)} ${f2(it.y)})"` : '';
      if (it.bg) {
        // a white patch so that lines behind a label do not strike through it
        const w = it.text.length * it.s * PT * (it.bold ? 0.64 : 0.54);
        out.push(`<rect x="${f2(it.x - w / 2)}" y="${f2(it.y - it.s * PT * 0.8)}" width="${f2(w)}" height="${f2(it.s * PT)}" fill="#ffffff"/>`);
      }
      out.push(`<text x="${f2(it.x)}" y="${f2(it.y)}" font-family="Helvetica, Arial, sans-serif" font-size="${f2(it.s * PT)}" font-weight="${it.bold ? 700 : 400}" fill="${it.c ?? '#111111'}" text-anchor="${it.anchor ?? 'start'}"${turn}>${esc(it.text)}</text>`);
    }
  }
  out.push('</svg>');
  return out.join('');
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** The built-in PDF fonts have no minus sign. */
const pdfText = (s: string) => s.replace(/−/g, '-');

/** One landscape PDF, one page per sheet, at each sheet's paper size. */
export async function sheetsToPdf(sheets: Sheet[]): Promise<Blob> {
  const { jsPDF } = await import('jspdf');
  const size = (s?: Sheet): [number, number] => [s?.w ?? 841, s?.h ?? 594];
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: size(sheets[0]), compress: true });
  sheets.forEach((sheet, i) => {
    if (i > 0) doc.addPage(size(sheet), 'landscape');
    for (const it of sheet.items) {
      if (it.t === 'line') {
        doc.setDrawColor(...hexToRgb(it.c ?? '#111111'));
        doc.setLineWidth(it.w);
        doc.setLineDashPattern(it.dash ? DASH[it.dash] : [], 0);
        doc.line(it.x1, it.y1, it.x2, it.y2);
      } else if (it.t === 'poly') {
        doc.setFillColor(...hexToRgb(it.c));
        for (const l of it.loops) {
          const steps: [number, number][] = [];
          for (let k = 2; k < l.length; k += 2) steps.push([l[k] - l[k - 2], l[k + 1] - l[k - 1]]);
          doc.lines(steps, l[0], l[1], [1, 1], 'F', true);
        }
      } else if (it.t === 'circle') {
        doc.setFillColor(255, 255, 255);
        doc.setDrawColor(17, 17, 17);
        doc.setLineWidth(it.w);
        doc.setLineDashPattern([], 0);
        doc.circle(it.x, it.y, it.r, 'FD');
      } else if (it.text) {
        doc.setTextColor(...hexToRgb(it.c ?? '#111111'));
        doc.setFont('helvetica', it.bold ? 'bold' : 'normal');
        doc.setFontSize(it.s);
        const align = it.anchor === 'middle' ? 'center' : it.anchor === 'end' ? 'right' : 'left';
        if (it.bg) {
          const w = doc.getTextWidth(pdfText(it.text)) + 0.8;
          doc.setFillColor(255, 255, 255);
          doc.rect(it.x - w / 2, it.y - it.s * PT * 0.8, w, it.s * PT, 'F');
        }
        if (it.rot) {
          // jsPDF rotates about the start of the text, so centre it by hand
          const w = doc.getTextWidth(pdfText(it.text));
          const back = align === 'center' ? w / 2 : align === 'right' ? w : 0;
          const a = (it.rot * Math.PI) / 180;
          doc.text(pdfText(it.text), it.x - back * Math.cos(a), it.y + back * Math.sin(a), { angle: it.rot });
        } else doc.text(pdfText(it.text), it.x, it.y, { align });
      }
    }
  });
  return doc.output('blob');
}

/* ───────────────────────── DXF for CAD ───────────────────────── */

const LAYERS: Record<string, number> = {
  'A-WALL': 7, 'A-DOOR': 3, 'A-GLAZ': 4, 'A-ROOF': 5, 'A-STRS': 2, 'A-FURN': 9, 'A-DETL': 8, 'A-PATT': 8,
  'P-FIXT': 6, 'S-COLS': 1, 'S-BEAM': 30, 'S-SLAB': 40, 'S-FNDN': 32, 'S-GRID': 1,
  'A-ANNO-DIMS': 3, 'A-ANNO-TEXT': 7, 'A-ANNO-SYMB': 6,
};

/**
 * AutoCAD R12 ASCII DXF, which every CAD program opens. Real size in millimetres, the
 * model's own X and Y, one layer per kind of thing.
 */
export function sheetToDxf(sheet: Sheet): string {
  const cad = sheet.cad;
  if (!cad) return '';
  const out: (string | number)[] = [];
  const put = (...pairs: (string | number)[]) => out.push(...pairs);
  const mm = (v: number) => (v * 1000).toFixed(1);
  const ascii = (s: string) => s.replace(/²/g, '2').replace(/³/g, '3').replace(/±/g, '%%p').replace(/−/g, '-').replace(/[^\x20-\x7e%]/g, '?');

  put(0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1009', 9, '$INSUNITS', 70, 4, 9, '$LTSCALE', 40, cad.den, 0, 'ENDSEC');
  put(0, 'SECTION', 2, 'TABLES');
  put(0, 'TABLE', 2, 'LTYPE', 70, 3);
  put(0, 'LTYPE', 2, 'CONTINUOUS', 70, 0, 3, 'Solid', 72, 65, 73, 0, 40, 0);
  put(0, 'LTYPE', 2, 'DASHED', 70, 0, 3, 'Dashed', 72, 65, 73, 2, 40, 3, 49, 2, 49, -1);
  put(0, 'LTYPE', 2, 'CENTER', 70, 0, 3, 'Centre', 72, 65, 73, 4, 40, 9, 49, 6, 49, -1.2, 49, 0.6, 49, -1.2);
  put(0, 'ENDTAB');
  put(0, 'TABLE', 2, 'LAYER', 70, Object.keys(LAYERS).length);
  for (const [name, colour] of Object.entries(LAYERS)) put(0, 'LAYER', 2, name, 70, 0, 62, colour, 6, 'CONTINUOUS');
  put(0, 'ENDTAB', 0, 'ENDSEC');
  put(0, 'SECTION', 2, 'ENTITIES');
  for (const e of cad.ents) {
    if (e.k === 'line') {
      put(0, 'LINE', 8, e.layer);
      if (e.dash) put(6, e.dash === 'chain' ? 'CENTER' : 'DASHED');
      put(10, mm(e.x1), 20, mm(e.y1), 11, mm(e.x2), 21, mm(e.y2));
    } else if (e.k === 'circle') {
      put(0, 'CIRCLE', 8, e.layer, 10, mm(e.x), 20, mm(e.y), 40, mm(e.r));
    } else if (e.k === 'arc') {
      const deg = (a: number) => (((a * 180) / Math.PI + 360) % 360).toFixed(3);
      put(0, 'ARC', 8, e.layer, 10, mm(e.x), 20, mm(e.y), 40, mm(e.r), 50, deg(e.a0), 51, deg(e.a1));
    } else if (e.k === 'text') {
      put(0, 'TEXT', 8, e.layer, 10, mm(e.x), 20, mm(e.y), 40, mm(e.h), 1, ascii(e.text));
      if (e.rot) put(50, e.rot);
      if (e.anchor !== 'start') put(72, e.anchor === 'middle' ? 1 : 2, 11, mm(e.x), 21, mm(e.y));
    }
  }
  put(0, 'ENDSEC', 0, 'EOF');
  return `${out.join('\r\n')}\r\n`;
}
