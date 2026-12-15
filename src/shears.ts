import * as THREE from 'three';
import { createCopperWireMaps } from './textures';

export interface BonsaiToolsAndProps {
  group: THREE.Group;
  /** Clickable tabletop hit targets for direct selection/deselection of wire spool & shears */
  propHitGroup: THREE.Group;
  /** Updates the 3D Japanese Hasami bonsai shears (resting on wood table OR tracking hovered branch in 3D!) */
  updateShears: (
    dt: number,
    active: boolean,
    targetWorldPos: THREE.Vector3 | null,
    branchDir: THREE.Vector3 | null,
    cameraPos: THREE.Vector3,
    hoveredProp?: 'wire' | 'trim' | null,
    wireActive?: boolean,
  ) => void;
  /** Plays crisp blade-snip closing animation */
  triggerSnip: () => void;
}

/**
 * Builds ultra-detailed 3D bonsai craft tools:
 * 1. Traditional Japanese Forged Black-Steel "Hasami" Butterfly Bonsai Shears
 *    - Forged matte-black high-carbon steel body, gleaming silver ground bevel cutting edges,
 *      solid brass pivot rivet, iconic butterfly loop handles
 *    - Rests naturally on the weathered wood table when idle; lifts and tracks the hovered branch
 *      in 3D when the Trimming Shears tool is selected, executing a real animated snip on cut!
 * 2. Coiled Spare Roll of Annealed Copper Bonsai Wire resting casually on the wooden workbench!
 */
