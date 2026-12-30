import { useEffect, useRef, useState, useImperativeHandle, forwardRef } from 'react';
import { IFCSPACE } from 'web-ifc';
import * as OBC from '@thatopen/components';
import * as FRAGS from '@thatopen/fragments';
import * as THREE from 'three';
import Stats from 'stats.js';
import { ZoomIn, ZoomOut, Maximize, RotateCcw, Box, Sun, Moon, SlidersHorizontal, X, BarChart3 } from 'lucide-react';
import { ElementInspector, type InspectedElement, type InspectedProperty, type InspectedPset } from './ElementInspector';
import { ModelSummaryPanel, type ModelSummaryData, type CategoryCount } from './ModelSummaryPanel';
import { DisciplineLayerBar } from './DisciplineLayerBar';
import { computeDisciplineGroups, type DisciplineBucket, type DisciplineGroup } from '../lib/discipline';
import { applyExplode, resetExplode } from '../lib/explode';
import { fetchGzippedModel } from '../lib/modelFetch';

export interface IfcViewerHandle {
  loadIfc: (file: File) => Promise<void>;
  /** Replaces whatever is shown with this model (previous models are disposed). */
  loadIfcFromUrl: (url: string) => Promise<void>;
  /** Empties the viewer - used when switching to a chat that has no model yet. */
  clearModels: () => Promise<void>;
  /** Shows a model held in memory (an edited copy), replacing whatever is shown. */
  loadIfcBytes: (bytes: Uint8Array) => Promise<void>;
  /** Paints these elements (by IFC GlobalId) and optionally flies the camera to them. */
  highlightGuids: (guids: string[], color?: string, focus?: boolean) => Promise<void>;
  clearHighlights: () => Promise<void>;
  /** Numbered markers floating above elements, for review comments. */
  setPins: (pins: { guid: string; label: string; color?: string }[]) => Promise<void>;
}

/** The element the user clicked, as the viewer reads it from the model. */
export interface PickedElement {
  guid: string;
  name: string | null;
  cls: string | null;
}

export interface IfcViewerProps {
  /** Fires with a copy of the file each time a model is loaded from a URL or a picked file. */
  onModelBytes?: (bytes: Uint8Array, source: { url?: string; name?: string }) => void;
  /** Fires when the user clicks an element, or null when they click empty space. */
  onPick?: (el: PickedElement | null) => void;
}

/** Near/far planes on BOTH cameras — an ortho camera needs a negative near to keep
 *  geometry behind the target visible, so it can't share the perspective values. */
function applyClipRange(camera: OBC.OrthoPerspectiveCamera, near: number, far: number) {
  const persp = camera.threePersp;
  if (persp) {
    persp.near = near;
    persp.far = far;
    persp.updateProjectionMatrix();
  }
  const ortho = camera.threeOrtho;
  if (ortho) {
    ortho.near = -far;
    ortho.far = far;
    ortho.updateProjectionMatrix();
  }
}

/** Rescale travel limits, pan speed and clipping to the model actually loaded, so the
 *  same controls work for a handrail detail and for a 2.4 km city. */
function tuneNavigationToModel(camera: OBC.OrthoPerspectiveCamera, bbox: THREE.Box3) {
  const span = bbox.getSize(new THREE.Vector3()).length() || 60;
  const controls = camera.controls;
  controls.minDistance = Math.max(0.05, span / 100000);
  controls.maxDistance = Infinity;
  // Pan (truck) covers a consistent fraction of the model per drag instead of a
  // fixed number of metres — the reason panning across a city felt stuck.
  controls.truckSpeed = Math.max(2, span / 60);
  applyClipRange(camera, Math.max(0.05, span / 50000), Math.max(10000, span * 40));
}

/** Rooms (IfcSpace) are data for the drawings and the bill. Drawn in 3D they are boxes that
 *  hide the interior, so the viewer does not load their shapes. */
const LOAD_OPTIONS = {
  instanceCallback: (importer: { classes: { elements: Set<number> } }) => {
    importer.classes.elements.delete(IFCSPACE);
  },
};

/** ifcLoader.load()'s own promise can hang indefinitely even after the model has
 *  genuinely finished streaming in and been added to the scene (observed in
 *  production: onItemSet fires, bounds get computed, camera frames the model -
 *  and load() still never settles), which left the "Converting IFC to
 *  Fragments..." overlay stuck forever. onItemSet firing is independent proof
 *  the model is usable, so race load() against it (plus a hard timeout in case
 *  neither ever fires) instead of trusting load() alone to signal completion. */
function raceLoadAgainstSceneAdd(
  fragments: OBC.FragmentsManager,
  loadPromise: Promise<unknown>,
  timeoutMs = 60000,
): Promise<void> {
  const sceneAdded = new Promise<void>((resolve) => {
    const handler = () => {
      fragments.list.onItemSet.remove(handler);
      resolve();
    };
    fragments.list.onItemSet.add(handler);
  });
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
  return Promise.race([loadPromise.then(() => undefined), sceneAdded, timeout]);
}

/** Frame a box from a three-quarter aerial angle at a distance derived from its size.
 *  Done explicitly rather than via fitToBox, which reuses the current view direction
 *  and leaves wide sites viewed edge-on from near ground level. */
function frameBox(camera: OBC.OrthoPerspectiveCamera, bbox: THREE.Box3, transition = true) {
  const center = new THREE.Vector3();
  bbox.getCenter(center);
  const size = bbox.getSize(new THREE.Vector3());
  // Distance that comfortably fits the widest horizontal extent in view.
  const reach = Math.max(size.x, size.z, size.y) || 60;
  // Big sites must be framed tight (the fragment streamer leaves far geometry unloaded),
  // but that same factor puts the camera INSIDE a small building. Blend from a full
  // standoff for building-sized models down to the tight one for city-sized models.
  const t = Math.min(Math.max((reach - 150) / 450, 0), 1);
  const d = reach * (1.0 - 0.75 * t);
  camera.controls.setLookAt(
    center.x + d * 0.75, center.y + d * 0.60, center.z + d * 0.75,
    center.x, center.y, center.z,
    transition,
  );
}

/** One zoom click moves a PROPORTION of the current viewing distance, so the step
 *  stays useful at every scale. A fixed step is imperceptible on a large site. */
/** Per-click zoom factor. ~1.15 = about 13-15 % of the current distance per click. */
const ZOOM_STEP = 1.15;

function zoomByStep(camera: OBC.OrthoPerspectiveCamera | null, direction: 1 | -1, span = 60) {
  if (!camera) return;
  const controls = camera.controls;
  if (camera.projection.current === 'Orthographic') {
    const zoom = camera.threeOrtho?.zoom ?? 1;
    controls.zoom(direction > 0 ? zoom * (ZOOM_STEP - 1) : -zoom * (1 - 1 / ZOOM_STEP), true);
    return;
  }
  // dollyTo (absolute) rather than dolly (relative): repeated clicks while a move is
  // still easing can't stack into one big jump, and in/out are exact inverses.
  const distance = controls.distance || 10;
  // Zooming toward a fixed orbit target can only ever approach it (each click covers a
  // fraction of what's left), so you could never get INTO a building. Once the camera is
  // as close to its target as it should get, keep going by pushing the target forward
  // through the scene at a walking-pace step instead.
  const nearLimit = Math.min(Math.max(span / 500, 0.5), 4);
  const flyStep = nearLimit * 0.6;
  if (direction > 0) {
    if (distance <= nearLimit * 1.01) {
      controls.dollyInFixed(flyStep, true);
    } else {
      controls.dollyTo(Math.max(nearLimit, distance / ZOOM_STEP), true);
    }
  } else {
    // Out has no ceiling either; the minimum step keeps it from crawling when
    // the camera is tucked in close (13 % of 0.5 m would be almost nothing).
    controls.dollyTo(distance + Math.max(distance * (ZOOM_STEP - 1), flyStep), true);
  }
}

