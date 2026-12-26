// Visual QA gate: deterministic layout assertions over generated HTML/CSS.
// Screenshot tooling is ideal (see SCREENSHOT_SPEC) but a headless browser
// is not always available in the $0 kernel environment, so the floor is
// pure static analysis: overflow risks, contrast pairs, touch-target
// sizes, viewport/alt/label basics. Pure functions, zero deps — a model
// (or CI) can run these on any generated page before claiming done.
export const SCREENSHOT_SPEC = {
  viewports: [{ name: 'phone', width: 390, height: 844 }, { name: 'desktop', width: 1280, height: 800 }],
  checks: ['no horizontal scrollbar', 'no clipped/overlapping text', 'composer/CTA visible above keyboard',
    'one scroll region', 'contrast holds over art/gradients', 'empty/loading/error states rendered'],
  note: 'When a headless browser is available, screenshot both viewports and diff/inspect; otherwise auditHtml() is the enforceable floor and the phone remains final verdict.',
};

const NAMED = { black: [0,0,0], white: [255,255,255], red: [255,0,0], green: [0,128,0], blue: [0,0,255],
  gray: [128,128,128], grey: [128,128,128], yellow: [255,255,0], cyan: [0,255,255], magenta: [255,0,255] };
/** Parse #rgb/#rrggbb/rgb()/rgba()/named -> [r,g,b] 0-255, or null. */
export function parseColor(s) {
  if (!s) return null;
  s = String(s).trim().toLowerCase();
  if (NAMED[s]) return NAMED[s];
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hex) { const h = hex[1].length === 3 ? [...hex[1]].map(c => c + c).join('') : hex[1];
    return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); }
  const rgb = s.match(/^rgba?\(([^)]+)\)$/);
  if (rgb) { const p = rgb[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    if (p.length >= 3 && p.slice(0, 3).every(Number.isFinite)) return p.slice(0, 3); }
  return null;
}
const lum = ([r, g, b]) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
  .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
/** WCAG contrast ratio 1..21, or null if either color unparseable. */
export function contrastRatio(a, b) {
  const ca = parseColor(a), cb = parseColor(b);
  if (!ca || !cb) return null;
  const [hi, lo] = [lum(ca), lum(cb)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

/** Split a stylesheet into {selector, decls:Map} rules (no nesting support
 *  beyond skipping @media wrappers' inner rules being read flat). */
export function parseCss(css) {
  const rules = [];
  const clean = String(css ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of clean.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const decls = new Map();
    for (const d of m[2].split(';')) { const i = d.indexOf(':');
      if (i > 0) decls.set(d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim().toLowerCase()); }
    rules.push({ selector: m[1].trim(), decls });
  }
  return rules;
}
const px = (v) => { const m = String(v ?? '').match(/^(-?[\d.]+)px$/); return m ? Number(m[1]) : null; };
const INTERACTIVE = /(^|[\s,>+~])(button|a|input|select|textarea|\[role=["']?button)|\.(btn|button|cta|tab|chip)([\s,.:#\[]|$)/i;

/**
 * Audit generated HTML. Returns {ok, issues:[{code,severity,detail}], stats}.
 * severity 'fail' blocks done; 'warn' is fix-or-justify.
 */
export function auditHtml(html, { width = 390 } = {}) {
  const src = String(html ?? '');
  const issues = [];
  const add = (code, severity, detail) => issues.push({ code, severity, detail });
  if (!/<meta[^>]+name=["']viewport["'][^>]*width=device-width/i.test(src))
    add('viewport', 'fail', 'missing responsive viewport meta (width=device-width)');
  const css = [...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n');
  const rules = parseCss(css);
  let contrastChecked = 0;
  for (const { selector, decls } of rules) {
    const w = px(decls.get('width')) ?? px(decls.get('min-width'));
    if (w != null && w > width) add('overflow', 'fail', `${selector} fixed width ${w}px > ${width}px viewport`);
    if (decls.get('width') === '100vw') add('overflow', 'warn', `${selector} width:100vw (scrollbar overflow risk; use 100% / dvw carefully)`);
    if (decls.get('white-space') === 'nowrap' && !/ellipsis|hidden/.test(decls.get('text-overflow') ?? '') && decls.get('overflow') !== 'hidden')
      add('overflow', 'warn', `${selector} white-space:nowrap without ellipsis/hidden overflow`);
    // Contrast: color + background(-color) declared in the same rule.
    const fg = decls.get('color');
    const bg = decls.get('background-color') ?? decls.get('background');
    if (fg && bg) { const ratio = contrastRatio(fg, bg.split(/\s+/)[0]);
      if (ratio != null) { contrastChecked++;
        const large = (px(decls.get('font-size')) ?? 0) >= 24;
        const need = large ? 3 : 4.5;
        if (ratio < need) add('contrast', 'fail', `${selector} contrast ${ratio}:1 < ${need}:1 (${fg} on ${bg})`); } }
    // Touch targets: interactive selectors with explicit small height.
    if (INTERACTIVE.test(selector)) {
      const h = px(decls.get('height')) ?? px(decls.get('min-height'));
      if (h != null && h < 44) add('target', 'fail', `${selector} height ${h}px < 44px touch floor (48 design)`);
      const fs = px(decls.get('font-size'));
      if (/input|select|textarea/i.test(selector) && fs != null && fs < 16)
        add('input-zoom', 'fail', `${selector} font-size ${fs}px < 16px (iOS focus zoom)`);
    }
    const fs = px(decls.get('font-size'));
    if (fs != null && fs < 10) add('type', 'warn', `${selector} font-size ${fs}px below 10px micro-label floor`);
  }
  for (const m of src.matchAll(/<img\b[^>]*>/gi))
    if (!/\balt\s*=/.test(m[0])) add('alt', 'warn', `img without alt: ${m[0].slice(0, 80)}`);
  const inputs = [...src.matchAll(/<input\b[^>]*>/gi)].filter(m => !/type=["'](hidden|submit|button)["']/i.test(m[0]));
  for (const m of inputs)
    if (!/aria-label|placeholder|id=/.test(m[0])) add('label', 'warn', `input without label/aria-label: ${m[0].slice(0, 80)}`);
  if (/overflow-x\s*:\s*hidden/.test(css) && !/overflow(-y)?\s*:\s*(auto|scroll)/.test(css))
    add('scroll', 'warn', 'overflow-x:hidden with no scroll region — possible masked layout bug (one-scroll-region rule)');
  return { ok: !issues.some(i => i.severity === 'fail'), issues,
    stats: { rules: rules.length, contrastChecked, width } };
}
/** Gate form for task completion: throws-free verdict + one-line summary. */
export function visualQaGate(html, opts) {
  const r = auditHtml(html, opts);
  const fails = r.issues.filter(i => i.severity === 'fail');
  return { ...r, summary: r.ok ? `visual QA pass (${r.issues.length} warnings)`
    : `visual QA FAIL: ${fails.map(f => f.detail).join('; ')}` };
}
