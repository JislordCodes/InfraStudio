/**
 * Turns the measured model into the content of a drawing set, in model metres: plans with
 * rooms, doors and windows, sections, elevations, the structural grid and the levels.
 * The sheet layout (drawings.ts) adds dimensions, symbols and title blocks.
 */
import { sliceMesh, type MeshData } from '../geom.ts';
import type { ElementRecord, ModelTable, SlicePlane } from '../types.ts';
import { openingTypes, tagMap, type OpeningType } from '../tags.ts';
import { materialOf } from '../boq.ts';
import { visibleEdges, type Edge2, type Item, type View } from './project.ts';

export interface SpacePoint {
  name: string;
  x: number;
  y: number;
  z: number;
}

/** How a cut surface is shaded. */
export type Poche = 'concrete' | 'masonry' | 'solid' | 'glass' | 'none';

export interface Cut {
  cls: string;
  poche: Poche;
  /** closed outlines, x y x y ... */
  loops: number[][];
  /** cut lines that did not close */
  lines: [number, number, number, number][];
}

export interface Opening {
  tag: string;
  cx: number;
  cy: number;
  /** unit vector along the wall */
  ux: number;
  uy: number;
  width: number;
  thickness: number;
}

export interface Door extends Opening {
  style: 'single' | 'double' | 'sliding';
  /** +1 or -1: which side of the wall the leaf opens to */
  side: 1 | -1;
  /** +1 or -1: which end of the opening carries the hinge */
  hinge: 1 | -1;
}

export interface Room {
  name: string;
  number: string;
  area: number;
  x: number;
  y: number;
}

export interface LevelRooms {
  level: string;
  rooms: Room[];
}

export interface Plan {
  name: string;
  elevation: number;
  cutZ: number;
  cuts: Cut[];
  seen: Edge2[];
  doors: Door[];
  windows: Opening[];
  rooms: Room[];
  stairs: { x: number; y: number; dx: number; dy: number; up: boolean }[];
}

export interface Section {
  name: string;
  /** 'x' means the plane is at a fixed x */
  axis: 'x' | 'y';
  at: number;
  cuts: Cut[];
  seen: Edge2[];
}

export interface Elevation {
  name: 'South' | 'North' | 'East' | 'West';
  seen: Edge2[];
  /** +1 if the paper's right is the model's increasing coordinate */
  sense: 1 | -1;
}

export interface GridLine {
  label: string;
  at: number;
}

export interface DrawingModel {
  project: string;
  levels: { name: string; elevation: number }[];
  plans: Plan[];
  sections: Section[];
  elevations: Elevation[];
  /** lines at fixed x (lettered) and fixed y (numbered) */
  grid: { x: GridLine[]; y: GridLine[] };
  openings: OpeningType[];
  /** plan extent of walls and columns: minX, minY, maxX, maxY */
  extent: [number, number, number, number];
}

const CEILING = /^Ifc(LightFixture|AirTerminal|Alarm|UnitaryEquipment)$/;

function pocheOf(e: ElementRecord): Poche {
  const word = materialOf(e).word;
  if (e.cls === 'IfcWindow' || word === 'glass') return 'glass';
  if (/^Ifc(Column|Slab|Beam|Footing|Stair|StairFlight)$/.test(e.cls)) return word === 'steel' || word === 'timber' ? 'solid' : 'concrete';
  if (/^IfcWall/.test(e.cls)) return word === 'concrete' ? 'concrete' : word === 'brickwork' || word === 'blockwork' || word === 'stone' ? 'masonry' : 'solid';
  if (/^Ifc(Member|Plate|Roof)$/.test(e.cls)) return 'solid';
  return 'none';
}

