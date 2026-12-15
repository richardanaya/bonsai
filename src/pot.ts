import * as THREE from 'three';
import { SeasonInfo, seededRandom } from './types';
import {
  createAkadamaSoilTextures,
  createMossTextures,
  createTokonameCeramicTextures,
} from './textures';

export interface BonsaiPotSystem {
  group: THREE.Group;
  /** World Y at the center of the soil mound where the bonsai trunk emerges */
  soilCenterY: number;
  /** Mesh used for watering raycast target */
  soilMesh: THREE.Mesh;
  /** Updates soil moisture darkening, seasonal moss hue & winter frost */
  updatePotState: (moisture: number, seasonInfo: SeasonInfo) => void;
  /** Emits gentle water droplets when watering */
  triggerWaterSplash: (worldPoint: THREE.Vector3) => void;
  updateEffects: (dt: number) => void;
}

/**
 * Builds an authentic Japanese Tokoname oval-rectangular stoneware bonsai pot with:
 * - Flared subtle lip/rim, gracefully tapered belly, recessed foot band
 * - 4 sculpted cloud feet lifting the pot off the cedar table for real contact shadows
 * - Mounded Akadama/Kanuma/lava soil bed with 500+ instanced 3D clay & volcanic pebbles
 * - Velvety cushion moss patches hugging the soil mound & nebari zone
 */
