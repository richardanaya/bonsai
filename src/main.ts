import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import './style.css';
import {
  BonsaiSaveState,
  Season,
  TimeSpeed,
  ToolMode,
  WireGauge,
  getSeasonInfo,
} from './types';
import { createOutdoorEnvironment } from './environment';
import { createBonsaiPot } from './pot';
import { createBonsaiTreeSystem, createInitialBonsaiState } from './tree';
import { createCopperWiringSystem } from './wiring';
import { createBonsaiToolsAndProps } from './shears';
import { BonsaiAudio } from './audio';
import { clearBonsaiState, cloneState, loadBonsaiState, saveBonsaiState } from './storage';
import { createPhotographicCompositor } from './compositing';
import { whenAllTexturesReady } from './textures';

// ---------------------------------------------------------------------------
// 1. Renderer, Scene & Camera Setup (Physically Accurate ACES Filmic PBR)
// ---------------------------------------------------------------------------
const rootEl = document.getElementById('canvas-root')!;
const renderer = new THREE.WebGLRenderer({
  antialias: true,
  powerPreference: 'high-performance',
  preserveDrawingBuffer: false,
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;
renderer.outputColorSpace = THREE.SRGBColorSpace;
rootEl.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, window.innerWidth / window.innerHeight, 0.02, 60);
camera.position.set(0.04, 0.34, 0.90);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0.0, 0.21, 0.0);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.minDistance = 0.20;
controls.maxDistance = 1.65;
controls.minPolarAngle = 0.14;
controls.maxPolarAngle = Math.PI * 0.495; // Prevent clipping beneath the wooden table
controls.minAzimuthAngle = -Math.PI * 0.62; // Prevent clipping behind the house siding wall
controls.maxAzimuthAngle = Math.PI * 0.62;
controls.update();

// ---------------------------------------------------------------------------
// 2. Load Persistent State + Real-Time Daily Companion Catch-Up
// ---------------------------------------------------------------------------
const loaded = loadBonsaiState();
let state: BonsaiSaveState = loaded.state;
const undoStack: BonsaiSaveState[] = [];

function pushUndo() {
  undoStack.push(cloneState(state));
  if (undoStack.length > 25) undoStack.shift();
}

// Build 3D Subsystems
const env = createOutdoorEnvironment(scene);
const pot = createBonsaiPot(scene, state.seed);
const tree = createBonsaiTreeSystem(scene, pot.soilCenterY, env.tableTopY);
const wiring = createCopperWiringSystem(scene);
const tools = createBonsaiToolsAndProps(scene, env.tableTopY);
const audio = new BonsaiAudio();
const compositor = createPhotographicCompositor(renderer, scene, camera);

// Apply real-time catch-up if user returned after closing the browser!
if (loaded.wasRestored && loaded.elapsedRealSeconds > 5 && state.timeSpeed > 0) {
  const realSimDays = (loaded.elapsedRealSeconds * Math.min(state.timeSpeed, 60)) / 86400;
  const clampedDays = Math.min(180, realSimDays);
  if (clampedDays > 0.0001) {
    // Advance in manageable seasonal chunks so wood-setting & seasons stay accurate
    const steps = Math.max(1, Math.min(36, Math.ceil(clampedDays / 5)));
    const stepDays = clampedDays / steps;
    for (let i = 0; i < steps; i++) {
      state.totalSimDays += stepDays;
      state.dayOfYear = (state.dayOfYear + stepDays) % 365;
      state.hourOfDay = (state.hourOfDay + stepDays * 24) % 24;
      state.soilMoisture = 0.78;
      const info = getSeasonInfo(state.totalSimDays, state.dayOfYear);
      tree.simulateGrowth(state, stepDays, info);
    }
  }
}

// Initial build & HDRI sky PMREM bake
let seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016);
env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
pot.updatePotState(state.soilMoisture, seasonInfo);
tree.rebuildGeometry(state, seasonInfo);
wiring.rebuildWires(state, tree);

