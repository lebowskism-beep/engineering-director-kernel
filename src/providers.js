// Provider adapters. Descriptors drive selection; adapters do the call.
// $0 only: a provider with free:false is never eligible.
import { RateLimitError, KernelError } from './kernel.js';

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
    return { text: next.text ?? '', action: next.action ?? null, usageTokens: next.usageTokens ?? 100 };
  }
}

/** Groq chat completions. Key from env only; never logged, never in the ledger. */
export class GroqProvider {
  constructor({ apiKey = process.env.GROQ_API_KEY, model = process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b', fetchFn = fetch } = {}) {
    this.descriptor = GROQ_GPT_OSS_120B; this.apiKey = apiKey; this.model = model; this.fetchFn = fetchFn;
  }
  async call({ system, prompt }) {
    if (!this.apiKey) throw new KernelError('missing_credentials', 'GROQ_API_KEY not set in environment');
    const res = await this.fetchFn('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ model: this.model, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
    });
    if (res.status === 429) {
      const retry = Number(res.headers.get('retry-after')) || 60;
      throw new RateLimitError(this.descriptor.id, retry * 1000);
    }
    if (!res.ok) throw new KernelError('provider_error', `Groq HTTP ${res.status}`);
    const data = await res.json();
    return { text: data.choices?.[0]?.message?.content ?? '', usageTokens: data.usage?.total_tokens ?? null };
  }
}