/** Joins cut segments end to end into closed outlines. */
export function chain(segs: [number, number, number, number][]): { loops: number[][]; lines: [number, number, number, number][] } {
  const key = (x: number, y: number) => `${Math.round(x * 500)},${Math.round(y * 500)}`;
  const at = new Map<string, number[]>();
  segs.forEach((s, i) => {
    for (const k of [key(s[0], s[1]), key(s[2], s[3])]) {
      const list = at.get(k);
      if (list) list.push(i);
      else at.set(k, [i]);
    }
  });
  const used = new Uint8Array(segs.length);
  const loops: number[][] = [];
  const lines: [number, number, number, number][] = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const startKey = key(segs[i][0], segs[i][1]);
    const pts = [segs[i][0], segs[i][1], segs[i][2], segs[i][3]];
    const taken = [i];
    let end = key(segs[i][2], segs[i][3]);
    while (end !== startKey) {
      const next = at.get(end)?.find((j) => !used[j]);
      if (next === undefined) break;
      used[next] = 1;
      taken.push(next);
      const s = segs[next];
      const forward = key(s[0], s[1]) === end;
      const x = forward ? s[2] : s[0];
      const y = forward ? s[3] : s[1];
      pts.push(x, y);
      end = key(x, y);
    }
    if (end === startKey && taken.length > 2) loops.push(pts.slice(0, -2));
    else for (const j of taken) lines.push(segs[j]);
  }
  return { loops, lines };
}

function cutAll(elements: ElementRecord[], meshes: Map<number, MeshData>, plane: SlicePlane): Cut[] {
  const axis = plane.kind === 'plan' ? 2 : plane.kind === 'sectionX' ? 0 : 1;
  const level = plane.kind === 'plan' ? plane.z : plane.kind === 'sectionX' ? plane.x : plane.y;
  const out: Cut[] = [];
  for (const e of elements) {
    if (e.bbox[axis] > level || e.bbox[axis + 3] < level) continue;
    const mesh = meshes.get(e.id);
    if (!mesh) continue;
    const segs = sliceMesh(mesh, plane).filter((s) => Math.hypot(s[2] - s[0], s[3] - s[1]) > 1e-4);
    if (!segs.length) continue;
    out.push({ cls: e.cls, poche: pocheOf(e), ...chain(segs) });
  }
  return out;
}

/* ───────────────────────── openings and rooms ───────────────────────── */

/** Direction and size of a door or window on plan, from the spread of its points. */
function planAxis(mesh: MeshData): { cx: number; cy: number; ux: number; uy: number; width: number; thickness: number } {
  const p = mesh.pos;
  let mx = 0, my = 0;
  const n = p.length / 3;
  for (let i = 0; i < p.length; i += 3) {
    mx += p[i];
    my += p[i + 1];
  }
  mx /= n;
  my /= n;
  let xx = 0, yy = 0, xy = 0;
  for (let i = 0; i < p.length; i += 3) {
    const dx = p[i] - mx, dy = p[i + 1] - my;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  let angle = 0.5 * Math.atan2(2 * xy, xx - yy);
  // walls are nearly always square to the model axes
  const quarter = Math.PI / 2;
  if (Math.abs(angle - Math.round(angle / quarter) * quarter) < 0.09) angle = Math.round(angle / quarter) * quarter;
  const ux = Math.cos(angle), uy = Math.sin(angle);
  let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    const a = p[i] * ux + p[i + 1] * uy;
    const b = -p[i] * uy + p[i + 1] * ux;
    a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b);
  }
  const a = (a0 + a1) / 2, b = (b0 + b1) / 2;
  return { cx: a * ux - b * uy, cy: a * uy + b * ux, ux, uy, width: a1 - a0, thickness: b1 - b0 };
}

const CELL = 0.05;