export function createBonsaiToolsAndProps(
  scene: THREE.Scene,
  tableTopY: number,
): BonsaiToolsAndProps {
  const group = new THREE.Group();
  scene.add(group);

  const propHitGroup = new THREE.Group();
  group.add(propHitGroup);

  // -------------------------------------------------------------------------
  // 1. Japanese Forged High-Carbon Steel "Hasami" Butterfly Bonsai Shears
  // -------------------------------------------------------------------------
  const shearsRoot = new THREE.Group();
  group.add(shearsRoot);

  const forgedSteelMat = new THREE.MeshStandardMaterial({
    color: '#202225',
    metalness: 0.78,
    roughness: 0.46,
  });

  const honedBevelMat = new THREE.MeshStandardMaterial({
    color: '#d9dfe6',
    metalness: 0.94,
    roughness: 0.16,
  });

  const brassPivotMat = new THREE.MeshStandardMaterial({
    color: '#c99c4a',
    metalness: 0.92,
    roughness: 0.28,
  });

  // Build one half of the butterfly shears (blade + shank + sweeping loop handle)
  function buildShearHalf(mirrorSign: 1 | -1): THREE.Group {
    const half = new THREE.Group();

    // Pointed bonsai trimming blade extending forward along +Z from pivot (0,0,0)
    const bladeShape = new THREE.Shape();
    bladeShape.moveTo(0, 0);
    bladeShape.lineTo(0.0085 * mirrorSign, 0.002);
    bladeShape.quadraticCurveTo(0.0072 * mirrorSign, 0.036, 0.0012 * mirrorSign, 0.056);
    bladeShape.lineTo(0, 0.058); // Sharp Japanese shear tip
    bladeShape.lineTo(0, 0);

    const bladeGeo = new THREE.ExtrudeGeometry(bladeShape, {
      depth: 0.0024,
      bevelEnabled: true,
      bevelThickness: 0.0005,
      bevelSize: 0.0004,
      bevelSegments: 2,
    });
    bladeGeo.rotateX(Math.PI / 2);
    bladeGeo.translate(0, mirrorSign > 0 ? 0.0013 : -0.0013, 0);

    const bladeMesh = new THREE.Mesh(bladeGeo, forgedSteelMat);
    bladeMesh.castShadow = true;
    bladeMesh.receiveShadow = true;
    half.add(bladeMesh);

    // Gleaming honed silver cutting bevel strip along inner edge of blade
    const edgeGeo = new THREE.BoxGeometry(0.0018, 0.0012, 0.053);
    const edgeMesh = new THREE.Mesh(edgeGeo, honedBevelMat);
    edgeMesh.position.set(0.0012 * mirrorSign, mirrorSign > 0 ? 0.0011 : -0.0011, 0.029);
    half.add(edgeMesh);

    // Shank + iconic sweeping butterfly finger loop handle extending along -Z
    const loopPts = [
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(-0.004 * mirrorSign, 0, -0.026),
      new THREE.Vector3(-0.012 * mirrorSign, 0, -0.052),
      new THREE.Vector3(-0.034 * mirrorSign, 0, -0.068),
      new THREE.Vector3(-0.044 * mirrorSign, 0, -0.095),
      new THREE.Vector3(-0.028 * mirrorSign, 0, -0.118),
      new THREE.Vector3(-0.006 * mirrorSign, 0, -0.112),
      new THREE.Vector3(-0.006 * mirrorSign, 0, -0.082),
      new THREE.Vector3(-0.010 * mirrorSign, 0, -0.054),
    ];
    const loopCurve = new THREE.CatmullRomCurve3(loopPts);
    const loopGeo = new THREE.TubeGeometry(loopCurve, 34, 0.0027, 8, false);
    loopGeo.scale(1, 0.72, 1);
    loopGeo.translate(0, mirrorSign > 0 ? 0.0014 : -0.0014, 0);
    const loopMesh = new THREE.Mesh(loopGeo, forgedSteelMat);
    loopMesh.castShadow = true;
    loopMesh.receiveShadow = true;
    half.add(loopMesh);

    return half;
  }

  const leftHalf = buildShearHalf(1);
  const rightHalf = buildShearHalf(-1);
  shearsRoot.add(leftHalf);
  shearsRoot.add(rightHalf);

  // Brass pivot rivet pin & washer
  const pivotPin = new THREE.Mesh(new THREE.CylinderGeometry(0.0034, 0.0034, 0.0064, 14), brassPivotMat);
  pivotPin.castShadow = true;
  shearsRoot.add(pivotPin);

  // Resting table pose prominently & completely unobstructed beside the pot & clear of bottom-right clock HUD
  const restPos = new THREE.Vector3(0.255, tableTopY + 0.0055, -0.045);
  const restQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -0.58, 0));

  shearsRoot.position.copy(restPos);
  shearsRoot.quaternion.copy(restQuat);

  let jawAngle = 0.04; // Closed slightly when resting on table
  let snipTimer = 0;

  function triggerSnip() {
    snipTimer = 0.24; // Crisp 240ms mechanical blade snip!
  }

  const targetPosSmooth = restPos.clone();
  const targetQuatSmooth = restQuat.clone();

  let spoolLift = 0;

  function updateShears(
    dt: number,
    active: boolean,
    targetWorldPos: THREE.Vector3 | null,
    branchDir: THREE.Vector3 | null,
    cameraPos: THREE.Vector3,
    hoveredProp: 'wire' | 'trim' | null = null,
    wireActive = false,
  ) {
    let desiredJaw = 0.04;

    if (snipTimer > 0) {
      snipTimer = Math.max(0, snipTimer - dt);
      // Fast snap closed -> quick smooth reopen
      const progress = 1 - snipTimer / 0.24;
      if (progress < 0.35) {
        desiredJaw = 0.34 * (1 - progress / 0.35);
      } else {
        desiredJaw = ((progress - 0.35) / 0.65) * 0.30;
      }
    } else if (active && targetWorldPos) {
      desiredJaw = 0.32; // Open jaws ready to cleanly snip the hovered branch!
    } else if (active) {
      desiredJaw = 0.22;
    } else if (hoveredProp === 'trim') {
      desiredJaw = 0.14; // Subtle inviting blade open when hovering shears on the table!
    }

    jawAngle += (desiredJaw - jawAngle) * Math.min(1, dt * 24);
    leftHalf.rotation.y = jawAngle;
    rightHalf.rotation.y = -jawAngle;

    let goalPos = restPos.clone();
    let goalQuat = restQuat.clone();

    if (active && targetWorldPos) {
      // Position shear blade notch (~0.036m ahead of pivot) right around the hovered branch!
      const toCam = cameraPos.clone().sub(targetWorldPos).normalize();
      const sideAxis = branchDir ? branchDir.clone().normalize() : new THREE.Vector3(0, 1, 0);
      // Approach cleanly from right-front side perpendicular to the branch
      const approach = new THREE.Vector3().crossVectors(sideAxis, toCam);
      if (approach.lengthSq() < 0.01) approach.set(1, 0, 0);
      approach.normalize();
      if (approach.x < 0) approach.negate();

      // Forward +Z of shears points toward the branch cut point
      const forward = approach.clone().negate().lerp(toCam.clone().negate(), 0.25).normalize();
      const up = sideAxis.clone();
      const right = new THREE.Vector3().crossVectors(up, forward).normalize();
      const orthoUp = new THREE.Vector3().crossVectors(forward, right).normalize();

      const basis = new THREE.Matrix4().makeBasis(right, orthoUp, forward);
      goalQuat = new THREE.Quaternion().setFromRotationMatrix(basis);
      goalPos = targetWorldPos.clone().addScaledVector(forward, -0.038);
    } else if (active || hoveredProp === 'trim') {
      // Subtle tactile lift off the cedar planks when hovered or picked up!
      goalPos.y += active ? 0.012 : 0.0055;
    }

    const lerpRate = Math.min(1, dt * 14);
    targetPosSmooth.lerp(goalPos, lerpRate);
    targetQuatSmooth.slerp(goalQuat, lerpRate);
    shearsRoot.position.copy(targetPosSmooth);
    shearsRoot.quaternion.copy(targetQuatSmooth);

    // Subtle tactile lift & warm metallic highlight on the coiled copper spool when hovered or active!
    const desiredSpoolLift = wireActive ? 0.009 : hoveredProp === 'wire' ? 0.005 : 0;
    spoolLift += (desiredSpoolLift - spoolLift) * Math.min(1, dt * 14);
    spoolGroup.position.y = tableTopY + 0.002 + spoolLift;
    coilMat.emissive.set(wireActive ? '#3a1707' : hoveredProp === 'wire' ? '#240e04' : '#000000');
    forgedSteelMat.emissive.set(active ? '#1d1c1b' : hoveredProp === 'trim' ? '#121212' : '#000000');
  }

  // -------------------------------------------------------------------------
  // 2. Coiled Spare Roll of Annealed Copper Bonsai Training Wire on the Table
  // -------------------------------------------------------------------------
  const copperMaps = createCopperWireMaps(919);
  const coilMat = new THREE.MeshStandardMaterial({
    color: '#de7846',
    metalness: 0.96,
    roughness: 0.23,
    normalMap: copperMaps.normalMap,
    normalScale: new THREE.Vector2(0.5, 0.5),
    roughnessMap: copperMaps.roughnessMap,
  });

  const spoolGroup = new THREE.Group();
  spoolGroup.position.set(-0.34, tableTopY + 0.002, -0.06);
  spoolGroup.rotation.y = 0.45;
  group.add(spoolGroup);

  const coilTurns = 7;
  const wireR = 0.00135;
  const pts: THREE.Vector3[] = [];
  const totalSteps = coilTurns * 26;
  for (let i = 0; i <= totalSteps; i++) {
    const t = i / totalSteps;
    const angle = t * coilTurns * Math.PI * 2;
    const layer = Math.floor(t * coilTurns);
    const radius = 0.044 + (layer % 3) * 0.0032 + Math.sin(angle * 2) * 0.0012;
    const y = wireR + Math.floor(layer / 2) * (wireR * 1.85) + (t * 0.002);
    pts.push(new THREE.Vector3(Math.cos(angle) * radius, y, Math.sin(angle) * radius));
  }
  // Free trailing cut end of the copper wire sticking gracefully outward on the wood planks!
  pts.push(new THREE.Vector3(0.056, wireR * 1.4, 0.025));
  pts.push(new THREE.Vector3(0.088, wireR * 1.1, 0.046));

  const spoolGeo = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 190, wireR, 7, false);
  const spoolMesh = new THREE.Mesh(spoolGeo, coilMat);
  spoolMesh.castShadow = true;
  spoolMesh.receiveShadow = true;
  spoolGroup.add(spoolMesh);

  // Small copper tie-twist binding the coil bundle neatly together
  const tieGeo = new THREE.TorusGeometry(0.008, 0.00085, 6, 16);
  const tieMesh = new THREE.Mesh(tieGeo, coilMat);
  tieMesh.position.set(-0.046, 0.005, 0);
  tieMesh.rotation.y = Math.PI / 2;
  tieMesh.castShadow = true;
  spoolGroup.add(tieMesh);

  // Tag visible meshes AND generous transparent hit pads so clicking ANY part of the copper spool or shears works reliably!
  spoolGroup.traverse((o) => {
    o.userData.propTool = 'wire';
  });
  shearsRoot.traverse((o) => {
    o.userData.propTool = 'trim';
  });

  const propHitMat = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0,
    depthWrite: false,
    colorWrite: false,
  });
  const spoolHit = new THREE.Mesh(new THREE.CylinderGeometry(0.078, 0.078, 0.04, 16), propHitMat);
  spoolHit.position.set(-0.34, tableTopY + 0.018, -0.06);
  spoolHit.userData = { propTool: 'wire', skipAO: true };
  propHitGroup.add(spoolHit);

  const shearsHit = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.045, 0.22), propHitMat);
  shearsHit.position.set(0.265, tableTopY + 0.018, -0.07);
  shearsHit.rotation.y = -0.58;
  shearsHit.userData = { propTool: 'trim', skipAO: true };
  propHitGroup.add(shearsHit);

  return {
    group,
    propHitGroup,
    updateShears,
    triggerSnip,
  };
}
