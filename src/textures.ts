import * as THREE from 'three';

export interface PBRTextureSet {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  roughnessMap: THREE.Texture;
}

export interface LeafTexturePair {
  greenMap: THREE.Texture;
  autumnMap: THREE.Texture;
  normalMap: THREE.Texture;
}

const pendingAssetPromises: Promise<void>[] = [];

export function trackAssetPromise(p: Promise<void>): void {
  pendingAssetPromises.push(p);
}

/** Resolves once every photographic WebP texture and derived PBR normal/roughness map has finished loading */
export function whenAllTexturesReady(): Promise<void> {
  return Promise.all(pendingAssetPromises).then(() => undefined);
}

// Fast deterministic 2D value noise & FBM for procedural siding + copper micro-anisotropy + instant fallback
function hash2(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function tileableNoise2D(x: number, y: number, periodX: number, periodY: number, seed: number): number {
  const px = ((x % periodX) + periodX) % periodX;
  const py = ((y % periodY) + periodY) % periodY;
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const x1 = (x0 + 1) % periodX;
  const y1 = (y0 + 1) % periodY;
  const fx = px - x0;
  const fy = py - y0;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbmTileable(
  u: number,
  v: number,
  basePeriodX: number,
  basePeriodY: number,
  octaves: number,
  seed: number,
): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let px = basePeriodX;
  let py = basePeriodY;
  for (let o = 0; o < octaves; o++) {
    sum += amp * tileableNoise2D(u * px, v * py, px, py, seed + o * 97);
    norm += amp;
    amp *= 0.5;
    px *= 2;
    py *= 2;
  }
  return sum / norm;
}

function heightFieldToNormalCanvas(
  heights: Float32Array,
  width: number,
  height: number,
  strength: number,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(width, height);
  const data = img.data;

  for (let y = 0; y < height; y++) {
    const ym = (y - 1 + height) % height;
    const yp = (y + 1) % height;
    for (let x = 0; x < width; x++) {
      const xm = (x - 1 + width) % width;
      const xp = (x + 1) % width;
      const hL = heights[y * width + xm];
      const hR = heights[y * width + xp];
      const hD = heights[ym * width + x];
      const hU = heights[yp * width + x];
      const dx = (hL - hR) * strength;
      const dy = (hD - hU) * strength;
      const dz = 1.0;
      const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
      const idx = (y * width + x) * 4;
      data[idx] = Math.round((dx * invLen * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((dy * invLen * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((dz * invLen * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function heightFieldToNormalMap(
  heights: Float32Array,
  width: number,
  height: number,
  strength: number,
  repeatX = 1,
  repeatY = 1,
): THREE.CanvasTexture {
  const canvas = heightFieldToNormalCanvas(heights, width, height, strength);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 8;
  return tex;
}

function finalizeTexture(
  canvas: HTMLCanvasElement,
  isColor: boolean,
  repeatX = 1,
  repeatY = 1,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Loads a real Nano Banana 3 photographic texture from public/textures/*.webp
 * via THREE.TextureLoader (guaranteeing proper WebGL2 mipmap allocation!)
 * and derives pixel-matched tangent-space Normal + Roughness maps on fixed 512x512 canvases.
 */
function loadPhotographicPBRSet(
  url: string,
  opts: {
    repeatX?: number;
    repeatY?: number;
    normalStrength: number;
    roughMin: number;
    roughMax: number;
    invertRoughness?: boolean;
    fallbackColor: string;
  },
): PBRTextureSet {
  const repeatX = opts.repeatX ?? 1;
  const repeatY = opts.repeatY ?? 1;
  const S = 512;

  // Fixed 512x512 canvases so WebGL2 never hits an immutable texStorage2D resize bug!
  const normCanvas = document.createElement('canvas');
  normCanvas.width = S;
  normCanvas.height = S;
  const nCtx = normCanvas.getContext('2d')!;
  nCtx.fillStyle = 'rgb(128,128,255)';
  nCtx.fillRect(0, 0, S, S);

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = S;
  roughCanvas.height = S;
  const rCtx = roughCanvas.getContext('2d')!;
  const midR = Math.round(((opts.roughMin + opts.roughMax) * 0.5) * 255);
  rCtx.fillStyle = `rgb(${midR},${midR},${midR})`;
  rCtx.fillRect(0, 0, S, S);

  const normalMap = finalizeTexture(normCanvas, false, repeatX, repeatY);
  const roughnessMap = finalizeTexture(roughCanvas, false, repeatX, repeatY);

  const loader = new THREE.TextureLoader();
  let resolveTex!: () => void;
  trackAssetPromise(new Promise<void>((res) => { resolveTex = res; }));

  const map = loader.load(
    url,
    (loadedTex) => {
      loadedTex.wrapS = THREE.RepeatWrapping;
      loadedTex.wrapT = THREE.RepeatWrapping;
      loadedTex.repeat.set(repeatX, repeatY);
      loadedTex.colorSpace = THREE.SRGBColorSpace;
      loadedTex.anisotropy = 8;
      loadedTex.needsUpdate = true;

      const img = loadedTex.image as HTMLImageElement | undefined;
      if (img) {
        const tmp = document.createElement('canvas');
        tmp.width = S;
        tmp.height = S;
        const tCtx = tmp.getContext('2d')!;
        tCtx.drawImage(img, 0, 0, S, S);
        const pixels = tCtx.getImageData(0, 0, S, S).data;

        const heights = new Float32Array(S * S);
        const rImg = rCtx.createImageData(S, S);

        for (let i = 0; i < S * S; i++) {
          const r = pixels[i * 4] / 255;
          const g = pixels[i * 4 + 1] / 255;
          const b = pixels[i * 4 + 2] / 255;
          const lum = r * 0.299 + g * 0.587 + b * 0.114;
          heights[i] = lum;

          const t = opts.invertRoughness ? 1 - lum : lum;
          const rv = Math.round((opts.roughMin + (opts.roughMax - opts.roughMin) * t) * 255);
          rImg.data[i * 4] = rv;
          rImg.data[i * 4 + 1] = rv;
          rImg.data[i * 4 + 2] = rv;
          rImg.data[i * 4 + 3] = 255;
        }
        rCtx.putImageData(rImg, 0, 0);
        roughnessMap.needsUpdate = true;

        const builtNorm = heightFieldToNormalCanvas(heights, S, S, opts.normalStrength);
        nCtx.drawImage(builtNorm, 0, 0);
        normalMap.needsUpdate = true;
      }
      resolveTex();
    },
    undefined,
    () => resolveTex(),
  );

  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeatX, repeatY);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;

  return { map, normalMap, roughnessMap };
}

/** 1. Weathered Outdoor Cedar Wood Table Texture (Nano Banana 3 real photograph) */
export function createWeatheredWoodTextures(): PBRTextureSet {
  return loadPhotographicPBRSet('./textures/wood.webp', {
    repeatX: 1,
    repeatY: 1,
    normalStrength: 3.4,
    roughMin: 0.68,
    roughMax: 0.96,
    invertRoughness: true,
    fallbackColor: '#7b5f47',
  });
}

/** 2. Painted Exterior House Wall Clapboard Siding Texture (crisp procedural heritage exterior paint) */
export function createHouseSidingTextures(seed = 202): PBRTextureSet {
  const W = 512;
  const H = 512;
  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = W;
  albedoCanvas.height = H;
  const aCtx = albedoCanvas.getContext('2d')!;
  const aImg = aCtx.createImageData(W, H);

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = W;
  roughCanvas.height = H;
  const rCtx = roughCanvas.getContext('2d')!;
  const rImg = rCtx.createImageData(W, H);

  const heights = new Float32Array(W * H);

  for (let y = 0; y < H; y++) {
    const v = y / H;
    for (let x = 0; x < W; x++) {
      const u = x / W;

      // Subtle horizontal cedar clapboard wood grain beneath heritage matte exterior paint
      const brushGrain = fbmTileable(u, v, 4, 48, 4, seed);
      const paintStipple = fbmTileable(u, v, 36, 36, 3, seed + 31);
      const subtleWeather = fbmTileable(u, v, 3, 3, 4, seed + 79);

      // Subtle darker weathering near the lower drip edge of each clapboard
      const edgeDirt = Math.pow(Math.max(0, 1 - v * 5.0), 2.0) * 16;

      // Classic warm heritage sage-cream / coastal putty painted wood siding
      const baseR = 205 + (brushGrain - 0.5) * 14 + (subtleWeather - 0.5) * 15 - edgeDirt;
      const baseG = 201 + (brushGrain - 0.5) * 13 + (subtleWeather - 0.5) * 14 - edgeDirt;
      const baseB = 191 + (brushGrain - 0.5) * 11 + (subtleWeather - 0.5) * 12 - edgeDirt;

      const idx = (y * W + x) * 4;
      aImg.data[idx] = Math.max(0, Math.min(255, baseR));
      aImg.data[idx + 1] = Math.max(0, Math.min(255, baseG));
      aImg.data[idx + 2] = Math.max(0, Math.min(255, baseB));
      aImg.data[idx + 3] = 255;

      heights[y * W + x] = brushGrain * 0.65 + paintStipple * 0.35;

      const rough = Math.max(0.56, Math.min(0.92, 0.74 + (paintStipple - 0.5) * 0.16 + edgeDirt * 0.008));
      const rv = Math.round(rough * 255);
      rImg.data[idx] = rv;
      rImg.data[idx + 1] = rv;
      rImg.data[idx + 2] = rv;
      rImg.data[idx + 3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);

  return {
    map: finalizeTexture(albedoCanvas, true, 2, 1),
    normalMap: heightFieldToNormalMap(heights, W, H, 2.4, 2, 1),
    roughnessMap: finalizeTexture(roughCanvas, false, 2, 1),
  };
}

/** 3. Mature Japanese Maple (Acer palmatum) Bark PBR Textures (Nano Banana 3 real photograph) */
export function createMapleBarkTextures(): PBRTextureSet {
  return loadPhotographicPBRSet('./textures/bark.webp', {
    repeatX: 1,
    repeatY: 2.2,
    normalStrength: 4.5,
    roughMin: 0.72,
    roughMax: 0.98,
    invertRoughness: true,
    fallbackColor: '#766b60',
  });
}

/** 4. Unglazed Japanese Tokoname Stoneware Ceramic Pot PBR Textures (Nano Banana 3 real photograph) */
export function createTokonameCeramicTextures(): PBRTextureSet {
  return loadPhotographicPBRSet('./textures/ceramic.webp', {
    repeatX: 2,
    repeatY: 1,
    normalStrength: 2.3,
    roughMin: 0.54,
    roughMax: 0.82,
    invertRoughness: true,
    fallbackColor: '#764938',
  });
}

/** 5. Granular Akadama, Volcanic Lava & Pumice Bonsai Soil PBR Textures (Nano Banana 3 real photograph) */
export function createAkadamaSoilTextures(): PBRTextureSet {
  return loadPhotographicPBRSet('./textures/soil.webp', {
    repeatX: 1.5,
    repeatY: 1.5,
    normalStrength: 5.5,
    roughMin: 0.78,
    roughMax: 0.98,
    invertRoughness: true,
    fallbackColor: '#5a4431',
  });
}

/** 6. Velvety Japanese Cushion Moss PBR Textures (Nano Banana 3 real photograph) */
export function createMossTextures(): PBRTextureSet {
  return loadPhotographicPBRSet('./textures/moss.webp', {
    repeatX: 2,
    repeatY: 2,
    normalStrength: 4.8,
    roughMin: 0.84,
    roughMax: 0.99,
    invertRoughness: true,
    fallbackColor: '#4c6d2c',
  });
}

/** 7. Annealed Copper Wire Brushed Micro-Anisotropic Normal & Roughness Maps */
export function createCopperWireMaps(seed = 707): {
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const W = 256;
  const H = 256;
  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = W;
  roughCanvas.height = H;
  const rCtx = roughCanvas.getContext('2d')!;
  const rImg = rCtx.createImageData(W, H);
  const heights = new Float32Array(W * H);

  for (let y = 0; y < H; y++) {
    const v = y / H;
    for (let x = 0; x < W; x++) {
      const u = x / W;
      const drawLines = fbmTileable(u, v, 4, 48, 3, seed);
      const handling = fbmTileable(u, v, 14, 14, 3, seed + 59);
      heights[y * W + x] = drawLines * 0.6 + handling * 0.4;

      const rough = Math.max(0.15, Math.min(0.45, 0.24 + (handling - 0.5) * 0.14 + (drawLines - 0.5) * 0.08));
      const rv = Math.round(rough * 255);
      const idx = (y * W + x) * 4;
      rImg.data[idx] = rv;
      rImg.data[idx + 1] = rv;
      rImg.data[idx + 2] = rv;
      rImg.data[idx + 3] = 255;
    }
  }
  rCtx.putImageData(rImg, 0, 0);

  return {
    normalMap: heightFieldToNormalMap(heights, W, H, 1.5, 8, 1),
    roughnessMap: finalizeTexture(roughCanvas, false, 8, 1),
  };
}

/**
 * 8. Botanical Macro Japanese Maple (Acer palmatum) Leaf Spray Textures (Nano Banana 3 true RGBA PNGs!)
 * Returns both Summer Green and Peak Autumn Crimson photographic RGBA sprites + derived venation normal map!
 */
export function createMapleLeafTextures(): LeafTexturePair {
  const loader = new THREE.TextureLoader();

  let resolveGreen!: () => void;
  let resolveAutumn!: () => void;
  let resolveNorm!: () => void;
  trackAssetPromise(new Promise<void>((res) => { resolveGreen = res; }));
  trackAssetPromise(new Promise<void>((res) => { resolveAutumn = res; }));
  trackAssetPromise(new Promise<void>((res) => { resolveNorm = res; }));

  const greenMap = loader.load(
    './textures/maple-leaf-green.webp',
    (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      tex.needsUpdate = true;
      resolveGreen();
    },
    undefined,
    () => resolveGreen(),
  );
  greenMap.colorSpace = THREE.SRGBColorSpace;
  greenMap.anisotropy = 8;

  const autumnMap = loader.load(
    './textures/maple-leaf-autumn.webp',
    (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      tex.needsUpdate = true;
      resolveAutumn();
    },
    undefined,
    () => resolveAutumn(),
  );
  autumnMap.colorSpace = THREE.SRGBColorSpace;
  autumnMap.anisotropy = 8;

  // Derive leaf venation normal map directly from green maple sprite on fixed 512x512 canvas
  const S = 512;
  const normCanvas = document.createElement('canvas');
  normCanvas.width = S;
  normCanvas.height = S;
  const nCtx = normCanvas.getContext('2d')!;
  nCtx.fillStyle = 'rgb(128,128,255)';
  nCtx.fillRect(0, 0, S, S);

  const normalMap = new THREE.CanvasTexture(normCanvas);
  normalMap.wrapS = THREE.ClampToEdgeWrapping;
  normalMap.wrapT = THREE.ClampToEdgeWrapping;
  normalMap.anisotropy = 8;

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    const tmp = document.createElement('canvas');
    tmp.width = S;
    tmp.height = S;
    const tCtx = tmp.getContext('2d')!;
    tCtx.drawImage(img, 0, 0, S, S);
    const data = tCtx.getImageData(0, 0, S, S).data;
    const heights = new Float32Array(S * S);
    for (let i = 0; i < S * S; i++) {
      const a = data[i * 4 + 3] / 255;
      const lum = (data[i * 4] * 0.3 + data[i * 4 + 1] * 0.59 + data[i * 4 + 2] * 0.11) / 255;
      heights[i] = lum * a;
    }
    const built = heightFieldToNormalCanvas(heights, S, S, 2.2);
    nCtx.drawImage(built, 0, 0);
    normalMap.needsUpdate = true;
    resolveNorm();
  };
  img.onerror = () => resolveNorm();
  img.src = './textures/maple-leaf-green.webp';

  return { greenMap, autumnMap, normalMap };
}
