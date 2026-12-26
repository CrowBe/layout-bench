/**
 * Scene3D — the "alzado". ACES tone mapping, soft shadows, hemisphere + sun lighting,
 * three camera modes (orbit / top / walk with WASD), click-to-place furniture,
 * OBJ + PNG export.
 */

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { fitOrbit, fitTop, makeCutaway, stageObj } from "./view3d";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { GTAOPass } from "three/examples/jsm/postprocessing/GTAOPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { store, useAppStore, actions, logActivity } from "../model/store";
import { buildPlan } from "./build";
import { buildFixture } from "./build";
import { nameMeshes, applyStageVisibility } from "./build";
import { useDiagramView } from "../sheets/viewState";
import { resolveVisible } from "../sheets/stageView";
import { bus, EVENTS, type SetDoorsPayload } from "./exportBus";
import { catalogForItem, catalogByKind } from "../model/catalog";
import { itemPolygon, pointNearPolygon } from "../model/outline";
import { wallBody } from "../model/faces";

export function Scene3D() {
  const mountRef = useRef<HTMLDivElement>(null);
  const model = useAppStore((s) => s.model);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const presentation = useAppStore((s) => s.projects.find((p) => p.id === s.activeProjectId)?.presentation ?? "planning");
  const camera = useAppStore((s) => s.editor.camera);
  const placingKind = useAppStore((s) => (s.editor.drawMode === "place" ? s.editor.placingKind : null));
  const cameraRef = useRef<string>(camera);
  cameraRef.current = camera;
  // the stage view (set_diagram_view / Sheets) the 3D can follow; the model is never changed
  const stageView = useDiagramView(activeProjectId);
  const [followStage, setFollowStage] = useState(true);
  const [cutaway, setCutaway] = useState(true);
  const sectionEnabled = useRef(cutaway);
  const fitRef = useRef<() => void>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const dirty = useRef(true);
  const stageRef = useRef<Set<string> | null>(null);
  stageRef.current = stageView && followStage ? new Set(resolveVisible(model, stageView.visible).elements.map((e) => e.id)) : null;
  // a newly composed stage is shown straight away
  useEffect(() => { if (stageView) setFollowStage(true); }, [stageView]);
  useEffect(() => {
    sectionEnabled.current = cutaway;
    if (sceneRef.current) applyStageVisibility(sceneRef.current, stageRef.current);
    dirty.current = true;
  }, [stageView, followStage, cutaway]);

  // build / rebuild scene content when the model changes
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    renderer.setSize(mount.clientWidth, mount.clientHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.86;
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#f4f7f9");
    sceneRef.current = scene;

    // ---- image-based lighting: soft indoor bounce for glass / metal / gloss ----
    const pmrem = new THREE.PMREMGenerator(renderer);
    const roomEnvironment = new RoomEnvironment();
    const envRT = pmrem.fromScene(roomEnvironment, 0.04);
    roomEnvironment.dispose();
    scene.environment = envRT.texture;
    scene.environmentIntensity = 0.38;

    const { group, bounds } = buildPlan(model, presentation);
    scene.add(group);
    for (const it of model.items) {
      const fg = buildFixture(model, it);
      if (!fg) continue;
      nameMeshes(fg, it.id);
      group.add(fg);
      bounds.expandByObject(fg);
    }
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 1);
    const section = makeCutaway(group, model.walls);
    scene.add(section.sections);
    applyStageVisibility(scene, stageRef.current);

    // Fit the shadow frustum to the project, wherever its survey origin is.
    const sun = new THREE.DirectionalLight("#fff1de", 2.05);
    sun.target.position.copy(center);
    sun.position.copy(center).addScaledVector(new THREE.Vector3(0.65, 1.95, 0.72), radius * 2);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const reach = radius * 1.25;
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, far: radius * 6 });
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.bias = -0.00015;
    sun.shadow.normalBias = 0.002;
    sun.shadow.radius = 6;
    const fill = new THREE.DirectionalLight("#d6e8ff", 0.54);
    fill.position.set(-8, 7, -5);
    scene.add(sun, sun.target, fill, new THREE.HemisphereLight("#f3f7ff", "#d5c6ad", 0.46));

    // ---- hinged doors: collect the leaf pivots so they can be opened / closed ----
    interface DoorRec {
      hinge: THREE.Object3D;
      swing: number;
      target: number;
      current: number;
      doorId: string;
    }
    const doors: DoorRec[] = [];
    const doorMeshes: THREE.Object3D[] = [];
    group.traverse((o) => {
      if (o.userData?.doorHinge) {
        doors.push({
          hinge: o,
          swing: o.userData.swing as number,
          target: 0,
          current: 0,
          doorId: o.userData.doorId as string,
        });
        o.traverse((c) => {
          if (c instanceof THREE.Mesh) doorMeshes.push(c);
        });
      }
    });
    const doorRecFor = (obj: THREE.Object3D): DoorRec | null => {
      let n: THREE.Object3D | null = obj;
      while (n) {
        const rec = doors.find((d) => d.hinge === n);
        if (rec) return rec;
        n = n.parent;
      }
      return null;
    };
    const setDoors = (payload: SetDoorsPayload) => {
      for (const d of doors) {
        if (payload.id && d.hinge.userData.doorId !== payload.id) continue;
        d.target = payload.state === "toggle" ? (d.target > 0.5 ? 0 : 1) : payload.state === "open" ? 1 : 0;
      }
    };
    const offDoors = bus.on(EVENTS.SET_DOORS, (p) => setDoors(p as SetDoorsPayload));

    // ---- camera + controls ----
    const far = Math.max(150, radius * 100);
    const perspective = new THREE.PerspectiveCamera(32, 1, 0.04, far);
    const top = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, far);
    let cam: THREE.OrthographicCamera | THREE.PerspectiveCamera = perspective;
    let controls: OrbitControls;
    const walkPos = new THREE.Vector3();
    const keys = new Set<string>();
    const clearKeys = () => keys.clear();
    let autoFit = true;

    // Antialias the offscreen colour buffer, where the geometry is actually drawn.
    const composer = new EffectComposer(renderer);
    composer.renderTarget1.samples = composer.renderTarget2.samples = 4;
    const renderPass = new RenderPass(scene, cam);
    composer.addPass(renderPass);
    const ao = new GTAOPass(scene, cam, mount.clientWidth, mount.clientHeight);
    ao.updateGtaoMaterial({ radius: 0.24, thickness: 0.38, samples: 12, scale: 1.35 });
    ao.updatePdMaterial({ radius: 6, samples: 12 });
    ao.blendIntensity = 0.9;
    composer.addPass(ao);
    const output = new OutputPass();
    composer.addPass(output);
    const direction = new THREE.Vector3();
    const render = () => {
      const cut = cameraRef.current === "orbit" && sectionEnabled.current;
      section.update(cut ? direction.subVectors(cam.position, controls.target).normalize() : null);
      composer.render();
      dirty.current = false;
    };
    const applyCamera = (mode: string) => {
      clearKeys();
      autoFit = true;
      cameraRef.current = mode;
      const aspect = Math.max(1, mount.clientWidth) / Math.max(1, mount.clientHeight);
      controls?.dispose();
      let target: THREE.Vector3;
      if (mode === "top") {
        cam = top;
        target = fitTop(top, bounds, aspect);
      } else {
        cam = perspective;
        cam.fov = mode === "walk" ? 76 : 32;
        cam.aspect = aspect;
        cam.updateProjectionMatrix();
        if (mode === "walk") {
          walkStart();
          cam.position.copy(walkPos);
          target = walkPos.clone().add(new THREE.Vector3(0, -0.55, -2));
        } else {
          target = fitOrbit(cam, bounds, aspect);
        }
      }
      renderPass.camera = ao.camera = cam;
      ao.gtaoMaterial.defines.PERSPECTIVE_CAMERA = cam === top ? 0 : 1;
      ao.gtaoMaterial.needsUpdate = true;
      // OrbitControls caches the up axis at construction. Recreate it on view
      // changes so a top pan cannot tilt the plan or leak damping into walk.
      controls = new OrbitControls(cam, renderer.domElement);
      controls.target.copy(target);
      controls.enableDamping = true;
      controls.dampingFactor = 0.13;
      controls.maxPolarAngle = mode === "walk" ? Math.PI - 0.05 : Math.PI / 2 - 0.02;
      controls.minDistance = 0.1;
      controls.maxDistance = far / 2;
      controls.enableRotate = mode !== "top";
      controls.enableZoom = controls.enablePan = mode !== "walk";
      if (mode === "top") {
        controls.mouseButtons.LEFT = THREE.MOUSE.PAN;
        controls.touches.ONE = THREE.TOUCH.PAN;
      }
      controls.addEventListener("change", () => { dirty.current = true; });
      controls.addEventListener("start", () => { autoFit = false; });
      controls.update();
      dirty.current = true;
    };
    fitRef.current = () => applyCamera(cameraRef.current);

    // ---- WASD walk ----
    const onKey = (e: KeyboardEvent, down: boolean) => {
      if (cameraRef.current !== "walk") return;
      if (down && (e.ctrlKey || e.metaKey || e.altKey || (e.target instanceof HTMLElement &&
        (e.target.isContentEditable || e.target.matches("input, textarea, select"))))) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (["w", "a", "s", "d", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(key)) {
        keys[down ? "add" : "delete"](key);
        if (down) e.preventDefault();
      }
    };
    const kd = (e: KeyboardEvent) => onKey(e, true);
    const ku = (e: KeyboardEvent) => onKey(e, false);
    window.addEventListener("keydown", kd);
    window.addEventListener("keyup", ku);
    window.addEventListener("blur", clearKeys);

    // ---- click to place furniture ----
    const ray = new THREE.Raycaster();
    const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.04);
    const ndcOf = (e: MouseEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      return new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      );
    };
    // a click that ended an orbit drag must not toggle a door
    let downAt: { x: number; y: number } | null = null;
    const onDown = (e: MouseEvent) => {
      downAt = { x: e.clientX, y: e.clientY };
    };
    const doorHit = () => ray.intersectObjects(doorMeshes, false).find(hit => hit.object.visible);
    const onClick = (e: MouseEvent) => {
      if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return;
      const kind = store.getState().editor.drawMode === "place" ? store.getState().editor.placingKind : null;
      ray.setFromCamera(ndcOf(e), cam);
      if (!kind) {
        // no placement in progress: a click on a leaf swings that door open / shut
        const hit = doorHit();
        const rec = hit ? doorRecFor(hit.object) : null;
        if (rec) {
          rec.target = rec.target > 0.5 ? 0 : 1;
          logActivity("human", "door", `Door ${rec.hinge.userData.doorId} ${rec.target > 0.5 ? "opened" : "closed"}.`, true);
        }
        return;
      }
      const hit = new THREE.Vector3();
      if (ray.ray.intersectPlane(floorPlane, hit)) {
        const r = actions.placeItem(kind, hit.x, hit.z, 0);
        logActivity("human", "place_item", r.summary, r.ok);
        actions.setDrawMode("select");
      }
    };
    const onMove = (e: MouseEvent) => {
      if (store.getState().editor.drawMode === "place") return;
      ray.setFromCamera(ndcOf(e), cam);
      renderer.domElement.style.cursor = doorHit() ? "pointer" : "";
    };
    renderer.domElement.addEventListener("mousedown", onDown);
    renderer.domElement.addEventListener("click", onClick);
    renderer.domElement.addEventListener("mousemove", onMove);

    // ---- exports ----
    const offObj = bus.on(EVENTS.EXPORT_OBJ, () => {
      const blob = new Blob([stageObj(group)], { type: "text/plain" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${model.name.replace(/\s+/g, "-").toLowerCase()}.obj`;
      a.click();
      URL.revokeObjectURL(a.href);
    });
    const offPng = bus.on(EVENTS.EXPORT_PNG, () => {
      render();
      const a = document.createElement("a");
      a.href = renderer.domElement.toDataURL("image/png");
      a.download = `${model.name.replace(/\s+/g, "-").toLowerCase()}.png`;
      a.click();
    });

    // ---- resize ----
    const viewport = new THREE.Vector2();
    const ro = new ResizeObserver(() => {
      const w = mount.clientWidth, h = mount.clientHeight;
      renderer.getSize(viewport);
      if (!w || !h || (w === viewport.x && h === viewport.y)) return;
      renderer.setSize(w, h);
      composer.setSize(w, h);
      if (cam === top) {
        const zoom = top.zoom;
        const position = top.position.clone();
        fitTop(top, bounds, w / h);
        top.zoom = zoom;
        top.position.copy(position);
      } else if (autoFit && cameraRef.current === "orbit") {
        controls.target.copy(fitOrbit(perspective, bounds, w / h));
      } else {
        perspective.aspect = w / h;
      }
      cam.updateProjectionMatrix();
      dirty.current = true;
    });
    ro.observe(mount);

    /* ---- walk collision ------------------------------------------------------
     * Walk mode used to be a free-flying point: it passed through walls, stood inside
     * the fridge, and left the building entirely. Here the camera is a disc of
     * PERSON_R that cannot enter a wall or a piece of furniture.
     *
     * Walls are solid except across a door's clear span, and only while that leaf is
     * actually open — a window is never walkable, since the wall under its sill is
     * solid at hip height. Rugs and anything ankle-low are ignored so you can walk
     * over them. Blocked moves are retried on each axis alone, which slides the
     * camera along a wall instead of gluing it there. */
    const PERSON_R = 0.3;
    const STEP_OVER = 0.25; // anything lower than this is walked over, not into

    const wallBlockers = model.walls.map((w) => {
      const dx = w.bx - w.ax;
      const dy = w.by - w.ay;
      const len = Math.hypot(dx, dy) || 1;
      const body = wallBody(w);
      return {
        ax: w.ax - body.z * dy / len,
        ay: w.ay + body.z * dx / len,
        ux: dx / len,
        uy: dy / len,
        len,
        half: body.depth / 2,
        gaps: model.openings
          .filter((o) => o.wallId === w.id && o.kind === "door")
          .map((o) => ({ s: o.t * len - o.width / 2, e: o.t * len + o.width / 2, id: o.id })),
      };
    });

    const itemBlockers = model.items.flatMap((it) => {
      const c = catalogForItem(it);
      if (!c || c.isRug || c.h < STEP_OVER) return [];
      const th = (it.rotation * Math.PI) / 180;
      // an outlined piece (#37) blocks by its outline, so the open corner of a corner bath is walkable
      return [{ cx: it.x, cy: it.y, hw: c.w / 2, hh: c.d / 2, cos: Math.cos(th), sin: Math.sin(th), poly: c.outline ? itemPolygon(it) : null }];
    });

    // how far each door leaf has swung, kept current by the animation loop
    const doorOpen = new Map<string, number>();

    const blocked = (x: number, z: number) => {
      for (const w of wallBlockers) {
        const px = x - w.ax;
        const pz = z - w.ay;
        const along = px * w.ux + pz * w.uy;
        const perp = Math.abs(px * -w.uy + pz * w.ux);
        if (perp > w.half + PERSON_R) continue;
        if (along < -PERSON_R || along > w.len + PERSON_R) continue;
        // inside the wall band — unless this is an open doorway
        const gap = w.gaps.find((g) => along > g.s + PERSON_R * 0.5 && along < g.e - PERSON_R * 0.5);
        if (gap && (doorOpen.get(gap.id) ?? 0) > 0.5) continue;
        return true;
      }
      for (const b of itemBlockers) {
        if (b.poly) {
          if (pointNearPolygon({ x, y: z }, b.poly, PERSON_R)) return true;
          continue;
        }
        const dx = x - b.cx;
        const dz = z - b.cy;
        const lx = dx * b.cos - dz * b.sin;
        const lz = dx * b.sin + dz * b.cos;
        if (Math.abs(lx) < b.hw + PERSON_R && Math.abs(lz) < b.hh + PERSON_R) return true;
      }
      return false;
    };

    // Start clear of partitions and fittings. Prefer a long sight line into a
    // room over the centre of the whole building, which can be inside a wall.
    function walkStart() {
      walkPos.set(center.x, 1.6, center.z);
      const rooms = [...model.rooms].sort((a, b) => b.w * b.h - a.w * a.h);
      for (const room of rooms) {
        for (const y of [0.8, 0.65, 0.5, 0.35, 0.2]) for (const x of [0.5, 0.35, 0.65, 0.2, 0.8]) {
          const px = room.x + x * room.w, pz = room.y + y * room.h;
          if (!blocked(px, pz)) {
            walkPos.set(px, 1.6, pz);
            return;
          }
        }
      }
    }
    applyCamera(cameraRef.current);
    const look = new THREE.Vector3();

    // ---- loop ----
    let raf = 0;
    const clock = new THREE.Clock();
    const fwd = new THREE.Vector3();
    const right = new THREE.Vector3();
    const animate = () => {
      raf = requestAnimationFrame(animate);
      const dt = clock.getDelta();
      if (cameraRef.current === "walk" && keys.size > 0) {
        const speed = 2.2 * Math.min(dt, 0.1);
        cam.getWorldDirection(fwd);
        fwd.y = 0;
        fwd.normalize();
        right.crossVectors(fwd, new THREE.Vector3(0, 1, 0));
        const move = new THREE.Vector3();
        if (keys.has("w") || keys.has("ArrowUp")) move.add(fwd);
        if (keys.has("s") || keys.has("ArrowDown")) move.sub(fwd);
        if (keys.has("a") || keys.has("ArrowLeft")) move.sub(right);
        if (keys.has("d") || keys.has("ArrowRight")) move.add(right);
        if (move.lengthSq() > 0) {
          move.normalize().multiplyScalar(speed);
          // full move first; if that lands in something, slide along whichever axis is free
          let dx = move.x;
          let dz = move.z;
          if (blocked(cam.position.x + dx, cam.position.z + dz)) {
            if (!blocked(cam.position.x + dx, cam.position.z)) dz = 0;
            else if (!blocked(cam.position.x, cam.position.z + dz)) dx = 0;
            else { dx = 0; dz = 0; } // cornered
          }
          if (dx !== 0 || dz !== 0) {
            dirty.current = true;
            walkPos.x += dx;
            walkPos.z += dz;
            controls.target.x += dx;
            controls.target.z += dz;
          }
          walkPos.y = 1.6;
        }
      }
      for (const d of doors) {
        doorOpen.set(d.doorId, d.current);
        if (Math.abs(d.target - d.current) > 0.001) {
          d.current += (d.target - d.current) * Math.min(1, dt * 7);
          d.hinge.rotation.y = d.current * d.swing;
          dirty.current = true;
        }
      }
      controls.update();
      /* OrbitControls orbits the camera around its target, which in first person means a
       * look turns into a four-metre arc — you swing through the furniture and, pressed
       * against a table, cannot turn at all. Re-anchor it every frame: keep the heading
       * the drag produced, but put the camera back where the walker is standing and hang
       * the target in front of it. Looking becomes a pivot in place; only WASD moves. */
      if (cameraRef.current === "walk") {
        // walkPos is seeded by applyCamera. If walk mode was entered in the same tick the
        // view switched to 3D, this scene had not mounted yet and neither applyCamera nor
        // the store subscription ran for it — without this the walker would be pinned to
        // the world origin, standing in the corner of the plan at floor level.
        if (walkPos.lengthSq() === 0) applyCamera("walk");
        const back = look.subVectors(cam.position, controls.target).normalize();
        cam.position.copy(walkPos);
        controls.target.copy(walkPos).addScaledVector(back, -2);
      }
      if (dirty.current) render();
    };
    raf = requestAnimationFrame(animate);

    // react to camera mode changes without rebuilding
    const unsub = store.subscribe((s, prev) => {
      if (s.editor.camera !== prev.editor.camera) applyCamera(s.editor.camera);
    });

    return () => {
      unsub();
      cancelAnimationFrame(raf);
      ro.disconnect();
      offObj();
      offPng();
      offDoors();
      envRT.dispose();
      pmrem.dispose();
      window.removeEventListener("keydown", kd);
      window.removeEventListener("keyup", ku);
      window.removeEventListener("blur", clearKeys);
      renderer.domElement.removeEventListener("mousedown", onDown);
      renderer.domElement.removeEventListener("click", onClick);
      renderer.domElement.removeEventListener("mousemove", onMove);
      controls.dispose();
      sceneRef.current = null;
      fitRef.current = null;
      sun.shadow.dispose();
      ao.dispose();
      output.dispose();
      composer.dispose();
      renderer.dispose();
      mount.removeChild(renderer.domElement);
      scene.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.Line) {
          o.geometry.dispose();
          for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
            m.map?.dispose();
            m.dispose();
          }
        }
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, presentation, activeProjectId]);

  const coarse = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;

  return (
    <div className="scene3d-wrap">
      <div ref={mountRef} className="scene3d" />
      {placingKind && (
        <div className="placing-hint">
          Click on the floor to place: <strong>{catalogByKind(placingKind)?.label ?? placingKind}</strong> — Esc to cancel
        </div>
      )}
      <div className="scene-controls" role="group" aria-label="3D view controls">
        {camera === "orbit" && model.walls.length > 1 && (
          <button aria-pressed={cutaway} onClick={() => setCutaway(!cutaway)}
            title="Lower the nearest exterior walls in this view. OBJ keeps full wall heights.">
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 13V6l8-4 8 4v7l-8 4-8-4Zm8 4v-3m-8-4 8 4 8-4M10 2v7" /></svg>
            Cutaway
          </button>
        )}
        <button onClick={() => fitRef.current?.()} title="Reset camera and zoom">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 7V3h4m6 0h4v4m0 6v4h-4m-6 0H3v-4" /></svg>
          Reset view
        </button>
      </div>
      {stageView && (
        <div className="stage-toggle" role="group" aria-label="3D stage visibility">
          <span>Stage: <strong>{stageView.label}</strong></span>
          <button aria-pressed={followStage} onClick={() => setFollowStage(true)}>Show stage</button>
          <button aria-pressed={!followStage} onClick={() => setFollowStage(false)}>Show all</button>
        </div>
      )}
      <div className="camera-hint">
        {camera === "walk" ? "WASD / arrows to walk · drag to look · click a door to open it" : camera === "top" ? "Top view · drag to pan · scroll or pinch to zoom" : `Drag to orbit · ${coarse ? "pinch" : "scroll"} to zoom · ${coarse ? "tap" : "click"} a door to open it`}
      </div>
    </div>
  );
}