/** World-space height of the model's own ground (IFC elevation 0).
 *
 *  The importer recentres every model on the origin, so the IFC's zero level ends up
 *  at some arbitrary height (a 3.7 m house lands 2.1 m BELOW y = 0). A grid fixed at
 *  y = 0 then floats through the building, which looks like the model has sunk into
 *  the floor. The coordination matrix records exactly where elevation 0 went. */
async function modelGroundY(
  models: { getCoordinationMatrix?: () => Promise<THREE.Matrix4> }[],
  bbox: THREE.Box3,
): Promise<number> {
  let ground: number | null = null;
  for (const m of models) {
    try {
      const y = (await m.getCoordinationMatrix?.())?.elements?.[13];
      if (typeof y === 'number' && Number.isFinite(y)) ground = ground === null ? y : Math.min(ground, y);
    } catch {
      /* model without a coordination matrix — fall back below */
    }
  }
  if (ground === null) ground = 0;
  // A model that floats entirely above its origin rests the grid on its lowest point.
  if (bbox.min.y > ground + 0.5) ground = bbox.min.y;
  return ground;
}

/** Size the ground grid to the model so it's visible at any scale, and rest it on the
 *  model's lowest point when the model floats above ground level. */
function fitGridToModel(grid: OBC.SimpleGrid | null, bbox: THREE.Box3, groundY: number) {
  if (!grid) return;
  try {
    const size = bbox.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.z, 1);
    const cell = Math.min(1000, Math.max(0.5, Math.pow(10, Math.floor(Math.log10(span / 40)))));
    grid.config.primarySize = cell;
    grid.config.secondarySize = cell * 10;
    grid.config.distance = Math.max(500, span * 10);
    grid.three.position.y = groundY - 0.03;
  } catch (e) {
    console.warn('Could not fit grid to model:', e);
  }
}

/** Keep the depth range tight around what is actually in view. A fixed 0.05 m .. 36 km
 *  range leaves only tens of centimetres of depth resolution a few hundred metres out,
 *  so anything standing on a floor z-fights and looks sunk into it. */
function updateDynamicClip(camera: OBC.OrthoPerspectiveCamera, span: number) {
  const persp = camera.threePersp;
  if (!persp || camera.projection.current !== 'Perspective') return;
  const dist = Math.max(camera.controls.distance, 0.5);
  const near = Math.min(Math.max(dist * 0.01, 0.05), Math.max(span, 1));
  const far = dist + span * 1.5 + 50;
  if (Math.abs(near - persp.near) / persp.near < 0.02 && Math.abs(far - persp.far) / persp.far < 0.02) return;
  persp.near = near;
  persp.far = far;
  persp.updateProjectionMatrix();
}

/** How transparent an x-rayed discipline becomes - low enough to read as
 *  "faded out of the way" while still hinting the geometry is there. */
const XRAY_OPACITY = 0.08;

type SceneTheme = 'dark' | 'light';
const THEME_KEY = 'infrastudio_scene_theme';
const THEMES: Record<SceneTheme, { bg: string; grid: string; panel: string; btn: string; text: string; divider: string }> = {
  dark: {
    bg: 'linear-gradient(180deg, #47546a 0%, #2b3342 45%, #1a202a 100%)',
    grid: '#a3b0c4',
    panel: 'bg-neutral-900/90 border-white/10',
    btn: 'text-white/80 hover:text-white bg-white/5',
    text: 'text-white',
    divider: 'bg-white/15',
  },
  light: {
    bg: 'linear-gradient(180deg, #fafbfd 0%, #e6eaf0 100%)',
    grid: '#8d97a6',
    panel: 'bg-white/90 border-black/10',
    btn: 'text-neutral-700 hover:text-white bg-black/5',
    text: 'text-neutral-800',
    divider: 'bg-black/15',
  },
};

function loadTheme(): SceneTheme {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** An ItemData attribute's value is often wrapped once ({value}) or, for some
 *  IFC types (e.g. IfcLabel-typed NominalValue), twice ({value: {value}}).
 *  Unwraps either shape down to a displayable string. */
function attrValue(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'object' && v !== null && 'value' in (v as any)) {
    return attrValue((v as any).value);
  }
  return String(v);
}

function itemName(entry: FRAGS.ItemData | undefined | null): string | null {
  if (!entry) return null;
  return attrValue((entry as any).Name);
}

function itemCategory(entry: FRAGS.ItemData | undefined | null): string | null {
  if (!entry) return null;
  return attrValue((entry as any)._category);
}

/** Reads material names straight off the item's HasAssociations relation.
 *  Confirmed live: HasAssociations gives each associated IFCMATERIAL
 *  directly (its own Name), NOT a relationship wrapper needing another
 *  level of unwrapping - but each of those material entries ALSO carries
 *  its own inverse "AssociatedTo" array back to every OTHER element that
 *  shares it (dozens of unrelated beam/column names), so this deliberately
 *  reads only each direct entry's own Name and never recurses into it. */
