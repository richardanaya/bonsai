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
 * with varied lean, subtle curve, shoot heights/angles, and a slender supple unwired trunk — ready to be
 * wired with copper and dramatically shaped from the very beginning, growing differently every time!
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
      targetLength: params.length * (1.12 + rand() * 0.16),
      radius: params.radius,
      order: params.order,
      ageDays: params.ageDays ?? Math.max(40, 240 - params.order * 70 + Math.floor(rand() * 35)),
      vigor: 0.86 + rand() * 0.14,
      pruned: false,
      cutAgeDays: 999,
      budPotential: 0.55 + rand() * 0.25,
      wire: null,
      wireBite: 0,
      seed: seed + id * 137,
      isRoot: params.isRoot,
    });
    return id;
  }

  // Randomized sapling personality: lean direction, twist, segment proportions, shoot arrangement
  const leanSign = rand() > 0.5 ? 1 : -1;
  const jitter = (amp: number) => (rand() - 0.5) * amp;
  const baseScale = 0.88 + rand() * 0.24;

  // --- Slender, Supple 1-Year-Old Sapling Trunk Whip (4 bendable segments, ~15–20 cm tall) ---
  const t1 = addNode({
    parentId: null,
    euler: [jitter(0.14), jitter(0.35), leanSign * (0.04 + rand() * 0.14) * -1],
    length: (0.044 + rand() * 0.010) * baseScale,
    radius: 0.0042 + rand() * 0.0009,
    order: 0,
    ageDays: 240 + Math.floor(rand() * 50),
  });
  const t2 = addNode({
    parentId: t1,
    euler: [jitter(0.18), jitter(0.35), leanSign * (0.06 + rand() * 0.18)],
    length: (0.042 + rand() * 0.010) * baseScale,
    radius: 0.0034 + rand() * 0.0007,
    order: 0,
    ageDays: 195 + Math.floor(rand() * 40),
  });
  const t3 = addNode({
    parentId: t2,
    euler: [jitter(0.18), jitter(0.35), leanSign * -(0.05 + rand() * 0.16)],
    length: (0.038 + rand() * 0.010) * baseScale,
    radius: 0.0027 + rand() * 0.0005,
    order: 0,
    ageDays: 145 + Math.floor(rand() * 35),
  });
  const t4 = addNode({
    parentId: t3,
    euler: [jitter(0.18), jitter(0.35), leanSign * (0.04 + rand() * 0.14)],
    length: (0.032 + rand() * 0.010) * baseScale,
    radius: 0.0020 + rand() * 0.0004,
    order: 0,
    ageDays: 95 + Math.floor(rand() * 30),
  });

  // --- Randomized Young Surface Roots (anchored deep underground, thickening into unique nebari) ---
  const rootCount = 4 + Math.floor(rand() * 3); // 4..6 roots
  const rootBaseYaw = rand() * Math.PI * 2;
  for (let ri = 0; ri < rootCount; ri++) {
    const yaw = rootBaseYaw + (ri / rootCount) * Math.PI * 2 + jitter(0.45);
    addNode({
      parentId: t1,
      attachT: 0.08,
      euler: [1.45, yaw, 0.0],
      length: 0.025 + rand() * 0.010,
      radius: 0.0028 + rand() * 0.0008,
      order: 1,
      ageDays: 250,
      isRoot: true,
    });
  }

  // --- Randomized Tender First-Year Lateral Shoots (2–4 varied shoots + paired apical shoots) ---
  const lateralCount = 2 + Math.floor(rand() * 3); // 2..4 shoots
  const trunkHosts = [t2, t3, t3, t4];
  let sideToggle = leanSign;
  for (let li = 0; li < lateralCount; li++) {
    const host = trunkHosts[Math.min(trunkHosts.length - 1, li)];
    sideToggle *= -1;
    const isRear = li === 2;
    addNode({
      parentId: host,
      attachT: 0.42 + rand() * 0.52,
      euler: [
        isRear ? -(0.35 + rand() * 0.35) : 0.12 + jitter(0.28),
        sideToggle * (0.25 + rand() * 0.65),
        sideToggle * (0.58 + rand() * 0.38),
      ],
      length: (0.025 + rand() * 0.014) * baseScale,
      radius: 0.0015 + rand() * 0.0005,
      order: 1,
      ageDays: 65 + Math.floor(rand() * 60),
    });
  }

  // Opposite paired young crown shoots at sapling tip
  const apexYaw = rand() * Math.PI;
  addNode({
    parentId: t4,
    attachT: 0.84 + rand() * 0.12,
    euler: [0.18 + jitter(0.14), apexYaw + 0.45, -0.38 - rand() * 0.18],
    length: (0.022 + rand() * 0.009) * baseScale,
    radius: 0.0014 + rand() * 0.0003,
    order: 1,
    ageDays: 55,
  });
  addNode({
    parentId: t4,
    attachT: 0.94,
    euler: [-0.16 + jitter(0.14), apexYaw - 0.45, 0.35 + rand() * 0.18],
    length: (0.020 + rand() * 0.009) * baseScale,
    radius: 0.0013 + rand() * 0.0003,
    order: 1,
    ageDays: 45,
  });

  return {
    version: 2,
    seed,
    totalSimDays: 250,
    dayOfYear: 46, // Fresh Portland Spring (May) — peak supple wiring & growth season!
    hourOfDay: 10.2,
    lastRealTimestamp: Date.now(),
    timeSpeed: 1, // Minimum speed is always 1x real time
    soilMoisture: 0.78,
    pruneCount: 0,
    nextNodeId: nextId,
    nodes,
  };
}

/**
 * Builds a gentle cupped, crossed-frond botanical geometry for Japanese Maple leaf clusters
 * so leaves have realistic 3D volume from EVERY camera orbit angle (including top-down!).
 */
