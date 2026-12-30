/**
 * Line drawing from triangle meshes: the sharp edges of each element, with the hidden parts
 * removed by a depth buffer. Used for elevations, for what lies beyond a section cut, and
 * for what is seen below the cut on a plan.
 */
import type { MeshData } from '../geom.ts';
import type { Vec3 } from '../types.ts';

export interface View {
  /** right on the paper */
  u: Vec3;
  /** up on the paper */
  v: Vec3;
  /** towards the viewer */
  d: Vec3;
  /** nothing nearer than this is drawn or hides anything (the cut plane) */
  near: number;
  /** nothing farther than this is drawn */
  far: number;
}

export interface Item {
  id: number;
  cls: string;
  mesh: MeshData;
}

export interface Edge2 {
  cls: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const dot = (a: Vec3, x: number, y: number, z: number) => a[0] * x + a[1] * y + a[2] * z;

/** Edges where the surface turns by more than about 20 degrees, or simply ends. */
export function featureEdges(mesh: MeshData): [number, number][] {
  const p = mesh.pos;
  const ids = new Map<string, number>();
  const weld: number[] = new Array(p.length / 3);
  const first: number[] = [];
  for (let i = 0; i < p.length / 3; i++) {
    const key = `${Math.round(p[i * 3] * 1000)},${Math.round(p[i * 3 + 1] * 1000)},${Math.round(p[i * 3 + 2] * 1000)}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = first.length;
      ids.set(key, id);
      first.push(i);
    }
    weld[i] = id;
  }
  const edges = new Map<string, { a: number; b: number; n: Vec3; faces: number; sharp: boolean }>();
  const ix = mesh.idx;
  for (let t = 0; t < ix.length; t += 3) {
    const v = [ix[t], ix[t + 1], ix[t + 2]];
    const [a, b, c] = v.map((i) => i * 3);
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const wx = p[c] - p[a], wy = p[c + 1] - p[a + 1], wz = p[c + 2] - p[a + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-10) continue;
    const n: Vec3 = [nx / len, ny / len, nz / len];
    for (let k = 0; k < 3; k++) {
      const i = weld[v[k]];
      const j = weld[v[(k + 1) % 3]];
      if (i === j) continue;
      const key = i < j ? `${i}_${j}` : `${j}_${i}`;
      const e = edges.get(key);
      if (!e) edges.set(key, { a: first[i], b: first[j], n, faces: 1, sharp: false });
      else {
        e.faces++;
        if (Math.abs(e.n[0] * n[0] + e.n[1] * n[1] + e.n[2] * n[2]) < 0.94) e.sharp = true;
      }
    }
  }
  const out: [number, number][] = [];
  for (const e of edges.values()) if (e.sharp || e.faces === 1) out.push([e.a, e.b]);
  return out;
}

const TOLERANCE = 0.02;

export function visibleEdges(items: Item[], view: View, resolution = 2000): Edge2[] {
  const projected = items.map((it) => {
    const p = it.mesh.pos;
    const q = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 3) {
      q[i] = dot(view.u, p[i], p[i + 1], p[i + 2]);
      q[i + 1] = dot(view.v, p[i], p[i + 1], p[i + 2]);
      q[i + 2] = dot(view.d, p[i], p[i + 1], p[i + 2]);
    }
    return q;
  });
  let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
  for (const q of projected) {
    for (let i = 0; i < q.length; i += 3) {
      if (q[i] < minU) minU = q[i];
      if (q[i] > maxU) maxU = q[i];
      if (q[i + 1] < minV) minV = q[i + 1];
      if (q[i + 1] > maxV) maxV = q[i + 1];
    }
  }
  if (!Number.isFinite(minU)) return [];
  const px = Math.max(Math.max(maxU - minU, maxV - minV) / resolution, 0.004);
  const W = Math.ceil((maxU - minU) / px) + 3;
  const H = Math.ceil((maxV - minV) / px) + 3;
  const depth = new Float32Array(W * H).fill(-Infinity);

  // depth buffer: the nearest surface at each pixel, ignoring what the cut plane removed
  items.forEach((it, n) => {
    const q = projected[n];
    const ix = it.mesh.idx;
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
      const ax = (q[a] - minU) / px + 1, ay = (q[a + 1] - minV) / px + 1, az = q[a + 2];
      const bx = (q[b] - minU) / px + 1, by = (q[b + 1] - minV) / px + 1, bz = q[b + 2];
      const cx = (q[c] - minU) / px + 1, cy = (q[c + 1] - minV) / px + 1, cz = q[c + 2];
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (Math.abs(area) < 1e-9 || Math.min(az, bz, cz) > view.near) continue;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx))), x1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx)));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy))), y1 = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy)));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const w1 = ((x + 0.5 - ax) * (cy - ay) - (y + 0.5 - ay) * (cx - ax)) / area;
          const w2 = ((bx - ax) * (y + 0.5 - ay) - (by - ay) * (x + 0.5 - ax)) / area;
          if (w1 < 0 || w2 < 0 || w1 + w2 > 1) continue;
          const z = az + w1 * (bz - az) + w2 * (cz - az);
          if (z <= view.near && z > depth[y * W + x]) depth[y * W + x] = z;
        }
      }
    }
  });

  // an edge sample shows if nothing covers it in its own pixel or a neighbour
  const seen = (u: number, v: number, z: number): boolean => {
    if (z > view.near + TOLERANCE || z < view.far) return false;
    const x = Math.floor((u - minU) / px + 1);
    const y = Math.floor((v - minV) / px + 1);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const i = (y + dy) * W + (x + dx);
        if (i >= 0 && i < depth.length && depth[i] <= z + TOLERANCE) return true;
      }
    }
    return false;
  };

  const out: Edge2[] = [];
  const done = new Set<string>();
  const r = (n: number) => Math.round(n * 200);
  items.forEach((it, n) => {
    const q = projected[n];
    for (const [i, j] of featureEdges(it.mesh)) {
      const a = i * 3, b = j * 3;
      const du = q[b] - q[a], dv = q[b + 1] - q[a + 1], dz = q[b + 2] - q[a + 2];
      const length = Math.hypot(du, dv);
      if (length < 0.01) continue;
      const steps = Math.min(600, Math.max(2, Math.ceil(length / (px * 3))));
      let start = -1;
      for (let s = 0; s <= steps; s++) {
        // sample the middle of each step so that ends shared with other faces do not leak
        const m = (s + 0.5) / steps;
        const visible = s < steps && seen(q[a] + du * m, q[a + 1] + dv * m, q[a + 2] + dz * m);
        if (visible && start < 0) start = s;
        if (!visible && start >= 0) {
          const t0 = start / steps, t1 = s / steps;
          const e = { cls: it.cls, x1: q[a] + du * t0, y1: q[a + 1] + dv * t0, x2: q[a] + du * t1, y2: q[a + 1] + dv * t1 };
          const p1 = `${r(e.x1)},${r(e.y1)}`, p2 = `${r(e.x2)},${r(e.y2)}`;
          const key = p1 < p2 ? `${p1}|${p2}` : `${p2}|${p1}`;
          if (p1 !== p2 && !done.has(key)) {
            done.add(key);
            out.push(e);
          }
          start = -1;
        }
      }
    }
  });
  return out;
}
