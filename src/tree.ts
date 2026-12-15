import * as THREE from 'three';
import {
  BonsaiSaveState,
  QuatTuple,
  SeasonInfo,
  TreeNodeData,
  seededRandom,
  smoothstep,
} from './types';
import { createMapleBarkTextures, createMapleLeafTextures } from './textures';

export interface NodeWorldTransform {
  id: number;
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  midPos: THREE.Vector3;
  worldQuat: THREE.Quaternion;
  parentWorldQuat: THREE.Quaternion;
  baseRadius: number;
  tipRadius: number;
  /** Smooth 3D centerline points from startPos to endPos */
  curvePoints: THREE.Vector3[];
  /** Physical aeroelastic wind flexibility at start and end of this segment (0 on trunk/wired limbs, >0 on slender outer twigs) */
  startWindFlex: number;
  endWindFlex: number;
}

export interface FallingClipping {
  mesh: THREE.Group;
  vel: THREE.Vector3;
  angVel: THREE.Vector3;
  life: number;
  maxLife: number;
  settled: boolean;
  fadeTime: number;
}

export interface BonsaiTreeSystem {
  group: THREE.Group;
  hitGroup: THREE.Group;
  transforms: Map<number, NodeWorldTransform>;
  getNodeById: (id: number) => TreeNodeData | undefined;
  getDescendantIds: (id: number) => number[];
  rebuildGeometry: (state: BonsaiSaveState, seasonInfo: SeasonInfo) => void;
  updateFoliageAndAnimation: (
    state: BonsaiSaveState,
    seasonInfo: SeasonInfo,
    dt: number,
    onLeafFall?: (worldPos: THREE.Vector3, color: THREE.Color) => void,
    sunDir?: THREE.Vector3,
    sunColor?: THREE.Color,
    wetness?: number,
  ) => void;
  simulateGrowth: (state: BonsaiSaveState, deltaDays: number, seasonInfo: SeasonInfo) => boolean;
  pruneNode: (state: BonsaiSaveState, nodeId: number, cutT?: number) => boolean;
  setHighlight: (nodeId: number | null, mode: 'inspect' | 'wire' | 'unwire' | 'bend' | 'trim' | null) => void;
}

function toQuat(q: QuatTuple): THREE.Quaternion {
  return new THREE.Quaternion(q.x, q.y, q.z, q.w);
}

function fromQuat(q: THREE.Quaternion): QuatTuple {
  return { x: q.x, y: q.y, z: q.z, w: q.w };
}

function eulerToQuatTuple(x: number, y: number, z: number): QuatTuple {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z, 'YXZ'));
  return fromQuat(q);
}

/**
 * Shared GLSL continuous world-space aeroelastic twig displacement field.
 * Evaluated identically by fine bark twigs, terminal ruby winter buds, AND leaf petiole bases
 * so 3D petioles remain welded to swaying twigs down to 0.000 mm!
 */
const SHARED_TWIG_WIND_GLSL = /* glsl */ `
vec3 computeTwigWind(vec3 worldAnchor, float flex, float time, float windAmp) {
  if (flex <= 0.0001) return vec3(0.0);
  float spatialPhase = worldAnchor.x * 9.5 + worldAnchor.z * 7.8 + worldAnchor.y * 5.2;
  float gust = 0.68 + 0.32 * sin(time * 0.48 + worldAnchor.x * 2.4);
  float amp = flex * windAmp * 0.88 * gust;
  float dx = (sin(time * 1.65 + spatialPhase) + 0.38 * sin(time * 3.1 + spatialPhase * 1.7)) * amp;
  float dz = (cos(time * 1.38 + spatialPhase * 0.85) + 0.35 * cos(time * 2.75 + spatialPhase * 1.4)) * amp * 0.82;
  float dy = -abs(dx + dz) * 0.22 + sin(time * 2.1 + spatialPhase) * amp * 0.16;
  return vec3(dx, dy, dz);
}
`;

/** Exact shortest distance between two 3D line segments [p1,q1] and [p2,q2] for branch collision avoidance */
function segmentToSegmentDist(
  p1: THREE.Vector3,
  q1: THREE.Vector3,
  p2: THREE.Vector3,
  q2: THREE.Vector3,
): number {
  const d1x = q1.x - p1.x;
  const d1y = q1.y - p1.y;
  const d1z = q1.z - p1.z;
  const d2x = q2.x - p2.x;
  const d2y = q2.y - p2.y;
  const d2z = q2.z - p2.z;
  const rx = p1.x - p2.x;
  const ry = p1.y - p2.y;
  const rz = p1.z - p2.z;

  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;

  let s = 0;
  let t = 0;
  const EPS = 1e-8;

  if (a <= EPS && e <= EPS) {
    return Math.hypot(rx, ry, rz);
  }
  if (a <= EPS) {
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= EPS) {
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      if (denom > EPS) {
        s = Math.max(0, Math.min(1, (b * f - c * e) / denom));
      } else {
        s = 0;
      }
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }

  const cx = p1.x + d1x * s - (p2.x + d2x * t);
  const cy = p1.y + d1y * s - (p2.y + d2y * t);
  const cz = p1.z + d1z * s - (p2.z + d2z * t);
  return Math.hypot(cx, cy, cz);
}

const IDENTITY_QUAT: QuatTuple = { x: 0, y: 0, z: 0, w: 1 };

/**
 * Creates a unique, randomly seeded young ~1-year-old Japanese Maple (Acer palmatum) sapling ("naegi" whip)
 * with graceful organic movement, slender coral-barked opposite lateral shoots, and a supple unwired trunk
 * ready to be wired with copper and sculpted from Day 1.
 */
export function createInitialBonsaiState(
  seed = Math.floor(Math.random() * 2147483646) + 1,
): BonsaiSaveState {
  const rand = seededRandom(seed);
  const nodes: TreeNodeData[] = [];
  let nextId = 1;

  function addNode(params: {
    parentId: number | null;
    attachT?: number;
    euler: [number, number, number];
    length: number;
    radius: number;
    order: number;
    ageDays?: number;
    isRoot?: boolean;
  }): number {
    const id = nextId++;
    nodes.push({
      id,
      parentId: params.parentId,
      attachT: params.attachT ?? 1.0,
      baseQuat: eulerToQuatTuple(params.euler[0], params.euler[1], params.euler[2]),
      wireBendQuat: { ...IDENTITY_QUAT },
      woodSet: 1.0,
      length: params.length,
      targetLength: params.length * (1.14 + rand() * 0.16),
      radius: params.radius,
      order: params.order,
      ageDays: params.ageDays ?? Math.max(35, 240 - params.order * 75 + Math.floor(rand() * 30)),
      vigor: 0.88 + rand() * 0.12,
      pruned: false,
      cutAgeDays: 999,
      budPotential: 0.58 + rand() * 0.24,
      wire: null,
      wireBite: 0,
      seed: seed + id * 137,
      isRoot: params.isRoot,
    });
    return id;
  }

  const leanSign = rand() > 0.5 ? 1 : -1;
  const jitter = (amp: number) => (rand() - 0.5) * amp;
  const baseScale = 0.90 + rand() * 0.22;

  // --- Slender, Supple 1-Year-Old Sapling Trunk Whip (4 bendable segments, ~16–21 cm tall) ---
  const t1 = addNode({
    parentId: null,
    euler: [jitter(0.14), jitter(0.35), leanSign * -(0.06 + rand() * 0.14)],
    length: (0.045 + rand() * 0.009) * baseScale,
    radius: 0.0044 + rand() * 0.0008,
    order: 0,
    ageDays: 260 + Math.floor(rand() * 45),
  });
  const t2 = addNode({
    parentId: t1,
    euler: [jitter(0.16), jitter(0.32), leanSign * (0.08 + rand() * 0.17)],
    length: (0.043 + rand() * 0.009) * baseScale,
    radius: 0.0035 + rand() * 0.0006,
    order: 0,
    ageDays: 205 + Math.floor(rand() * 40),
  });
  const t3 = addNode({
    parentId: t2,
    euler: [jitter(0.16), jitter(0.32), leanSign * -(0.06 + rand() * 0.15)],
    length: (0.039 + rand() * 0.009) * baseScale,
    radius: 0.0026 + rand() * 0.0005,
    order: 0,
    ageDays: 145 + Math.floor(rand() * 35),
  });
  const t4 = addNode({
    parentId: t3,
    euler: [jitter(0.16), jitter(0.32), leanSign * (0.04 + rand() * 0.13)],
    length: (0.033 + rand() * 0.008) * baseScale,
    radius: 0.0018 + rand() * 0.0003,
    order: 0,
    ageDays: 85 + Math.floor(rand() * 25),
  });

  // --- Young Surface Nebari Roots ---
  const rootCount = 5 + Math.floor(rand() * 2);
  const rootBaseYaw = rand() * Math.PI * 2;
  for (let ri = 0; ri < rootCount; ri++) {
    const yaw = rootBaseYaw + (ri / rootCount) * Math.PI * 2 + jitter(0.42);
    addNode({
      parentId: t1,
      attachT: 0.08,
      euler: [1.45, yaw, 0.0],
      length: 0.026 + rand() * 0.010,
      radius: 0.0028 + rand() * 0.0007,
      order: 1,
      ageDays: 265,
      isRoot: true,
    });
  }

  // --- Tender First-Year Lateral Shoots (gracefully sweeping outward & branching into delicate sub-twigs) ---
  const lateralCount = 3 + Math.floor(rand() * 2); // 3..4 primary shoots
  const trunkHosts = [t2, t3, t3, t4];
  let sideToggle = leanSign;
  for (let li = 0; li < lateralCount; li++) {
    const host = trunkHosts[Math.min(trunkHosts.length - 1, li)];
    sideToggle *= -1;
    const isRear = li === 2;
    const latId = addNode({
      parentId: host,
      attachT: 0.45 + rand() * 0.45,
      euler: [
        isRear ? -(0.48 + rand() * 0.32) : 0.14 + jitter(0.30),
        sideToggle * (0.30 + rand() * 0.65),
        sideToggle * (0.72 + rand() * 0.34), // Graceful outward plagiotropic sweep (~45-62 deg from vertical)
      ],
      length: (0.028 + rand() * 0.012) * baseScale,
      radius: 0.0014 + rand() * 0.00035,
      order: 1,
      ageDays: 65 + Math.floor(rand() * 45),
    });

    // Give lower primary shoots a delicate forked secondary twiglet so initial foliage pads already show Opposite-Decussate grace!
    if (li < 2) {
      for (const sgn of [-1, 1]) {
        addNode({
          parentId: latId,
          attachT: 0.94,
          euler: [0.06 + jitter(0.14), sgn * (0.42 + rand() * 0.18), sgn * (0.28 + rand() * 0.14)],
          length: (0.018 + rand() * 0.007) * baseScale,
          radius: 0.00095 + rand() * 0.0002,
          order: 2,
          ageDays: 38 + Math.floor(rand() * 20),
        });
      }
    }
  }

  // Opposite paired young crown shoots at sapling apex
  const apexYaw = rand() * Math.PI;
  addNode({
    parentId: t4,
    attachT: 0.92,
    euler: [0.16 + jitter(0.12), apexYaw + 0.42, -0.44 - rand() * 0.16],
    length: (0.022 + rand() * 0.008) * baseScale,
    radius: 0.0012 + rand() * 0.0002,
    order: 1,
    ageDays: 45,
  });
  addNode({
    parentId: t4,
    attachT: 0.96,
    euler: [-0.14 + jitter(0.12), apexYaw - 0.42, 0.42 + rand() * 0.16],
    length: (0.020 + rand() * 0.008) * baseScale,
    radius: 0.0011 + rand() * 0.0002,
    order: 1,
    ageDays: 40,
  });

  return {
    version: 2,
    seed,
    totalSimDays: 250,
    dayOfYear: 46, // Fresh Portland Spring (May)
    hourOfDay: 10.2,
    lastRealTimestamp: Date.now(),
    timeSpeed: 1,
    soilMoisture: 0.78,
    pruneCount: 0,
    nextNodeId: nextId,
    nodes,
  };
}

/**
 * Builds a true 3D sculpted single Japanese Maple (Acer palmatum) 7-lobed palmate leaf mesh
 * WITH an attached 3D tapered crimson petiole (leaf stalk) emerging directly from local origin (0,0,0)!
 *
 * - Origin (0,0,0) = exact opposite-decussate node surface on the twig!
 * - +Z = petiole & central lobe axis; +Y = adaxial upper cuticle normal; +X = palmate span.
 * - Palmate vein hub at UV = (0.50, 0.24) is welded directly to the 3D petiole tip (0, hubY, petioleLen).
 * - Polar radial rays align directly with the 7 measured primary veins [0, ±35°, ±71°, ±114.5°]
 *   creating crisp 3D V-rib palmate pleating, natural dome arch, and graceful acuminate tip droop!
 */
function createSculptedPalmateLeafGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const leafData: number[] = []; // x = isPetiole [0..1], y = radialDist [0..1]
  const indices: number[] = [];

  const HUB_U = 0.50;
  const HUB_V = 0.24;
  const petioleLen = 0.0124; // 12.4 mm slender crimson petiole stalk
  const bladeSize = 0.0305; // ~26 mm natural shohin/chuhin bonsai maple blade span
  const hubY = 0.0017;

  // --- Part 1: 3D Tapered Crimson Petiole (4 rings x 5 wrapped radial vertices = 24 triangles) ---
  const petRings = 3;
  const petSides = 4;
  for (let ir = 0; ir <= petRings; ir++) {
    const s = ir / petRings; // 0 = swollen pulvinus collar at twig node, 1 = palmate blade sinus hub
    const z = s * petioleLen;
    const y = Math.sin(s * Math.PI * 0.64) * (hubY / Math.sin(Math.PI * 0.64));
    // Pulvinus swelling at twig node (0.46mm) -> slender stalk (0.25mm) -> slight sinus flare (0.34mm)
    const rad =
      s < 0.35
        ? 0.00046 * (1 - s / 0.35) + 0.00026 * (s / 0.35)
        : 0.00026 + Math.pow((s - 0.35) / 0.65, 1.6) * 0.00010;
    const petFlag = 1.0 - s * 0.58; // 1.0 -> 0.42 (all > 0.20 so shader shades as opaque crimson petiole!)

    for (let is = 0; is <= petSides; is++) {
      const ang = (is / petSides) * Math.PI * 2;
      const cx = Math.cos(ang);
      const cy = Math.sin(ang);
      positions.push(cx * rad, y + cy * rad * 0.88, z);
      normals.push(cx, cy, 0.08);
      uvs.push(HUB_U, HUB_V);
      leafData.push(petFlag, s * 0.16);
    }
  }

  const petStride = petSides + 1;
  for (let ir = 0; ir < petRings; ir++) {
    for (let is = 0; is < petSides; is++) {
      const a = ir * petStride + is;
      const b = a + 1;
      const c = (ir + 1) * petStride + is;
      const d = c + 1;
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  // --- Part 2: Polar-Radial 7-Lobed Sculpted Palmate Blade Centered at UV (0.50, 0.24) ---
  // Exact 7 primary vein angles (radians from +V/+Z) measured from our compiled Acer palmatum macro leaf
  const LOBE_ANGLES = [-1.998, -1.239, -0.611, 0.0, 0.611, 1.239, 1.998];

  // Ordered angular rays around (-PI, +PI] passing right through all 7 primary veins & all 6 inter-lobe sinuses!
  const rayAnglesDeg = [
    -180, -158, -136,
    -114.5, // Basal left lobe midrib
    -92.5,  // Sinus
    -70.5,  // Mid-lateral left lobe midrib
    -52.5,  // Sinus
    -35.0,  // Upper-lateral left lobe midrib
    -17.5,  // Sinus
    0.0,    // Central lobe midrib
    17.5,   // Sinus
    35.0,   // Upper-lateral right lobe midrib
    52.5,   // Sinus
    70.5,   // Mid-lateral right lobe midrib
    92.5,   // Sinus
    114.5,  // Basal right lobe midrib
    136, 158,
  ];
  const rayCount = rayAnglesDeg.length; // 18 rays (wraps cleanly back to -180/+180)
  const ringFracs = [0.14, 0.34, 0.58, 0.80, 1.0];
  const ringCount = ringFracs.length;

  function bladeHeightAndPos(u: number, v: number): { pos: THREE.Vector3; radialNorm: number } {
    const du = u - HUB_U;
    const dv = v - HUB_V;
    const r = Math.hypot(du, dv);
    const rNorm = Math.min(1.0, r / 0.64);
    const theta = Math.atan2(du, dv);

    // Distance to nearest of the 7 primary lobe veins -> creates authentic 3D V-rib palmate pleating!
    let minAng = Math.PI;
    for (let k = 0; k < LOBE_ANGLES.length; k++) {
      const diff = Math.abs(theta - LOBE_ANGLES[k]);
      if (diff < minAng) minAng = diff;
    }
    // Primary vein sits in a subtle adaxial V-channel while lamina between midrib & margin arches softly upward
    const pleatWave = 0.5 * (1.0 - Math.cos(Math.min(Math.PI, minAng * 5.6)));
    const pleatEnvelope = smoothstep(0.04, 0.25, r) * (1.0 - smoothstep(0.48, 0.74, r) * 0.55);
    const pleatY = pleatWave * pleatEnvelope * 0.048 * bladeSize;

    // Gentle upward arch out of sinus hub followed by natural gravity droop toward acuminate lobe tips
    const archY = (r * 0.13 - Math.pow(rNorm, 2.15) * 0.22) * bladeSize;
    // Slight cross-cupping so outer lateral lobes cradle sunlight naturally
    const cupY = Math.pow(Math.abs(du) * 1.4, 2.0) * 0.032 * bladeSize;

    const x = du * bladeSize;
    const z = petioleLen + dv * bladeSize;
    const y = hubY + archY + pleatY + cupY;
    return { pos: new THREE.Vector3(x, y, z), radialNorm: rNorm };
  }

  // Center hub vertex welded directly to petiole tip (0, hubY, petioleLen)
  const hubVertIdx = positions.length / 3;
  positions.push(0, hubY, petioleLen);
  normals.push(0, 1, 0);
  uvs.push(HUB_U, HUB_V);
  leafData.push(0.0, 0.16);

  const ringStartIdx = positions.length / 3;

  for (let ir = 0; ir < ringCount; ir++) {
    const frac = ringFracs[ir];
    for (let ia = 0; ia <= rayCount; ia++) {
      const deg = ia === rayCount ? 180 : rayAnglesDeg[ia];
      const rad = (deg * Math.PI) / 180;
      const dirU = Math.sin(rad);
      const dirV = Math.cos(rad);

      // Ray distance from (HUB_U, HUB_V) to the UV square boundary [0.006, 0.994] so ZERO serrated teeth ever clip!
      let maxRay = 10.0;
      if (dirU > 1e-5) maxRay = Math.min(maxRay, (0.994 - HUB_U) / dirU);
      else if (dirU < -1e-5) maxRay = Math.min(maxRay, (0.006 - HUB_U) / dirU);
      if (dirV > 1e-5) maxRay = Math.min(maxRay, (0.994 - HUB_V) / dirV);
      else if (dirV < -1e-5) maxRay = Math.min(maxRay, (0.006 - HUB_V) / dirV);

      const u = HUB_U + dirU * maxRay * frac;
      const v = HUB_V + dirV * maxRay * frac;
      const { pos, radialNorm } = bladeHeightAndPos(u, v);

      // Analytical finite-difference normal on the smooth sculpted palmate surface
      const eps = 0.012;
      const pR = bladeHeightAndPos(Math.min(0.998, u + eps), v).pos;
      const pU = bladeHeightAndPos(u, Math.min(0.998, v + eps)).pos;
      const tanU = pR.sub(pos);
      const tanV = pU.sub(pos);
      // Right (+X) = tanU, Forward (+Z) = tanV => Up (+Y) = tanV x tanU!
      const n = new THREE.Vector3().crossVectors(tanV, tanU).normalize();
      if (n.y < 0) n.negate();

      positions.push(pos.x, pos.y, pos.z);
      normals.push(n.x, n.y, n.z);
      uvs.push(u, v);
      leafData.push(0.0, 0.16 + radialNorm * 0.84);
    }
  }

  const rayStride = rayCount + 1;
  // Inner triangle fan from hubVertIdx to first ring (CCW looking from +Y adaxial top)
  for (let ia = 0; ia < rayCount; ia++) {
    const r0 = ringStartIdx + ia;
    const r1 = r0 + 1;
    indices.push(hubVertIdx, r1, r0);
  }
  // Outer radial quad rings
  for (let ir = 0; ir < ringCount - 1; ir++) {
    for (let ia = 0; ia < rayCount; ia++) {
      const a = ringStartIdx + ir * rayStride + ia;
      const b = a + 1;
      const c = a + rayStride;
      const d = c + 1;
      indices.push(a, b, c);
      indices.push(b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('aLeafData', new THREE.Float32BufferAttribute(leafData, 2));
  geo.setIndex(indices);
  return geo;
}

export function createBonsaiTreeSystem(
  scene: THREE.Scene,
  soilCenterY: number,
  tableTopY: number,
): BonsaiTreeSystem {
  const group = new THREE.Group();
  scene.add(group);

  const hitGroup = new THREE.Group();
  group.add(hitGroup);

  const woodGroup = new THREE.Group();
  group.add(woodGroup);

  const scarGroup = new THREE.Group();
  group.add(scarGroup);

  const budGroup = new THREE.Group();
  group.add(budGroup);

  const clippingGroup = new THREE.Group();
  group.add(clippingGroup);

  const highlightGroup = new THREE.Group();
  group.add(highlightGroup);

  // Shared animation uniforms across bark, winter buds, leaves, and leaf shadow-depth pass
  const sharedWindUniforms = {
    uTime: { value: 0.0 },
    uWindStrength: { value: 0.0045 },
  };

  // --- AAA Multi-Layered Japanese Maple (Acer palmatum) Bark Material ---
  // Transitions authentically from lacquered coral-crimson / olive-russet 1st-year twigs (with opposite nodal rings!)
  // to silvery-taupe furrowed mature bark with height-lerp creeping root moss & pale Kyoto lichen!
  const barkTex = createMapleBarkTextures();
  const barkUniforms = {
    uWetness: { value: 0.0 },
    uFrost: { value: 0.0 },
    uTime: sharedWindUniforms.uTime,
    uWindStrength: sharedWindUniforms.uWindStrength,
  };

  const barkMat = new THREE.MeshStandardMaterial({
    map: barkTex.map,
    normalMap: barkTex.normalMap,
    normalScale: new THREE.Vector2(1.38, 1.38),
    roughnessMap: barkTex.roughnessMap,
    roughness: 0.90,
    metalness: 0.02,
  });

  barkMat.onBeforeCompile = (shader) => {
    shader.uniforms.uWetness = barkUniforms.uWetness;
    shader.uniforms.uFrost = barkUniforms.uFrost;
    shader.uniforms.uTime = barkUniforms.uTime;
    shader.uniforms.uWindStrength = barkUniforms.uWindStrength;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec4 aBarkData;
        attribute float aWindFlex;
        uniform float uTime;
        uniform float uWindStrength;
        varying vec4 vBarkData;
        varying vec3 vBarkWorldNormal;
        varying vec3 vBarkWorldPos;
        ${SHARED_TWIG_WIND_GLSL}`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vBarkData = aBarkData;
        vec3 rawWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
        transformed += computeTwigWind( rawWorldPos, aWindFlex, uTime, uWindStrength );
        vBarkWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
        vBarkWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWetness;
        uniform float uFrost;
        varying vec4 vBarkData;
        varying vec3 vBarkWorldNormal;
        varying vec3 vBarkWorldPos;`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        // Smooth young coral-barked Acer palmatum shoots have taut smooth epidermis; mature trunk has deep bark fissures!
        normal = normalize( mix( nonPerturbedNormal, normal, 0.24 + 0.76 * vBarkData.z ) );`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec4 macroBark = texture2D( map, vMapUv );
          vec4 microBark = texture2D( map, vMapUv * 2.75 + vec2(0.37, 0.19) );
          vec3 matureBark = macroBark.rgb * (0.80 + microBark.rgb * 0.42);

          float barkHeight = dot(macroBark.rgb, vec3(0.299, 0.587, 0.114));
          float cavityDark = smoothstep(0.16, 0.58, barkHeight);
          matureBark *= mix(0.70, 1.06, cavityDark);

          // Authentic Acer palmatum twig-to-trunk maturation:
          // Young 1st/2nd-year shoots flush lacquered coral-burgundy on their UV-exposed upper half & warm olive-russet underneath!
          float maturity = vBarkData.z;
          float upFacing = clamp(vBarkWorldNormal.y, 0.0, 1.0);
          float sunSide = clamp(vBarkWorldNormal.y * 0.65 + 0.35, 0.0, 1.0);
          vec3 coralTwigTop = vec3(0.39, 0.13, 0.095);
          vec3 oliveTwigUnder = vec3(0.31, 0.32, 0.17);
          vec3 youngTwigCol = mix(oliveTwigUnder, coralTwigTop, smoothstep(0.22, 0.82, sunSide));
          // Subtle pale nodal ring scar where opposite petioles clasp the twig (encoded in vBarkData.w)
          float nodalRing = smoothstep(0.72, 0.98, vBarkData.w);
          youngTwigCol = mix(youngTwigCol, vec3(0.46, 0.34, 0.26), nodalRing * 0.42);
          // Smooth multi-year corking transition with subtle vertical striation ("snakebark" lenticel hints)
          vec3 midBark = matureBark * vec3(0.96, 0.92, 0.82) * 0.76 + youngTwigCol * 0.32;
          vec3 barkCol = maturity < 0.5
            ? mix(youngTwigCol * (0.88 + 0.24 * barkHeight), midBark, maturity * 2.0)
            : mix(midBark, matureBark, (maturity - 0.5) * 2.0);

          // Soft natural branch-collar junction occlusion (zero harsh black rings!)
          float junctionAO = vBarkData.x;
          barkCol *= mix(0.76, 1.0, junctionAO);

          // Height-lerp creeping velvet Kyoto moss + damp soil richness up the nebari root flare
          float rootProx = vBarkData.y;
          float crevice = 1.0 - smoothstep(0.12, 0.54, barkHeight);
          float mossMask = smoothstep(0.34, 0.86, rootProx * 1.05 + crevice * 0.40 + upFacing * 0.14) * smoothstep(0.2, 0.7, maturity);
          vec3 wetRootMoss = vec3(0.044, 0.092, 0.022);
          barkCol *= mix(1.0, 0.72, smoothstep(0.30, 1.0, rootProx));
          barkCol = mix(barkCol, wetRootMoss, mossMask * 0.56);

          // Delicate pale sage Kyoto lichen on mature upward-facing trunk & primary limbs
          float lichenNoise = fract(sin(dot(floor(vBarkWorldPos.xz * 95.0), vec2(12.9898, 78.233))) * 43758.5453);
          float lichenMask = smoothstep(0.55, 0.92, upFacing) * smoothstep(0.55, 1.0, maturity) * smoothstep(0.42, 0.75, barkHeight) * 0.16;
          barkCol = mix(barkCol, vec3(0.46, 0.52, 0.42), lichenMask * (0.6 + 0.4 * lichenNoise));

          // Portland rain wetness
          barkCol *= mix(1.0, 0.72, uWetness * (0.55 + 0.45 * upFacing));

          // Rare winter frost kiss
          barkCol = mix(barkCol, vec3(0.84, 0.89, 0.94), uFrost * smoothstep(0.5, 0.95, upFacing) * 0.30);

          diffuseColor.rgb *= barkCol;
        #endif`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // Smooth young coral shoots have a taut satin sheen (~0.52); mature bark is matte (~0.90); rain adds wet gloss
        float wetUp = clamp(vBarkWorldNormal.y * 0.6 + 0.4, 0.0, 1.0);
        roughnessFactor = mix(0.50, roughnessFactor, vBarkData.z);
        roughnessFactor = mix(roughnessFactor, 0.36, uWetness * wetUp * 0.78);`,
      );
  };

  const sapwoodMat = new THREE.MeshStandardMaterial({
    color: '#d8c39e',
    roughness: 0.84,
    metalness: 0.0,
  });

  // Paired ruby-crimson Acer palmatum winter/apical scale buds (synced with twig wind!)
  const budMat = new THREE.MeshStandardMaterial({
    color: '#7a1f1b',
    roughness: 0.46,
    metalness: 0.02,
  });
  budMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = sharedWindUniforms.uTime;
    shader.uniforms.uWindStrength = sharedWindUniforms.uWindStrength;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aBudFlex;
        attribute vec3 aBudAnchor;
        uniform float uTime;
        uniform float uWindStrength;
        ${SHARED_TWIG_WIND_GLSL}`,
      )
      .replace(
        '#include <project_vertex>',
        `vec4 mvPosition = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
        #endif
        vec4 budWorld = modelMatrix * mvPosition;
        budWorld.xyz += computeTwigWind( aBudAnchor, aBudFlex, uTime, uWindStrength );
        mvPosition = viewMatrix * budWorld;
        gl_Position = projectionMatrix * mvPosition;`,
      );
  };

  // --- SIGGRAPH Biophysical Dual-Sided Single-Leaf + 3D Crimson Petiole System ---
  const leafTex = createMapleLeafTextures();
  const maxLeafInstances = 4800;
  const leafGeo = createSculptedPalmateLeafGeometry();

  // Per-instance biophysical & aeroelastic attributes packed cleanly into 3 slots (total 12/16 WebGL2 MAX_VERTEX_ATTRIBS!)
  // Note: exact petiole world attachment anchor is instanceMatrix[3].xyz!
  const leafParamsArr = new Float32Array(maxLeafInstances * 4); // x=autumnMix, y=phase, z=springTint, w=canopyAO
  const leafWindSunArr = new Float32Array(maxLeafInstances * 2); // x=sunExposure, y=twigFlex
  const canopyNormalArr = new Float32Array(maxLeafInstances * 3);

  const leafParamsAttr = new THREE.InstancedBufferAttribute(leafParamsArr, 4);
  const leafWindSunAttr = new THREE.InstancedBufferAttribute(leafWindSunArr, 2);
  const canopyNormalAttr = new THREE.InstancedBufferAttribute(canopyNormalArr, 3);

  leafGeo.setAttribute('aLeafParams', leafParamsAttr);
  leafGeo.setAttribute('aLeafWindSun', leafWindSunAttr);
  leafGeo.setAttribute('aCanopyNormal', canopyNormalAttr);

  const leafUniforms = {
    uTime: sharedWindUniforms.uTime,
    uWindStrength: sharedWindUniforms.uWindStrength,
    uAutumnMap: { value: leafTex.autumnMap },
    uTransMap: { value: leafTex.transMap },
    uSunDir: { value: new THREE.Vector3(0.5, 0.7, 0.5).normalize() },
    uSunColor: { value: new THREE.Color('#fff4dd') },
    uWetness: { value: 0.0 },
  };

  // Shared local- + world-space leaf deformation snippet (used identically in color pass AND shadow depth pass!)
  const LEAF_DEFORM_VERTEX_GLSL = /* glsl */ `
    float instAutumn = aLeafParams.x;
    float instPhase = aLeafParams.y;
    // 1. Subtle autumn senescence inward margin curl around the palmate hub
    float curlAmt = instAutumn * instAutumn * 0.0028 * max(0.0, aLeafData.y - 0.22);
    transformed.y += curlAmt;

    // 2. Local petiole torsion & gentle pitch nod around attachment origin (0,0,0) + high-frequency 7-lobe blade flutter
    float gustLocal = 0.70 + 0.30 * sin(uTime * 0.55 + instPhase * 0.35);
    float nodAngle = sin(uTime * 2.15 + instPhase) * uWindStrength * 9.5 * gustLocal;
    float twistAngle = cos(uTime * 2.85 + instPhase * 1.31) * uWindStrength * 11.0 * gustLocal * aLeafData.y;
    // Apply pitch nod around X through origin (0,0,0) so petiole base NEVER moves from (0,0,0)!
    float cn = cos(nodAngle);
    float sn = sin(nodAngle);
    vec3 pNod = vec3(transformed.x, transformed.y * cn - transformed.z * sn, transformed.y * sn + transformed.z * cn);
    // Apply torsional roll around Z (petiole axis)
    float ct = cos(twistAngle);
    float st = sin(twistAngle);
    transformed = vec3(pNod.x * ct - pNod.y * st, pNod.x * st + pNod.y * ct, pNod.z);
    // High-frequency acuminate lobe-tip flutter
    float tipMask = smoothstep(0.25, 1.0, aLeafData.y);
    transformed.y += sin(uTime * 4.6 + instPhase * 1.9 + uv.x * 7.0) * uWindStrength * 0.42 * tipMask * gustLocal;
  `;

  const leafMat = new THREE.MeshStandardMaterial({
    map: leafTex.greenMap,
    normalMap: leafTex.normalMap,
    normalScale: new THREE.Vector2(0.92, 0.92),
    alphaTest: 0.42,
    side: THREE.DoubleSide,
    roughness: 0.54,
    metalness: 0.0,
    envMapIntensity: 0.40,
  });

  leafMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = leafUniforms.uTime;
    shader.uniforms.uWindStrength = leafUniforms.uWindStrength;
    shader.uniforms.uAutumnMap = leafUniforms.uAutumnMap;
    shader.uniforms.uTransMap = leafUniforms.uTransMap;
    shader.uniforms.uSunDir = leafUniforms.uSunDir;
    shader.uniforms.uSunColor = leafUniforms.uSunColor;
    shader.uniforms.uWetness = leafUniforms.uWetness;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec2 aLeafData;
        attribute vec4 aLeafParams;
        attribute vec2 aLeafWindSun;
        attribute vec3 aCanopyNormal;
        uniform float uTime;
        uniform float uWindStrength;
        varying vec2 vLeafData;
        varying float vAutumnMix;
        varying float vSpringTint;
        varying float vCanopyAO;
        varying float vSunExposure;
        varying float vPhase;
        varying vec3 vCanopyViewNormal;
        varying vec3 vLeafWorldPos;
        ${SHARED_TWIG_WIND_GLSL}`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vLeafData = aLeafData;
        vAutumnMix = aLeafParams.x;
        vPhase = aLeafParams.y;
        vSpringTint = aLeafParams.z;
        vCanopyAO = aLeafParams.w;
        vSunExposure = aLeafWindSun.x;
        vCanopyViewNormal = normalize( ( viewMatrix * vec4( aCanopyNormal, 0.0 ) ).xyz );
        ${LEAF_DEFORM_VERTEX_GLSL}`,
      )
      .replace(
        '#include <project_vertex>',
        `vec4 mvPosition = vec4( transformed, 1.0 );
        vec3 instAnchorWorld = vec3( 0.0 );
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
          instAnchorWorld = ( modelMatrix * vec4( instanceMatrix[3].xyz, 1.0 ) ).xyz;
        #endif
        vec4 worldPos4 = modelMatrix * mvPosition;
        // Phase-locked parent twig wind displacement evaluated at exact petiole attachment anchor!
        worldPos4.xyz += computeTwigWind( instAnchorWorld, aLeafWindSun.y, uTime, uWindStrength );
        vLeafWorldPos = worldPos4.xyz;
        mvPosition = viewMatrix * worldPos4;
        gl_Position = projectionMatrix * mvPosition;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform sampler2D uAutumnMap;
        uniform sampler2D uTransMap;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform float uWetness;
        varying vec2 vLeafData;
        varying float vAutumnMix;
        varying float vSpringTint;
        varying float vCanopyAO;
        varying float vSunExposure;
        varying float vPhase;
        varying vec3 vCanopyViewNormal;
        varying vec3 vLeafWorldPos;

        // Cellular hash for hydrophobic rain/watering micro-dew beads on upper leaf cuticle
        float leafHash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }`,
      )
      .replace(
        '#include <map_fragment>',
        `float veinDensity = 0.0;
        float marginTipField = 0.0;
        float cuticleVar = 0.5;
        float dewGlint = 0.0;
        #ifdef USE_MAP
          if (vLeafData.x > 0.15) {
            // --- 3D Tapered Crimson Acer palmatum Petiole (Leaf Stalk) ---
            vec3 petioleRuby = mix(vec3(0.28, 0.075, 0.055), vec3(0.52, 0.11, 0.08), smoothstep(0.2, 0.9, vSunExposure));
            petioleRuby = mix(petioleRuby, vec3(0.42, 0.06, 0.045), vAutumnMix * 0.6);
            // Subtle olive-green transition right at the swollen twig pulvinus collar in spring/summer
            petioleRuby = mix(petioleRuby, vec3(0.28, 0.30, 0.14), smoothstep(0.75, 1.0, vLeafData.x) * (1.0 - vAutumnMix) * 0.45);
            diffuseColor = vec4(petioleRuby, 1.0);
            veinDensity = 0.72;
          } else {
            // --- Biophysical PROSPECT-Inspired 7-Lobed Palmate Lamina ---
            vec4 greenTexel = texture2D( map, vMapUv );
            vec4 autumnTexel = texture2D( uAutumnMap, vMapUv );
            vec3 opt = texture2D( uTransMap, vMapUv ).rgb;
            veinDensity = opt.r;
            marginTipField = opt.g;
            cuticleVar = opt.b;

            // Rich deep Kyoto summer emerald chlorophyll (prevents washed-out pastel green under bright sky IBL)
            vec3 richSummerGreen = pow(max(greenTexel.rgb, vec3(0.001)), vec3(1.16, 1.06, 1.22)) * vec3(0.86, 0.96, 0.78);

            // 1. Two-Stage Spatial Biophysical Autumn Senescence (Chlorophyll -> Carotenoid Gold -> Anthocyanin Crimson!)
            // Eliminates muddy brown RGB mid-blends: outer lobe tips & serrated margins turn vibrant saffron-gold first,
            // then blaze into Kyoto momiji scarlet-crimson on sun-exposed crown pads!
            float spatialDelay = (1.0 - marginTipField) * 0.34 + veinDensity * 0.14;
            float localAutumn = clamp(vAutumnMix * 1.46 - spatialDelay, 0.0, 1.0);

            // Linear-space calibrated jewel-toned Carotenoid Saffron-Gold & Kyoto Momiji Anthocyanin Ruby-Crimson!
            vec3 stageGold = vec3(
              autumnTexel.r * 0.92,
              max(autumnTexel.g * 0.68, autumnTexel.r * 0.24),
              autumnTexel.b * 0.06
            );
            vec3 stageCrimson = vec3(
              autumnTexel.r * 0.86,
              autumnTexel.g * 0.11,
              autumnTexel.b * 0.07
            );
            // Sun-drenched outer crown blazes deep Kyoto momiji scarlet-vermilion; shaded inner leaves glow rich golden-amber!
            vec3 peakMomiji = mix(stageGold, stageCrimson, smoothstep(0.12, 0.64, vSunExposure));

            vec3 laminaCol;
            if (localAutumn < 0.46) {
              laminaCol = mix(richSummerGreen, stageGold, smoothstep(0.0, 0.46, localAutumn));
            } else {
              laminaCol = mix(stageGold, peakMomiji, smoothstep(0.46, 1.0, localAutumn));
            }

            // 2. Spring Shinryoku / Deshojo Flush: tender luminous chartreuse-lime + delicate coral-red margin & tooth blush!
            if (vSpringTint > 0.001) {
              vec3 springChartreuse = greenTexel.rgb * vec3(1.24, 1.26, 0.72);
              vec3 coralMargin = vec3(0.68, 0.19, 0.11);
              float blushMask = smoothstep(0.46, 0.96, marginTipField) * (1.0 - veinDensity * 0.65);
              vec3 springLeaf = mix(springChartreuse, coralMargin, blushMask * 0.56 * vSpringTint);
              laminaCol = mix(laminaCol, springLeaf, vSpringTint);
            }

            // 3. Adaxial (waxy upper cuticle) vs. Abaxial (matte glaucous underside) botanical differentiation!
            if (!gl_FrontFacing) {
              vec3 glaucousUnder = mix(laminaCol, vec3(dot(laminaCol, vec3(0.3, 0.58, 0.12))) + vec3(0.05, 0.07, 0.05), 0.34);
              // Protruding underside veins appear crisply lighter
              glaucousUnder = mix(glaucousUnder, glaucousUnder * 1.22 + vec3(0.03), veinDensity * 0.55);
              laminaCol = glaucousUnder;
            }

            // 4. Rich colored interior canopy Ambient Occlusion (deep jade/burgundy core, luminous outer crown)
            vec3 aoCoreColor = mix(vec3(0.40, 0.52, 0.32), vec3(0.48, 0.15, 0.10), localAutumn);
            vec3 canopyAOCol = mix(aoCoreColor, vec3(1.05), smoothstep(0.34, 1.0, vCanopyAO));
            laminaCol *= canopyAOCol;

            // 5. Hydrophobic Rain / Watering Micro-Dew Beads on Adaxial Surface
            if (uWetness > 0.04 && gl_FrontFacing) {
              vec2 dewGrid = vMapUv * 34.0 + vec2(vPhase * 3.7, vPhase * 2.1);
              vec2 cellId = floor(dewGrid);
              vec2 cellUv = fract(dewGrid) - 0.5;
              float rnd = leafHash21(cellId);
              if (rnd > 1.0 - uWetness * 0.42) {
                vec2 jitterOff = (vec2(rnd, fract(rnd * 17.3)) - 0.5) * 0.42;
                float dist = length(cellUv - jitterOff);
                float dropR = 0.14 + fract(rnd * 31.7) * 0.11;
                dewGlint = smoothstep(dropR, dropR * 0.25, dist);
              }
            }

            diffuseColor = vec4(laminaCol, greenTexel.a);
          }
        #endif`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        if (vLeafData.x <= 0.15) {
          // Invert fine venation relief on abaxial underside so vascular ribs physically protrude!
          if (!gl_FrontFacing) {
            normal = normalize( mix( nonPerturbedNormal, 2.0 * nonPerturbedNormal - normal, 1.15 ) );
          }
          // Subtle 24% volumetric crown-pad normal blend keeps cloud pads cohesive WITHOUT washing out 3D lobe pleats & veins!
          vec3 crownN = gl_FrontFacing ? vCanopyViewNormal : -vCanopyViewNormal;
          normal = normalize( mix( normal, normalize( crownN ), 0.24 ) );
        }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        if (vLeafData.x > 0.15) {
          // Smooth lacquered crimson petiole
          roughnessFactor = mix(0.42, 0.22, uWetness);
        } else if (gl_FrontFacing) {
          // Satin adaxial epicuticular sheen (prevents overcast sky washout while keeping micro-dew beads glassy!)
          float baseR = 0.54 + (cuticleVar - 0.5) * 0.10 + veinDensity * 0.10;
          roughnessFactor = mix(baseR, 0.36, uWetness * 0.72);
          roughnessFactor = mix(roughnessFactor, 0.05, dewGlint);
        } else {
          // Matte micro-papillose abaxial underside
          roughnessFactor = mix(0.72, 0.48, uWetness * 0.6);
        }`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        // SIGGRAPH Thin-Slab Subsurface Transmission with Vascular Vein Shadowing:
        // Thin inter-veinal mesophyll glows like stained glass when backlit, while thick vascular veins remain dark & crisp!
        vec3 leafViewDir = normalize(cameraPosition - vLeafWorldPos);
        vec3 sunDirN = normalize(uSunDir);
        vec3 sunViewDir = normalize((viewMatrix * vec4(sunDirN, 0.0)).xyz);
        float forwardScatter = pow(clamp(dot(leafViewDir, -sunDirN), 0.0, 1.0), 2.5);
        float diffuseTransmit = clamp(dot(normal, -sunViewDir), 0.0, 1.0) * 0.45 + 0.15;
        float vascularBlock = 1.0 - veinDensity * 0.78;
        float sssMask = vascularBlock * (0.38 + 0.62 * vCanopyAO) * (vLeafData.x > 0.15 ? 0.35 : 1.0);
        vec3 sssTint = mix(vec3(0.56, 0.88, 0.14), vec3(1.05, 0.36, 0.06), vAutumnMix);
        reflectedLight.directDiffuse += diffuseColor.rgb * sssTint * uSunColor * (diffuseTransmit * 0.28 + forwardScatter * 0.82) * sssMask;`,
      );
  };

  // Wind-Synced Alpha-Tested Custom Depth Material so 7-lobed maple leaves & 3D petioles cast razor-sharp fluttering shadows!
  const leafDepthMat = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    map: leafTex.greenMap,
    alphaTest: 0.42,
    side: THREE.DoubleSide,
  });
  leafDepthMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = leafUniforms.uTime;
    shader.uniforms.uWindStrength = leafUniforms.uWindStrength;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec2 aLeafData;
        attribute vec4 aLeafParams;
        attribute vec2 aLeafWindSun;
        uniform float uTime;
        uniform float uWindStrength;
        varying float vDepthPetiole;
        ${SHARED_TWIG_WIND_GLSL}`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vDepthPetiole = aLeafData.x;
        ${LEAF_DEFORM_VERTEX_GLSL}`,
      )
      .replace(
        '#include <project_vertex>',
        `vec4 mvPosition = vec4( transformed, 1.0 );
        vec3 instAnchorWorld = vec3( 0.0 );
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
          instAnchorWorld = ( modelMatrix * vec4( instanceMatrix[3].xyz, 1.0 ) ).xyz;
        #endif
        vec4 worldPos4 = modelMatrix * mvPosition;
        worldPos4.xyz += computeTwigWind( instAnchorWorld, aLeafWindSun.y, uTime, uWindStrength );
        mvPosition = viewMatrix * worldPos4;
        gl_Position = projectionMatrix * mvPosition;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying float vDepthPetiole;`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          if (vDepthPetiole > 0.15) {
            diffuseColor.a = 1.0;
          } else {
            diffuseColor *= texture2D( map, vMapUv );
          }
        #endif`,
      );
  };

  const leafMesh = new THREE.InstancedMesh(leafGeo, leafMat, maxLeafInstances);
  leafMesh.customDepthMaterial = leafDepthMat;
  leafMesh.castShadow = true;
  leafMesh.receiveShadow = true;
  leafMesh.frustumCulled = false;
  leafMesh.userData.skipAO = true;
  group.add(leafMesh);

  // Opposite-decussate botanical leaf anchor descriptors
  interface LeafSlot {
    nodeId: number;
    /** Exact attachment position on the twig surface (world/group space) */
    anchorPos: THREE.Vector3;
    /** Phototropically oriented quaternion (+Z along petiole/midrib, +Y adaxial upper face) */
    orientation: THREE.Quaternion;
    baseScale: number;
    sunExposure: number;
    canopyAO: number;
    canopyNormal: THREE.Vector3;
    twigFlex: number;
    seed: number;
    colorJitter: THREE.Color;
  }
  let leafSlots: LeafSlot[] = [];

  // Shared state caches
  const transforms = new Map<number, NodeWorldTransform>();
  let nodeMap = new Map<number, TreeNodeData>();
  const childrenMap = new Map<number, TreeNodeData[]>();
  const hitMeshes = new Map<number, THREE.Mesh>();
  const clippings: FallingClipping[] = [];

  const hitMat = new THREE.MeshBasicMaterial({ visible: false });
  const highlightMat = new THREE.MeshBasicMaterial({
    color: '#e68c4c',
    transparent: true,
    opacity: 0.32,
    depthTest: true,
    depthWrite: false,
  });
  let highlightMesh: THREE.Mesh | null = null;
  let lastLeafFallCheck = 0;
  // Framerate- and speed-independent biological growth accumulators
  let accumLenDelta = 0;
  let accumRadDelta = 0;
  let accumSproutDays = 0;
  let sproutTickCounter = 0;

  function getNodeById(id: number): TreeNodeData | undefined {
    return nodeMap.get(id);
  }

  function getDescendantIds(rootId: number): number[] {
    const out: number[] = [];
    const stack = [rootId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      out.push(cur);
      const kids = childrenMap.get(cur);
      if (kids) {
        for (const k of kids) stack.push(k.id);
      }
    }
    return out;
  }

  /** Helper to interpolate smoothly along a polyline of curve points */
  function samplePolyline(pts: THREE.Vector3[], t: number, outPos?: THREE.Vector3): THREE.Vector3 {
    const target = outPos ?? new THREE.Vector3();
    if (pts.length === 0) return target.set(0, 0, 0);
    if (pts.length === 1) return target.copy(pts[0]);
    const clamped = Math.max(0, Math.min(1, t));
    const fIdx = clamped * (pts.length - 1);
    const i0 = Math.floor(fIdx);
    const i1 = Math.min(pts.length - 1, i0 + 1);
    return target.copy(pts[i0]).lerp(pts[i1], fIdx - i0);
  }

  function samplePolylineTangent(pts: THREE.Vector3[], t: number): THREE.Vector3 {
    if (pts.length < 2) return new THREE.Vector3(0, 1, 0);
    const clamped = Math.max(0, Math.min(1, t));
    const fIdx = clamped * (pts.length - 1);
    const i0 = Math.min(pts.length - 2, Math.floor(fIdx));
    return pts[i0 + 1].clone().sub(pts[i0]).normalize();
  }

  /** Computes exact world transforms, smooth Bezier curves, and physical aeroelastic wind flexibility for all tree nodes */
  function computeTransforms(state: BonsaiSaveState) {
    transforms.clear();
    nodeMap.clear();
    childrenMap.clear();

    for (const n of state.nodes) {
      nodeMap.set(n.id, n);
      if (n.parentId !== null) {
        let list = childrenMap.get(n.parentId);
        if (!list) {
          list = [];
          childrenMap.set(n.parentId, list);
        }
        list.push(n);
      }
    }

    const roots = state.nodes.filter((n) => n.parentId === null);
    const queue: TreeNodeData[] = [...roots];
    const up = new THREE.Vector3(0, 1, 0);

    while (queue.length > 0) {
      const node = queue.shift()!;
      let startPos: THREE.Vector3;
      let parentQuat: THREE.Quaternion;
      let startWindFlex = 0;

      if (node.parentId === null) {
        startPos = new THREE.Vector3(0, soilCenterY - 0.020, 0);
        parentQuat = new THREE.Quaternion();
        startWindFlex = 0;
      } else {
        const pt = transforms.get(node.parentId);
        if (!pt) continue;
        startPos = samplePolyline(pt.curvePoints, node.attachT);
        parentQuat = pt.worldQuat.clone();
        startWindFlex = pt.startWindFlex + (pt.endWindFlex - pt.startWindFlex) * Math.min(1, node.attachT);
      }

      const localQuat = toQuat(node.baseQuat).multiply(toQuat(node.wireBendQuat));
      const worldQuat = parentQuat.clone().multiply(localQuat).normalize();

      const dir = up.clone().applyQuaternion(worldQuat).normalize();
      const parentDir = up.clone().applyQuaternion(parentQuat).normalize();
      const endPos = startPos.clone().addScaledVector(dir, node.length);

      // Organic cambium saddle emergence: lateral limbs sweep smoothly out of parent limb into horizontal bonsai arch
      const bendBlend = node.isRoot ? 0.2 : node.attachT > 0.88 ? 0.50 : 0.28;
      const startTangent = parentDir.clone().lerp(dir, 1 - bendBlend).normalize();
      const c1 = startPos.clone().addScaledVector(startTangent, node.length * 0.42);
      const c2 = endPos.clone().addScaledVector(dir, -node.length * 0.38);

      const curve = new THREE.CubicBezierCurve3(startPos, c1, c2, endPos);
      const curvePoints = curve.getPoints(6);

      // Botanical tip taper: unpruned terminal shoots taper to a delicate 0.55mm maple shoot tip!
      const kids = (childrenMap.get(node.id) ?? []).filter((k) => !k.isRoot);
      let tipRadius: number;
      if (node.isRoot) {
        tipRadius = node.radius * 0.26;
      } else if (kids.length > 0) {
        const maxChildRad = Math.max(...kids.map((k) => k.radius));
        tipRadius = Math.max(node.radius * 0.58, Math.min(node.radius * 0.94, maxChildRad * 1.04));
      } else if (node.pruned) {
        tipRadius = node.radius * 0.82;
      } else {
        tipRadius = Math.max(0.00052, Math.min(0.00105, node.radius * (node.order === 0 ? 0.65 : 0.46)));
      }

      // Physical aeroelastic flexibility: trunk, roots, thick limbs, and ANY copper-wired segment add 0 flex
      // so copper wire coils remain 100% flush while slender unwired distal twigs gently nod in gusts!
      let flexGain = 0;
      if (!node.isRoot && node.order >= 1 && !node.wire && node.radius < 0.0034) {
        const thinness = Math.max(0, 1 - node.radius / 0.0034);
        flexGain = thinness * thinness * (node.length / 0.032) * 0.46;
      }
      const endWindFlex = Math.min(1.35, startWindFlex + flexGain);

      transforms.set(node.id, {
        id: node.id,
        startPos,
        endPos,
        midPos: curvePoints[3].clone(),
        worldQuat,
        parentWorldQuat: parentQuat,
        baseRadius: node.radius,
        tipRadius,
        curvePoints,
        startWindFlex,
        endWindFlex,
      });

      const allKids = childrenMap.get(node.id);
      if (allKids) {
        for (const k of allKids) queue.push(k);
      }
    }
  }

  /**
   * Builds a 100% seamless continuous spline tube along an entire branch chain from collar to terminal twig tip,
   * using parallel-transport (Bishop) frames, smooth cambium saddle collars, opposite-decussate nodal swellings,
   * and continuous aeroelastic wind flexibility!
   */
  function buildChainGeometry(
    chain: TreeNodeData[],
    radialSegs: number,
  ): THREE.BufferGeometry {
    const firstNode = chain[0];
    const isMainTrunk = firstNode.parentId === null;
    const isRoot = Boolean(firstNode.isRoot);

    const knots: THREE.Vector3[] = [];
    const knotRadii: number[] = [];
    const knotFlex: number[] = [];
    const knotAgeDays: number[] = [];

    const firstTf = transforms.get(firstNode.id)!;
    if (isMainTrunk) {
      knots.push(new THREE.Vector3(0, soilCenterY - 0.056, 0));
      knotRadii.push(firstTf.baseRadius * 1.38);
      knotFlex.push(0);
      knotAgeDays.push(firstNode.ageDays + 60);

      knots.push(new THREE.Vector3(0, soilCenterY - 0.016, 0));
      knotRadii.push(firstTf.baseRadius * 1.24);
      knotFlex.push(0);
      knotAgeDays.push(firstNode.ageDays + 30);
    } else if (!isRoot) {
      // Embed lateral branch root slightly inside parent centerline so cambium saddle collar welds seamlessly with zero gap!
      const parentTf = firstNode.parentId !== null ? transforms.get(firstNode.parentId) : undefined;
      const embedDepth = parentTf ? Math.min(parentTf.baseRadius * 0.36, firstTf.baseRadius * 0.85) : 0;
      const outDir = firstTf.endPos.clone().sub(firstTf.startPos).normalize();
      knots.push(firstTf.startPos.clone().addScaledVector(outDir, -embedDepth));
      knotRadii.push(firstTf.baseRadius);
      knotFlex.push(firstTf.startWindFlex);
      knotAgeDays.push(firstNode.ageDays);
    }

    for (let ci = 0; ci < chain.length; ci++) {
      const node = chain[ci];
      const tf = transforms.get(node.id)!;
      if (isRoot) {
        const horiz = new THREE.Vector3(tf.endPos.x - tf.startPos.x, 0, tf.endPos.z - tf.startPos.z);
        if (horiz.lengthSq() < 1e-6) horiz.set(1, 0, 0);
        horiz.normalize();
        const rootLen = Math.max(0.038, node.length);

        const p0 = new THREE.Vector3(tf.startPos.x, soilCenterY + 0.004, tf.startPos.z);
        const p1 = p0.clone().addScaledVector(horiz, rootLen * 0.36);
        p1.y = soilCenterY - 0.003;
        const p2 = p0.clone().addScaledVector(horiz, rootLen * 0.74);
        p2.y = soilCenterY - 0.018;
        const p3 = p0.clone().addScaledVector(horiz, rootLen * 1.04);
        p3.y = soilCenterY - 0.038;

        knots.push(p0, p1, p2, p3);
        knotRadii.push(
          tf.baseRadius * 1.08,
          tf.baseRadius * 0.74,
          tf.baseRadius * 0.44,
          tf.baseRadius * 0.18,
        );
        knotFlex.push(0, 0, 0, 0);
        knotAgeDays.push(node.ageDays, node.ageDays, node.ageDays, node.ageDays);
      } else {
        knots.push(tf.endPos.clone());
        const nextNode = chain[ci + 1];
        const nextR = nextNode ? transforms.get(nextNode.id)!.baseRadius : tf.tipRadius;
        knotRadii.push(nextNode ? (tf.tipRadius + nextR) * 0.5 : tf.tipRadius);
        knotFlex.push(tf.endWindFlex);
        knotAgeDays.push(nextNode ? (node.ageDays + nextNode.ageDays) * 0.5 : Math.max(25, node.ageDays - 25));
      }
    }

    const curve = new THREE.CatmullRomCurve3(knots, false, 'centripetal', 0.5);
    const totalLen = Math.max(0.01, curve.getLength());
    const samplesPerSeg = isMainTrunk ? 10 : isRoot ? 8 : 8;
    const totalSteps = Math.max(8, chain.length * samplesPerSeg);

    // Write smoothed spline sub-curves & continuous flex back onto each node's transform so copper wire & petioles hug 100%!
    if (!isRoot) {
      const knotOffset = isMainTrunk ? 1 : 0;
      const segTotal = Math.max(1, knots.length - 1);
      for (let ci = 0; ci < chain.length; ci++) {
        const tf = transforms.get(chain[ci].id)!;
        const u0 = (ci + knotOffset) / segTotal;
        const u1 = (ci + 1 + knotOffset) / segTotal;
        const subPts: THREE.Vector3[] = [];
        for (let k = 0; k <= 6; k++) {
          subPts.push(curve.getPoint(u0 + (u1 - u0) * (k / 6)));
        }
        tf.curvePoints = subPts;
        tf.startPos.copy(subPts[0]);
        tf.midPos.copy(subPts[3]);
        tf.endPos.copy(subPts[6]);
        tf.baseRadius = knotRadii[ci + knotOffset];
        tf.tipRadius = knotRadii[ci + 1 + knotOffset];
        tf.startWindFlex = knotFlex[ci + knotOffset];
        tf.endWindFlex = knotFlex[ci + 1 + knotOffset];
      }
    }

    const points: THREE.Vector3[] = [];
    const tangents: THREE.Vector3[] = [];
    for (let i = 0; i <= totalSteps; i++) {
      const u = i / totalSteps;
      points.push(curve.getPoint(u));
      tangents.push(curve.getTangent(u).normalize());
    }

    const t0 = tangents[0];
    const refAxis = Math.abs(t0.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    let N = new THREE.Vector3().crossVectors(t0, refAxis).normalize();
    let B = new THREE.Vector3().crossVectors(t0, N).normalize();

    const positions: number[] = [];
    const uvs: number[] = [];
    const barkData: number[] = [];
    const windFlexData: number[] = [];
    const indices: number[] = [];

    let accumDist = 0;
    const seed = firstNode.seed;

    for (let i = 0; i <= totalSteps; i++) {
      const u = i / totalSteps;
      if (i > 0) {
        accumDist += points[i].distanceTo(points[i - 1]);
        const prevT = tangents[i - 1];
        const curT = tangents[i];
        const rotAxis = new THREE.Vector3().crossVectors(prevT, curT);
        const sinA = rotAxis.length();
        if (sinA > 1e-6) {
          const cosA = Math.max(-1, Math.min(1, prevT.dot(curT)));
          const q = new THREE.Quaternion().setFromAxisAngle(
            rotAxis.normalize(),
            Math.atan2(sinA, cosA),
          );
          N.applyQuaternion(q).normalize();
          B.crossVectors(curT, N).normalize();
        }
      }

      const fKnot = u * (knotRadii.length - 1);
      const k0 = Math.min(knotRadii.length - 1, Math.floor(fKnot));
      const k1 = Math.min(knotRadii.length - 1, k0 + 1);
      const frac = fKnot - k0;
      const smoothFrac = frac * frac * (3 - 2 * frac);

      let r = knotRadii[k0] * (1 - smoothFrac) + knotRadii[k1] * smoothFrac;
      const localFlex = knotFlex[k0] * (1 - frac) + knotFlex[k1] * frac;
      const localAge = knotAgeDays[k0] * (1 - frac) + knotAgeDays[k1] * frac;

      // Botanical bark maturity driven primarily by radial girth:
      // Fine shoots (< 2.6mm) retain smooth coral-crimson / russet-olive Acer palmatum epidermis;
      // thickening primary limbs & trunk (> 3.5mm) cork organically into silvery-taupe furrowed bark!
      const radMaturity = smoothstep(0.0012, 0.0052, r);
      const ageMaturity = smoothstep(90, 950, localAge);
      const maturity = isRoot
        ? Math.max(0.68, ageMaturity)
        : Math.max(0, Math.min(1, radMaturity * 0.80 + ageMaturity * 0.20 + (isMainTrunk ? 0.16 : -0.06)));

      // Sculptural root-flare nebari buttress OR organic elliptical cambium branch-collar flare at parent bark saddle!
      if (isMainTrunk && u < 0.28) {
        const flare = Math.pow(1 - u / 0.28, 2.0);
        r *= 1 + flare * 0.30;
      } else if (!isMainTrunk && !isRoot && accumDist < 0.012) {
        const collarT = 1 - accumDist / 0.012;
        r *= 1 + collarT * collarT * 0.34;
      }

      // Opposite-decussate nodal ring swelling on slender young Acer palmatum shoots (~every 18mm)
      let nodalWave = 0;
      if (!isMainTrunk && !isRoot && r < 0.0028) {
        const nodePulse = Math.pow(Math.max(0, Math.cos((accumDist / 0.0185) * Math.PI * 2)), 10);
        nodalWave = nodePulse * (1 - maturity * 0.75);
        r *= 1 + nodalWave * 0.13;
      }

      const center = points[i];
      const vCoord = accumDist / Math.max(0.030, knotRadii[0] * 4.8);

      const junctionAO = !isMainTrunk && !isRoot && accumDist < 0.010 ? 0.55 + (accumDist / 0.010) * 0.45 : 1.0;
      const heightAboveSoil = center.y - soilCenterY;
      const rootProx = Math.max(0, Math.min(1, 1 - (heightAboveSoil + 0.004) / 0.030));

      for (let j = 0; j <= radialSegs; j++) {
        const ju = j / radialSegs;
        const theta = ju * Math.PI * 2;
        const cos = Math.cos(theta);
        const sin = Math.sin(theta);

        let localR = r;
        if (isMainTrunk && u < 0.28) {
          const fluteStrength = (1 - u / 0.28) * 0.18;
          localR *= 1 + Math.sin(theta * 5 + 0.4) * fluteStrength;
        }
        const ridge1 = Math.sin(theta * 3 + accumDist * 28 + seed) * (0.010 + 0.022 * maturity);
        const ridge2 = Math.cos(theta * 7 - accumDist * 55 + seed * 1.7) * 0.014 * maturity;
        const ridge3 = Math.sin(theta * 11 + accumDist * 95 + seed * 2.3) * 0.008 * maturity;
        localR *= 1 + ridge1 + ridge2 + ridge3;

        positions.push(
          center.x + (N.x * cos + B.x * sin) * localR,
          center.y + (N.y * cos + B.y * sin) * localR,
          center.z + (N.z * cos + B.z * sin) * localR,
        );
        uvs.push(ju, vCoord);
        barkData.push(junctionAO, rootProx, maturity, nodalWave);
        windFlexData.push(localFlex);
      }
    }

    const stride = radialSegs + 1;
    for (let i = 0; i < totalSteps; i++) {
      for (let j = 0; j < radialSegs; j++) {
        const a = i * stride + j;
        const b = a + 1;
        const c = (i + 1) * stride + j;
        const d = c + 1;
        indices.push(a, b, c);
        indices.push(b, d, c);
      }
    }

    // Close bottom ring cleanly
    const botCenterIdx = positions.length / 3;
    const botPt = points[0];
    positions.push(botPt.x, botPt.y, botPt.z);
    uvs.push(0.5, 0.0);
    barkData.push(0.7, 1.0, 0.8, 0.0);
    windFlexData.push(knotFlex[0]);
    for (let j = 0; j < radialSegs; j++) {
      indices.push(j + 1, j, botCenterIdx);
    }

    // Close branch tip cleanly (gently rounded apex when unpruned)
    const capCenterIdx = positions.length / 3;
    const lastNode = chain[chain.length - 1];
    const tipOffset = lastNode.pruned ? 0.0 : knotRadii[knotRadii.length - 1] * 0.85;
    const tipPt = points[totalSteps].clone().addScaledVector(tangents[totalSteps], tipOffset);
    positions.push(tipPt.x, tipPt.y, tipPt.z);
    uvs.push(0.5, totalLen * 10);
    barkData.push(1.0, 0.0, 0.2, 0.0);
    windFlexData.push(knotFlex[knotFlex.length - 1]);
    const lastRingStart = totalSteps * stride;
    for (let j = 0; j < radialSegs; j++) {
      indices.push(lastRingStart + j, lastRingStart + j + 1, capCenterIdx);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute('aBarkData', new THREE.Float32BufferAttribute(barkData, 4));
    geo.setAttribute('aWindFlex', new THREE.Float32BufferAttribute(windFlexData, 1));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  function clearGroup(g: THREE.Group) {
    while (g.children.length > 0) {
      const child = g.children[0];
      g.remove(child);
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        if (
          child.material !== barkMat &&
          child.material !== hitMat &&
          child.material !== budMat &&
          child.material !== sapwoodMat
        ) {
          if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
          else child.material.dispose();
        }
      }
    }
  }

  /**
   * Computes a phototropically & plagiotropically balanced 3D orientation for a single maple leaf + petiole:
   * - +Z points outward along the petiole & central lobe direction
   * - +Y points skyward (with subtle outward shingle tilt so leaves fan into horizontal bonsai cloud pads!)
   */
  function buildLeafMosaicQuaternion(
    petioleDir: THREE.Vector3,
    outwardCrownDir: THREE.Vector3,
    rollJitter: number,
  ): THREE.Quaternion {
    const zAxis = petioleDir.clone().normalize();
    // Desired upper cuticle normal: mostly skyward (+Y) tilted ~22% outward toward sunlight so rain sheds & pads layer cleanly
    const desiredUp = new THREE.Vector3(
      outwardCrownDir.x * 0.24,
      0.96,
      outwardCrownDir.z * 0.24,
    ).normalize();

    let xAxis = new THREE.Vector3().crossVectors(desiredUp, zAxis);
    if (xAxis.lengthSq() < 1e-5) {
      xAxis.set(1, 0, 0).cross(zAxis);
    }
    xAxis.normalize();
    const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis).normalize();

    const basis = new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis);
    const q = new THREE.Quaternion().setFromRotationMatrix(basis);
    if (Math.abs(rollJitter) > 1e-4) {
      q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), rollJitter));
    }
    return q.normalize();
  }

  /** Rebuilds complete 3D wood skeleton, cut scars, paired ruby winter buds, hit proxies, and opposite-decussate 3D leaves */
  function rebuildGeometry(state: BonsaiSaveState, seasonInfo: SeasonInfo) {
    accumLenDelta = 0;
    accumRadDelta = 0;
    computeTransforms(state);

    clearGroup(woodGroup);
    clearGroup(scarGroup);
    clearGroup(budGroup);
    clearGroup(hitGroup);
    hitMeshes.clear();

    const allPos: number[] = [];
    const allNorm: number[] = [];
    const allUv: number[] = [];
    const allBarkData: number[] = [];
    const allWindFlex: number[] = [];
    const allIdx: number[] = [];
    let vertBase = 0;

    // Partition tree into continuous chains: allow terminal continuation child (attachT >= 0.88) across order -> order+1
    // so every primary limb flows seamlessly all the way to its finest coral-barked terminal shoot tip!
    const continuedBy = new Map<number, number>();
    const isContinuation = new Set<number>();
    for (const node of state.nodes) {
      if (node.isRoot) continue;
      const kids = (childrenMap.get(node.id) ?? []).filter(
        (k) =>
          !k.isRoot &&
          k.attachT >= 0.88 &&
          (node.order === 0 ? k.order === 0 : k.order <= node.order + 1),
      );
      if (kids.length > 0) {
        // Prefer same-order continuation first, then thickest terminal child
        kids.sort((a, b) => {
          if ((a.order === node.order) !== (b.order === node.order)) {
            return a.order === node.order ? -1 : 1;
          }
          return b.radius - a.radius;
        });
        continuedBy.set(node.id, kids[0].id);
        isContinuation.add(kids[0].id);
      }
    }

    const chainStarts = state.nodes
      .filter((n) => !isContinuation.has(n.id) && transforms.has(n.id))
      .sort((a, b) => (a.isRoot ? 99 : a.order) - (b.isRoot ? 99 : b.order));

    for (const node of chainStarts) {
      if (node.parentId !== null) {
        const parentTf = transforms.get(node.parentId);
        const selfTf = transforms.get(node.id);
        if (parentTf && selfTf && parentTf.curvePoints.length >= 2) {
          const snappedStart = samplePolyline(parentTf.curvePoints, node.attachT);
          const delta = snappedStart.clone().sub(selfTf.startPos);
          if (delta.lengthSq() > 1e-9) {
            const shiftIds = getDescendantIds(node.id);
            for (const sid of shiftIds) {
              const stf = transforms.get(sid);
              if (!stf) continue;
              stf.startPos.add(delta);
              stf.midPos.add(delta);
              stf.endPos.add(delta);
              for (const cp of stf.curvePoints) cp.add(delta);
            }
          }
        }
      }

      const chain: TreeNodeData[] = [node];
      let cur = node;
      while (continuedBy.has(cur.id)) {
        const nextId = continuedBy.get(cur.id)!;
        const nextNode = nodeMap.get(nextId);
        if (!nextNode || !transforms.has(nextId)) break;
        chain.push(nextNode);
        cur = nextNode;
      }

      const radSegs = node.order === 0 ? 22 : node.isRoot ? 12 : node.order === 1 ? 14 : 10;
      const chainGeo = buildChainGeometry(chain, radSegs);

      const p = chainGeo.attributes.position;
      const n = chainGeo.attributes.normal;
      const uv = chainGeo.attributes.uv;
      const bd = chainGeo.attributes.aBarkData;
      const wf = chainGeo.attributes.aWindFlex;
      const idx = chainGeo.index!;

      for (let i = 0; i < p.count; i++) {
        allPos.push(p.getX(i), p.getY(i), p.getZ(i));
        allNorm.push(n.getX(i), n.getY(i), n.getZ(i));
        allUv.push(uv.getX(i), uv.getY(i));
        allBarkData.push(bd.getX(i), bd.getY(i), bd.getZ(i), bd.getW(i));
        allWindFlex.push(wf.getX(i));
      }
      for (let i = 0; i < idx.count; i++) {
        allIdx.push(idx.getX(i) + vertBase);
      }
      vertBase += p.count;
      chainGeo.dispose();
    }

    // Instanced paired ruby-crimson Acer palmatum terminal buds (synced with twig wind!)
    interface BudPlacement {
      pos: THREE.Vector3;
      quat: THREE.Quaternion;
      scale: number;
      flex: number;
      anchor: THREE.Vector3;
    }
    const budPlacements: BudPlacement[] = [];

    for (const node of state.nodes) {
      const tf = transforms.get(node.id);
      if (!tf) continue;

      if (!node.isRoot) {
        const hitR =
          node.parentId === null
            ? Math.max(0.018, tf.baseRadius * 1.85)
            : Math.max(0.0085, tf.baseRadius * 1.9);
        const segVec = tf.endPos.clone().sub(tf.startPos);
        const segLen = Math.max(0.008, segVec.length());
        const hGeo = new THREE.CylinderGeometry(
          hitR * 0.85,
          hitR * (node.parentId === null ? 1.35 : 1.0),
          segLen,
          7,
          1,
        );
        hGeo.translate(0, segLen / 2, 0);
        const hitMesh = new THREE.Mesh(hGeo, hitMat);
        hitMesh.position.copy(tf.startPos);
        hitMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), segVec.normalize());
        hitMesh.userData = { nodeId: node.id, isBaseRoot: node.parentId === null };
        hitGroup.add(hitMesh);
        hitMeshes.set(node.id, hitMesh);

        if (node.parentId === null) {
          const collarGeo = new THREE.CylinderGeometry(0.036, 0.044, 0.024, 12, 1);
          const collarMesh = new THREE.Mesh(collarGeo, hitMat);
          collarMesh.position.set(tf.startPos.x, tf.startPos.y + 0.012, tf.startPos.z);
          collarMesh.userData = { nodeId: node.id, isBaseRoot: true };
          hitGroup.add(collarMesh);
        }
      }

      if (node.pruned && !node.isRoot) {
        const heal = Math.min(1, node.cutAgeDays / 65);
        const scarMat = sapwoodMat.clone();
        scarMat.color.lerp(new THREE.Color('#6f6458'), heal * 0.85);
        const scarMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(tf.tipRadius * 1.02, tf.tipRadius * 1.02, 0.0008, 10),
          scarMat,
        );
        scarMesh.position.copy(tf.endPos);
        scarMesh.quaternion.copy(tf.worldQuat);
        scarGroup.add(scarMesh);
      }

      // Authentic paired opposite ruby-burgundy terminal scale buds on ALL unpruned terminal shoots!
      const nonRootKids = (childrenMap.get(node.id) ?? []).filter((k) => !k.isRoot);
      if (!node.isRoot && !node.pruned && nonRootKids.length === 0 && node.order >= 1) {
        const tipTan = samplePolylineTangent(tf.curvePoints, 1.0);
        const refUp = Math.abs(tipTan.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
        const side = new THREE.Vector3().crossVectors(tipTan, refUp).normalize();
        // Twin opposite terminal buds characteristic of Acer palmatum!
        for (const sgn of [-1, 1]) {
          const budDir = tipTan.clone().addScaledVector(side, sgn * 0.34).normalize();
          const bq = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), budDir);
          budPlacements.push({
            pos: tf.endPos.clone().addScaledVector(side, sgn * tf.tipRadius * 0.55),
            quat: bq,
            scale: 0.85 + (node.order === 1 ? 0.2 : 0),
            flex: tf.endWindFlex,
            anchor: tf.endPos.clone(),
          });
        }
      }
    }

    if (budPlacements.length > 0) {
      const budGeo = new THREE.SphereGeometry(0.00105, 6, 5);
      budGeo.scale(0.68, 1.75, 0.68);
      budGeo.translate(0, 0.0013, 0);
      const budFlexArr = new Float32Array(budPlacements.length);
      const budAnchorArr = new Float32Array(budPlacements.length * 3);
      budGeo.setAttribute('aBudFlex', new THREE.InstancedBufferAttribute(budFlexArr, 1));
      budGeo.setAttribute('aBudAnchor', new THREE.InstancedBufferAttribute(budAnchorArr, 3));

      const budInst = new THREE.InstancedMesh(budGeo, budMat, budPlacements.length);
      const bDummy = new THREE.Object3D();
      for (let i = 0; i < budPlacements.length; i++) {
        const bp = budPlacements[i];
        bDummy.position.copy(bp.pos);
        bDummy.quaternion.copy(bp.quat);
        bDummy.scale.setScalar(bp.scale);
        bDummy.updateMatrix();
        budInst.setMatrixAt(i, bDummy.matrix);
        budFlexArr[i] = bp.flex;
        budAnchorArr[i * 3] = bp.anchor.x;
        budAnchorArr[i * 3 + 1] = bp.anchor.y;
        budAnchorArr[i * 3 + 2] = bp.anchor.z;
      }
      budInst.instanceMatrix.needsUpdate = true;
      budInst.castShadow = true;
      budGroup.add(budInst);
    }

    hitGroup.updateMatrixWorld(true);

    const mergedGeo = new THREE.BufferGeometry();
    mergedGeo.setAttribute('position', new THREE.Float32BufferAttribute(allPos, 3));
    mergedGeo.setAttribute('normal', new THREE.Float32BufferAttribute(allNorm, 3));
    mergedGeo.setAttribute('uv', new THREE.Float32BufferAttribute(allUv, 2));
    mergedGeo.setAttribute('aBarkData', new THREE.Float32BufferAttribute(allBarkData, 4));
    mergedGeo.setAttribute('aWindFlex', new THREE.Float32BufferAttribute(allWindFlex, 1));
    mergedGeo.setIndex(allIdx);

    const woodMesh = new THREE.Mesh(mergedGeo, barkMat);
    woodMesh.castShadow = true;
    woodMesh.receiveShadow = true;
    woodGroup.add(woodMesh);

    // --- Rebuild Opposite-Decussate 3D Palmate Leaf + Petiole Layout ---
    leafSlots = [];
    let maxY = soilCenterY + 0.12;
    for (const tf of transforms.values()) {
      if (tf.endPos.y > maxY) maxY = tf.endPos.y;
    }
    const crownCenter = new THREE.Vector3(0, soilCenterY + (maxY - soilCenterY) * 0.54, 0);

    // Sort leaf-bearing shoots outer-terminal-first so dense mature canopies always prioritize fresh outer twigs
    const leafCandidateNodes = [...state.nodes].sort((a, b) => {
      const aTerm = (childrenMap.get(a.id) ?? []).filter((k) => !k.isRoot).length === 0 ? 0 : 1;
      const bTerm = (childrenMap.get(b.id) ?? []).filter((k) => !k.isRoot).length === 0 ? 0 : 1;
      if (aTerm !== bTerm) return aTerm - bTerm;
      return b.order - a.order;
    });

    for (const node of leafCandidateNodes) {
      if (node.isRoot) continue;
      const tf = transforms.get(node.id);
      if (!tf) continue;

      const rand = seededRandom(node.seed + 911);
      const kids = (childrenMap.get(node.id) ?? []).filter((k) => !k.isRoot);
      const isTerminal = kids.length === 0;

      // Authentic Acer palmatum foliage distribution: outer shoots & slender sub-terminal twigs bear opposite leaf pairs!
      if (node.order === 0) continue;
      if (node.pruned) continue;
      if (node.radius > 0.0056) continue;
      if (!isTerminal && (node.order < 2 || node.radius > 0.0040)) continue;

      // Number of opposite-decussate nodes along this shoot (adapts gracefully as mature tree ramifies)
      const segLen = Math.max(0.014, node.length);
      const denseCanopy = state.nodes.length > 220;
      const nodePairs = isTerminal
        ? Math.max(2, Math.min(denseCanopy ? 4 : 5, Math.round(segLen / (denseCanopy ? 0.0125 : 0.0098)) + 1))
        : Math.max(1, Math.min(denseCanopy ? 2 : 3, Math.round(segLen / 0.016)));

      // Deterministic initial phyllotaxis roll around twig axis; rotates 90 deg (PI/2) at each successive node!
      let decussatePhase = rand() * Math.PI;

      for (let ni = 0; ni < nodePairs; ni++) {
        if (leafSlots.length >= maxLeafInstances - 1) break;

        const isApicalPair = isTerminal && ni === nodePairs - 1;
        const t = isApicalPair
          ? 0.96
          : isTerminal
            ? 0.26 + (ni / Math.max(1, nodePairs - 1)) * 0.64
            : 0.34 + (ni / Math.max(1, nodePairs)) * 0.52;

        const nodePos = samplePolyline(tf.curvePoints, t);
        const shootTan = samplePolylineTangent(tf.curvePoints, t);
        const localRadius = tf.baseRadius * (1 - t) + tf.tipRadius * t;
        const localFlex = tf.startWindFlex * (1 - t) + tf.endWindFlex * t;

        // Orthonormal basis perpendicular to shootTan
        const refAxis = Math.abs(shootTan.y) < 0.92 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
        const orthoA = new THREE.Vector3().crossVectors(shootTan, refAxis).normalize();
        const orthoB = new THREE.Vector3().crossVectors(shootTan, orthoA).normalize();

        // Advance decussate angle by ~90 degrees (PI/2) per node!
        decussatePhase += Math.PI * 0.5 + (rand() - 0.5) * 0.22;

        // Emit the opposite pair (+1 and -1, 180 degrees apart on the swollen twig node!)
        for (const sideSign of [-1, 1]) {
          if (leafSlots.length >= maxLeafInstances) break;

          const radialAngle = decussatePhase + (sideSign < 0 ? Math.PI : 0);
          const lateralDir = orthoA
            .clone()
            .multiplyScalar(Math.cos(radialAngle))
            .addScaledVector(orthoB, Math.sin(radialAngle))
            .normalize();

          // Exact attachment anchor right on the swollen nodal bark surface!
          const anchorPos = nodePos.clone().addScaledVector(lateralDir, localRadius * 0.86);

          // Outward vector from bonsai crown core for phototropic leaf mosaic fanning
          const outwardCrown = anchorPos.clone().sub(crownCenter);
          outwardCrown.y *= 0.35;
          if (outwardCrown.lengthSq() < 1e-5) outwardCrown.set(lateralDir.x, 0.2, lateralDir.z);
          outwardCrown.normalize();

          // Phototropic & plagiotropic petiole direction:
          // Emerges from lateral node, sweeps forward along shoot, and fans horizontally outward into sunlit space
          // (never diving straight downward into the branch interior!)
          const forwardWeight = isApicalPair ? 0.66 : 0.38;
          const lateralWeight = isApicalPair ? 0.52 : 0.78;
          const petioleDir = lateralDir
            .clone()
            .multiplyScalar(lateralWeight)
            .addScaledVector(shootTan, forwardWeight)
            .addScaledVector(outwardCrown, 0.34);

          // Plagiotropic leveling: gently clamp vertical pitch so leaves form layered horizontal bonsai cloud pads!
          petioleDir.y = Math.max(-0.22, Math.min(0.42, petioleDir.y * 0.45 + 0.06 + (rand() - 0.5) * 0.16));
          petioleDir.normalize();

          const orientation = buildLeafMosaicQuaternion(
            petioleDir,
            outwardCrown,
            (rand() - 0.5) * 0.26,
          );

          // Tip position of the leaf blade for accurate canopy AO, sun exposure & pad normal calculation
          const bladeCenter = anchorPos.clone().addScaledVector(petioleDir, 0.024);
          const hNorm = Math.max(
            0,
            Math.min(1, (bladeCenter.y - (soilCenterY + 0.06)) / Math.max(0.16, maxY - soilCenterY)),
          );
          const rNorm = Math.min(1, Math.hypot(bladeCenter.x, bladeCenter.z) / 0.17);
          const sunExposure = Math.max(
            0,
            Math.min(1, hNorm * 0.58 + rNorm * 0.42 + (rand() - 0.5) * 0.18),
          );

          const padCenter = tf.midPos.clone();
          padCenter.y -= 0.020;
          const padOut = bladeCenter.clone().sub(padCenter).normalize();
          const canopyNormal = padOut.multiplyScalar(0.55).addScaledVector(outwardCrown, 0.45);
          canopyNormal.y += 0.48;
          canopyNormal.normalize();

          const canopyAO = Math.max(
            0.40,
            Math.min(1.0, 0.40 + hNorm * 0.32 + rNorm * 0.28 + (isTerminal ? 0.08 : -0.05)),
          );

          // Botanical bonsai leaf reduction (ha-gari) & anisophylly:
          // Apical young tips and high-order ramified twigs bear daintier leaves; lower/outer nodes spread slightly broader!
          const orderScale = node.order >= 3 ? 0.78 : node.order === 2 ? 0.88 : 0.98;
          const apicalScale = isApicalPair ? 0.76 : 0.92 + (1 - t) * 0.16;
          const baseScale = orderScale * apicalScale * (0.86 + rand() * 0.28);

          const shade = 0.88 + rand() * 0.22;
          const colorJitter = new THREE.Color(
            shade * (0.97 + rand() * 0.06),
            shade * (0.98 + rand() * 0.05),
            shade * (0.95 + rand() * 0.07),
          );

          leafSlots.push({
            nodeId: node.id,
            anchorPos,
            orientation,
            baseScale,
            sunExposure,
            canopyAO,
            canopyNormal,
            twigFlex: localFlex,
            seed: node.seed + ni * 53 + (sideSign > 0 ? 17 : 0),
            colorJitter,
          });
        }
      }
    }

    updateFoliageMatrices(seasonInfo);
  }

  const dummy = new THREE.Object3D();

  function updateFoliageMatrices(seasonInfo: SeasonInfo) {
    const isWinter = seasonInfo.season === 'winter';
    const isSpring = seasonInfo.season === 'spring';
    const isAutumn = seasonInfo.season === 'autumn';

    // Spring chartreuse & coral-margin blush matures gracefully into deep summer emerald
    const springTintBase = isSpring ? Math.max(0, 1 - seasonInfo.seasonProgress * 1.12) * 0.88 : 0;

    for (let i = 0; i < maxLeafInstances; i++) {
      const slot = leafSlots[i];
      if (!slot || isWinter) {
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        leafMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }

      // Per-leaf staggered autumn momiji wave (sun-drenched outer crown turns crimson first!)
      const leafAutumnThreshold = 0.12 + (1 - slot.sunExposure) * 0.44;
      const autumnMix = isAutumn
        ? smoothstep(leafAutumnThreshold - 0.18, leafAutumnThreshold + 0.32, seasonInfo.autumnFactor)
        : seasonInfo.autumnFactor * 0.22 * slot.sunExposure;

      // Progressive late-autumn abscission (petioles detach from sun-exposed outer crown inward)
      const dropThreshold = 0.44 + (1 - slot.sunExposure) * 0.30 + ((slot.seed % 100) / 100) * 0.26;
      const shouldDrop = isAutumn && seasonInfo.seasonProgress > dropThreshold;

      let scale = slot.baseScale * seasonInfo.foliageScale;
      if (isSpring) {
        const openDelay = ((slot.seed % 100) / 100) * 0.26;
        const localOpen = smoothstep(openDelay, openDelay + 0.40, seasonInfo.seasonProgress);
        scale = slot.baseScale * (0.08 + localOpen * 0.92);
      } else if (shouldDrop) {
        scale = 0;
      }

      dummy.position.copy(slot.anchorPos);
      dummy.quaternion.copy(slot.orientation);
      dummy.scale.setScalar(scale);
      dummy.updateMatrix();

      leafMesh.setMatrixAt(i, dummy.matrix);
      leafMesh.setColorAt(i, slot.colorJitter);

      leafParamsArr[i * 4] = autumnMix;
      leafParamsArr[i * 4 + 1] = (slot.seed % 628) * 0.01;
      leafParamsArr[i * 4 + 2] = springTintBase;
      leafParamsArr[i * 4 + 3] = slot.canopyAO;
      leafWindSunArr[i * 2] = slot.sunExposure;
      leafWindSunArr[i * 2 + 1] = slot.twigFlex;
      canopyNormalArr[i * 3] = slot.canopyNormal.x;
      canopyNormalArr[i * 3 + 1] = slot.canopyNormal.y;
      canopyNormalArr[i * 3 + 2] = slot.canopyNormal.z;
    }

    leafMesh.instanceMatrix.needsUpdate = true;
    if (leafMesh.instanceColor) leafMesh.instanceColor.needsUpdate = true;
    leafParamsAttr.needsUpdate = true;
    leafWindSunAttr.needsUpdate = true;
    canopyNormalAttr.needsUpdate = true;
  }

  let lastSeasonKey = '';

  function updateFoliageAndAnimation(
    _state: BonsaiSaveState,
    seasonInfo: SeasonInfo,
    dt: number,
    onLeafFall?: (worldPos: THREE.Vector3, color: THREE.Color) => void,
    sunDir?: THREE.Vector3,
    sunColor?: THREE.Color,
    wetness = 0,
  ) {
    sharedWindUniforms.uTime.value += dt;
    sharedWindUniforms.uWindStrength.value = seasonInfo.season === 'autumn' ? 0.0068 : 0.0040;
    leafUniforms.uWetness.value = wetness;
    barkUniforms.uWetness.value = wetness;
    barkUniforms.uFrost.value = seasonInfo.frostFactor;
    if (sunDir) leafUniforms.uSunDir.value.copy(sunDir).normalize();
    if (sunColor) leafUniforms.uSunColor.value.copy(sunColor);

    const key = `${seasonInfo.season}_${Math.round(seasonInfo.seasonProgress * 120)}`;
    if (key !== lastSeasonKey) {
      lastSeasonKey = key;
      updateFoliageMatrices(seasonInfo);
    }

    // Periodically detach fluttering 3D individual 7-lobed autumn maple leaves onto the moss & cedar table
    if (seasonInfo.season === 'autumn' && seasonInfo.seasonProgress > 0.25 && onLeafFall && leafSlots.length > 0) {
      lastLeafFallCheck += dt;
      const interval = seasonInfo.seasonProgress > 0.55 ? 0.35 : 0.95;
      if (lastLeafFallCheck >= interval) {
        lastLeafFallCheck = 0;
        const pick = leafSlots[Math.floor(Math.random() * leafSlots.length)];
        const autumnPalette = ['#d6331e', '#e35520', '#eb8426', '#dba62c', '#b8251a'];
        const col = new THREE.Color(autumnPalette[Math.floor(Math.random() * autumnPalette.length)]);
        onLeafFall(pick.anchorPos, col);
      }
    }

    for (let i = clippings.length - 1; i >= 0; i--) {
      const c = clippings[i];
      c.life += dt;
      if (!c.settled) {
        c.vel.y -= 3.2 * dt;
        c.mesh.position.addScaledVector(c.vel, dt);
        c.mesh.rotation.x += c.angVel.x * dt;
        c.mesh.rotation.y += c.angVel.y * dt;
        c.mesh.rotation.z += c.angVel.z * dt;

        const px = c.mesh.position.x;
        const pz = c.mesh.position.z;
        const insidePot = (px / 0.165) * (px / 0.165) + (pz / 0.125) * (pz / 0.125) <= 1.0;
        const groundY = insidePot ? soilCenterY + 0.006 : tableTopY + 0.006;

        if (c.mesh.position.y <= groundY) {
          c.mesh.position.y = groundY;
          c.settled = true;
        }
      } else {
        c.fadeTime += dt;
        const fadeDur = 0.22;
        const s = Math.max(0, 1 - c.fadeTime / fadeDur);
        c.mesh.scale.setScalar(Math.max(0.0001, s));
      }

      if ((c.settled && c.fadeTime >= 0.22) || c.life >= c.maxLife) {
        c.mesh.traverse((obj) => {
          if (obj instanceof THREE.Mesh) obj.geometry.dispose();
        });
        clippingGroup.remove(c.mesh);
        clippings.splice(i, 1);
      }
    }
  }

  /**
   * Simulates biological Acer palmatum growth over `deltaDays` simulated days:
   * - Opposite-decussate bud break & plagiotropic horizontal cloud-pad ramification
   * - Leonardo da Vinci pipe-model trunk & limb thickening
   * - Copper-wire lignification (wood-setting) & wire-bite tracking
   */
  function simulateGrowth(state: BonsaiSaveState, deltaDays: number, seasonInfo: SeasonInfo): boolean {
    if (deltaDays <= 0) return false;

    let geometryDirty = false;
    const isGrowingSeason = seasonInfo.season === 'spring' || seasonInfo.season === 'summer';
    const seasonVigor =
      seasonInfo.season === 'spring'
        ? 1.18
        : seasonInfo.season === 'summer'
          ? 0.74
          : seasonInfo.season === 'autumn'
            ? 0.14
            : 0.02;

    const waterFactor = 0.35 + Math.min(1, state.soilMoisture * 1.25) * 0.65;
    const effectiveGrowthDays = deltaDays * seasonVigor * waterFactor;

    const maxNodes = 520;
    const childCounts = new Map<number, number>();
    for (const n of state.nodes) {
      if (n.parentId !== null && !n.isRoot) {
        childCounts.set(n.parentId, (childCounts.get(n.parentId) ?? 0) + 1);
      }
    }

    const newNodes: TreeNodeData[] = [];

    // Accumulate biological growth days for fixed 0.5-day bud-break & collision ticks
    // (100% framerate- and slider-speed-independent, zero wasted CPU at 1x real time!)
    accumSproutDays += isGrowingSeason ? effectiveGrowthDays : 0;
    const runSproutTick = accumSproutDays >= 0.45;
    const sproutTickDays = runSproutTick ? Math.min(3.5, accumSproutDays) : 0;
    if (runSproutTick) {
      accumSproutDays = Math.max(0, accumSproutDays - sproutTickDays);
      sproutTickCounter += 1;
    }

    // Only recompute live 3D transforms & collision capsules when running a sprout tick or missing transforms
    if (runSproutTick || transforms.size !== state.nodes.length) {
      computeTransforms(state);
    }

    interface SegCapsule {
      id: number;
      parentId: number | null;
      start: THREE.Vector3;
      end: THREE.Vector3;
      radius: number;
    }
    const capsules: SegCapsule[] = [];
    if (runSproutTick) {
      for (const n of state.nodes) {
        if (n.isRoot) continue;
        const tf = transforms.get(n.id);
        if (!tf) continue;
        capsules.push({
          id: n.id,
          parentId: n.parentId,
          start: tf.startPos.clone(),
          end: tf.endPos.clone(),
          radius: n.radius,
        });
      }
    }

    const upVec = new THREE.Vector3(0, 1, 0);

    function checkSegmentClearance(
      segStart: THREE.Vector3,
      segEnd: THREE.Vector3,
      segRadius: number,
      selfId: number,
      parentId: number | null,
      grandParentId: number | null,
      minGap: number,
    ): { clear: boolean; minMargin: number } {
      // Keep branches cleanly above pot soil, inside comfortable camera height, and in front of the house siding wall!
      if (segEnd.y < soilCenterY + 0.024) {
        return { clear: false, minMargin: segEnd.y - (soilCenterY + 0.024) };
      }
      if (segEnd.z < -0.40) {
        return { clear: false, minMargin: segEnd.z - -0.40 };
      }
      if (segEnd.y > soilCenterY + 0.46) {
        return { clear: false, minMargin: soilCenterY + 0.46 - segEnd.y };
      }
      if (Math.hypot(segEnd.x, segEnd.z) > 0.30) {
        return { clear: false, minMargin: 0.30 - Math.hypot(segEnd.x, segEnd.z) };
      }

      const checkStart = segStart.clone().lerp(segEnd, 0.24);
      let minMargin = 999;

      for (const cap of capsules) {
        if (
          cap.id === selfId ||
          cap.id === parentId ||
          cap.id === grandParentId ||
          cap.parentId === selfId ||
          (parentId !== null && cap.parentId === parentId && cap.start.distanceToSquared(segStart) < 0.00028)
        ) {
          continue;
        }
        const dist = segmentToSegmentDist(checkStart, segEnd, cap.start, cap.end);
        const required = segRadius + cap.radius + minGap;
        const margin = dist - required;
        if (margin < minMargin) {
          minMargin = margin;
        }
      }
      return { clear: minMargin >= 0, minMargin };
    }

    // Track whether we are in the vigorous annual Spring shoot flush window
    const isSpringFlush = seasonInfo.season === 'spring' && seasonInfo.seasonProgress > 0.06;

    for (const node of state.nodes) {
      node.ageDays += deltaDays;
      if (node.pruned) {
        node.cutAgeDays += deltaDays;
      }

      if (node.isRoot) {
        if (effectiveGrowthDays > 0) {
          node.radius = Math.min(0.017, node.radius + effectiveGrowthDays * 0.0000048);
        }
        continue;
      }

      // 1. Copper-wire lignification
      if (node.wire && effectiveGrowthDays > 0) {
        const bq = toQuat(node.wireBendQuat);
        const hasBend = Math.abs(bq.w) < 0.99995;
        if (hasBend) {
          const setRate = Math.min(1, effectiveGrowthDays / 85);
          const nextBase = toQuat(node.baseQuat);
          const partial = new THREE.Quaternion().slerpQuaternions(new THREE.Quaternion(), bq, setRate);
          nextBase.multiply(partial).normalize();
          const remaining = partial.clone().invert().multiply(bq).normalize();
          node.baseQuat = fromQuat(nextBase);
          node.wireBendQuat = fromQuat(remaining);
          node.woodSet = Math.min(1, node.woodSet + setRate * (1 - node.woodSet));
        } else {
          node.woodSet = Math.min(1, node.woodSet + effectiveGrowthDays / 95);
        }

        const growthRatio = (node.radius - node.wire.wrapRadius) / Math.max(0.001, node.wire.wrapRadius);
        if (growthRatio > 0.14) {
          node.wireBite = Math.min(1, (growthRatio - 0.14) * 2.4);
        }
      }

      const kids = childCounts.get(node.id) ?? 0;
      const isTerminalShoot = kids === 0 && !node.pruned;

      // 2. Continuous Seasonal Shoot & Sapling Trunk Elongation:
      //    - Young sapling trunk segments gently rise over years 1–4 (from 16cm sapling -> 26–30cm mature trunk)
      //    - Unpruned terminal shoots receive fresh Spring elongation flushes every year so the bonsai keeps growing
      //      into longer sweeping runners until you prune them back with the Hasami shears!
      if (isGrowingSeason && !node.pruned) {
        const tf = transforms.get(node.id);
        const curHeight = tf ? tf.endPos.y - soilCenterY : 0.15;
        const curSpread = tf ? Math.hypot(tf.endPos.x, tf.endPos.z) : 0.05;
        // Natural pot-bound equilibrium vigor gently tapers as bonsai reaches stately 45cm chuhin proportions
        const potEquilibrium =
          Math.max(0.12, 1.0 - smoothstep(0.28, 0.46, curHeight) * 0.72) *
          Math.max(0.15, 1.0 - smoothstep(0.18, 0.30, curSpread) * 0.70);

        if (node.order === 0 && node.ageDays < 1800) {
          const maxTrunkSegLen = 0.074;
          if (node.targetLength < maxTrunkSegLen) {
            node.targetLength = Math.min(
              maxTrunkSegLen,
              node.targetLength + effectiveGrowthDays * 0.000045 * potEquilibrium,
            );
          }
        } else if (isTerminalShoot) {
          const maxShootLen =
            node.order === 1
              ? 0.105
              : node.order === 2
                ? 0.082
                : node.order === 3
                  ? 0.068
                  : node.order === 4
                    ? 0.058
                    : 0.052;
          // Annual Spring flush pushes unpruned tips continuously outward/upward!
          const flushRate = isSpringFlush ? 0.00042 : 0.00018;
          if (node.targetLength < maxShootLen) {
            node.targetLength = Math.min(
              maxShootLen,
              node.targetLength + effectiveGrowthDays * flushRate * potEquilibrium,
            );
          }
        }

        if (node.length < node.targetLength) {
          const prevLen = node.length;
          const extendSpeed = node.order === 0 ? 0.00018 : 0.00068;
          const proposedLen = Math.min(node.targetLength, node.length + effectiveGrowthDays * extendSpeed);
          let allowGrow = true;

          if (runSproutTick && tf && node.order >= 1) {
            const dir = upVec.clone().applyQuaternion(tf.worldQuat).normalize();
            const proposedEnd = tf.startPos.clone().addScaledVector(dir, proposedLen);
            const parentNode = node.parentId !== null ? nodeMap.get(node.parentId) : undefined;
            const res = checkSegmentClearance(
              tf.startPos,
              proposedEnd,
              node.radius,
              node.id,
              node.parentId,
              parentNode?.parentId ?? null,
              0.008,
            );
            if (!res.clear) {
              allowGrow = false;
            }
          }

          if (allowGrow) {
            node.length = proposedLen;
            const dLen = Math.abs(node.length - prevLen);
            if (dLen > 0) {
              accumLenDelta += dLen;
              if (runSproutTick) {
                const cap = capsules.find((c) => c.id === node.id);
                if (cap && tf) {
                  const dir = upVec.clone().applyQuaternion(tf.worldQuat).normalize();
                  cap.end.copy(tf.startPos).addScaledVector(dir, node.length);
                }
              }
            }
          }
        }
      }

      // 3. Continuous Multi-Year Opposite-Decussate Ramification (up to order 6, 520 nodes!)
      //    Every growing season, unpruned shoots keep forking into finer kogieda twigs & rising crown tiers!
      if (
        runSproutTick &&
        isGrowingSeason &&
        state.nodes.length + newNodes.length < maxNodes &&
        node.order <= 5
      ) {
        const isUpperTrunk = node.order === 0 && node.parentId !== null;
        const canTerminalFork =
          node.order >= 1 &&
          !node.pruned &&
          kids === 0 &&
          node.length >= Math.min(node.targetLength * 0.82, 0.022) &&
          node.ageDays > 26;
        const canLateralRamify =
          node.order >= 1 && node.order <= 3 && kids > 0 && kids < 4 && node.ageDays > 85;
        const canBackBud = node.order >= 1 && node.budPotential > 0.65 && kids < 4;
        const canTrunkTier = isUpperTrunk && kids < 3 && node.ageDays > 130;
        const canSprout = canTrunkTier || canTerminalFork || canLateralRamify || canBackBud;

        if (canSprout) {
          const springBoost = isSpringFlush ? 1.35 : 0.85;
          const baseRate = canTrunkTier
            ? 0.011
            : canBackBud
              ? 0.058
              : canTerminalFork
                ? 0.030
                : 0.012;
          const sproutChance = baseRate * springBoost * sproutTickDays;
          const rand = seededRandom(sproutTickCounter * 97 + node.seed + kids * 31);
          const hostTf = transforms.get(node.id);
          if (hostTf && rand() < sproutChance) {
            const pairCount =
              canTerminalFork && node.order <= 4 && state.nodes.length + newNodes.length + 2 <= maxNodes ? 2 : 1;
            let spawnedHere = 0;

            for (let p = 0; p < pairCount; p++) {
              const attachT = canTrunkTier
                ? 0.42 + rand() * 0.50
                : canLateralRamify
                  ? 0.34 + rand() * 0.48
                  : node.pruned
                    ? 0.74 + rand() * 0.18
                    : 0.95;
              const candStart = samplePolyline(hostTf.curvePoints, attachT);
              const orderShorten = node.order >= 4 ? 0.80 : node.order === 3 ? 0.78 : node.order === 2 ? 0.84 : 0.88;
              const minTwigLen = node.order >= 4 ? 0.018 : node.order === 3 ? 0.022 : node.order === 2 ? 0.028 : 0.036;
              const newLen = canTrunkTier
                ? 0.052 + rand() * 0.020
                : Math.max(minTwigLen, Math.min(0.058, node.length * (orderShorten + rand() * 0.16)));
              const newRad = Math.max(0.00068, node.radius * (canTrunkTier ? 0.48 : 0.62));

              // Uppermost crown shoots retain subtle upward phototropic rise so the mature tree builds height naturally!
              const isCrownApex = candStart.y > soilCenterY + 0.14 && Math.hypot(candStart.x, candStart.z) < 0.09;

              let bestQuat: QuatTuple | null = null;
              let bestScore = -999;
              let bestEnd: THREE.Vector3 | null = null;

              for (let attempt = 0; attempt < 7; attempt++) {
                const side = canTrunkTier || canLateralRamify
                  ? ((state.nextNodeId + attempt + kids) % 2 === 0 ? 1 : -1)
                  : p === 0
                    ? 1
                    : -1;
                const yawSpread = attempt * 0.44 * (attempt % 2 === 0 ? 1 : -1);
                const yaw =
                  (canTrunkTier
                    ? side * (0.4 + rand() * 0.9)
                    : canLateralRamify
                      ? side * (0.62 + rand() * 0.42)
                      : side * (0.36 + rand() * 0.28)) + yawSpread;
                const pitch =
                  (canTrunkTier ? 0.14 + rand() * 0.24 : 0.06 + rand() * 0.20) + (attempt >= 3 ? -0.16 : 0);
                const roll = canTrunkTier
                  ? side * (0.86 + rand() * 0.34)
                  : isCrownApex
                    ? side * (0.18 + rand() * 0.18)
                    : side * (0.28 + rand() * 0.22);

                const qTuple = eulerToQuatTuple(pitch, yaw, roll);
                const candWorldQ = hostTf.worldQuat.clone().multiply(toQuat(qTuple)).normalize();
                const candDir = upVec.clone().applyQuaternion(candWorldQ).normalize();
                const candEnd = candStart.clone().addScaledVector(candDir, newLen);

                const radialGain = Math.hypot(candEnd.x, candEnd.z) - Math.hypot(candStart.x, candStart.z);
                const targetYDir = isCrownApex ? 0.56 : 0.26;
                const horizPadHarmony = 1.0 - Math.abs(candDir.y - targetYDir);
                const padBonus = radialGain * 0.46 + horizPadHarmony * 0.028;

                const check = checkSegmentClearance(
                  candStart,
                  candEnd,
                  newRad,
                  -1,
                  node.id,
                  node.parentId,
                  0.0075,
                );
                if (check.clear && check.minMargin + padBonus > bestScore) {
                  bestScore = check.minMargin + padBonus;
                  bestQuat = qTuple;
                  bestEnd = candEnd;
                }
              }

              if (bestQuat && bestEnd) {
                const id = state.nextNodeId++;
                newNodes.push({
                  id,
                  parentId: node.id,
                  attachT,
                  baseQuat: bestQuat,
                  wireBendQuat: { ...IDENTITY_QUAT },
                  woodSet: 1,
                  length: newLen * 0.28,
                  targetLength: newLen,
                  radius: newRad,
                  order: node.order + 1,
                  ageDays: 0,
                  vigor: 0.92,
                  pruned: false,
                  cutAgeDays: 999,
                  budPotential: 0.46,
                  wire: null,
                  wireBite: 0,
                  seed: state.seed + id * 173,
                });
                capsules.push({
                  id,
                  parentId: node.id,
                  start: candStart,
                  end: bestEnd,
                  radius: newRad,
                });
                spawnedHere++;
              }
            }

            if (spawnedHere > 0) {
              node.budPotential = Math.max(0.2, node.budPotential - 0.55);
              childCounts.set(node.id, kids + spawnedHere);
              geometryDirty = true;
            }
          }
        }
      }
    }

    if (newNodes.length > 0) {
      state.nodes.push(...newNodes);
      geometryDirty = true;
    }

    // 4. Leonardo da Vinci pipe-model radial thickening (continuous at ALL slider speeds, zero per-frame threshold cliff!)
    if (effectiveGrowthDays > 0) {
      const cambiumGain = effectiveGrowthDays * 0.0000058;
      const byOrder = [...state.nodes].filter((n) => !n.isRoot).sort((a, b) => b.order - a.order);
      const localKids = new Map<number, TreeNodeData[]>();
      for (const n of state.nodes) {
        if (n.parentId !== null && !n.isRoot) {
          let l = localKids.get(n.parentId);
          if (!l) {
            l = [];
            localKids.set(n.parentId, l);
          }
          l.push(n);
        }
      }

      for (const n of byOrder) {
        const oldR = n.radius;
        const maxCap =
          n.order === 0 ? 0.023 : n.order === 1 ? 0.0095 : n.order === 2 ? 0.0040 : n.order === 3 ? 0.0020 : 0.0012;
        const kids = localKids.get(n.id);
        if (!kids || kids.length === 0) {
          n.radius = Math.min(maxCap, n.radius + cambiumGain * 0.16);
        } else {
          let sumPow = 0;
          for (const k of kids) sumPow += Math.pow(k.radius, 2.42);
          const pipeTarget = Math.pow(sumPow, 1 / 2.42) * 1.03;
          const grown = n.radius + cambiumGain * (n.order === 0 ? 1.18 : 0.72);
          n.radius = Math.min(
            maxCap,
            Math.max(grown, n.radius + (pipeTarget - n.radius) * Math.min(1, effectiveGrowthDays * 0.025)),
          );
        }
        accumRadDelta += Math.abs(n.radius - oldR);
      }
    }

    // Trigger smooth 3D mesh rebuild once cumulative shoot elongation or radial thickening becomes visually perceptible
    if (accumLenDelta >= 0.0008 || accumRadDelta >= 0.00025) {
      geometryDirty = true;
    }

    return geometryDirty;
  }

  function pruneNode(state: BonsaiSaveState, nodeId: number, cutT = 0.25): boolean {
    const target = state.nodes.find((n) => n.id === nodeId);
    if (!target || target.isRoot) return false;
    if (target.parentId === null) return false;

    const tf = transforms.get(nodeId);
    const descendants = new Set(getDescendantIds(nodeId));

    if (tf) {
      const clipGroup = new THREE.Group();
      const twigGeo = new THREE.CylinderGeometry(tf.tipRadius, tf.baseRadius, Math.max(0.025, target.length), 7);
      const vCount = twigGeo.attributes.position.count;
      const clipBark = new Float32Array(vCount * 4);
      for (let i = 0; i < vCount; i++) {
        clipBark[i * 4] = 1.0;
        clipBark[i * 4 + 2] = 0.25;
      }
      twigGeo.setAttribute('aBarkData', new THREE.Float32BufferAttribute(clipBark, 4));
      twigGeo.setAttribute('aWindFlex', new THREE.Float32BufferAttribute(new Float32Array(vCount), 1));
      const twigMesh = new THREE.Mesh(twigGeo, barkMat);
      twigMesh.castShadow = true;
      clipGroup.add(twigMesh);

      clipGroup.position.copy(tf.midPos);
      clipGroup.quaternion.copy(tf.worldQuat);
      clippingGroup.add(clipGroup);

      clippings.push({
        mesh: clipGroup,
        vel: new THREE.Vector3((Math.random() - 0.5) * 0.14, 0.06, (Math.random() - 0.5) * 0.14 + 0.04),
        angVel: new THREE.Vector3((Math.random() - 0.5) * 7, (Math.random() - 0.5) * 7, (Math.random() - 0.5) * 7),
        life: 0,
        maxLife: 2.0,
        settled: false,
        fadeTime: 0,
      });
    }

    const parent = state.nodes.find((n) => n.id === target.parentId);

    if (cutT > 0.35 && target.length > 0.036 && target.order <= 2) {
      descendants.delete(nodeId);
      target.length = Math.max(0.016, target.length * cutT);
      target.targetLength = target.length;
      target.pruned = true;
      target.cutAgeDays = 0;
      target.budPotential = 1.0;
      state.nodes = state.nodes.filter((n) => !descendants.has(n.id));
    } else {
      state.nodes = state.nodes.filter((n) => !descendants.has(n.id));
      if (parent) {
        parent.budPotential = Math.min(1.0, parent.budPotential + 0.65);
        const remainingKids = state.nodes.filter((n) => n.parentId === parent.id && !n.isRoot);
        if (remainingKids.length === 0) {
          parent.pruned = true;
          parent.cutAgeDays = 0;
        }
      }
    }

    if (parent && parent.parentId !== null) {
      const gp = state.nodes.find((n) => n.id === parent.parentId);
      if (gp) gp.budPotential = Math.min(1.0, gp.budPotential + 0.35);
    }

    state.pruneCount += 1;
    return true;
  }

  function setHighlight(
    nodeId: number | null,
    mode: 'inspect' | 'wire' | 'unwire' | 'bend' | 'trim' | null,
  ) {
    if (highlightMesh) {
      highlightGroup.remove(highlightMesh);
      highlightMesh.geometry.dispose();
      highlightMesh = null;
    }
    if (nodeId === null || !mode) return;
    const tf = transforms.get(nodeId);
    const node = nodeMap.get(nodeId);
    if (!tf || !node || node.isRoot) return;

    const colors: Record<string, string> = {
      inspect: '#e0d6c2',
      wire: '#e68c48',
      unwire: '#d45f50',
      bend: '#f2b84b',
      trim: '#e04f44',
    };
    highlightMat.color.set(colors[mode] ?? '#ffffff');
    highlightMat.opacity = mode === 'trim' ? 0.42 : 0.30;

    const curve = new THREE.CatmullRomCurve3(tf.curvePoints);
    const tubeGeo = new THREE.TubeGeometry(curve, 10, Math.max(0.0024, tf.baseRadius * 1.24), 8, false);
    highlightMesh = new THREE.Mesh(tubeGeo, highlightMat);
    highlightMesh.userData.skipAO = true;
    highlightGroup.add(highlightMesh);
  }

  return {
    group,
    hitGroup,
    transforms,
    getNodeById,
    getDescendantIds,
    rebuildGeometry,
    updateFoliageAndAnimation,
    simulateGrowth,
    pruneNode,
    setHighlight,
  };
}
