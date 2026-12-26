/** Paper-space helpers shared by the A3 plan and elevation renderers. */
import type { PlanModel, Wall } from "../model/types";
import type { Pt } from "../model/geometry";

export const PAPER = { w: 420, h: 297 }; // A3 landscape, mm
/** Use the same wall key on the plan, notes and elevations, even when earlier
 * walls are hidden. Keep authored names and retain the actual ids in the SVG. */
export function wallName(model: PlanModel, wall: Wall) {
  return /^wall_[a-z0-9]{8,}_[a-z0-9]+$/.test(wall.id)
    ? `W${model.walls.findIndex(w => w.id === wall.id) + 1}`
    : wall.id.replace(/^wall_/, "");
}

/** Status tags printed after every value; the legend spells them out. */
export const TAGS: Record<string, string> = {
  "site-confirmed": "SC", measured: "M", published: "PUB", proposed: "P", estimated: "E",
  derived: "DER", modelled: "MOD", entered: "ENT", defaulted: "DEF", named: "NAM", unknown: "?",
};
export const tag = (status: string | undefined) => TAGS[status ?? "unknown"] ?? "?";

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const f1 = (n: number) => (Math.round(n * 100) / 100).toString();
export const mm = (m: number) => {
  const v = Math.round(m * 10000) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
};

export const ink = "#193349";
export const accent = "#116864";
export const halo = 'paint-order="stroke" stroke="#fff" stroke-width="0.9" stroke-linejoin="round"';
export const pointColour = (service: string) => service === "waste" ? "#844717" : service === "water" ? "#1164ab" : "#b32636";

// Deterministic in Chromium and the Node output generators. Allow room for wider glyphs
// instead of wrapping every row at a fixed character count.
function width(s: string, size: number) {
  let em = 0;
  for (const ch of s) {
    if (" ilIjtfr:.,'|()·".includes(ch)) em += 0.32;
    else if ("MWmw@%".includes(ch)) em += 0.93;
    else if (/[A-Z]/.test(ch)) em += 0.71;
    else if (ch.charCodeAt(0) > 0x2fff) em += 1;
    else em += 0.57;
  }
  return em * size;
}

export function wrap(s: string, size: number, max: number) {
  const lines: string[] = [];
  let line = "";
  for (const word of s.trim().split(/\s+/)) {
    if (line && width(line + " " + word, size) > max) {
      lines.push(line);
      line = "";
    }
    line = line ? line + " " + word : word;
  }
  if (line) lines.push(line);
  return lines;
}

export function lettering(parts: string[]) {
  return (x: number, y: number, s: string, size = 2.4, extra = "", max?: number) => {
    const fit = max && max > 0 && width(s, size) > max ? ` textLength="${f1(max)}" lengthAdjust="spacingAndGlyphs"` : "";
    parts.push(`<text x="${f1(x)}" y="${f1(y)}" font-size="${size}"${fit} ${extra}>${esc(s)}</text>`);
  };
}

type Panel = { x: number; w: number };
export const planPanel = { x: 266, w: 146 };
export const elevationPanel = { x: 280, w: 132 };

/** Keep the drawing title and scale in the strips used by the A4 splitter. */
export function frame(parts: string[], panel: Panel, label: string, title: string, scale: number, caption: string) {
  const text = lettering(parts);
  const right = panel.x - 6;
  parts.push(`<rect x="5" y="5" width="410" height="287" fill="none" stroke="${ink}" stroke-width="0.45"/>`,
    `<rect x="10" y="10" width="${right - 10}" height="277" fill="none" stroke="#99acb6" stroke-width="0.2"/>`,
    '<g data-role="drawing-title">',
    `<rect x="10" y="10" width="${right - 10}" height="11" fill="#eaf1f3"/>`,
    `<rect x="10" y="10" width="31" height="11" fill="${ink}"/>`);
  text(25.5, 16.8, label, 3.3, 'fill="#fff" text-anchor="middle" font-weight="bold"', 28);
  text(45, 17.1, title, 4.3, `font-weight="bold" fill="${ink}"`, right - 75);
  text(right - 4, 16.8, `1:${scale}`, 3.6, `text-anchor="end" font-weight="bold" fill="${accent}"`);

  parts.push("</g>");

  const k = 1000 / scale;
  parts.push(`<line x1="10" x2="${right}" y1="269" y2="269" stroke="#99acb6" stroke-width="0.2"/>`);
  for (let i = 0; i < 2; i++) parts.push(`<rect x="${f1(17 + i * k / 2)}" y="278" width="${f1(k / 2)}" height="2" fill="${i ? "#fff" : ink}" stroke="${ink}" stroke-width="0.25"/>`);
  text(17, 276.5, "0", 2.5, 'text-anchor="middle"');
  text(17 + k, 276.5, "1 m", 2.5, 'text-anchor="middle"');
  text(26 + k, 279.2, `Scale 1:${scale} at A3. ${caption} Dimensions in mm.`, 2.75, `fill="${ink}"`, right - k - 30);
}

