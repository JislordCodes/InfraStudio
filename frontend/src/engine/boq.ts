/**
 * Bill of quantities in the RICS NRM2 work section order (the layout BESMM users know too).
 *
 * Quantities come from the model's geometry: concrete by volume, formwork by contact area,
 * masonry and linings by net face area, roofs by sloped area, openings by number and size.
 * Reinforcement is not modelled, so it is an allowance in kg per m3 that the engineer can change.
 * No rate is built in. The engineer types rates or imports them, and unpriced items stay blank.
 */
import type { ElementRecord, ModelTable } from './types.ts';
import { cleanName, isLiftDoor, mm, openingTypes, tagMap } from './tags.ts';

export type BillUnit = 'm3' | 'm2' | 'm' | 't' | 'nr';

export const NRM2_SECTIONS: Record<number, string> = {
  1: 'Preliminaries',
  2: 'Off-site manufactured materials, components and buildings',
  3: 'Demolitions',
  4: 'Alterations, repairs and conservation',
  5: 'Excavating and filling',
  6: 'Ground remediation and soil stabilisation',
  7: 'Piling',
  8: 'Underpinning',
  9: 'Diaphragm walls and embedded retaining walls',
  10: 'Crib walls, gabions and reinforced earth',
  11: 'In-situ concrete works',
  12: 'Precast/composite concrete',
  13: 'Precast concrete',
  14: 'Masonry',
  15: 'Structural metalwork',
  16: 'Carpentry',
  17: 'Sheet roof coverings',
  18: 'Tile and slate roof and wall coverings',
  19: 'Waterproofing',
  20: 'Proprietary linings and partitions',
  21: 'Cladding and covering',
  22: 'General joinery',
  23: 'Windows, screens and lights',
  24: 'Doors, shutters and hatches',
  25: 'Stairs, walkways and balustrades',
  26: 'Metalwork',
  27: 'Glazing',
  28: 'Floor, wall, ceiling and roof finishings',
  29: 'Decoration',
  30: 'Suspended ceilings',
  31: 'Insulation, fire stopping and fire protection',
  32: 'Furniture, fittings and equipment',
  33: 'Drainage above ground',
  34: 'Drainage below ground',
  35: 'Site works',
  36: 'Fencing',
  37: 'Soft landscaping',
  38: 'Mechanical services',
  39: 'Electrical services',
  40: 'Transportation',
  41: "Builder's work in connection with mechanical, electrical and transportation installations",
};

/** Where a material statement came from, worst last. */
export type MaterialBasis = 'model' | 'name' | 'assumed' | 'none';

export interface BillItem {
  /** stays the same while the description and unit do, so rates survive model edits */
  key: string;
  ref: string;
  section: number;
  description: string;
  unit: BillUnit;
  quantity: number;
  /** an allowance is a rule of thumb, not a measurement */
  allowance: boolean;
  basis: MaterialBasis;
  ids: number[];
  /** quantity contributed by each element, for cost by element and by level */
  parts: [number, number][];
}

export interface BillSection {
  number: number;
  title: string;
  items: BillItem[];
}

export interface Bill {
  sections: BillSection[];
  items: BillItem[];
  /** elements measured as part of another item, e.g. stair nosings */
  included: { what: string; count: number }[];
  /** items whose material was guessed or is unknown */
  unconfirmed: number;
}

export interface RebarRates {
  footing: number;
  column: number;
  beam: number;
  slab: number;
  wall: number;
  stair: number;
}

/** Early-design reinforcement allowances, kg per m3 of concrete. */
export const DEFAULT_REBAR: RebarRates = { footing: 80, column: 180, beam: 140, slab: 100, wall: 90, stair: 110 };

/* ───────────────────────── reading materials and names ───────────────────────── */

const WORDS: [RegExp, string][] = [
  [/brick/i, 'brickwork'],
  [/block|cmu\b/i, 'blockwork'],
  [/stone|granite|marble/i, 'stone'],
  [/concrete|(^|_)rc(_|$)|reinforced|blinding/i, 'concrete'],
  [/steel(?!.*(clip|bracket))|(^|_)(ub|uc|shs|rhs)(_|$)/i, 'steel'],
  [/timber|wood|truss|rafter|purlin/i, 'timber'],
  [/glass|glaz/i, 'glass'],
  [/gypsum|drywall|plasterboard|stud|partition|(^|_)part(_|$)/i, 'partition'],
  [/slate|tile/i, 'tile'],
  [/metal|alumin|zinc|seam/i, 'metal'],
];

