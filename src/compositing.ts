import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { CopyShader } from 'three/examples/jsm/shaders/CopyShader.js';
import { SeasonInfo } from './types';

export interface PhotographicCompositor {
  composer: EffectComposer;
  render: (
    dt: number,
    focusDistance: number,
    seasonInfo: SeasonInfo,
    hourOfDay: number,
  ) => void;
  setSize: (width: number, height: number, pixelRatio: number) => void;
  setEnabled: (enabled: boolean) => void;
  isEnabled: () => boolean;
}

/**
 * Custom 85mm f/2.8 Photographic Lens & Filmic Color Grading Shader:
 * - True depth-aware circular Vogel-disc bokeh softening the house siding behind the bonsai
 *   while keeping the bonsai, copper coils, pot, and shears razor-sharp (foreground-edge protected!)
 * - Subtle seasonal photographic color grading (split-tone shadows/highlights + saturation harmony)
 * - Ultra-subtle optical edge chromatic aberration, gentle vignette, and fine 35mm organic grain
 */
const PhotographicLensShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.DepthTexture | null },
    uResolution: { value: new THREE.Vector2(1440, 900) },
    uCameraNear: { value: 0.02 },
    uCameraFar: { value: 60.0 },
    uFocusDist: { value: 0.90 },
    uFocusRange: { value: 0.28 },
    uMaxBlur: { value: 4.2 },
    uTime: { value: 0.0 },
    uWarmth: { value: 0.0 },
    uShadowTint: { value: new THREE.Vector3(0.97, 0.99, 1.03) },
    uHighlightTint: { value: new THREE.Vector3(1.02, 1.00, 0.97) },
    uSaturation: { value: 1.04 },
    uContrast: { value: 1.04 },
    uVignette: { value: 0.20 },
    uGrain: { value: 0.010 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    #include <packing>

    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform vec2 uResolution;
    uniform float uCameraNear;
    uniform float uCameraFar;
    uniform float uFocusDist;
    uniform float uFocusRange;
    uniform float uMaxBlur;
    uniform float uTime;
    uniform float uWarmth;
    uniform vec3 uShadowTint;
    uniform vec3 uHighlightTint;
    uniform float uSaturation;
    uniform float uContrast;
    uniform float uVignette;
    uniform float uGrain;

    varying vec2 vUv;

    float readLinearDepth(vec2 uv) {
      float fragCoordZ = texture2D(tDepth, uv).x;
      float viewZ = perspectiveDepthToViewZ(fragCoordZ, uCameraNear, uCameraFar);
      return -viewZ;
    }

    // Smooth Circle of Confusion (0 inside focus zone, ramps softly behind/in front of bonsai)
    float computeCoC(float depth) {
      float diff = depth - uFocusDist;
      float excess = max(0.0, abs(diff) - uFocusRange * 0.5);
      // Background bokeh ramps smoothly; near foreground stays gentler so pot front stays crisp
      float slope = diff > 0.0 ? 1.95 : 1.05;
      return clamp((excess * slope) / max(0.32, uFocusDist * 0.85), 0.0, 1.0);
    }

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec2 texel = 1.0 / uResolution;
      float centerDepth = readLinearDepth(vUv);
      float centerCoC = computeCoC(centerDepth);

      // 1. Subtle radial optical chromatic aberration near frame corners only
      vec2 fromCenter = vUv - 0.5;
      float radialSq = dot(fromCenter, fromCenter);
      vec2 caOffset = fromCenter * radialSq * 0.0012;

      vec3 centerCol;
      centerCol.r = texture2D(tDiffuse, vUv + caOffset).r;
      centerCol.g = texture2D(tDiffuse, vUv).g;
      centerCol.b = texture2D(tDiffuse, vUv - caOffset).b;

      vec3 col = centerCol;

      // 2. Physically-inspired 16-tap Golden-Angle Vogel Bokeh DOF (foreground-protected!)
      if (centerCoC > 0.015) {
        vec3 acc = centerCol;
        float totalW = 1.0;
        float blurPx = centerCoC * uMaxBlur;
        const float GOLDEN_ANGLE = 2.39996323;

        for (int i = 1; i <= 16; i++) {
          float fi = float(i);
          float r = sqrt(fi / 16.0) * blurPx;
          float ang = fi * GOLDEN_ANGLE;
          vec2 sampleUv = clamp(vUv + vec2(cos(ang), sin(ang)) * r * texel, 0.001, 0.999);

          float sDepth = readLinearDepth(sampleUv);
          float sCoC = computeCoC(sDepth);

          // Prevent sharp foreground bonsai leaves/trunk from bleeding onto blurred background siding!
          float fgProtect = sDepth < centerDepth - 0.05 ? sCoC : 1.0;
          float w = clamp(fgProtect * (0.35 + 0.65 * sCoC), 0.0, 1.0);

          acc += texture2D(tDiffuse, sampleUv).rgb * w;
          totalW += w;
        }
        col = acc / max(0.0001, totalW);
      }

      // 3. Filmic Seasonal Split-Tone Color Grading (linear HDR before OutputPass ACES!)
      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float hiMask = smoothstep(0.18, 1.15, luma);
      vec3 gradeTint = mix(uShadowTint, uHighlightTint, hiMask);
      col *= gradeTint;

      // Gentle warmth shift (Golden hour / Autumn warmth vs crisp Winter)
      col.r *= 1.0 + uWarmth * 0.06;
      col.b *= 1.0 - uWarmth * 0.05;

      // Tasteful photographic saturation & micro-contrast
      float lumaAfter = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(lumaAfter), col, uSaturation);
      col = max(vec3(0.0), (col - 0.16) * uContrast + 0.16);

      // 4. Natural 85mm Lens Vignette
      float vig = 1.0 - smoothstep(0.24, 0.88, radialSq * 1.45) * uVignette;
      col *= vig;

      // 5. Fine organic 35mm film micro-grain (subtle luminance-weighted texture)
      float n = hash12(gl_FragCoord.xy + fract(uTime * 13.7) * 100.0) - 0.5;
      float grainWeight = 1.0 - smoothstep(0.4, 1.8, lumaAfter) * 0.65;
      col += col * (n * uGrain * 2.0 * grainWeight) + vec3(n * uGrain * 0.15 * grainWeight);

      gl_FragColor = vec4(max(vec3(0.0), col), 1.0);
    }
  `,
};

export function createPhotographicCompositor(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
): PhotographicCompositor {
  const pixelRatio = renderer.getPixelRatio();
  const width = Math.max(1, Math.floor(window.innerWidth * pixelRatio));
  const height = Math.max(1, Math.floor(window.innerHeight * pixelRatio));

  // Dedicated HDR Scene Target WITH its own DepthTexture (isolated from EffectComposer ping-pong -> zero feedback loop!)
  const sceneDepthTex = new THREE.DepthTexture(width, height);
  sceneDepthTex.type = THREE.UnsignedIntType;
  sceneDepthTex.format = THREE.DepthFormat;

  const sceneRT = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    depthTexture: sceneDepthTex,
  });

  // Separate HDR ping-pong target for EffectComposer passes
  const composerRT = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });

  const composer = new EffectComposer(renderer, composerRT);
  composer.setPixelRatio(pixelRatio);
  composer.setSize(window.innerWidth, window.innerHeight);

  // Pass 1: Seed composer from our dedicated HDR scene render target (pass '__none__' so ShaderPass doesn't overwrite tDiffuse!)
  const seedPass = new ShaderPass(CopyShader, '__none__');
  seedPass.uniforms.tDiffuse.value = sceneRT.texture;
  composer.addPass(seedPass);

  // Pass 2: Ground-Truth Ambient Occlusion (crisp contact shadows under pot feet, wood gaps, copper coils & siding!)
  const gtaoPass = new GTAOPass(scene, camera, width, height);
  gtaoPass.output = GTAOPass.OUTPUT.Default;
  gtaoPass.blendIntensity = 0.58;
  gtaoPass.updateGtaoMaterial({
    radius: 0.085,
    distanceExponent: 1.85,
    thickness: 0.36,
    distanceFallOff: 0.9,
    scale: 1.05,
    samples: 12,
  });
  gtaoPass.updatePdMaterial({
    lumaPhi: 8,
    depthPhi: 2,
    normalPhi: 3,
    radius: 4,
    radiusExponent: 2,
    rings: 2,
    samples: 10,
  });

  // Skip alpha-cutout leaves, sky dome, and particles in GTAO's solid normal-depth pre-pass
  const origOverrideVis = gtaoPass.overrideVisibility.bind(gtaoPass);
  gtaoPass.overrideVisibility = () => {
    origOverrideVis();
    scene.traverse((obj) => {
      if (obj.userData?.skipAO) {
        obj.visible = false;
      }
    });
  };
  composer.addPass(gtaoPass);

  // Pass 3: Delicate Physical Optical Bloom (only bright HDR sunlight glints off copper wire & honed steel!)
  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(window.innerWidth, window.innerHeight),
    0.14,
    0.42,
    0.96,
  );
  composer.addPass(bloomPass);

  // Pass 4: 85mm Photographic Shallow Depth-of-Field + Filmic Seasonal Color Grade + Vignette + 35mm Grain
  const lensPass = new ShaderPass(PhotographicLensShader);
  lensPass.uniforms.tDepth.value = sceneDepthTex;
  lensPass.uniforms.uResolution.value.set(width, height);
  lensPass.uniforms.uCameraNear.value = camera.near;
  lensPass.uniforms.uCameraFar.value = camera.far;
  composer.addPass(lensPass);

  // Pass 5: Exact ACES Filmic Tone Mapping + Linear->sRGB Output
  const outputPass = new OutputPass();
  composer.addPass(outputPass);

  // Pass 6: Subpixel Morphological Anti-Aliasing (razor-sharp maple leaves & fine copper coils!)
  const smaaPass = new SMAAPass(width, height);
  composer.addPass(smaaPass);

  let enabled = true;
  let elapsedTime = 0;

  function setSize(w: number, h: number, pr: number) {
    const pw = Math.max(1, Math.floor(w * pr));
    const ph = Math.max(1, Math.floor(h * pr));
    sceneRT.setSize(pw, ph);
    composer.setPixelRatio(pr);
    composer.setSize(w, h);
    gtaoPass.setSize(pw, ph);
    bloomPass.setSize(w, h);
    smaaPass.setSize(pw, ph);
    lensPass.uniforms.uResolution.value.set(pw, ph);
  }

  function render(
    dt: number,
    focusDistance: number,
    seasonInfo: SeasonInfo,
    hourOfDay: number,
  ) {
    if (!enabled) {
      renderer.render(scene, camera);
      return;
    }

    elapsedTime += dt;

    // 1. Render full linear HDR scene + exact alpha-tested depth into dedicated sceneRT
    renderer.setRenderTarget(sceneRT);
    renderer.clear();
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);

    // Ensure seedPass always samples our freshly rendered HDR sceneRT
    seedPass.uniforms.tDiffuse.value = sceneRT.texture;
    lensPass.uniforms.tDepth.value = sceneRT.depthTexture;

    // 2. Dynamically focus the 85mm lens on the bonsai; tighter shallow macro bokeh when zoomed in close!
    const isClose = focusDistance < 0.55;
    lensPass.uniforms.uFocusDist.value = focusDistance;
    lensPass.uniforms.uFocusRange.value = isClose ? 0.14 : 0.30;
    lensPass.uniforms.uMaxBlur.value = isClose ? 5.8 : 3.4;
    lensPass.uniforms.uTime.value = elapsedTime;
    lensPass.uniforms.uCameraNear.value = camera.near;
    lensPass.uniforms.uCameraFar.value = camera.far;

    // 3. Calibrated photographic film grading per season + time of day
    const h = ((hourOfDay % 24) + 24) % 24;
    const isGolden = (h >= 6.0 && h <= 8.5) || (h >= 16.0 && h <= 19.5);
    const isNight = h < 5.5 || h > 20.0;

    if (isNight) {
      lensPass.uniforms.uShadowTint.value.set(0.92, 0.96, 1.07);
      lensPass.uniforms.uHighlightTint.value.set(1.06, 0.98, 0.89);
      lensPass.uniforms.uWarmth.value = -0.15;
      lensPass.uniforms.uSaturation.value = 0.96;
      lensPass.uniforms.uContrast.value = 1.06;
      bloomPass.strength = 0.22;
    } else if (seasonInfo.season === 'autumn') {
      lensPass.uniforms.uShadowTint.value.set(0.98, 0.97, 1.02);
      lensPass.uniforms.uHighlightTint.value.set(1.05, 1.00, 0.93);
      lensPass.uniforms.uWarmth.value = isGolden ? 0.52 : 0.24;
      lensPass.uniforms.uSaturation.value = 1.08;
      lensPass.uniforms.uContrast.value = 1.05;
      bloomPass.strength = 0.16;
    } else if (seasonInfo.season === 'winter') {
      lensPass.uniforms.uShadowTint.value.set(0.95, 0.99, 1.05);
      lensPass.uniforms.uHighlightTint.value.set(1.01, 1.01, 1.02);
      lensPass.uniforms.uWarmth.value = isGolden ? 0.10 : -0.18;
      lensPass.uniforms.uSaturation.value = 0.98;
      lensPass.uniforms.uContrast.value = 1.04;
      bloomPass.strength = 0.13;
    } else if (seasonInfo.season === 'spring') {
      lensPass.uniforms.uShadowTint.value.set(0.97, 1.00, 1.03);
      lensPass.uniforms.uHighlightTint.value.set(1.03, 1.01, 0.96);
      lensPass.uniforms.uWarmth.value = isGolden ? 0.35 : 0.08;
      lensPass.uniforms.uSaturation.value = 1.06;
      lensPass.uniforms.uContrast.value = 1.03;
      bloomPass.strength = 0.15;
    } else {
      lensPass.uniforms.uShadowTint.value.set(0.96, 0.99, 1.03);
      lensPass.uniforms.uHighlightTint.value.set(1.03, 1.01, 0.97);
      lensPass.uniforms.uWarmth.value = isGolden ? 0.42 : 0.06;
      lensPass.uniforms.uSaturation.value = 1.05;
      lensPass.uniforms.uContrast.value = 1.04;
      bloomPass.strength = 0.14;
    }

    composer.render();
  }

  return {
    composer,
    render,
    setSize,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    isEnabled: () => enabled,
  };
}
