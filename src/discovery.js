// Model discovery + seamless auto-integration.
//
// Discovery search itself lives outside the kernel (Frink's scheduled
// search proposes candidates from official provider docs only). This
// module is the intake: candidate data is validated under hard gates,
// integrated into models.json (data, not code), and merged into the
// pool. Guardrails are non-negotiable:
//   - $0 only: free must be literally true; paid/unknown never joins.
//   - Terms + privacy are explicit candidate data (dataClasses), gated
//     again at selection time like every other pool member.
//   - Evidence required: an https URL to the official provider docs.
//   - No secrets in the registry, ever: envKey is the NAME of the env
//     var; the key itself arrives via secure entry and lives in env.
//     A model whose key is absent stays dormant in the pool.
//   - New models quarantine as fallback-only for their first 5
//     successful calls, then take their proven-role chain position —
//     appended after the proven primaries, never displacing them.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const QUARANTINE_SUCCESSES = 5;
export const DATA_CLASSES = ['public', 'private', 'sensitive'];
export const PROVEN_ROLES = ['execution', 'code', 'plan', 'debug', 'reasoning', 'summarize', 'review', 'graphics'];
// Proven role -> routing chains it appends to after quarantine.
// Append-only: discovered models never displace proven primaries.
export const ROLE_CHAINS = {
  execution: ['execution', 'routine'],
  code: ['code'],
  plan: ['plan'],
  debug: ['debug'],
  reasoning: ['reasoning'],
  summarize: ['summarize'],
  review: ['review'],
  graphics: ['graphics'],
};
export const DEFAULT_REGISTRY_PATH = join(dirname(fileURLToPath(import.meta.url)), '../models.json');

const CANDIDATE_FIELDS = new Set(['id', 'provider', 'baseUrl', 'model', 'envKey', 'free',
  'dataClasses', 'limits', 'context', 'tools', 'structured', 'provenRole', 'evidenceUrl',
  // FOSS preference data (optional): libre/open-weight models are
  // ordered first in quarantine + appended chain positions.
  'libre', 'openWeight', 'license',
  // Availability: 'unavailable' parks a model whose free route broke
  // (e.g. 402 PAYMENT_METHOD_REQUIRED with no $0 payment route) —
  // listed in the pool, hard-gated at selection, never called.
  'availability', 'unavailableReason',
  // Registry bookkeeping written by integrateCandidate, tolerated on load:
  'successfulCalls', 'integratedAt']);
const LIMIT_FIELDS = ['rpm', 'rpd', 'tpm', 'tpd'];
const SECRET_KEY = /(api[-_]?key|secret|token|password|passwd|authorization|credential|private[-_]?key)/i;
const SECRET_VALUE = /(nvapi-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{12,}|ghp_[A-Za-z0-9]{20,})/;

function findSecret(value, path = '') {
  if (typeof value === 'string') return SECRET_VALUE.test(value) ? path || '(value)' : null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) { const hit = findSecret(value[i], `${path}[${i}]`); if (hit) return hit; }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      // envKey holds the NAME of the env var, never the key itself.
      if (k !== 'envKey' && SECRET_KEY.test(k)) return path ? `${path}.${k}` : k;
      const hit = findSecret(v, path ? `${path}.${k}` : k); if (hit) return hit;
    }
  }
  return null;
}

function httpsUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password ? u : null;
  } catch { return null; }
}

/**
 * Hard gates for a discovery candidate. Returns { ok, errors } — every
 * failure named, nothing silently coerced. A candidate that fails any
 * gate does not join the pool, full stop.
 */