function wordIn(text: string): string | null {
  for (const [re, word] of WORDS) if (re.test(text)) return word;
  return null;
}

/** What an element is made of, and how we know. */
export function materialOf(e: ElementRecord): { word: string | null; label: string | null; basis: MaterialBasis } {
  if (e.materials.length) {
    const raw = e.materials.join(', ');
    return { word: wordIn(raw), label: e.materials.map(cleanName).join(', '), basis: 'model' };
  }
  const word = wordIn(e.name);
  return word ? { word, label: word, basis: 'name' } : { word: null, label: null, basis: 'none' };
}

/** Sections where the material changes the price, so an unstated one is worth a warning. */
const MATERIAL_MATTERS = new Set([11, 14, 15, 16, 17, 18, 20, 21, 23, 24, 25, 26, 27, 28, 30, 31]);

const TIMBER_MEMBER = /joist|(^|_)stud|rafter|nogg?ing?(_|$)|batten|bearer|purlin|fascia|barge|soffit|(wall|sole|top)_?plate|truss/i;
/** frames, glazing bars and hardware come with the door or window they belong to */
const OPENING_PART = /(^|_)(ent)?(door|win)(dow)?_.*(frame|mullion|transom|handle|stile|rail|kick|vision|seam|glass|hinge)/i;
/** lengths of trim and dressings, told apart by name */
const RUNS: [RegExp, number, string][] = [
  [/(^|_)lintel/i, 14, 'Lintels'],
  [/(^|_)sill$/i, 14, 'Sills'],
  [/quoin/i, 14, 'Dressings; quoins'],
  [/cornice/i, 14, 'Dressings; cornices'],
  [/string_?course/i, 14, 'Dressings; string courses'],
  [/pilaster/i, 14, 'Dressings; pilasters'],
  [/plinth/i, 14, 'Dressings; plinths'],
  [/ridge_?cap/i, 17, 'Ridge capping'],
  [/(^|_)dado/i, 22, 'Dado rails'],
  [/(^|_)skirt(ing)?(_|$)/i, 22, 'Skirtings'],
  [/grab_?rail/i, 25, 'Grab rails'],
  [/handrail|guard_?rail|mid_?rail/i, 25, 'Balustrades and handrails'],
  [/canopy/i, 26, 'Canopy framing'],
];
const REBAR = /(^|_)(rebar|reinforcement|stirrup)/i;
const isRebar = (e: ElementRecord) => /^IfcReinforcing|^IfcTendon/.test(e.cls) || REBAR.test(e.name);

const PART_SUFFIX =
  /_(leg|seat|back|backrest|frame|mattress|headrest|headboard|top|diffuser|lens|post|stem|foot|arm|armrest|shelf|handle|drawer|drawerpedestal|pedestal|cushion|rail|cistern|pan|tap|flush|screen|stand|base|glass|board|panel|hinge|knob)[0-9]*$/i;