/** A top view grid of the walls, used to find the rooms they enclose. */
class Grid {
  w: number;
  h: number;
  x0: number;
  y0: number;
  cells: Int32Array;
  constructor(extent: [number, number, number, number]) {
    this.x0 = extent[0] - 1;
    this.y0 = extent[1] - 1;
    this.w = Math.min(2400, Math.ceil((extent[2] - extent[0] + 2) / CELL));
    this.h = Math.min(2400, Math.ceil((extent[3] - extent[1] + 2) / CELL));
    this.cells = new Int32Array(this.w * this.h); // 0 open, -1 wall, >0 region
  }
  private put(x: number, y: number) {
    const i = Math.floor((x - this.x0) / CELL), j = Math.floor((y - this.y0) / CELL);
    if (i >= 0 && j >= 0 && i < this.w && j < this.h) this.cells[j * this.w + i] = -1;
  }
  at(x: number, y: number): number {
    const i = Math.floor((x - this.x0) / CELL), j = Math.floor((y - this.y0) / CELL);
    return i >= 0 && j >= 0 && i < this.w && j < this.h ? this.cells[j * this.w + i] : 1;
  }
  line(x1: number, y1: number, x2: number, y2: number) {
    const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1) / (CELL / 2)) + 1;
    for (let k = 0; k <= n; k++) this.put(x1 + ((x2 - x1) * k) / n, y1 + ((y2 - y1) * k) / n);
  }
  polygon(loop: number[]) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 1; i < loop.length; i += 2) {
      lo = Math.min(lo, loop[i]);
      hi = Math.max(hi, loop[i]);
    }
    for (let y = lo + CELL / 2; y < hi; y += CELL) {
      const xs: number[] = [];
      for (let i = 0; i < loop.length; i += 2) {
        const ax = loop[i], ay = loop[i + 1], bx = loop[(i + 2) % loop.length], by = loop[(i + 3) % loop.length];
        if (ay > y !== by > y) xs.push(ax + ((y - ay) / (by - ay)) * (bx - ax));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) for (let x = xs[k]; x <= xs[k + 1]; x += CELL) this.put(x, y);
    }
    for (let i = 0; i < loop.length; i += 2) this.line(loop[i], loop[i + 1], loop[(i + 2) % loop.length], loop[(i + 3) % loop.length]);
  }

  /** Labels every enclosed region. Region 1 is outside. */
  regions(): { id: number; area: number; x: number; y: number }[] {
    const { w, h, cells } = this;
    const fill = (start: number, id: number): number[] => {
      const stack = [start];
      const seen: number[] = [];
      cells[start] = id;
      while (stack.length) {
        const c = stack.pop()!;
        seen.push(c);
        const i = c % w;
        for (const n of [i > 0 ? c - 1 : -1, i < w - 1 ? c + 1 : -1, c - w, c + w]) {
          if (n >= 0 && n < w * h && cells[n] === 0) {
            cells[n] = id;
            stack.push(n);
          }
        }
      }
      return seen;
    };
    if (cells[0] === 0) fill(0, 1);
    // distance from the nearest wall, to put each label in the roomiest spot
    const dist = new Int32Array(w * h).fill(-1);
    let front: number[] = [];
    for (let c = 0; c < w * h; c++) if (cells[c] === -1) { dist[c] = 0; front.push(c); }
    for (let d = 1; front.length; d++) {
      const next: number[] = [];
      for (const c of front) {
        for (const n of [c - 1, c + 1, c - w, c + w]) {
          if (n >= 0 && n < w * h && dist[n] < 0) {
            dist[n] = d;
            next.push(n);
          }
        }
      }
      front = next;
    }
    const out: { id: number; area: number; x: number; y: number }[] = [];
    let id = 2;
    for (let c = 0; c < w * h; c++) {
      if (cells[c] !== 0) continue;
      const members = fill(c, id);
      const area = members.length * CELL * CELL;
      if (area >= 1.2) {
        let sx = 0, sy = 0;
        for (const m of members) { sx += m % w; sy += Math.floor(m / w); }
        sx /= members.length;
        sy /= members.length;
        // the roomiest point, preferring ones near the middle
        let best = members[0], score = -Infinity;
        for (const m of members) {
          const v = dist[m] - 0.15 * Math.hypot((m % w) - sx, Math.floor(m / w) - sy);
          if (v > score) { score = v; best = m; }
        }
        out.push({ id, area, x: this.x0 + ((best % w) + 0.5) * CELL, y: this.y0 + (Math.floor(best / w) + 0.5) * CELL });
      }
      id++;
    }
    return out;
  }
}

