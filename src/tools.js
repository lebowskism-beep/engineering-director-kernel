// Allowlisted deterministic tools. Models propose; the kernel disposes.
// Every path is confined to the workspace root; every command is allowlisted.
import { readFileSync, writeFileSync, readdirSync, lstatSync, realpathSync, statSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { resolve, relative, join, dirname, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { KernelError } from './kernel.js';

function isAbsolutePath(value) { return value.startsWith('/') || /^[A-Za-z]:[\\\\/]/.test(value); }

export class Tools {
  constructor(root, { maxDiffBytes = 20_000, testCommand = ['npm', ['test']] } = {}) {
    this.root = realpathSync(resolve(root));
    if (!statSync(this.root).isDirectory()) throw new KernelError('workspace_root', 'Workspace root must be a directory');
    this.maxDiffBytes = maxDiffBytes; this.testCommand = testCommand;
    this.changes = new Map(); // path -> before-content (null = file did not exist), first touch wins
  }
  #safe(path) {
    const abs = resolve(this.root, path);
    const rel = relative(this.root, abs);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolutePath(rel))
      throw new KernelError('path_escape', `Path escapes workspace: ${path}`);
    let cursor = this.root;
    for (const segment of rel.split(sep).filter(Boolean)) {
      cursor = join(cursor, segment);
      try {
        if (lstatSync(cursor).isSymbolicLink())
          throw new KernelError('symlink_path', `Symbolic links are not allowed in workspace paths: ${path}`);
      } catch (error) {
        if (error?.code === 'ENOENT') break;
        throw error;
      }
    }
    return abs;
  }
  readFile(path) { return readFileSync(this.#safe(path), 'utf8'); }
  listFiles(dir = '.') {
    const out = [];
    const walk = (d) => { for (const e of readdirSync(d)) { if (e === 'node_modules' || e === '.git' || e.endsWith('.db')) continue; const p = join(d, e); const info = lstatSync(p); if (info.isSymbolicLink()) throw new KernelError('symlink_path', `Symbolic links are not allowed in workspace paths: ${relative(this.root, p)}`); if (info.isDirectory()) walk(p); else if (info.isFile()) out.push(relative(this.root, p)); } };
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
    const abs = this.#safe(path);
    const existed = existsSync(abs);
    const before = existed ? readFileSync(abs, 'utf8') : null;
    if (!existed && find !== '') throw new KernelError('patch_anchor', `Anchor found 0 times in ${path} (file does not exist; use find:"" to create)`);
    if (existed) {
      const count = find === '' ? 0 : before.split(find).length - 1;
      if (count !== 1) throw new KernelError('patch_anchor', `Anchor found ${count} times in ${path}, expected exactly 1`);
    }
    if (!this.changes.has(path)) this.changes.set(path, before);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, existed ? before.replace(find, replace) : replace);
    return { path, created: !existed, bytesChanged: Buffer.byteLength(replace) - Buffer.byteLength(find) };
  }
  /** Files this Tools instance changed/created, with before-content. */
  changesList() { return [...this.changes].map(([path, before]) => ({ path, before })); }
  /** Restore exactly the given changes: before=null deletes a created file,
   *  otherwise before-content is written back. Idempotent. */
  rollback(changes = this.changesList()) {
    const restored = [], removed = [];
    for (const { path, before } of changes) {
      const abs = this.#safe(path);
      if (before === null) { if (existsSync(abs)) unlinkSync(abs); removed.push(path); }
      else { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, before); restored.push(path); }
    }
    return { restored, removed };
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