// ---------------------------------------------------------------------------
// 3. UI Elements & State Management
// ---------------------------------------------------------------------------
let activeTool: ToolMode = 'inspect';
let activeGauge: WireGauge = 1.8;
let hoveredNodeId: number | null = null;
let hoveredPropTool: 'wire' | 'trim' | null = null;
let selectedNodeId: number | null = null;
let hoverPoint: THREE.Vector3 | null = null;
let hoverCutT = 0.25;

// Bending drag state
let draggingBendNodeId: number | null = null;
let lastPointerX = 0;
let lastPointerY = 0;
let dragMoved = false;

const elLoadingScreen = document.getElementById('loading-screen')!;
const elSeasonPill = document.getElementById('season-pill')!;
const elMonthJp = document.getElementById('month-jp')!;
const elDateEn = document.getElementById('date-en')!;
const elTimeLabel = document.getElementById('time-label')!;
const elAgeLabel = document.getElementById('age-label')!;
const elWireCountVal = document.getElementById('wire-count-val')!;
const elSaveInd = document.getElementById('save-indicator')!;
const elToolHint = document.getElementById('tool-hint')!;
const elGaugePicker = document.getElementById('gauge-picker')!;
const elInspector = document.getElementById('branch-inspector')!;
const elInspName = document.getElementById('insp-name')!;
const elInspDiam = document.getElementById('insp-diam')!;
const elInspWireInfo = document.getElementById('insp-wire-info')!;
const elInspSetWrap = document.getElementById('insp-set-wrap')!;
const elInspSetPct = document.getElementById('insp-set-pct')!;
const elInspSetBar = document.getElementById('insp-set-bar')!;
const elInspWarn = document.getElementById('insp-warn')!;
const elToast = document.getElementById('toast')!;
const elMenuModal = document.getElementById('menu-modal')!;

let toastTimer: number | null = null;
function showToast(msg: string) {
  elToast.textContent = msg;
  elToast.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    elToast.classList.add('hidden');
  }, 2600);
}

if (loaded.wasRestored && loaded.elapsedRealSeconds > 60) {
  const mins = Math.round(loaded.elapsedRealSeconds / 60);
  const label = mins >= 1440 ? `${(mins / 1440).toFixed(1)} days` : mins >= 60 ? `${(mins / 60).toFixed(1)} hrs` : `${mins} min`;
  showToast(`Welcome back — ${label} passed in real time`);
}

const TOOL_HINTS: Record<ToolMode, string> = {
  inspect: 'Drag to orbit · Click the copper spool or shears on the table to pick them up',
  wire: 'Click any branch to wrap copper wire · Click the copper spool again to put it down',
  bend: 'Click & drag any copper-wired branch in 3D to sculpt its curve',
  unwire: 'Click a wired branch to snip off its copper coil',
  trim: 'Hover a branch to aim the Hasami shears · Click to snip · Click shears spot to put down',
};

function setTool(tool: ToolMode) {
  activeTool = tool;
  draggingBendNodeId = null;
  controls.enabled = true;

  document.body.className = `mode-${tool}`;
  document.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });

  if (tool === 'wire') {
    elToolHint.classList.add('hidden');
    elGaugePicker.classList.remove('hidden');
  } else {
    elGaugePicker.classList.add('hidden');
    elToolHint.classList.remove('hidden');
    elToolHint.textContent = TOOL_HINTS[tool];
  }

  tree.setHighlight(null, null);
  updateInspector(selectedNodeId);
}

function setTimeSpeed(speed: TimeSpeed) {
  state.timeSpeed = speed;
  document.querySelectorAll<HTMLButtonElement>('.speed-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.speed) === speed);
  });
  markDirtyAndSave();
}