/* ───────────────────────── plans ───────────────────────── */

function buildPlan(
  name: string,
  elevation: number,
  levelIndex: number,
  table: ModelTable,
  meshes: Map<number, MeshData>,
  spaces: SpacePoint[],
  operations: Map<number, string>,
  tags: Map<number, string>,
  extent: [number, number, number, number],
): Plan {
  const cutZ = elevation + 1.2;
  const near = table.elements.filter((e) => e.bbox[5] > elevation - 0.3 && e.bbox[2] < cutZ);
  const cuts = cutAll(
    near.filter((e) => e.cls !== 'IfcDoor' && e.cls !== 'IfcWindow' && !CEILING.test(e.cls)),
    meshes,
    { kind: 'plan', z: cutZ },
  );

  // what is seen below the cut: furniture, fittings, stairs, floor edges
  const below: Item[] = near
    .filter((e) => !/^Ifc(Door|Window|Wall|WallStandardCase|Column)$/.test(e.cls) && !CEILING.test(e.cls))
    .filter((e) => !(e.cls === 'IfcCovering' && /ceil|floor/i.test(e.name)) && e.bbox[5] > elevation - 0.05)
    .flatMap((e) => (meshes.get(e.id) ? [{ id: e.id, cls: e.cls, mesh: meshes.get(e.id)! }] : []));
  const view: View = { u: [1, 0, 0], v: [0, 1, 0], d: [0, 0, 1], near: cutZ, far: elevation - 0.1 };
  const walls: Item[] = near
    .filter((e) => /^Ifc(Wall|WallStandardCase|Column)$/.test(e.cls))
    .flatMap((e) => (meshes.get(e.id) ? [{ id: e.id, cls: 'hide', mesh: meshes.get(e.id)! }] : []));
  // walls take part so that they hide what is under them, but their own edges come from the cut
  const seen = visibleEdges([...below, ...walls], view, 2200).filter((s) => s.cls !== 'hide');

  const grid = new Grid(extent);
  for (const c of cuts) {
    if (!/^Ifc(Wall|WallStandardCase|Column|CurtainWall|Window)$/.test(c.cls) && c.poche !== 'glass') continue;
    for (const loop of c.loops) grid.polygon(loop);
    for (const l of c.lines) grid.line(...l);
  }

  const openingsAt = near.filter((e) => (e.cls === 'IfcDoor' || e.cls === 'IfcWindow') && e.bbox[2] < cutZ && e.bbox[5] > elevation + 0.3);
  const geo = openingsAt.flatMap((e) => {
    const mesh = meshes.get(e.id);
    return mesh ? [{ e, o: { tag: tags.get(e.id) ?? '', ...planAxis(mesh) } }] : [];
  });
  // openings close their wall for the purpose of finding rooms
  for (const { o } of geo) {
    for (const k of [-0.5, 0, 0.5]) {
      const t = Math.min(o.thickness, 0.25) * k;
      const half = o.width / 2 + 0.06;
      grid.line(o.cx - o.ux * half - o.uy * t, o.cy - o.uy * half + o.ux * t, o.cx + o.ux * half - o.uy * t, o.cy + o.uy * half + o.ux * t);
    }
  }
  const regions = grid.regions();
  const area = new Map(regions.map((r) => [r.id, r.area]));

  const doors: Door[] = [];
  const windows: Opening[] = [];
  for (const { e, o } of geo) {
    if (e.cls === 'IfcWindow') {
      windows.push(o);
      continue;
    }
    const op = operations.get(e.id) ?? '';
    const style = /lift|elevator|sliding/i.test(e.name) || /SLIDING/.test(op) ? 'sliding' : /DOUBLE_(DOOR|SWING)/.test(op) || o.width >= 1.5 ? 'double' : 'single';
    const probe = (s: number) => grid.at(o.cx - o.uy * s * (o.thickness / 2 + 0.35), o.cy + o.ux * s * (o.thickness / 2 + 0.35));
    const a = probe(1), b = probe(-1);
    // outside doors open outwards for escape; inside doors open into the smaller room
    let side: 1 | -1 = 1;
    if (a === 1) side = 1;
    else if (b === 1) side = -1;
    else side = (area.get(a) ?? Infinity) <= (area.get(b) ?? Infinity) ? 1 : -1;
    // hang the leaf on the end nearer a return wall
    const gap = (end: 1 | -1) => {
      for (let d = 0.05; d < 3; d += 0.05) {
        const along = end * (o.width / 2 + d);
        const out = side * (o.thickness / 2 + 0.3);
        if (grid.at(o.cx + o.ux * along - o.uy * out, o.cy + o.uy * along + o.ux * out) === -1) return d;
      }
      return 3;
    };
    doors.push({ ...o, style, side, hinge: gap(1) < gap(-1) ? 1 : -1 });
  }

  const inRegion = (id: number, e: ElementRecord) => grid.at((e.bbox[0] + e.bbox[3]) / 2, (e.bbox[1] + e.bbox[4]) / 2) === id;
  const lifts = table.elements.filter((e) => e.cls === 'IfcTransportElement' || e.partOf?.cls === 'IfcTransportElement');
  const wcs = near.filter((e) => e.cls === 'IfcSanitaryTerminal' && /(^|_)(wc|pan|toilet|cistern)/i.test(e.name));
  // with no space in the model, the contents usually say what a room is
  const onFloor = near.filter((e) => e.bbox[2] > elevation - 0.3 && !/^Ifc(Wall|WallStandardCase|Column|Slab|Door|Window)$/.test(e.cls));
  const nameByContents = (id: number, size: number): string => {
    if (lifts.some((e) => inRegion(id, e)) && size < 9) return 'Lift shaft';
    if (wcs.some((e) => inRegion(id, e))) return 'Toilet';
    const names = onFloor.filter((e) => inRegion(id, e)).map((e) => e.name).join(' ');
    const has = (re: RegExp) => re.test(names);
    if (has(/reception/i)) return has(/waiting/i) ? 'Reception and waiting' : 'Reception';
    if (has(/waiting/i)) return 'Waiting area';
    if (has(/exam|couch/i)) return 'Consulting room';
    if (has(/cooker|(^|_)hob|oven|fridge|kitchen/i)) return 'Kitchen';
    if (has(/(^|_)bed(_|$)|mattress|wardrobe/i)) return 'Bedroom';
    if (has(/sofa|television|(^|_)tv(_|$)/i)) return 'Living room';
    if (has(/dining/i)) return 'Dining room';
    if (has(/desk|workstation/i)) return 'Office';
    if (has(/(^|_)stair|nosing/i)) return 'Stair hall';
    return 'Room';
  };
  const rooms: Room[] = regions
    .sort((a, b) => b.y - a.y || a.x - b.x)
    .map((r) => {
      const space = spaces.find((s) => s.z > elevation - 0.6 && s.z < elevation + 2 && grid.at(s.x, s.y) === r.id);
      return { name: space?.name ?? nameByContents(r.id, r.area), number: '', area: r.area, x: r.x, y: r.y };
    });
  rooms.forEach((r, i) => (r.number = `${levelIndex}.${String(i + 1).padStart(2, '0')}`));

  // an arrow on the part of each stair that is seen below the cut, pointing the way it climbs
  const stairs = stairBoxes(table)
    .filter((b) => b.box[2] < cutZ && b.box[5] > elevation + 0.5)
    .flatMap((b) => {
      const pts: number[][] = [];
      for (const id of b.ids) {
        const p = meshes.get(id)?.pos;
        if (!p) continue;
        for (let i = 0; i < p.length; i += 3) if (p[i + 2] > elevation - 0.05 && p[i + 2] < cutZ) pts.push([p[i], p[i + 1], p[i + 2]]);
      }
      if (pts.length < 3) return [];
      const lo = [0, 1].map((k) => Math.min(...pts.map((p) => p[k])));
      const hi = [0, 1].map((k) => Math.max(...pts.map((p) => p[k])));
      const axis = hi[0] - lo[0] > hi[1] - lo[1] ? 0 : 1;
      const mid = (lo[axis] + hi[axis]) / 2;
      const meanZ = (list: number[][]) => list.reduce((a, p) => a + p[2], 0) / (list.length || 1);
      const up = meanZ(pts.filter((p) => p[axis] > mid)) >= meanZ(pts.filter((p) => p[axis] <= mid)) ? 1 : -1;
      const run = (hi[axis] - lo[axis]) * 0.8 * up;
      return [{ x: (lo[0] + hi[0]) / 2, y: (lo[1] + hi[1]) / 2, dx: axis === 0 ? run : 0, dy: axis === 1 ? run : 0, up: b.box[2] > elevation - 0.6 }];
    });

  return { name, elevation, cutZ, cuts, seen, doors, windows, rooms, stairs };
}

