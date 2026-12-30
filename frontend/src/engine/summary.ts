// A short text description of the open model, sent along with a chat question
// so the assistant can answer from the real model instead of guessing.

import type { ModelTable } from './types';
import { formatQuantity, type Schedule } from './schedule';
import { amountOf, billTotals, formatMoney, round2, type Bill, type BillSettings } from './boq';
import { cleanName, openingTypes } from './tags';
import type { LevelRooms } from './drawing/model';
import type { RuleReport } from './rules';

const MAX_CLASSES = 30;
const MAX_BILL_ITEMS = 200;
const MAX_ROOMS = 120;
const MAX_FINDINGS = 30;
/** the chat service takes this much; the element list, which comes last, gives way first */
export const CONTEXT_LIMIT = 60000;

/** A description of one model, with the URL it was measured from (null for a local file). */
export interface ModelContext {
  url: string | null;
  text: string;
}

/** Every element, under its level and class, with the names that share a size on one line. */
function elementList(table: ModelTable): string[] {
  const s = table.unitScale || 1;
  const n2 = (v: number) => (v * s).toFixed(2);
  const groups = new Map<string, Map<string, Map<string, number>>>();
  for (const e of table.elements) {
    const head = `${e.storey ?? 'No level'}, ${e.cls}`;
    const size = `${n2(e.size.length)}x${n2(e.size.thickness)}x${n2(e.size.height)}`;
    const name = cleanName(e.name) || 'unnamed';
    const sizes = groups.get(head) ?? groups.set(head, new Map()).get(head)!;
    const names = sizes.get(size) ?? sizes.set(size, new Map()).get(size)!;
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const lines: string[] = [];
  for (const [head, sizes] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`${head}:`);
    for (const [size, names] of sizes) {
      lines.push(`- ${size}: ${[...names].map(([n, c]) => (c > 1 ? `${n} x${c}` : n)).join(', ')}`);
    }
  }
  return lines;
}

const n1 = (v: number) => (Math.round(v * 10) / 10).toString();

/** Drawing priority: later entries are drawn over earlier ones. */
const GLYPHS: [string, string][] = [
  ['IfcRoof', 'r'],
  ['IfcSlab', 's'],
  ['IfcCovering', 'c'],
  ['IfcBeam', 'b'],
  ['IfcMember', 'm'],
  ['IfcFurnishingElement', 'f'],
  ['IfcFurniture', 'f'],
  ['IfcRailing', 'l'],
  ['IfcWall', 'W'],
  ['IfcWallStandardCase', 'W'],
  ['IfcCurtainWall', 'W'],
  ['IfcColumn', 'C'],
  ['IfcStair', 'T'],
  ['IfcStairFlight', 'T'],
  ['IfcWindow', 'N'],
  ['IfcDoor', 'D'],
];
const PRIORITY = new Map(GLYPHS.map(([cls], i) => [cls, i]));
const GLYPH = new Map(GLYPHS);

/** A text drawing of the model from above and from the side, so the chat
 *  assistant can reason about shape and layout, not just counts. */
