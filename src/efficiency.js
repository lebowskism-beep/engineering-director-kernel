// Efficiency layer: fewer failed runs, fewer burned calls. Deterministic
// context/dedupe/trimming so the model spends its calls deciding, not
// exploring, re-reading, or re-reading its own history at full length.

const STOP = new Set('the and for with that this from into must should existing pass tests test file files code make add fix using use when then than are not you your'.split(' '));

/** Compact repo map for the FIRST prompt: file tree + test command +
 *  goal-relevant snippets, hard-capped. Kills exploration calls and
 *  hallucinated imports (the model sees real paths up front). */
export function repoMap(tools, goal, { cap = 4000 } = {}) {
  let files = [];
  try { files = tools.listFiles(); } catch { /* empty workspace */ }
  let testCmd = tools.testCommand ? tools.testCommand.flat().join(' ') : 'npm test';
  try {
    const pkg = JSON.parse(tools.readFile('package.json'));
    if (pkg.scripts?.test) testCmd = `npm test (${pkg.scripts.test})`;
  } catch { /* no package.json */ }
  const tree = files.slice(0, 60).join('\n') +
    (files.length > 60 ? `\n…+${files.length - 60} more files` : '');
  // Goal keywords + explicit paths named in the goal.
  const words = [...new Set(String(goal).toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? [])]
    .filter(w => !STOP.has(w)).slice(0, 8);
  const named = files.filter(f => String(goal).includes(f));
  const snippets = [];
  for (const f of named.slice(0, 2)) {
    try { snippets.push(`--- ${f} ---\n${trimText(tools.readFile(f), 1200)}`); } catch { /* skip */ }
  }
  const seen = new Set(named);
  for (const w of words) {
    let hits = 0;
    for (const f of files.slice(0, 200)) {
      if (hits >= 3 || seen.has(f) && snippets.length > 4) continue;
      let lines;
      try { const c = tools.readFile(f); if (c.length > 100_000) continue; lines = c.split('\n'); }
      catch { continue; }
      for (let i = 0; i < lines.length && hits < 3; i++)
        if (lines[i].toLowerCase().includes(w)) {
          snippets.push(`${f}:${i + 1}: ${lines[i].trim().slice(0, 160)}`); hits++;
        }
    }
  }
  const packet = `Repo map (${files.length} files, test command: ${testCmd}):\n${tree}` +
    (snippets.length ? `\nGoal-relevant snippets:\n${snippets.join('\n')}` : '');
  return packet.length > cap ? `${packet.slice(0, cap)}…[repo map capped]` : packet;
}

/** Head/tail trim with line numbers: model sees structure + exact anchor
 *  text at both ends, middle omitted explicitly. */
export function trimText(text, cap = 3000) {
  const lines = String(text).split('\n');
  const numbered = lines.map((l, i) => `${i + 1}: ${l}`);
  const joined = numbered.join('\n');
  if (joined.length <= cap && lines.length <= 80) return joined;
  let head = numbered.slice(0, 40); const tail = numbered.slice(-20);
  // Shrink head until head+tail fit the cap — tail (exact end text) survives.
  while (head.length > 5 &&
    [...head, '…[lines omitted]…', ...tail].join('\n').length > cap) head = head.slice(0, -5);
  const out = [...head, `…[${lines.length - head.length - tail.length} lines omitted]…`, ...tail].join('\n');
  return out.length > cap ? `${out.slice(0, cap)}…[clipped]` : out;
}

/** Observation -> prompt text, trimmed per tool. */
export function trimObservation(tool, result) {
  if (tool === 'read_file') return trimText(result.content ?? '');
  if (tool === 'search') {
    const hits = result.hits ?? [];
    const shown = hits.slice(0, 30).map(h => `${h.file}:${h.line}: ${h.text.slice(0, 160)}`);
    return (shown.join('\n') || '(no hits)') +
      (hits.length > 30 ? `\n…+${hits.length - 30} more hits` : '');
  }
  if (tool === 'run_tests') {
    const tail = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().slice(-1500);
    return `tests ${result.ok ? 'PASSED' : 'FAILED'}${tail ? `\n${tail}` : ''}`;
  }
  const s = JSON.stringify(result);
  return s.length > 1200 ? `${s.slice(0, 1200)}…[clipped]` : s;
}

/** History for the prompt: last 2 observations in full (trimmed), older
 *  ones compacted to a single line each. Prompt tokens stop growing
 *  linearly with steps. */
export function compactHistory(history, keepFull = 2) {
  return history.map((h, i) => i >= history.length - keepFull
    ? h : h.split('\n')[0].slice(0, 160) + (h.includes('\n') || h.length > 160 ? ' …' : '')).join('\n');
}

export const actionKey = (a) => `${a.tool}:${JSON.stringify(a.args ?? {})}`;
