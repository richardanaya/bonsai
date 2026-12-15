import * as THREE from 'three';
import { SeasonInfo } from './types';
import { createHouseSidingTextures, createWeatheredWoodTextures, trackAssetPromise } from './textures';

export interface OutdoorEnvironment {
  group: THREE.Group;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  fillLight: THREE.DirectionalLight;
  tableTopY: number;
  updateAtmosphere: (seasonInfo: SeasonInfo, hourOfDay: number, dt: number, dayOfYear?: number) => void;
  getWetness: () => number;
  spawnFallingLeaf: (worldPos: THREE.Vector3, color: THREE.Color) => void;
  clearFallingLeaves: () => void;
  updatePMREM: (renderer: THREE.WebGLRenderer, seasonInfo: SeasonInfo, hourOfDay: number) => void;
}

interface FallingParticle {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  rot: THREE.Euler;
  rotVel: THREE.Vector3;
  color: THREE.Color;
  scale: number;
  settled: boolean;
  life: number;
  maxLife: number;
  phase: number;
}

export function createOutdoorEnvironment(scene: THREE.Scene): OutdoorEnvironment {
  const group = new THREE.Group();
  scene.add(group);

  const tableTopY = 0; // Top surface of the weathered cedar wood table is Y = 0!

  // -------------------------------------------------------------------------
  // 1. Procedural Physical Sky Dome (used both visually and to bake HDRI PMREM)
  // -------------------------------------------------------------------------
  const skyUniforms = {
    uTopColor: { value: new THREE.Color('#3b73b9') },
    uHorizonColor: { value: new THREE.Color('#d9e8f5') },
    uGroundColor: { value: new THREE.Color('#5a5348') },
    uSunDir: { value: new THREE.Vector3(0.55, 0.65, 0.52).normalize() },
    uSunColor: { value: new THREE.Color('#fff4dd') },
    uOvercast: { value: 0.15 },
  };

  const skyGeo = new THREE.SphereGeometry(28, 32, 24);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: skyUniforms,
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 uTopColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uGroundColor;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform float uOvercast;
      varying vec3 vWorldPos;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }
      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }
      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
          v += a * noise(p);
          p *= 2.05;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec3 dir = normalize(vWorldPos);
        float h = dir.y;
        vec3 col;
        if (h >= 0.0) {
          float t = pow(clamp(h, 0.0, 1.0), 0.55);
          col = mix(uHorizonColor, uTopColor, t);
          // Soft Pacific Northwest cumulus & marine stratus clouds driven by Portland overcast factor
          vec2 cloudUV = dir.xz / (h + 0.22) * 1.4;
          float n = fbm(cloudUV);
          float c = smoothstep(mix(0.54, 0.20, uOvercast), mix(0.84, 0.68, uOvercast), n);
          float cloudFade = smoothstep(0.02, 0.25, h);
          vec3 cloudCol = mix(mix(uHorizonColor, vec3(1.0), 0.62), vec3(0.76, 0.79, 0.82), uOvercast);
          col = mix(col, cloudCol, c * cloudFade * mix(0.38, 0.92, uOvercast));
        } else {
          col = mix(uHorizonColor * 0.85, uGroundColor, clamp(-h * 3.5, 0.0, 1.0));
        }

        // Solar glow + sun disc (softens smoothly through Portland overcast clouds)
        float sunVis = 1.0 - uOvercast * 0.82;
        float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
        col += uSunColor * pow(sunDot, 12.0) * 0.28 * sunVis;
        col += uSunColor * pow(sunDot, 220.0) * 1.65 * sunVis;

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const skyDome = new THREE.Mesh(skyGeo, skyMat);
  skyDome.userData.skipAO = true;
  group.add(skyDome);

  // Subtle atmospheric depth fog
  scene.fog = new THREE.FogExp2('#d7e3ee', 0.042);

  // -------------------------------------------------------------------------
  // 2. Physically Calibrated Outdoor Lighting & Crisp Soft Shadows
  // -------------------------------------------------------------------------
  const sunLight = new THREE.DirectionalLight('#fff5e4', 3.1);
  sunLight.position.set(1.8, 2.7, 1.6);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(4096, 4096);
  sunLight.shadow.camera.near = 0.5;
  sunLight.shadow.camera.far = 9.0;
  // Wide 4096^2 frustum (~0.62 mm/texel!) keeps full-width clapboard wall shadows 100% seamless while resolving 7-lobed leaves & copper wire
  const d = 1.28;
  sunLight.shadow.camera.left = -d;
  sunLight.shadow.camera.right = d;
  sunLight.shadow.camera.top = d;
  sunLight.shadow.camera.bottom = -d;
  sunLight.shadow.bias = -0.00020;
  sunLight.shadow.normalBias = 0.0028;
  sunLight.shadow.radius = 1.8;
  group.add(sunLight);

  const hemiLight = new THREE.HemisphereLight('#c8e1ff', '#7c6550', 0.92);
  group.add(hemiLight);

  // Warm indirect bounce from the sunlit siding wall & wooden porch
  const fillLight = new THREE.DirectionalLight('#f2dec4', 0.52);
  fillLight.position.set(-1.6, 0.9, -0.9);
  group.add(fillLight);

  // -------------------------------------------------------------------------
  // 3. Weathered Outdoor Wood Table (Individual Beveled Cedar Planks!)
  // -------------------------------------------------------------------------
  const woodTex = createWeatheredWoodTextures();
  const tableGroup = new THREE.Group();
  group.add(tableGroup);

  const tableWidth = 1.68;
  const tableDepth = 0.92;
  const plankCount = 6;
  const plankGap = 0.007;
  const plankThickness = 0.036;
  const plankDepth = (tableDepth - plankGap * (plankCount - 1)) / plankCount;

  // Create slightly bevel-edged plank geometry via ExtrudeGeometry
  function createPlankGeo(w: number, h: number, dp: number, plankIndex: number): THREE.BufferGeometry {
    const bevel = 0.0035;
    const shape = new THREE.Shape();
    const hw = dp / 2 - bevel;
    const hh = h / 2 - bevel;
    shape.moveTo(-hw, -hh - bevel);
    shape.lineTo(hw, -hh - bevel);
    shape.quadraticCurveTo(hw + bevel, -hh - bevel, hw + bevel, -hh);
    shape.lineTo(hw + bevel, hh);
    shape.quadraticCurveTo(hw + bevel, hh + bevel, hw, hh + bevel);
    shape.lineTo(-hw, hh + bevel);
    shape.quadraticCurveTo(-hw - bevel, hh + bevel, -hw - bevel, hh);
    shape.lineTo(-hw - bevel, -hh);
    shape.quadraticCurveTo(-hw - bevel, -hh - bevel, -hw, -hh - bevel);

    const extrude = new THREE.ExtrudeGeometry(shape, {
      depth: w,
      bevelEnabled: true,
      bevelThickness: 0.003,
      bevelSize: 0.0025,
      bevelSegments: 2,
    });
    // Rotate so length runs along X, thickness along Y, depth along Z
    extrude.rotateY(Math.PI / 2);
    extrude.translate(-w / 2, -h / 2, 0);
    extrude.computeVertexNormals();

    // Map this 3D plank cleanly into its own unique 1/6 board band of wood.webp (avoiding baked seam edges)
    const bandMin = plankIndex / 6 + 0.018;
    const bandSpan = 1 / 6 - 0.036;
    const pos = extrude.attributes.position;
    const norm = extrude.attributes.normal;
    const uv = extrude.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      const px = pos.getX(i);
      const py = pos.getY(i);
      const pz = pos.getZ(i);
      const ny = Math.abs(norm.getY(i));
      const u = (px + w / 2) / w;
      if (ny > 0.45) {
        const vz = Math.max(0, Math.min(1, (pz + dp / 2) / dp));
        uv.setXY(i, u, bandMin + vz * bandSpan);
      } else {
        const vy = Math.max(0, Math.min(1, (py + h / 2) / h));
        uv.setXY(i, u, bandMin + vy * bandSpan * 0.65);
      }
    }
    uv.needsUpdate = true;
    return extrude;
  }

  const plankMaterials: THREE.MeshStandardMaterial[] = [];
  const plankTints = ['#ffffff', '#faf4ee', '#f3ebe2', '#fdf9f5', '#f1e8de', '#faf3ec'];
  for (let i = 0; i < plankCount; i++) {
    const mat = new THREE.MeshStandardMaterial({
      map: woodTex.map,
      normalMap: woodTex.normalMap,
      normalScale: new THREE.Vector2(1.1, 1.1),
      roughnessMap: woodTex.roughnessMap,
      roughness: 0.94,
      metalness: 0.02,
      color: new THREE.Color(plankTints[i % plankTints.length]),
    });
    plankMaterials.push(mat);

    const plankGeo = createPlankGeo(tableWidth, plankThickness, plankDepth, i);
    const plank = new THREE.Mesh(plankGeo, mat);
    const zPos = -tableDepth / 2 + plankDepth / 2 + i * (plankDepth + plankGap);
    // Tiny organic wood warp/height variation (0.4mm)
    const yJitter = ((i * 7) % 3 - 1) * 0.0004;
    plank.position.set(0, tableTopY + yJitter, zPos);
    plank.castShadow = true;
    plank.receiveShadow = true;
    tableGroup.add(plank);
  }

  // Subtle dark water-ring stain & pot contact patina right under the bonsai pot
  const stainCanvas = document.createElement('canvas');
  stainCanvas.width = 256;
  stainCanvas.height = 256;
  const sCtx = stainCanvas.getContext('2d')!;
  const sGrad = sCtx.createRadialGradient(128, 128, 22, 128, 128, 120);
  sGrad.addColorStop(0, 'rgba(26, 18, 12, 0.34)');
  sGrad.addColorStop(0.68, 'rgba(32, 22, 14, 0.24)');
  sGrad.addColorStop(0.84, 'rgba(24, 16, 10, 0.14)');
  sGrad.addColorStop(1, 'rgba(24, 16, 10, 0.0)');
  sCtx.fillStyle = sGrad;
  sCtx.fillRect(0, 0, 256, 256);
  const stainTex = new THREE.CanvasTexture(stainCanvas);
  const stainMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.42, 0.32),
    new THREE.MeshBasicMaterial({
      map: stainTex,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    }),
  );
  stainMesh.rotation.x = -Math.PI / 2;
  stainMesh.position.set(0, tableTopY + 0.0009, 0);
  stainMesh.userData.skipAO = true;
  tableGroup.add(stainMesh);

  // Table frame apron & sturdy outdoor wood legs
  const frameMat = new THREE.MeshStandardMaterial({
    map: woodTex.map,
    normalMap: woodTex.normalMap,
    normalScale: new THREE.Vector2(0.9, 0.9),
    roughnessMap: woodTex.roughnessMap,
    roughness: 0.94,
    color: new THREE.Color('#c8b6a4'),
  });

  const apronH = 0.068;
  const apronY = tableTopY - plankThickness - apronH / 2 + 0.002;
  const frontApron = new THREE.Mesh(new THREE.BoxGeometry(tableWidth - 0.14, apronH, 0.028), frameMat);
  frontApron.position.set(0, apronY, tableDepth / 2 - 0.085);
  frontApron.castShadow = true;
  frontApron.receiveShadow = true;
  tableGroup.add(frontApron);

  const backApron = frontApron.clone();
  backApron.position.z = -tableDepth / 2 + 0.085;
  tableGroup.add(backApron);

  const sideApronL = new THREE.Mesh(new THREE.BoxGeometry(0.028, apronH, tableDepth - 0.16), frameMat);
  sideApronL.position.set(-tableWidth / 2 + 0.085, apronY, 0);
  sideApronL.castShadow = true;
  sideApronL.receiveShadow = true;
  tableGroup.add(sideApronL);

  const sideApronR = sideApronL.clone();
  sideApronR.position.x = tableWidth / 2 - 0.085;
  tableGroup.add(sideApronR);

  const legGeo = new THREE.BoxGeometry(0.068, 0.78, 0.068);
  const legOffsets = [
    [-tableWidth / 2 + 0.10, -tableDepth / 2 + 0.10],
    [tableWidth / 2 - 0.10, -tableDepth / 2 + 0.10],
    [-tableWidth / 2 + 0.10, tableDepth / 2 - 0.10],
    [tableWidth / 2 - 0.10, tableDepth / 2 - 0.10],
  ];
  for (const [lx, lz] of legOffsets) {
    const leg = new THREE.Mesh(legGeo, frameMat);
    leg.position.set(lx, tableTopY - plankThickness - 0.39, lz);
    leg.castShadow = true;
    leg.receiveShadow = true;
    tableGroup.add(leg);
  }

  // Porch deck / garden patio floor below table so orbiting downward looks grounded
  const patioMat = new THREE.MeshStandardMaterial({
    map: woodTex.map,
    normalMap: woodTex.normalMap,
    roughness: 0.96,
    color: new THREE.Color('#7a7066'),
  });
  const patioFloor = new THREE.Mesh(new THREE.PlaneGeometry(14, 14), patioMat);
  patioFloor.rotation.x = -Math.PI / 2;
  patioFloor.position.set(0, -0.816, 0);
  patioFloor.receiveShadow = true;
  group.add(patioFloor);

  // -------------------------------------------------------------------------
  // 4. Exterior House Wall Clapboard Siding Behind the Table
  // -------------------------------------------------------------------------
  const sidingTex = createHouseSidingTextures(202);
  const sidingMat = new THREE.MeshStandardMaterial({
    map: sidingTex.map,
    normalMap: sidingTex.normalMap,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughnessMap: sidingTex.roughnessMap,
    roughness: 0.86,
    metalness: 0.01,
  });

  const trimMat = new THREE.MeshStandardMaterial({
    map: sidingTex.map,
    normalMap: sidingTex.normalMap,
    normalScale: new THREE.Vector2(0.45, 0.45),
    roughness: 0.72,
    color: new THREE.Color('#f1ece2'),
  });

  const wallGroup = new THREE.Group();
  const wallZ = -tableDepth / 2 - 0.18; // Table sits right outside beside the house wall!
  wallGroup.position.set(0, 0, wallZ);
  group.add(wallGroup);

  const wallWidth = 12.0;
  const boardReveal = 0.145; // Classic 5.75-inch exterior lap siding reveal
  const boardHeight = 0.168;
  const boardThick = 0.018;
  const boardCount = 22;

  // Adjust repeat so siding wood-grain scale matches wider continuous wall cleanly
  sidingTex.map.repeat.set(4.5, 1);
  sidingTex.normalMap.repeat.set(4.5, 1);
  sidingTex.roughnessMap.repeat.set(4.5, 1);

  // Wedge-profile clapboard board (thicker at bottom drip edge, tilted slightly outward for crisp shadow lines!)
  const boardGeo = new THREE.BoxGeometry(wallWidth, boardHeight, boardThick);
  for (let i = 0; i < boardCount; i++) {
    const board = new THREE.Mesh(boardGeo, sidingMat);
    const y = -0.82 + i * boardReveal;
    board.position.set(0, y, 0);
    // Authentic overlapping clapboard tilt (~4.5 degrees) so sunlight casts real horizontal shadow strips!
    board.rotation.x = -0.078;
    board.castShadow = true;
    board.receiveShadow = true;
    wallGroup.add(board);
  }

  // Soft roof eave overhang high above so sunlight feels naturally architectural
  const eave = new THREE.Mesh(new THREE.BoxGeometry(wallWidth + 0.6, 0.09, 0.55), trimMat);
  eave.position.set(0, 2.35, 0.24);
  eave.castShadow = true;
  wallGroup.add(eave);

  // -------------------------------------------------------------------------
  // 5. Seasonal Winter Snow/Frost Dusting on Table Crevices & Sill
  // -------------------------------------------------------------------------
  const frostMat = new THREE.MeshStandardMaterial({
    color: '#eef5fb',
    roughness: 0.88,
    metalness: 0.02,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });
  const frostPatches: THREE.Mesh[] = [];
  const frostSpots = [
    [-0.58, 0.002, -0.28, 0.42, 0.24],
    [0.54, 0.002, -0.26, 0.46, 0.26],
    [-0.64, 0.002, 0.22, 0.34, 0.22],
    [0.62, 0.002, 0.25, 0.36, 0.20],
  ];
  const frostTexCanvas = document.createElement('canvas');
  frostTexCanvas.width = 128;
  frostTexCanvas.height = 128;
  const fCtx = frostTexCanvas.getContext('2d')!;
  const fGrad = fCtx.createRadialGradient(64, 64, 6, 64, 64, 60);
  fGrad.addColorStop(0, 'rgba(255,255,255,0.92)');
  fGrad.addColorStop(0.65, 'rgba(240,248,255,0.52)');
  fGrad.addColorStop(1, 'rgba(240,248,255,0)');
  fCtx.fillStyle = fGrad;
  fCtx.fillRect(0, 0, 128, 128);
  frostMat.alphaMap = new THREE.CanvasTexture(frostTexCanvas);

  for (const [fx, fy, fz, fw, fd] of frostSpots) {
    const fm = new THREE.Mesh(new THREE.PlaneGeometry(fw, fd), frostMat);
    fm.rotation.x = -Math.PI / 2;
    fm.position.set(fx, tableTopY + fy, fz);
    fm.receiveShadow = true;
    fm.userData.skipAO = true;
    tableGroup.add(fm);
    frostPatches.push(fm);
  }

  // -------------------------------------------------------------------------
  // 6. Seasonal Atmospheric Particles (Snowflakes / Spring Petals / Falling Autumn Leaves)
  // -------------------------------------------------------------------------
  // Soft circular radial alpha texture for natural soft snowflakes / spring pollen motes (never sharp squares!)
  const moteCanvas = document.createElement('canvas');
  moteCanvas.width = 64;
  moteCanvas.height = 64;
  const mCtx = moteCanvas.getContext('2d')!;
  const mGrad = mCtx.createRadialGradient(32, 32, 2, 32, 32, 30);
  mGrad.addColorStop(0, 'rgba(255,255,255,1.0)');
  mGrad.addColorStop(0.45, 'rgba(255,255,255,0.65)');
  mGrad.addColorStop(1, 'rgba(255,255,255,0.0)');
  mCtx.fillStyle = mGrad;
  mCtx.fillRect(0, 0, 64, 64);
  const moteTex = new THREE.CanvasTexture(moteCanvas);

  const maxAmbient = 140;
  const ambGeo = new THREE.PlaneGeometry(0.011, 0.011);
  const ambMat = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    map: moteTex,
    transparent: true,
    opacity: 0.72,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const ambMesh = new THREE.InstancedMesh(ambGeo, ambMat, maxAmbient);
  ambMesh.frustumCulled = false;
  ambMesh.userData.skipAO = true;
  group.add(ambMesh);

  // Fine Pacific Northwest Portland Rain Streaks (delicate silver mist/drizzle!)
  const maxRain = 160;
  const rainGeo = new THREE.PlaneGeometry(0.0009, 0.058);
  const rainMat = new THREE.MeshBasicMaterial({
    color: '#dce6f0',
    transparent: true,
    opacity: 0.0,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const rainMesh = new THREE.InstancedMesh(rainGeo, rainMat, maxRain);
  rainMesh.frustumCulled = false;
  rainMesh.userData.skipAO = true;
  group.add(rainMesh);

  const rainData = Array.from({ length: maxRain }, (_, i) => ({
    x: ((Math.sin(i * 43.17) * 0.5)) * 2.2,
    y: Math.random() * 1.5,
    z: ((Math.cos(i * 19.73) * 0.5)) * 1.4,
    speed: 1.9 + (i % 6) * 0.22,
  }));

  const ambData = Array.from({ length: maxAmbient }, (_, i) => ({
    x: (Math.sin(i * 12.9898) * 0.5) * 3.2,
    y: Math.random() * 1.6,
    z: (Math.cos(i * 78.233) * 0.5) * 2.0,
    speed: 0.08 + (i % 7) * 0.018,
    phase: i * 0.73,
  }));

  // Falling Autumn Maple Leaves using our single sculpted 7-lobed RGBA Japanese Maple leaf!
  const maxFallen = 75;
  let resolveFallen!: () => void;
  trackAssetPromise(new Promise<void>((res) => { resolveFallen = res; }));
  const fallenLeafTex = new THREE.TextureLoader().load(
    './textures/maple-single-autumn.webp',
    () => resolveFallen(),
    undefined,
    () => resolveFallen(),
  );
  fallenLeafTex.colorSpace = THREE.SRGBColorSpace;
  const fallenLeafGeo = new THREE.PlaneGeometry(0.027, 0.027, 4, 4);
  // Subtle upward dry-leaf curl so settled autumn leaves sit dimensionally on cedar planks & moss!
  {
    const fPos = fallenLeafGeo.attributes.position;
    for (let i = 0; i < fPos.count; i++) {
      const fx = fPos.getX(i);
      const fy = fPos.getY(i);
      const r2 = (fx * fx + fy * fy) / (0.0135 * 0.0135);
      fPos.setZ(i, r2 * 0.0022);
    }
    fallenLeafGeo.computeVertexNormals();
  }
  const fallenLeafMat = new THREE.MeshStandardMaterial({
    map: fallenLeafTex,
    alphaTest: 0.42,
    color: '#ffffff',
    roughness: 0.66,
    side: THREE.DoubleSide,
  });
  const fallenLeafMesh = new THREE.InstancedMesh(fallenLeafGeo, fallenLeafMat, maxFallen);
  fallenLeafMesh.castShadow = true;
  fallenLeafMesh.receiveShadow = true;
  fallenLeafMesh.frustumCulled = false;
  fallenLeafMesh.userData.skipAO = true;
  group.add(fallenLeafMesh);

  const fallenLeaves: FallingParticle[] = [];
  const dummy = new THREE.Object3D();
  for (let i = 0; i < maxFallen; i++) {
    dummy.scale.set(0, 0, 0);
    dummy.updateMatrix();
    fallenLeafMesh.setMatrixAt(i, dummy.matrix);
    fallenLeafMesh.setColorAt(i, new THREE.Color('#c84422'));
  }
  fallenLeafMesh.instanceMatrix.needsUpdate = true;

  function spawnFallingLeaf(worldPos: THREE.Vector3, color: THREE.Color) {
    if (fallenLeaves.length >= maxFallen) {
      fallenLeaves.shift();
    }
    fallenLeaves.push({
      pos: worldPos.clone(),
      vel: new THREE.Vector3(
        (Math.random() - 0.5) * 0.07,
        -0.05 - Math.random() * 0.04,
        (Math.random() - 0.5) * 0.07,
      ),
      rot: new THREE.Euler(Math.random() * 6, Math.random() * 6, Math.random() * 6),
      rotVel: new THREE.Vector3(
        (Math.random() - 0.5) * 3.5,
        (Math.random() - 0.5) * 2.4,
        (Math.random() - 0.5) * 3.5,
      ),
      color: color.clone(),
      scale: 0.85 + Math.random() * 0.55,
      settled: false,
      life: 0,
      maxLife: 24 + Math.random() * 18,
      phase: Math.random() * Math.PI * 2,
    });
  }

  // -------------------------------------------------------------------------
  // 7. PMREM HDRI Sky Baker (essential for realistic copper wire reflections!)
  // -------------------------------------------------------------------------
  let pmremGenerator: THREE.PMREMGenerator | null = null;
  let currentEnvRT: THREE.WebGLRenderTarget | null = null;
  const envScene = new THREE.Scene();
  const envSkyMesh = new THREE.Mesh(new THREE.SphereGeometry(10, 24, 16), skyMat);
  envScene.add(envSkyMesh);
  // Add a warm bounce floor in envScene so undersides of copper coils reflect warm cedar wood!
  const envFloor = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20),
    new THREE.MeshBasicMaterial({ color: '#6b4e38' }),
  );
  envFloor.rotation.x = -Math.PI / 2;
  envFloor.position.y = -2;
  envScene.add(envFloor);
  // Add a bright neutral wall behind in envScene matching the house siding bounce!
  const envWall = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 12),
    new THREE.MeshBasicMaterial({ color: '#c4bdb0' }),
  );
  envWall.position.set(0, 2, -4);
  envScene.add(envWall);

  function updatePMREM(renderer: THREE.WebGLRenderer, _seasonInfo: SeasonInfo, _hourOfDay: number) {
    if (!pmremGenerator) {
      pmremGenerator = new THREE.PMREMGenerator(renderer);
      pmremGenerator.compileEquirectangularShader();
    }
    const nextRT = pmremGenerator.fromScene(envScene, 0.03);
    scene.environment = nextRT.texture;
    if (currentEnvRT) currentEnvRT.dispose();
    currentEnvRT = nextRT;
  }

  // -------------------------------------------------------------------------
  // 8. Seasonal + Time-of-Day Atmosphere Updater
  // -------------------------------------------------------------------------
  let animTime = 0;
  let smoothWetness = 0;

  /**
   * Computes authentic Portland, Oregon (45.5° N) weather state for a given dayOfYear:
   * - Dry, radiant, long sun-drenched summers (Jul–Sep)
   * - Crisp golden early Oct -> misty Pacific Northwest rain in late Oct–Feb
   * - Rare brief winter snow/frost cold snaps in Jan/Feb (~15% of winter days)
   * - Spring showers & "Juneuary" marine overcast alternating cleanly with sunbreaks
   */
  function getPortlandWeather(dayOfYear: number): {
    overcast: number;
    rainIntensity: number;
    snowIntensity: number;
    frostAmount: number;
    sunrise: number;
    sunset: number;
  } {
    const d = ((dayOfYear % 365) + 365) % 365;
    // Day 0 = March 20 (Vernal Equinox), Day 93 = June 21 (Summer Solstice), Day 276 = Dec 21 (Winter Solstice)
    const calDay = (d + 79) % 365; // Jan 1 = 0, Jul 1 = 181, Nov 1 = 304

    // True 45.5° N Portland daylight curve (June 21: ~5:22–21:03; Dec 21: ~7:48–16:28)
    const solsticeWave = Math.sin((d / 365) * Math.PI * 2); // +1 at Jun 21, -1 at Dec 21
    const sunrise = 6.6 - solsticeWave * 1.25;
    const sunset = 18.8 + solsticeWave * 2.25;

    // Real Portland monthly wet/cloudy propensity (0 = dry sunny July/Aug, 1 = wet misty Nov/Dec/Jan)
    // Peak wet around Dec 1 (calDay 335), driest around Jul 28 (calDay 208)
    const seasonalWet = 0.5 + 0.5 * Math.cos(((calDay - 335) / 365) * Math.PI * 2);
    // Sharpen Portland's famously dry summer trough (Jul-Sep)
    const baseRainProb = Math.pow(seasonalWet, 1.55);

    // Deterministic multi-day Pacific Northwest frontal wave (3-to-7 day weather systems!)
    const frontWave =
      0.5 +
      0.30 * Math.sin(d * 0.92 + 0.6) +
      0.16 * Math.sin(d * 2.15 + 1.9) +
      0.08 * Math.cos(d * 4.3);

    // Overcast & rain intensity
    const rainSignal = baseRainProb * 0.78 + frontWave * 0.42 - 0.56;
    const isDrySummer = calDay >= 182 && calDay <= 258; // July 2 – Sept 15: Portland's legendary dry summer!
    const rawRain = isDrySummer ? Math.max(0, rainSignal - 0.35) : Math.max(0, rainSignal);
    const rainPower = Math.min(1, rawRain * 2.4);

    // Rare Portland winter cold-snap snow/frost (mostly late Dec – mid Feb when cold east gorge wind meets moisture)
    const inColdWindow = calDay <= 52 || calDay >= 348;
    const coldSnap = inColdWindow && Math.sin(d * 1.45 + 2.1) > 0.62;
    const snowIntensity = coldSnap ? Math.min(1, 0.35 + rainPower * 0.65) : 0;
    const rainIntensity = coldSnap ? 0 : rainPower;
    const frostAmount = coldSnap ? 0.68 : inColdWindow ? Math.max(0, (1 - rainPower) * 0.22) : 0;

    const overcast = Math.max(
      0,
      Math.min(1, baseRainProb * 0.48 + rainPower * 0.52 + snowIntensity * 0.45 + (frontWave - 0.5) * 0.35),
    );

    return { overcast, rainIntensity, snowIntensity, frostAmount, sunrise, sunset };
  }

  function updateAtmosphere(
    seasonInfo: SeasonInfo,
    hourOfDay: number,
    dt: number,
    dayOfYear = 118,
  ) {
    animTime += dt;

    const wx = getPortlandWeather(dayOfYear);
    skyUniforms.uOvercast.value = wx.overcast;

    // Smooth cedar wood rain-wetness (darkens & gains realistic damp satin sheen during Portland rain!)
    const targetWet = Math.min(1, wx.rainIntensity * 1.25 + wx.overcast * 0.15);
    smoothWetness += (targetWet - smoothWetness) * Math.min(1, dt * 1.5);
    for (let i = 0; i < plankMaterials.length; i++) {
      const baseTint = new THREE.Color(plankTints[i % plankTints.length]);
      baseTint.multiplyScalar(1 - smoothWetness * 0.30);
      plankMaterials[i].color.copy(baseTint);
      plankMaterials[i].roughness = 0.94 - smoothWetness * 0.46;
    }

    // Authentic 45.5° N Portland sun arc
    const h = ((hourOfDay % 24) + 24) % 24;
    const dayLen = Math.max(8, wx.sunset - wx.sunrise);
    const dayArc = Math.max(0, Math.min(1, (h - wx.sunrise) / dayLen));
    const isNight = h < wx.sunrise || h > wx.sunset;
    const maxElev =
      seasonInfo.season === 'summer'
        ? 1.18
        : seasonInfo.season === 'winter'
          ? 0.54
          : 0.88;
    const sunElev = isNight ? 0.42 : Math.max(0.14, Math.sin(dayArc * Math.PI) * maxElev);
    const sunAzim = isNight ? -0.6 : -1.12 + dayArc * 2.24;

    const sunDir = new THREE.Vector3(
      Math.sin(sunAzim) * Math.cos(sunElev),
      Math.sin(sunElev),
      Math.cos(sunAzim) * Math.cos(sunElev) * 0.85 + 0.32,
    ).normalize();

    sunLight.position.copy(sunDir).multiplyScalar(3.4);
    skyUniforms.uSunDir.value.copy(sunDir);

    // Pacific Northwest / Portland seasonal palettes
    const palettes = {
      spring: {
        top: new THREE.Color('#4780be'),
        horizon: new THREE.Color('#dce9f3'),
        sun: new THREE.Color('#fff5e4'),
        hemiSky: new THREE.Color('#cde2f7'),
        hemiGround: new THREE.Color('#7b6854'),
        sunIntensity: 3.05,
      },
      summer: {
        top: new THREE.Color('#2a6ab6'),
        horizon: new THREE.Color('#d4e7f7'),
        sun: new THREE.Color('#fff9ee'),
        hemiSky: new THREE.Color('#c8e4ff'),
        hemiGround: new THREE.Color('#7d664c'),
        sunIntensity: 3.45,
      },
      autumn: {
        top: new THREE.Color('#4e719c'),
        horizon: new THREE.Color('#e6d7c4'),
        sun: new THREE.Color('#ffdcb0'),
        hemiSky: new THREE.Color('#d8d6d0'),
        hemiGround: new THREE.Color('#7b5d44'),
        sunIntensity: 2.75,
      },
      winter: {
        top: new THREE.Color('#5a728a'),
        horizon: new THREE.Color('#cfd8e0'),
        sun: new THREE.Color('#e8eff7'),
        hemiSky: new THREE.Color('#c4d0dc'),
        hemiGround: new THREE.Color('#6f6d6c'),
        sunIntensity: 2.15,
      },
    };

    const pal = palettes[seasonInfo.season];
    const overcastSky = new THREE.Color('#9ea9b3');
    const overcastHor = new THREE.Color('#cbd2d8');

    // Golden-hour warmth near sunrise/sunset (softened by overcast marine layer)
    const golden = isNight
      ? 0
      : Math.pow(1 - Math.min(1, Math.sin(dayArc * Math.PI) * 1.65), 2) * (1 - wx.overcast * 0.7);
    const warmGold = new THREE.Color('#ffb870');
    const nightTop = new THREE.Color('#152032');
    const nightHor = new THREE.Color('#26354a');

    if (isNight) {
      skyUniforms.uTopColor.value.copy(nightTop);
      skyUniforms.uHorizonColor.value.copy(nightHor);
      skyUniforms.uSunColor.value.set('#b8d0f2');
      sunLight.color.set('#d2e0f5');
      sunLight.intensity = 1.1;
      hemiLight.color.set('#536885');
      hemiLight.groundColor.set('#4a3c2e');
      hemiLight.intensity = 0.72;
      fillLight.color.set('#ffcf96');
      fillLight.intensity = 0.85;
    } else {
      const topCol = pal.top.clone().lerp(overcastSky, wx.overcast * 0.82).lerp(new THREE.Color('#5a6885'), golden * 0.42);
      const horCol = pal.horizon.clone().lerp(overcastHor, wx.overcast * 0.78).lerp(new THREE.Color('#f4c79d'), golden * 0.62);
      skyUniforms.uTopColor.value.copy(topCol);
      skyUniforms.uHorizonColor.value.copy(horCol);
      skyUniforms.uSunColor.value.copy(pal.sun).lerp(warmGold, golden * 0.58);
      sunLight.color.copy(pal.sun).lerp(new THREE.Color('#e2e8ee'), wx.overcast * 0.65).lerp(warmGold, golden * 0.52);
      // Soft overcast Pacific Northwest light reduces harsh directional sun & raises soft diffuse sky light!
      sunLight.intensity = pal.sunIntensity * (1 - wx.overcast * 0.62) * (1 - golden * 0.25);
      hemiLight.color.copy(pal.hemiSky).lerp(new THREE.Color('#cfd8e0'), wx.overcast * 0.6);
      hemiLight.groundColor.copy(pal.hemiGround);
      hemiLight.intensity = 0.92 + wx.overcast * 0.45;
      fillLight.color.set('#ebe0d2');
      fillLight.intensity = 0.52 + wx.overcast * 0.22;
    }

    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.color.copy(skyUniforms.uHorizonColor.value);
      scene.fog.density = 0.036 + wx.overcast * 0.022 + wx.rainIntensity * 0.015;
    }

    // Rare Portland winter frost patches on wooden table during cold snaps
    frostMat.opacity = wx.frostAmount * 0.68;

    // 1. Portland Fine Rain / Drizzle Streaks
    const rainCount = Math.floor(maxRain * wx.rainIntensity);
    rainMat.opacity = wx.rainIntensity * 0.19;
    for (let i = 0; i < maxRain; i++) {
      if (i >= rainCount) {
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        rainMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      const r = rainData[i];
      r.y -= r.speed * dt;
      r.x += 0.14 * dt; // Gentle coastal breeze tilt
      if (r.y < 0.0) {
        r.y = 1.35 + Math.random() * 0.35;
        r.x = (Math.random() - 0.5) * 2.2;
        r.z = (Math.random() - 0.5) * 1.2;
      }
      dummy.position.set(r.x, r.y, r.z);
      dummy.rotation.set(0, 0, -0.075);
      dummy.scale.set(1, 0.8 + wx.rainIntensity * 0.5, 1);
      dummy.updateMatrix();
      rainMesh.setMatrixAt(i, dummy.matrix);
    }
    rainMesh.instanceMatrix.needsUpdate = true;

    // 2. Snowflakes (rare Portland cold snaps) OR Spring blossom/pollen motes on dry days
    const isSnowing = wx.snowIntensity > 0.05;
    const isSpringSun = seasonInfo.season === 'spring' && wx.rainIntensity < 0.15;
    const visibleCount = isSnowing
      ? Math.floor(maxAmbient * (0.35 + wx.snowIntensity * 0.65))
      : isSpringSun
        ? 34
        : wx.rainIntensity < 0.1
          ? 14
          : 0;

    ambMat.color.set(isSnowing ? '#f5f9ff' : isSpringSun ? '#ffeef2' : '#fff7dc');
    ambMat.opacity = isSnowing ? 0.78 : isSpringSun ? 0.45 : 0.22;

    for (let i = 0; i < maxAmbient; i++) {
      if (i >= visibleCount) {
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        ambMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      const p = ambData[i];
      p.y -= p.speed * dt * (isSnowing ? 1.45 : 0.45);
      p.x += Math.sin(animTime * 0.9 + p.phase) * dt * 0.06;
      if (p.y < -0.15) {
        p.y = 1.45 + Math.random() * 0.4;
        p.x = (Math.random() - 0.5) * 2.8;
        p.z = (Math.random() - 0.5) * 1.4;
      }
      dummy.position.set(p.x, p.y, p.z);
      dummy.rotation.set(animTime + p.phase, animTime * 0.7 + p.phase, 0);
      const s = isSnowing ? 0.65 : isSpringSun ? 0.85 : 0.35;
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      ambMesh.setMatrixAt(i, dummy.matrix);
    }
    ambMesh.instanceMatrix.needsUpdate = true;

    // Update 3D fallen autumn leaves settling onto the cedar wood table
    let leafDirty = false;
    for (let i = 0; i < maxFallen; i++) {
      const fl = fallenLeaves[i];
      if (!fl) {
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        fallenLeafMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      leafDirty = true;
      fl.life += dt;
      if (!fl.settled) {
        fl.pos.x += (fl.vel.x + Math.sin(animTime * 2.8 + fl.phase) * 0.065) * dt;
        fl.pos.y += fl.vel.y * dt;
        fl.pos.z += (fl.vel.z + Math.cos(animTime * 2.1 + fl.phase) * 0.045) * dt;
        fl.rot.x += fl.rotVel.x * dt;
        fl.rot.y += fl.rotVel.y * dt;
        fl.rot.z += fl.rotVel.z * dt;

        // Land cleanly on the pot moss mound (if inside pot rim) OR on the weathered cedar table planks!
        const inPot = (fl.pos.x / 0.135) * (fl.pos.x / 0.135) + (fl.pos.z / 0.098) * (fl.pos.z / 0.098) < 1.0;
        const overTable =
          Math.abs(fl.pos.x) < tableWidth * 0.48 && Math.abs(fl.pos.z) < tableDepth * 0.48;
        if (inPot && fl.pos.y <= 0.105) {
          fl.pos.y = 0.103 + (i % 5) * 0.0005;
          fl.rot.set(-Math.PI / 2 + (Math.random() - 0.5) * 0.22, 0, fl.rot.y);
          fl.settled = true;
        } else if (!inPot && overTable && fl.pos.y <= tableTopY + 0.0022) {
          fl.pos.y = tableTopY + 0.0018 + (i % 5) * 0.0004;
          fl.rot.set(-Math.PI / 2 + (Math.random() - 0.5) * 0.12, 0, fl.rot.y);
          fl.settled = true;
        } else if (fl.pos.y < -0.78) {
          fl.settled = true;
        }
      }
      const fadeOut = fl.life > fl.maxLife - 4 ? Math.max(0, (fl.maxLife - fl.life) / 4) : 1;
      dummy.position.copy(fl.pos);
      dummy.rotation.copy(fl.rot);
      dummy.scale.setScalar(fl.scale * fadeOut);
      dummy.updateMatrix();
      fallenLeafMesh.setMatrixAt(i, dummy.matrix);
      fallenLeafMesh.setColorAt(i, fl.color);
    }
    if (leafDirty) {
      fallenLeafMesh.instanceMatrix.needsUpdate = true;
      if (fallenLeafMesh.instanceColor) fallenLeafMesh.instanceColor.needsUpdate = true;
    }
    // Prune fully faded fallen leaves
    for (let i = fallenLeaves.length - 1; i >= 0; i--) {
      if (fallenLeaves[i].life >= fallenLeaves[i].maxLife) {
        fallenLeaves.splice(i, 1);
      }
    }
  }

  function clearFallingLeaves() {
    fallenLeaves.length = 0;
    for (let i = 0; i < maxFallen; i++) {
      dummy.scale.set(0, 0, 0);
      dummy.updateMatrix();
      fallenLeafMesh.setMatrixAt(i, dummy.matrix);
    }
    fallenLeafMesh.instanceMatrix.needsUpdate = true;
  }

  return {
    group,
    sunLight,
    hemiLight,
    fillLight,
    tableTopY,
    updateAtmosphere,
    getWetness: () => smoothWetness,
    spawnFallingLeaf,
    clearFallingLeaves,
    updatePMREM,
  };
}
