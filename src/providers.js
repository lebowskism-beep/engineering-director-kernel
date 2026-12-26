// Provider adapters. Descriptors drive selection; adapters do the call.
// $0 only: a provider with free:false is never eligible. Every live route
// is the same OpenAI-compatible adapter with different config: base URL,
// model, and the NAME of the env var holding the key. Keys are read from
// the environment at call time; never logged, never in the ledger.
import { RateLimitError, TimeoutError, MalformedOutputError, KernelError } from './kernel.js';
import { DEFAULT_REGISTRY_PATH, mergedDescriptors, recordRegistrySuccess } from './discovery.js';

// Free-tier limits are Dec 2026 approximations, for quota mapping only.
// The kernel enforces daily tokens + cooldown. RPM is tracked in a
// sliding 60s window for awareness (warn at 50% of the reported
// limit, soft-switch to the next chain model at 80% until the window
// resets, queryable via kernel.quotaState()) — it never blocks a
// task (sole provider still runs); a real 429 still triggers cooldown
// + fallback. Where a provider caps
// requests/day but not tokens/day, dailyTokenLimit is the *effective*
// budget: RPD x ~2k tokens per typical step, so the daily quota gate
// respects the request cap approximately.
export const GEMINI_FLASH_LITE = {
  id: 'google/gemini-3.5-flash-lite', family: 'gemini', free: true, libre: false, openWeight: false,
  // Gemini free tier may train on submitted data: public/synthetic only,
  // never private or sensitive.
  dataClasses: ['public'], tools: true, structured: true,
  contextTokens: 1_048_576, dailyTokenLimit: 1_000_000,
  limits: { rpm: 15, rpd: 500, tpm: 250_000, tpd: null },
};
export const GEMINI_FLASH = {
  id: 'google/gemini-3.8-flash', family: 'gemini', free: true, libre: false, openWeight: false,
  dataClasses: ['public'], tools: true, structured: true, // see privacy note above
  contextTokens: 1_048_576, dailyTokenLimit: 40_000, // 20 RPD: scarce, preserve for hard steps
  limits: { rpm: 5, rpd: 20, tpm: 250_000, tpd: null },
};
export const GROQ_GPT_OSS_120B = {
  id: 'groq/gpt-oss-120b', family: 'gpt-oss', free: true, libre: false, openWeight: true, weightsLicense: 'Apache-2.0',
  dataClasses: ['public', 'private', 'sensitive'], tools: true, structured: true,
  contextTokens: 131_072, dailyTokenLimit: 200_000,
  limits: { rpm: 10, rpd: 100, tpm: 8_000, tpd: 200_000 },
};
export const NVIDIA_NEMOTRON = {
  id: 'nvidia/nemotron-3.5-lightning-30b-a3b', family: 'nemotron', free: true, libre: false, openWeight: true, weightsLicense: 'NVIDIA Open Model License',
  // NVIDIA trial terms: internal evaluation only — never sensitive data.
  dataClasses: ['public', 'private'], tools: true, structured: true,
  contextTokens: 131_072, dailyTokenLimit: null,
  // Proven execution-layer model for long-running agents (NVIDIA blog,
  // Aug 2026): routing puts Lightning first for execution steps.
  // Reported free-tier rate ~40 req/min (not a published guarantee).
  // Kernel warns at 20/min (50%) and switches models at 32/min (80%)
  // until the window resets; never a hard cap on the task.
  limits: { rpm: 40, rpd: null, tpm: null, tpd: null },
};

