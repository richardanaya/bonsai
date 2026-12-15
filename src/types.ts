export type ToolMode = 'inspect' | 'wire' | 'unwire' | 'bend' | 'trim';

export type Season = 'spring' | 'summer' | 'autumn' | 'winter';

export type WireGauge = 1.0 | 1.8 | 2.8; // mm

export type TimeSpeed = 0 | 1 | 3600 | 86400 | 604800 | 2592000;
// 0 = paused
// 1 = 1x real time (1 sim second per real second)
// 3600 = 1 hour / sec
// 86400 = 1 day / sec
// 604800 = 1 week / sec
// 2592000 = 1 month (30d) / sec

export interface Vec3Tuple {
  x: number;
  y: number;
  z: number;
}

export interface QuatTuple {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface WireWrapData {
  id: string;
  /** Gauge in millimeters (1.0, 1.8, 2.8) */
  gaugeMm: WireGauge;
  /** Branch radius when wrapped, used to compute wire bite over time */
  wrapRadius: number;
  /** Simulated day when this wire was applied (drives copper patina oxidation) */
  wrappedAtDay: number;
  /** Number of turns per unit length scaling */
  pitchFactor: number;
  /** Direction of helix (+1 or -1) */
  handedness: 1 | -1;
}

export interface TreeNodeData {
  id: number;
  parentId: number | null;
  /** Relative position along parent [0..1] where this child attaches (1.0 for continuation, <1 for lateral) */
  attachT: number;
  /** Permanent natural/set local orientation relative to parent */
  baseQuat: QuatTuple;
  /** Active elastic bend currently held by copper wire (gradually bakes into baseQuat via woodSet) */
  wireBendQuat: QuatTuple;
  /** 0..1 progress of how much wireBendQuat has lignified into permanent wood */
  woodSet: number;
  /** Current segment length in scene meters (bonsai ~0.35-0.55m tall) */
  length: number;
  /** Target mature length for current shoot flush */
  targetLength: number;
  /** Base radius (meters) */
  radius: number;
  /** Branch order: 0 = trunk, 1 = primary, 2 = secondary, 3 = tertiary, 4+ = fine twigs */
  order: number;
  /** Simulated age of this node in days */
  ageDays: number;
  /** Active growth vigor [0..1] */
  vigor: number;
  /** True if tip was pruned (stops apical extension, displays cut scar, stimulates lateral back-budding) */
  pruned: boolean;
  /** Simulated days elapsed since pruning (heals pale sapwood into gray callus) */
  cutAgeDays: number;
  /** Latent bud potential [0..1], boosted when nearby branches are pruned */
  budPotential: number;
  /** Optional copper wire wrapped around this segment */
  wire: WireWrapData | null;
  /** Accumulated wire-bite scarring [0..1] if wire left on too long */
  wireBite: number;
  /** Random deterministic seed for bark/leaf placement */
  seed: number;
  /** Whether this node is part of surface nebari roots (not prunable/wirable) */
  isRoot?: boolean;
}

export interface BonsaiSaveState {
  version: number;
  /** Deterministic master seed for pot/soil/moss variation */
  seed: number;
  /** Total simulated days elapsed since tree germination (starts around 4 years = 1460 days) */
  totalSimDays: number;
  /** Day of year [0..365) */
  dayOfYear: number;
  /** Hour of day [0..24) */
  hourOfDay: number;
  /** Real-world timestamp (Date.now()) when last saved */
  lastRealTimestamp: number;
  /** Current time speed multiplier */
  timeSpeed: TimeSpeed;
  /** Soil moisture [0..1] */
  soilMoisture: number;
  /** Total prunings performed */
  pruneCount: number;
  /** Next unique node ID */
  nextNodeId: number;
  /** All tree nodes */
  nodes: TreeNodeData[];
}

export interface SeasonInfo {
  season: Season;
  /** Progress within current season [0..1] */
  seasonProgress: number;
  /** Label e.g. "Late Autumn" */
  label: string;
  /** Month name e.g. "October" */
  monthName: string;
  /** Japanese month name in kanji e.g. "十月" */
  monthJapanese: string;
  /** Day of month 1..30 */
  dayOfMonth: number;
  /** Tree age in years (1-based) */
  treeYear: number;
  /** Normalized seasonal leaf fullness 0..1 */
  foliageScale: number;
  /** 0 = spring lime/coral, 1 = deep summer green, 2 = autumn crimson/gold, 3 = winter bare */
  autumnFactor: number;
  /** Snow/frost accumulation 0..1 */
  frostFactor: number;
}

export function getSeasonInfo(totalSimDays: number, dayOfYear: number): SeasonInfo {
  const d = ((dayOfYear % 365) + 365) % 365;
  // Day 0 = March 20 (Vernal Equinox -> Start of Spring!)
  // Spring: 0 .. 92
  // Summer: 92 .. 184
  // Autumn: 184 .. 275
  // Winter: 275 .. 365
  let season: Season;
  let seasonProgress: number;
  if (d < 92) {
    season = 'spring';
    seasonProgress = d / 92;
  } else if (d < 184) {
    season = 'summer';
    seasonProgress = (d - 92) / 92;
  } else if (d < 275) {
    season = 'autumn';
    seasonProgress = (d - 184) / 91;
  } else {
    season = 'winter';
    seasonProgress = (d - 275) / 90;
  }

  const stage =
    seasonProgress < 0.33 ? 'Early' : seasonProgress < 0.67 ? 'Mid' : 'Late';
  const seasonCap = season.charAt(0).toUpperCase() + season.slice(1);
  const label = `${stage} ${seasonCap}`;

  // Map day 0 = March 20 -> calendar month
  const calDay = (d + 79) % 365; // Jan 1 = 0
  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  const monthJapaneseNames = [
    '一月', '二月', '三月', '四月', '五月', '六月',
    '七月', '八月', '九月', '十月', '十一月', '十二月',
  ];
  const monthDays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let rem = Math.floor(calDay);
  let m = 0;
  while (m < 11 && rem >= monthDays[m]) {
    rem -= monthDays[m];
    m++;
  }
  const monthName = monthNames[m];
  const monthJapanese = monthJapaneseNames[m];
  const dayOfMonth = rem + 1;

  // Foliage scale curve across year
  let foliageScale = 1;
  let autumnFactor = 0;
  let frostFactor = 0;

  if (season === 'spring') {
    // Unfurls smoothly from 0.08 to 1.0 over first 45% of spring
    foliageScale = Math.min(1, 0.08 + smoothstep(0.02, 0.55, seasonProgress) * 0.92);
    autumnFactor = 0;
    frostFactor = Math.max(0, 1 - seasonProgress * 6) * 0.15;
  } else if (season === 'summer') {
    foliageScale = 1.0;
    autumnFactor = smoothstep(0.82, 1.0, seasonProgress) * 0.12;
    frostFactor = 0;
  } else if (season === 'autumn') {
    autumnFactor = 0.12 + smoothstep(0.0, 0.72, seasonProgress) * 0.88;
    // Leaves shed progressively in late autumn
    foliageScale = 1.0 - smoothstep(0.55, 0.98, seasonProgress) * 0.96;
    frostFactor = smoothstep(0.85, 1.0, seasonProgress) * 0.2;
  } else {
    // Winter: bare branches with subtle frost/snow peaking in mid-winter
    foliageScale = 0.0;
    autumnFactor = 1.0;
    frostFactor = Math.sin(seasonProgress * Math.PI) * 0.85 + 0.12;
  }

  return {
    season,
    seasonProgress,
    label,
    monthName,
    monthJapanese,
    dayOfMonth,
    treeYear: Math.max(1, Math.floor(totalSimDays / 365) + 1),
    foliageScale,
    autumnFactor,
    frostFactor,
  };
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function seededRandom(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
