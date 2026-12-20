/**
 * App shell — header (collapsible nav, view/camera tools, primary action), editor or 3D scene,
 * sidebar drawer, and the agent activity feed (shown only while WebMCP tools are registered).
 */

import { useState } from "react";
import { useAppStore, actions, logActivity, projects } from "../model/store";
import { Editor } from "../editor/Editor";
import { Scene3D } from "../three/Scene3D";
import { Sidebar } from "./Sidebar";
import { ActivityFeed } from "./ActivityFeed";
import { ApprovalBar } from "./ApprovalBar";
import { SupplierBridge } from "./SupplierBridge";
import { bus, EVENTS } from "../three/exportBus";
import { ProjectChooser } from "./ProjectChooser";
import { Inspector } from "./Inspector";
import { ProductsPage } from "./ProductsPage";
import { VideoScanStudio } from "./VideoScanStudio";
import { products, useProductStore } from "../model/productLibrary";

/** Pointer snap choices for the 2D editor, in metres. Typed values and tools are never snapped. */
const SNAP_STEPS: [number, string][] = [[0, "Off"], [0.001, "1 mm"], [0.01, "10 mm"], [0.05, "50 mm"], [0.1, "100 mm"]];

export function App() {
  const view = useAppStore((s) => s.editor.view);
  const camera = useAppStore((s) => s.editor.camera);
  const drawMode = useAppStore((s) => s.editor.drawMode);
  const snapStep = useAppStore((s) => s.editor.snapStep);
  const webmcpStatus = useAppStore((s) => s.webmcpStatus);
  const planName = useAppStore((s) => s.model.name);
  const presentation = useAppStore((s) => s.projects.find((p) => p.id === s.activeProjectId)?.presentation ?? "planning");
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const chooserOpen = useAppStore((s) => s.chooserOpen);
  const saveError = useAppStore((s) => s.saveError);
  const pendingApprovals = useAppStore((s) => s.approvals.length);
  const productsOpen = useProductStore((s) => s.open);
  const submittedProducts = useProductStore((s) => s.requests.filter((r) => r.status === "submitted").length);
  /** Below desktop width the project/product links sit behind a menu button, closed by default. */
  const [navOpen, setNavOpen] = useState(false);
  const [scanOpen, setScanOpen] = useState(false);
  const toolsLive = webmcpStatus === "live";

  if (chooserOpen || !activeProjectId) {
    return <ProjectChooser onStartFromVideo={() => setScanOpen(true)} />;
  }

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <span className="brand-mark">▲</span>
          <span className="brand-name">Reno Layouts</span>
          <span className="brand-plan">{planName}</span>
        </div>

        <button
          className="nav-toggle"
          aria-label="Menu"
          aria-expanded={navOpen}
          aria-controls="app-nav"
          onClick={() => setNavOpen((o) => !o)}
        >
          {navOpen ? "✕" : "☰"}
        </button>

        <nav id="app-nav" className={`header-nav ${navOpen ? "open" : ""}`} onClick={(e) => (e.target as HTMLElement).closest("button") && setNavOpen(false)}>
          <button
            onClick={() => {
              setScanOpen(false);
              projects.showChooser();
            }}
            disabled={pendingApprovals > 0}
            title={pendingApprovals ? "Resolve the pending agent request before switching projects" : undefined}
          >
            Projects
          </button>
          <button onClick={() => products.show(true)} title="Research requests and accepted products, shared by every project">
            Products{submittedProducts ? ` (${submittedProducts} to review)` : ""}
          </button>
          <button
            className="btn-video-scan"
            onClick={() => setScanOpen(true)}
            title="Record or import a room video with A4 paper reference(s) to construct a 3D model"
          >
            <svg
              className="btn-icon"
              viewBox="0 0 20 20"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="2.5" y="5" width="10.5" height="10" rx="2" />
              <path d="M13 8.2l4.5-2.5v8.6L13 11.8" />
            </svg>
            Video scan
          </button>
          {toolsLive && (
            <span className="pill live" title="WebMCP runtime detected — tools are live for your agent">● Site tools live</span>
          )}
        </nav>

        <div className="header-group header-tools">
          {view === "2d" ? (
            <>
              <button className={drawMode === "select" ? "active" : ""} onClick={() => actions.setDrawMode("select")}>
                Select
              </button>
              <button className={drawMode === "wall" ? "active" : ""} onClick={() => actions.setDrawMode("wall")}>
                + Wall
              </button>
              <button className={drawMode === "room" ? "active" : ""} onClick={() => actions.setDrawMode("room")}>
                + Room
              </button>
              <label className="snap-select" title="Pointer snap while drawing and dragging. Typed values are never snapped.">
                Snap
                <select value={snapStep} onChange={(e) => actions.setSnapStep(Number(e.target.value))}>
                  {SNAP_STEPS.map(([step, label]) => <option key={step} value={step}>{label}</option>)}
                </select>
              </label>
              <button
                onClick={() => {
                  const r = actions.undo();
                  logActivity("human", "undo", r.summary, r.ok);
                }}
              >
                Undo
              </button>
            </>
          ) : (
            <>
              <label className="snap-select" title="Choose whether the 3D plan shows authored geometry only or demo decoration.">
                Presentation
                <select aria-label="3D presentation" value={presentation} onChange={(e) => projects.setPresentation(e.target.value as "planning" | "styled")}>
                  <option value="planning">Planning</option>
                  <option value="styled">Styled</option>
                </select>
              </label>
              {(["orbit", "top", "walk"] as const).map((m) => (
                <button key={m} className={camera === m ? "active" : ""} onClick={() => actions.setCamera(m)}>
                  {m === "orbit" ? "Orbit" : m === "top" ? "Top" : "Walk"}
                </button>
              ))}
              <button onClick={() => bus.emit(EVENTS.EXPORT_OBJ)}>Export OBJ</button>
              <button onClick={() => bus.emit(EVENTS.EXPORT_PNG)}>Snapshot PNG</button>
            </>
          )}
        </div>

        <div className="header-group header-primary">
          <button className="primary" onClick={() => (view === "2d" ? actions.build3d() : actions.setView("2d"))}>
            {view === "2d" ? "Build 3D ▲" : "Back to 2D"}
          </button>
        </div>
      </header>
      {saveError && <div className="save-banner" role="alert">{saveError} <button onClick={() => projects.showChooser()}>Export backup</button></div>}

      <main className="main">
        <div className="canvas-area">
          {view === "2d" ? <Editor key={activeProjectId} /> : <Scene3D key={activeProjectId} />}
          {view === "2d" && <Inspector />}
        </div>
        <Sidebar />
      </main>

      {productsOpen && <ProductsPage />}
      {scanOpen && <VideoScanStudio onClose={() => setScanOpen(false)} />}
      <SupplierBridge />
      <ApprovalBar />
      {toolsLive && <ActivityFeed />}
    </div>
  );
}