export function createBonsaiPot(scene: THREE.Scene, seed = 42): BonsaiPotSystem {
  const group = new THREE.Group();
  scene.add(group);

  const rand = seededRandom(seed + 777);

  // Pot dimensions (realistic Japanese shohin/chuhin bonsai pot ~29cm x 21cm x 8.5cm)
  const potRx = 0.145; // half-width X
  const potRz = 0.106; // half-depth Z
  const footH = 0.013;
  const bodyH = 0.078;
  const rimY = footH + bodyH; // ~0.091m

  const ceramicTex = createTokonameCeramicTextures();
  const ceramicMat = new THREE.MeshStandardMaterial({
    map: ceramicTex.map,
    normalMap: ceramicTex.normalMap,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughnessMap: ceramicTex.roughnessMap,
    roughness: 0.72,
    metalness: 0.04,
  });

  // -------------------------------------------------------------------------
  // 1. Sculpted Superellipse-Oval Tokoname Ceramic Body (hand-thrown profile!)
  // -------------------------------------------------------------------------
  // Profile points from inner bottom -> inner wall -> rounded flared rim -> outer wall -> outer base -> foot recess
  const profile: Array<{ rScale: number; y: number; v: number }> = [
    { rScale: 0.74, y: footH + 0.012, v: 0.0 },
    { rScale: 0.82, y: footH + 0.045, v: 0.12 },
    { rScale: 0.90, y: rimY - 0.004, v: 0.24 },
    { rScale: 0.96, y: rimY + 0.0045, v: 0.30 }, // inner lip crest
    { rScale: 1.035, y: rimY + 0.004, v: 0.36 }, // outer flared lip top
    { rScale: 1.045, y: rimY - 0.0045, v: 0.42 }, // outer lip edge
    { rScale: 1.005, y: rimY - 0.011, v: 0.48 }, // subtle neck groove under lip
    { rScale: 0.99, y: footH + bodyH * 0.56, v: 0.64 }, // gentle belly
    { rScale: 0.935, y: footH + 0.016, v: 0.82 }, // lower taper
    { rScale: 0.90, y: footH + 0.004, v: 0.90 }, // base fillet
    { rScale: 0.84, y: footH, v: 0.96 }, // underside
    { rScale: 0.05, y: footH, v: 1.0 }, // close underside
  ];

  const radialSegs = 68;
  const ringCount = profile.length;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // Rounded-rectangle superellipse (n = 3.2 gives classic Tokoname oval-rect grace!)
  const superN = 3.15;
  function superEllipsePoint(theta: number): { x: number; z: number } {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const sx = Math.sign(c) * Math.pow(Math.abs(c), 2 / superN);
    const sz = Math.sign(s) * Math.pow(Math.abs(s), 2 / superN);
    return { x: sx * potRx, z: sz * potRz };
  }

  for (let ri = 0; ri < ringCount; ri++) {
    const p = profile[ri];
    for (let si = 0; si <= radialSegs; si++) {
      const u = si / radialSegs;
      const theta = u * Math.PI * 2;
      const pt = superEllipsePoint(theta);
      // Tiny organic kiln firing imperfection (0.35mm) so it feels genuinely handmade
      const handWobble = 1 + Math.sin(theta * 3 + ri * 0.5) * 0.0025 + Math.cos(theta * 5) * 0.0015;
      positions.push(pt.x * p.rScale * handWobble, p.y, pt.z * p.rScale * handWobble);
      uvs.push(u * 2.0, p.v);
    }
  }

  const stride = radialSegs + 1;
  for (let ri = 0; ri < ringCount - 1; ri++) {
    for (let si = 0; si < radialSegs; si++) {
      const a = ri * stride + si;
      const b = a + 1;
      const c = (ri + 1) * stride + si;
      const d = c + 1;
      indices.push(a, b, c);
      indices.push(b, d, c);
    }
  }

  const potGeo = new THREE.BufferGeometry();
  potGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  potGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  potGeo.setIndex(indices);
  potGeo.computeVertexNormals();

  const potMesh = new THREE.Mesh(potGeo, ceramicMat);
  potMesh.castShadow = true;
  potMesh.receiveShadow = true;
  group.add(potMesh);

  // Subtle decorative horizontal recessed line band around the pot's upper shoulder
  const bandGeo = new THREE.TorusGeometry(1, 0.0018, 8, 64);
  const bandPositions = bandGeo.attributes.position;
  for (let i = 0; i < bandPositions.count; i++) {
    const bx = bandPositions.getX(i);
    const by = bandPositions.getY(i);
    const bz = bandPositions.getZ(i);
    const theta = Math.atan2(by, bx);
    const radialOffset = Math.hypot(bx, by) - 1;
    const pt = superEllipsePoint(theta);
    const scale = 1.008 + radialOffset;
    bandPositions.setXYZ(i, pt.x * scale, rimY - 0.0115 + bz, pt.z * scale);
  }
  bandGeo.computeVertexNormals();
  const bandMesh = new THREE.Mesh(bandGeo, ceramicMat);
  bandMesh.castShadow = true;
  group.add(bandMesh);

  // 4 Sculpted Corner Cloud Feet (lifting the pot cleanly onto the table at y = 0)
  const footShape = new THREE.Shape();
  footShape.moveTo(-0.022, 0);
  footShape.lineTo(0.022, 0);
  footShape.quadraticCurveTo(0.024, 0.008, 0.016, footH + 0.005);
  footShape.lineTo(-0.016, footH + 0.005);
  footShape.quadraticCurveTo(-0.024, 0.008, -0.022, 0);
  const footGeo = new THREE.ExtrudeGeometry(footShape, {
    depth: 0.015,
    bevelEnabled: true,
    bevelThickness: 0.0025,
    bevelSize: 0.002,
    bevelSegments: 2,
  });
  footGeo.translate(0, 0, -0.0075);

  const footAngles = [Math.PI * 0.22, Math.PI * 0.78, Math.PI * 1.22, Math.PI * 1.78];
  for (const ang of footAngles) {
    const pt = superEllipsePoint(ang);
    const foot = new THREE.Mesh(footGeo, ceramicMat);
    foot.position.set(pt.x * 0.80, 0.0005, pt.z * 0.80);
    foot.rotation.y = -ang + Math.PI / 2;
    foot.castShadow = true;
    foot.receiveShadow = true;
    group.add(foot);
  }

  // -------------------------------------------------------------------------
  // 2. Sculpted Mounded Akadama Soil Bed
  // -------------------------------------------------------------------------
  const soilTex = createAkadamaSoilTextures();
  const soilMat = new THREE.MeshStandardMaterial({
    map: soilTex.map,
    normalMap: soilTex.normalMap,
    normalScale: new THREE.Vector2(1.4, 1.4),
    roughnessMap: soilTex.roughnessMap,
    roughness: 0.94,
    metalness: 0.01,
    color: new THREE.Color('#c8b6a2'),
  });

  const soilBaseY = rimY - 0.008;
  const soilMoundH = 0.022;
  const soilCenterY = soilBaseY + soilMoundH * 0.88;

  // Build radial grid inside pot shape with gentle central mound where nebari grips the earth
  const soilRings = 14;
  const soilSegs = 48;
  const sPos: number[] = [];
  const sUvs: number[] = [];
  const sIdx: number[] = [];

  for (let r = 0; r <= soilRings; r++) {
    const fr = r / soilRings; // 0 = center, 1 = inner pot rim
    for (let s = 0; s <= soilSegs; s++) {
      const fs = s / soilSegs;
      const theta = fs * Math.PI * 2;
      const pt = superEllipsePoint(theta);
      const x = pt.x * 0.905 * fr;
      const z = pt.z * 0.905 * fr;

      // Gentle hill under trunk, sloping slightly down to clean water-catching trench inside pot rim
      const mound = Math.cos(fr * Math.PI * 0.52) * soilMoundH;
      const microBump =
        (Math.sin(x * 65 + z * 52) * 0.0018 + Math.cos(x * 110 - z * 95) * 0.0012) * (1 - fr * 0.5);
      const y = soilBaseY + Math.max(-0.003, mound) + microBump;

      sPos.push(x, y, z);
      sUvs.push(x * 4.5 + 0.5, z * 4.5 + 0.5);
    }
  }

  const sStride = soilSegs + 1;
  for (let r = 0; r < soilRings; r++) {
    for (let s = 0; s < soilSegs; s++) {
      const a = r * sStride + s;
      const b = a + 1;
      const c = (r + 1) * sStride + s;
      const d = c + 1;
      sIdx.push(a, b, c);
      sIdx.push(b, d, c);
    }
  }

  const soilGeo = new THREE.BufferGeometry();
  soilGeo.setAttribute('position', new THREE.Float32BufferAttribute(sPos, 3));
  soilGeo.setAttribute('uv', new THREE.Float32BufferAttribute(sUvs, 2));
  soilGeo.setIndex(sIdx);
  soilGeo.computeVertexNormals();

  const soilMesh = new THREE.Mesh(soilGeo, soilMat);
  soilMesh.receiveShadow = true;
  soilMesh.castShadow = false;
  soilMesh.name = 'bonsai-soil';
  group.add(soilMesh);

  // -------------------------------------------------------------------------
  // 3. Instanced 3D Akadama Clay, Black Lava & Pumice Granules (520 real 3D pebbles!)
  // -------------------------------------------------------------------------
  const pebbleCount = 520;
  const pebbleGeo = new THREE.DodecahedronGeometry(0.0028, 0);
  // Slightly irregularize pebble vertices
  {
    const pAttr = pebbleGeo.attributes.position;
    for (let i = 0; i < pAttr.count; i++) {
      const vx = pAttr.getX(i);
      const vy = pAttr.getY(i);
      const vz = pAttr.getZ(i);
      const n = 0.8 + ((i * 37) % 11) * 0.038;
      pAttr.setXYZ(i, vx * n, vy * n * 0.72, vz * n);
    }
    pebbleGeo.computeVertexNormals();
  }
  const pebbleMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.92,
    metalness: 0.02,
  });
  const pebbleMesh = new THREE.InstancedMesh(pebbleGeo, pebbleMat, pebbleCount);
  pebbleMesh.castShadow = true;
  pebbleMesh.receiveShadow = true;

  const pebbleBaseColors: THREE.Color[] = [];
  const dummy = new THREE.Object3D();

  for (let i = 0; i < pebbleCount; i++) {
    const fr = Math.sqrt(rand()) * 0.87;
    const theta = rand() * Math.PI * 2;
    const pt = superEllipsePoint(theta);
    const x = pt.x * fr;
    const z = pt.z * fr;
    const mound = Math.cos(fr * Math.PI * 0.52) * soilMoundH;
    const y = soilBaseY + Math.max(-0.002, mound) + 0.0011;

    dummy.position.set(x, y, z);
    dummy.rotation.set(rand() * 6.28, rand() * 6.28, rand() * 6.28);
    const sc = 0.65 + rand() * 1.15;
    dummy.scale.set(sc * (0.85 + rand() * 0.35), sc * (0.6 + rand() * 0.4), sc * (0.85 + rand() * 0.35));
    dummy.updateMatrix();
    pebbleMesh.setMatrixAt(i, dummy.matrix);

    // Natural organic earthy-warm akadama & dark volcanic lava rock mix (less overly bright white)
    const roll = rand();
    const col = new THREE.Color();
    if (roll < 0.68) {
      col.setRGB(0.42 + rand() * 0.14, 0.30 + rand() * 0.10, 0.20 + rand() * 0.08);
    } else if (roll < 0.90) {
      const v = 0.14 + rand() * 0.10;
      col.setRGB(v * 1.06, v, v * 0.95);
    } else {
      col.setRGB(0.58 + rand() * 0.10, 0.53 + rand() * 0.09, 0.43 + rand() * 0.08);
    }
    pebbleBaseColors.push(col);
    pebbleMesh.setColorAt(i, col);
  }
  pebbleMesh.instanceMatrix.needsUpdate = true;
  if (pebbleMesh.instanceColor) pebbleMesh.instanceColor.needsUpdate = true;
  group.add(pebbleMesh);

  // -------------------------------------------------------------------------
  // 4. Velvety Cushion Moss (Yama-goke / Leucobryum) + 8,500 3D Gametophyte Tufts
  // -------------------------------------------------------------------------
  const mossTex = createMossTextures();
  const mossUniforms = {
    uWetness: { value: 0.4 },
  };

  const mossMat = new THREE.MeshStandardMaterial({
    map: mossTex.map,
    normalMap: mossTex.normalMap,
    normalScale: new THREE.Vector2(1.85, 1.85),
    roughnessMap: mossTex.roughnessMap,
    roughness: 0.94,
    metalness: 0.0,
    color: new THREE.Color('#b8c89e'),
  });

  // Asperity grazing-angle velvet rim scatter + macro/micro detail on moss cushion base
  mossMat.onBeforeCompile = (shader) => {
    shader.uniforms.uWetness = mossUniforms.uWetness;
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWetness;`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec4 macroMoss = texture2D( map, vMapUv );
          vec4 microMoss = texture2D( map, vMapUv * 2.9 + vec2(0.41, 0.17) );
          vec3 mossRgb = macroMoss.rgb * (0.72 + microMoss.rgb * 0.56);
          diffuseColor.rgb *= mossRgb;
        #endif`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        // Velvety bryophyte grazing-angle rim sheen (Asperity scattering)
        float rimNdotV = 1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
        float velvetRim = pow(rimNdotV, 3.0);
        vec3 velvetTint = mix(vec3(0.24, 0.38, 0.09), vec3(0.32, 0.44, 0.18), uWetness);
        reflectedLight.indirectDiffuse += diffuseColor.rgb * velvetTint * velvetRim * 1.15;`,
      );
  };

  const mossPatches: Array<{ x: number; z: number; rx: number; rz: number; h: number }> = [
    { x: -0.042, z: 0.018, rx: 0.048, rz: 0.036, h: 0.0105 },
    { x: 0.038, z: -0.022, rx: 0.052, rz: 0.038, h: 0.011 },
    { x: -0.016, z: -0.038, rx: 0.044, rz: 0.030, h: 0.0095 },
    { x: 0.052, z: 0.028, rx: 0.038, rz: 0.028, h: 0.0085 },
    { x: -0.072, z: -0.012, rx: 0.032, rz: 0.026, h: 0.0075 },
    { x: 0.006, z: 0.044, rx: 0.036, rz: 0.024, h: 0.008 },
  ];

  function evalCushionBaseY(mx: number, mz: number): number {
    const fr = Math.min(0.85, Math.hypot(mx / potRx, mz / potRz));
    const mound = Math.cos(fr * Math.PI * 0.52) * soilMoundH;
    return soilBaseY + Math.max(-0.002, mound) - 0.0022;
  }

  function evalCushionPoint(
    mp: { x: number; z: number; rx: number; rz: number; h: number },
    vx: number,
    vy: number,
    vz: number,
  ): { lx: number; ly: number; lz: number } {
    const horizR = Math.hypot(vx, vz);
    const lump = 1 + Math.sin(vx * 6 + vz * 8) * 0.14 + Math.cos(vx * 10 - vz * 7) * 0.09;
    const skirtDrop = horizR > 0.72 ? Math.pow((horizR - 0.72) / 0.28, 1.8) * 0.0055 : 0;
    const ly = Math.max(-0.004, vy * mp.h * (0.88 + Math.sin(vx * 9 + vz * 5) * 0.12) - skirtDrop);
    return { lx: vx * mp.rx * lump, ly, lz: vz * mp.rz * lump };
  }

  for (const mp of mossPatches) {
    const geo = new THREE.SphereGeometry(1, 30, 18, 0, Math.PI * 2, 0, Math.PI * 0.52);
    const attr = geo.attributes.position;
    const uvAttr = geo.attributes.uv;
    for (let i = 0; i < attr.count; i++) {
      const vx = attr.getX(i);
      const vy = attr.getY(i);
      const vz = attr.getZ(i);
      const { lx, ly, lz } = evalCushionPoint(mp, vx, vy, vz);
      attr.setXYZ(i, lx, ly, lz);
      // Planar world-XZ UV projection eliminates spherical pole stretching on macro close-ups!
      uvAttr.setXY(i, (mp.x + lx) * 11.5 + 0.5, (mp.z + lz) * 11.5 + 0.5);
    }
    uvAttr.needsUpdate = true;
    geo.computeVertexNormals();
    const baseY = evalCushionBaseY(mp.x, mp.z);
    const mesh = new THREE.Mesh(geo, mossMat);
    mesh.position.set(mp.x, baseY, mp.z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // --- 8,200 Instanced 3D Velvety Yama-goke Gametophyte Star-Rosette Tufts ---
  // Creates a real tactile 2.5mm fuzzy bryophyte carpet & pioneer sprigs tucked between Akadama pebbles!
  function createMossGametophyteGeometry(): THREE.BufferGeometry {
    const pos: number[] = [];
    const norm: number[] = [];
    const tipAttr: number[] = [];
    const blades = 4;
    const h = 0.0026;
    const spread = 0.00145;
    const halfW = 0.00048;

    for (let b = 0; b < blades; b++) {
      const ang = (b / blades) * Math.PI * 2 + 0.35;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const px = -sa * halfW;
      const pz = ca * halfW;

      // Base left, base right, arched star-shoot apex
      pos.push(-px * 0.55, -0.0003, -pz * 0.55);
      pos.push(px * 0.55, -0.0003, pz * 0.55);
      pos.push(ca * spread, h, sa * spread);

      // Smooth upward-outward gametophyte normal for soft velvet lighting
      const nx = ca * 0.38;
      const ny = 0.92;
      const nz = sa * 0.38;
      norm.push(nx, ny, nz, nx, ny, nz, nx * 0.7, 0.96, nz * 0.7);
      tipAttr.push(0.0, 0.0, 1.0);
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
    g.setAttribute('aTip', new THREE.Float32BufferAttribute(tipAttr, 1));
    return g;
  }

  const tuftCount = 8200;
  const tuftGeo = createMossGametophyteGeometry();
  const tuftMat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    roughness: 0.84,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });
  tuftMat.onBeforeCompile = (shader) => {
    shader.uniforms.uWetness = mossUniforms.uWetness;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aTip;
        varying float vMossTip;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vMossTip = aTip;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWetness;
        varying float vMossTip;`,
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        // Deep earthy rhizoid base -> bright luminous chlorophyll gametophyte tip!
        vec3 baseShadow = diffuseColor.rgb * vec3(0.32, 0.36, 0.22);
        vec3 tipGlow = diffuseColor.rgb * vec3(1.14, 1.24, 0.76);
        diffuseColor.rgb = mix(baseShadow, tipGlow, smoothstep(0.0, 1.0, vMossTip));`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        // Freshly watered / rain-kissed moss tips catch subtle specular dew sheen
        roughnessFactor = mix(0.88, 0.32, uWetness * vMossTip * 0.75);`,
      );
  };

  const tuftMesh = new THREE.InstancedMesh(tuftGeo, tuftMat, tuftCount);
  tuftMesh.castShadow = false;
  tuftMesh.receiveShadow = true;
  tuftMesh.userData.skipAO = true;

  const tuftBaseColors: THREE.Color[] = [];
  const upAxis = new THREE.Vector3(0, 1, 0);
  const tmpNormal = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();
  const yawQuat = new THREE.Quaternion();

  for (let i = 0; i < tuftCount; i++) {
    const isPioneer = i >= 7100; // Last 1,100 tufts are tiny pioneer moss sprigs tucked between Akadama granules!
    const mp = mossPatches[i % mossPatches.length];
    const baseY = evalCushionBaseY(mp.x, mp.z);

    let wx: number;
    let wy: number;
    let wz: number;
    let sc: number;

    if (!isPioneer) {
      // Uniform-area disc sampling over the moss cushion dome
      const rDisc = Math.sqrt(rand()) * 0.96;
      const ang = rand() * Math.PI * 2;
      const vx = Math.cos(ang) * rDisc;
      const vz = Math.sin(ang) * rDisc;
      const vy = Math.sqrt(Math.max(0.02, 1 - rDisc * rDisc));
      const { lx, ly, lz } = evalCushionPoint(mp, vx, vy, vz);
      wx = mp.x + lx;
      wy = baseY + ly - 0.0002;
      wz = mp.z + lz;

      tmpNormal.set(vx * 0.42, 1.0, vz * 0.42).normalize();
      sc = (0.75 + rand() * 0.62) * (1.0 - rDisc * 0.28);
    } else {
      // Pioneer moss tufts scattered just outside cushion borders in damp crevices between clay pebbles
      const ang = rand() * Math.PI * 2;
      const borderR = 0.94 + rand() * 0.34;
      const lump = 1 + Math.sin(Math.cos(ang) * 6 + Math.sin(ang) * 8) * 0.12;
      wx = mp.x + Math.cos(ang) * mp.rx * borderR * lump;
      wz = mp.z + Math.sin(ang) * mp.rz * borderR * lump;
      // Keep strictly inside inner pot soil rim
      const potNorm = Math.hypot(wx / (potRx * 0.86), wz / (potRz * 0.86));
      if (potNorm > 1.0) {
        wx /= potNorm;
        wz /= potNorm;
      }
      const fr = Math.min(0.86, Math.hypot(wx / potRx, wz / potRz));
      wy = soilBaseY + Math.max(-0.002, Math.cos(fr * Math.PI * 0.52) * soilMoundH) + 0.0002;
      tmpNormal.set((rand() - 0.5) * 0.2, 1.0, (rand() - 0.5) * 0.2).normalize();
      sc = 0.55 + rand() * 0.50;
    }

    tmpQuat.setFromUnitVectors(upAxis, tmpNormal);
    yawQuat.setFromAxisAngle(upAxis, rand() * Math.PI * 2);
    tmpQuat.multiply(yawQuat);

    dummy.position.set(wx, wy, wz);
    dummy.quaternion.copy(tmpQuat);
    dummy.scale.set(sc, sc * (0.82 + rand() * 0.42), sc);
    dummy.updateMatrix();
    tuftMesh.setMatrixAt(i, dummy.matrix);

    // Rich botanical Kyoto yama-goke micro-variation (deep forest jade -> sun-warmed chartreuse-olive tips)
    const gTone = 0.26 + rand() * 0.14;
    const rTone = gTone * (0.64 + rand() * 0.24);
    const bTone = gTone * (0.28 + rand() * 0.14);
    const tCol = new THREE.Color(rTone, gTone, bTone);
    tuftBaseColors.push(tCol);
    tuftMesh.setColorAt(i, tCol);
  }
  tuftMesh.instanceMatrix.needsUpdate = true;
  if (tuftMesh.instanceColor) tuftMesh.instanceColor.needsUpdate = true;
  group.add(tuftMesh);

  // Subtle decorative natural river accent stone (suiseki pebble) tucked beside the moss
  const stoneGeo = new THREE.IcosahedronGeometry(0.015, 2);
  {
    const attr = stoneGeo.attributes.position;
    for (let i = 0; i < attr.count; i++) {
      const vx = attr.getX(i);
      const vy = attr.getY(i);
      const vz = attr.getZ(i);
      const d = 1 + Math.sin(vx * 140 + vz * 120) * 0.12;
      attr.setXYZ(i, vx * 1.35 * d, vy * 0.72 * d, vz * 0.95 * d);
    }
    stoneGeo.computeVertexNormals();
  }
  const stoneMat = new THREE.MeshStandardMaterial({
    color: '#4e5254',
    roughness: 0.78,
    metalness: 0.06,
  });
  const accentStone = new THREE.Mesh(stoneGeo, stoneMat);
  accentStone.position.set(0.068, soilBaseY + 0.009, 0.022);
  accentStone.rotation.set(0.15, 0.7, -0.1);
  accentStone.castShadow = true;
  accentStone.receiveShadow = true;
  group.add(accentStone);

  // -------------------------------------------------------------------------
  // 5. Watering Mist / Droplet Particle System
  // -------------------------------------------------------------------------
  const maxDrops = 60;
  const dropGeo = new THREE.SphereGeometry(0.0022, 6, 6);
  const dropMat = new THREE.MeshPhysicalMaterial({
    color: '#d8f0ff',
    roughness: 0.05,
    metalness: 0.0,
    transmission: 0.7,
    transparent: true,
    opacity: 0.8,
  });
  const dropMesh = new THREE.InstancedMesh(dropGeo, dropMat, maxDrops);
  dropMesh.frustumCulled = false;
  dropMesh.userData.skipAO = true;
  group.add(dropMesh);

  interface Drop {
    pos: THREE.Vector3;
    vel: THREE.Vector3;
    life: number;
  }
  const drops: Drop[] = [];
  for (let i = 0; i < maxDrops; i++) {
    dummy.scale.set(0, 0, 0);
    dummy.updateMatrix();
    dropMesh.setMatrixAt(i, dummy.matrix);
  }
  dropMesh.instanceMatrix.needsUpdate = true;

  function triggerWaterSplash(worldPoint: THREE.Vector3) {
    for (let i = 0; i < 16; i++) {
      if (drops.length >= maxDrops) drops.shift();
      drops.push({
        pos: new THREE.Vector3(
          worldPoint.x + (Math.random() - 0.5) * 0.08,
          worldPoint.y + 0.09 + Math.random() * 0.06,
          worldPoint.z + (Math.random() - 0.5) * 0.06,
        ),
        vel: new THREE.Vector3(
          (Math.random() - 0.5) * 0.06,
          -0.38 - Math.random() * 0.22,
          (Math.random() - 0.5) * 0.06,
        ),
        life: 0.55 + Math.random() * 0.25,
      });
    }
  }

  function updateEffects(dt: number) {
    if (drops.length === 0) return;
    for (let i = drops.length - 1; i >= 0; i--) {
      const d = drops[i];
      d.life -= dt;
      d.vel.y -= 1.8 * dt;
      d.pos.addScaledVector(d.vel, dt);
      if (d.life <= 0 || d.pos.y < soilBaseY - 0.01) {
        drops.splice(i, 1);
      }
    }
    for (let i = 0; i < maxDrops; i++) {
      const d = drops[i];
      if (!d) {
        dummy.scale.set(0, 0, 0);
      } else {
        dummy.position.copy(d.pos);
        dummy.scale.set(0.8, 1.4, 0.8);
      }
      dummy.updateMatrix();
      dropMesh.setMatrixAt(i, dummy.matrix);
    }
    dropMesh.instanceMatrix.needsUpdate = true;
  }

  // -------------------------------------------------------------------------
  // 6. Dynamic Wetness & Seasonal Moss/Pot Update
  // -------------------------------------------------------------------------
  const tmpCol = new THREE.Color();
  let lastMoisture = -1;
  let lastSeason = '';

  function updatePotState(moisture: number, seasonInfo: SeasonInfo) {
    const m = Math.max(0, Math.min(1, moisture));
    if (Math.abs(m - lastMoisture) < 0.015 && seasonInfo.season === lastSeason) return;
    lastMoisture = m;
    lastSeason = seasonInfo.season;

    // Akadama clay visibly darkens dramatically when freshly watered (signature bonsai cue!)
    const dryShade = 1.0;
    const wetShade = 0.52;
    const shade = dryShade + (wetShade - dryShade) * m;

    soilMat.color.setRGB(0.82 * shade, 0.74 * shade, 0.66 * shade);
    soilMat.roughness = 0.96 - m * 0.28;

    // Darken individual 3D clay pebbles accordingly
    for (let i = 0; i < pebbleCount; i++) {
      tmpCol.copy(pebbleBaseColors[i]).multiplyScalar(shade);
      pebbleMesh.setColorAt(i, tmpCol);
    }
    if (pebbleMesh.instanceColor) pebbleMesh.instanceColor.needsUpdate = true;

    // Keep real photographic moss albedo natural & rich (subtle seasonal tint, not overly saturated)
    const mossSeasonColor =
      seasonInfo.season === 'spring'
        ? new THREE.Color('#d2e0b4')
        : seasonInfo.season === 'summer'
          ? new THREE.Color('#c4d2a8')
          : seasonInfo.season === 'autumn'
            ? new THREE.Color('#cfc492')
            : new THREE.Color('#b4bfa6');

    mossSeasonColor.lerp(new THREE.Color('#dce6ec'), seasonInfo.frostFactor * 0.38);
    mossSeasonColor.multiplyScalar(0.84 + m * 0.18);
    mossMat.color.copy(mossSeasonColor);
    mossMat.roughness = 0.94 - m * 0.18;
    mossUniforms.uWetness.value = m;

    // Tint 3D velvet gametophyte tufts harmoniously across seasons & moisture
    const tuftSeasonTint =
      seasonInfo.season === 'spring'
        ? new THREE.Color(1.04, 1.12, 0.92)
        : seasonInfo.season === 'summer'
          ? new THREE.Color(0.96, 1.04, 0.88)
          : seasonInfo.season === 'autumn'
            ? new THREE.Color(1.08, 0.98, 0.76)
            : new THREE.Color(0.88, 0.94, 0.86);
    tuftSeasonTint.lerp(new THREE.Color('#e4eef5'), seasonInfo.frostFactor * 0.35);
    const tuftMoistureGain = 0.88 + m * 0.18;
    for (let i = 0; i < tuftCount; i++) {
      tmpCol.copy(tuftBaseColors[i]).multiply(tuftSeasonTint).multiplyScalar(tuftMoistureGain);
      tuftMesh.setColorAt(i, tmpCol);
    }
    if (tuftMesh.instanceColor) tuftMesh.instanceColor.needsUpdate = true;

    // Slightly darker damp ring on ceramic pot when freshly watered
    ceramicMat.roughness = 0.74 - m * 0.12;
  }

  return {
    group,
    soilCenterY,
    soilMesh,
    updatePotState,
    triggerWaterSplash,
    updateEffects,
  };
}
