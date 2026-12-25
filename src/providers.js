// Provider adapters. Descriptors drive selection; adapters do the call.
// $0 only: a provider with free:false is never eligible. Every live route
// is the same OpenAI-compatible adapter with different config: base URL,
// model, and the NAME of the env var holding the key. Keys are read from
// the environment at call time; never logged, never in the ledger.
import { RateLimitError, TimeoutError, MalformedOutputError, KernelError } from './kernel.js';

export const GROQ_GPT_OSS_120B = {
  id: 'groq/gpt-oss-120b', family: 'gpt-oss', free: true,
  dataClasses: ['public', 'private', 'sensitive'], tools: true, structured: true,
  contextTokens: 131_072, dailyTokenLimit: 200_000, quality: {},
};
export const NVIDIA_NEMOTRON = {
  id: 'nvidia/nemotron-3.5-lightning', family: 'nemotron', free: true,
  // NVIDIA trial terms: internal evaluation only — never sensitive data.
  dataClasses: ['public', 'private'], tools: true, structured: true,
  contextTokens: 131_072, dailyTokenLimit: null, quality: {},
};

/** Scripted provider for deterministic tests and the demo. */
export class FakeProvider {
  constructor(descriptor, script) { this.descriptor = descriptor; this.script = [...script]; this.calls = 0; }
  async call() {
    this.calls++;
    const next = this.script.shift();
    if (!next) throw new KernelError('fake_exhausted', 'FakeProvider script exhausted');
    if (next.rateLimit) throw new RateLimitError(this.descriptor.id, next.retryAfterMs ?? 1000);
    if (next.timeout) throw new TimeoutError(this.descriptor.id, next.timeoutMs ?? 1000);
    if (next.hang) return new Promise(() => {}); // kernel timeout must fire
    if (next.quotaExhausted) throw new KernelError('quota_exhausted', `${this.descriptor.id} quota exhausted`, { providerId: this.descriptor.id });
    if (next.unavailable) throw new KernelError('provider_unavailable', `${this.descriptor.id} unavailable`, { providerId: this.descriptor.id });
    if (next.malformed) return { text: 'not json {{{', usageTokens: next.usageTokens ?? 100 };
    return { text: next.text ?? '', action: next.action ?? null, usageTokens: next.usageTokens ?? 100 };
  }
}

/** Any OpenAI-compatible chat-completions endpoint, as pure config. */
export class OpenAICompatibleProvider {
  constructor({ descriptor, baseUrl, model, apiKeyEnv, fetchFn = fetch, timeoutMs = 60_000 }) {
    if (!descriptor || !baseUrl || !model || !apiKeyEnv)
      throw new KernelError('provider_config', 'descriptor, baseUrl, model, apiKeyEnv are required');
    this.descriptor = descriptor; this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model; this.apiKeyEnv = apiKeyEnv; this.fetchFn = fetchFn; this.timeoutMs = timeoutMs;
  }
  async call({ system, prompt }, { signal } = {}) {
    const apiKey = process.env[this.apiKeyEnv];
    if (!apiKey) throw new KernelError('missing_credentials', `${this.apiKeyEnv} not set in environment`);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let res;
    try {
      res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: this.model, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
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
    if (res.status === 401 || res.status === 403)
      throw new KernelError('provider_auth', `${this.descriptor.id} rejected credentials (HTTP ${res.status}); check ${this.apiKeyEnv}`);
    if (res.status >= 500)
      throw new KernelError('provider_unavailable', `${this.descriptor.id} HTTP ${res.status}`, { providerId: this.descriptor.id });
    if (!res.ok) throw new KernelError('provider_error', `${this.descriptor.id} HTTP ${res.status}`);
    let data;
    try { data = await res.json(); } catch { throw new MalformedOutputError(this.descriptor.id, 'response was not JSON'); }
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new MalformedOutputError(this.descriptor.id, 'response had no message content');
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
      model: process.env.NVIDIA_MODEL ?? 'nvidia/nemotron-3.5-lightning', ...opts });
  }
}