export function sketchModel(table: ModelTable): string[] {
  const b = table.bbox;
  if (!b) return [];
  const s = table.unitScale || 1;
  const dx = Math.max(1e-6, b[3] - b[0]);
  const dy = Math.max(1e-6, b[4] - b[1]);
  const dz = Math.max(1e-6, b[5] - b[2]);

  type Grid = { prio: number; ch: string }[][];
  const blank = (rows: number, cols: number): Grid =>
    Array.from({ length: rows }, () => Array.from({ length: cols }, () => ({ prio: -1, ch: '.' })));
  const render = (g: Grid) => g.map((row) => row.map((c) => c.ch).join('')).join('\n');

  // Characters are about twice as tall as wide, so a row covers twice the length of a column.
  const colW = Math.max(dx / 48, dy / 48);
  const cols = Math.max(1, Math.ceil(dx / colW));
  const rows = Math.max(1, Math.ceil(dy / (2 * colW)));
  const plan = blank(rows, cols);
  const eRows = 14;
  const eColW = dx / 48;
  const eCols = Math.max(1, Math.ceil(dx / eColW));
  const eRowH = dz / eRows;
  const elev = blank(eRows, eCols);

  const paint = (g: Grid, r0: number, r1: number, c0: number, c1: number, prio: number, ch: string) => {
    for (let r = Math.max(0, r0); r <= Math.min(g.length - 1, r1); r++) {
      for (let c = Math.max(0, c0); c <= Math.min(g[0].length - 1, c1); c++) {
        if (prio >= g[r][c].prio) g[r][c] = { prio, ch };
      }
    }
  };

  for (const e of table.elements) {
    const prio = PRIORITY.get(e.cls);
    if (prio === undefined) continue;
    const ch = GLYPH.get(e.cls)!;
    const c0 = Math.floor((e.bbox[0] - b[0]) / colW);
    const c1 = Math.floor((e.bbox[3] - b[0]) / colW - 1e-9);
    // North (larger y) is the top row.
    const r0 = Math.floor((b[4] - e.bbox[4]) / (2 * colW));
    const r1 = Math.floor((b[4] - e.bbox[1]) / (2 * colW) - 1e-9);
    paint(plan, r0, r1, c0, Math.max(c0, c1), prio, ch);
    const ec0 = Math.floor((e.bbox[0] - b[0]) / eColW);
    const ec1 = Math.floor((e.bbox[3] - b[0]) / eColW - 1e-9);
    const er0 = Math.floor((b[5] - e.bbox[5]) / eRowH);
    const er1 = Math.floor((b[5] - e.bbox[2]) / eRowH - 1e-9);
    paint(elev, er0, er1, ec0, Math.max(ec0, ec1), prio, ch);
  }

  return [
    'Legend: W wall, C column, D door, N window, T stair, s slab, r roof, b beam, m member, f furniture, l railing, c covering, . empty',
    `Plan view from above (north up, one column is about ${n1(colW * s)} m, one row about ${n1(2 * colW * s)} m):`,
    render(plan),
    `Side view from the south (left to right is west to east, ${n1(dz * s)} m high, one row is about ${n1(eRowH * s)} m):`,
    render(elev),
  ];
}