export function validateCandidate(c) {
  const errors = [];
  if (!c || typeof c !== 'object' || Array.isArray(c))
    return { ok: false, errors: ['candidate must be an object'] };
  for (const k of Object.keys(c))
    if (!CANDIDATE_FIELDS.has(k)) errors.push(`unknown field "${k}" (registry is data with a fixed shape)`);
  const secretAt = findSecret(c);
  if (secretAt) errors.push(`secret material at "${secretAt}": keys go via secure entry into env, never the registry`);
  if (typeof c.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/-]*$/i.test(c.id))
    errors.push('id must look like "provider/model"');
  if (typeof c.provider !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(c.provider))
    errors.push('provider must be a slug');
  if (typeof c.model !== 'string' || !c.model.trim() || /\s/.test(c.model))
    errors.push('model must be a non-empty model id without spaces');
  if (c.free !== true) errors.push('free must be true ($0 only; paid or unknown never joins)');
  if (!httpsUrl(c.baseUrl)) errors.push('baseUrl must be an https URL without embedded credentials');
  if (!httpsUrl(c.evidenceUrl)) errors.push('evidenceUrl must be an https URL to official provider docs');
  if (typeof c.envKey !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(c.envKey))
    errors.push('envKey must be an env var NAME like ACME_API_KEY (never the key itself)');
  if (!Array.isArray(c.dataClasses) || !c.dataClasses.length
      || c.dataClasses.some(d => !DATA_CLASSES.includes(d))
      || new Set(c.dataClasses).size !== c.dataClasses.length)
    errors.push(`dataClasses must be a non-empty subset of ${DATA_CLASSES.join('/')}`);
  if (!c.limits || typeof c.limits !== 'object' || Array.isArray(c.limits)) {
    errors.push('limits must be present ({rpm,rpd,tpm,tpd}, null where unpublished)');
  } else {
    for (const k of Object.keys(c.limits))
      if (!LIMIT_FIELDS.includes(k)) errors.push(`unknown limits field "${k}"`);
    let anyPositive = false;
    for (const k of LIMIT_FIELDS) {
      const v = c.limits[k];
      if (v == null) continue;
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) errors.push(`limits.${k} must be a positive number or null`);
      else anyPositive = true;
    }
    if (!anyPositive) errors.push('limits must state at least one real free-tier limit');
  }
  if (!Number.isInteger(c.context) || c.context <= 0) errors.push('context must be a positive integer (tokens)');
  if (typeof c.tools !== 'boolean') errors.push('tools must be a boolean');
  if (typeof c.structured !== 'boolean') errors.push('structured must be a boolean');
  if (!PROVEN_ROLES.includes(c.provenRole))
    errors.push(`provenRole must be one of ${PROVEN_ROLES.join('/')}`);
  for (const k of ['libre', 'openWeight'])
    if (c[k] != null && typeof c[k] !== 'boolean') errors.push(`${k} must be a boolean when present`);
  if (c.license != null && (typeof c.license !== 'string' || !c.license.trim() || c.license.length > 80))
    errors.push('license must be a short license name like "Apache-2.0" when present');
  if (c.availability != null && !['available', 'unavailable'].includes(c.availability))
    errors.push('availability must be "available" or "unavailable" when present');
  if (c.availability === 'unavailable'
      && (typeof c.unavailableReason !== 'string' || !c.unavailableReason.trim() || c.unavailableReason.length > 300))
    errors.push('unavailableReason (short, evidence-bearing) is required when availability is "unavailable"');
  if (c.unavailableReason != null && typeof c.unavailableReason !== 'string')
    errors.push('unavailableReason must be a string when present');
  if (c.successfulCalls != null && (!Number.isInteger(c.successfulCalls) || c.successfulCalls < 0))
    errors.push('successfulCalls must be a non-negative integer');
  return { ok: errors.length === 0, errors };
}

/** Normalize a validated candidate to the exact registry shape. */
export function normalizeCandidate(c, integratedAt = new Date().toISOString()) {
  return {
    id: c.id, provider: c.provider, baseUrl: c.baseUrl.replace(/\/+$/, ''),
    model: c.model, envKey: c.envKey, free: true,
    dataClasses: [...c.dataClasses],
    limits: Object.fromEntries(LIMIT_FIELDS.map(k => [k, c.limits[k] ?? null])),
    context: c.context, tools: c.tools, structured: c.structured,
    provenRole: c.provenRole, evidenceUrl: c.evidenceUrl,
    libre: c.libre ?? false, openWeight: c.openWeight ?? false, license: c.license ?? null,
    availability: c.availability ?? 'available',
    unavailableReason: c.availability === 'unavailable' ? c.unavailableReason : null,
    successfulCalls: c.successfulCalls ?? 0,
    integratedAt: c.integratedAt ?? integratedAt,
  };
}

/**
 * Registry candidate -> pool descriptor (the shape selection consumes).
 * dailyTokenLimit: real TPD when published, else effective budget
 * RPD x ~2k tokens/step, else null (rpm awareness still applies).
 * `dormant` when the key env var is absent: in the pool, never called.
 */
