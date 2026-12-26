/**
 * Editor — precise 2D SVG plan editor.
 * Chained wall drawing, rooms, openings with door arcs, furniture, blueprint underlay,
 * millimetre dimensions, configurable pointer snap, pan & zoom. Everything mutates the same store the agent uses.
 */

import { localPointReading, clearanceRegions } from "../model/installation";
import { catalogForItem } from "../model/catalog";
import { heatingZones } from "../model/heating";
import { DrainageOverlay } from "../ui/DrainageOverlay";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { jointExtensions, sideFaces, sideNormal, wallBody } from "../model/faces";
import { roughIn, wallOccupied } from "../model/fixtures";
import { kindPolygon } from "../model/outline";
import { useAppStore, actions, logActivity } from "../model/store";
import type { Opening } from "../model/types";
import { formatMm, snap as snapTo, segLen, segPoint } from "../model/geometry";
import { centre, DIM_FONT_FAMILY, ROOM_FONT_FAMILY } from "./planLabels";
import { planAnnotations } from "./planAnnotations";
import "./editor.css";

interface View {
  x: number; // world coords at top-left
  y: number;
  scale: number; // px per meter
}

const FLOOR_FILL: Record<string, string> = {
  oak: "#e8d5b5",
  tile: "#f2efe7",
  carpet: "#cfd6c4",
  concrete: "#d4d4d0",
};

const HALO = { stroke: "#fffdf8", strokeWidth: 3, strokeLinejoin: "round", paintOrder: "stroke" } as const;

/** Service point colours: waste, water, power. */
const SERVICE_COLOR = { waste: "#795027", water: "#1e689f", power: "#b23c31" } as const;

/** How each reference face is drawn on the plan. */
const FACE_STYLE: Record<string, { stroke: string; dash?: string }> = {
  existing: { stroke: "#4f86b0", dash: "5 3" },
  frame: { stroke: "#b0793f", dash: "2 2" },
  board: { stroke: "#8a7f6b" },
  waterproofing: { stroke: "#4f86b0" },
  adhesive: { stroke: "#a39a86" },
  tile: { stroke: "#2f2a24" },
};

