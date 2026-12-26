import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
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
  it('reads multi-megabyte outputs from the Git baseline used by CI', () => {
    const script = 'scripts/verify-outputs.mjs';
    put(base, script, readFileSync(resolve(script)));
    const file = 'shots/printables/overview.pdf';
    pair(file, Buffer.alloc(3 * 1024 * 1024, 42));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: base });
    git('init', '-q');
    git('add', file);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Baseline', '--no-gpg-sign');
    const r = spawnSync(process.execPath, [join(base, script), '--no-regen', '--tree', tree], { encoding: 'utf8' });
    expect(r.status, r.stdout).toBe(0);
  });
  it('reports an SVG element change', () => { pair(path, '<svg><rect x="1"/></svg>', '<svg><rect x="2"/></svg>'); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toContain('<rect x='); expect(r.stdout).toContain(path); });
  it('detects meaningful whitespace between tags', () => { pair(path, '<text><tspan>W 1810</tspan> <tspan>?</tspan></text>', '<text><tspan>W 1810</tspan><tspan>?</tspan></text>'); expect(compare().status).toBe(1); });
  it('ignores line ending differences', () => { pair(path, '<svg>\r\n<text>1810 ?</text>\r</svg>', '<svg>\n<text>1810 ?</text>\n</svg>'); expect(compare().status).toBe(0); });
  it('reports a stale output when regeneration does not write it', () => {
    const stale = 'shots/stage-pack/01-post-demolition/plan.svg';
    put(base, stale, readFileSync(resolve(stale)));
    const bin = join(temp, 'bin'); mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const r = spawnSync(process.execPath, [resolve('scripts/verify-outputs.mjs'), '--against', base], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.status).toBe(1); expect(r.stdout).toContain(`${stale}: missing generated file`);
  });
  it('detects PDF text changes with a page and line', async () => { pair('shots/printables/test.pdf', await pdf('Height 1810'), await pdf('Height 1800')); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toMatch(/test.pdf: page 1, line/); expect(r.stdout).toContain('1810'); });
  it('fails when different PDFs both extract to empty text', async () => { const a = await PDFDocument.create(); a.addPage([100, 100]); const b = await PDFDocument.create(); b.addPage([200, 200]); pair('shots/printables/test.pdf', await a.save(), await b.save()); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toContain('PDF text empty on both sides; cannot compare'); });
  it('lists images without comparing them', () => { pair('shots/stage-pack/test.png', 'old', 'new'); const r = compare(); expect(r.status).toBe(0); expect(r.stdout).toContain('shots/stage-pack/test.png'); });
  it.each([['1810 ?', '1810'], ['?', '0']])('detects unknown value change %s to %s', (a, b) => { pair(path, `<svg><text>${a}</text></svg>`, `<svg><text>${b}</text></svg>`); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toContain(a); });
  it('detects missing and new files', () => { put(base, path, '<svg/>'); put(tree, 'shots/stage-pack/new.svg', '<svg/>'); const r = compare(); expect(r.status).toBe(1); expect(r.stdout).toContain('missing generated file'); expect(r.stdout).toContain('no baseline file'); });
});
