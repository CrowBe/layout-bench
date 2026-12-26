#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const dirs = ['stage-pack', 'sample-sheets', 'printables', 'print-3d'].map(p => `shots/${p}`);
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); if (i < 0) return undefined; if (!args[i + 1] || args[i + 1].startsWith('--')) throw Error(`${name} needs a path`); return resolve(args[i + 1]); };
const against = option('--against');
let tree = option('--tree') ?? root;
const json = option('--json');
const pngReport = option('--png-report');
const noRegen = args.includes('--no-regen');
// The overview embeds all the stage renders. Reading that PDF from Git exceeds
// execFileSync's default 1 MiB output limit even when the working copy matches.
const git = (...a) => execFileSync('git', a, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
const sha = git('rev-parse', 'HEAD').toString().trim();
const diffs = [];
const informational_png = [];
const tmp = mkdtempSync(join(tmpdir(), 'verify-outputs-'));
const walk = (base, dir) => {
  const path = join(base, dir);
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(base, `${dir}/${e.name}`) : e.isFile() ? [`${dir}/${e.name}`] : []);
};
const norm = s => s.replace(/\r\n?/g, '\n');
const tokens = s => norm(s).match(/<[^>]*>|[^<]+/g) ?? [];
const excerpt = (s, start = 0) => s === undefined ? '(missing)' : JSON.stringify((start ? '…' : '') + s.slice(start, start + 300) + (s.length > start + 300 ? '…' : ''));
const excerpts = (a, b) => {
  let i = 0; while (i < (a?.length ?? 0) && i < (b?.length ?? 0) && a[i] === b[i]) i++;
  const start = Math.max(0, i - 100);
  return `baseline ${excerpt(a, start)}; generated ${excerpt(b, start)}`;
};
function textDiff(a, b) {
  const x = tokens(a), y = tokens(b);
  let i = 0; while (i < x.length && x[i] === y[i]) i++;
  return `element/text: ${excerpts(x[i], y[i])}`;
}
function pdfText(buf, name) {
  const path = join(tmp, name); writeFileSync(path, buf);
  let text;
  try { text = execFileSync('pdftotext', ['-layout', path, '-']).toString(); }
  catch (error) { if (error.code === 'ENOENT') throw Error('pdftotext not found: install poppler-utils'); throw error; }
  return text.replace(/\r\n?/g, '\n').split('\f').map(p => p.split('\n').map(l => l.replace(/[ \t]+$/g, '')));
}
function pdfDiff(a, b) {
  const x = pdfText(a, 'baseline.pdf'), y = pdfText(b, 'generated.pdf');
  if (x.flat().every(line => !line.trim()) && y.flat().every(line => !line.trim())) throw Error('PDF text empty on both sides; cannot compare');
  for (let p = 0; p < Math.max(x.length, y.length); p++) {
    const u = x[p] ?? [], v = y[p] ?? [];
    for (let l = 0; l < Math.max(u.length, v.length); l++) if (u[l] !== v[l]) return `page ${p + 1}, line ${l + 1}: ${excerpts(u[l], v[l])}`;
  }
}
function archiveDiff(a, b) {
  const paths = [join(tmp, 'a.3mf'), join(tmp, 'b.3mf')];
  writeFileSync(paths[0], a); writeFileSync(paths[1], b);
  const result = spawnSync('python3', ['-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as a, zipfile.ZipFile(sys.argv[2]) as b:
    left, right = sorted(a.namelist()), sorted(b.namelist())
    if left != right or len(set(left)) != len(left):
        print("3MF member list differs or contains duplicates")
    else:
        for name in left:
            if a.read(name) != b.read(name):
                print("3MF member differs: " + name)
                break
`, ...paths], { encoding: 'utf8' });
  if (result.status !== 0) throw Error(`Cannot inspect 3MF: ${result.stderr || result.error?.message}`);
  return result.stdout.trim() || undefined;
}
try {
  if (!noRegen) {
    if (tree !== root) throw Error('--tree requires --no-regen');
    const date = s => s.match(/20\d{2}-[01]\d-[0-3]\d/)?.[0];
    const stageDir = join(root, 'shots/stage-pack');
    const first = readdirSync(stageDir).sort().find(n => n.startsWith('01-'));
    const stageDate = date(readFileSync(join(stageDir, first, 'plan.svg'), 'utf8'));
    const printDate = date(readFileSync(join(root, 'shots/printables/README.md'), 'utf8')) ?? stageDate;
    if (!stageDate || !printDate) throw Error('Could not find committed output dates');
    tree = join(tmp, 'repo');
    const excluded = new Set(['.git', 'node_modules', ...dirs].map(p => join(root, p)));
    cpSync(root, tree, { recursive: true, filter: source => !excluded.has(source) });
    symlinkSync(join(root, 'node_modules'), join(tree, 'node_modules'), 'dir');
    for (const script of ['stage-pack', 'sample-sheets', 'printables', 'print-3d']) {
      const run = spawnSync('npm', ['run', script], { cwd: tree, env: { ...process.env, STAGE_PACK_DATE: stageDate, PRINT_DATE: printDate }, stdio: 'inherit' });
      if (run.status !== 0) throw Error(`${script} failed (${run.status ?? run.error?.message})`);
    }
  }
  const current = dirs.flatMap(d => walk(tree, d));
  const baseline = against ? dirs.flatMap(d => walk(against, d)) : git('ls-tree', '-r', '--name-only', 'HEAD', '--', ...dirs).toString().trim().split('\n').filter(Boolean);
  const baseSet = new Set(baseline), currentSet = new Set(current);
  for (const path of [...new Set([...baseline, ...current])].sort()) {
    const ext = extname(path).toLowerCase();
    if (ext === '.png' || ext === '.gif') { informational_png.push(path); continue; }
    if (!baseSet.has(path) || !currentSet.has(path)) { diffs.push(`${path}: ${baseSet.has(path) ? 'missing generated file' : 'no baseline file'}`); continue; }
    const a = against ? readFileSync(join(against, path)) : git('show', `HEAD:${path}`);
    const b = readFileSync(join(tree, path));
    if (a.equals(b)) continue;
    let detail;
    if (['.svg', '.html', '.md'].includes(ext)) { if (norm(a.toString()) !== norm(b.toString())) detail = textDiff(a.toString(), b.toString()); }
    else if (ext === '.pdf') detail = pdfDiff(a, b);
    else if (ext === '.3mf') detail = archiveDiff(a, b);
    else detail = 'file contents differ';
    if (detail) diffs.push(`${path}: ${detail}`);
  }
} catch (error) { diffs.push(`Verification error: ${error.message}`); }
finally { rmSync(tmp, { recursive: true, force: true }); }
const verdict = diffs.length ? 'FAIL' : 'PASS';
console.log(`Informational images (${informational_png.length}; not compared):\n${informational_png.join('\n')}`);
if (diffs.length) console.log(`Differences:\n${diffs.join('\n')}`);
console.log(`VERDICT: ${verdict}`);
if (pngReport) { mkdirSync(pngReport, { recursive: true }); writeFileSync(join(pngReport, 'images.txt'), informational_png.join('\n') + '\n'); }
if (json) { mkdirSync(dirname(json), { recursive: true }); writeFileSync(json, JSON.stringify({ sha, verdict, diffs, informational_png, generated_at: new Date().toISOString() }, null, 2) + '\n'); }
process.exitCode = verdict === 'PASS' ? 0 : 1;
