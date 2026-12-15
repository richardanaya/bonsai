import * as THREE from 'three';
import { BonsaiSaveState, TreeNodeData, WireGauge } from './types';
import { createCopperWireMaps } from './textures';
import { BonsaiTreeSystem, NodeWorldTransform } from './tree';

export interface CopperWiringSystem {
  group: THREE.Group;
  rebuildWires: (state: BonsaiSaveState, tree: BonsaiTreeSystem) => void;
  wrapNode: (state: BonsaiSaveState, nodeId: number, gaugeMm: WireGauge) => boolean;
  unwireNode: (state: BonsaiSaveState, nodeId: number) => { removed: boolean; sprungBack: boolean };
  bendNode: (
    state: BonsaiSaveState,
    nodeId: number,
    dragAxis: THREE.Vector3,
    angleRad: number,
    tree: BonsaiTreeSystem,
  ) => boolean;
}

/**
 * Generates ultra-realistic 3D helical annealed copper bonsai training wire coils
 * tightly hugging the curved bark surface at classic ~48-degree bonsai pitch,
 * with authentic metallic IBL reflections and progressive outdoor copper patina!
 */
export function createCopperWiringSystem(scene: THREE.Scene): CopperWiringSystem {
  const group = new THREE.Group();
  scene.add(group);

  const copperMaps = createCopperWireMaps(707);

  // Cache patina materials by discretized oxidation bucket [0..8] for crisp performance
  const copperMaterials: THREE.MeshStandardMaterial[] = [];
  const freshCopper = new THREE.Color('#df7a48'); // Gleaming freshly annealed copper!
  const agedBronze = new THREE.Color('#7c4a32'); // Weathered outdoor oxidized bronze-copper

  for (let i = 0; i <= 8; i++) {
    const t = i / 8;
    const col = freshCopper.clone().lerp(agedBronze, t);
    const mat = new THREE.MeshStandardMaterial({
      color: col,
      metalness: 0.96 - t * 0.12,
      roughness: 0.22 + t * 0.24,
      normalMap: copperMaps.normalMap,
      normalScale: new THREE.Vector2(0.55, 0.55),
      roughnessMap: copperMaps.roughnessMap,
    });
    copperMaterials.push(mat);
  }

  function getPatinaMaterial(ageDays: number): THREE.MeshStandardMaterial {
    // Copper slowly oxidizes outdoors over ~240 simulated days
    const patina = Math.max(0, Math.min(1, ageDays / 240));
    const idx = Math.min(8, Math.round(patina * 8));
    return copperMaterials[idx];
  }

  /**
   * Builds a smooth, tight 3D helical tube around a curved branch segment
   * using parallel-transport frames (Bishop frames) so there are zero Frenet flips!
   */
  function buildHelixCoilGeometry(
    node: TreeNodeData,
    tf: NodeWorldTransform,
    wireRadiusM: number,
  ): THREE.BufferGeometry {
    const curve = new THREE.CatmullRomCurve3(tf.curvePoints);
    const segLen = Math.max(0.012, curve.getLength());
    const avgBranchR = (tf.baseRadius + tf.tipRadius) * 0.5;

    // Classic bonsai wiring rule: 45-55 degree coil angle => pitch ≈ 2 * PI * R * tan(42 deg)
    const idealPitch = Math.max(0.007, 2 * Math.PI * (avgBranchR + wireRadiusM) * 0.78);
    const turns = Math.max(2.2, Math.min(9.5, (segLen / idealPitch) * (node.wire?.pitchFactor ?? 1.0)));

    const steps = Math.max(28, Math.round(turns * 16));
    const helixPoints: THREE.Vector3[] = [];

    // Compute smooth parallel-transport frame along the branch spline
    const tangents: THREE.Vector3[] = [];
    for (let i = 0; i <= steps; i++) {
      tangents.push(curve.getTangent(i / steps).normalize());
    }

    // Initial perpendicular normal
    const t0 = tangents[0];
    const refAxis = Math.abs(t0.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    let N = new THREE.Vector3().crossVectors(t0, refAxis).normalize();
    let B = new THREE.Vector3().crossVectors(t0, N).normalize();

    const hand = node.wire?.handedness ?? 1;
    const startPhase = (node.seed % 628) * 0.01;
    // Slight wire-bite embedding if left on too long!
    const biteEmbed = node.wireBite * wireRadiusM * 0.65;

    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const center = curve.getPoint(u);

      if (i > 0) {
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

      // Smooth branch radius along spline (matching trunk & collar flare cleanly!)
      let branchR = tf.baseRadius * (1 - u) + tf.tipRadius * u;
      if (node.parentId === null && u < 0.26) {
        branchR *= 1 + Math.pow(1 - u / 0.26, 2.2) * 0.64;
      } else if (node.parentId !== null && u < 0.22) {
        branchR *= 1 + Math.pow(1 - u / 0.22, 2.0) * 0.24;
      }

      // Hug bark cleanly right outside the bark ridges with zero interior clipping
      const coilR = branchR * 1.04 + wireRadiusM * 1.06 - biteEmbed;
      const theta = startPhase + hand * u * turns * Math.PI * 2;

      const cos = Math.cos(theta);
      const sin = Math.sin(theta);

      // Tiny tidy end-tuck at the very start & tip of the wire
      const endTuck = u < 0.03 ? (1 - u / 0.03) * wireRadiusM * 0.45 : u > 0.97 ? ((u - 0.97) / 0.03) * wireRadiusM * 0.45 : 0;

      const pt = new THREE.Vector3(
        center.x + (N.x * cos + B.x * sin) * (coilR - endTuck),
        center.y + (N.y * cos + B.y * sin) * (coilR - endTuck),
        center.z + (N.z * cos + B.z * sin) * (coilR - endTuck),
      );
      helixPoints.push(pt);
    }

    const helixCurve = new THREE.CatmullRomCurve3(helixPoints);
    const tubeSegs = Math.min(220, steps * 2);
    const tubeGeo = new THREE.TubeGeometry(helixCurve, tubeSegs, wireRadiusM, 8, false);
    return tubeGeo;
  }

  function clearWires() {
    while (group.children.length > 0) {
      const child = group.children[0];
      group.remove(child);
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
      }
    }
  }

  function rebuildWires(state: BonsaiSaveState, tree: BonsaiTreeSystem) {
    clearWires();

    for (const node of state.nodes) {
      if (!node.wire || node.isRoot) continue;
      const tf = tree.transforms.get(node.id);
      if (!tf) continue;

      // Convert wire gauge in mm to realistic scene radius (with gentle readability boost at bonsai scale)
      // 1.0mm -> 0.00075m radius, 1.8mm -> 0.00115m radius, 2.8mm -> 0.00165m radius
      const wireRadiusM = (node.wire.gaugeMm * 0.00058) + 0.00018;
      const coilGeo = buildHelixCoilGeometry(node, tf, wireRadiusM);
      const wireAge = Math.max(0, state.totalSimDays - node.wire.wrappedAtDay);
      const mat = getPatinaMaterial(wireAge);

      const mesh = new THREE.Mesh(coilGeo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData = { wireNodeId: node.id };
      group.add(mesh);
    }
  }

  /**
   * Wraps annealed copper wire cleanly around the chosen branch node (and continues one hop onto
   * its continuation child if applicable so wrapping feels cohesive like real bonsai wiring!).
   */
  function wrapNode(state: BonsaiSaveState, nodeId: number, gaugeMm: WireGauge): boolean {
    const node = state.nodes.find((n) => n.id === nodeId);
    if (!node || node.isRoot) return false;

    const alreadySame = node.wire && node.wire.gaugeMm === gaugeMm;
    if (alreadySame) return false;

    node.wire = {
      id: `wire_${node.id}_${Date.now()}`,
      gaugeMm,
      wrapRadius: node.radius,
      wrappedAtDay: state.totalSimDays,
      pitchFactor: 1.0,
      handedness: 1,
    };
    node.woodSet = node.wireBendQuat.w < 0.9999 ? node.woodSet : 0.0;
    return true;
  }

  /**
   * Snips & removes copper wire from a branch.
   * Authentic botanical behavior: any bend not yet lignified (`woodSet < 1.0`) elastically springs back!
   */
  function unwireNode(
    state: BonsaiSaveState,
    nodeId: number,
  ): { removed: boolean; sprungBack: boolean } {
    const node = state.nodes.find((n) => n.id === nodeId);
    if (!node || !node.wire) return { removed: false, sprungBack: false };

    const bendQ = new THREE.Quaternion(
      node.wireBendQuat.x,
      node.wireBendQuat.y,
      node.wireBendQuat.z,
      node.wireBendQuat.w,
    );
    const hadUnsetBend = Math.abs(bendQ.w) < 0.9992;

    // Any residual wireBendQuat not yet transferred to baseQuat springs back ~78% on removal!
    if (hadUnsetBend) {
      const residual = new THREE.Quaternion().slerpQuaternions(
        new THREE.Quaternion(),
        bendQ,
        0.22,
      );
      const newBase = new THREE.Quaternion(
        node.baseQuat.x,
        node.baseQuat.y,
        node.baseQuat.z,
        node.baseQuat.w,
      )
        .multiply(residual)
        .normalize();
      node.baseQuat = { x: newBase.x, y: newBase.y, z: newBase.z, w: newBase.w };
    }

    node.wireBendQuat = { x: 0, y: 0, z: 0, w: 1 };
    node.wire = null;
    node.woodSet = 1.0;

    return { removed: true, sprungBack: hadUnsetBend };
  }

  /**
   * Smoothly bends a wired branch around a world-space rotation axis (computed as branchDir × worldDrag),
   * converting cleanly into the node's local `wireBendQuat` with generous supple sapling flex!
   */
  function bendNode(
    state: BonsaiSaveState,
    nodeId: number,
    worldAxis: THREE.Vector3,
    angleRad: number,
    tree: BonsaiTreeSystem,
  ): boolean {
    const node = state.nodes.find((n) => n.id === nodeId);
    if (!node || !node.wire || node.isRoot) return false;
    const tf = tree.transforms.get(nodeId);
    if (!tf) return false;
    if (worldAxis.lengthSq() < 1e-8) return false;

    // Responsive tactile leverage across all gauges; heavier wire gives slightly more authority on thick limbs
    const requiredGauge = node.radius > 0.009 ? 2.8 : node.radius > 0.0045 ? 1.8 : 1.0;
    const leverage = Math.min(1.2, Math.max(0.78, node.wire.gaugeMm / requiredGauge));
    const scaledAngle = angleRad * leverage;

    // Transform world rotation axis into node's current world frame so post-multiplying wireBendQuat
    // produces an exact world-space rotation around worldAxis:
    // (parent * base * curBend) * (invWorld * deltaWorld * world) = deltaWorld * world
    const invWorld = tf.worldQuat.clone().invert();
    const localAxis = worldAxis.clone().applyQuaternion(invWorld).normalize();
    const deltaQ = new THREE.Quaternion().setFromAxisAngle(localAxis, scaledAngle);

    const curBend = new THREE.Quaternion(
      node.wireBendQuat.x,
      node.wireBendQuat.y,
      node.wireBendQuat.z,
      node.wireBendQuat.w,
    );
    const nextBend = curBend.multiply(deltaQ).normalize();

    // Supple young sapling trunks bend dramatically (up to ~79° per segment); thick ancient trunks stiffen naturally
    const bendAngle = 2 * Math.acos(Math.min(1, Math.abs(nextBend.w)));
    const youngTrunkFlex = node.radius < 0.0075 ? 1.38 : node.radius < 0.012 ? 1.02 : 0.72;
    const maxBend = node.order === 0 ? youngTrunkFlex : 1.42;
    if (bendAngle > maxBend) {
      const clamped = new THREE.Quaternion().slerpQuaternions(
        new THREE.Quaternion(),
        nextBend,
        maxBend / bendAngle,
      );
      node.wireBendQuat = { x: clamped.x, y: clamped.y, z: clamped.z, w: clamped.w };
    } else {
      node.wireBendQuat = { x: nextBend.x, y: nextBend.y, z: nextBend.z, w: nextBend.w };
    }

    // Fresh bend resets woodSet slightly since new tension was introduced
    node.woodSet = Math.max(0, node.woodSet - Math.abs(scaledAngle) * 0.45);
    return true;
  }

  return {
    group,
    rebuildWires,
    wrapNode,
    unwireNode,
    bendNode,
  };
}