/** The title block stays pinned below the notes, including on a crowded preview. */
export function titleBlock(parts: string[], panel: Panel, model: PlanModel, title: string, issue: string, note?: string) {
  const text = lettering(parts);
  const tb = model.sheetSet?.titleBlock ?? {};
  const { x, w } = panel;
  parts.push(`<rect x="${x - 2}" y="238" width="${w}" height="49" fill="none" stroke="${ink}" stroke-width="0.35"/>`,
    `<rect x="${x - 2}" y="238" width="${w}" height="9" fill="${ink}"/>`);
  text(x + 1, 244, `Project: ${tb.project?.trim() || "?"}`, 3.3, 'font-weight="bold" fill="#fff"', w - 6);
  const row = (y: number, s: string, size = 2.5, extra = "") => text(x + 1, y, s, size, extra, w - 6);
  row(252, title, 2.85, `font-weight="bold" fill="${ink}"`);
  row(257, issue, 2.7, `font-weight="bold" fill="${accent}"`);
  row(262.5, `Site / room: ${tb.site?.trim() || "?"}`);
  row(267.5, `Prepared by: ${tb.preparedBy?.trim() || "?"} · Plan: ${model.name}`);
  if (note) wrap(`Note: ${note}`, 2.2, w - 6).forEach((s, i, lines) => row(272 + i * Math.min(3.2, 7 / lines.length), s, Math.min(2.2, 6 / lines.length)));
  parts.push(`<rect x="${x - 2}" y="279" width="${w}" height="8" fill="#952339"/>`);
  text(x - 2 + w / 2, 283.9, "PROPOSED · FOR TRADE REVIEW · NOT AS-BUILT · NOT A COMPLIANCE CERTIFICATE", 2.45, 'text-anchor="middle" fill="#fff" font-weight="bold"', w - 6);
}

export function notes(parts: string[], panel: Panel, overflow: string) {
  const text = lettering(parts);
  const { x, w } = panel;
  let y = 10;
  let full = false;
  const fits = (h: number) => {
    if (full) return false;
    if (y + h <= 232) return true;
    text(x, 235, overflow, 2.2, 'fill="#465867"');
    full = true;
    return false;
  };
  const heading = (s: string) => {
    if (!fits(11)) return;
    const warning = /^(Unresolved|Blocking|STOPGAP|Issued past|Exported past)/.test(s);
    const colour = warning ? "#813d0d" : ink;
    parts.push(`<rect x="${x - 2}" y="${f1(y)}" width="${w}" height="6" fill="${warning ? "#fff1dc" : "#eaf1f3"}"/>`,
      `<rect x="${x - 2}" y="${f1(y)}" width="1" height="6" fill="${warning ? colour : accent}"/>`);
    text(x + 1, y + 4.1, s, 3.05, `font-weight="bold" fill="${colour}"`, w - 6);
    y += 7;
  };
  const row = (s: string, size = 2.35, extra = "") => {
    const lines = wrap(s, size, w - 7);
    if (!fits(lines.length * (size + 0.85))) return;
    for (const [i, l] of lines.entries()) {
      text(x + (i ? 3 : 0), y + size, l, size, extra, w - 7);
      y += size + 0.85;
    }
  };
  return { heading, row, gap: () => { y += 2; } };
}

/** Place labels after the geometry, including overlapping fittings. Only the text moves.
 * A short leader identifies the original point when a label cannot sit on it. */
export function annotations(parts: string[], panel: Panel) {
  const leaders: string[] = [], labels: string[] = [];
  const text = lettering(labels);
  const bounds = { left: 14, right: panel.x - 10, top: 23, bottom: 266 };
  const occupied: { x: number; y: number; w: number; h: number; roomOnly: boolean }[] = [];
  const reserve = (p: Pt, w: number, h: number, roomOnly = false) => occupied.push({ ...p, w, h, roomOnly });
  function place(p: Pt, lines: string[], colour: string, size = 2.6, extra = "", preference: "centre" | "side" | "above" | "room" = "side") {
    const step = size + 0.9;
    const w = Math.min(72, Math.max(...lines.map((s) => width(s, size))) * 1.08) + 2;
    const h = step * lines.length + 0.6;
    const clear = ({ x, y }: Pt) =>
      x - w / 2 >= bounds.left && x + w / 2 <= bounds.right && y - h / 2 >= bounds.top && y + h / 2 <= bounds.bottom &&
      !occupied.some((b) => (!b.roomOnly || preference === "room") && Math.abs(x - b.x) * 2 < b.w + w && Math.abs(y - b.y) * 2 < b.h + h);
    const find = () => {
      if ((preference === "centre" || preference === "room") && clear(p)) return p;
      const sign = p.x < (bounds.left + bounds.right) / 2 ? 1 : -1;
      for (let r = 2; r <= 120; r += 2) {
        const dx = sign * (preference === "room" ? r : w / 2 + r), dy = h / 2 + r;
        const choices = preference === "above" || preference === "centre"
          ? [[0, -dy], [dx, -dy], [-dx, -dy], [0, dy], [dx, dy], [-dx, dy]]
          : [[dx, 0], [-dx, 0], [0, -dy], [0, dy], [dx, -dy], [-dx, -dy], [dx, dy], [-dx, dy]];
        for (const [sx, sy] of choices) {
          const pt = { x: p.x + sx, y: p.y + sy };
          if (clear(pt)) return pt;
        }
      }
      return p;
    };
    const c = find();
    reserve(c, w, h);
    if (c !== p && preference !== "room") {
      const dx = p.x - c.x, dy = p.y - c.y;
      const t = Math.min(w / (2 * Math.abs(dx)), h / (2 * Math.abs(dy)));
      leaders.push(`<line x1="${f1(p.x)}" y1="${f1(p.y)}" x2="${f1(c.x + dx * t)}" y2="${f1(c.y + dy * t)}" stroke="${colour}" stroke-width="0.23"/>`);
    }
    lines.forEach((s, i) => {
      const y = c.y + (i - (lines.length - 1) / 2) * step + size * 0.34;
      text(c.x, y, s, i ? 2.3 : size, `text-anchor="middle" fill="${colour}" ${halo} ${i ? "" : 'font-weight="bold"'} ${extra}`, w - 2);
    });
  }
  return { place, reserve, finish: () => parts.push(...leaders, ...labels) };
}