function jumpToSeason(target: Season) {
  // Mid-season scenic days: Spring = 36 (late April fresh green), Summer = 136, Autumn = 232 (peak fiery momiji!), Winter = 318 (frosty bare silhouette!)
  const seasonDays: Record<Season, number> = {
    spring: 48,
    summer: 136,
    autumn: 232,
    winter: 318,
  };
  const targetDay = seasonDays[target];
  let delta = targetDay - state.dayOfYear;
  if (delta <= 0) delta += 365;
  // Advance biological growth gently when jumping forward so seasons feel alive!
  const steps = Math.max(1, Math.min(20, Math.ceil(delta / 14)));
  const stepD = delta / steps;
  for (let i = 0; i < steps; i++) {
    state.totalSimDays += stepD;
    state.dayOfYear = (state.dayOfYear + stepD) % 365;
    const info = getSeasonInfo(state.totalSimDays, state.dayOfYear);
    tree.simulateGrowth(state, stepD, info);
  }
  // Set crisp scenic daytime lighting when jumping seasons & clear stray mid-air leaves
  if (target !== 'autumn') env.clearFallingLeaves();
  state.hourOfDay = target === 'autumn' ? 15.6 : target === 'winter' ? 11.2 : 10.6;
  seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
  env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016);
  env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
  pot.updatePotState(state.soilMoisture, seasonInfo);
  tree.rebuildGeometry(state, seasonInfo);
  wiring.rebuildWires(state, tree);
  updateHUD();
  markDirtyAndSave();
}

function updateInspector(nodeId: number | null) {
  if (nodeId === null) {
    elInspector.classList.add('hidden');
    return;
  }
  const node = tree.getNodeById(nodeId);
  if (!node || node.isRoot) {
    elInspector.classList.add('hidden');
    return;
  }
  elInspector.classList.remove('hidden');

  const orderNames = ['Main Trunk', 'Primary Limb', 'Secondary Branch', 'Tertiary Shoot', 'Fine Twig'];
  elInspName.textContent = orderNames[Math.min(orderNames.length - 1, node.order)];
  elInspDiam.textContent = `${(node.radius * 2000).toFixed(1)} mm Ø`;

  if (node.wire) {
    const wireAge = Math.round(Math.max(0, state.totalSimDays - node.wire.wrappedAtDay));
    elInspWireInfo.textContent = `Copper ${node.wire.gaugeMm.toFixed(1)} mm · Wrapped ${wireAge}d ago`;
    elInspSetWrap.classList.remove('hidden');
    const pct = Math.round(node.woodSet * 100);
    elInspSetPct.textContent = `${pct}%`;
    elInspSetBar.style.width = `${pct}%`;

    if (node.wireBite > 0.25) {
      elInspWarn.classList.remove('hidden');
      elInspWarn.textContent = 'Branch thickening — remove copper wire soon to prevent wire bite.';
    } else if (pct >= 96) {
      elInspWarn.classList.remove('hidden');
      elInspWarn.textContent = 'Wood has set! Safe to unwire and keep this curve permanently.';
    } else {
      elInspWarn.classList.add('hidden');
    }
  } else {
    elInspWireInfo.textContent = node.pruned
      ? `Pruned ${Math.round(node.cutAgeDays)}d ago · Back-budding ready`
      : 'Unwired · Natural growth';
    elInspSetWrap.classList.add('hidden');
    elInspWarn.classList.add('hidden');
  }
}

