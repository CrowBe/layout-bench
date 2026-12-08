import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const temp = mkdtempSync(join(tmpdir(), 'output-test-'));
const base = join(temp, 'base');
const tree = join(temp, 'tree');
const path = 'shots/stage-pack/01-test/plan.svg';
const put = (root: string, file: string, data: string | Uint8Array) => {
  const target = join(root, file); mkdirSync(resolve(target, '..'), { recursive: true }); writeFileSync(target, data);
};
const compare = () => spawnSync(process.execPath, [resolve('scripts/verify-outputs.mjs'), '--no-regen', '--against', base, '--tree', tree], { encoding: 'utf8' });
const pair = (file: string, a: string | Uint8Array, b: string | Uint8Array = a) => { put(base, file, a); put(tree, file, b); };
const pdf = async (text: string) => { const doc = await PDFDocument.create(); const page = doc.addPage(); page.drawText(text, { font: await doc.embedFont(StandardFonts.Helvetica) }); return doc.save(); };
afterEach(() => { rmSync(base, { recursive: true, force: true }); rmSync(tree, { recursive: true, force: true }); });
describe('saved output comparison', () => {
  it('passes identical trees', () => { pair(path, '<svg><text>1810 ?</text></svg>'); expect(compare().status).toBe(0); });
  it('reports an SVG element change', () => { pair(path, '<svg><rect x="1"/></svg>', '<svg><rect x="2"/></svg>'); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toContain('<rect x='); expect(r.stdout).toContain(path); });
  it('ignores whitespace between tags', () => { pair(path, '<svg>\n <rect/>\n</svg>', '<svg><rect/></svg>'); expect(compare().status).toBe(0); });
  it('detects PDF text changes with a page and line', async () => { pair('shots/printables/test.pdf', await pdf('Height 1810'), await pdf('Height 1800')); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toMatch(/test.pdf: page 1, line/); expect(r.stdout).toContain('1810'); });
  it('fails when different PDFs both extract to empty text', async () => { const a = await PDFDocument.create(); a.addPage([100, 100]); const b = await PDFDocument.create(); b.addPage([200, 200]); pair('shots/printables/test.pdf', await a.save(), await b.save()); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toContain('PDF text empty on both sides; cannot compare'); });
  it('lists images without comparing them', () => { pair('shots/stage-pack/test.png', 'old', 'new'); const r = compare(); expect(r.status).toBe(0); expect(r.stdout).toContain('shots/stage-pack/test.png'); });
  it.each([['1810 ?', '1810'], ['?', '0']])('detects unknown value change %s to %s', (a, b) => { pair(path, `<svg><text>${a}</text></svg>`, `<svg><text>${b}</text></svg>`); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toContain(a); });
  it('detects missing and new files', () => { put(base, path, '<svg/>'); put(tree, 'shots/stage-pack/new.svg', '<svg/>'); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toContain('missing generated file'); expect(r.stdout).toContain('no baseline file'); });
});
