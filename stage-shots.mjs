/** Render the same phase definitions as the trade drawings. The orbit camera lowers
 * near walls for the cutaway, so no stage ids need removing. Snapshot PNG captures
 * the rendered view without the editor controls. Run with the studio dev server up. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch } from "./tests/browser.mjs";
import { PHASES } from "./scripts/phases.ts";

const out = process.env.OUT ?? "shots/renovation-3d";
mkdirSync(out, { recursive: true });
const browser = await launch();
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(60_000);
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  await page.goto(process.env.ALZA_BASE_URL ?? "http://localhost:5199/");
  const sample = page.locator(".project-card").filter({ hasText: "Shipped sample" });
  await sample.getByRole("button", { name: "Open" }).click();
  const state = () => page.evaluate(() => {
    const { model, undoStack } = window.__alza.store.getState();
    if (model.name !== "Bathroom Concept") throw new Error(`Unexpected project ${model.name}`);
    return JSON.stringify([model, undoStack.length]);
  });
  const before = await state();
  const button = name => page.getByRole("button", { name, exact: typeof name === "string" });
  const shot = async name => {
    const [file] = await Promise.all([page.waitForEvent("download"), button("Snapshot PNG").click()]);
    await file.saveAs(join(out, name + ".png"));
  };
  await button(/Build 3D/).click();
  await page.locator(".scene3d canvas").waitFor();
  for (const mode of ["Orbit", "Top", "Walk"]) {
    await button(mode).click();
    await shot("finished-" + mode.toLowerCase());
  }
  await button("Orbit").click();
  for (const { slug, label, visible } of PHASES) {
    const result = await page.evaluate(input => window.__alza.runTool("set_diagram_view", input), { label, visible });
    if (!result.ok) throw new Error(`${label}: ${result.summary}`);
    await page.locator(".stage-toggle").getByText(label, { exact: true }).waitFor();
    await shot(slug);
  }
  if (await state() !== before) throw new Error("Rendering changed the sample model or undo depth");
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(`Wrote ${PHASES.length} stages and three camera views to ${out}`);
} finally {
  await browser.close();
}
