import { useState, type ChangeEvent } from "react";
import { projects, useAppStore } from "../model/store";
import { DEMO_ID, sampleStatus } from "../model/projects";
import { download } from "./download";

export interface ProjectChooserProps {
  onStartFromVideo?: () => void;
}

export function ProjectChooser({ onStartFromVideo }: ProjectChooserProps = {}) {
  const list = useAppStore((s) => s.projects);
  const activeId = useAppStore((s) => s.activeProjectId);
  const saveError = useAppStore((s) => s.saveError);
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [importText, setImportText] = useState<string | null>(null);
  const [importName, setImportName] = useState("");

  const create = (fromDemo: boolean) => {
    const result = projects.create(
      name.trim() || (fromDemo ? "Bathroom Concept copy" : "Untitled project"),
      fromDemo,
    );
    setMessage(result.ok ? "" : result.summary);
  };

  const startFromVideo = () => {
    const projectName = name.trim() || "Room Video Scan";
    const result = projects.create(projectName, false);
    if (!result.ok) {
      setMessage(result.summary);
      return;
    }
    setMessage("");
    onStartFromVideo?.();
  };

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setImportText(await file.text());
    setImportName(file.name.replace(/\.json$/i, ""));
    event.target.value = "";
  };

  return (
    <div className="project-page">
      <div className="project-shell">
        <header className="project-hero-head">
          <div className="project-heading">
            <span className="brand-mark" aria-hidden="true">▲</span>
            <strong>Reno Layouts</strong>
            <span className="project-pill">Client-only · Saved on this browser</span>
          </div>
          <div className="project-hero-title-row">
            <div>
              <h1>Choose a plan</h1>
              <p className="hint">
                Your plans and underlays stay private in this browser. Export JSON backups before clearing browser data or switching devices.
              </p>
            </div>
            {activeId && (
              <button type="button" className="project-return-btn" onClick={() => projects.open(activeId)}>
                ← Return to current plan
              </button>
            )}
          </div>
        </header>

        {saveError && (
          <div className="project-error" role="alert">
            <strong>Saved data needs attention</strong>
            <p>{saveError}</p>
            <div className="project-actions">
              <button
                type="button"
                onClick={() => {
                  const raw = projects.exportOriginalStorage();
                  if (raw) download("reno-layouts-original-storage.json", raw);
                }}
              >
                Download original saved data
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => {
                  if (window.confirm("Replace unreadable browser data? Download the original first; this cannot be undone.")) {
                    projects.resetUnreadableStorage();
                  }
                }}
              >
                Reset saved library
              </button>
            </div>
          </div>
        )}

        {/* Start a new project — Video Scan featured alongside blank & sample */}
        <section className="project-create project-create-elevated" aria-labelledby="new-plan-heading">
          <div className="project-section-head">
            <h2 id="new-plan-heading">Start a new plan</h2>
            <span className="hint">Name your plan below or leave blank for a smart default.</span>
          </div>

          <label className="field project-name-field">
            New project name
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Bathroom Survey"
            />
          </label>

          <div className="project-start-grid">
            <div className="project-start-option featured">
              <div className="project-start-top">
                <span className="project-start-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="2.5" y="6" width="13" height="12" rx="2.5" />
                    <path d="M15.5 10l6-3.2v10.4l-6-3.2" />
                  </svg>
                </span>
                <span className="project-tag accent">Offline · A4 metric</span>
              </div>
              <div className="project-start-copy">
                <strong>Scan a room from video</strong>
                <p className="hint">
                  Record or upload a walkthrough with a flat A4 sheet (210 × 297 mm) to reconstruct walls, openings, and a 3D model.
                </p>
              </div>
              <button
                type="button"
                className="primary project-start-cta"
                onClick={startFromVideo}
              >
                Start from room video
              </button>
            </div>

            <div className="project-start-option">
              <div className="project-start-top">
                <span className="project-start-icon neutral" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="4" y="4" width="16" height="16" rx="2" />
                    <path d="M12 8v8M8 12h8" />
                  </svg>
                </span>
                <span className="project-tag">0.1 mm precision</span>
              </div>
              <div className="project-start-copy">
                <strong>Blank drafting sheet</strong>
                <p className="hint">
                  Draw walls, rooms, faces, and fixtures from scratch on an empty millimetre canvas.
                </p>
              </div>
              <button type="button" onClick={() => create(false)}>
                Create blank
              </button>
            </div>

            <div className="project-start-option">
              <div className="project-start-top">
                <span className="project-start-icon neutral" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="8" y="8" width="12" height="12" rx="2" />
                    <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
                  </svg>
                </span>
                <span className="project-tag">Sample copy</span>
              </div>
              <div className="project-start-copy">
                <strong>Explore Bathroom Concept</strong>
                <p className="hint">
                  Clone the complete shipped bathroom renovation sample with tiling, heating, and trade sheets.
                </p>
              </div>
              <button type="button" onClick={() => create(true)}>
                Duplicate Bathroom Concept
              </button>
            </div>
          </div>
        </section>

        {/* Existing projects */}
        <section className="project-section" aria-labelledby="saved-plans-heading">
          <div className="project-section-head">
            <h2 id="saved-plans-heading">Saved plans ({list.length})</h2>
          </div>
          <div className="project-list">
            {list.map((project) => (
              <div className="project-card" key={project.id}>
                <div className="project-card-info">
                  <div className="project-card-title-row">
                    <strong>{project.model.name}</strong>
                    <span className={`project-tag ${project.id === DEMO_ID ? "sample" : ""}`}>
                      {project.id === DEMO_ID ? "Shipped sample" : "Saved locally"}
                    </span>
                  </div>
                  <small>
                    {project.model.walls.length} walls · {project.notes.length} notes
                  </small>
                  {project.id === DEMO_ID && sampleStatus(project) !== "current" && (
                    <small className="sample-outdated" role="status">
                      A newer version of this sample is available. Reset sample loads it and replaces this copy, including any edits; Export JSON first to keep them.
                    </small>
                  )}
                </div>
                <div className="project-actions">
                  <button type="button" className="primary" onClick={() => setMessage(projects.open(project.id).summary)}>
                    Open
                  </button>
                  <button
                    type="button"
                    onClick={() => download(`${project.model.name.replace(/[^a-z0-9-_]+/gi, "-")}.json`, projects.export(project.id))}
                  >
                    Export JSON
                  </button>
                  {project.id === DEMO_ID && (
                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm("Reset Bathroom Concept to the shipped sample? Its current edits will be lost.")) {
                          setMessage(projects.resetDemo().summary);
                        }
                      }}
                    >
                      Reset sample
                    </button>
                  )}
                  {project.id !== DEMO_ID && (
                    <button
                      type="button"
                      className="danger"
                      onClick={() => {
                        if (window.confirm(`Delete “${project.model.name}” from this browser? This cannot be undone.`)) {
                          setMessage(projects.remove(project.id).summary);
                        }
                      }}
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Import JSON backup */}
        <section className="project-create project-import-card" aria-labelledby="import-plan-heading">
          <div className="project-section-head">
            <h2 id="import-plan-heading">Import backup</h2>
            <span className="hint">Restore a previously exported Reno Layouts JSON file.</span>
          </div>
          <label className="field">
            Import project JSON
            <input type="file" accept=".json,application/json" onChange={onFile} />
          </label>
          {importText !== null && (
            <div className="project-import-confirm">
              <label className="field">
                Name for imported copy
                <input value={importName} onChange={(event) => setImportName(event.target.value)} />
              </label>
              <button
                type="button"
                className="primary"
                onClick={() => setMessage(projects.import(importText, importName).summary)}
              >
                Import as new project
              </button>
            </div>
          )}
        </section>

        {message && <p role="status" className="hint project-status-msg">{message}</p>}
      </div>
    </div>
  );
}