function stairBoxes(table: ModelTable): { box: ElementRecord['bbox']; ids: number[] }[] {
  const groups = new Map<number, ElementRecord['bbox']>();
  const members = new Map<number, number[]>();
  for (const e of table.elements) {
    const id = /^IfcStair/.test(e.cls) ? e.id : e.partOf?.cls === 'IfcStair' ? e.partOf.id : null;
    if (id == null) continue;
    members.set(id, [...(members.get(id) ?? []), e.id]);
    const g = groups.get(id);
    if (!g) groups.set(id, [...e.bbox]);
    else for (let k = 0; k < 3; k++) { g[k] = Math.min(g[k], e.bbox[k]); g[k + 3] = Math.max(g[k + 3], e.bbox[k + 3]); }
  }
  return [...groups.entries()].map(([id, box]) => ({ box, ids: members.get(id)! }));
}

/* ───────────────────────── grid, sections, elevations ───────────────────────── */

function cluster(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const groups: number[][] = [];
  for (const v of sorted) {
    const g = groups[groups.length - 1];
    if (g && v - g[g.length - 1] < 0.3) g.push(v);
    else groups.push([v]);
  }
  // a grid line needs at least two columns on it
  return groups.filter((g) => g.length >= 2).map((g) => g.reduce((a, b) => a + b, 0) / g.length);
}

