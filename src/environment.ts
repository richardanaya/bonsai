import * as THREE from 'three';
import { SeasonInfo } from './types';
import { createHouseSidingTextures, createWeatheredWoodTextures, trackAssetPromise } from './textures';

export interface OutdoorEnvironment {
  group: THREE.Group;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  fillLight: THREE.DirectionalLight;
  tableTopY: number;
  updateAtmosphere: (seasonInfo: SeasonInfo, hourOfDay: number, dt: number) => void;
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
          // Soft realistic outdoor cumulus wisps
          vec2 cloudUV = dir.xz / (h + 0.22) * 1.4;
          float c = smoothstep(0.52, 0.84, fbm(cloudUV));
          float cloudFade = smoothstep(0.02, 0.28, h);
          col = mix(col, mix(uHorizonColor, vec3(1.0), 0.65), c * cloudFade * 0.42);
        } else {
          col = mix(uHorizonColor * 0.85, uGroundColor, clamp(-h * 3.5, 0.0, 1.0));
        }

        // Solar glow + sun disc (great for realistic metallic copper IBL reflections!)
        float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
        col += uSunColor * pow(sunDot, 12.0) * 0.28;
        col += uSunColor * pow(sunDot, 220.0) * 1.65;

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
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 0.5;
  sunLight.shadow.camera.far = 9.0;
  const d = 1.05;
  sunLight.shadow.camera.left = -d;
  sunLight.shadow.camera.right = d;
  sunLight.shadow.camera.top = d;
  sunLight.shadow.camera.bottom = -d;
  sunLight.shadow.bias = -0.00035;
  sunLight.shadow.normalBias = 0.012;
  sunLight.shadow.radius = 2.4;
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

  const wallWidth = 5.4;
  const boardReveal = 0.145; // Classic 5.75-inch exterior lap siding reveal
  const boardHeight = 0.168;
  const boardThick = 0.018;
  const boardCount = 19;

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

  // Vertical exterior corner trim boards on left and right ends of the house wall
  const cornerTrimGeo = new THREE.BoxGeometry(0.11, boardCount * boardReveal + 0.4, 0.042);
  const cornerTrimL = new THREE.Mesh(cornerTrimGeo, trimMat);
  cornerTrimL.position.set(-wallWidth / 2 + 0.055, 0.55, 0.014);
  cornerTrimL.castShadow = true;
  cornerTrimL.receiveShadow = true;
  wallGroup.add(cornerTrimL);

  const cornerTrimR = cornerTrimL.clone();
  cornerTrimR.position.x = wallWidth / 2 - 0.055;
  wallGroup.add(cornerTrimR);

  // Subtle horizontal window sill & lower casing hint high up on the left side of the siding wall
  const windowGroup = new THREE.Group();
  windowGroup.position.set(-1.35, 0.88, 0.015);
  wallGroup.add(windowGroup);

  const sill = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.036, 0.085), trimMat);
  sill.position.set(0, -0.42, 0.025);
  sill.castShadow = true;
  sill.receiveShadow = true;
  windowGroup.add(sill);

  const apronTrim = new THREE.Mesh(new THREE.BoxGeometry(0.88, 0.045, 0.026), trimMat);
  apronTrim.position.set(0, -0.46, 0.005);
  apronTrim.castShadow = true;
  windowGroup.add(apronTrim);

  const frameLeft = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.92, 0.034), trimMat);
  frameLeft.position.set(-0.41, 0.04, 0.01);
  frameLeft.castShadow = true;
  windowGroup.add(frameLeft);

  const frameRight = frameLeft.clone();
  frameRight.position.x = 0.41;
  windowGroup.add(frameRight);

  const glassMat = new THREE.MeshPhysicalMaterial({
    color: '#1b242c',
    roughness: 0.06,
    metalness: 0.1,
    reflectivity: 0.9,
    clearcoat: 1.0,
  });
  const glassPane = new THREE.Mesh(new THREE.PlaneGeometry(0.76, 0.88), glassMat);
  glassPane.position.set(0, 0.04, 0.004);
  windowGroup.add(glassPane);

  // Soft roof eave overhang high above so sunlight feels naturally architectural
  const eave = new THREE.Mesh(new THREE.BoxGeometry(wallWidth + 0.4, 0.09, 0.55), trimMat);
  eave.position.set(0, 1.98, 0.24);
  eave.castShadow = true;
  wallGroup.add(eave);

  // Subtle distant backyard cedar fence & greenery backdrop beyond the house corner
  const fenceMat = new THREE.MeshStandardMaterial({
    color: '#7f7264',
    roughness: 0.95,
  });
  const backFence = new THREE.Mesh(new THREE.BoxGeometry(16, 1.85, 0.06), fenceMat);
  backFence.position.set(2.4, 0.1, -3.2);
  backFence.receiveShadow = true;
  group.add(backFence);

  const hedgeMat = new THREE.MeshStandardMaterial({
    color: '#3f5734',
    roughness: 0.95,
  });
  const hedgeGroup = new THREE.Group();
  const hedgePositions = [
    [3.1, 0.65, -2.5, 0.85],
    [3.8, 0.5, -2.2, 0.72],
    [2.3, 0.48, -2.7, 0.68],
    [-3.4, 0.58, -2.4, 0.82],
    [-4.1, 0.5, -2.0, 0.75],
  ];
  const hedgeGeo = new THREE.IcosahedronGeometry(1, 2);
  for (const [hx, hy, hz, hs] of hedgePositions) {
    const h = new THREE.Mesh(hedgeGeo, hedgeMat);
    h.position.set(hx, hy, hz);
    h.scale.set(hs * 1.25, hs * 0.92, hs);
    hedgeGroup.add(h);
  }
  group.add(hedgeGroup);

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

  const ambData = Array.from({ length: maxAmbient }, (_, i) => ({
    x: (Math.sin(i * 12.9898) * 0.5) * 3.2,
    y: Math.random() * 1.6,
    z: (Math.cos(i * 78.233) * 0.5) * 2.0,
    speed: 0.08 + (i % 7) * 0.018,
    phase: i * 0.73,
  }));

  // Falling Autumn Maple Leaves using our real photographic RGBA Japanese Maple leaf sprite!
  const maxFallen = 75;
  let resolveFallen!: () => void;
  trackAssetPromise(new Promise<void>((res) => { resolveFallen = res; }));
  const fallenLeafTex = new THREE.TextureLoader().load(
    './textures/maple-leaf-autumn.webp',
    () => resolveFallen(),
    undefined,
    () => resolveFallen(),
  );
  fallenLeafTex.colorSpace = THREE.SRGBColorSpace;
  const fallenLeafGeo = new THREE.PlaneGeometry(0.032, 0.032);
  const fallenLeafMat = new THREE.MeshStandardMaterial({
    map: fallenLeafTex,
    alphaTest: 0.42,
    color: '#ffffff',
    roughness: 0.72,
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

  function updateAtmosphere(seasonInfo: SeasonInfo, hourOfDay: number, dt: number) {
    animTime += dt;

    // Clamp effective visual daylight hour softly or allow realistic dawn->dusk->evening porch light
    const h = ((hourOfDay % 24) + 24) % 24;
    // Map 6:00..20:00 to sun arc 0..PI; at night keep gentle moonlit/porch lamp visibility so bonsai stays gorgeous!
    const dayArc = Math.max(0, Math.min(1, (h - 5.5) / 14.5));
    const isNight = h < 5.5 || h > 20.0;
    const sunElev = isNight
      ? 0.42
      : Math.max(0.18, Math.sin(dayArc * Math.PI) * (seasonInfo.season === 'winter' ? 0.72 : seasonInfo.season === 'summer' ? 1.15 : 0.94));
    const sunAzim = isNight ? -0.6 : -1.05 + dayArc * 2.15;

    const sunDir = new THREE.Vector3(
      Math.sin(sunAzim) * Math.cos(sunElev),
      Math.sin(sunElev),
      Math.cos(sunAzim) * Math.cos(sunElev) * 0.85 + 0.32,
    ).normalize();

    sunLight.position.copy(sunDir).multiplyScalar(3.4);
    skyUniforms.uSunDir.value.copy(sunDir);

    // Seasonal sky & light color palettes
    const palettes = {
      spring: {
        top: new THREE.Color('#4783c6'),
        horizon: new THREE.Color('#ddebf5'),
        sun: new THREE.Color('#fff5e1'),
        hemiSky: new THREE.Color('#cfe5ff'),
        hemiGround: new THREE.Color('#7f6952'),
        hedge: new THREE.Color('#49693a'),
        sunIntensity: 3.1,
      },
      summer: {
        top: new THREE.Color('#2d6cb8'),
        horizon: new THREE.Color('#d2e6f7'),
        sun: new THREE.Color('#fffaf0'),
        hemiSky: new THREE.Color('#c8e4ff'),
        hemiGround: new THREE.Color('#7d664c'),
        hedge: new THREE.Color('#35522a'),
        sunIntensity: 3.45,
      },
      autumn: {
        top: new THREE.Color('#4d73a3'),
        horizon: new THREE.Color('#ebd8c2'),
        sun: new THREE.Color('#ffddb0'),
        hemiSky: new THREE.Color('#e0d8cc'),
        hemiGround: new THREE.Color('#805d42'),
        hedge: new THREE.Color('#6b5a34'),
        sunIntensity: 2.85,
      },
      winter: {
        top: new THREE.Color('#5a7591'),
        horizon: new THREE.Color('#d7e1ea'),
        sun: new THREE.Color('#eef4ff'),
        hemiSky: new THREE.Color('#cad8e6'),
        hemiGround: new THREE.Color('#78787a'),
        hedge: new THREE.Color('#444f42'),
        sunIntensity: 2.35,
      },
    };

    const pal = palettes[seasonInfo.season];

    // Golden-hour warmth near sunrise/sunset
    const golden = isNight ? 0 : Math.pow(1 - Math.min(1, Math.sin(dayArc * Math.PI) * 1.65), 2);
    const warmGold = new THREE.Color('#ffb870');
    const nightTop = new THREE.Color('#182438');
    const nightHor = new THREE.Color('#2c3c52');

    if (isNight) {
      skyUniforms.uTopColor.value.copy(nightTop);
      skyUniforms.uHorizonColor.value.copy(nightHor);
      skyUniforms.uSunColor.value.set('#b8d0f2');
      sunLight.color.set('#d2e0f5');
      sunLight.intensity = 1.15; // Soft moonlight + exterior porch lamp
      hemiLight.color.set('#556b8c');
      hemiLight.groundColor.set('#4d3e30');
      hemiLight.intensity = 0.72;
      fillLight.color.set('#ffcf96'); // Warm house porch sconce bounce!
      fillLight.intensity = 0.85;
    } else {
      skyUniforms.uTopColor.value.copy(pal.top).lerp(new THREE.Color('#5a6885'), golden * 0.45);
      skyUniforms.uHorizonColor.value.copy(pal.horizon).lerp(new THREE.Color('#f4c79d'), golden * 0.65);
      skyUniforms.uSunColor.value.copy(pal.sun).lerp(warmGold, golden * 0.6);
      sunLight.color.copy(pal.sun).lerp(warmGold, golden * 0.55);
      sunLight.intensity = pal.sunIntensity * (1 - golden * 0.28);
      hemiLight.color.copy(pal.hemiSky);
      hemiLight.groundColor.copy(pal.hemiGround);
      hemiLight.intensity = 0.92;
      fillLight.color.set('#f2dec4');
      fillLight.intensity = 0.52;
    }

    hedgeMat.color.copy(pal.hedge);
    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.color.copy(skyUniforms.uHorizonColor.value);
    }

    // Update winter frost patches on the wooden table
    frostMat.opacity = seasonInfo.frostFactor * 0.72;

    // Update ambient seasonal particles (snow in winter, soft blossom motes in spring, subtle sun dust in summer)
    const isWinter = seasonInfo.season === 'winter';
    const isSpring = seasonInfo.season === 'spring';
    const visibleCount = isWinter
      ? Math.floor(maxAmbient * (0.4 + seasonInfo.frostFactor * 0.6))
      : isSpring
        ? 38
        : 18;

    ambMat.color.set(isWinter ? '#f5f9ff' : isSpring ? '#ffeef2' : '#fff7dc');
    ambMat.opacity = isWinter ? 0.78 : isSpring ? 0.48 : 0.24;

    for (let i = 0; i < maxAmbient; i++) {
      if (i >= visibleCount) {
        dummy.scale.set(0, 0, 0);
        dummy.updateMatrix();
        ambMesh.setMatrixAt(i, dummy.matrix);
        continue;
      }
      const p = ambData[i];
      p.y -= p.speed * dt * (isWinter ? 1.45 : 0.45);
      p.x += Math.sin(animTime * 0.9 + p.phase) * dt * 0.06;
      if (p.y < -0.15) {
        p.y = 1.45 + Math.random() * 0.4;
        p.x = (Math.random() - 0.5) * 2.8;
        p.z = (Math.random() - 0.5) * 1.4;
      }
      dummy.position.set(p.x, p.y, p.z);
      dummy.rotation.set(animTime + p.phase, animTime * 0.7 + p.phase, 0);
      const s = isWinter ? 0.65 : isSpring ? 0.85 : 0.35;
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

        // Land cleanly on the table surface (if over table footprint)
        const overTable =
          Math.abs(fl.pos.x) < tableWidth * 0.48 && Math.abs(fl.pos.z) < tableDepth * 0.48;
        if (overTable && fl.pos.y <= tableTopY + 0.003) {
          fl.pos.y = tableTopY + 0.003 + (i % 5) * 0.0004;
          fl.rot.set(-Math.PI / 2, fl.rot.y, 0);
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
    spawnFallingLeaf,
    clearFallingLeaves,
    updatePMREM,
  };
}