// Local libre route: Ollama (MIT runtime) serving an open-weight model
// on Andrew's own machine. No key, no quota, no data leaves the box —
// the only route that is free as in gratis AND free as in libre end
// to end. Dormant until a probe finds it reachable (livePoolProbed);
// in the pool config from birth so the option is always visible.
// Default model Qwen2.5-Coder 7B (Apache-2.0 weights); override with
// OLLAMA_MODEL / OLLAMA_BASE_URL. Model license is the user's pick —
// prefer Apache-2.0/MIT weights (see autodev-knowledge/FOSS.md).
export const OLLAMA_LOCAL = {
  id: 'ollama/local', family: 'ollama', free: true, libre: true, openWeight: true,
  local: true, weightsLicense: 'Apache-2.0 (default model)',
  dataClasses: ['public', 'private', 'sensitive'], tools: true, structured: true,
  contextTokens: 32_768, dailyTokenLimit: null,
  limits: { rpm: null, rpd: null, tpm: null, tpd: null }, // own hardware: no quota
  dormant: true, dormantReason: 'ollama_unreachable',
};

/** Scripted provider for deterministic tests and the demo. */
export class FakeProvider {
  constructor(descriptor, script) { this.descriptor = descriptor; this.script = [...script]; this.calls = 0; this.requests = []; }
  async call(req = {}, opts = {}) {
    this.calls++; this.requests.push({ req, opts });
    const next = this.script.shift();
    if (!next) throw new KernelError('fake_exhausted', 'FakeProvider script exhausted');
    if (next.reasoningOnly) return { text: '', reasoningOnly: true,
      reasoning: next.reasoning ?? 'thinking…', usageTokens: next.usageTokens ?? 100 };
    if (next.rateLimit) throw new RateLimitError(this.descriptor.id, next.retryAfterMs ?? 1000);
    if (next.timeout) throw new TimeoutError(this.descriptor.id, next.timeoutMs ?? 1000);
    if (next.hang) return new Promise(() => {}); // kernel timeout must fire
    if (next.quotaExhausted) throw new KernelError('quota_exhausted', `${this.descriptor.id} quota exhausted`, { providerId: this.descriptor.id });
    if (next.unavailable) throw new KernelError('provider_unavailable', `${this.descriptor.id} unavailable`, { providerId: this.descriptor.id });
    if (next.paymentRequired) throw new KernelError('payment_required', `${this.descriptor.id} 402 PAYMENT_METHOD_REQUIRED`, { providerId: this.descriptor.id, status: 402 });
    if (next.malformedThrow) throw new MalformedOutputError(this.descriptor.id, 'no message content', { usageTokens: next.usageTokens ?? null });
    if (next.malformed) return { text: 'not json {{{', usageTokens: next.usageTokens ?? 100 };
    return { text: next.text ?? '', action: next.action ?? null, usageTokens: next.usageTokens ?? 100 };
  }
}

