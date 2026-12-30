/**
 * Door and window type marks (D01, W01...). The bill of quantities, the plans and the
 * schedules all use these, so one opening carries the same mark everywhere.
 */
import type { ElementRecord, ModelTable } from './types.ts';

export interface OpeningType {
  tag: string;
  kind: 'door' | 'window';
  /** millimetres */
  width: number;
  height: number;
  /** a lift landing door is supplied with the lift */
  lift: boolean;
  material: string | null;
  ids: number[];
  /** level name to number of openings */
  levels: Record<string, number>;
}

export const mm = (metres: number): number => Math.round((metres * 1000) / 5) * 5;

/** "Material_Door_Walnut" reads as "Door Walnut". */
export const cleanName = (s: string): string => s.replace(/_+/g, ' ').replace(/^(material|mat)\s+/i, '').trim();

export const isLiftDoor = (e: ElementRecord): boolean => e.cls === 'IfcDoor' && /lift|elevator/i.test(e.name);

export function openingTypes(table: ModelTable): OpeningType[] {
  const groups = new Map<string, OpeningType>();
  for (const e of table.elements) {
    if (e.cls !== 'IfcDoor' && e.cls !== 'IfcWindow') continue;
    const kind = e.cls === 'IfcDoor' ? 'door' : 'window';
    const width = mm(e.size.length);
    const height = mm(e.size.height);
    const lift = isLiftDoor(e);
    const material = e.materials[0] ? cleanName(e.materials[0]) : null;
    const key = `${kind}|${width}|${height}|${lift}|${material ?? ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { tag: '', kind, width, height, lift, material, ids: [], levels: {} };
      groups.set(key, g);
    }
    g.ids.push(e.id);
    const level = e.storey ?? 'No level';
    g.levels[level] = (g.levels[level] ?? 0) + 1;
  }
  const out = [...groups.values()].sort(
    (a, b) => a.kind.localeCompare(b.kind) || Number(a.lift) - Number(b.lift) || b.width - a.width || b.height - a.height,
  );
  let d = 0;
  let w = 0;
  for (const g of out) {
    const n = g.kind === 'door' ? ++d : ++w;
    g.tag = `${g.kind === 'door' ? 'D' : 'W'}${String(n).padStart(2, '0')}`;
  }
  return out;
}

/** element id to type mark */
export function tagMap(types: OpeningType[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const t of types) for (const id of t.ids) map.set(id, t.tag);
  return map;
}