function extractMaterialNames(hasAssociations: FRAGS.ItemData[] | undefined): string[] {
  if (!hasAssociations) return [];
  const names: string[] = [];
  for (const entry of hasAssociations) {
    const category = itemCategory(entry) || '';
    const name = itemName(entry);
    if (name && (category.includes('MATERIAL') || !category) && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

/** Flattens a property set's nested property items (whatever the relation is
 *  actually called - IfcPropertySet's HasProperties, or similar) into plain
 *  name/value pairs, skipping the pset's own Name/Description. */
function flattenProperties(entry: FRAGS.ItemData): InspectedProperty[] {
  const props: InspectedProperty[] = [];
  for (const [key, val] of Object.entries(entry)) {
    if (key === 'Name' || key === 'Description' || key.startsWith('_')) continue;
    if (!Array.isArray(val)) continue;
    for (const nested of val) {
      const n = nested as FRAGS.ItemData;
      const name = itemName(n) || key;
      const nominal = (n as any).NominalValue ?? (n as any).Value ?? (n as any).LengthValue ?? (n as any).AreaValue ?? (n as any).VolumeValue;
      let value = attrValue(nominal);
      if (value === null) {
        const firstScalar = Object.entries(n).find(([k, v]) => k !== 'Name' && v && typeof v === 'object' && !Array.isArray(v) && 'value' in (v as any));
        value = firstScalar ? attrValue(firstScalar[1]) : null;
      }
      if (value !== null) props.push({ name, value });
    }
  }
  return props;
}

/** Turns a raw IsDefinedBy relation array into readable Psets. Each top-level
 *  entry may itself already be the pset (a Name plus property relations), or
 *  a thin relationship wrapper around one - handles both by falling through
 *  to the first nested array if the entry has no Name of its own. */
function extractPsets(isDefinedBy: FRAGS.ItemData[] | undefined): InspectedPset[] {
  if (!isDefinedBy) return [];
  const psets: InspectedPset[] = [];
  for (const entry of isDefinedBy) {
    let psetEntry = entry;
    if (!itemName(entry)) {
      const nestedArray = Object.values(entry).find((v) => Array.isArray(v) && v.length > 0) as FRAGS.ItemData[] | undefined;
      if (nestedArray?.[0]) psetEntry = nestedArray[0];
    }
    const name = itemName(psetEntry);
    const properties = flattenProperties(psetEntry);
    if (name && properties.length > 0) psets.push({ name, properties });
  }
  return psets;
}

/** Depth-first search for localId's ancestor chain in the model's spatial
 *  tree, root first (e.g. Site -> Building -> Storey), excluding the item
 *  itself. */
function findSpatialAncestors(node: FRAGS.SpatialTreeItem, localId: number, path: FRAGS.SpatialTreeItem[] = []): FRAGS.SpatialTreeItem[] | null {
  if (node.localId === localId) return path;
  for (const child of node.children || []) {
    const found = findSpatialAncestors(child, localId, [...path, node]);
    if (found) return found;
  }
  return null;
}

async function inspectElement(
  fragments: OBC.FragmentsManager,
  model: FRAGS.FragmentsModel,
  localId: number,
): Promise<InspectedElement> {
  let category: string | null = null;
  let guid: string | null = null;
  let name: string | null = null;
  let psets: InspectedPset[] = [];
  let materials: string[] = [];
  try {
    // attributesDefault already includes _category/_guid/_localId directly
    // on the item, so no separate getItemsOfCategories/getGuidsByLocalIds
    // round trip is needed - confirmed live against a real model.
    const [itemData] = await model.getItemsData([localId], {
      attributesDefault: true,
      relations: {
        IsDefinedBy: { attributes: true, relations: true },
        HasAssociations: { attributes: true, relations: false },
      },
    });
    category = itemCategory(itemData);
    guid = attrValue((itemData as any)?._guid);
    name = itemName(itemData);
    psets = extractPsets((itemData as any)?.IsDefinedBy);
    materials = extractMaterialNames((itemData as any)?.HasAssociations);
  } catch (e) {
    console.warn('[inspect] getItemsData failed:', e);
  }

  let volume: number | null = null;
  try {
    const v = await model.getItemsVolume([localId]);
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) volume = v;
  } catch (e) {
    console.warn('getItemsVolume failed:', e);
  }

  let dimensions: { x: number; y: number; z: number } | null = null;
  try {
    const [box] = await fragments.getBBoxes({ [model.modelId]: new Set([localId]) });
    if (box && !box.isEmpty()) {
      const size = box.getSize(new THREE.Vector3());
      dimensions = { x: size.x, y: size.y, z: size.z };
    }
  } catch (e) {
    console.warn('getBBoxes failed:', e);
  }

  let spatialPath: string[] = [];
  try {
    const tree = await model.getSpatialStructure();
    // Excludes the project root (one level above Site) and the item itself -
    // "Site > Building > Level 01" per the spec, not the whole tree.
    // The tree alternates a category-grouping wrapper node (category set,
    // localId null - e.g. "every IFCBEAM under this storey") with the actual
    // entity node it groups (localId set, category null) - confirmed live.
    // Keep only the real entity nodes, and drop the project root so the
    // breadcrumb starts at Site, matching "Site > Building > Level 01".
    const ancestors = (findSpatialAncestors(tree, localId) || [])
      .filter((a) => a.localId !== null)
      .slice(1);
    const ancestorIds = ancestors.map((a) => a.localId).filter((id): id is number => id !== null);
    if (ancestorIds.length) {
      const ancestorData = await model.getItemsData(ancestorIds, { attributesDefault: true });
      // getItemsData's output order is NOT guaranteed to match the input ids
      // (confirmed live: assuming positional correspondence produced a
      // scrambled breadcrumb, e.g. the clicked item's own category showing
      // up as a "location") - look each one up by its own returned _localId.
      const byLocalId = new Map<number, FRAGS.ItemData>();
      for (const d of ancestorData) {
        const id = (d as any)?._localId?.value;
        if (typeof id === 'number') byLocalId.set(id, d);
      }
      spatialPath = ancestors.map((a) => {
        const data = a.localId !== null ? byLocalId.get(a.localId) : null;
        return itemName(data) || a.category || 'Unnamed';
      });
    }
  } catch (e) {
    console.warn('getSpatialStructure failed:', e);
  }

  return { category, name, guid, volume, dimensions, materials, psets, spatialPath };
}

/** Spatial containers group elements, they aren't built elements themselves -
 *  counting them would inflate "how many things did we build" with locations. */
const SPATIAL_CONTAINER_RE = /^IFC(PROJECT|SITE|BUILDING|BUILDINGSTOREY)$/i;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Tallies every real element by IFC class across all currently loaded models,
 *  plus the total geometry-derived volume - the model-wide counterpart to
 *  inspectElement's per-element quantities. */
async function computeModelSummary(
  models: FRAGS.FragmentsModel[],
  bbox: THREE.Box3 | null,
): Promise<ModelSummaryData> {
  const categoryCounts = new Map<string, number>();
  const perModelIds: { model: FRAGS.FragmentsModel; ids: number[] }[] = [];

  for (const model of models) {
    try {
      const categories = await model.getCategories();
      if (!categories.length) continue;
      // Metadata categories (IFCMATERIAL, IFCSIUNIT, IFCUNITASSIGNMENT, ...) have no
      // geometry and aren't "built" elements — restricting to items that actually have
      // geometry is a more robust filter than trying to blocklist every non-element
      // IFC class by name.
      const geometryIds = new Set(await model.getItemsIdsWithGeometry());
      const patterns = categories.map((c) => new RegExp(`^${escapeRegExp(c)}$`));
      const grouped = await model.getItemsOfCategories(patterns);
      const ids: number[] = [];
      for (const [category, localIds] of Object.entries(grouped)) {
        if (!localIds || !localIds.length || SPATIAL_CONTAINER_RE.test(category)) continue;
        const withGeometry = localIds.filter((id) => geometryIds.has(id));
        if (!withGeometry.length) continue;
        categoryCounts.set(category, (categoryCounts.get(category) || 0) + withGeometry.length);
        ids.push(...withGeometry);
      }
      if (ids.length) perModelIds.push({ model, ids });
    } catch (e) {
      console.warn('[summary] getCategories/getItemsOfCategories failed:', e);
    }
  }

  let totalVolume: number | null = null;
  for (const { model, ids } of perModelIds) {
    try {
      const v = await model.getItemsVolume(ids);
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) totalVolume = (totalVolume ?? 0) + v;
    } catch (e) {
      console.warn('[summary] getItemsVolume failed:', e);
    }
  }

  const categories: CategoryCount[] = Array.from(categoryCounts.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);
  const totalElements = categories.reduce((sum, c) => sum + c.count, 0);

  let footprint: { x: number; z: number } | null = null;
  let height: number | null = null;
  if (bbox && !bbox.isEmpty()) {
    const size = bbox.getSize(new THREE.Vector3());
    footprint = { x: size.x, z: size.z };
    height = size.y;
  }

  return { totalElements, categories, totalVolume, footprint, height };
}

export const IfcViewer = forwardRef<IfcViewerHandle, IfcViewerProps>((props, ref) => {
  const containerRef = useRef<HTMLDivElement>(null);
  // The scene is built once, so its listeners read the latest callbacks through this ref.
  const propsRef = useRef(props);
  propsRef.current = props;
  const worldRef = useRef<OBC.SimpleWorld<OBC.SimpleScene, OBC.OrthoPerspectiveCamera, OBC.SimpleRenderer> | null>(null);
  const pinGroupRef = useRef<THREE.Group | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const ifcLoaderRef = useRef<OBC.IfcLoader | null>(null);
  const initPromiseRef = useRef<Promise<void> | null>(null);
  const [isLoadingFile, setIsLoadingFile] = useState(false);
  const [initError, setInitError] = useState<string | null>(null);
  const [theme, setTheme] = useState<SceneTheme>(loadTheme);
  const [controlsOpen, setControlsOpen] = useState(false);
  const themeRef = useRef<SceneTheme>(theme);
  const gridRef = useRef<OBC.SimpleGrid | null>(null);
  const groundYRef = useRef<number | null>(null);
  const modelBboxRef = useRef<THREE.Box3 | null>(null);
  const cameraRef = useRef<OBC.OrthoPerspectiveCamera | null>(null);
  const [inspected, setInspected] = useState<InspectedElement | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const selectedRef = useRef<{ modelId: string; localId: number } | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryData, setSummaryData] = useState<ModelSummaryData | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const summaryOpenRef = useRef(false);
  const [disciplineGroups, setDisciplineGroups] = useState<Partial<Record<DisciplineBucket, DisciplineGroup[]>>>({});
  const disciplineGroupsRef = useRef<Partial<Record<DisciplineBucket, DisciplineGroup[]>>>({});
  const [dimmedDisciplines, setDimmedDisciplines] = useState<Set<DisciplineBucket>>(new Set());
  const dimmedDisciplinesRef = useRef<Set<DisciplineBucket>>(new Set());
  const [exploded, setExploded] = useState(false);
  const [exploding, setExploding] = useState(false);
  // Full FragmentsModel instances (methods like getCategories/getItemsVolume) —
  // modelsRef below only types the bbox-shaped subset the camera code needs.
  const fragmentsModelsRef = useRef<FRAGS.FragmentsModel[]>([]);
  // Each load/clear bumps this; a load that finds it changed mid-flight was
  // superseded (user switched chats) and must not add its model.
  const loadTokenRef = useRef(0);
  // URL of the model currently shown (or loading) - skips redundant reloads of
  // the same model and lets Collapse fall back to a clean reload.
  const loadedUrlRef = useRef<string | null>(null);
  // Fragments render through their own streaming/LOD pipeline, so the THREE object
  // graph holds no measurable meshes — THREE.Box3().setFromObject() returns EMPTY.
  // The model itself exposes the real bounds, so keep the models and ask them.
  const modelsRef = useRef<
    { box?: THREE.Box3; object?: THREE.Object3D; getCoordinationMatrix?: () => Promise<THREE.Matrix4> }[]
  >([]);

  /** Live bounds of everything loaded. Falls back to the object graph if needed. */
  const currentModelBbox = (): THREE.Box3 | null => {
    const box = new THREE.Box3();
    for (const model of modelsRef.current) {
      const b = model?.box;
      if (b && !b.isEmpty()) box.union(b);
      else if (model?.object) box.union(new THREE.Box3().setFromObject(model.object, true));
    }
    if (box.isEmpty()) return modelBboxRef.current;
    modelBboxRef.current = box;
    return box;
  };

  const modelSpan = (): number => {
    const b = currentModelBbox();
    return b ? b.getSize(new THREE.Vector3()).length() || 60 : 60;
  };

  const refreshSummary = async () => {
    setSummaryLoading(true);
    try {
      const data = await computeModelSummary(fragmentsModelsRef.current, currentModelBbox());
      setSummaryData(data);
    } catch (e) {
      console.warn('[summary] compute failed:', e);
    } finally {
      setSummaryLoading(false);
    }
  };

  useEffect(() => {
    summaryOpenRef.current = summaryOpen;
  }, [summaryOpen]);

  useEffect(() => {
    dimmedDisciplinesRef.current = dimmedDisciplines;
  }, [dimmedDisciplines]);

  /** Re-buckets every loaded model's elements by discipline. Called once a
   *  newly streamed-in model's geometry is actually ready, and reapplies
   *  whatever disciplines are currently x-rayed to that model too - so
   *  loading a second model doesn't silently reset it back to fully opaque. */
  const refreshDisciplineGroups = async () => {
    try {
      const groups = await computeDisciplineGroups(fragmentsModelsRef.current);
      disciplineGroupsRef.current = groups;
      setDisciplineGroups(groups);
      for (const bucket of dimmedDisciplinesRef.current) {
        for (const { model, ids } of groups[bucket] || []) {
          try {
            await model.setOpacity(ids, XRAY_OPACITY);
          } catch (e) {
            console.warn('[discipline] reapply opacity failed:', e);
          }
        }
      }
    } catch (e) {
      console.warn('[discipline] refresh failed:', e);
    }
  };

  const toggleDiscipline = async (bucket: DisciplineBucket) => {
    const wasDimmed = dimmedDisciplinesRef.current.has(bucket);
    const next = new Set(dimmedDisciplinesRef.current);
    if (wasDimmed) next.delete(bucket);
    else next.add(bucket);
    dimmedDisciplinesRef.current = next;
    setDimmedDisciplines(next);

    for (const { model, ids } of disciplineGroupsRef.current[bucket] || []) {
      try {
        if (wasDimmed) await model.resetOpacity(ids);
        else await model.setOpacity(ids, XRAY_OPACITY);
      } catch (e) {
        console.warn('[discipline] toggle failed:', e);
      }
    }
    // The render loop only re-draws on camera movement — force one so the
    // opacity change shows up immediately even if the camera stayed still.
    const fragments = cameraRef.current?.components.get(OBC.FragmentsManager);
    fragments?.core.update(true);
  };

  /** The streamer only advances while the camera moves, so after any bulk
   *  geometry change (explode / collapse) items can stay culled until the user
   *  nudges the camera - slower browsers (Firefox) hit this most. Force
   *  refreshes at widening intervals, like the post-load nudges do. */
  const nudgeStreamer = (fragments: OBC.FragmentsManager) => {
    for (const ms of [0, 250, 700, 1400, 2400, 4000, 6500, 10000]) {
      window.setTimeout(() => {
        try {
          fragments.core.update(true);
        } catch {
          /* viewer was disposed meanwhile */
        }
      }, ms);
    }
  };

  const toggleExplode = async () => {
    if (exploding) return;
    const fragments = cameraRef.current?.components.get(OBC.FragmentsManager);
    if (!fragments) return;
    setExploding(true);
    try {
      if (exploded) {
        const restored = await resetExplode(fragments, fragmentsModelsRef.current);
        setExploded(false);
        // Re-bucket and re-apply any active x-ray dimming to the restored items.
        await refreshDisciplineGroups();
        if (!restored && loadedUrlRef.current) {
          // Couldn't verify a clean restore - reload from source so Collapse
          // always ends in exactly the original model.
          const url = loadedUrlRef.current;
          loadedUrlRef.current = null;
          await loadFromUrl(url);
        }
      } else {
        const bbox = currentModelBbox();
        const size = bbox ? bbox.getSize(new THREE.Vector3()) : null;
        // Scale the layer gap to the model's own height so a house and a
        // city both explode into a readable, proportionate stack.
        const step = Math.max(2, (size?.y || 10) * 0.6);
        await applyExplode(fragments, disciplineGroupsRef.current, step);
        setExploded(true);
      }
      nudgeStreamer(fragments);
    } catch (e) {
      console.warn('[explode] toggle failed:', e);
    } finally {
      setExploding(false);
    }
  };

  // The scene background is transparent, so the theme is the container colour plus the
  // grid line colour. Persisted per device; storage can throw in private windows.
  useEffect(() => {
    themeRef.current = theme;
    const grid = gridRef.current;
    if (grid) {
      try {
        grid.config.color = new THREE.Color(THEMES[theme].grid);
      } catch {
        gridRef.current = null; // grid belongs to a disposed world (remount / hot reload)
      }
    }
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* storage unavailable — theme just won't persist */
    }
  }, [theme]);

  useEffect(() => {
    let isMounted = true;
    if (!containerRef.current) return;
    const container = containerRef.current;

    // ── 1. Core setup ─────────────────────────────────────────────────────────
    const components = new OBC.Components();
    const worlds = components.get(OBC.Worlds);

    const world = worlds.create<
      OBC.SimpleScene,
      OBC.OrthoPerspectiveCamera,
      OBC.SimpleRenderer
    >();

    world.scene = new OBC.SimpleScene(components);
    world.scene.setup();
    world.scene.three.background = null;

    world.renderer = new OBC.SimpleRenderer(components, container);
    world.camera = new OBC.OrthoPerspectiveCamera(components);
    cameraRef.current = world.camera;
    worldRef.current = world;

    // ── 2. Init engine BEFORE accessing any component APIs ──────────────────
    components.init();

    // Set camera after init (controls are now ready)
    world.camera.controls.setLookAt(78, 20, -2.2, 26, -4, 25);

    // Don't dolly toward cursor — keeps zoom constant while orbiting
    world.camera.controls.dollyToCursor = false;

    // Baseline navigation range. The defaults are tuned for a single building;
    // a city-scale model needs orders of magnitude more travel, and a far plane
    // that doesn't clip the whole scene away as soon as you pull back.
    world.camera.controls.minDistance = 0.1;
    world.camera.controls.maxDistance = Infinity;
    world.camera.controls.minZoom = 1e-6;
    // Mouse wheel: past the minimum distance, push the target instead of stopping.
    world.camera.controls.infinityDolly = true;
    applyClipRange(world.camera, 0.1, 200000);

    // ── 3. Grid ──────────────────────────────────────────────────────────────
    const grid = components.get(OBC.Grids).create(world);
    gridRef.current = grid;
    grid.config.color = new THREE.Color(THEMES[themeRef.current].grid);
    grid.config.primarySize = 1;
    grid.config.secondarySize = 10;

    // Sky/ground fill so faces turned away from the sun aren't crushed to black.
    world.scene.three.add(new THREE.HemisphereLight(0xdfe8ff, 0x4a5264, 0.9));

    // ── 4. Stats panel ───────────────────────────────────────────────────────
    const stats = new Stats();
    stats.showPanel(0);
    if (window.innerWidth < 640) {
      stats.dom.style.display = 'none';
    } else {
      stats.dom.style.position = 'absolute';
      stats.dom.style.top = '16px';
      stats.dom.style.left = '16px';
      container.appendChild(stats.dom);
    }

    world.renderer.onBeforeUpdate.add(() => stats.begin());
    world.renderer.onAfterUpdate.add(() => stats.end());

    // ── 5. Resize observer ───────────────────────────────────────────────────
    const resizeObserver = new ResizeObserver(() => {
      if (world.renderer) world.renderer.resize();
      if (world.camera) world.camera.updateAspect();
    });
    resizeObserver.observe(container);

    // ── 6. FragmentsManager + IfcLoader — async init ─────────────────────────
    const fragments = components.get(OBC.FragmentsManager);
    const ifcLoader = components.get(OBC.IfcLoader);
    ifcLoaderRef.current = ifcLoader;

    // ── 6b. Click-to-inspect ──────────────────────────────────────────────
    // A plain 'click' listener would also fire right after an orbit-drag
    // ends near where it started (camera-controls doesn't suppress it), so
    // track actual pointer movement between down and up and only treat it
    // as a pick when it barely moved.
    let pointerDownPos: { x: number; y: number } | null = null;
    const onPointerDown = (e: PointerEvent) => {
      pointerDownPos = { x: e.clientX, y: e.clientY };
    };
    const onPointerUp = async (e: PointerEvent) => {
      const down = pointerDownPos;
      pointerDownPos = null;
      if (!down || !isMounted || !world.camera || !world.renderer || !fragments.initialized) return;
      if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return; // drag/orbit, not a click

      const rect = container.getBoundingClientRect();
      const mouse = new THREE.Vector2(e.clientX - rect.left, e.clientY - rect.top);

      try {
        const result = await fragments.raycast({
          camera: world.camera.three,
          mouse,
          dom: world.renderer.three.domElement,
        });

        if (!result) {
          if (selectedRef.current) await fragments.resetHighlight();
          selectedRef.current = null;
          if (isMounted) setInspected(null);
          propsRef.current.onPick?.(null);
          return;
        }

        const modelId = result.fragments.modelId;
        const localId = result.localId;
        selectedRef.current = { modelId, localId };
        if (isMounted) {
          setInspecting(true);
          setInspected(null);
          setSummaryOpen(false); // picking an element hands the right panel back to the inspector
        }

        await fragments.resetHighlight();
        await fragments.highlight(
          { color: new THREE.Color('#3b82f6'), renderedFaces: FRAGS.RenderedFaces.TWO, opacity: 1, transparent: false },
          { [modelId]: new Set([localId]) },
        );

        const data = await inspectElement(fragments, result.fragments, localId);
        const stillSelected = selectedRef.current?.modelId === modelId && selectedRef.current?.localId === localId;
        if (isMounted && stillSelected) {
          setInspected(data);
          setInspecting(false);
          if (data.guid) propsRef.current.onPick?.({ guid: data.guid, name: data.name, cls: data.category });
        }
      } catch (err) {
        console.warn('Element inspect failed:', err);
        if (isMounted) setInspecting(false);
      }
    };
    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointerup', onPointerUp);

    const initAsync = async () => {
      // Point directly to the Fragments Web Worker script placed into our Vite public/ folder
      fragments.init(`${import.meta.env.BASE_URL}fragments-worker.mjs`);

      // Camera update loop
      world.camera.controls.addEventListener('update', () => {
        if (!isMounted) return;
        const b = currentModelBbox();
        updateDynamicClip(world.camera!, b ? b.getSize(new THREE.Vector3()).length() : 100);
        fragments.core.update();
      });

      // Streaming only advances while the camera is moving, so a view that ends far
      // from where it started settles with most geometry still unloaded. Forcing a
      // refresh once motion stops fills in the rest — this is what makes a big
      // zoom-out or pan actually show the model instead of an empty site.
      world.camera.controls.addEventListener('rest', () => {
        if (isMounted) fragments.core.update(true);
      });

      // When a model is loaded → add it to the scene + center the camera orbit on it
      fragments.list.onItemSet.add(({ value: model }) => {
        console.log('FragmentsModel received in onItemSet, adding to scene...');
        model.useCamera(world.camera!.three);
        world.scene!.three.add(model.object);
        fragments.core.update(true);

        // editor.edit() (explode) doesn't mutate the model in place — it creates a
        // separate "delta" overlay model and fires this SAME event for it, confirmed
        // live (model.isDeltaModel === true, parentModelId pointing back at the
        // original). It still needs the scene.add/useCamera/update calls above so the
        // edit actually renders, but tracking it as a real model below double-counted
        // its geometry on top of the original's every time computeDisciplineGroups /
        // computeModelSummary summed across all tracked models (observed live:
        // Structure count climbing from 1501 to 2029 after a single explode).
        //
        // The LOD raise below MUST also run for the delta model: it renders every
        // exploded element, and with the default screen-size culling the small
        // ones (glass panes, deck boards, interior fit-out) were dropped from
        // it - they "disappeared" on Explode.
        // By default distant items are culled/LOD'd by screen size, which leaves a
        // city-scale model looking empty when you pull back far enough to see it all.
        try {
          model.graphicsQuality = 1;
          model.setLodMode?.(2 /* LodMode.ALL_GEOMETRY */);
        } catch (e) {
          console.warn('Could not raise LOD mode:', e);
        }
        if (model.isDeltaModel) return;

        const isNewModel = !modelsRef.current.includes(model);
        if (!isNewModel) return;
        modelsRef.current.push(model);
        if (!fragmentsModelsRef.current.includes(model)) fragmentsModelsRef.current.push(model);
        // A model that streams in while the summary panel is already open should
        // update the tally rather than leave it showing the previous model's counts.
        if (summaryOpenRef.current) void refreshSummary();
        console.log('FragmentsModel added to scene and updated core.');

        // --- Frame the model once its geometry has actually streamed in ---
        // model.box is the authoritative extent; it can still be empty on the first
        // tick, so retry briefly rather than falling back to a fixed near camera.
        const frameModel = (attempt = 0) => {
          if (!isMounted || !world.camera) return;
          const bbox = currentModelBbox();
          if (!bbox || bbox.isEmpty()) {
            if (attempt < 20) {
              setTimeout(() => frameModel(attempt + 1), 250);
            } else {
              // Give the fixed near camera once so something is on screen, but keep
              // polling: on a slow device/connection the extent can take well over 5s
              // to arrive, and a small model (a 1-2 m element) is invisible from the
              // fallback position - previously this gave up here and left a blank grid.
              if (attempt === 20) {
                console.warn('Model bounds unavailable — using fallback camera position, will keep retrying');
                world.camera.controls.setLookAt(30, 30, 30, 0, 0, 0, true);
              }
              if (attempt < 140) setTimeout(() => frameModel(attempt + 1), 500);
            }
            return;
          }
          const size = bbox.getSize(new THREE.Vector3());
          console.log(`Model bounds: ${size.x.toFixed(1)} x ${size.y.toFixed(1)} x ${size.z.toFixed(1)} m`);
                    tuneNavigationToModel(world.camera, bbox);
          void modelGroundY(modelsRef.current, bbox).then((groundY) => {
            groundYRef.current = groundY;
            if (isMounted) fitGridToModel(gridRef.current, bbox, groundY);
            console.log(`Ground level (IFC elevation 0) at y = ${groundY.toFixed(2)}`);
          });
          // Snap (no transition) on first framing: the animated fly-in from the default
          // camera took ~20s to arrive in testing, and a small model (a 1-2 m element)
          // is invisible until then - reads as "generated but rendered nothing".
          frameBox(world.camera, bbox, false);
          // A large camera jump outruns the streamer's incremental updates, so force
          // a refresh once the move has settled or the site renders empty.
          window.setTimeout(() => { if (isMounted) fragments.core.update(true); }, 700);
          window.setTimeout(() => { if (isMounted) fragments.core.update(true); }, 1800);
          // Small models (a 1-2 m element) can stay culled well past those two refreshes
          // - confirmed live: bounds/camera were correct but the geometry only drew
          // ~15s later, which reads as "generated but rendered nothing". Keep nudging
          // the streamer once a second for the first 25s so it draws promptly.
          for (let s = 3; s <= 25; s++) {
            window.setTimeout(() => { if (isMounted) fragments.core.update(true); }, s * 1000);
          }
          // Bounds are non-empty here, so geometry has actually streamed in —
          // a safe point to (re)bucket every loaded model by discipline.
          if (isMounted) void refreshDisciplineGroups();
        };
        frameModel();
      });

      // Deliberately no per-material polygonOffset. It used to be randomised
      // (Math.random()) to hide z-fighting, which shifted surfaces by arbitrary depth
      // amounts so objects standing on a floor could lose to it and look sunk in.
      // Depth precision is handled by updateDynamicClip() instead.

      if (!isMounted) return;

      console.log('Setting up web-ifc WASM defaults...');
      await ifcLoader.setup();
      console.log('Finished setting up ifcLoader WASM');

      if (isMounted) setIsLoaded(true);
    };

    initPromiseRef.current = initAsync().catch((e) => {
      if (!isMounted) return; // Ignore errors caused naturally by dismounting
      console.error('IFC Viewer init failed:', e);
      setInitError(e instanceof Error ? e.message : String(e));
    });

    return () => {
      isMounted = false;
      gridRef.current = null;
      resizeObserver.disconnect();
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointerup', onPointerUp);
      components.dispose();
      stats.dom.remove();
    };
  }, []);

  const closeInspector = () => {
    setInspected(null);
    setInspecting(false);
    selectedRef.current = null;
    const fragments = cameraRef.current?.components.get(OBC.FragmentsManager);
    fragments?.resetHighlight();
  };

  const toggleSummary = () => {
    if (summaryOpen) {
      setSummaryOpen(false);
      return;
    }
    closeInspector(); // the right panel is shared — inspecting an element closes this, and vice versa
    setSummaryOpen(true);
    void refreshSummary();
  };

  /** Disposes every model in the viewer and resets all per-model UI state
   *  (selection, summary, x-ray, explode). Models from a previous chat must
   *  never be left in the scene when another chat is shown. */
  const clearAllModels = async () => {
    const fragments = ifcLoaderRef.current?.components.get(OBC.FragmentsManager);
    selectedRef.current = null;
    setInspected(null);
    setInspecting(false);
    setSummaryOpen(false);
    setSummaryData(null);
    setExploded(false);
    setExploding(false);
    disciplineGroupsRef.current = {};
    setDisciplineGroups({});
    dimmedDisciplinesRef.current = new Set();
    setDimmedDisciplines(new Set());
    modelsRef.current = [];
    fragmentsModelsRef.current = [];
    modelBboxRef.current = null;
    if (!fragments) return;
    try {
      await fragments.resetHighlight();
    } catch {
      /* nothing highlighted / not initialised yet */
    }
    for (const id of [...fragments.list.keys()]) {
      const model = fragments.list.get(id);
      try {
        model?.object.removeFromParent();
      } catch {
        /* already detached */
      }
      try {
        await fragments.core.disposeModel(id);
      } catch (e) {
        console.warn('[viewer] disposeModel failed (may already be gone):', id, e);
      }
      try {
        fragments.list.delete(id);
      } catch {
        /* already removed by disposeModel */
      }
    }
    try {
      fragments.core.update(true);
    } catch {
      /* ignore */
    }
  };

  // A model lives on a bucket hostname such as <bucket>.s3.<region>.amazonaws.com. That name is
  // new to most networks, and a DNS lookup that times out right when a build finishes shows up as
  // "Failed to fetch" and an empty scene. So retry, and alternate with the shared path-style S3
  // address (s3.<region>.amazonaws.com/<bucket>/...), which every network already has cached.
  const alternateModelUrl = (url: string): string | null => {
    try {
      const u = new URL(url);
      const m = u.hostname.match(/^([a-z0-9.-]+)\.s3\.([a-z0-9-]+)\.amazonaws\.com$/i);
      if (!m) return null;
      return `https://s3.${m[2]}.amazonaws.com/${m[1]}${u.pathname}${u.search}`;
    } catch {
      return null;
    }
  };

  const fetchModel = async (url: string): Promise<Response> => {
    const alt = alternateModelUrl(url);
    const candidates = alt ? [url, alt, url, alt, url, alt] : [url, url, url, url];
    let lastError: unknown = new Error('Failed to fetch');
    for (let i = 0; i < candidates.length; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * i, 4000)));
      try {
        const res = await fetch(candidates[i]);
        if (res.ok) return res;
        lastError = new Error(`HTTP ${res.status}: ${res.statusText}`);
        if (res.status >= 400 && res.status < 500) break; // the file is not there or not allowed, retrying cannot help
      } catch (error) {
        lastError = error; // network or DNS failure, try the next address
      }
    }
    throw lastError;
  };

  const loadFromUrl = async (url: string) => {
    if (!ifcLoaderRef.current) return;
    // Already showing (or loading) exactly this model - nothing to do.
    if (url === loadedUrlRef.current) return;
    const token = ++loadTokenRef.current;
    loadedUrlRef.current = url;
    setIsLoadingFile(true);
    try {
      if (initPromiseRef.current) await initPromiseRef.current;

      // Anti-crash failsafe: If fragments lost initialization, forcibly re-initialize
      const fragments = ifcLoaderRef.current.components.get(OBC.FragmentsManager);
      if (!fragments.initialized) {
        console.warn('Fragments were uninitialized before loadFromUrl. Forcing FragmentsManager init.');
        fragments.init(`${import.meta.env.BASE_URL}fragments-worker.mjs`);
      }

      console.log(`Fetching IFC from URL: ${url}`);
      const data =
        (await fetchGzippedModel(url)) ?? new Uint8Array(await (await fetchModel(url)).arrayBuffer());
      if (token !== loadTokenRef.current) return; // superseded while downloading
      // The loader takes ownership of the buffer, so the studio gets its own copy.
      propsRef.current.onModelBytes?.(data.slice(), { url });
      console.log(`Fetched ${data.byteLength} bytes, loading into viewer...`);

      await clearAllModels();
      if (token !== loadTokenRef.current) return;

      const modelId = `supabase-model-${Date.now()}`;
      await raceLoadAgainstSceneAdd(fragments, ifcLoaderRef.current.load(data, true, modelId, LOAD_OPTIONS));
      console.log('IFC load settled (resolved, model reached the scene, or timed out safely)');
    } catch (error) {
      console.error('Error loading IFC from URL:', error);
      if (token === loadTokenRef.current) {
        loadedUrlRef.current = null;
        alert(`Failed to load IFC URL. Error: ${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      if (token === loadTokenRef.current) setIsLoadingFile(false);
    }
  };

  /** Local ids of these GlobalIds in every loaded model, keyed by model id. */
  const resolveGuids = async (guids: string[]): Promise<Record<string, Set<number>>> => {
    const map: Record<string, Set<number>> = {};
    for (const model of fragmentsModelsRef.current) {
      try {
        const ids = (await model.getLocalIdsByGuids(guids)).filter((n): n is number => typeof n === 'number');
        if (ids.length) map[model.modelId] = new Set(ids);
      } catch (e) {
        console.warn('[viewer] guid lookup failed:', e);
      }
    }
    return map;
  };

  const highlightGuids = async (guids: string[], color: string, focus: boolean) => {
    const fragments = cameraRef.current?.components.get(OBC.FragmentsManager);
    if (!fragments) return;
    try {
      await fragments.resetHighlight();
    } catch {
      /* nothing highlighted */
    }
    selectedRef.current = null;
    if (!guids.length) return;
    const map = await resolveGuids(guids);
    if (!Object.keys(map).length) return;
    await fragments.highlight(
      { color: new THREE.Color(color), renderedFaces: FRAGS.RenderedFaces.TWO, opacity: 1, transparent: false },
      map,
    );
    if (focus && cameraRef.current) {
      try {
        const boxes = await fragments.getBBoxes(map);
        const box = new THREE.Box3();
        for (const b of boxes) if (b && !b.isEmpty()) box.union(b);
        if (!box.isEmpty()) {
          const size = box.getSize(new THREE.Vector3());
          // a tiny element would put the camera inside it, so frame at least a few metres
          const pad = Math.max(2, Math.max(size.x, size.y, size.z) * 0.6);
          box.expandByScalar(pad);
          frameBox(cameraRef.current, box, true);
        }
      } catch (e) {
        console.warn('[viewer] focus failed:', e);
      }
    }
    fragments.core.update(true);
  };

  const placePins = async (pins: { guid: string; label: string; color?: string }[]) => {
    const world = worldRef.current;
    const fragments = cameraRef.current?.components.get(OBC.FragmentsManager);
    if (!world?.scene || !fragments) return;
    if (pinGroupRef.current) {
      pinGroupRef.current.removeFromParent();
      pinGroupRef.current.traverse((o) => {
        const sp = o as THREE.Sprite;
        if (sp.isSprite) {
          sp.material.map?.dispose();
          sp.material.dispose();
        }
      });
      pinGroupRef.current = null;
    }
    if (!pins.length) return;
    const group = new THREE.Group();
    for (const pin of pins) {
      const map = await resolveGuids([pin.guid]);
      if (!Object.keys(map).length) continue;
      const boxes = await fragments.getBBoxes(map);
      const box = new THREE.Box3();
      for (const b of boxes) if (b && !b.isEmpty()) box.union(b);
      if (box.isEmpty()) continue;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 96;
      const g = canvas.getContext('2d')!;
      g.fillStyle = pin.color || '#f59e0b';
      g.beginPath();
      g.arc(48, 48, 42, 0, Math.PI * 2);
      g.fill();
      g.lineWidth = 6;
      g.strokeStyle = '#ffffff';
      g.stroke();
      g.fillStyle = '#111827';
      g.font = 'bold 46px sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(pin.label, 48, 51);
      const tex = new THREE.CanvasTexture(canvas);
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, sizeAttenuation: false }));
      sprite.scale.set(0.045, 0.045, 1);
      sprite.renderOrder = 999;
      const c = box.getCenter(new THREE.Vector3());
      sprite.position.set(c.x, box.max.y + Math.max(0.3, (box.max.y - box.min.y) * 0.05), c.z);
      group.add(sprite);
    }
    world.scene.three.add(group);
    pinGroupRef.current = group;
    fragments.core.update(true);
  };

  useImperativeHandle(ref, () => ({
    loadIfc: async (file: File) => {
      if (!ifcLoaderRef.current) return;
      const token = ++loadTokenRef.current;
      loadedUrlRef.current = null;
      setIsLoadingFile(true);
      try {
        if (initPromiseRef.current) await initPromiseRef.current;

        // Anti-crash failsafe: If fragments lost initialization, forcibly re-initialize
        const fragments = ifcLoaderRef.current.components.get(OBC.FragmentsManager);
        if (!fragments.initialized) {
          console.warn('Fragments were uninitialized before load. Forcing FragmentsManager init.');
          fragments.init(`${import.meta.env.BASE_URL}fragments-worker.mjs`);
        }

        const data = new Uint8Array(await file.arrayBuffer());
        propsRef.current.onModelBytes?.(data.slice(), { name: file.name });
        console.log('Starting IFC load, file size:', data.byteLength, 'bytes');
        if (token !== loadTokenRef.current) return;
        await clearAllModels();
        if (token !== loadTokenRef.current) return;
        await raceLoadAgainstSceneAdd(fragments, ifcLoaderRef.current.load(data, true, file.name, LOAD_OPTIONS));
        console.log('IFC load settled (resolved, model reached the scene, or timed out safely)');
      } catch (error) {
        console.error('Error loading IFC file:', error);
        alert(`Failed to load IFC file. Error: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (token === loadTokenRef.current) setIsLoadingFile(false);
      }
    },

    loadIfcFromUrl: loadFromUrl,

    loadIfcBytes: async (bytes: Uint8Array) => {
      if (!ifcLoaderRef.current) return;
      const token = ++loadTokenRef.current;
      loadedUrlRef.current = `bytes:${Date.now()}`;
      setIsLoadingFile(true);
      try {
        if (initPromiseRef.current) await initPromiseRef.current;
        const fragments = ifcLoaderRef.current.components.get(OBC.FragmentsManager);
        if (!fragments.initialized) fragments.init(`${import.meta.env.BASE_URL}fragments-worker.mjs`);
        await clearAllModels();
        if (token !== loadTokenRef.current) return;
        await raceLoadAgainstSceneAdd(fragments, ifcLoaderRef.current.load(bytes.slice(), true, `edit-${Date.now()}`, LOAD_OPTIONS));
      } catch (error) {
        console.error('Error loading edited model:', error);
      } finally {
        if (token === loadTokenRef.current) setIsLoadingFile(false);
      }
    },

    highlightGuids: async (guids: string[], color = '#ef4444', focus = true) => {
      await highlightGuids(guids, color, focus);
    },

    clearHighlights: async () => {
      const fragments = cameraRef.current?.components.get(OBC.FragmentsManager);
      selectedRef.current = null;
      try {
        await fragments?.resetHighlight();
      } catch {
        /* nothing highlighted */
      }
    },

    setPins: async (pins) => {
      await placePins(pins);
    },

    clearModels: async () => {
      loadTokenRef.current++;
      loadedUrlRef.current = null;
      setIsLoadingFile(false);
      await clearAllModels();
    },
  }));

  const rightPanelOpen = Boolean(inspected || inspecting || summaryOpen);

  return (
    <div
      className="relative w-full h-full overflow-hidden transition-colors duration-300"
      style={{ background: THEMES[theme].bg }}
    >
      <div
        ref={containerRef}
        className="absolute inset-0 w-full h-full"
      />

      {/* Loading overlay */}
      {isLoadingFile && (
        <div className="absolute inset-0 z-20 flex flex-col justify-center items-center bg-black/50 backdrop-blur-sm">
          <div className="w-12 h-12 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" />
          <p className="mt-4 text-white font-medium drop-shadow-md">Converting IFC to Fragments...</p>
        </div>
      )}

      {/* Engine status - bottom-right, out of the way of the download button
          that now claims the top-right corner. Only shown while initializing
          or on error; once ready it's not worth permanent screen space. */}
      {(!isLoaded || initError) && (
        <div className="absolute bottom-4 right-4 z-10 text-white font-mono text-xs pointer-events-none bg-black/60 px-2 py-1 rounded">
          <div className={isLoaded ? 'opacity-50' : 'text-yellow-400'}>
            {isLoaded ? 'Engine Ready' : 'Initializing Engine...'}
          </div>
          {initError && (
            <div className="text-red-400 mt-1 max-w-xs break-words">
              Error: {initError}
            </div>
          )}
        </div>
      )}

      {/* Action Toolbar - Vertical, right side. Collapses to one button; the toggle
          is always the first item so it stays in the same place open or closed.
          The inspector/summary flyout is full-height and sits ON TOP of this (z-30
          > z-20), so whichever is open would otherwise cover the toolbar underneath
          and make it unclickable — shift left by the panel's width instead. */}
      <div className={`absolute top-1/3 sm:top-1/2 -translate-y-1/2 z-20 flex flex-col items-center gap-1 sm:gap-1.5 px-1 sm:px-1.5 py-2 sm:py-2.5 backdrop-blur-xl rounded-xl sm:rounded-2xl border shadow-lg pointer-events-auto transition-all duration-200 ${rightPanelOpen ? 'right-[332px] sm:right-[372px]' : 'right-2 sm:right-3'} ${THEMES[theme].panel}`}>
        <button
          onClick={() => setControlsOpen(v => !v)}
          className={`p-2 hover:bg-blue-600 rounded-xl transition-all flex items-center justify-center active:scale-90 ${THEMES[theme].btn}`}
          title={controlsOpen ? 'Hide controls' : 'Show controls'}
        >
          {controlsOpen ? <X size={18} strokeWidth={2.5} /> : <SlidersHorizontal size={18} strokeWidth={2.5} />}
        </button>

        <div
          className={`flex flex-col items-center gap-1 sm:gap-1.5 overflow-hidden transition-all duration-200 origin-top ${
            controlsOpen ? 'opacity-100 scale-100 max-h-[400px] mt-1 sm:mt-1.5' : 'opacity-0 scale-95 max-h-0 pointer-events-none'
          }`}
        >
        <button
          onClick={() => zoomByStep(cameraRef.current, 1, modelSpan())}
          className={`p-2 hover:bg-blue-600 rounded-xl transition-all flex items-center justify-center active:scale-90 ${THEMES[theme].btn}`}
          title="Zoom In"
        >
          <ZoomIn size={18} strokeWidth={2.5} />
        </button>

        <button
          onClick={() => zoomByStep(cameraRef.current, -1, modelSpan())}
          className={`p-2 hover:bg-blue-600 rounded-xl transition-all flex items-center justify-center active:scale-90 ${THEMES[theme].btn}`}
          title="Zoom Out"
        >
          <ZoomOut size={18} strokeWidth={2.5} />
        </button>

        <div className={`h-px w-6 my-0.5 rounded-full ${THEMES[theme].divider}`} />

        <button 
          onClick={() => {
            const bbox = currentModelBbox();
            if (cameraRef.current && bbox) {
              // Re-tune first: a streamed-in model can be far bigger than it was at
              // load time, and the travel limits have to grow with it.
              tuneNavigationToModel(cameraRef.current, bbox);
              fitGridToModel(gridRef.current, bbox, groundYRef.current ?? 0);
              frameBox(cameraRef.current, bbox, true);
            }
          }}
          className={`p-2 hover:bg-blue-600 rounded-xl transition-all flex items-center justify-center active:scale-90 ${THEMES[theme].btn}`}
          title="Fit to View"
        >
          <Maximize size={18} strokeWidth={2.5} />
        </button>

        <button 
          onClick={() => {
            const bbox = currentModelBbox();
            if (cameraRef.current && bbox) {
              const center = new THREE.Vector3();
              bbox.getCenter(center);
              // Stand off by a fraction of the model, not a fixed 20 m — on a city
              // that put the camera underground in the middle of the site.
              const span = bbox.getSize(new THREE.Vector3()).length() || 60;
              const d = span * 0.55;
              cameraRef.current.controls.setLookAt(
                center.x + d, center.y + d * 0.8, center.z + d,
                center.x, center.y, center.z,
                true
              );
            }
          }}
          className={`p-2 hover:bg-blue-600 rounded-xl transition-all flex items-center justify-center active:scale-90 ${THEMES[theme].btn}`}
          title="Reset Orbit Angle"
        >
          <RotateCcw size={18} strokeWidth={2.5} />
        </button>

        <div className={`h-px w-6 my-0.5 rounded-full ${THEMES[theme].divider}`} />

        <button 
          onClick={() => {
            if (cameraRef.current) {
               const current = cameraRef.current.projection.current;
               const next = current === 'Perspective' ? 'Orthographic' : 'Perspective';
               cameraRef.current.projection.set(next);
               if (modelBboxRef.current) {
                  cameraRef.current.controls.fitToBox(modelBboxRef.current, false);
               }
            }
          }}
          className={`p-2 hover:bg-blue-600 rounded-xl transition-all flex items-center justify-center active:scale-90 ${THEMES[theme].btn}`}
          title="Toggle Perspective / Orthographic"
        >
          <Box size={18} strokeWidth={2.5} />
        </button>

        <button
          onClick={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
          className={`p-2 hover:bg-blue-600 rounded-xl transition-all flex items-center justify-center active:scale-90 ${THEMES[theme].btn}`}
          title={theme === 'dark' ? 'Switch to light scene' : 'Switch to dark scene'}
        >
          {theme === 'dark' ? <Sun size={18} strokeWidth={2.5} /> : <Moon size={18} strokeWidth={2.5} />}
        </button>

        <div className={`h-px w-6 my-0.5 rounded-full ${THEMES[theme].divider}`} />

        <button
          onClick={toggleSummary}
          className={`p-2 hover:bg-blue-600 rounded-xl transition-all flex items-center justify-center active:scale-90 ${summaryOpen ? 'bg-blue-600 text-white' : THEMES[theme].btn}`}
          title={summaryOpen ? 'Hide model summary' : 'Model summary (element counts & quantities)'}
        >
          <BarChart3 size={18} strokeWidth={2.5} />
        </button>
        </div>
      </div>

      <DisciplineLayerBar
        groups={disciplineGroups}
        dimmed={dimmedDisciplines}
        theme={theme}
        onToggle={toggleDiscipline}
        exploded={exploded}
        exploding={exploding}
        onToggleExplode={toggleExplode}
      />

      <ElementInspector data={inspected} loading={inspecting} theme={theme} onClose={closeInspector} />
      {summaryOpen && (
        <ModelSummaryPanel data={summaryData} loading={summaryLoading} theme={theme} onClose={() => setSummaryOpen(false)} />
      )}
    </div>
  );
});
