import * as THREE from "three";
import { OBJExporter } from "three/examples/jsm/exporters/OBJExporter.js";
import { sideNormal } from "../model/faces";
import type { Wall } from "../model/types";

/** Fit all eight corners, including the near ones. A tall room and a long plan need
 * quite different working distances, especially on a narrow screen. */
export function fitOrbit(camera: THREE.PerspectiveCamera, bounds: THREE.Box3, aspect: number) {
  const centre = bounds.getCenter(new THREE.Vector3());
  camera.aspect = aspect;
  const back = new THREE.Vector3(-0.68, 1.22, 1).normalize();
  const right = new THREE.Vector3().crossVectors(camera.up, back).normalize();
  const up = new THREE.Vector3().crossVectors(back, right);
  const half = bounds.getSize(new THREE.Vector3()).multiplyScalar(0.5);
  const tangent = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  let distance = 1;
  for (const x of [-half.x, half.x]) for (const y of [-half.y, half.y]) for (const z of [-half.z, half.z]) {
    const corner = new THREE.Vector3(x, y, z);
    const extent = Math.max(Math.abs(corner.dot(right)) / aspect, Math.abs(corner.dot(up)));
    distance = Math.max(distance, corner.dot(back) + extent / (tangent * 0.85));
  }
  camera.position.copy(centre).addScaledVector(back, distance);
  camera.lookAt(centre);
  camera.updateProjectionMatrix();
  return centre;
}

/** Exactly north up, in the editor's frame. Height above the floor never changes scale. */
export function fitTop(camera: THREE.OrthographicCamera, bounds: THREE.Box3, aspect: number) {
  const centre = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const half = Math.max(size.x / aspect, size.z, 0.1) / (2 * 0.85);
  camera.left = -half * aspect;
  camera.right = half * aspect;
  camera.top = half;
  camera.bottom = -half;
  camera.zoom = 1;
  camera.up.set(0, 0, -1);
  camera.position.set(centre.x, bounds.max.y + 1, centre.z);
  camera.lookAt(centre);
  camera.updateProjectionMatrix();
  return centre;
}

/** A wall on the outside of the plan has all the other endpoints to one side.
 * Do not cut interior partitions or an isolated strip of wall. */
function outward(wall: Wall, walls: Wall[]) {
  const n = sideNormal(wall, "right");
  const distance = (x: number, z: number) => (x - wall.ax) * n.x + (z - wall.ay) * n.y;
  let lo = 0, hi = 0;
  for (const w of walls) {
    const a = distance(w.ax, w.ay), b = distance(w.bx, w.by);
    lo = Math.min(lo, a, b);
    hi = Math.max(hi, a, b);
  }
  if ((lo < -0.0001) === (hi > 0.0001)) return null;
  return new THREE.Vector3(n.x, 0, n.y).multiplyScalar(lo < 0 ? 1 : -1);
}

/** Camera-only section. Keep the full wall, openings and finish meshes on a separate
 * render layer while looking through them. The low returns are outside the exported
 * plan and share each source segment's stage visibility, including the doorway gap. */
export function makeCutaway(group: THREE.Group, walls: Wall[]) {
  const sections = new THREE.Group();
  const perimeter = walls.flatMap(wall => {
    const normal = outward(wall, walls);
    if (!normal) return [];
    const parts = group.children.filter(p => p.userData.wallId === wall.id);
    const returns = new THREE.Group();
    for (const part of parts) {
      for (const segment of part.children) {
        if (!(segment instanceof THREE.Mesh) || !segment.userData.wallSegment) continue;
        const height = segment.geometry.parameters.height;
        const base = segment.position.y - height / 2;
        const top = Math.min(0.16, base + height);
        if (base >= top) continue;
        const slice = segment.clone(false);
        slice.scale.y = (top - base) / height;
        slice.position.y = (base + top) / 2;
        slice.applyMatrix4(part.matrix);
        returns.add(slice);
      }
    }
    sections.add(returns);
    return [{ normal, parts, returns }];
  });
  function update(direction: THREE.Vector3 | null) {
    for (const { normal, parts, returns } of perimeter) {
      const cut = direction !== null && normal.dot(direction) > 0.1;
      if (returns.visible === cut) continue;
      returns.visible = cut;
      for (const part of parts) part.traverse(o => o.layers.set(cut ? 1 : 0));
    }
  }
  // All model meshes begin on layer 0.
  sections.children.forEach(o => { o.visible = false; });
  return { sections, update };
}

/** Three's OBJExporter traverses invisible descendants. Flatten the visible geometry
 * with its current world transforms, leaving the live hierarchy and hinges intact. */
export function stageObj(group: THREE.Group): string {
  group.updateMatrixWorld(true);
  const output = new THREE.Group();
  group.traverseVisible(o => {
    if (!(o instanceof THREE.Mesh || o instanceof THREE.Line) || o.userData.backdrop) return;
    const copy = o.clone(false);
    copy.matrixWorld.copy(o.matrixWorld);
    output.add(copy);
  });
  return new OBJExporter().parse(output);
}