function createCuppedLeafClusterGeometry(): THREE.BufferGeometry {
  // Two gently arched, cupped botanical planes arranged like a natural forked maple spray
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // Three golden-angle curved botanical maple frond planes for fuller 3D cloud-pad volume from every orbit angle
  const cards = [
    { rotY: 0.0, tiltX: -0.22, offsetY: 0.0, scale: 1.0 },
    { rotY: 2.06, tiltX: -0.32, offsetY: 0.0045, scale: 0.90 },
    { rotY: 4.18, tiltX: -0.28, offsetY: 0.008, scale: 0.84 },
  ];

  const size = 0.043;
  let vertOffset = 0;

  for (const card of cards) {
    const segsX = 2;
    const segsY = 2;
    const m = new THREE.Matrix4()
      .makeRotationY(card.rotY)
      .multiply(new THREE.Matrix4().makeRotationX(card.tiltX));

    for (let iy = 0; iy <= segsY; iy++) {
      const fy = iy / segsY; // 0 = stem base, 1 = outer leaf tips
      for (let ix = 0; ix <= segsX; ix++) {
        const fx = ix / segsX - 0.5; // -0.5 .. 0.5
        // Natural gentle maple leaf arch & slight downward droop at outer tips
        const lx = fx * size * card.scale;
        const ly = fy * size * card.scale;
        const cup = (fx * fx * 0.35 - Math.pow(fy, 1.8) * 0.22) * size * card.scale;

        const v = new THREE.Vector3(lx, ly + card.offsetY, cup).applyMatrix4(m);
        const n = new THREE.Vector3(fx * 0.25, 0.35, 1).normalize().applyMatrix4(m).normalize();
        positions.push(v.x, v.y, v.z);
        normals.push(n.x, n.y, n.z);
        uvs.push(ix / segsX, fy);
      }
    }

    const row = segsX + 1;
    for (let iy = 0; iy < segsY; iy++) {
      for (let ix = 0; ix < segsX; ix++) {
        const a = vertOffset + iy * row + ix;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        indices.push(a, b, c);
        indices.push(b, d, c);
      }
    }
    vertOffset += (segsX + 1) * (segsY + 1);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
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

  // --- AAA Multi-Layered Japanese Maple Bark Material ---
  // Combines macro+micro bark detail, branch-crotch cavity AO, height-lerp creeping root moss & lichen,
  // botanical trunk-to-twig maturation (silvery mature trunk -> olive-russet young shoots), and Portland rain wetness!
  const barkTex = createMapleBarkTextures();
  const barkUniforms = {
    uWetness: { value: 0.0 },
    uFrost: { value: 0.0 },
  };

  const barkMat = new THREE.MeshStandardMaterial({
    map: barkTex.map,
    normalMap: barkTex.normalMap,
    normalScale: new THREE.Vector2(1.45, 1.45),
    roughnessMap: barkTex.roughnessMap,
    roughness: 0.92,
    metalness: 0.02,
  });

  barkMat.onBeforeCompile = (shader) => {
    shader.uniforms.uWetness = barkUniforms.uWetness;
    shader.uniforms.uFrost = barkUniforms.uFrost;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec4 aBarkData;
        varying vec4 vBarkData;
        varying vec3 vBarkWorldNormal;
        varying vec3 vBarkWorldPos;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vBarkData = aBarkData;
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
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec4 macroBark = texture2D( map, vMapUv );
          // AAA Macro + Micro multi-frequency bark detail (eliminates close-up blur & tiling!)
          vec4 microBark = texture2D( map, vMapUv * 2.75 + vec2(0.37, 0.19) );
          vec3 barkCol = macroBark.rgb * (0.78 + microBark.rgb * 0.44);

          // Bark luminance serves as heightfield for cavity darkening & AAA Height-Lerp moss creeping!
          float barkHeight = dot(macroBark.rgb, vec3(0.299, 0.587, 0.114));
          float cavityDark = smoothstep(0.16, 0.58, barkHeight);
          barkCol *= mix(0.68, 1.06, cavityDark);

          // Botanical Acer palmatum age maturation: mature gray-taupe trunk -> smooth olive-russet young twigs!
          float maturity = vBarkData.z;
          vec3 youngShootTint = vec3(0.54, 0.50, 0.36);
          barkCol = mix(barkCol * vec3(0.92, 0.94, 0.78) * 0.72 + youngShootTint * 0.28, barkCol, maturity);

          // Vertex-baked branch junction socket AO (natural dark creases inside limb forks!)
          float junctionAO = vBarkData.x;
          barkCol *= mix(0.58, 1.0, junctionAO);

          // AAA Height-Lerp creeping velvet cushion moss + damp dark root soil up the nebari root flare!
          // Linear-space deep forest moss tone matching the cushion moss bed, creeping tightly inside bark fissures!
          float rootProx = vBarkData.y;
          float upFacing = clamp(vBarkWorldNormal.y, 0.0, 1.0);
          float crevice = 1.0 - smoothstep(0.12, 0.54, barkHeight);
          float mossMask = smoothstep(0.32, 0.84, rootProx * 1.05 + crevice * 0.42 + upFacing * 0.14);
          vec3 wetRootMoss = vec3(0.042, 0.088, 0.020);
          // Damp earthy base darkening right at soil line
          barkCol *= mix(1.0, 0.70, smoothstep(0.28, 1.0, rootProx));
          barkCol = mix(barkCol, wetRootMoss, mossMask * 0.58);

          // Subtle pale sage Kyoto lichen kisses on mature upward-facing trunk/limb surfaces
          float lichenNoise = fract(sin(dot(floor(vBarkWorldPos.xz * 95.0), vec2(12.9898, 78.233))) * 43758.5453);
          float lichenMask = smoothstep(0.55, 0.92, upFacing) * maturity * smoothstep(0.42, 0.75, barkHeight) * 0.16;
          barkCol = mix(barkCol, vec3(0.46, 0.52, 0.42), lichenMask * (0.6 + 0.4 * lichenNoise));

          // Portland rain wetness: dampens & deepens bark richness organically
          barkCol *= mix(1.0, 0.74, uWetness * (0.55 + 0.45 * upFacing));

          // Subtle winter frost rim on upward-facing dormant bark during rare cold snaps
          barkCol = mix(barkCol, vec3(0.84, 0.89, 0.94), uFrost * smoothstep(0.5, 0.95, upFacing) * 0.32);

          diffuseColor.rgb *= barkCol;
        #endif`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // Wet rain sheen on upward-facing bark & smooth glossy young shoots
        float wetUp = clamp(vBarkWorldNormal.y * 0.6 + 0.4, 0.0, 1.0);
        roughnessFactor = mix(roughnessFactor, 0.44, uWetness * wetUp * 0.75);
        roughnessFactor = mix(roughnessFactor * 0.84, roughnessFactor, vBarkData.z);`,
      );
  };

  const sapwoodMat = new THREE.MeshStandardMaterial({
    color: '#d8c39e',
    roughness: 0.84,
    metalness: 0.0,
  });

  const budMat = new THREE.MeshStandardMaterial({
    color: '#5c2620',
    roughness: 0.62,
    metalness: 0.02,
  });

  // --- Hyper-Realistic Dual-Texture Seasonal Foliage Material (Nano Banana 3 real RGBA sprites!) ---
  const leafTex = createMapleLeafTextures();
  const maxLeafInstances = 1600;
  const leafGeo = createCuppedLeafClusterGeometry();

  // AAA Foliage Instanced Attributes:
  // aAutumnMix [0..1], aPhase (wind), aSpringTint [0..1], aCanopyAO [0.45..1.0], aCanopyNormal (vec3 sphere-transferred volume normal!)
  const autumnArr = new Float32Array(maxLeafInstances);
  const phaseArr = new Float32Array(maxLeafInstances);
  const springArr = new Float32Array(maxLeafInstances);
  const canopyAOArr = new Float32Array(maxLeafInstances);
  const canopyNormalArr = new Float32Array(maxLeafInstances * 3);
  const autumnAttr = new THREE.InstancedBufferAttribute(autumnArr, 1);
  const phaseAttr = new THREE.InstancedBufferAttribute(phaseArr, 1);
  const springAttr = new THREE.InstancedBufferAttribute(springArr, 1);
  const canopyAOAttr = new THREE.InstancedBufferAttribute(canopyAOArr, 1);
  const canopyNormalAttr = new THREE.InstancedBufferAttribute(canopyNormalArr, 3);
  leafGeo.setAttribute('aAutumnMix', autumnAttr);
  leafGeo.setAttribute('aPhase', phaseAttr);
  leafGeo.setAttribute('aSpringTint', springAttr);
  leafGeo.setAttribute('aCanopyAO', canopyAOAttr);
  leafGeo.setAttribute('aCanopyNormal', canopyNormalAttr);

  const leafUniforms = {
    uTime: { value: 0 },
    uWindStrength: { value: 0.0045 },
    uAutumnMap: { value: leafTex.autumnMap },
    uSunDir: { value: new THREE.Vector3(0.5, 0.7, 0.5).normalize() },
    uSunColor: { value: new THREE.Color('#fff4dd') },
    uWetness: { value: 0.0 },
  };

  const leafMat = new THREE.MeshStandardMaterial({
    map: leafTex.greenMap,
    normalMap: leafTex.normalMap,
    normalScale: new THREE.Vector2(0.75, 0.75),
    alphaTest: 0.38,
    side: THREE.DoubleSide,
    roughness: 0.52,
    metalness: 0.02,
  });

  leafMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = leafUniforms.uTime;
    shader.uniforms.uWindStrength = leafUniforms.uWindStrength;
    shader.uniforms.uAutumnMap = leafUniforms.uAutumnMap;
    shader.uniforms.uSunDir = leafUniforms.uSunDir;
    shader.uniforms.uSunColor = leafUniforms.uSunColor;
    shader.uniforms.uWetness = leafUniforms.uWetness;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aAutumnMix;
        attribute float aPhase;
        attribute float aSpringTint;
        attribute float aCanopyAO;
        attribute vec3 aCanopyNormal;
        uniform float uTime;
        uniform float uWindStrength;
        varying float vAutumnMix;
        varying float vSpringTint;
        varying float vCanopyAO;
        varying vec3 vCanopyViewNormal;
        varying vec3 vLeafWorldPos;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vAutumnMix = aAutumnMix;
        vSpringTint = aSpringTint;
        vCanopyAO = aCanopyAO;
        // Transfer sphere-projected volumetric canopy normal into view space (Guerrilla / SpeedTree normal transfer!)
        vCanopyViewNormal = normalize( ( viewMatrix * vec4( aCanopyNormal, 0.0 ) ).xyz );
        // Hierarchical wind: gentle branch sway + high-frequency maple tip flutter
        float flutter = uv.y * uWindStrength;
        float gust = 0.72 + 0.28 * sin(uTime * 0.55 + aPhase * 0.3);
        float w1 = sin(uTime * 2.0 + aPhase) * flutter * gust;
        float w2 = cos(uTime * 2.9 + aPhase * 1.37) * flutter * 0.65 * gust;
        transformed.x += w1;
        transformed.z += w2;
        transformed.y += sin(uTime * 1.5 + aPhase * 0.8) * flutter * 0.35;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 leafWp = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          leafWp = instanceMatrix * leafWp;
        #endif
        vLeafWorldPos = ( modelMatrix * leafWp ).xyz;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform sampler2D uAutumnMap;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform float uWetness;
        varying float vAutumnMix;
        varying float vSpringTint;
        varying float vCanopyAO;
        varying vec3 vCanopyViewNormal;
        varying vec3 vLeafWorldPos;`,
      )
      .replace(
        '#include <normal_fragment_begin>',
        `#include <normal_fragment_begin>
        // AAA Normal Transfer: blend 68% smooth canopy-volume normal + 32% curved leaf normal
        // Eliminates harsh flat-card lighting seams and creates lush volumetric maple cloud pads!
        normal = normalize( mix( normal, normalize( vCanopyViewNormal ), 0.68 ) );`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec4 greenTexel = texture2D( map, vMapUv );
          vec4 autumnTexel = texture2D( uAutumnMap, vMapUv );
          vec4 blendedLeaf = mix( greenTexel, autumnTexel, smoothstep(0.05, 0.95, vAutumnMix) );
          // Fresh luminous spring lime-chartreuse & delicate coral tip blush
          vec3 springFresh = blendedLeaf.rgb * vec3(1.16, 1.18, 0.82) + vec3(0.05, 0.02, 0.0) * vMapUv.y;
          blendedLeaf.rgb = mix( blendedLeaf.rgb, springFresh, vSpringTint );
          if (vAutumnMix < 0.5) blendedLeaf.a = greenTexel.a;
          else blendedLeaf.a = autumnTexel.a;

          // Rich colored interior canopy Ambient Occlusion (deep emerald/crimson core, luminous outer crown!)
          vec3 aoCoreColor = mix( vec3(0.36, 0.46, 0.28), vec3(0.46, 0.14, 0.10), vAutumnMix );
          vec3 canopyAOCol = mix( aoCoreColor, vec3(1.06), smoothstep(0.35, 1.0, vCanopyAO) );
          blendedLeaf.rgb *= canopyAOCol;

          diffuseColor *= blendedLeaf;
        #endif`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // Subtle waxy maple leaf cuticle specular sheen, enhanced organically during Portland rain!
        roughnessFactor = mix(0.48, 0.24, uWetness * 0.85);`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        // Frostbite Thickness-Modulated Subsurface Translucency (thin lamina glows warmly, thicker veins stay crisp!)
        vec3 leafViewDir = normalize(cameraPosition - vLeafWorldPos);
        vec3 sunDirN = normalize(uSunDir);
        float backLight = pow(clamp(dot(leafViewDir, -sunDirN), 0.0, 1.0), 2.8);
        float wrapLight = clamp(dot(sunDirN, vec3(0.0, 1.0, 0.0)) * 0.55 + 0.45, 0.15, 1.0);
        // Estimate membrane thinness from color brightness & tip proximity (midribs/petioles are darker -> thicker)
        float laminaLuma = dot(diffuseColor.rgb, vec3(0.3, 0.6, 0.1));
        float translucency = smoothstep(0.08, 0.48, laminaLuma) * (0.45 + 0.55 * vCanopyAO);
        vec3 sssTint = mix(vec3(0.48, 0.78, 0.12), vec3(1.0, 0.32, 0.06), vAutumnMix);
        reflectedLight.directDiffuse += diffuseColor.rgb * sssTint * uSunColor * (0.16 + backLight * 0.68) * wrapLight * translucency;`,
      );
  };

  const leafMesh = new THREE.InstancedMesh(leafGeo, leafMat, maxLeafInstances);
  leafMesh.castShadow = true;
  leafMesh.receiveShadow = true;
  leafMesh.frustumCulled = false;
  leafMesh.userData.skipAO = true;
  group.add(leafMesh);

  // Leaf anchor descriptors rebuilt whenever tree topology changes
  interface LeafSlot {
    nodeId: number;
    t: number;
    localOffset: THREE.Vector3;
    baseEuler: THREE.Euler;
    baseScale: number;
    sunExposure: number;
    canopyAO: number;
    canopyNormal: THREE.Vector3;
    seed: number;
    droppedInAutumn: boolean;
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

  /** Computes exact world transforms & smooth Hermite curve points for all tree nodes */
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

    // BFS from roots (parentId === null)
    const roots = state.nodes.filter((n) => n.parentId === null);
    const queue: TreeNodeData[] = [...roots];
    const up = new THREE.Vector3(0, 1, 0);

    while (queue.length > 0) {
      const node = queue.shift()!;
      let startPos: THREE.Vector3;
      let parentQuat: THREE.Quaternion;

      if (node.parentId === null) {
        startPos = new THREE.Vector3(0, soilCenterY - 0.020, 0);
        parentQuat = new THREE.Quaternion();
      } else {
        const pt = transforms.get(node.parentId);
        if (!pt) continue;
        // Interpolate attach point smoothly along parent's curve
        const pts = pt.curvePoints;
        const fIdx = Math.max(0, Math.min(pts.length - 1, node.attachT * (pts.length - 1)));
        const i0 = Math.floor(fIdx);
        const i1 = Math.min(pts.length - 1, i0 + 1);
        const frac = fIdx - i0;
        startPos = pts[i0].clone().lerp(pts[i1], frac);
        parentQuat = pt.worldQuat.clone();
      }

      // Effective local orientation = baseQuat * wireBendQuat
      const localQuat = toQuat(node.baseQuat).multiply(toQuat(node.wireBendQuat));
      const worldQuat = parentQuat.clone().multiply(localQuat).normalize();

      // Build smooth curved 6-point centerline between parent tangent and node direction
      const dir = up.clone().applyQuaternion(worldQuat).normalize();
      const parentDir = up.clone().applyQuaternion(parentQuat).normalize();
      const endPos = startPos.clone().addScaledVector(dir, node.length);

      // Smooth organic curvature control point
      const bendBlend = node.isRoot ? 0.2 : node.attachT > 0.92 ? 0.48 : 0.22;
      const startTangent = parentDir.clone().lerp(dir, 1 - bendBlend).normalize();
      const c1 = startPos.clone().addScaledVector(startTangent, node.length * 0.42);
      const c2 = endPos.clone().addScaledVector(dir, -node.length * 0.38);

      const curve = new THREE.CubicBezierCurve3(startPos, c1, c2, endPos);
      const curvePoints = curve.getPoints(6);

      // Compute tip radius tapering smoothly toward children or fine tip
      const kids = (childrenMap.get(node.id) ?? []).filter((k) => !k.isRoot);
      let tipRadius = node.radius * (node.isRoot ? 0.28 : 0.72);
      if (kids.length > 0 && !node.isRoot) {
        const maxChildRad = Math.max(...kids.map((k) => k.radius));
        tipRadius = Math.max(node.radius * 0.62, Math.min(node.radius * 0.94, maxChildRad * 1.05));
      } else if (node.order >= 3) {
        tipRadius = Math.max(0.0007, node.radius * 0.56);
      }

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
      });

      const allKids = childrenMap.get(node.id);
      if (allKids) {
        for (const k of allKids) queue.push(k);
      }
    }
  }

  /**
   * Builds a 100% seamless continuous organic spline tube along an entire branch chain
   * (e.g. entire S-curve trunk or primary limb), eliminating all segment joints/steps!
   * Uses parallel-transport (Bishop) frames for zero twist and smooth continuous bark UVs.
   */
  function buildChainGeometry(
    chain: TreeNodeData[],
    radialSegs: number,
  ): THREE.BufferGeometry {
    const isMainTrunk = chain[0].parentId === null;
    const isRoot = Boolean(chain[0].isRoot);

    // Collect continuous centerline waypoints and matching radii across the whole chain
    const knots: THREE.Vector3[] = [];
    const knotRadii: number[] = [];

    const firstTf = transforms.get(chain[0].id)!;
    if (isMainTrunk) {
      // Deep vertical subterranean rootstock anchor straight below the soil mound so even extreme 65° cascade trunk bends
      // curve smoothly out of the moss without EVER exposing an open bottom ring or stray polygon!
      knots.push(new THREE.Vector3(0, soilCenterY - 0.056, 0));
      knotRadii.push(firstTf.baseRadius * 1.38);
      knots.push(new THREE.Vector3(0, soilCenterY - 0.016, 0));
      knotRadii.push(firstTf.baseRadius * 1.24);
    } else if (!isRoot) {
      knots.push(firstTf.startPos.clone());
      knotRadii.push(firstTf.baseRadius);
    }

    for (let ci = 0; ci < chain.length; ci++) {
      const node = chain[ci];
      const tf = transforms.get(node.id)!;
      if (isRoot) {
        // Compute pure horizontal outward direction in world XZ so trunk tilt NEVER tilts a root upward!
        const horiz = new THREE.Vector3(tf.endPos.x - tf.startPos.x, 0, tf.endPos.z - tf.startPos.z);
        if (horiz.lengthSq() < 1e-6) horiz.set(1, 0, 0);
        horiz.normalize();
        const rootLen = Math.max(0.038, node.length);

        // 4-point grounded nebari buttress: emerges smoothly from trunk flare, hugs moss, then dives DEEP underground!
        const p0 = new THREE.Vector3(tf.startPos.x, soilCenterY + 0.004, tf.startPos.z);
        const p1 = p0.clone().addScaledVector(horiz, rootLen * 0.36);
        p1.y = soilCenterY - 0.003;
        const p2 = p0.clone().addScaledVector(horiz, rootLen * 0.74);
        p2.y = soilCenterY - 0.018;
        const p3 = p0.clone().addScaledVector(horiz, rootLen * 1.04);
        p3.y = soilCenterY - 0.038;

        knots.push(p0, p1, p2, p3);
        knotRadii.push(
          tf.baseRadius * 1.06,
          tf.baseRadius * 0.74,
          tf.baseRadius * 0.44,
          tf.baseRadius * 0.18,
        );
      } else {
        knots.push(tf.endPos.clone());
        // Smooth continuous radius across chain joints!
        const nextNode = chain[ci + 1];
        const nextR = nextNode ? transforms.get(nextNode.id)!.baseRadius : tf.tipRadius;
        knotRadii.push(nextNode ? (tf.tipRadius + nextR) * 0.5 : tf.tipRadius);
      }
    }

    const curve = new THREE.CatmullRomCurve3(knots, false, 'centripetal', 0.5);
    const totalLen = Math.max(0.01, curve.getLength());
    const samplesPerSeg = isMainTrunk ? 10 : isRoot ? 8 : 7;
    const totalSteps = Math.max(8, chain.length * samplesPerSeg);

    // Write smooth chain sub-curve points back onto each node's transform so copper wire hugs bark 100%!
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
        // Match radii seamlessly at joints
        const rStart = knotRadii[ci + knotOffset];
        const rEnd = knotRadii[ci + 1 + knotOffset];
        tf.baseRadius = rStart;
        tf.tipRadius = rEnd;
      }
    }

    // Parallel-transport (Bishop) frames along the spline — completely twist-free!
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
    const indices: number[] = [];

    let accumDist = 0;
    const seed = chain[0].seed;
    const baseOrder = chain[0].order;
    // Age-driven bark maturation: young saplings start smooth olive-russet/taupe and develop mature gnarled silvery bark over years!
    const ageMaturity = Math.min(1.0, Math.max(0.18, (chain[0].ageDays - 60) / 850));
    const maturityBase =
      (isMainTrunk || isRoot ? 1.0 : Math.max(0.0, 1.0 - (baseOrder - 0.35) * 0.32)) * ageMaturity;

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

      // Smooth Catmull/linear radius interpolation along knotRadii
      const fKnot = u * (knotRadii.length - 1);
      const k0 = Math.min(knotRadii.length - 1, Math.floor(fKnot));
      const k1 = Math.min(knotRadii.length - 1, k0 + 1);
      const frac = fKnot - k0;
      const smoothFrac = frac * frac * (3 - 2 * frac);
      let r = knotRadii[k0] * (1 - smoothFrac) + knotRadii[k1] * smoothFrac;

      // Graceful sculptural root-flare buttress at the base of the trunk (nebari!)
      if (isMainTrunk && u < 0.28) {
        const flare = Math.pow(1 - u / 0.28, 2.0);
        r *= 1 + flare * 0.28;
      } else if (!isMainTrunk && !isRoot && u < 0.14) {
        // Subtle organic branch collar flare into parent limb
        const collar = Math.pow(1 - u / 0.14, 2.0);
        r *= 1 + collar * 0.22;
      }

      const center = points[i];
      const vCoord = accumDist / Math.max(0.032, knotRadii[0] * 4.8);

      // AAA Vertex-Baked Bark Masks:
      // 1) Branch junction socket AO (darkens tight branch crotch collar cleanly)
      const junctionAO = !isMainTrunk && !isRoot && u < 0.16 ? 0.35 + (u / 0.16) * 0.65 : 1.0;
      // 2) Root proximity [0..1] for damp soil darkening & Height-Lerp creeping moss up the nebari
      const heightAboveSoil = center.y - soilCenterY;
      const rootProx = Math.max(0, Math.min(1, 1 - (heightAboveSoil + 0.004) / 0.030));
      // 3) Botanical Acer palmatum bark maturity (mature trunk -> olive-russet smooth young twigs)
      const maturity = Math.max(0, Math.min(1, maturityBase * (1 - u * (isMainTrunk ? 0.22 : 0.38))));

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
        // AAA Silhouette Bark Micro-Displacement (organic gnarled bark ridge contour on trunk & primary limbs!)
        const ridge1 = Math.sin(theta * 3 + accumDist * 28 + seed) * 0.028;
        const ridge2 = Math.cos(theta * 7 - accumDist * 55 + seed * 1.7) * 0.014 * maturity;
        const ridge3 = Math.sin(theta * 11 + accumDist * 95 + seed * 2.3) * 0.008 * maturity;
        localR *= 1 + ridge1 + ridge2 + ridge3;

        positions.push(
          center.x + (N.x * cos + B.x * sin) * localR,
          center.y + (N.y * cos + B.y * sin) * localR,
          center.z + (N.z * cos + B.z * sin) * localR,
        );
        uvs.push(ju, vCoord);
        barkData.push(junctionAO, rootProx, maturity, 0.5 + (ridge1 + ridge2) * 8);
      }
    }

    const stride = radialSegs + 1;
    for (let i = 0; i < totalSteps; i++) {
      for (let j = 0; j < radialSegs; j++) {
        const a = i * stride + j;
        const b = a + 1;
        const c = (i + 1) * stride + j;
        const d = c + 1;
        // Outward-facing CCW winding: (b-a) x (c-a) = (+B) x (+T) = +N (outward)
        indices.push(a, b, c);
        indices.push(b, d, c);
      }
    }

    // Close bottom ring cleanly so an extreme bend can never reveal an open hollow tube
    const botCenterIdx = positions.length / 3;
    const botPt = points[0];
    positions.push(botPt.x, botPt.y, botPt.z);
    uvs.push(0.5, 0.0);
    barkData.push(0.4, 1.0, maturityBase, 0.5);
    for (let j = 0; j < radialSegs; j++) {
      indices.push(j + 1, j, botCenterIdx);
    }

    // Close branch tip cleanly with outward (+T) normal
    const capCenterIdx = positions.length / 3;
    const tipPt = points[totalSteps];
    positions.push(tipPt.x, tipPt.y, tipPt.z);
    uvs.push(0.5, totalLen * 10);
    barkData.push(1.0, 0.0, maturityBase * 0.65, 0.5);
    const lastRingStart = totalSteps * stride;
    for (let j = 0; j < radialSegs; j++) {
      indices.push(lastRingStart + j, lastRingStart + j + 1, capCenterIdx);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setAttribute('aBarkData', new THREE.Float32BufferAttribute(barkData, 4));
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
        if (child.material !== barkMat && child.material !== hitMat && child.material !== budMat && child.material !== sapwoodMat) {
          if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
          else child.material.dispose();
        }
      }
    }
  }

  /** Rebuilds the complete 3D wood skeleton, cut scars, winter buds, hit proxies, and leaf anchor layout */
  function rebuildGeometry(state: BonsaiSaveState, seasonInfo: SeasonInfo) {
    computeTransforms(state);

    clearGroup(woodGroup);
    clearGroup(scarGroup);
    clearGroup(budGroup);
    clearGroup(hitGroup);
    hitMeshes.clear();

    // Merge all continuous smooth bark chains into one draw call for buttery 60fps shadows & rendering!
    const allPos: number[] = [];
    const allNorm: number[] = [];
    const allUv: number[] = [];
    const allBarkData: number[] = [];
    const allIdx: number[] = [];
    let vertBase = 0;

    // Partition tree into continuous chains (continuation child with attachT >= 0.92 & largest radius continues chain!)
    const continuedBy = new Map<number, number>();
    const isContinuation = new Set<number>();
    for (const node of state.nodes) {
      if (node.isRoot) continue;
      const kids = (childrenMap.get(node.id) ?? []).filter(
        (k) => !k.isRoot && k.attachT >= 0.92 && k.order === node.order,
      );
      if (kids.length > 0) {
        kids.sort((a, b) => b.radius - a.radius);
        continuedBy.set(node.id, kids[0].id);
        isContinuation.add(kids[0].id);
      }
    }

    // Build chains in ascending order (0=trunk -> 1=primary -> 2=secondary -> 3=twig -> roots)
    // so every lateral child attaches cleanly to its parent's FINAL smoothed centerline spline!
    const chainStarts = state.nodes
      .filter((n) => !isContinuation.has(n.id) && transforms.has(n.id))
      .sort((a, b) => (a.isRoot ? 99 : a.order) - (b.isRoot ? 99 : b.order));

    for (const node of chainStarts) {
      // Snap lateral child startPos cleanly onto its parent's final smoothed centerline (zero gap or offset!)
      if (node.parentId !== null) {
        const parentTf = transforms.get(node.parentId);
        const selfTf = transforms.get(node.id);
        if (parentTf && selfTf && parentTf.curvePoints.length >= 2) {
          const pts = parentTf.curvePoints;
          const fIdx = Math.max(0, Math.min(pts.length - 1, node.attachT * (pts.length - 1)));
          const i0 = Math.floor(fIdx);
          const i1 = Math.min(pts.length - 1, i0 + 1);
          const snappedStart = pts[i0].clone().lerp(pts[i1], fIdx - i0);
          const delta = snappedStart.clone().sub(selfTf.startPos);
          if (delta.lengthSq() > 1e-9) {
            // Shift this subtree's cached points cleanly so connected children stay attached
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

      const radSegs = node.order === 0 ? 22 : node.isRoot ? 12 : node.order === 1 ? 14 : 9;
      const chainGeo = buildChainGeometry(chain, radSegs);

      const p = chainGeo.attributes.position;
      const n = chainGeo.attributes.normal;
      const uv = chainGeo.attributes.uv;
      const bd = chainGeo.attributes.aBarkData;
      const idx = chainGeo.index!;

      for (let i = 0; i < p.count; i++) {
        allPos.push(p.getX(i), p.getY(i), p.getZ(i));
        allNorm.push(n.getX(i), n.getY(i), n.getZ(i));
        allUv.push(uv.getX(i), uv.getY(i));
        allBarkData.push(bd.getX(i), bd.getY(i), bd.getZ(i), bd.getW(i));
      }
      for (let i = 0; i < idx.count; i++) {
        allIdx.push(idx.getX(i) + vertBase);
      }
      vertBase += p.count;
      chainGeo.dispose();
    }

    // Delicate realistic ovoid Japanese Maple dormant buds (subtle burgundy-brown)
    const budGeo = new THREE.SphereGeometry(0.0012, 6, 5);
    budGeo.scale(0.75, 1.55, 0.75);
    budGeo.translate(0, 0.0014, 0);

    // Build hit proxies, cut scars, and winter buds using updated smooth spline transforms
    for (const node of state.nodes) {
      const tf = transforms.get(node.id);
      if (!tf) continue;

      // Raycast hit cylinder (generous radius on slender sapling segments so grabbing & bending feels effortless!)
      if (!node.isRoot) {
        const hitR = node.parentId === null
          ? Math.max(0.018, tf.baseRadius * 1.85)
          : Math.max(0.0085, tf.baseRadius * 1.9);
        const segVec = tf.endPos.clone().sub(tf.startPos);
        const segLen = Math.max(0.008, segVec.length());
        const hGeo = new THREE.CylinderGeometry(hitR * 0.85, hitR * (node.parentId === null ? 1.35 : 1.0), segLen, 7, 1);
        hGeo.translate(0, segLen / 2, 0);
        const hitMesh = new THREE.Mesh(hGeo, hitMat);
        hitMesh.position.copy(tf.startPos);
        hitMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), segVec.normalize());
        hitMesh.userData = { nodeId: node.id, isBaseRoot: node.parentId === null };
        hitGroup.add(hitMesh);
        hitMeshes.set(node.id, hitMesh);

        // Extra wide nebari collar hit disc at the very base root so clicking anywhere on the root flare catches cleanly!
        if (node.parentId === null) {
          const collarGeo = new THREE.CylinderGeometry(0.036, 0.044, 0.024, 12, 1);
          const collarMesh = new THREE.Mesh(collarGeo, hitMat);
          collarMesh.position.set(tf.startPos.x, tf.startPos.y + 0.012, tf.startPos.z);
          collarMesh.userData = { nodeId: node.id, isBaseRoot: true };
          hitGroup.add(collarMesh);
        }
      }

      // Pale sapwood pruning cut scar (weathers gradually into gray callus over 65 sim days)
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

      // Delicate dormant terminal maple buds
      const nonRootKids = (childrenMap.get(node.id) ?? []).filter((k) => !k.isRoot);
      if (!node.isRoot && !node.pruned && nonRootKids.length === 0 && node.order >= 2) {
        const bud = new THREE.Mesh(budGeo, budMat);
        bud.position.copy(tf.endPos);
        bud.quaternion.copy(tf.worldQuat);
        budGroup.add(bud);
      }
    }

    // Ensure raycast hit cylinders have immediate up-to-date world matrices even before the next render frame!
    hitGroup.updateMatrixWorld(true);

    const mergedGeo = new THREE.BufferGeometry();
    mergedGeo.setAttribute('position', new THREE.Float32BufferAttribute(allPos, 3));
    mergedGeo.setAttribute('normal', new THREE.Float32BufferAttribute(allNorm, 3));
    mergedGeo.setAttribute('uv', new THREE.Float32BufferAttribute(allUv, 2));
    mergedGeo.setAttribute('aBarkData', new THREE.Float32BufferAttribute(allBarkData, 4));
    mergedGeo.setIndex(allIdx);

    const woodMesh = new THREE.Mesh(mergedGeo, barkMat);
    woodMesh.castShadow = true;
    woodMesh.receiveShadow = true;
    woodGroup.add(woodMesh);

    // --- Rebuild Leaf Anchor Layout across Outer Twigs & Secondary Shoots ---
    leafSlots = [];
    let maxY = soilCenterY + 0.1;
    for (const tf of transforms.values()) {
      if (tf.endPos.y > maxY) maxY = tf.endPos.y;
    }

    for (const node of state.nodes) {
      if (node.isRoot) continue;
      const tf = transforms.get(node.id);
      if (!tf) continue;

      const rand = seededRandom(node.seed + 911);
      const kids = (childrenMap.get(node.id) ?? []).filter((k) => !k.isRoot);
      const isTerminal = kids.length === 0;

      // Authentic Japanese Maple foliage: leaves ONLY grow on slender, unpruned twigs/sprigs —
      // never on trunk segments, never on trimmed branches, and never on thick woody interior limbs!
      if (node.order === 0) continue;
      if (node.pruned) continue;
      if (node.radius > 0.0038) continue;
      if (!isTerminal && (node.order < 2 || node.radius > 0.0026)) continue;

      // Dense, layered horizontal Japanese Maple foliage pads on twigs; delicate crisp pairs on young sapling shoots!
      const clusterCount =
        node.order <= 1
          ? isTerminal
            ? 4
            : 2
          : isTerminal
            ? node.order >= 3
              ? 7
              : 5
            : node.order === 2
              ? 3
              : 4;

      for (let i = 0; i < clusterCount; i++) {
        if (leafSlots.length >= maxLeafInstances) break;
        const t = isTerminal ? 0.32 + (i / Math.max(1, clusterCount - 1)) * 0.72 : 0.25 + rand() * 0.7;
        const angle = rand() * Math.PI * 2;
        const spreadR = (0.006 + rand() * 0.022) * (isTerminal ? 1.1 : 0.75);
        const localOffset = new THREE.Vector3(
          Math.cos(angle) * spreadR,
          (rand() - 0.32) * 0.012,
          Math.sin(angle) * spreadR,
        );

        // Compute volumetric crown-normal & interior depth AO (Guerrilla / SpeedTree Normal Transfer!)
        const samplePos = tf.startPos.clone().lerp(tf.endPos, Math.min(1, t)).add(localOffset);
        const hNorm = Math.max(0, Math.min(1, (samplePos.y - (soilCenterY + 0.08)) / Math.max(0.18, maxY - soilCenterY)));
        const rNorm = Math.min(1, Math.hypot(samplePos.x, samplePos.z) / 0.17);
        const sunExposure = Math.min(1, hNorm * 0.62 + rNorm * 0.38 + (rand() - 0.5) * 0.22);

        // Local pad volumetric normal: points smoothly outward & upward from the twig/pad center!
        const padCenter = tf.startPos.clone().lerp(tf.endPos, 0.55);
        padCenter.y -= 0.022;
        const crownRef = new THREE.Vector3(0, soilCenterY + (maxY - soilCenterY) * 0.56, 0);
        const padOut = samplePos.clone().sub(padCenter).normalize();
        const crownOut = samplePos.clone().sub(crownRef).normalize();
        const canopyNormal = padOut.multiplyScalar(0.55).addScaledVector(crownOut, 0.45);
        canopyNormal.y += 0.38;
        canopyNormal.normalize();

        // Depth-in-canopy Ambient Occlusion: shadowed core near inner branches (0.44), luminous sun-kissed tips (1.0)
        const canopyAO = Math.max(0.42, Math.min(1.0, 0.42 + hNorm * 0.34 + rNorm * 0.26 + (isTerminal ? 0.1 : -0.06)));

        // Slight organic brightness/hue jitter per cluster so canopy has painterly photographic depth
        const shade = 0.86 + rand() * 0.24;
        const colorJitter = new THREE.Color(shade, shade * (0.97 + rand() * 0.06), shade * (0.94 + rand() * 0.08));

        leafSlots.push({
          nodeId: node.id,
          t: Math.min(1.04, t),
          localOffset,
          baseEuler: new THREE.Euler(
            (rand() - 0.5) * 0.52,
            rand() * Math.PI * 2,
            (rand() - 0.5) * 0.45,
          ),
          baseScale: 0.72 + rand() * 0.54,
          sunExposure,
          canopyAO,
          canopyNormal,
          seed: node.seed + i * 31,
          droppedInAutumn: false,
          colorJitter,
        });
      }
    }

    updateFoliageMatrices(seasonInfo);
  }

  const dummy = new THREE.Object3D();
  const tmpPos = new THREE.Vector3();

  function updateFoliageMatrices(seasonInfo: SeasonInfo) {
    const isWinter = seasonInfo.season === 'winter';
    const isSpring = seasonInfo.season === 'spring';
    const isAutumn = seasonInfo.season === 'autumn';

    // Spring fresh bright tint fades out by end of Spring
    const springTintBase = isSpring ? Math.max(0, 1 - seasonInfo.seasonProgress * 1.15) * 0.72 : 0;

    for (let i = 0; i < maxLeafInstances; i++) {
      const slot = leafSlots[i];
      if (!slot || isWinter) {
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        leafMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }

      const tf = transforms.get(slot.nodeId);
      if (!tf) {
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        leafMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }

      // Per-leaf staggered autumn color wave (sun-exposed outer leaves turn scarlet first!)
      const leafAutumnThreshold = 0.14 + (1 - slot.sunExposure) * 0.42;
      const autumnMix = isAutumn
        ? smoothstep(leafAutumnThreshold - 0.18, leafAutumnThreshold + 0.34, seasonInfo.autumnFactor)
        : seasonInfo.autumnFactor * 0.25 * slot.sunExposure;

      // Per-leaf staggered autumn leaf drop (leaves detach progressively in mid-to-late autumn!)
      const dropThreshold = 0.42 + (1 - slot.sunExposure) * 0.32 + ((slot.seed % 100) / 100) * 0.26;
      const shouldDrop = isAutumn && seasonInfo.seasonProgress > dropThreshold;

      let scale = slot.baseScale * seasonInfo.foliageScale;
      if (isSpring) {
        // Staggered spring bud-break
        const openDelay = ((slot.seed % 100) / 100) * 0.28;
        const localOpen = smoothstep(openDelay, openDelay + 0.42, seasonInfo.seasonProgress);
        scale = slot.baseScale * (0.06 + localOpen * 0.94);
      } else if (shouldDrop) {
        scale = 0;
      }

      tmpPos.copy(tf.startPos).lerp(tf.endPos, Math.min(1, slot.t)).add(slot.localOffset);
      dummy.position.copy(tmpPos);
      dummy.rotation.copy(slot.baseEuler);
      dummy.scale.setScalar(scale);
      dummy.updateMatrix();

      leafMesh.setMatrixAt(i, dummy.matrix);
      leafMesh.setColorAt(i, slot.colorJitter);

      autumnArr[i] = autumnMix;
      phaseArr[i] = (slot.seed % 628) * 0.01;
      springArr[i] = springTintBase;
      canopyAOArr[i] = slot.canopyAO;
      canopyNormalArr[i * 3] = slot.canopyNormal.x;
      canopyNormalArr[i * 3 + 1] = slot.canopyNormal.y;
      canopyNormalArr[i * 3 + 2] = slot.canopyNormal.z;
    }

    leafMesh.instanceMatrix.needsUpdate = true;
    if (leafMesh.instanceColor) leafMesh.instanceColor.needsUpdate = true;
    autumnAttr.needsUpdate = true;
    phaseAttr.needsUpdate = true;
    springAttr.needsUpdate = true;
    canopyAOAttr.needsUpdate = true;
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
    leafUniforms.uTime.value += dt;
    leafUniforms.uWetness.value = wetness;
    barkUniforms.uWetness.value = wetness;
    barkUniforms.uFrost.value = seasonInfo.frostFactor;
    if (sunDir) leafUniforms.uSunDir.value.copy(sunDir).normalize();
    if (sunColor) leafUniforms.uSunColor.value.copy(sunColor);
    // Breeze slightly brisker in Autumn
    leafUniforms.uWindStrength.value = seasonInfo.season === 'autumn' ? 0.0072 : 0.0042;

    // Refresh foliage matrices smoothly when season progress moves
    const key = `${seasonInfo.season}_${Math.round(seasonInfo.seasonProgress * 120)}`;
    if (key !== lastSeasonKey) {
      lastSeasonKey = key;
      updateFoliageMatrices(seasonInfo);
    }

    // Periodically spawn fluttering 3D autumn leaves detaching from the maple canopy!
    if (seasonInfo.season === 'autumn' && seasonInfo.seasonProgress > 0.25 && onLeafFall && leafSlots.length > 0) {
      lastLeafFallCheck += dt;
      const interval = seasonInfo.seasonProgress > 0.55 ? 0.35 : 0.95;
      if (lastLeafFallCheck >= interval) {
        lastLeafFallCheck = 0;
        const pick = leafSlots[Math.floor(Math.random() * leafSlots.length)];
        const tf = transforms.get(pick.nodeId);
        if (tf) {
          const p = tf.startPos.clone().lerp(tf.endPos, Math.min(1, pick.t)).add(pick.localOffset);
          const autumnPalette = ['#c92d1c', '#de4e1e', '#e87c24', '#d4a12a', '#a82218'];
          const col = new THREE.Color(autumnPalette[Math.floor(Math.random() * autumnPalette.length)]);
          onLeafFall(p, col);
        }
      }
    }

    // Animate any pruned branch clippings tumbling down and cleanly vanishing as soon as they hit the soil or cedar table
    for (let i = clippings.length - 1; i >= 0; i--) {
      const c = clippings[i];
      c.life += dt;
      if (!c.settled) {
        c.vel.y -= 3.2 * dt;
        c.mesh.position.addScaledVector(c.vel, dt);
        c.mesh.rotation.x += c.angVel.x * dt;
        c.mesh.rotation.y += c.angVel.y * dt;
        c.mesh.rotation.z += c.angVel.z * dt;

        // Check contact with pot soil surface OR outdoor cedar wood table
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
   * Simulates biological bonsai growth over `deltaDays` simulated days:
   * - Shoot elongation & organic ramification in Spring/Summer
   * - Leonardo da Vinci pipe-model trunk & limb thickening over years
   * - Wood-setting (lignification) of copper-wired bent branches into permanent shape!
   * - Wire-bite accumulation if copper wire is left on too long while thickening
   * Returns true if geometry changed and should be rebuilt.
   */
  function simulateGrowth(state: BonsaiSaveState, deltaDays: number, seasonInfo: SeasonInfo): boolean {
    if (deltaDays <= 0) return false;

    let geometryDirty = false;
    const isGrowingSeason = seasonInfo.season === 'spring' || seasonInfo.season === 'summer';
    const seasonVigor =
      seasonInfo.season === 'spring'
        ? 1.15
        : seasonInfo.season === 'summer'
          ? 0.72
          : seasonInfo.season === 'autumn'
            ? 0.14
            : 0.02;

    // Healthy moisture boosts growth; very dry soil slows growth cleanly (never kills your daily companion!)
    const waterFactor = 0.35 + Math.min(1, state.soilMoisture * 1.25) * 0.65;
    const effectiveGrowthDays = deltaDays * seasonVigor * waterFactor;

    const maxNodes = 210;
    const childCounts = new Map<number, number>();
    for (const n of state.nodes) {
      if (n.parentId !== null && !n.isRoot) {
        childCounts.set(n.parentId, (childCounts.get(n.parentId) ?? 0) + 1);
      }
    }

    const newNodes: TreeNodeData[] = [];

    // Ensure world transforms are fresh for exact 3D segment-to-segment collision checks!
    if (transforms.size !== state.nodes.length) {
      computeTransforms(state);
    }

    // Spatial registry of live 3D branch capsules [start, end, radius, id, parentId] for collision avoidance
    interface SegCapsule {
      id: number;
      parentId: number | null;
      start: THREE.Vector3;
      end: THREE.Vector3;
      radius: number;
    }
    const capsules: SegCapsule[] = [];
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

    const upVec = new THREE.Vector3(0, 1, 0);

    /** Returns minimum clearance margin (negative = collision!) against all non-adjacent segments & soil */
    function checkSegmentClearance(
      segStart: THREE.Vector3,
      segEnd: THREE.Vector3,
      segRadius: number,
      selfId: number,
      parentId: number | null,
      grandParentId: number | null,
      minGap: number,
    ): { clear: boolean; minMargin: number; blockerCenter: THREE.Vector3 | null } {
      // Never grow downward into the pot/soil or below table
      if (segEnd.y < soilCenterY + 0.022) {
        return {
          clear: false,
          minMargin: segEnd.y - (soilCenterY + 0.022),
          blockerCenter: new THREE.Vector3(segEnd.x, soilCenterY, segEnd.z),
        };
      }

      // Skip base 15% of candidate segment so it doesn't collide with sibling forks right at the same node collar
      const checkStart = segStart.clone().lerp(segEnd, 0.22);
      let minMargin = 999;
      let blockerCenter: THREE.Vector3 | null = null;

      for (const cap of capsules) {
        if (
          cap.id === selfId ||
          cap.id === parentId ||
          cap.id === grandParentId ||
          cap.parentId === selfId ||
          (parentId !== null && cap.parentId === parentId && cap.start.distanceToSquared(segStart) < 0.00025)
        ) {
          continue;
        }
        const dist = segmentToSegmentDist(checkStart, segEnd, cap.start, cap.end);
        const required = segRadius + cap.radius + minGap;
        const margin = dist - required;
        if (margin < minMargin) {
          minMargin = margin;
          if (margin < 0) {
            blockerCenter = cap.start.clone().lerp(cap.end, 0.5);
          }
        }
      }
      return { clear: minMargin >= 0, minMargin, blockerCenter };
    }

    for (const node of state.nodes) {
      node.ageDays += deltaDays;
      if (node.pruned) {
        node.cutAgeDays += deltaDays;
      }

      if (node.isRoot) {
        // Surface nebari roots slowly thicken proportionally with the trunk
        if (effectiveGrowthDays > 0) {
          node.radius = Math.min(0.015, node.radius + effectiveGrowthDays * 0.0000045);
        }
        continue;
      }

      // 1. Copper-wire lignification (wood-setting): wired bends gradually become permanent wood!
      if (node.wire && effectiveGrowthDays > 0) {
        const bq = toQuat(node.wireBendQuat);
        const hasBend = Math.abs(bq.w) < 0.99995;
        if (hasBend) {
          const setRate = Math.min(1, effectiveGrowthDays / 85); // ~85 active growing days to fully set!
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

        // Track wire-bite if branch thickens significantly past wrapRadius
        const growthRatio = (node.radius - node.wire.wrapRadius) / Math.max(0.001, node.wire.wrapRadius);
        if (growthRatio > 0.14) {
          node.wireBite = Math.min(1, (growthRatio - 0.14) * 2.4);
        }
      }

      // 2. Collision-Aware Shoot Elongation (halts or gently deflects if approaching another branch/trunk!)
      if (isGrowingSeason && !node.pruned && node.length < node.targetLength) {
        const prevLen = node.length;
        const proposedLen = Math.min(node.targetLength, node.length + effectiveGrowthDays * 0.00055);
        const tf = transforms.get(node.id);
        let allowGrow = true;

        if (tf && node.order >= 1) {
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
            0.011,
          );
          if (!res.clear) {
            // Stop extending into another branch (authentic botanical crown shyness!)
            allowGrow = false;
            node.targetLength = node.length;
          }
        }

        if (allowGrow) {
          node.length = proposedLen;
          if (Math.abs(node.length - prevLen) > 0.0004) {
            geometryDirty = true;
            // Update capsule tip for subsequent collision checks this frame
            const cap = capsules.find((c) => c.id === node.id);
            if (cap && tf) {
              const dir = upVec.clone().applyQuaternion(tf.worldQuat).normalize();
              cap.end.copy(tf.startPos).addScaledVector(dir, node.length);
            }
          }
        }
      }

      // 3. Collision-Aware New Bud Break & Ramification (tests multiple 3D directions, picks open sunlit space!)
      if (
        isGrowingSeason &&
        state.nodes.length + newNodes.length < maxNodes &&
        node.order <= 4
      ) {
        const kids = childCounts.get(node.id) ?? 0;
        const isUpperTrunk = node.order === 0 && node.parentId !== null;
        const canSprout =
          (isUpperTrunk && kids < 2 && node.ageDays > 160) ||
          (node.order >= 1 && !node.pruned && kids === 0 && node.length >= node.targetLength * 0.9 && node.ageDays > 40) ||
          (node.order >= 1 && node.budPotential > 0.72 && kids < 3);

        if (canSprout) {
          const sproutChance =
            (isUpperTrunk ? 0.0085 : node.budPotential > 0.72 ? 0.048 : 0.015) * effectiveGrowthDays;
          const rand = seededRandom(Math.floor(state.totalSimDays * 13) + node.seed);
          const hostTf = transforms.get(node.id);
          if (hostTf && rand() < sproutChance) {
            const pairCount =
              !isUpperTrunk && kids === 0 && state.nodes.length + newNodes.length + 2 <= maxNodes ? 2 : 1;
            let spawnedHere = 0;

            for (let p = 0; p < pairCount; p++) {
              const attachT = isUpperTrunk ? 0.45 + rand() * 0.45 : node.pruned ? 0.72 + rand() * 0.18 : 0.96;
              const candStart = hostTf.startPos.clone().lerp(hostTf.endPos, attachT);
              const newLen = isUpperTrunk
                ? 0.044 + rand() * 0.018
                : Math.max(0.020, node.length * (0.76 + rand() * 0.18));
              const newRad = Math.max(0.0012, node.radius * (isUpperTrunk ? 0.52 : 0.64));

              // Try up to 6 candidate growth directions, choosing the highest collision-free clearance!
              let bestQuat: QuatTuple | null = null;
              let bestMargin = -999;
              let bestEnd: THREE.Vector3 | null = null;

              for (let attempt = 0; attempt < 6; attempt++) {
                const side = isUpperTrunk
                  ? ((state.nextNodeId + attempt) % 2 === 0 ? 1 : -1)
                  : p === 0
                    ? 1
                    : -1;
                const yawSpread = attempt * 0.52 * (attempt % 2 === 0 ? 1 : -1);
                const yaw =
                  (isUpperTrunk ? side * (0.4 + rand() * 0.9) : side * (0.45 + rand() * 0.35)) + yawSpread;
                const pitch = (isUpperTrunk ? 0.16 + rand() * 0.25 : 0.18 + rand() * 0.24) + (attempt >= 3 ? -0.18 : 0);
                const roll = isUpperTrunk
                  ? side * (0.72 + rand() * 0.34)
                  : side * (0.14 + rand() * 0.22);

                const qTuple = eulerToQuatTuple(pitch, yaw, roll);
                const candWorldQ = hostTf.worldQuat.clone().multiply(toQuat(qTuple)).normalize();
                const candDir = upVec.clone().applyQuaternion(candWorldQ).normalize();
                const candEnd = candStart.clone().addScaledVector(candDir, newLen);

                // Prefer outward phototropic growth away from trunk center (0, y, 0)
                const radialBonus = Math.hypot(candEnd.x, candEnd.z) * 0.08 + Math.max(0, candDir.y) * 0.015;
                const check = checkSegmentClearance(
                  candStart,
                  candEnd,
                  newRad,
                  -1,
                  node.id,
                  node.parentId,
                  0.016,
                );
                if (check.clear && check.minMargin + radialBonus > bestMargin) {
                  bestMargin = check.minMargin + radialBonus;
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
                  length: newLen * 0.30, // Starts as small extending spring shoot!
                  targetLength: newLen,
                  radius: newRad,
                  order: node.order + 1,
                  ageDays: 0,
                  vigor: 0.9,
                  pruned: false,
                  cutAgeDays: 999,
                  budPotential: 0.42,
                  wire: null,
                  wireBite: 0,
                  seed: state.seed + id * 173,
                });
                // Reserve full target-length capsule immediately so sibling shoots don't collide!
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

    // 4. Leonardo da Vinci pipe-model radial thickening (vigorous sapling -> stately mature trunk over years!)
    if (effectiveGrowthDays > 0.02) {
      const cambiumGain = effectiveGrowthDays * 0.0000095;
      // Sort deepest-first (descending order)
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
        const maxCap = n.order === 0 ? 0.032 : n.order === 1 ? 0.016 : n.order === 2 ? 0.009 : 0.005;
        const kids = localKids.get(n.id);
        if (!kids || kids.length === 0) {
          n.radius = Math.min(maxCap, n.radius + cambiumGain * 0.55);
        } else {
          // Pipe law: r^2.3 = sum(child_r^2.3)
          let sumPow = 0;
          for (const k of kids) sumPow += Math.pow(k.radius, 2.3);
          const pipeTarget = Math.pow(sumPow, 1 / 2.3) * 1.04;
          const grown = n.radius + cambiumGain * (n.order === 0 ? 1.35 : 0.95);
          n.radius = Math.min(maxCap, Math.max(grown, n.radius + (pipeTarget - n.radius) * Math.min(1, effectiveGrowthDays * 0.03)));
        }
        if (Math.abs(n.radius - oldR) > 0.00018) {
          geometryDirty = true;
        }
      }
    }

    return geometryDirty;
  }

  /**
   * Prunes a branch node cleanly using the bonsai shears:
   * - Removes distal subtree (or shortens this segment if cut mid-branch)
   * - Spawns a 3D falling clipping that tumbles onto the wood table
   * - Releases apical dominance (boosts back-budding on parent nodes!)
   */
  function pruneNode(state: BonsaiSaveState, nodeId: number, cutT = 0.25): boolean {
    const target = state.nodes.find((n) => n.id === nodeId);
    if (!target || target.isRoot) return false;
    // Protect the main lower trunk base so the player cannot erase the entire tree
    if (target.parentId === null) return false;

    const tf = transforms.get(nodeId);
    const descendants = new Set(getDescendantIds(nodeId));

    // Spawn a realistic falling wood clipping tumbling from the cut point onto the cedar table!
    if (tf) {
      const clipGroup = new THREE.Group();
      const twigGeo = new THREE.CylinderGeometry(tf.tipRadius, tf.baseRadius, Math.max(0.025, target.length), 7);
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

    // If cutting past 35% of a substantial segment, keep a short stub & mark pruned; else remove node cleanly!
    if (cutT > 0.35 && target.length > 0.036 && target.order <= 2) {
      descendants.delete(nodeId);
      target.length = Math.max(0.016, target.length * cutT);
      target.targetLength = target.length;
      target.pruned = true;
      target.cutAgeDays = 0;
      target.budPotential = 1.0; // Triggers vigorous back-budding!
      state.nodes = state.nodes.filter((n) => !descendants.has(n.id));
    } else {
      state.nodes = state.nodes.filter((n) => !descendants.has(n.id));
      if (parent) {
        parent.budPotential = Math.min(1.0, parent.budPotential + 0.65);
        // If parent has no remaining non-root children, mark parent tip pruned with pale cut scar
        const remainingKids = state.nodes.filter((n) => n.parentId === parent.id && !n.isRoot);
        if (remainingKids.length === 0) {
          parent.pruned = true;
          parent.cutAgeDays = 0;
        }
      }
    }

    // Also boost grandparent bud vigor slightly (authentic auxin release!)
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