function structuralGrid(table: ModelTable): DrawingModel['grid'] {
  const cols = table.elements.filter((e) => e.cls === 'IfcColumn');
  const x = cluster(cols.map((c) => (c.bbox[0] + c.bbox[3]) / 2));
  const y = cluster(cols.map((c) => (c.bbox[1] + c.bbox[4]) / 2));
  if (x.length < 2 || y.length < 2 || x.length > 26 || y.length > 40) return { x: [], y: [] };
  return {
    x: x.map((at, i) => ({ label: String.fromCharCode(65 + i), at })),
    y: y.map((at, i) => ({ label: String(i + 1), at })),
  };
}

/** A position near `want` that does not run along a grid line, where a section would hit a row of columns. */
function clearOf(want: number, lines: GridLine[]): number {
  const hit = lines.find((l) => Math.abs(l.at - want) < 0.35);
  return hit ? hit.at + (want >= hit.at ? 0.5 : -0.5) : want;
}

export function buildDrawingModel(
  table: ModelTable,
  meshes: Map<number, MeshData>,
  spaces: SpacePoint[],
  operations: Map<number, string>,
  /** skip sections and elevations when only the rooms are wanted */
  plansOnly = false,
): DrawingModel {
  const openings = openingTypes(table);
  const tags = tagMap(openings);
  const sorted = [...table.storeys].sort((a, b) => a.elevation - b.elevation);
  const levels: { name: string; elevation: number }[] = [];
  for (const s of sorted) {
    const last = levels[levels.length - 1];
    if (last && Math.abs(last.elevation - s.elevation) < 0.3) continue;
    levels.push({ name: s.name, elevation: s.elevation });
  }
  if (!levels.length) levels.push({ name: 'Ground', elevation: table.bbox?.[2] ?? 0 });

  const core = table.elements.filter((e) => /^Ifc(Wall|WallStandardCase|Column|CurtainWall)$/.test(e.cls));
  const basis = core.length ? core : table.elements;
  const extent: [number, number, number, number] = [
    Math.min(...basis.map((e) => e.bbox[0])),
    Math.min(...basis.map((e) => e.bbox[1])),
    Math.max(...basis.map((e) => e.bbox[3])),
    Math.max(...basis.map((e) => e.bbox[4])),
  ];
  const grid = structuralGrid(table);

  // levels that actually have walls get a plan
  const planned = levels.filter((l) => core.some((e) => e.bbox[2] < l.elevation + 1.2 && e.bbox[5] > l.elevation + 1.2)).slice(0, 10);
  const plans = planned.map((l, i) => buildPlan(l.name, l.elevation, i, table, meshes, spaces, operations, tags, extent));

  if (plansOnly) return { project: table.project, levels, plans, sections: [], elevations: [], grid, openings, extent };

  const all: Item[] = table.elements.flatMap((e) => (meshes.get(e.id) ? [{ id: e.id, cls: e.cls, mesh: meshes.get(e.id)! }] : []));
  // fittings inside the building do not show on an elevation
  const outside = all.filter((i) => !/^Ifc(Furniture|FurnishingElement|SanitaryTerminal|LightFixture|AirTerminal|Alarm|UnitaryEquipment|DiscreteAccessory)$/.test(i.cls));

  const stair = stairBoxes(table)[0]?.box;
  const atY = clearOf(stair ? (stair[1] + stair[4]) / 2 : (extent[1] + extent[3]) / 2, grid.y);
  const atX = clearOf(stair ? (stair[0] + stair[3]) / 2 : (extent[0] + extent[2]) / 2, grid.x);
  const sections: Section[] = [
    {
      name: 'A-A', axis: 'y', at: atY,
      cuts: cutAll(table.elements, meshes, { kind: 'sectionY', y: atY }),
      seen: visibleEdges(all, { u: [1, 0, 0], v: [0, 0, 1], d: [0, -1, 0], near: -atY, far: -Infinity }),
    },
    {
      name: 'B-B', axis: 'x', at: atX,
      cuts: cutAll(table.elements, meshes, { kind: 'sectionX', x: atX }),
      seen: visibleEdges(all, { u: [0, 1, 0], v: [0, 0, 1], d: [1, 0, 0], near: atX, far: -Infinity }),
    },
  ];

  const look = (name: Elevation['name'], u: [number, number, number], d: [number, number, number], sense: 1 | -1): Elevation => ({
    name,
    sense,
    seen: visibleEdges(outside, { u, v: [0, 0, 1], d, near: Infinity, far: -Infinity }),
  });
  const elevations: Elevation[] = [
    look('South', [1, 0, 0], [0, -1, 0], 1),
    look('North', [-1, 0, 0], [0, 1, 0], -1),
    look('East', [0, 1, 0], [1, 0, 0], 1),
    look('West', [0, -1, 0], [-1, 0, 0], -1),
  ];

  return { project: table.project, levels, plans, sections, elevations, grid, openings, extent };
}
