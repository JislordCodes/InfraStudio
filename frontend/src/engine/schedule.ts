/**
 * Quantities by element type and by level, computed from the measured elements. Every number
 * comes from the model's own geometry, so editing an element changes them at once.
 * Priced work items are in boq.ts.
 */
import type { ElementRecord, ModelTable } from './types.ts';

export type Unit = 'm3' | 'm2' | 'm' | 'each';

/** how each class is usually measured */
const MEASURE: Record<string, Unit> = {
  IfcWall: 'm2',
  IfcCurtainWall: 'm2',
  IfcSlab: 'm3',
  IfcRoof: 'm2',
  IfcColumn: 'm3',
  IfcBeam: 'm3',
  IfcFooting: 'm3',
  IfcMember: 'm3',
  IfcPlate: 'm2',
  IfcCovering: 'm2',
  IfcWindow: 'm2',
  IfcRailing: 'm',
};

/** "IFCWALL" or "IfcWall" as a short readable name, for places that get the class from the viewer. */
export function niceClass(cls: string): string {
  if (/^IFC[A-Z0-9]+$/.test(cls)) {
    const t = cls.slice(3).toLowerCase();
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  return humanClass(cls, false);
}

export function humanClass(cls: string, plural = true): string {
  const base = cls.replace(/^Ifc/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const lower = base.toLowerCase();
  if (!plural) return lower;
  if (lower === 'building element proxy') return 'generic elements';
  if (lower === 'furniture') return 'furniture';
  if (lower.endsWith('s') || lower.endsWith('x')) return lower;
  return `${lower}s`;
}

/** Quantity of one element in the unit its class is measured in. */
export function quantityOf(rec: ElementRecord, unit: Unit): number {
  switch (unit) {
    case 'm3':
      return rec.volume;
    case 'm2':
      return rec.area;
    case 'm':
      return rec.size.length;
    case 'each':
      return 1;
  }
}

export interface ScheduleRow {
  cls: string;
  label: string;
  count: number;
  unit: Unit;
  quantity: number;
  volume: number;
  area: number;
  ids: number[];
}

export interface StoreyRow {
  storey: string;
  count: number;
  ids: number[];
}

export interface Schedule {
  rows: ScheduleRow[];
  storeys: StoreyRow[];
  totalElements: number;
  /** Sum of slab plan area, a stand-in for gross floor area. */
  floorArea: number;
  totalVolume: number;
}

const FLOOR_SLAB_MAX_THICKNESS = 1.2;

export function buildSchedule(table: ModelTable): Schedule {
  const byClass = new Map<string, ScheduleRow>();
  const byStorey = new Map<string, StoreyRow>();
  let floorArea = 0;
  let totalVolume = 0;

  for (const rec of table.elements) {
    const unit: Unit = MEASURE[rec.cls] ?? 'each';
    let row = byClass.get(rec.cls);
    if (!row) {
      row = { cls: rec.cls, label: humanClass(rec.cls), count: 0, unit, quantity: 0, volume: 0, area: 0, ids: [] };
      byClass.set(rec.cls, row);
    }
    row.count += 1;
    row.quantity += quantityOf(rec, unit);
    row.volume += rec.volume;
    row.area += rec.area;
    row.ids.push(rec.id);
    totalVolume += rec.volume;

    const sName = rec.storey ?? 'No level';
    const s = byStorey.get(sName) ?? { storey: sName, count: 0, ids: [] };
    s.count += 1;
    s.ids.push(rec.id);
    byStorey.set(sName, s);

    if (rec.cls === 'IfcSlab' && rec.size.height <= FLOOR_SLAB_MAX_THICKNESS) floorArea += rec.area;
  }

  const order = new Map(table.storeys.map((s, i) => [s.name, i]));
  return {
    rows: [...byClass.values()].sort((a, b) => b.count - a.count),
    storeys: [...byStorey.values()].sort((a, b) => (order.get(a.storey) ?? 99) - (order.get(b.storey) ?? 99)),
    totalElements: table.elements.length,
    floorArea,
    totalVolume,
  };
}

export function formatQuantity(q: number, unit: Unit): string {
  const n = q >= 1000 ? q.toFixed(0) : q >= 100 ? q.toFixed(1) : q.toFixed(2);
  switch (unit) {
    case 'm3':
      return `${n} m³`;
    case 'm2':
      return `${n} m²`;
    case 'm':
      return `${n} m`;
    case 'each':
      return `${Math.round(q)}`;
  }
}