/** Any OpenAI-compatible chat-completions endpoint, as pure config. */
export class OpenAICompatibleProvider {
  constructor({ descriptor, baseUrl, model, apiKeyEnv, fetchFn = fetch, timeoutMs = 60_000, maxTokens = null }) {
    if (!descriptor || !baseUrl || !model)
      throw new KernelError('provider_config', 'descriptor, baseUrl, model are required (apiKeyEnv null = no-auth local route)');
    this.descriptor = descriptor; this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model; this.apiKeyEnv = apiKeyEnv; this.fetchFn = fetchFn; this.timeoutMs = timeoutMs;
    this.maxTokens = maxTokens;
  }
  async call({ system, prompt, maxTokens }, { signal } = {}) {
    const apiKey = this.apiKeyEnv ? process.env[this.apiKeyEnv] : null;
    if (this.apiKeyEnv && !apiKey) throw new KernelError('missing_credentials', `${this.apiKeyEnv} not set in environment`);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let res;
    try {
      res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model: this.model,
          ...((maxTokens ?? this.maxTokens) ? { max_tokens: maxTokens ?? this.maxTokens } : {}),
          messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') throw new TimeoutError(this.descriptor.id, this.timeoutMs);
      throw new KernelError('provider_unavailable', `${this.descriptor.id} network error: ${err.message}`, { providerId: this.descriptor.id });
    }
    if (res.status === 429) {
      const retry = Number(res.headers.get('retry-after')) || 60;
      throw new RateLimitError(this.descriptor.id, retry * 1000);
    }
    if (res.status === 402)
      throw new KernelError('payment_required', `${this.descriptor.id} requires a payment method (HTTP 402 PAYMENT_METHOD_REQUIRED); $0 rule: not adding one`, { providerId: this.descriptor.id, status: 402 });
    if (res.status === 401 || res.status === 403)
      throw new KernelError('provider_auth', `${this.descriptor.id} rejected credentials (HTTP ${res.status}); check ${this.apiKeyEnv}`);
    if (res.status >= 500)
      throw new KernelError('provider_unavailable', `${this.descriptor.id} HTTP ${res.status}`, { providerId: this.descriptor.id });
    if (!res.ok) throw new KernelError('provider_error', `${this.descriptor.id} HTTP ${res.status}`);
    let data;
    try { data = await res.json(); } catch { throw new MalformedOutputError(this.descriptor.id, 'response was not JSON'); }
    const choice = data.choices?.[0];
    const text = choice?.message?.content;
    const reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning;
    if (typeof text !== 'string' || !text.trim()) {
      // Empty content with reasoning present (or truncated by length):
      // the model thought but never answered. Surface it as
      // reasoningOnly so the agent's repair re-ask can demand immediate
      // JSON with a raised max_tokens, instead of dying as malformed
      // fallback. Reasoning text itself is not returned/logged.
      if ((typeof reasoning === 'string' && reasoning.trim()) || choice?.finish_reason === 'length')
        return { text: '', reasoningOnly: true, finishReason: choice?.finish_reason ?? null,
          usageTokens: data.usage?.total_tokens ?? null };
      if (typeof text !== 'string') throw new MalformedOutputError(this.descriptor.id, 'response had no message content', { usageTokens: data.usage?.total_tokens ?? null });
    }
    return { text, usageTokens: data.usage?.total_tokens ?? null };
  }
}