function updateHUD() {
  elSeasonPill.textContent = seasonInfo.label;
  elSeasonPill.className = `season-pill season-${seasonInfo.season}`;

  const hrs = Math.floor(state.hourOfDay);
  const mins = Math.floor((state.hourOfDay - hrs) * 60);
  const timeStr = `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  elMonthJp.textContent = seasonInfo.monthJapanese;
  elDateEn.textContent = `${seasonInfo.monthName} ${seasonInfo.dayOfMonth}`;
  elTimeLabel.textContent = timeStr;
  elAgeLabel.textContent = `Year ${seasonInfo.treeYear}`;

  const wiredCount = state.nodes.filter((n) => n.wire !== null).length;
  elWireCountVal.textContent = String(wiredCount);

  document.querySelectorAll<HTMLButtonElement>('.season-jump').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.season === seasonInfo.season);
  });
}

let saveFlashTimer: number | null = null;
function markDirtyAndSave() {
  saveBonsaiState(state);
  elSaveInd.textContent = 'Saved';
  elSaveInd.style.opacity = '1';
  if (saveFlashTimer) window.clearTimeout(saveFlashTimer);
  saveFlashTimer = window.setTimeout(() => {
    elSaveInd.style.opacity = '0.72';
  }, 900);
}

// Smooth Camera Preset Transitions
let camAnimGoal: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
function setCameraPreset(preset: string) {
  const presets: Record<string, { pos: [number, number, number]; target: [number, number, number] }> = {
    front: { pos: [0.04, 0.34, 0.90], target: [0.0, 0.21, 0.0] },
    closeup: { pos: [0.15, 0.23, 0.34], target: [0.03, 0.16, 0.0] },
    side: { pos: [0.72, 0.30, 0.24], target: [0.0, 0.21, 0.0] },
    top: { pos: [0.02, 0.80, 0.26], target: [0.0, 0.20, 0.0] },
  };
  const p = presets[preset];
  if (!p) return;
  camAnimGoal = {
    pos: new THREE.Vector3(...p.pos),
    target: new THREE.Vector3(...p.target),
  };
}

// ---------------------------------------------------------------------------
// 4. Bind DOM UI Events & Keyboard Shortcuts
// ---------------------------------------------------------------------------
document.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
  btn.addEventListener('click', () => setTool(btn.dataset.tool as ToolMode));
});

document.querySelectorAll<HTMLButtonElement>('.gauge-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeGauge = Number(btn.dataset.gauge) as WireGauge;
    document.querySelectorAll<HTMLButtonElement>('.gauge-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });
});

document.querySelectorAll<HTMLButtonElement>('.speed-btn').forEach((btn) => {
  btn.addEventListener('click', () => setTimeSpeed(Number(btn.dataset.speed) as TimeSpeed));
});

document.querySelectorAll<HTMLButtonElement>('.season-jump').forEach((btn) => {
  btn.addEventListener('click', () => jumpToSeason(btn.dataset.season as Season));
});

document.querySelectorAll<HTMLButtonElement>('.daytime-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const h = Number(btn.dataset.hour);
    state.hourOfDay = h;
    env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016);
    env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
    updateHUD();
    markDirtyAndSave();
  });
});

document.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach((btn) => {
  btn.addEventListener('click', () => setCameraPreset(btn.dataset.cam!));
});

document.getElementById('btn-sound')!.addEventListener('click', (e) => {
  audio.enabled = !audio.enabled;
  (e.currentTarget as HTMLButtonElement).classList.toggle('active', audio.enabled);
});

function performUndo() {
  const prev = undoStack.pop();
  if (!prev) {
    showToast('Nothing to undo');
    return;
  }
  state = prev;
  seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
  tree.rebuildGeometry(state, seasonInfo);
  wiring.rebuildWires(state, tree);
  pot.updatePotState(state.soilMoisture, seasonInfo);
  updateHUD();
  markDirtyAndSave();
  showToast('Undid last action');
}

document.getElementById('btn-undo')!.addEventListener('click', performUndo);

document.getElementById('btn-menu')!.addEventListener('click', () => {
  document.getElementById('stat-nodes')!.textContent = String(state.nodes.filter((n) => !n.isRoot).length);
  document.getElementById('stat-prunes')!.textContent = String(state.pruneCount);
  document.getElementById('stat-age')!.textContent = `Year ${seasonInfo.treeYear}`;
  elMenuModal.classList.remove('hidden');
});

document.getElementById('btn-close-menu')!.addEventListener('click', () => {
  elMenuModal.classList.add('hidden');
});

elMenuModal.addEventListener('click', (e) => {
  if (e.target === elMenuModal) elMenuModal.classList.add('hidden');
});

document.getElementById('btn-export')!.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bonsai-year${seasonInfo.treeYear}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('Exported bonsai backup JSON');
});

document.getElementById('input-import')!.addEventListener('change', async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text()) as BonsaiSaveState;
    if (parsed.version === 1 && Array.isArray(parsed.nodes) && parsed.nodes.length > 0) {
      pushUndo();
      state = parsed;
      seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
      env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016);
      env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
      tree.rebuildGeometry(state, seasonInfo);
      wiring.rebuildWires(state, tree);
      pot.updatePotState(state.soilMoisture, seasonInfo);
      updateHUD();
      markDirtyAndSave();
      elMenuModal.classList.add('hidden');
      showToast('Imported bonsai backup');
    } else {
      showToast('Invalid bonsai JSON file');
    }
  } catch {
    showToast('Could not read JSON file');
  }
});

document.getElementById('btn-reset')!.addEventListener('click', () => {
  pushUndo();
  clearBonsaiState();
  state = createInitialBonsaiState(Math.floor(Math.random() * 100000));
  seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
  env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016);
  env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
  tree.rebuildGeometry(state, seasonInfo);
  wiring.rebuildWires(state, tree);
  pot.updatePotState(state.soilMoisture, seasonInfo);
  updateHUD();
  markDirtyAndSave();
  elMenuModal.classList.add('hidden');
  showToast('Planted a fresh Japanese Maple bonsai');
});

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    performUndo();
    return;
  }
  const keyMap: Record<string, ToolMode> = {
    '1': 'inspect',
    '2': 'wire',
    '3': 'bend',
    '4': 'unwire',
    '5': 'trim',
  };
  if (keyMap[e.key]) setTool(keyMap[e.key]);
  if (e.key === 'Escape') {
    elMenuModal.classList.add('hidden');
    selectedNodeId = null;
    updateInspector(null);
  }
});

// ---------------------------------------------------------------------------
// 5. 3D Pointer Interaction & Raycasting (Wiring, Bending, Trimming, Watering)
// ---------------------------------------------------------------------------
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();

function updatePointerNDC(e: PointerEvent) {
  const rect = renderer.domElement.getBoundingClientRect();
  pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
}

function raycastBranches(): { nodeId: number; point: THREE.Vector3; cutT: number } | null {
  raycaster.setFromCamera(pointerNDC, camera);
  const hits = raycaster.intersectObjects(tree.hitGroup.children, false);
  if (hits.length === 0) return null;
  const hit = hits[0];
  const nodeId = hit.object.userData?.nodeId as number | undefined;
  if (nodeId === undefined) return null;
  const tf = tree.transforms.get(nodeId);
  let cutT = 0.25;
  if (tf) {
    const segVec = tf.endPos.clone().sub(tf.startPos);
    const lenSq = segVec.lengthSq();
    if (lenSq > 1e-6) {
      cutT = Math.max(0.05, Math.min(0.95, hit.point.clone().sub(tf.startPos).dot(segVec) / lenSq));
    }
  }
  return { nodeId, point: hit.point.clone(), cutT };
}

function raycastProps(): 'wire' | 'trim' | null {
  raycaster.setFromCamera(pointerNDC, camera);
  const hits = raycaster.intersectObjects(tools.group.children, true);
  for (const h of hits) {
    let cur: THREE.Object3D | null = h.object;
    while (cur) {
      const pt = cur.userData?.propTool as 'wire' | 'trim' | undefined;
      if (pt) return pt;
      cur = cur.parent;
    }
  }
  return null;
}

renderer.domElement.addEventListener('pointermove', (e) => {
  updatePointerNDC(e);

  // Active 3D branch bending drag!
  if (draggingBendNodeId !== null && activeTool === 'bend') {
    const dx = e.clientX - lastPointerX;
    const dy = e.clientY - lastPointerY;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    if (Math.abs(dx) + Math.abs(dy) > 0.5) {
      dragMoved = true;
      const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion).normalize();
      const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).normalize();
      const camForward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).normalize();

      // Convert 2D screen drag into intuitive 3D bend axis perpendicular to drag direction!
      const dragDir = camRight.clone().multiplyScalar(dx).addScaledVector(camUp, -dy);
      const mag = dragDir.length();
      if (mag > 0.001) {
        const axis = new THREE.Vector3().crossVectors(camForward, dragDir.normalize()).normalize();
        const angleRad = Math.min(0.14, mag * 0.0085);
        if (wiring.bendNode(state, draggingBendNodeId, axis, angleRad, tree)) {
          tree.rebuildGeometry(state, seasonInfo);
          wiring.rebuildWires(state, tree);
          updateInspector(draggingBendNodeId);
        }
      }
    }
    return;
  }

  // Check clickable tabletop props (copper wire spool & Japanese Hasami shears)
  const propHit = raycastProps();
  hoveredPropTool = propHit;
  document.body.classList.toggle('hover-prop', propHit !== null);

  if (propHit !== null) {
    hoveredNodeId = null;
    hoverPoint = null;
    tree.setHighlight(null, null);
    return;
  }

  // Hover raycasting for branch highlights, shears tracking, and inspector preview
  const hit = raycastBranches();
  if (hit) {
    hoveredNodeId = hit.nodeId;
    hoverPoint = hit.point;
    hoverCutT = hit.cutT;
    tree.setHighlight(hit.nodeId, activeTool);
    if (activeTool !== 'inspect') {
      updateInspector(hit.nodeId);
    }
  } else {
    hoveredNodeId = null;
    hoverPoint = null;
    tree.setHighlight(null, null);
    if (activeTool !== 'inspect') {
      updateInspector(null);
    }
  }
});

renderer.domElement.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  camAnimGoal = null;
  updatePointerNDC(e);

  // Clicking directly on the coiled copper wire spool or forged Hasami shears toggles that tool!
  const propHit = raycastProps();
  if (propHit === 'wire') {
    if (activeTool === 'wire') {
      setTool('inspect');
      audio.playWireWrap(true);
      showToast('Put down copper wire');
    } else {
      setTool('wire');
      audio.playWireWrap(false);
      showToast('Picked up annealed copper wire');
    }
    return;
  }
  if (propHit === 'trim') {
    if (activeTool === 'trim') {
      setTool('inspect');
      showToast('Set down Hasami shears');
    } else {
      setTool('trim');
      audio.playSnip();
      showToast('Picked up Japanese Hasami shears');
    }
    return;
  }

  if (activeTool === 'bend') {
    const hit = raycastBranches();
    if (hit) {
      const node = tree.getNodeById(hit.nodeId);
      if (node && node.wire) {
        pushUndo();
        draggingBendNodeId = hit.nodeId;
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        dragMoved = false;
        controls.enabled = false;
        document.body.classList.add('dragging');
      } else if (node) {
        showToast('Wrap this branch with copper wire first to hold a bend');
      }
    }
    return;
  }

  const hit = raycastBranches();
  if (!hit) {
    if (activeTool === 'inspect') {
      selectedNodeId = null;
      updateInspector(null);
    }
    return;
  }

  if (activeTool === 'inspect') {
    selectedNodeId = hit.nodeId;
    updateInspector(hit.nodeId);
    return;
  }

  if (activeTool === 'wire') {
    pushUndo();
    if (wiring.wrapNode(state, hit.nodeId, activeGauge)) {
      wiring.rebuildWires(state, tree);
      audio.playWireWrap(false);
      updateHUD();
      updateInspector(hit.nodeId);
      markDirtyAndSave();
      showToast(`Wrapped ${activeGauge.toFixed(1)} mm annealed copper wire`);
    } else {
      undoStack.pop();
      showToast('Already wrapped in this gauge — switch to Bend (3) to shape');
    }
    return;
  }

  if (activeTool === 'unwire') {
    pushUndo();
    const res = wiring.unwireNode(state, hit.nodeId);
    if (res.removed) {
      tree.rebuildGeometry(state, seasonInfo);
      wiring.rebuildWires(state, tree);
      audio.playWireWrap(true);
      updateHUD();
      updateInspector(hit.nodeId);
      markDirtyAndSave();
      showToast(res.sprungBack ? 'Unwired early — unset curve relaxed slightly' : 'Copper wire cleanly removed — curve held!');
    } else {
      undoStack.pop();
      showToast('This branch is not wired');
    }
    return;
  }

  if (activeTool === 'trim') {
    pushUndo();
    if (tree.pruneNode(state, hit.nodeId, hit.cutT)) {
      tools.triggerSnip();
      audio.playSnip();
      tree.rebuildGeometry(state, seasonInfo);
      wiring.rebuildWires(state, tree);
      updateHUD();
      updateInspector(null);
      markDirtyAndSave();
      showToast('Pruned branch — back-budding stimulated');
    } else {
      undoStack.pop();
      showToast('Cannot prune the main trunk base');
    }
  }
});

window.addEventListener('pointerup', () => {
  if (draggingBendNodeId !== null) {
    draggingBendNodeId = null;
    controls.enabled = true;
    document.body.classList.remove('dragging');
    if (dragMoved) {
      markDirtyAndSave();
    } else {
      undoStack.pop();
    }
  }
});

window.addEventListener('beforeunload', () => saveBonsaiState(state));

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  compositor.setSize(window.innerWidth, window.innerHeight, renderer.getPixelRatio());
});

// Initialize UI button active state to match restored save
setTool('inspect');
setTimeSpeed(state.timeSpeed);
updateHUD();

// Expose clean debug hook for visual QA screenshots across seasons, times of day & actions
(window as unknown as Record<string, unknown>).__bonsaiDebug = {
  setSeason: (s: Season) => jumpToSeason(s),
  setHour: (hour: number) => {
    state.hourOfDay = hour;
    env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016);
    env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
    updateHUD();
  },
  setCamera: (p: string) => {
    setCameraPreset(p);
    if (camAnimGoal) {
      camera.position.copy(camAnimGoal.pos);
      controls.target.copy(camAnimGoal.target);
      controls.update();
      camAnimGoal = null;
    }
  },
  setTool: (t: ToolMode) => setTool(t),
  wrapBranch: (nodeId: number, gaugeMm: WireGauge = 1.8) => {
    const ok = wiring.wrapNode(state, nodeId, gaugeMm);
    if (ok) {
      wiring.rebuildWires(state, tree);
      updateHUD();
      updateInspector(nodeId);
    }
    return ok;
  },
  bendBranch: (nodeId: number, axis: [number, number, number], angleRad: number) => {
    const ok = wiring.bendNode(state, nodeId, new THREE.Vector3(...axis).normalize(), angleRad, tree);
    if (ok) {
      tree.rebuildGeometry(state, seasonInfo);
      wiring.rebuildWires(state, tree);
      updateInspector(nodeId);
    }
    return ok;
  },
  hoverTrimBranch: (nodeId: number) => {
    setTool('trim');
    const tf = tree.transforms.get(nodeId);
    if (tf) {
      hoveredNodeId = nodeId;
      hoverPoint = tf.midPos.clone();
      tree.setHighlight(nodeId, 'trim');
      updateInspector(nodeId);
    }
  },
  pruneBranch: (nodeId: number) => {
    const ok = tree.pruneNode(state, nodeId, 0.45);
    if (ok) {
      tools.triggerSnip();
      tree.rebuildGeometry(state, seasonInfo);
      wiring.rebuildWires(state, tree);
      updateHUD();
    }
    return ok;
  },
  fastForwardDays: (days: number) => {
    const steps = Math.max(1, Math.ceil(days / 7));
    const stepD = days / steps;
    for (let i = 0; i < steps; i++) {
      state.totalSimDays += stepD;
      state.dayOfYear = (state.dayOfYear + stepD) % 365;
      seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
      tree.simulateGrowth(state, stepD, seasonInfo);
    }
    tree.rebuildGeometry(state, seasonInfo);
    wiring.rebuildWires(state, tree);
    env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016);
    env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
    pot.updatePotState(state.soilMoisture, seasonInfo);
    updateHUD();
  },
  getState: () => state,
};

// ---------------------------------------------------------------------------
// 6. Main Render & Real-Time Simulation Loop
// ---------------------------------------------------------------------------
let lastFrameTime = performance.now();
let accumSaveSec = 0;
let accumHudSec = 0;
let lastPmremHour = state.hourOfDay;
let lastPmremSeason = seasonInfo.season;

function animate(now: number) {
  // Keep black loading screen + spinner visible until ALL photographic PBR textures + first frames are ready
whenAllTexturesReady().then(() => {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      elLoadingScreen.classList.add('loaded');
      window.setTimeout(() => elLoadingScreen.remove(), 500);
    });
  });
});

requestAnimationFrame(animate);
  const dt = Math.min(0.05, (now - lastFrameTime) / 1000);
  lastFrameTime = now;

  // Smooth camera preset transition
  if (camAnimGoal) {
    const t = Math.min(1, dt * 6.5);
    camera.position.lerp(camAnimGoal.pos, t);
    controls.target.lerp(camAnimGoal.target, t);
    if (camera.position.distanceTo(camAnimGoal.pos) < 0.004) {
      camAnimGoal = null;
    }
  }
  controls.update();

  // Advance simulation clock (real time 1x OR fast-forward up to 1 month/sec!)
  if (state.timeSpeed > 0) {
    const simSeconds = dt * state.timeSpeed;
    const simDays = simSeconds / 86400;
    state.totalSimDays += simDays;
    state.dayOfYear = (state.dayOfYear + simDays) % 365;

    // When fast-forwarding >= 1 day/sec, lock daylight gently around pleasant golden daylight so it doesn't strobe!
    if (state.timeSpeed >= 86400) {
      state.hourOfDay = 10.8 + Math.sin(state.totalSimDays * 0.4) * 2.2;
    } else {
      state.hourOfDay = (state.hourOfDay + simSeconds / 3600) % 24;
    }

    // Keep soil naturally healthy & balanced outdoors (no watering maintenance needed)
    state.soilMoisture = 0.78;

    seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);

    const treeChanged = tree.simulateGrowth(state, simDays, seasonInfo);
    if (treeChanged) {
      tree.rebuildGeometry(state, seasonInfo);
      wiring.rebuildWires(state, tree);
    }

    // Re-bake sky HDRI PMREM cleanly whenever sun shifts significantly or season flips
    if (
      Math.abs(state.hourOfDay - lastPmremHour) > 0.8 ||
      seasonInfo.season !== lastPmremSeason
    ) {
      lastPmremHour = state.hourOfDay;
      lastPmremSeason = seasonInfo.season;
      env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
    }
  }

  // Update environment atmosphere, snow/petals/fallen leaves, pot moisture, foliage wind & 3D shears
  env.updateAtmosphere(seasonInfo, state.hourOfDay, dt);
  pot.updatePotState(state.soilMoisture, seasonInfo);
  pot.updateEffects(dt);
  tree.updateFoliageAndAnimation(
    state,
    seasonInfo,
    dt,
    (pos, col) => env.spawnFallingLeaf(pos, col),
    env.sunLight.position,
    env.sunLight.color,
  );

  let hoveredDir: THREE.Vector3 | null = null;
  if (activeTool === 'trim' && hoveredNodeId !== null) {
    const tf = tree.transforms.get(hoveredNodeId);
    if (tf) hoveredDir = tf.endPos.clone().sub(tf.startPos).normalize();
  }
  tools.updateShears(
    dt,
    activeTool === 'trim',
    activeTool === 'trim' ? hoverPoint : null,
    hoveredDir,
    camera.position,
    hoveredPropTool,
    activeTool === 'wire',
  );

  // Throttled HUD & localStorage autosave
  accumHudSec += dt;
  if (accumHudSec >= 0.2) {
    accumHudSec = 0;
    updateHUD();
    if (selectedNodeId !== null && activeTool === 'inspect') {
      updateInspector(selectedNodeId);
    }
  }

  accumSaveSec += dt;
  if (accumSaveSec >= 5.0) {
    accumSaveSec = 0;
    saveBonsaiState(state);
  }

  const focusDistance = camera.position.distanceTo(controls.target);
  compositor.render(dt, focusDistance, seasonInfo, state.hourOfDay);
}

// Keep black loading screen + spinner visible until ALL photographic PBR textures + first frames are ready
whenAllTexturesReady().then(() => {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      elLoadingScreen.classList.add('loaded');
      window.setTimeout(() => elLoadingScreen.remove(), 500);
    });
  });
});

requestAnimationFrame(animate);