export function summarizeModel(
  table: ModelTable,
  schedule: Schedule,
  rules?: RuleReport | null,
  overlapCount = 0,
  cost?: { bill: Bill; settings: BillSettings },
  rooms?: LevelRooms[] | null,
): string {
  const lines: string[] = [];
  lines.push(`Project: ${table.project || 'untitled'}`);
  lines.push(`Elements: ${schedule.totalElements}`);

  if (table.bbox) {
    const s = table.unitScale || 1;
    const b = table.bbox;
    lines.push(
      `Overall size: ${n1((b[3] - b[0]) * s)} m by ${n1((b[4] - b[1]) * s)} m on plan, ${n1((b[5] - b[2]) * s)} m high`,
    );
  }

  if (table.storeys.length > 0) {
    const names = table.storeys
      .slice()
      .sort((a, b) => a.elevation - b.elevation)
      .map((st) => `${st.name} at ${n1(st.elevation * (table.unitScale || 1))} m`)
      .join(', ');
    lines.push(`Storeys (${table.storeys.length}): ${names}`);
  }

  if (schedule.floorArea > 0) lines.push(`Floor slab area: ${Math.round(schedule.floorArea)} m2`);
  lines.push(`Total volume of all elements: ${Math.round(schedule.totalVolume)} m3`);

  lines.push('Elements by class (count, quantity):');
  for (const row of schedule.rows.slice(0, MAX_CLASSES)) {
    lines.push(`- ${row.label}: ${row.count}, ${formatQuantity(row.quantity, row.unit)}`);
  }
  if (schedule.rows.length > MAX_CLASSES) lines.push(`- and ${schedule.rows.length - MAX_CLASSES} more classes`);

  if (schedule.storeys.length > 1) {
    lines.push('Elements by storey: ' + schedule.storeys.map((s) => `${s.storey} ${s.count}`).join(', '));
  }

  if (table.storeys.length > 0) {
    const byLevel = new Map<string, Map<string, number>>();
    for (const e of table.elements) {
      const level = e.storey ?? 'no level';
      const classes = byLevel.get(level) ?? byLevel.set(level, new Map()).get(level)!;
      classes.set(e.cls, (classes.get(e.cls) ?? 0) + 1);
    }
    lines.push('Count of each class on each level:');
    for (const [level, classes] of byLevel) {
      lines.push(`- ${level}: ${[...classes].sort((a, b) => b[1] - a[1]).map(([c, k]) => `${c} ${k}`).join(', ')}`);
    }
  }

  const found = (rooms ?? []).flatMap((l) => l.rooms.map((r) => `- ${l.level}: ${r.number} ${r.name}, ${n1(r.area)} m2`));
  if (found.length) {
    lines.push(`Rooms (${found.length}, areas measured inside the walls; a name may be inferred from what the room contains):`);
    lines.push(...found.slice(0, MAX_ROOMS));
  }

  const types = openingTypes(table);
  if (types.length) {
    lines.push('Door and window types (mark, width x height in mm, count by level):');
    for (const t of types) {
      const levels = Object.entries(t.levels).map(([l, c]) => `${l} ${c}`).join(', ');
      lines.push(`- ${t.tag} ${t.lift ? 'lift door' : t.kind} ${t.width} x ${t.height}, ${t.ids.length} no (${levels})${t.material ? `, ${t.material}` : ''}`);
    }
  }

  if (cost) {
    lines.push('Bill of quantities, NRM2 work sections (ref, description, quantity):');
    for (const i of cost.bill.items.slice(0, MAX_BILL_ITEMS)) {
      const rate = cost.settings.rates[i.key];
      const priced = rate ? ` at ${formatMoney(rate, cost.settings.currency)} = ${formatMoney(amountOf(i, cost.settings), cost.settings.currency)}` : '';
      lines.push(`- ${i.ref} ${i.description}: ${round2(i.quantity)} ${i.unit}${priced}`);
    }
    if (cost.bill.items.length > MAX_BILL_ITEMS) lines.push(`- and ${cost.bill.items.length - MAX_BILL_ITEMS} more items`);
    const t = billTotals(cost.bill, cost.settings);
    lines.push(
      t.priced
        ? `Cost at the user's own rates: ${formatMoney(t.total, cost.settings.currency)}, with ${t.priced} of ${cost.bill.items.length} items priced${t.unpriced ? ', so it is incomplete' : ''}.`
        : 'No rates have been entered, so there is no cost figure. Do not invent one. The user types or imports rates in the Bill of quantities panel.',
    );
  }

  // IFC level facts: exact entity names, materials and property sets.
  const ifcClasses = new Map<string, number>();
  const materials = new Map<string, number>();
  const psets = new Map<string, number>();
  let unnamed = 0;
  let noStorey = 0;
  for (const e of table.elements) {
    ifcClasses.set(e.cls, (ifcClasses.get(e.cls) ?? 0) + 1);
    for (const m of e.materials) materials.set(m, (materials.get(m) ?? 0) + 1);
    const seen = new Set<string>();
    for (const key of Object.keys(e.props)) {
      const set = key.split('.')[0];
      if (set && !seen.has(set)) {
        seen.add(set);
        psets.set(set, (psets.get(set) ?? 0) + 1);
      }
    }
    if (!e.name) unnamed += 1;
    if (!e.storey) noStorey += 1;
  }
  const top = (m: Map<string, number>, k: number) =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([name, c]) => `${name} (${c})`).join(', ');
  lines.push(`IFC entity types (${ifcClasses.size}): ${top(ifcClasses, 24)}`);
  lines.push(materials.size > 0 ? `Materials (${materials.size}): ${top(materials, 14)}` : 'Materials: none assigned in the IFC file');
  lines.push(psets.size > 0 ? `Property sets in use: ${top(psets, 10)}` : 'Property sets: none in the IFC file');
  if (unnamed > 0) lines.push(`Elements without a Name attribute: ${unnamed}`);
  if (noStorey > 0) lines.push(`Elements not contained in a storey: ${noStorey}`);

  if (overlapCount > 0) lines.push(`Overlapping elements found: ${overlapCount}`);
  if (rules) {
    const fails = rules.findings.filter((f) => f.severity === 'fail').length;
    const warns = rules.findings.length - fails;
    lines.push(`Code check: ${fails} failures, ${warns} warnings`);
    for (const f of rules.findings.slice(0, MAX_FINDINGS)) {
      lines.push(`- ${f.severity}: ${f.elementName}${f.storey ? ` on ${f.storey}` : ''}: ${f.message}`);
    }
    if (rules.findings.length > MAX_FINDINGS) lines.push(`- and ${rules.findings.length - MAX_FINDINGS} more findings`);
  }
  lines.push(...sketchModel(table));

  lines.push('Every element, by level and class (length x thickness x height in metres, then the names that size):');
  let used = lines.join('\n').length;
  const list = elementList(table);
  for (let i = 0; i < list.length; i++) {
    used += list[i].length + 1;
    if (used > CONTEXT_LIMIT - 100) {
      lines.push(`- ${list.length - i} more lines of the element list are left out for length`);
      break;
    }
    lines.push(list[i]);
  }
  return lines.join('\n').slice(0, CONTEXT_LIMIT);
}