/** "GF_C1_PatChair_2_Leg3" -> the whole thing it belongs to, and that thing's plain name. */
export function assemblyOf(name: string): { instance: string; kind: string } {
  let instance = name;
  for (let i = 0; i < 3; i++) {
    const next = instance.replace(/_leg_[lr]$/i, '').replace(/(_hoop)_[lr]$/i, '$1').replace(PART_SUFFIX, '');
    if (next === instance || !next) break;
    instance = next;
  }
  const tokens = instance
    .split(/[_\s]+/)
    .filter((t) => t && !/^(gf|ff|sf|tf|rf|lf|ext|int|b\d|l\d+|c|cr|t|g)\d*$/i.test(t) && !/^[0-9.]+$/.test(t) && !/^([nsewm]|ne|nw|se|sw)$/i.test(t));
  const kind = tokens
    .join(' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s*\d+$/, '')
    // where it stands is not part of what it is
    .replace(/^(toilet|wc) (acc|std) /i, '')
    .replace(/\s+row\b.*$/i, '')
    .trim();
  return { instance, kind: kind || 'item' };
}

/* ───────────────────────── measuring ───────────────────────── */

const sizeKey = (a: number, b: number) => `${mm(a)} x ${mm(b)} mm`;

interface Adder {
  add: (section: number, description: string, unit: BillUnit, e: { id: number }, qty: number, basis?: MaterialBasis, allowance?: boolean) => void;
  include: (what: string) => void;
}

/** Services, fixings and modelled reinforcement, which the element class alone does not tell apart. */
function byTrade(out: Adder, e: ElementRecord): boolean {
  if (/^Ifc(Wall|WallStandardCase|Slab|Column|Beam|Footing|Door|Window|Roof|Stair|StairFlight)$/.test(e.cls)) return false;
  const name = e.name;
  const plain = assemblyOf(name).kind;
  const title = plain.charAt(0).toUpperCase() + plain.slice(1);
  if (OPENING_PART.test(name)) out.include('door and window frames, bars and hardware, with their doors and windows');
  else if (/(^|_)strap(_|$)|sneeze_?post/i.test(name)) out.include('clips, brackets and gussets, with what they fix');
  else if (isRebar(e)) out.add(11, 'Bar reinforcement; as modelled', 't', e, e.volume * 7.85, 'model');
  else if (/joist_?hanger|hurricane|framing.*bracket|angle_?bracket|anchor_?bolt|hold_?down/i.test(name)) out.add(16, 'Metal connectors and fixings', 'nr', e, 1, 'model');
  else if (/conduit_?junction|junction_?box|light_?switch|(^|_)switch|socket|consumer_?unit|distribution_?board|(power|double|single)_?outlet/i.test(name)) out.add(39, title, 'nr', e, 1);
  else if (/conduit|cable_?(tray|trunking)/i.test(name)) out.add(39, 'Conduit and containment', 'm', e, e.oriented[0], 'model');
  else {
    const run = RUNS.find(([re]) => re.test(name));
    if (!run || e.cls === 'IfcRailing') return false;
    out.add(run[1], run[2], 'm', e, e.oriented[0], materialOf(e).basis);
  }
  return true;
}

/** Section of a member, using the area where the two cross sizes are too close to tell apart. */
function crossSection(e: ElementRecord): string {
  const [length, b, d] = e.oriented;
  if (Math.abs(b - d) < 0.1 * Math.max(b, d) && length > 0) {
    const side = Math.sqrt(e.volume / length);
    return sizeKey(side, side);
  }
  return sizeKey(Math.min(b, d), Math.max(b, d));
}

function concrete(out: Adder, e: ElementRecord, what: string, formwork: [string, number] | null, rebarKg: number, basis: MaterialBasis) {
  out.add(11, `Reinforced in-situ concrete; ${what}`, 'm3', e, e.volume, basis);
  if (formwork && formwork[1] > 0) out.add(11, `Formwork; ${formwork[0]}`, 'm2', e, formwork[1], basis);
  if (rebarKg > 0) {
    out.add(11, `Bar reinforcement; ${what.split(';')[0]}; allowance ${rebarKg} kg per m3`, 't', e, (e.volume * rebarKg) / 1000, basis, true);
  }
}

function structural(out: Adder, e: ElementRecord, rebar: RebarRates, lowestLevel: string | null): void {
  const m = materialOf(e);
  const { length, thickness, height } = e.size;
  const basis: MaterialBasis = m.basis === 'none' ? 'assumed' : m.basis;
  if (m.word === 'steel') {
    out.add(15, `Structural steel; ${e.cls === 'IfcColumn' ? 'columns' : 'beams'}; ${sizeKey(thickness, e.cls === 'IfcColumn' ? length : height)}`, 't', e, e.volume * 7.85, basis);
    return;
  }
  if (m.word === 'timber') {
    out.add(16, `Timber; ${e.cls === 'IfcColumn' ? 'posts' : 'beams'}; ${sizeKey(thickness, e.cls === 'IfcColumn' ? length : height)}`, 'm', e, e.cls === 'IfcColumn' ? height : length, basis);
    return;
  }
  if (e.cls === 'IfcColumn') {
    concrete(out, e, `columns; ${sizeKey(length, thickness)}`, ['columns', 2 * (length + thickness) * height], rebar.column, basis);
  } else if (e.cls === 'IfcBeam') {
    const ground = /ground|grade|plinth/i.test(e.name);
    const kind = ground ? 'ground beams' : 'suspended beams';
    // a ground beam is shuttered on its sides only; a suspended one on its sides and soffit
    const contact = (2 * height + (ground ? 0 : thickness)) * length;
    concrete(out, e, `${kind}; ${sizeKey(thickness, height)}`, [`sides${ground ? '' : ' and soffits'} of ${kind}`, contact], rebar.beam, basis);
  } else if (e.cls === 'IfcFooting') {
    if (/blinding/i.test(e.name)) {
      out.add(11, `Plain in-situ concrete; blinding; ${mm(height)} mm thick`, 'm3', e, e.volume, basis);
      return;
    }
    concrete(out, e, `foundations; pad ${sizeKey(length, thickness)} x ${mm(height)} mm`, ['sides of foundations', 2 * (length + thickness) * height], rebar.footing, basis);
  } else if (e.cls === 'IfcSlab') {
    const t = mm(height);
    if (e.storey === lowestLevel && !/pit|cap|roof/i.test(e.name)) {
      concrete(out, e, `ground floor slab; ${t} mm thick`, null, rebar.slab, basis);
    } else {
      concrete(out, e, `suspended slabs; ${t} mm thick`, ['soffits of suspended slabs', e.topArea], rebar.slab, basis);
    }
  }
}

function wall(out: Adder, e: ElementRecord, rebar: RebarRates): void {
  const m = materialOf(e);
  const t = mm(e.size.thickness);
  const area = e.area;
  if (e.size.thickness < 0.04 && m.word !== 'glass') {
    out.add(21, `Boarding and linings; ${m.label ?? 'material not specified'}; ${t} mm thick`, 'm2', e, area, m.label ? m.basis : 'none');
  } else if (m.word === 'concrete') {
    concrete(out, e, `walls; ${t} mm thick`, ['faces of walls', 2 * area], rebar.wall, m.basis);
  } else if (m.word === 'brickwork' || m.word === 'blockwork' || m.word === 'stone') {
    out.add(14, `Walls; ${m.label}; ${t} mm thick`, 'm2', e, area, m.basis);
  } else if (m.word === 'partition') {
    out.add(20, `Partitions; ${m.basis === 'model' ? m.label : 'proprietary system'}; ${t} mm thick`, 'm2', e, area, m.basis);
  } else if (m.word === 'glass') {
    out.add(27, `Glazed screens; ${t} mm thick`, 'm2', e, area, m.basis);
  } else {
    out.add(14, `Walls; ${m.label ?? 'material not specified'}; ${t} mm thick`, 'm2', e, area, m.label ? m.basis : 'none');
  }
}

function roofCovering(out: Adder, e: ElementRecord, m: ReturnType<typeof materialOf>): void {
  const area = e.topArea;
  if (m.word === 'glass' || /canopy/i.test(e.name)) out.add(27, 'Roof glazing', 'm2', e, area, m.basis === 'none' ? 'assumed' : m.basis);
  else if (m.word === 'tile') out.add(18, 'Tile or slate roof covering', 'm2', e, area, m.basis);
  else if (m.word === 'metal' || /slope|seam|sheet/i.test(e.name)) out.add(17, 'Sheet metal roof covering', 'm2', e, area, m.basis === 'none' ? 'assumed' : m.basis);
  else if (m.word === 'concrete') out.add(11, `Reinforced in-situ concrete; roof slab; ${mm(e.size.height)} mm thick`, 'm3', e, e.volume, m.basis);
  else out.add(16, `Roof construction; ${m.label ?? 'material not specified'}`, 'm2', e, area, m.label ? m.basis : 'none');
}

function other(out: Adder, e: ElementRecord): void {
  const name = e.name;
  const m = materialOf(e);
  const { length, height } = e.size;
  const plain = assemblyOf(name).kind.toLowerCase();

  if (/^lift[_\s]/i.test(name)) return out.include('lift parts, with the lift');
  if (/nosing/i.test(name)) return out.include('stair nosings, with the stairs');
  if (/clip|gusset|bracket|hopper_fix|fixing/i.test(name)) return out.include('clips, brackets and gussets, with what they fix');
  if (/roof[_\s]?rib|standing[_\s]?seam/i.test(name)) return out.include('roof ribs, with the roof sheeting');

  switch (e.cls) {
    case 'IfcMember': {
      if (/baluster|guard[_\s]?post|handrail|newel/i.test(name) || /stair_.*post/i.test(name)) return out.include('balusters and posts, with the balustrade');
      if (/tread|riser|stringer/i.test(name)) return out.add(25, 'Stair treads and risers', 'nr', e, 1, m.basis);
      if (/louvre|louver/i.test(name)) return out.add(21, 'Sun louvres', 'm', e, length, m.basis);
      const section = crossSection(e);
      const run = e.oriented[0];
      if (m.word === 'steel') return out.add(15, `Structural steel; members; ${section}`, 't', e, e.volume * 7.85, m.basis);
      if (m.word === 'timber') return out.add(16, `Timber; framing and roof members; ${section}`, 'm', e, run, m.basis);
      if (TIMBER_MEMBER.test(name)) return out.add(16, `Timber; framing and roof members; ${section}`, 'm', e, run, 'assumed');
      return out.add(26, `Metal or timber members; ${section}; material not specified`, 'm', e, run, 'none');
    }
    case 'IfcPlate':
      if (m.word === 'glass') return out.add(27, 'Glazed panels', 'm2', e, e.area, m.basis);
      if (/kick/i.test(name)) return out.add(22, 'Door kick plates', 'nr', e, 1, m.basis);
      if (/sign/i.test(name)) return out.add(22, 'Signs', 'nr', e, 1, m.basis);
      if (/sill|board/i.test(name)) return out.add(m.word === 'stone' ? 14 : 22, `${m.word === 'stone' ? 'Stone sills' : 'Window boards'}`, 'm', e, length, m.basis);
      return out.add(21, 'Panels', 'm2', e, e.area, m.basis);
    case 'IfcCovering': {
      const area = e.topArea > 0 ? e.topArea : e.area;
      if (/architrave|skirting/i.test(name)) return out.add(22, /skirt/i.test(name) ? 'Skirtings' : 'Architraves', 'm', e, length, m.basis);
      if (/band|cornice|quoin/i.test(name)) return out.add(14, 'Stone bands and dressings', 'm', e, length, m.basis);
      if (/splash/i.test(name)) return out.add(28, 'Wall tiling; splashbacks', 'm2', e, e.area, m.basis);
      if (/ceil/i.test(name)) return out.add(30, 'Suspended ceilings', 'm2', e, area, m.basis);
      if (/floor/i.test(name)) return out.add(28, 'Floor finishes', 'm2', e, area, m.basis);
      if (/roof|slate/i.test(name)) return roofCovering(out, e, m);
      if (/insul/i.test(name)) return out.add(31, `Insulation; ${mm(height)} mm thick`, 'm2', e, area, m.basis);
      return out.add(28, `Finishes; ${m.label ?? 'material not specified'}`, 'm2', e, e.area, m.label ? m.basis : 'none');
    }
    case 'IfcRailing':
      return out.add(25, /grab/i.test(name) ? 'Grab rails' : /crash/i.test(name) ? 'Wall protection rails' : m.word === 'glass' ? 'Glass balustrades' : 'Balustrades and handrails', 'm', e, e.oriented[0], m.basis);
    case 'IfcPipeSegment':
      return out.add(33, /gutter/i.test(name) ? 'Rainwater gutters' : /down|rain/i.test(name) ? 'Rainwater downpipes' : 'Pipework', 'm', e, e.oriented[0], m.basis);
    case 'IfcPipeFitting':
      return out.add(33, `Pipe fittings; ${plain}`, 'nr', e, 1, m.basis);
    case 'IfcTransportElement':
      return out.add(40, 'Passenger lift installation, complete', 'nr', e, 1, m.basis);
    case 'IfcCurtainWall':
      return out.add(21, 'Curtain walling', 'm2', e, e.area, m.basis);
    default:
      return out.add(26, `${plain.charAt(0).toUpperCase()}${plain.slice(1)}`, 'nr', e, 1, m.basis);
  }
}

/** Fittings and fixtures are modelled in pieces, so they are counted by whole item. */
const COUNTED: Record<string, number> = {
  IfcFurniture: 32,
  IfcFurnishingElement: 32,
  IfcBuildingElementProxy: 32,
  IfcDiscreteAccessory: 32,
  IfcSanitaryTerminal: 32,
  IfcLightFixture: 39,
  IfcAlarm: 39,
  IfcAirTerminal: 38,
  IfcUnitaryEquipment: 38,
};

function countedItem(e: ElementRecord): { section: number; description: string; instance: string } | null {
  const { instance, kind } = assemblyOf(e.name || e.cls);
  let section = COUNTED[e.cls];
  let description = kind.charAt(0).toUpperCase() + kind.slice(1);
  let key = instance;
  if (e.cls === 'IfcSanitaryTerminal') {
    const n = e.name.toLowerCase();
    // pan, seat and cistern make one WC; taps go with their basin or sink
    if (/(^|_)(wc|pan|cistern|seat|flush)/.test(n)) {
      description = 'WC suites';
      key = instance.replace(/_?(ceramic|wc|pan|cistern|seat|flush).*$/i, '') + '_wc';
    } else if (/sink/.test(n)) description = 'Sinks with taps';
    else if (/basin/.test(n)) description = 'Wash hand basins with taps';
    else if (/tap|mixer/.test(n)) return null;
  }
  if (/shrub|plant(?!er)|tree/i.test(e.name)) section = 37;
  else if (e.cls !== 'IfcLightFixture' && e.cls !== 'IfcAlarm') {
    if (/bollard|bench|bike|cycle|paving/i.test(e.name)) section = 35;
    else if (/sign/i.test(e.name)) section = 22;
  }
  if (e.cls === 'IfcLightFixture') description = /exit/i.test(e.name) ? 'Exit signs, illuminated' : /bollard/i.test(e.name) ? 'Bollard lights' : 'Luminaires';
  if (e.cls === 'IfcAirTerminal') description = 'Air terminals';
  if (e.cls === 'IfcUnitaryEquipment') description = /hvac|cassette|ac/i.test(e.name) ? 'Air conditioning units' : description;
  return { section, description, instance: key };
}

export function buildBill(table: ModelTable, allowances: RebarRates = DEFAULT_REBAR): Bill {
  // bars that are modelled are measured, so their allowance would count them twice
  const bars = table.elements.filter(isRebar);
  const rebar = { ...allowances };
  const barred: [keyof RebarRates, RegExp][] = [['footing', /foot|pad|found/i], ['column', /col/i], ['beam', /beam/i], ['slab', /slab/i], ['wall', /wall/i], ['stair', /stair/i]];
  for (const [kind, re] of barred) if (bars.some((e) => re.test(e.name))) rebar[kind] = 0;
  const items = new Map<string, BillItem>();
  const included = new Map<string, number>();
  const rank: MaterialBasis[] = ['model', 'name', 'assumed', 'none'];

  const out: Adder = {
    add(section, description, unit, e, qty, basis = 'model', allowance = false) {
      if (!(qty > 0)) return;
      if (!MATERIAL_MATTERS.has(section)) basis = 'model';
      const key = `${section}|${description}|${unit}`;
      let item = items.get(key);
      if (!item) {
        item = { key, ref: '', section, description, unit, quantity: 0, allowance, basis, ids: [], parts: [] };
        items.set(key, item);
      }
      item.quantity += qty;
      item.ids.push(e.id);
      item.parts.push([e.id, qty]);
      if (rank.indexOf(basis) > rank.indexOf(item.basis)) item.basis = basis;
    },
    include(what) {
      included.set(what, (included.get(what) ?? 0) + 1);
    },
  };

  const lowest = table.storeys.length ? [...table.storeys].sort((a, b) => a.elevation - b.elevation)[0].name : null;
  const types = openingTypes(table);
  const tags = tagMap(types);
  const typeByTag = new Map(types.map((t) => [t.tag, t]));
  const counted = new Set<string>();
  const assemblies = new Map<number, ElementRecord[]>();

  const measured = new Set(table.elements.map((e) => e.id));
  for (const e of table.elements) {
    // a lift is one item; so are the loose pieces of a stair (its flights and landings are still measured)
    if (e.partOf && (e.partOf.cls === 'IfcTransportElement' || (e.partOf.cls === 'IfcStair' && /^Ifc(Member|Plate|BuildingElementProxy|DiscreteAccessory)$/.test(e.cls)))) {
      const list = assemblies.get(e.partOf.id);
      if (list) list.push(e);
      else assemblies.set(e.partOf.id, [e]);
      continue;
    }
    if (byTrade(out, e)) continue;
    switch (e.cls) {
      case 'IfcColumn':
      case 'IfcBeam':
      case 'IfcFooting':
        structural(out, e, rebar, lowest);
        break;
      case 'IfcSlab':
        if (/paving|apron|kerb|walkway/i.test(e.name)) out.add(35, `Paving; ${mm(e.size.height)} mm thick`, 'm2', e, e.topArea, materialOf(e).basis);
        else if ((/roof/i.test(e.name) || e.partOf?.cls === 'IfcRoof') && materialOf(e).word !== 'concrete') roofCovering(out, e, materialOf(e));
        else structural(out, e, rebar, lowest);
        break;
      case 'IfcWall':
      case 'IfcWallStandardCase':
        wall(out, e, rebar);
        break;
      case 'IfcRoof':
        roofCovering(out, e, materialOf(e));
        break;
      case 'IfcDoor':
      case 'IfcWindow': {
        const t = typeByTag.get(tags.get(e.id)!)!;
        const size = `${t.width} x ${t.height} mm high`;
        if (isLiftDoor(e)) out.include('lift landing doors, with the lift');
        else if (e.cls === 'IfcDoor') out.add(24, `Door type ${t.tag}; ${size}${t.material ? `; ${t.material}` : ''}; with frame and ironmongery`, 'nr', e, 1, t.material ? 'model' : 'none');
        else out.add(23, `Window type ${t.tag}; ${size}${t.material ? `; ${t.material}` : ''}; glazed, with frame`, 'nr', e, 1, t.material ? 'model' : 'none');
        break;
      }
      case 'IfcStair':
      case 'IfcStairFlight': {
        const m = materialOf(e);
        if (e.volume > 0.5 && (m.word === null || m.word === 'concrete')) {
          concrete(out, e, 'stairs and landings', ['soffits of stairs', e.topArea], rebar.stair, m.basis === 'none' ? 'assumed' : m.basis);
        } else out.add(25, `Staircase; ${m.label ?? 'material not specified'}`, 'nr', e, 1, m.label ? m.basis : 'none');
        break;
      }
      default: {
        if (COUNTED[e.cls]) {
          if (/^lift[_\s]/i.test(e.name)) {
            out.include('lift parts, with the lift');
            break;
          }
          if (/clip/i.test(e.name)) {
            out.include('clips, brackets and gussets, with what they fix');
            break;
          }
          const c = countedItem(e);
          if (!c) {
            out.include('taps, with their basins and sinks');
            break;
          }
          const id = `${c.section}|${c.description}|${c.instance}`;
          if (counted.has(id)) {
            // a further piece of an item already counted
            items.get(`${c.section}|${c.description}|nr`)?.ids.push(e.id);
          } else {
            counted.add(id);
            out.add(c.section, c.description, 'nr', e, 1, materialOf(e).basis);
          }
        } else other(out, e);
      }
    }
  }

  // stairs and lifts built from parts are one item each
  for (const parts of assemblies.values()) {
    const parent = parts[0].partOf!;
    const stair = parent.cls === 'IfcStair';
    // when the parent has a shape of its own it is already measured
    const counted = measured.has(parent.id);
    if (!counted) out.add(stair ? 25 : 40, stair ? 'Staircase flights and landings, complete' : 'Passenger lift installation, complete', 'nr', parts[0], 1, stair ? 'none' : 'model');
    for (let i = counted ? 0 : 1; i < parts.length; i++) out.include(stair ? 'stair parts, with the staircase' : 'lift parts, with the lift');
  }

  const list = [...items.values()].sort((a, b) => a.section - b.section || a.description.localeCompare(b.description, 'en', { numeric: true }));
  const sections: BillSection[] = [];
  for (const item of list) {
    let s = sections[sections.length - 1];
    if (!s || s.number !== item.section) {
      s = { number: item.section, title: NRM2_SECTIONS[item.section], items: [] };
      sections.push(s);
    }
    item.ref = `${item.section}/${s.items.length + 1}`;
    s.items.push(item);
  }
  return {
    sections,
    items: list,
    included: [...included.entries()].map(([what, count]) => ({ what, count })),
    unconfirmed: list.filter((i) => i.basis === 'assumed' || i.basis === 'none').length,
  };
}

/** Parts of a building that a model of this kind does not contain, so the bill does not cover them. */
export const NOT_MEASURED = [
  'Preliminaries (add them as a percentage in the summary)',
  'Excavation, filling and disposal (5)',
  'Damp-proofing and waterproofing (19)',
  'Plaster, render and paint (28, 29) unless modelled as finishes',
  'Drainage below ground (34)',
  'Pipework, cabling and ductwork (33, 38, 39): only modelled fittings are counted',
  "Builder's work for services (41)",
];

/* ───────────────────────── pricing ───────────────────────── */

export interface BillSettings {
  currency: string;
  /** item key to rate per unit */
  rates: Record<string, number>;
  /** percentages */
  prelims: number;
  ohp: number;
  contingency: number;
  vat: number;
  rebar: RebarRates;
}

export const DEFAULT_SETTINGS: BillSettings = {
  currency: 'NGN',
  rates: {},
  prelims: 0,
  ohp: 0,
  contingency: 0,
  vat: 0,
  rebar: DEFAULT_REBAR,
};

export const CURRENCIES = ['NGN', 'GBP', 'USD', 'EUR', 'GHS', 'KES', 'ZAR', 'AED', 'SAR', 'INR', 'CAD', 'AUD'];

export interface BillTotals {
  measured: number;
  prelims: number;
  ohp: number;
  contingency: number;
  vat: number;
  total: number;
  priced: number;
  unpriced: number;
}

export const amountOf = (item: BillItem, s: BillSettings): number => round2(item.quantity) * (s.rates[item.key] ?? 0);

export const round2 = (n: number): number => Math.round(n * 100) / 100;

export function billTotals(bill: Bill, s: BillSettings): BillTotals {
  let measured = 0;
  let priced = 0;
  for (const i of bill.items) {
    measured += amountOf(i, s);
    if ((s.rates[i.key] ?? 0) > 0) priced++;
  }
  const prelims = (measured * s.prelims) / 100;
  const ohp = ((measured + prelims) * s.ohp) / 100;
  const contingency = ((measured + prelims + ohp) * s.contingency) / 100;
  const vat = ((measured + prelims + ohp + contingency) * s.vat) / 100;
  return { measured, prelims, ohp, contingency, vat, total: measured + prelims + ohp + contingency + vat, priced, unpriced: bill.items.length - priced };
}

/** Each element's share of the priced items, before the summary percentages. */
export function costByElement(bill: Bill, s: BillSettings): Map<number, number> {
  const out = new Map<number, number>();
  for (const item of bill.items) {
    const rate = s.rates[item.key] ?? 0;
    if (!rate) continue;
    for (const [id, qty] of item.parts) out.set(id, (out.get(id) ?? 0) + qty * rate);
  }
  return out;
}

export function formatMoney(n: number, currency: string): string {
  return `${currency} ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const unitLabel = (u: BillUnit): string => (u === 'm3' ? 'm³' : u === 'm2' ? 'm²' : u);

/* ───────────────────────── CSV ───────────────────────── */

const csvCell = (v: string | number) => {
  let s = String(v);
  // a cell that starts like a formula would run when the file is opened in a spreadsheet
  if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function billToCsv(bill: Bill, s: BillSettings): string {
  const rows: (string | number)[][] = [['Ref', 'Section', 'Description', 'Unit', 'Quantity', `Rate (${s.currency})`, `Amount (${s.currency})`]];
  for (const sec of bill.sections) {
    for (const i of sec.items) {
      const rate = s.rates[i.key];
      rows.push([i.ref, sec.title, i.description, i.unit, round2(i.quantity), rate ?? '', rate ? round2(amountOf(i, s)) : '']);
    }
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  const sep = (src.split('\n', 1)[0].match(/;/g)?.length ?? 0) > (src.split('\n', 1)[0].match(/,/g)?.length ?? 0) ? ';' : ',';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (c !== '\r') cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const norm = (s: string) => s.toLowerCase().replace(/[³]/g, '3').replace(/[²]/g, '2').replace(/\s+/g, ' ').trim();

/**
 * Takes rates from a sheet with Description, Unit and Rate columns. Rows are matched to
 * bill items by description and unit.
 */
export function ratesFromCsv(text: string, bill: Bill): { rates: Record<string, number>; matched: number; rows: number; error?: string } {
  const rows = parseCsv(text);
  const head = (rows[0] ?? []).map(norm);
  const d = head.findIndex((h) => h.startsWith('description') || h === 'item');
  const u = head.findIndex((h) => h === 'unit');
  const r = head.findIndex((h) => h.startsWith('rate'));
  if (d < 0 || u < 0 || r < 0) return { rates: {}, matched: 0, rows: 0, error: 'The file needs Description, Unit and Rate columns. Export the CSV first to get the right layout.' };
  const byKey = new Map(bill.items.map((i) => [`${norm(i.description)}|${norm(i.unit)}`, i.key]));
  const rates: Record<string, number> = {};
  let matched = 0;
  let read = 0;
  for (const row of rows.slice(1)) {
    const rate = Number(String(row[r] ?? '').replace(/[^0-9.]/g, ''));
    if (!row[d] || !rate) continue;
    read++;
    const key = byKey.get(`${norm(row[d])}|${norm(row[u] ?? '')}`);
    if (key) {
      rates[key] = rate;
      matched++;
    }
  }
  return { rates, matched, rows: read };
}
