import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import './style.css';
import {
  BonsaiSaveState,
  Season,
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
state.soilMoisture = 0.78;
state.timeSpeed = Math.max(1, state.timeSpeed || 1);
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

// Apply real-time catch-up if user returned after closing the browser
if (loaded.wasRestored && loaded.elapsedRealSeconds > 5 && state.timeSpeed > 0) {
  const realSimDays = (loaded.elapsedRealSeconds * Math.min(state.timeSpeed, 60)) / 86400;
  const clampedDays = Math.min(180, realSimDays);
  if (clampedDays > 0.0001) {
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
env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016, state.dayOfYear);
env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
pot.updatePotState(state.soilMoisture, seasonInfo);
tree.rebuildGeometry(state, seasonInfo);
wiring.rebuildWires(state, tree);

// ---------------------------------------------------------------------------
// 3. Minimal Time Speed Slider & Calendar Clock
// ---------------------------------------------------------------------------
const elLoadingScreen = document.getElementById('loading-screen')!;
const elMonthJp = document.getElementById('month-jp')!;
const elDateEn = document.getElementById('date-en')!;
const elTimeLabel = document.getElementById('time-label')!;
const elSpeedSlider = document.getElementById('speed-slider') as HTMLInputElement;
const elSpeedLabel = document.getElementById('speed-label')!;
const elRestartModal = document.getElementById('restart-modal')!;
const btnRestartCancel = document.getElementById('btn-restart-cancel')!;
const btnRestartConfirm = document.getElementById('btn-restart-confirm')!;

function closeRestartModal() {
  elRestartModal.classList.add('hidden');
}

function openRestartModal() {
  elRestartModal.classList.remove('hidden');
}

function replantFreshBonsai() {
  undoStack.length = 0;
  clearBonsaiState();
  const prevSpeed = Math.max(1, state.timeSpeed);
  state = createInitialBonsaiState();
  state.timeSpeed = prevSpeed;
  state.soilMoisture = 0.78;
  seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
  env.clearFallingLeaves();
  env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016, state.dayOfYear);
  env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
  pot.updatePotState(state.soilMoisture, seasonInfo);
  tree.rebuildGeometry(state, seasonInfo);
  wiring.rebuildWires(state, tree);
  tools.triggerSnip();
  audio.playSnip();
  setTool('inspect');
  updateClockUI();
  saveBonsaiState(state);
  closeRestartModal();
}

btnRestartCancel.addEventListener('click', closeRestartModal);
btnRestartConfirm.addEventListener('click', replantFreshBonsai);
elRestartModal.addEventListener('click', (e) => {
  if (e.target === elRestartModal) closeRestartModal();
});

/** Maps slider [0..100] smoothly: 0 = 1x Realtime (lowest speed, never paused!) -> 100 = ~2mo/s */
function sliderToSpeed(val: number): number {
  if (val <= 0) return 1;
  // Smooth exponential curve from 1x at 0 up to ~5,184,000 (2 months/sec) at 100
  const t = Math.max(0, Math.min(1, val / 100));
  return Math.max(1, Math.round(Math.pow(5184000, t)));
}

function speedToSlider(speed: number): number {
  if (speed <= 1) return 0;
  const t = Math.min(1, Math.log(speed) / Math.log(5184000));
  return Math.round(t * 100);
}

function formatSpeed(speed: number): string {
  if (speed <= 1) return '1×';
  if (speed < 60) return `${Math.round(speed)}×`;
  if (speed < 3600) return `${Math.max(1, Math.round(speed / 60))}m/s`;
  if (speed < 86400) return `${Math.max(1, Math.round(speed / 3600))}h/s`;
  if (speed < 604800) return `${Math.max(1, Math.round(speed / 86400))}d/s`;
  if (speed < 2592000) return `${Math.max(1, Math.round(speed / 604800))}w/s`;
  return `${Math.max(1, Math.round(speed / 2592000))}mo/s`;
}

function updateClockUI() {
  const hrs = Math.floor(state.hourOfDay);
  const mins = Math.floor((state.hourOfDay - hrs) * 60);
  const timeStr = `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  elMonthJp.textContent = seasonInfo.monthJapanese;
  elDateEn.textContent = `${seasonInfo.monthName} ${seasonInfo.dayOfMonth}`;
  elTimeLabel.textContent = timeStr;
  elSpeedLabel.textContent = formatSpeed(state.timeSpeed);
  const h = ((state.hourOfDay % 24) + 24) % 24;
  document.body.classList.toggle('is-night', h < 5.8 || h > 19.6);
}

elSpeedSlider.value = String(speedToSlider(state.timeSpeed));
elSpeedSlider.addEventListener('input', () => {
  state.timeSpeed = sliderToSpeed(Number(elSpeedSlider.value));
  elSpeedLabel.textContent = formatSpeed(state.timeSpeed);
  saveBonsaiState(state);
});

// ---------------------------------------------------------------------------
// 4. Diegetic Tabletop Interaction (Copper Wire, Shears, Direct 3D Bending)
// ---------------------------------------------------------------------------
let activeTool: ToolMode = 'inspect';
let hoveredNodeId: number | null = null;
let hoveredPropTool: 'wire' | 'trim' | null = null;
let hoverPoint: THREE.Vector3 | null = null;
let hoverCutT = 0.25;

// Direct 3D branch bending drag state (works seamlessly on any wired branch!)
let draggingBendNodeId: number | null = null;
let pendingUnwireNodeId: number | null = null;
let lastPointerX = 0;
let lastPointerY = 0;
let dragTotalPx = 0;
let dragMoved = false;

function findBendableWiredNode(nodeId: number): number | null {
  let cur = tree.getNodeById(nodeId);
  for (let hops = 0; hops < 3 && cur; hops++) {
    if (cur.wire && !cur.isRoot) return cur.id;
    if (cur.parentId === null) break;
    cur = tree.getNodeById(cur.parentId);
  }
  return null;
}

function setTool(tool: ToolMode) {
  activeTool = tool;
  draggingBendNodeId = null;
  pendingUnwireNodeId = null;
  controls.enabled = true;
  document.body.classList.remove('mode-inspect', 'mode-wire', 'mode-trim', 'mode-bend', 'mode-unwire');
  document.body.classList.add(`mode-${tool}`);
  tree.setHighlight(null, null);
}

function performUndo() {
  const prev = undoStack.pop();
  if (!prev) return;
  state = prev;
  state.soilMoisture = 0.78;
  seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
  tree.rebuildGeometry(state, seasonInfo);
  wiring.rebuildWires(state, tree);
  pot.updatePotState(state.soilMoisture, seasonInfo);
  updateClockUI();
  saveBonsaiState(state);
}

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    performUndo();
    return;
  }
  if (e.key === 'Escape') {
    closeRestartModal();
    setTool('inspect');
  }
});

const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();

function updatePointerNDC(e: PointerEvent) {
  const rect = renderer.domElement.getBoundingClientRect();
  pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
}

function raycastProps(): 'wire' | 'trim' | null {
  raycaster.setFromCamera(pointerNDC, camera);
  // ONLY raycast the stationary tabletop hit pads (never the flying 3D shears mesh!) to prevent cursor oscillation
  const hits = raycaster.intersectObjects(tools.propHitGroup.children, false);
  if (hits.length === 0) return null;
  return (hits[0].object.userData?.propTool as 'wire' | 'trim') ?? null;
}

function raycastBranches(): { nodeId: number; point: THREE.Vector3; cutT: number } | null {
  raycaster.setFromCamera(pointerNDC, camera);
  const hits = raycaster.intersectObjects(tree.hitGroup.children, false);
  if (hits.length === 0) return null;

  // Prefer the branch whose true 3D centerline is closest to the cursor ray (so inflated grab cylinders
  // on nearby twigs never steal clicks aimed right at a trunk or sibling branch!).
  let bestHit = hits[0];
  let bestNodeId = bestHit.object.userData?.nodeId as number | undefined;
  let bestScore = Infinity;

  const minDepth = hits[0].distance;
  for (const h of hits) {
    const nid = h.object.userData?.nodeId as number | undefined;
    if (nid === undefined) continue;
    const tf = tree.transforms.get(nid);
    if (!tf) continue;
    const perpDist = Math.sqrt(raycaster.ray.distanceSqToSegment(tf.startPos, tf.endPos));
    // Subtract half the visual radius so clicking right inside a thick trunk scores ~0, plus gentle depth preference
    const visualExcess = Math.max(0, perpDist - tf.baseRadius * 1.15);
    const depthPenalty = (h.distance - minDepth) * 0.08;
    const score = visualExcess + depthPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestHit = h;
      bestNodeId = nid;
    }
  }

  if (bestNodeId === undefined) return null;
  const tf = tree.transforms.get(bestNodeId);
  let cutT = 0.25;
  if (tf) {
    const segVec = tf.endPos.clone().sub(tf.startPos);
    const lenSq = segVec.lengthSq();
    if (lenSq > 1e-6) {
      cutT = Math.max(0.05, Math.min(0.95, bestHit.point.clone().sub(tf.startPos).dot(segVec) / lenSq));
    }
  }
  return { nodeId: bestNodeId, point: bestHit.point.clone(), cutT };
}

function pickGaugeForBranch(radiusM: number): WireGauge {
  if (radiusM > 0.0085) return 2.8;
  if (radiusM > 0.0042) return 1.8;
  return 1.0;
}

renderer.domElement.addEventListener('pointermove', (e) => {
  updatePointerNDC(e);

  // Active 3D bending drag on a copper-wired branch
  if (draggingBendNodeId !== null) {
    const dx = e.clientX - lastPointerX;
    const dy = e.clientY - lastPointerY;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    const stepPx = Math.hypot(dx, dy);
    dragTotalPx += stepPx;
    if (dragTotalPx > 4 && stepPx > 0.25) {
      dragMoved = true;
      const tf = tree.transforms.get(draggingBendNodeId);
      if (tf) {
        const branchDir = tf.endPos.clone().sub(tf.startPos);
        if (branchDir.lengthSq() > 1e-8) {
          branchDir.normalize();
          const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion).normalize();
          const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).normalize();
          const worldDrag = camRight.clone().multiplyScalar(dx).addScaledVector(camUp, -dy);
          const mag = worldDrag.length();
          if (mag > 0.001) {
            const dragUnit = worldDrag.clone().divideScalar(mag);
            // Exact physical bending axis: branchDir × worldDrag bends the segment directly toward the cursor!
            const axis = new THREE.Vector3().crossVectors(branchDir, dragUnit);
            const sinProj = axis.length();
            if (sinProj > 0.08) {
              axis.divideScalar(sinProj);
              const angleRad = Math.min(0.16, mag * 0.0115 * Math.min(1, sinProj * 1.15));
              if (wiring.bendNode(state, draggingBendNodeId, axis, angleRad, tree)) {
                tree.rebuildGeometry(state, seasonInfo);
                wiring.rebuildWires(state, tree);
              }
            }
          }
        }
      }
    }
    return;
  }

  // 1. Check direct hover over tabletop copper spool or forged Hasami shears
  const propHit = raycastProps();
  hoveredPropTool = propHit;
  document.body.classList.toggle('hover-prop', propHit !== null);

  if (propHit !== null) {
    hoveredNodeId = null;
    hoverPoint = null;
    document.body.classList.remove('hover-wired');
    tree.setHighlight(null, null);
    return;
  }

  // 2. Hover raycasting over bonsai branches
  const hit = raycastBranches();
  if (hit) {
    hoveredNodeId = hit.nodeId;
    hoverPoint = hit.point;
    hoverCutT = hit.cutT;
    const node = tree.getNodeById(hit.nodeId);
    const isWired = Boolean(node?.wire);
    const bendTargetId = findBendableWiredNode(hit.nodeId);
    document.body.classList.toggle(
      'hover-wired',
      (activeTool === 'inspect' && bendTargetId !== null) || (activeTool === 'wire' && isWired),
    );

    if (activeTool === 'trim') {
      tree.setHighlight(hit.nodeId, 'trim');
    } else if (activeTool === 'wire') {
      tree.setHighlight(hit.nodeId, isWired ? 'unwire' : 'wire');
    } else if (bendTargetId !== null) {
      tree.setHighlight(bendTargetId, 'bend');
    } else {
      tree.setHighlight(null, null);
    }
  } else {
    hoveredNodeId = null;
    hoverPoint = null;
    document.body.classList.remove('hover-wired');
    tree.setHighlight(null, null);
  }
});

renderer.domElement.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  updatePointerNDC(e);

  // 1. Clicking directly on the coiled copper wire spool or forged Hasami shears selects/deselects it!
  const propHit = raycastProps();
  if (propHit === 'wire') {
    const next = activeTool === 'wire' ? 'inspect' : 'wire';
    setTool(next);
    audio.playWireWrap(next === 'inspect');
    return;
  }
  if (propHit === 'trim') {
    const next = activeTool === 'trim' ? 'inspect' : 'trim';
    setTool(next);
    if (next === 'trim') audio.playSnip();
    return;
  }

  const hit = raycastBranches();
  if (!hit) return;

  // 2. Hands-free mode: dragging any copper-wired branch (or its distal twig) directly sculpts/bends it in 3D!
  if (activeTool === 'inspect') {
    const bendTargetId = findBendableWiredNode(hit.nodeId);
    if (bendTargetId !== null) {
      pushUndo();
      draggingBendNodeId = bendTargetId;
      pendingUnwireNodeId = null;
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      dragTotalPx = 0;
      dragMoved = false;
      controls.enabled = false;
      document.body.classList.add('dragging');
    }
    return;
  }

  // 3. Copper wire mode: click unwired branch to wrap (and optionally drag-bend right away);
  //    drag an already-wired branch to bend it, or quick-click it without dragging to unwire!
  if (activeTool === 'wire') {
    const node = tree.getNodeById(hit.nodeId);
    if (!node) return;
    pushUndo();
    if (node.wire) {
      draggingBendNodeId = hit.nodeId;
      pendingUnwireNodeId = hit.nodeId;
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      dragTotalPx = 0;
      dragMoved = false;
      controls.enabled = false;
      document.body.classList.add('dragging');
    } else {
      const gauge = pickGaugeForBranch(node.radius);
      if (wiring.wrapNode(state, hit.nodeId, gauge)) {
        wiring.rebuildWires(state, tree);
        audio.playWireWrap(false);
        saveBonsaiState(state);
        // Allow immediately dragging to sculpt the freshly wrapped branch!
        draggingBendNodeId = hit.nodeId;
        pendingUnwireNodeId = null;
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;
        dragTotalPx = 0;
        dragMoved = false;
        controls.enabled = false;
        document.body.classList.add('dragging');
      } else {
        undoStack.pop();
      }
    }
    return;
  }

  // 4. Trim shears mode: snip branch cleanly, OR cutting the very base trunk root prompts to replant a new bonsai!
  if (activeTool === 'trim') {
    const targetNode = tree.getNodeById(hit.nodeId);
    if (targetNode && targetNode.parentId === null) {
      openRestartModal();
      return;
    }
    pushUndo();
    if (tree.pruneNode(state, hit.nodeId, hit.cutT)) {
      tools.triggerSnip();
      audio.playSnip();
      tree.rebuildGeometry(state, seasonInfo);
      wiring.rebuildWires(state, tree);
      saveBonsaiState(state);
    } else {
      undoStack.pop();
    }
  }
});

window.addEventListener('pointerup', () => {
  if (draggingBendNodeId !== null) {
    const unwireCandidate = pendingUnwireNodeId;
    draggingBendNodeId = null;
    pendingUnwireNodeId = null;
    controls.enabled = true;
    document.body.classList.remove('dragging');
    if (dragMoved) {
      saveBonsaiState(state);
    } else if (unwireCandidate !== null) {
      const res = wiring.unwireNode(state, unwireCandidate);
      if (res.removed) {
        tree.rebuildGeometry(state, seasonInfo);
        wiring.rebuildWires(state, tree);
        audio.playWireWrap(true);
        saveBonsaiState(state);
      } else {
        undoStack.pop();
      }
    } else if (activeTool === 'inspect') {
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

setTool('inspect');
updateClockUI();

// Debug handle for headless visual QA
(window as unknown as Record<string, unknown>).__bonsaiDebug = {
  setSeason: (target: Season) => {
    const seasonDays: Record<Season, number> = { spring: 48, summer: 136, autumn: 232, winter: 318 };
    state.dayOfYear = seasonDays[target];
    if (target !== 'autumn') env.clearFallingLeaves();
    state.hourOfDay = target === 'autumn' ? 17.2 : target === 'winter' ? 11.0 : 10.6;
    seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
    env.updateAtmosphere(seasonInfo, state.hourOfDay, 0.016, state.dayOfYear);
    env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
    pot.updatePotState(state.soilMoisture, seasonInfo);
    tree.rebuildGeometry(state, seasonInfo);
    wiring.rebuildWires(state, tree);
    updateClockUI();
  },
  setSpeedSlider: (val: number) => {
    elSpeedSlider.value = String(val);
    state.timeSpeed = sliderToSpeed(val);
    updateClockUI();
  },
  getState: () => state,
  getNodeScreenPoint: (nodeId: number) => {
    const tf = tree.transforms.get(nodeId);
    if (!tf) return null;
    const p = tf.midPos.clone().project(camera);
    return {
      x: ((p.x + 1) * 0.5) * window.innerWidth,
      y: ((-p.y + 1) * 0.5) * window.innerHeight,
      startPos: tf.startPos.toArray(),
      endPos: tf.endPos.toArray(),
    };
  },
  getTransforms: () => {
    const out: Record<number, { start: number[]; end: number[]; r: number; parentId: number | null; isRoot: boolean; order: number }> = {};
    for (const n of state.nodes) {
      const tf = tree.transforms.get(n.id);
      if (tf) {
        out[n.id] = {
          start: tf.startPos.toArray(),
          end: tf.endPos.toArray(),
          r: n.radius,
          parentId: n.parentId,
          isRoot: Boolean(n.isRoot),
          order: n.order,
        };
      }
    }
    return out;
  },
  setTool,
  fastForwardDays: (days: number) => {
    const stepDays = 2.0;
    let rem = days;
    while (rem > 0) {
      const d = Math.min(stepDays, rem);
      rem -= d;
      state.totalSimDays += d;
      state.dayOfYear = (state.dayOfYear + d) % 365;
      seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);
      tree.simulateGrowth(state, d, seasonInfo);
    }
    tree.rebuildGeometry(state, seasonInfo);
    wiring.rebuildWires(state, tree);
    updateClockUI();
  },
};

// ---------------------------------------------------------------------------
// 5. Main Render & Real-Time Simulation Loop
// ---------------------------------------------------------------------------
let lastFrameTime = performance.now();
let accumSaveSec = 0;
let accumHudSec = 0;
let lastPmremHour = state.hourOfDay;
let lastPmremSeason = seasonInfo.season;

function animate(now: number) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, (now - lastFrameTime) / 1000);
  lastFrameTime = now;

  controls.update();

  if (state.timeSpeed > 0) {
    const simSeconds = dt * state.timeSpeed;
    const simDays = simSeconds / 86400;
    state.totalSimDays += simDays;
    state.dayOfYear = (state.dayOfYear + simDays) % 365;

    // When fast-forwarding >= 1 day/sec, gently glide sunlight across daylight so it doesn't strobe
    if (state.timeSpeed >= 86400) {
      state.hourOfDay = 10.8 + Math.sin(state.totalSimDays * 0.4) * 2.2;
    } else {
      state.hourOfDay = (state.hourOfDay + simSeconds / 3600) % 24;
    }

    state.soilMoisture = 0.78;
    seasonInfo = getSeasonInfo(state.totalSimDays, state.dayOfYear);

    const treeChanged = tree.simulateGrowth(state, simDays, seasonInfo);
    if (treeChanged) {
      tree.rebuildGeometry(state, seasonInfo);
      wiring.rebuildWires(state, tree);
    }

    if (
      Math.abs(state.hourOfDay - lastPmremHour) > 0.8 ||
      seasonInfo.season !== lastPmremSeason
    ) {
      lastPmremHour = state.hourOfDay;
      lastPmremSeason = seasonInfo.season;
      env.updatePMREM(renderer, seasonInfo, state.hourOfDay);
    }
  }

  env.updateAtmosphere(seasonInfo, state.hourOfDay, dt, state.dayOfYear);
  pot.updatePotState(state.soilMoisture, seasonInfo);
  pot.updateEffects(dt);
  tree.updateFoliageAndAnimation(
    state,
    seasonInfo,
    dt,
    (pos, col) => env.spawnFallingLeaf(pos, col),
    env.sunLight.position,
    env.sunLight.color,
    env.getWetness(),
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

  accumHudSec += dt;
  if (accumHudSec >= 0.2) {
    accumHudSec = 0;
    updateClockUI();
  }

  accumSaveSec += dt;
  if (accumSaveSec >= 5.0) {
    accumSaveSec = 0;
    saveBonsaiState(state);
  }

  const focusDistance = camera.position.distanceTo(controls.target);
  compositor.render(dt, focusDistance, seasonInfo, state.hourOfDay);
}

// Keep black loading screen + spinner visible until ALL photographic PBR textures + initial frames are ready
whenAllTexturesReady().then(() => {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      elLoadingScreen.classList.add('loaded');
      window.setTimeout(() => elLoadingScreen.remove(), 500);
    });
  });
});

requestAnimationFrame(animate);