export function candidateToDescriptor(c, env = process.env) {
  const n = normalizeCandidate(c);
  return {
    id: n.id, family: n.provider, free: true,
    dataClasses: n.dataClasses, tools: n.tools, structured: n.structured,
    contextTokens: n.context,
    dailyTokenLimit: n.limits.tpd ?? (n.limits.rpd ? n.limits.rpd * 2000 : null),
    limits: n.limits,
    // Discovery provenance + routing/quarantine state:
    discovered: true, source: 'registry', provider: n.provider,
    baseUrl: n.baseUrl, model: n.model, envKey: n.envKey,
    provenRole: n.provenRole, evidenceUrl: n.evidenceUrl,
    libre: n.libre, openWeight: n.openWeight, license: n.license,
    successfulCalls: n.successfulCalls, quarantineRequired: QUARANTINE_SUCCESSES,
    availability: n.availability, unavailable: n.availability === 'unavailable',
    unavailableReason: n.unavailableReason,
    dormant: n.availability === 'unavailable' || !env[n.envKey],
    dormantReason: n.availability === 'unavailable' ? 'unavailable_no_payment_route'
      : (!env[n.envKey] ? 'dormant_no_key' : null),
  };
}

export function loadRegistry(path = DEFAULT_REGISTRY_PATH) {
  if (!existsSync(path)) return { version: 1, models: [] };
  let data;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) { throw new Error(`models registry ${path} is not valid JSON: ${err.message}`); }
  const models = Array.isArray(data) ? data : data?.models;
  if (!Array.isArray(models)) throw new Error(`models registry ${path} must be {version, models:[...]}`);
  return { version: data?.version ?? 1, models };
}

export function saveRegistry(registry, path = DEFAULT_REGISTRY_PATH) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, models: registry.models }, null, 2)}\n`);
  renameSync(tmp, path); // atomic: a crash never leaves a torn registry
}

/** Valid registry entries as descriptors; invalid entries excluded. */
export function registryDescriptors(path = DEFAULT_REGISTRY_PATH, env = process.env) {
  return loadRegistry(path).models
    .filter(c => validateCandidate(c).ok)
    .map(c => candidateToDescriptor(c, env));
}

/** Built-ins merged with registry descriptors; built-ins win id clashes. */
export function mergedDescriptors(builtins, path = DEFAULT_REGISTRY_PATH, env = process.env) {
  const seen = new Set(builtins.map(d => d.id));
  return [...builtins, ...registryDescriptors(path, env).filter(d => !seen.has(d.id))];
}

/**
 * Validate + integrate one candidate into the registry file.
 * Duplicate (same id, or same provider+model) is a no-op. On success
 * the model joins quarantined (fallback-only for its first
 * QUARANTINE_SUCCESSES successful calls), dormant until its key env
 * var exists. Ledger/narration when a log + taskId are supplied.
 */
export function integrateCandidate(candidate, {
  registryPath = DEFAULT_REGISTRY_PATH, env = process.env, log = null, taskId = null,
} = {}) {
  const { ok, errors } = validateCandidate(candidate);
  if (!ok) return { status: 'rejected', integrated: false, errors };
  const registry = loadRegistry(registryPath);
  const dupe = registry.models.find(m => m.id === candidate.id
    || (m.provider === candidate.provider && m.model === candidate.model));
  if (dupe) return { status: 'duplicate', integrated: false, id: dupe.id,
    descriptor: candidateToDescriptor(dupe, env) };
  const entry = normalizeCandidate(candidate);
  registry.models.push(entry);
  saveRegistry(registry, registryPath);
  const descriptor = candidateToDescriptor(entry, env);
  const narration = `New model joined the pool: ${entry.id}`;
  if (log && taskId) log.append(taskId, 'model.joined_pool', {
    provider: entry.id, provenRole: entry.provenRole, chains: ROLE_CHAINS[entry.provenRole],
    quarantineRequired: QUARANTINE_SUCCESSES, dormant: descriptor.dormant,
    evidenceUrl: entry.evidenceUrl,
  });
  return { status: 'integrated', integrated: true, id: entry.id, entry, descriptor,
    chains: ROLE_CHAINS[entry.provenRole], dormant: descriptor.dormant, narration };
}

/** Persist a discovered model's successful-call count (quarantine). */
export function recordRegistrySuccess(id, successfulCalls, path = DEFAULT_REGISTRY_PATH) {
  const registry = loadRegistry(path);
  const entry = registry.models.find(m => m.id === id);
  if (!entry) return false;
  entry.successfulCalls = Math.max(entry.successfulCalls ?? 0, successfulCalls);
  saveRegistry(registry, path);
  return true;
}
