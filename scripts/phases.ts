/** Construction order shared by the trade sheets, renders and printable overview. */
import type { Stopgap } from "../src/sheets/stageView";

export interface Phase {
  /** folder name; its number orders the pack */
  slug: string;
  label: string;
  /** what the phase is, in the owner's construction order */
  summary: string;
  /** layer and element ids from list_diagram_content */
  visible: string[];
  /**
   * Set where the sample lacks a layer this stage is about: the view shows the nearest recorded
   * content dashed and prints each missing layer as not recorded. A flag on the phase, checked
   * against the model, never read from note text.
   */
  stopgap?: Stopgap;
  /** one-page heating-cable rows instead of one row per route point and level sample */
  compact?: boolean;
}

/** Service points the sample records only for some fittings; the rest are named in the summaries. */
const SERVICES = ["services-waste", "services-water", "services-power"] as const;
const SERVICES_STILL_OPEN =
  "Not recorded yet, so not drawn: the vanity's waste and water (moving about 300 mm right; present positions not measured), the moved GPO, the towel rails' concealed 12 V leads, the bath set's separate hot and cold inlets (not on the set drawing), and the bath waste below the bath. Pipe and cable runs are never drawn.";

/**
 * The phases, in the sample's construction order (see its "Construction order" note). Add the next
 * phase here; the generator, previews and README follow.
 */
export const PHASES: Phase[] = [
  {
    slug: "01-post-demolition",
    label: "1. Post-demolition: frame and slab",
    summary:
      "Walls stripped to the timber frame and the floor taken back to the concrete slab, about 120 mm below the current tile (estimated; confirm after demolition). The door and window openings stay as openings in the frame.",
    visible: ["walls", "wall-frame", "rooms", "doors", "windows", "floor-substrate"],
  },
  {
    slug: "02-frame-board",
    label: "2. Frame prep: board lined to the frame",
    summary:
      "The 6 mm Villaboard lined to the frame wall by wall. Board thickness and the frame positions are as recorded; where either is unknown the drawing prints '?'.",
    visible: ["walls", "wall-frame", "wall-board", "rooms", "doors", "windows", "floor-substrate"],
  },
  {
    slug: "03-rough-in",
    label: "3. Rough-in: drains and service points",
    summary:
      `Plumbing and electrical rough-in on the frame: the two floor drains and the service points recorded for the fittings, set out from their walls' finished faces. The toilet's waste, cold water and SpaLet power are from the American Standard install sheet; the shower inlet and the two mixer bodies follow the owner's proposed heights. ${SERVICES_STILL_OPEN}`,
    visible: ["walls", "wall-frame", "rooms", "doors", "windows", "floor-substrate", "drainage-wastes", ...SERVICES],
  },
  {
    slug: "04-waterproofing",
    label: "4. Waterproofing: floor membrane only (stopgap)",
    summary:
      "Stopgap view. The sample records the floor membrane but no wall waterproofing, so this shows the floor membrane (dashed level) over the substrate and prints the wall membrane as not recorded.",
    visible: ["walls", "wall-frame", "wall-board", "rooms", "doors", "windows", "floor-substrate", "floor-waterproofing", "drainage-wastes"],
    stopgap: { dashed: ["floor-waterproofing"], notRecorded: [{ layer: "wall-waterproofing", label: "Wall waterproofing membrane" }] },
  },
  {
    slug: "05-heating-cable",
    label: "5. Heating cable on the membrane",
    summary:
      "The proposed in-screed heating cable route, laid by the owner and tested by the electrician before the screed. The specification sheet is the compact one-page form: route points and cable levels on one row each. Proposed, pending manufacturer and electrician review.",
    visible: ["walls", "wall-board", "rooms", "doors", "windows", "floor-substrate", "floor-waterproofing", "floor-heating-cable", "drainage-wastes"],
    compact: true,
  },
  {
    slug: "06-screed-falls",
    label: "6. Screed and falls",
    summary:
      "The tiler's own screed (cable inside) and the floor falls to the two drains. The heating cable is inside the screed and is not drawn here.",
    visible: ["walls", "wall-board", "rooms", "doors", "windows", "floor-substrate", "floor-waterproofing", "floor-screed", "drainage-wastes", "drainage-planes"],
  },
  {
    slug: "07-adhesive",
    label: "7. Tile adhesive, floor and walls",
    summary: "Tile adhesive on the screed and on the wall board, ahead of the tiles.",
    visible: ["walls", "wall-board", "wall-adhesive", "rooms", "doors", "windows", "floor-substrate", "floor-screed", "floor-adhesive", "drainage-wastes", "drainage-planes"],
  },
  {
    slug: "08-tiles",
    label: "8. Tiles laid, floor and walls",
    summary: "Floor and wall tiles on the adhesive, with the proposed wall tile set-out and the finished floor falls.",
    visible: ["walls", "wall-board", "wall-adhesive", "wall-tile", "rooms", "doors", "windows", "floor-substrate", "floor-screed", "floor-adhesive", "floor-tile", "drainage-wastes", "drainage-planes"],
  },
  {
    slug: "09-fit-out",
    label: "9. Fit-out: fixtures and their service points",
    summary:
      `The bath, reused vanity and toilet, the screen, the wall fittings and the shaving cabinet last, on the tiled room. Wall fittings are set out from the wall's finished face (centreline along it, bottom above the floor), each with its own status. ${SERVICES_STILL_OPEN}`,
    visible: ["walls", "wall-tile", "rooms", "doors", "windows", "floor-substrate", "floor-tile", "drainage-wastes", "fixtures", ...SERVICES],
  },
];