export function Editor() {
  const model = useAppStore((s) => s.model);
  // derived once per model change, not on every pointer move
  const servicePoints = useMemo(
    () => model.items.flatMap((it) => roughIn(model, it).filter((r) => r.x !== undefined && r.y !== undefined).map((r) => ({ it, r }))),
    [model],
  );
  const editor = useAppStore((s) => s.editor);
  const [view, setView] = useState<View>({ x: -1.5, y: -1.5, scale: 90 });
  const [mouse, setMouse] = useState<{ x: number; y: number } | null>(null);
  const [dragItem, setDragItem] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const [dragRoom, setDragRoom] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const [roomStart, setRoomStart] = useState<{ x: number; y: number } | null>(null);
  const [panning, setPanning] = useState<{ px: number; py: number; vx: number; vy: number } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  /** Touch points currently down, for two-finger pinch zoom. */
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; midX: number; midY: number; view: View } | null>(null);
  // The viewBox is sized from the element, so redraw whenever the element changes size
  // (window resize, rotating a phone, the sidebar drawer docking beside the plan).
  const [, setSizeTick] = useState(0);
  useEffect(() => {
    const el = svgRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setSizeTick((n) => n + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  /** Pointer snap is a drawing aid only; the step is the human's choice and 0 turns it off. */
  const snap = (v: number) => snapTo(v, editor.snapStep);

  // auto-fit the plan on first mount
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const m = model;
    const xs = m.walls.flatMap((w) => [w.ax, w.bx]);
    const ys = m.walls.flatMap((w) => [w.ay, w.by]);
    if (xs.length === 0) return;
    const minX = Math.min(...xs) - 0.8;
    const maxX = Math.max(...xs) + 0.8;
    const minY = Math.min(...ys) - 0.8;
    const maxY = Math.max(...ys) + 0.8;
    const planW = maxX - minX;
    const planH = maxY - minY;
    const scale = Math.max(
      15,
      Math.min(el.clientWidth / planW, el.clientHeight / planH),
    );
    // Centre it. Only the tighter axis is filled by the fit, so the other one has slack —
    // anchoring at (minX, minY) dumped all of that slack on one side, which left a tall
    // plan sitting against the left edge with dead canvas beside it.
    setView({
      x: minX - (el.clientWidth / scale - planW) / 2,
      y: minY - (el.clientHeight / scale - planH) / 2,
      scale,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toWorld = useCallback(
    (clientX: number, clientY: number) => {
      const rect = svgRef.current!.getBoundingClientRect();
      return {
        x: view.x + (clientX - rect.left) / view.scale,
        y: view.y + (clientY - rect.top) / view.scale,
      };
    },
    [view],
  );

  // ---- keyboard ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT" || (e.target as HTMLElement)?.tagName === "TEXTAREA") return;
      if (e.key === "Escape") {
        actions.setDrawMode("select");
        setRoomStart(null);
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        const { selectedWallId, selectedItemId, selectedRoomId, selectedOpeningId } = editor;
        if (selectedOpeningId) {
          const r = actions.removeOpening(selectedOpeningId);
          logActivity("human", "remove_opening", r.summary, r.ok);
          actions.clearSelection();
        } else if (selectedWallId) {
          const r = actions.removeWall(selectedWallId);
          logActivity("human", "remove_wall", r.summary, r.ok);
          actions.selectWall(null);
        } else if (selectedItemId) {
          const r = actions.removeItem(selectedItemId);
          logActivity("human", "remove_item", r.summary, r.ok);
          actions.selectItem(null);
        } else if (selectedRoomId) {
          const r = actions.removeRoom(selectedRoomId);
          logActivity("human", "remove_room", r.summary, r.ok);
          actions.selectRoom(null);
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        e.preventDefault();
        const r = actions.undo();
        logActivity("human", "undo", r.summary, r.ok);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editor]);

  // ---- wheel zoom ----
  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      const p = toWorld(e.clientX, e.clientY);
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setView((v) => {
        const scale = Math.min(600, Math.max(15, v.scale * factor));
        return {
          scale,
          x: p.x - (p.x - v.x) * v.scale / scale,
          y: p.y - (p.y - v.y) * v.scale / scale,
        };
      });
    },
    [toWorld],
  );

  // ---- pointer handlers ----
  const pinchState = () => {
    const [a, b] = [...touches.current.values()];
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2 };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (touches.current.has(e.pointerId)) touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current && touches.current.size === 2) {
      const start = pinch.current;
      const now = pinchState();
      const rect = svgRef.current!.getBoundingClientRect();
      const scale = Math.min(600, Math.max(15, start.view.scale * (now.dist / Math.max(1, start.dist))));
      // keep the world point under the fingers' starting midpoint under their current midpoint
      const wx = start.view.x + (start.midX - rect.left) / start.view.scale;
      const wy = start.view.y + (start.midY - rect.top) / start.view.scale;
      setView({ scale, x: wx - (now.midX - rect.left) / scale, y: wy - (now.midY - rect.top) / scale });
      return;
    }
    const p = toWorld(e.clientX, e.clientY);
    setMouse({ x: snap(p.x), y: snap(p.y) });
    if (panning) {
      setView((v) => ({
        ...v,
        x: panning.vx - (e.clientX - panning.px) / v.scale,
        y: panning.vy - (e.clientY - panning.py) / v.scale,
      }));
      return;
    }
    if (dragItem) {
      actions.moveItem(dragItem.id, snap(p.x - dragItem.dx), snap(p.y - dragItem.dy));
    }
    if (dragRoom) {
      const room = model.rooms.find((r) => r.id === dragRoom.id);
      if (room) actions.updateRoom(room.id, { x: snap(p.x - dragRoom.dx), y: snap(p.y - dragRoom.dy) });
    }
  };

  /** Capture phase, so touches that land on walls, rooms or items count towards a pinch too. */
  const onTouchDown = (e: React.PointerEvent) => {
    if (e.pointerType !== "touch") return;
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.current.size === 2) {
      // second finger: this is a pinch, not a pan, drag or draw
      e.stopPropagation();
      setPanning(null);
      setDragItem(null);
      setDragRoom(null);
      setRoomStart(null);
      pinch.current = { ...pinchState(), view };
    }
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const p = toWorld(e.clientX, e.clientY);
    const sp = { x: snap(p.x), y: snap(p.y) };
    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      setPanning({ px: e.clientX, py: e.clientY, vx: view.x, vy: view.y });
      return;
    }
    if (editor.drawMode === "heating") {
      const room = model.rooms.find((r) => r.id === editor.selectedRoomId);
      if (room) {
        const result = actions.setRoomHeating(room.id, { path: [...(room.heating?.path ?? []), sp] });
        logActivity("human", "set_room_heating", result.summary, result.ok);
      }
      return;
    }
    if (editor.drawMode === "wall") {
      if (!editor.pendingWallStart) {
        actions.setPendingWallStart(sp);
      } else {
        const s = editor.pendingWallStart;
        if (Math.hypot(sp.x - s.x, sp.y - s.y) >= 0.2) {
          const r = actions.addWall(s.x, s.y, sp.x, sp.y);
          logActivity("human", "add_wall", r.summary, r.ok);
          actions.setPendingWallStart(sp); // chain
        }
      }
      return;
    }
    if (editor.drawMode === "room") {
      setRoomStart(sp);
      return;
    }
    if (editor.drawMode === "place" && editor.placingKind) {
      const r = actions.placeItem(editor.placingKind, sp.x, sp.y, 0);
      logActivity("human", "place_item", r.summary, r.ok);
      return;
    }
    // select mode: background click clears selection / starts pan
    actions.clearSelection();
    setPanning({ px: e.clientX, py: e.clientY, vx: view.x, vy: view.y });
  };

  const onPointerUp = (e: React.PointerEvent) => {
    touches.current.delete(e.pointerId);
    if (pinch.current) {
      if (touches.current.size === 0) pinch.current = null;
      return;
    }
    if (panning) setPanning(null);
    if (dragItem) {
      const it = model.items.find((i) => i.id === dragItem.id);
      if (it) logActivity("human", "move_item", `Moved ${catalogForItem(it)?.label ?? it.kind} to (${formatMm(it.x)}, ${formatMm(it.y)}) mm.`);
      setDragItem(null);
    }
    if (dragRoom) setDragRoom(null);
    if (roomStart) {
      const p = toWorld(e.clientX, e.clientY);
      const sp = { x: snap(p.x), y: snap(p.y) };
      const x = Math.min(roomStart.x, sp.x);
      const y = Math.min(roomStart.y, sp.y);
      const w = Math.abs(sp.x - roomStart.x);
      const h = Math.abs(sp.y - roomStart.y);
      if (w >= 0.5 && h >= 0.5) {
        const r = actions.addRoom(x, y, w, h, `Room ${model.rooms.length + 1}`, "oak");
        logActivity("human", "add_room", r.summary, r.ok);
      }
      setRoomStart(null);
    }
  };

  const onWallClick = (id: string, e: React.MouseEvent) => {
    if (editor.drawMode !== "select") return; // let wall/room/place modes receive the click
    e.stopPropagation();
    actions.selectWall(id);
  };

  const onItemDown = (id: string, e: React.PointerEvent) => {
    if (editor.drawMode !== "select") return; // let place mode receive the click
    e.stopPropagation();
    actions.selectItem(id);
    const p = toWorld(e.clientX, e.clientY);
    const it = model.items.find((i) => i.id === id)!;
    // a fixture set out from a wall face (#5) moves only by changing its set-out
    if (it.anchor) return;
    setDragItem({ id, dx: p.x - it.x, dy: p.y - it.y });
  };

  const onOpeningDown = (id: string, e: React.PointerEvent) => {
    if (editor.drawMode !== "select") return;
    e.stopPropagation();
    actions.selectOpening(id);
  };

  const onRoomDown = (id: string, e: React.PointerEvent) => {
    if (editor.drawMode !== "select") return; // let place mode receive the click
    e.stopPropagation();
    actions.selectRoom(id);
    const p = toWorld(e.clientX, e.clientY);
    const room = model.rooms.find((r) => r.id === id)!;
    setDragRoom({ id, dx: p.x - room.x, dy: p.y - room.y });
  };

  // ---- rendering helpers ----
  const S = view.scale;
  const width = svgRef.current?.clientWidth ?? 1200;
  const height = svgRef.current?.clientHeight ?? 800;
  const labels = useMemo(() => planAnnotations(model, S, servicePoints, editor.selectedRoomId, {
    x: view.x * S, y: view.y * S, w: width, h: height,
  }), [model, S, servicePoints, editor.selectedRoomId, view.x, view.y, width, height]);
  const wallById = useMemo(() => new Map(model.walls.map((w) => {
    const [a, b] = jointExtensions(w, model.walls);
    const { z, depth } = wallBody(w);
    const n = sideNormal(w, "right");
    return [w.id, {
      wall: w, depth,
      ax: w.ax + n.x * z - n.y * a, ay: w.ay + n.y * z + n.x * a,
      bx: w.bx + n.x * z + n.y * b, by: w.by + n.y * z - n.x * b,
    }];
  })), [model.walls]);

  const renderOpening = (o: Opening) => {
    const wall = wallById.get(o.wallId)?.wall;
    if (!wall) return null;
    // Use a single wall-local frame for the gap, jambs and leaf. The swing runs
    // from the closed tip to the open tip, around the actual hinge jamb.
    const c = segPoint({ x: wall.ax, y: wall.ay }, { x: wall.bx, y: wall.by }, o.t);
    const angle = (Math.atan2(wall.by - wall.ay, wall.bx - wall.ax) * 180) / Math.PI;
    const selected = editor.selectedOpeningId === o.id;
    const r = o.width * S;
    const hinge = (o.hinge === "b" ? 1 : -1) * r / 2;
    const open = o.side === "left" ? -r : r;
    const { zMin, zMax } = wallOccupied(wall);
    const depth = Math.max(3, (zMax - zMin) * S);
    const offset = (zMin + zMax) * S / 2;
    const stroke = selected ? "#e07b39" : o.kind === "door" ? "#925c2e" : "#36729d";
    return (
      <g key={o.id} data-id={o.id} onPointerDown={(e) => onOpeningDown(o.id, e)} style={{ cursor: "pointer" }}
        transform={`translate(${c.x * S} ${c.y * S}) rotate(${angle})`}>
        <line x1={-r / 2} x2={r / 2} y1={offset} y2={offset} stroke={selected ? "#f3d2bb" : "#f7f4ee"} strokeWidth={depth + 1} />
        {o.kind === "door" ? <>
          <path d={`M ${-hinge} 0 A ${r} ${r} 0 0 ${hinge * open < 0 ? 1 : 0} ${hinge} ${open}`}
            fill="none" stroke={stroke} strokeWidth={1.2} strokeDasharray="5 3" />
          <line data-role="door-leaf" x1={hinge} x2={hinge} y2={open} stroke={stroke} strokeWidth={2.5} />
          <circle cx={hinge} r={2.8} fill={stroke} />
        </> : <>
          <rect x={-r / 2} y={offset - depth / 2} width={r} height={depth} fill="none" stroke={stroke} />
          <line x1={-r / 2} x2={r / 2} y1={offset} y2={offset} stroke={stroke} strokeWidth={2} />
        </>}
      </g>
    );
  };

  const gridStep = S > 120 ? 0.5 : S < 35 ? 2 : 1;
  const gx0 = Math.floor(view.x / gridStep) * gridStep;
  const gy0 = Math.floor(view.y / gridStep) * gridStep;
  const gx1 = view.x + width / S;
  const gy1 = view.y + height / S;
  const gridLines = [];
  for (let x = gx0; x <= gx1; x += gridStep) {
    gridLines.push(<line key={`gx${x.toFixed(2)}`} x1={x * S} y1={gy0 * S} x2={x * S} y2={gy1 * S} stroke={Math.abs(x % 1) < 0.01 ? "#e3ded4" : "#efece4"} strokeWidth={1} />);
  }
  for (let y = gy0; y <= gy1; y += gridStep) {
    gridLines.push(<line key={`gy${y.toFixed(2)}`} x1={gx0 * S} y1={y * S} x2={gx1 * S} y2={y * S} stroke={Math.abs(y % 1) < 0.01 ? "#e3ded4" : "#efece4"} strokeWidth={1} />);
  }

  return (
    <svg
      ref={svgRef}
      className="editor-svg"
      viewBox={`${view.x * S} ${view.y * S} ${width} ${height}`}
      onWheel={onWheel}
      onPointerMove={onPointerMove}
      onPointerDownCapture={onTouchDown}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onContextMenu={(e) => {
        e.preventDefault();
        actions.setDrawMode("select");
      }}
    >
      {gridLines}

      {/* blueprint underlay */}
      {model.underlay && (
        <image
          href={model.underlay.dataUrl}
          x={model.underlay.x * S}
          y={model.underlay.y * S}
          width={model.underlay.w * S}
          height={model.underlay.h * S}
          opacity={model.underlay.opacity}
          preserveAspectRatio="none"
        />
      )}

      {/* rooms */}
      {model.rooms.map((r) => {
        const label = labels.rooms.get(r.id);
        return (
          <g key={r.id} data-id={r.id} onPointerDown={(e) => onRoomDown(r.id, e)} style={{ cursor: "move" }}>
            <title>{`${r.label} · ${(r.w * r.h).toFixed(1)} m²`}</title>
            <rect
              x={r.x * S}
              y={r.y * S}
              width={r.w * S}
              height={r.h * S}
              fill={FLOOR_FILL[r.floor] ?? FLOOR_FILL.oak}
              stroke={editor.selectedRoomId === r.id ? "#e07b39" : "#c9c2b2"}
              strokeWidth={editor.selectedRoomId === r.id ? 2.5 : 1}
            />
            <DrainageOverlay room={r} S={S} />
            {r.heating && (() => {
              // the cable sits in the screed under the tile: drawn faint and dashed (a hidden line)
              // until the room is selected or its cable is being drawn, then full strength with
              // the numbered points the heating editor refers to
              const editing = editor.selectedRoomId === r.id;
              return <g data-role="heating" data-editing={editing || undefined} pointerEvents="none" opacity={editing ? 1 : 0.26}>
                {heatingZones(r).map((z,i) => <rect key={`zone-${i}`} x={z.x*S} y={z.y*S} width={z.w*S} height={z.h*S} fill="none" stroke="#aa7700" strokeDasharray="6 4"/>)}
                {r.heating.keepouts.map((k) => <rect key={k.id} x={k.x*S} y={k.y*S} width={k.w*S} height={k.h*S} fill="#c0392b22" stroke="#c0392b" strokeDasharray="4 2"/>)}
                <polyline data-role="heating-route" points={r.heating.path.map((p) => `${p.x*S},${p.y*S}`).join(" ")} fill="none" stroke="#c64c19" strokeWidth={editing ? 2 : 1} strokeDasharray={editing ? undefined : "6 3"}/>
                {editing && r.heating.path.map((p,i) => {
                  const box = labels.heating.get(i);
                  return <g key={i}>
                    <circle cx={p.x*S} cy={p.y*S} r={3} fill="#c64c19" />
                    {box && <text {...HALO} {...centre(box)} textAnchor="middle" dominantBaseline="central"
                      fontSize={10} fontWeight={600} fontFamily={ROOM_FONT_FAMILY} fill="#a7340c">{i+1}</text>}
                  </g>;
                })}
              </g>;
            })()}
            {label && <text {...HALO} data-role="room-label" x={centre(label.box).x} y={centre(label.box).y}
              fontSize={label.font} fontWeight={600} fill="#35312b" fontFamily={ROOM_FONT_FAMILY}
              textAnchor="middle" dominantBaseline="central" pointerEvents="none">
              <tspan dy={label.size ? -label.sub * 0.7 : 0}>{label.name}</tspan>
              {label.size && <tspan x={centre(label.box).x} dy={label.font * 1.15} fontSize={label.sub} fill="#60584c">{label.size}</tspan>}
            </text>}
            {labels.notes.get(r.id)?.map((note,i) => (
              <g key={i}>
                <title>{note.title}</title>
                <text {...HALO} {...centre(note.box)} data-role="drainage-label" textAnchor="middle" dominantBaseline="central"
                  fontSize={note.font} fontFamily={ROOM_FONT_FAMILY} fontWeight={600} fill={note.color}>{note.text}</text>
              </g>
            ))}
          </g>
        );
      })}

      {/* walls */}
      {model.walls.map((w) => {
        const selected = editor.selectedWallId === w.id;
        const body = wallById.get(w.id)!;
        const dim = labels.dimensions.get(w.id);
        return (
          <g key={w.id} data-id={w.id} onClick={(e) => onWallClick(w.id, e)} style={{ cursor: "pointer" }}>
            <title>{`${formatMm(segLen(w.ax, w.ay, w.bx, w.by))} mm · drawn line A–B`}</title>
            {/* Only the painted body extends to the return faces. The hit line and dimensions keep A/B. */}
            <path data-role="wall-body" d={`M${body.ax * S} ${body.ay * S}L${body.bx * S} ${body.by * S}`}
              stroke={selected ? "#e07b39" : "#4a4238"} strokeWidth={Math.max(3, body.depth * S)} strokeLinecap="butt" />
            <line x1={w.ax * S} y1={w.ay * S} x2={w.bx * S} y2={w.by * S} stroke="transparent" strokeWidth={Math.max(14, w.thickness * S)} />
            {/* reference faces (#4): only resolved faces are drawn; an unknown face has no position */}
            {(["left", "right"] as const).flatMap((side) => {
              const spec = w.sides?.[side];
              if (!spec) return [];
              const n = sideNormal(w, side);
              return sideFaces(spec).filter((f) => f.resolved).map((f) => {
                const style = FACE_STYLE[f.face === "existing" || f.face === "frame" ? f.face : spec.layers.find((l) => l.id === f.face)?.kind ?? "tile"];
                const dx = n.x * f.offset! * S;
                const dy = n.y * f.offset! * S;
                return (
                  <line key={`${side}:${f.face}`} data-face={`${w.id}:${side}:${f.face}`} pointerEvents="none"
                    x1={w.ax * S + dx} y1={w.ay * S + dy} x2={w.bx * S + dx} y2={w.by * S + dy}
                    stroke={style.stroke} strokeWidth={1.2} strokeDasharray={style.dash} />
                );
              });
            })}
            {dim && <>
              {dim.guide && <path d={dim.guide} fill="none" stroke={selected ? "#c96020" : "#898172"} pointerEvents="none" />}
              {/* The clear stroke makes the number easier to select on touch screens. */}
              <rect x={dim.box.x} y={dim.box.y} width={dim.box.w} height={dim.box.h} rx={2}
                fill="#f7f4ee" stroke="transparent" strokeWidth={10} />
              <text data-role="wall-dimension" {...centre(dim.box)} fontSize={dim.font} fontWeight={600}
                fill={selected ? "#a74d12" : "#484239"} textAnchor="middle" dominantBaseline="central" fontFamily={DIM_FONT_FAMILY}>
                {dim.text}
              </text>
            </>}
          </g>
        );
      })}

      {/* openings */}
      {model.openings.map(renderOpening)}

      {/* furniture */}
      {model.items.map((it) => {
        const cat = catalogForItem(it);
        if (!cat) return null;
        const selected = editor.selectedItemId === it.id;
        const details = servicePoints.filter((p) => p.it === it).map(({ r }) => `${r.label} (${r.service}, ${r.status})`);
        return (
          <g
            key={it.id}
            data-id={it.id}
            transform={`translate(${it.x * S} ${it.y * S}) rotate(${-it.rotation})`}
            onPointerDown={(e) => onItemDown(it.id, e)}
            style={{ cursor: it.anchor ? "pointer" : "move" }}
          >
            <title>{[cat.label, ...details].join("\n")}</title>
            {cat.outline ? (
              // a real outline (#37): the same polygon the checks and the sheet use
              <polygon
                data-outline="true"
                points={kindPolygon(cat).map((p) => `${(it.installation?.mirror ? -p.x : p.x) * S},${p.y * S}`).join(" ")}
                fill={cat.color}
                fillOpacity={0.85}
                stroke={selected ? "#e07b39" : "#5a5248"}
                strokeWidth={selected ? 2.5 : 1}
                strokeDasharray={cat.stopgap ? "6 4" : undefined}
              />
            ) : (
              <rect
                x={(-cat.w / 2) * S}
                y={(-cat.d / 2) * S}
                width={cat.w * S}
                height={cat.d * S}
                rx={0.04 * S}
                fill={cat.color}
                fillOpacity={0.85}
                stroke={selected ? "#e07b39" : "#5a5248"}
                strokeWidth={selected ? 2.5 : 1}
                strokeDasharray={cat.stopgap ? "6 4" : undefined}
              />
            )}
            {(it.installationGeometry?.fixings??[]).map(p=>{const r=localPointReading(model,it,p);return r.x!==undefined && r.y!==undefined?<circle key={p.id} data-fixing={p.id} cx={(it.installation?.mirror?-1:1)*p.x!*S} cy={(p.y!-cat.d/2)*S} r={3} fill="#8c6496"/>:null;})}
          </g>
        );
      })}
      <g pointerEvents="none" fontFamily={ROOM_FONT_FAMILY} textAnchor="middle" dominantBaseline="central" fontWeight={600}>
        {Array.from(labels.items, ([id, label]) => (
          <text key={id} data-role="fixture-label" {...HALO} {...centre(label.box)} fontSize={label.font} fill="#352f29">{label.text}</text>
        ))}
      </g>

      {/* service points (#5): only resolved ones have a position */}
      {model.items.flatMap(it=>clearanceRegions(model,it).filter(r=>r.resolved && !["above","below"].includes(r.direction)).map(r=><polygon key={`${it.id}:${r.id}`} data-access={r.id} points={r.polygon.map(p=>`${p.x*S},${p.y*S}`).join(" ")} fill="none" stroke="#8c6496" strokeDasharray="3 3" strokeWidth={1}/>))}
      {servicePoints.map(({ it, r }) => {
        const label = labels.serviceLabels.get(r);
        const color = SERVICE_COLOR[r.service];
        const x = r.x! * S, y = r.y! * S;
        const radius = Math.min(5, Math.max(3, 0.03 * S));
        return (
          <g key={`${it.id}:${r.pointId}`} data-sp={`${it.id}:${r.pointId}`} pointerEvents="none" fill={color}>
            {label && <>
              <line x1={x} y1={y} x2={label.end.x} y2={label.end.y} stroke={color} strokeWidth={1.2} />
              <text {...HALO} {...centre(label.box)} data-role="service-label" textAnchor="middle" dominantBaseline="central"
                fontSize={label.font} fontFamily={ROOM_FONT_FAMILY} fontWeight={600}>{label.text}</text>
            </>}
            {r.service === "water" ? <circle cx={x} cy={y} r={radius} stroke="#fff" strokeWidth={1.5} />
              : <rect x={x - radius} y={y - radius} width={radius * 2} height={radius * 2} stroke="#fff" strokeWidth={1.5}
                  transform={r.service === "waste" ? `rotate(45 ${x} ${y})` : undefined} />}
          </g>
        );
      })}

      {/* wall draw preview */}
      {editor.drawMode === "wall" && editor.pendingWallStart && mouse && (
        <line
          x1={editor.pendingWallStart.x * S}
          y1={editor.pendingWallStart.y * S}
          x2={mouse.x * S}
          y2={mouse.y * S}
          stroke="#e07b39"
          strokeWidth={Math.max(3, 0.15 * S)}
          strokeDasharray="8 5"
          strokeLinecap="square"
        />
      )}
      {editor.drawMode === "wall" && editor.pendingWallStart && mouse && (
        <text {...HALO} pointerEvents="none" x={mouse.x * S + 10} y={mouse.y * S - 10} fontSize={13} fill="#a74d12" fontFamily="ui-monospace, monospace">
          {formatMm(segLen(editor.pendingWallStart.x, editor.pendingWallStart.y, mouse.x, mouse.y))} mm
        </text>
      )}

      {/* room draw preview */}
      {roomStart && mouse && (
        <rect
          x={Math.min(roomStart.x, mouse.x) * S}
          y={Math.min(roomStart.y, mouse.y) * S}
          width={Math.abs(mouse.x - roomStart.x) * S}
          height={Math.abs(mouse.y - roomStart.y) * S}
          fill="#e07b3930"
          stroke="#e07b39"
          strokeDasharray="6 4"
        />
      )}

      {/* snap cursor */}
      {mouse && editor.drawMode !== "select" && (
        <circle cx={mouse.x * S} cy={mouse.y * S} r={4} fill="#e07b39" />
      )}
    </svg>
  );
}
