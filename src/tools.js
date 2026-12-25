// Allowlisted deterministic tools. Models propose; the kernel disposes.
// Every path is confined to the workspace root; every command is allowlisted.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { execFile } from 'node:child_process';
import { KernelError } from './kernel.js';

export class Tools {
  constructor(root, { maxDiffBytes = 20_000, testCommand = ['npm', ['test']] } = {}) {
    this.root = resolve(root); this.maxDiffBytes = maxDiffBytes; this.testCommand = testCommand;
  }
  #safe(path) {
    const abs = resolve(this.root, path);
    if (relative(this.root, abs).startsWith('..')) throw new KernelError('path_escape', `Path escapes workspace: ${path}`);
    return abs;
  }
  readFile(path) { return readFileSync(this.#safe(path), 'utf8'); }
  listFiles(dir = '.') {
    const out = [];
    const walk = (d) => { for (const e of readdirSync(d)) { if (e === 'node_modules' || e === '.git' || e.endsWith('.db')) continue; const p = join(d, e); statSync(p).isDirectory() ? walk(p) : out.push(relative(this.root, p)); } };
    walk(this.#safe(dir)); return out.sort();
  }
  search(pattern) {
    const hits = [];
    for (const f of this.listFiles()) {
      const lines = this.readFile(f).split('\n');
      lines.forEach((l, i) => { if (l.includes(pattern)) hits.push({ file: f, line: i + 1, text: l.trim() }); });
    }
    return hits;
  }
  /** Exact-replace patch. Fails loudly if the anchor is missing or ambiguous. */
  applyPatch(path, find, replace) {
    if (Buffer.byteLength(replace) > this.maxDiffBytes) throw new KernelError('diff_too_large', 'Patch exceeds diff budget');
    const abs = this.#safe(path); const before = readFileSync(abs, 'utf8');
    const count = before.split(find).length - 1;
    if (count !== 1) throw new KernelError('patch_anchor', `Anchor found ${count} times in ${path}, expected exactly 1`);
    writeFileSync(abs, before.replace(find, replace));
    return { path, bytesChanged: Buffer.byteLength(replace) - Buffer.byteLength(find) };
  }
  runTests() {
    const [cmd, args] = this.testCommand;
    return new Promise((res) => {
      // Strip NODE_TEST_CONTEXT: inherited from a parent test runner it
      // makes the child's tests silently not run (false-green verification).
      const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
      execFile(cmd, args, { cwd: this.root, timeout: 60_000, env }, (err, stdout, stderr) => {
        res({ ok: !err, exitCode: err?.code ?? 0, stdout: String(stdout).slice(-4000), stderr: String(stderr).slice(-2000) });
      });
    });
  }
}