/** Groq = config. Env overrides: GROQ_BASE_URL, GROQ_MODEL; key: GROQ_API_KEY. */
export class GroqProvider extends OpenAICompatibleProvider {
  constructor(opts = {}) {
    super({ descriptor: GROQ_GPT_OSS_120B, apiKeyEnv: 'GROQ_API_KEY',
      baseUrl: process.env.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1',
      model: process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b', ...opts });
  }
}
/** NVIDIA Nemotron = config. Env: NVIDIA_BASE_URL, NVIDIA_MODEL, NVIDIA_API_KEY. */
export class NemotronProvider extends OpenAICompatibleProvider {
  constructor(opts = {}) {
    super({ descriptor: NVIDIA_NEMOTRON, apiKeyEnv: 'NVIDIA_API_KEY',
      baseUrl: process.env.NVIDIA_BASE_URL ?? 'https://integrate.api.nvidia.com/v1',
      model: process.env.NVIDIA_MODEL ?? 'nvidia/nemotron-3.5-lightning-30b-a3b', ...opts });
  }
}
// Gemini via Google's OpenAI-compatible endpoint. The base URL ends in
// /openai/ — the adapter strips trailing slashes before appending
// /chat/completions, so no double slash. Env: GEMINI_BASE_URL,
// GEMINI_LITE_MODEL / GEMINI_MODEL; key: GEMINI_API_KEY (both models).
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
export class GeminiFlashLiteProvider extends OpenAICompatibleProvider {
  constructor(opts = {}) {
    super({ descriptor: GEMINI_FLASH_LITE, apiKeyEnv: 'GEMINI_API_KEY',
      baseUrl: process.env.GEMINI_BASE_URL ?? GEMINI_BASE_URL,
      model: process.env.GEMINI_LITE_MODEL ?? 'gemini-3.5-flash-lite', ...opts });
  }
}
export class GeminiFlashProvider extends OpenAICompatibleProvider {
  constructor(opts = {}) {
    super({ descriptor: GEMINI_FLASH, apiKeyEnv: 'GEMINI_API_KEY',
      baseUrl: process.env.GEMINI_BASE_URL ?? GEMINI_BASE_URL,
      model: process.env.GEMINI_MODEL ?? 'gemini-3.8-flash', ...opts });
  }
}


/** Ollama local = config. Env: OLLAMA_BASE_URL, OLLAMA_MODEL; no key. */
export class OllamaProvider extends OpenAICompatibleProvider {
  constructor(opts = {}) {
    super({ descriptor: { ...OLLAMA_LOCAL, dormant: false }, apiKeyEnv: null,
      baseUrl: process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1',
      model: process.env.OLLAMA_MODEL ?? 'qwen2.5-coder:7b', ...opts });
  }
}

/** Is a local Ollama reachable? Short probe of /api/tags; never throws. */
export async function probeOllama({ baseUrl = process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1',
  fetchFn = fetch, timeoutMs = 1500 } = {}) {
  const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  try {
    const res = await fetchFn(`${root}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch { return false; }
}

export const BUILTIN_DESCRIPTORS = [GEMINI_FLASH_LITE, GEMINI_FLASH, GROQ_GPT_OSS_120B, NVIDIA_NEMOTRON, OLLAMA_LOCAL];

/**
 * Pool descriptors = built-ins merged with the models.json registry
 * (discovered models). Registry entries whose key env var is absent
 * are marked dormant: in the pool, never selected. Built-ins win id
 * clashes; invalid registry entries are excluded by the hard gates.
 */
export function poolDescriptors(env = process.env, registryPath = DEFAULT_REGISTRY_PATH) {
  return mergedDescriptors(BUILTIN_DESCRIPTORS, registryPath, env);
}

/**
 * Live pool = whichever keys exist in env, built-ins plus discovered
 * registry models. No default model: membership only; the routing
 * table decides per task type. Presence is checked against `env`;
 * adapters still read the key from process.env at call time, so in
 * the CLI (env === process.env) they agree. A discovered model
 * without its key stays dormant (no adapter); with its key it joins
 * quarantined and its successful-call count persists to the registry.
 */
export function livePool(env = process.env, { registryPath = DEFAULT_REGISTRY_PATH, includeRegistry = true } = {}) {
  const adapters = [];
  if (env.GEMINI_API_KEY) adapters.push(new GeminiFlashLiteProvider(), new GeminiFlashProvider());
  if (env.GROQ_API_KEY) adapters.push(new GroqProvider());
  if (env.NVIDIA_API_KEY) adapters.push(new NemotronProvider());
  if (includeRegistry) {
    const builtinIds = new Set(adapters.map(a => a.descriptor.id));
    for (const d of poolDescriptors(env, registryPath)) {
      if (!d.discovered || d.dormant || builtinIds.has(d.id)) continue;
      d.onSuccessfulCall = (n) => recordRegistrySuccess(d.id, n, registryPath);
      adapters.push(new OpenAICompatibleProvider(
        { descriptor: d, baseUrl: d.baseUrl, model: d.model, apiKeyEnv: d.envKey }));
    }
  }
  return adapters;
}

/**
 * Live pool + local libre route: probes Ollama (unless
 * OLLAMA_ENABLED=0) and joins it awake only when reachable; otherwise
 * it stays dormant in poolDescriptors — visible, never selected.
 * Explicit OLLAMA_BASE_URL in env counts as Andrew asserting the
 * route, but the probe still decides (unreachable = dormant).
 */
export async function livePoolProbed(env = process.env, opts = {}) {
  const adapters = livePool(env, opts);
  if (env.OLLAMA_ENABLED !== '0') {
    const reachable = await probeOllama({
      baseUrl: env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1',
      fetchFn: opts.fetchFn ?? fetch, timeoutMs: opts.probeTimeoutMs ?? 1500 });
    if (reachable) adapters.push(new OllamaProvider(
      { baseUrl: env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1',
        model: env.OLLAMA_MODEL ?? 'qwen2.5-coder:7b' }));
  }
  return adapters;
}
