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
  // 4. Velvety Cushion Moss Patches (Leucobryum) Hugging the Nebari Mound
  // -------------------------------------------------------------------------
  const mossTex = createMossTextures();
  const mossMat = new THREE.MeshStandardMaterial({
    map: mossTex.map,
    normalMap: mossTex.normalMap,
    normalScale: new THREE.Vector2(2.2, 2.2),
    roughnessMap: mossTex.roughnessMap,
    roughness: 0.96,
    metalness: 0.0,
    color: new THREE.Color('#c8d4b2'),
  });

  const mossPatches: Array<{ x: number; z: number; rx: number; rz: number; h: number }> = [
    { x: -0.042, z: 0.018, rx: 0.048, rz: 0.036, h: 0.0105 },
    { x: 0.038, z: -0.022, rx: 0.052, rz: 0.038, h: 0.011 },
    { x: -0.016, z: -0.038, rx: 0.044, rz: 0.030, h: 0.0095 },
    { x: 0.052, z: 0.028, rx: 0.038, rz: 0.028, h: 0.0085 },
    { x: -0.072, z: -0.012, rx: 0.032, rz: 0.026, h: 0.0075 },
    { x: 0.006, z: 0.044, rx: 0.036, rz: 0.024, h: 0.008 },
  ];

  for (const mp of mossPatches) {
    const geo = new THREE.SphereGeometry(1, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.68);
    const attr = geo.attributes.position;
    for (let i = 0; i < attr.count; i++) {
      const vx = attr.getX(i);
      const vy = attr.getY(i);
      const vz = attr.getZ(i);
      const horizR = Math.hypot(vx, vz);
      // Organic pillowy cushion contour whose outer skirt smoothly tucks INTO the akadama soil (zero hard edge!)
      const lump = 1 + Math.sin(vx * 6 + vz * 8) * 0.14 + Math.cos(vx * 10 - vz * 7) * 0.09;
      const skirtDrop = horizR > 0.72 ? Math.pow((horizR - 0.72) / 0.28, 1.8) * 0.0055 : 0;
      const yVal = Math.max(-0.004, vy * mp.h * (0.88 + Math.sin(vx * 9 + vz * 5) * 0.12) - skirtDrop);
      attr.setXYZ(i, vx * mp.rx * lump, yVal, vz * mp.rz * lump);
    }
    geo.computeVertexNormals();
    const fr = Math.min(0.85, Math.hypot(mp.x / potRx, mp.z / potRz));
    const mound = Math.cos(fr * Math.PI * 0.52) * soilMoundH;
    const mesh = new THREE.Mesh(geo, mossMat);
    mesh.position.set(mp.x, soilBaseY + Math.max(-0.002, mound) - 0.0022, mp.z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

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
    mossMat.roughness = 0.96 - m * 0.16;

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
