import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { adjacentRoom, jointExtensions } from "../src/model/faces";
import { emptyModel, type PlanModel, type Wall } from "../src/model/types";
import { joinedRect } from "../src/sheets/planDrawing";
import { applyStageVisibility, buildPlan } from "../src/three/build";
import { fitOrbit, fitTop, makeCutaway, stageObj } from "../src/three/view3d";

const wall = (id: string, ax: number, ay: number, bx: number, by: number, thickness = 0.12): Wall =>
  ({ id, ax, ay, bx, by, thickness, height: 2.8 });
const room: PlanModel = {
  ...emptyModel(),
  walls: [wall("n", 0, 0, 4, 0, 0.493), wall("e", 4, 0, 4, 3), wall("s", 4, 3, 0, 3),
    wall("w", 0, 3, 0, 0), wall("inner", 2, 0, 2, 3)],
  openings: [{ id: "door", kind: "door", wallId: "s", t: 0.5, width: 1.2, height: 2.1, sill: 0 }],
};

describe("3D camera framing", () => {
  it.each([0.42, 1, 2.3])("fits a tall, off-origin plan at aspect %d", aspect => {
    const box = new THREE.Box3(new THREE.Vector3(110, -0.12, -208), new THREE.Vector3(115, 7, -206));
    const orbit = new THREE.PerspectiveCamera(32, aspect, 0.04, 500);
    const top = new THREE.OrthographicCamera();
    fitOrbit(orbit, box, aspect);
    fitTop(top, box, aspect);
    for (const camera of [orbit, top]) {
      camera.updateMatrixWorld();
      for (const x of [110, 115]) for (const y of [-0.12, 7]) for (const z of [-208, -206]) {
        const p = new THREE.Vector3(x, y, z).project(camera);
        expect(Math.max(Math.abs(p.x), Math.abs(p.y))).toBeLessThan(0.851);
        expect(Math.abs(p.z)).toBeLessThan(1);
      }
    }
    const floor = box.min.clone().project(top);
    const roof = box.min.clone().setY(7).project(top);
    expect(floor.x).toBeCloseTo(roof.x, 8);
    expect(floor.y).toBeCloseTo(roof.y, 8);
    expect(floor.x).toBeLessThan(0);
    expect(floor.y).toBeGreaterThan(0);
  });

  it("uses the actual return thickness and finds the room beyond a thick wall", () => {
    const [north, east] = room.walls;
    expect(jointExtensions(north, room.walls)).toEqual([0.06, 0.06]);
    expect(jointExtensions(east, room.walls)).toEqual([0.2465, 0.06]);
    const inside = { id: "r", x: 0.06, y: 0.2465, w: 3.88, h: 2.69, floor: "tile", label: "Room" };
    expect(adjacentRoom(north, "right", [inside])).toBe(inside);
    expect(adjacentRoom(north, "left", [inside])).toBeUndefined();
    const shifted = { ...north, sides: { right: { layers: [], existing: { value: 0.4, status: "published" as const } } } };
    expect(jointExtensions(east, [east, shifted])[0]).toBeCloseTo(0.093);
    const drawing = joinedRect({ ...room, walls: [east, shifted] }, east);
    expect(drawing.cy - drawing.hw).toBeCloseTo(-0.093);
    const next = wall("next", 4, 3, 4, 6);
    expect(jointExtensions(east, [east, next])).toEqual([0, 0]);
    expect(joinedRect({ ...room, walls: [east, next] }, east).hw).toBe(1.5);
  });

  it("keeps inner partitions and full-height stage geometry through a reversible cutaway", () => {
    const { group, bounds } = buildPlan(room, "planning");
    expect(bounds.max.y).toBeCloseTo(2.8, 6);
    const original = stageObj(group);
    const section = makeCutaway(group, room.walls);
    const camera = new THREE.Layers();
    section.update(new THREE.Vector3(1, 1, 1).normalize());
    for (const id of ["s", "e", "door:frame"]) expect(group.getObjectByName(id)!.layers.test(camera)).toBe(false);
    for (const id of ["n", "w", "inner"]) expect(group.getObjectByName(id)!.layers.test(camera)).toBe(true);
    expect(stageObj(group)).toBe(original);
    const selected = new Set(["wall:s"]);
    applyStageVisibility(group, selected);
    applyStageVisibility(section.sections, selected);
    const slices: THREE.Mesh[] = [];
    section.sections.traverseVisible(o => { if (o instanceof THREE.Mesh) slices.push(o); });
    expect(slices.map(o => o.name)).toEqual(["s", "s"]); // one on either side of the door
    const obj = stageObj(group);
    expect(obj).not.toMatch(/door|^o $|^o [ewn]$|inner/m);
    expect(obj).toMatch(/^o s$/m);
    section.update(null);
    expect(section.sections.children.every(o => !o.visible)).toBe(true);
    expect(group.getObjectByName("s")!.layers.test(camera)).toBe(true);
    expect(group.getObjectByName("door:frame")!.visible).toBe(false);
  });

  it("keeps the frame and hinges on an offset wall and inside the entered opening", () => {
    const model = structuredClone(room);
    model.walls[2].sides = { right: { layers: [], existing: { value: 0, status: "measured" } } };
    const { group } = buildPlan(model, "planning");
    const hinges: THREE.Object3D[] = [];
    const frame = new THREE.Box3();
    group.traverse(o => {
      if (o.userData.doorHinge) hinges.push(o);
      if (o.name === "door:frame") frame.expandByObject(o);
    });
    expect(hinges.length).toBe(1);
    expect(hinges[0].getWorldPosition(new THREE.Vector3()).z).toBeCloseTo(3.06);
    expect(frame.getCenter(new THREE.Vector3()).z).toBeCloseTo(3.06);
    expect(frame.max.y).toBeCloseTo(2.1);
    expect(frame.getSize(new THREE.Vector3()).x).toBeCloseTo(1.2);
  });

  it("omits descendants of hidden groups even if their own stage is visible", () => {
    const { group } = buildPlan(room, "planning");
    const parent = group.getObjectByName("door:frame")!.parent!;
    parent.visible = false;
    expect(stageObj(group)).not.toContain("door:frame");
    expect(parent.visible).toBe(false);
  });
});
