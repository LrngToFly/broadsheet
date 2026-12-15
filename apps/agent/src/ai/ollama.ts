// The local Ollama server: a health check for doctor, and the LlmProvider the agent uses.
import type { ChatMessage, ChatResult, LlmProvider } from "./provider.ts";
import { recordUsage } from "./local-ai-manager.ts";

export type OllamaStatus =
  | { running: false; error: string }
  | { running: true; version: string; hasModel: boolean; loaded: boolean; models: string[] };

export async function ollamaStatus(baseUrl: string, model: string, doFetch: typeof fetch = fetch): Promise<OllamaStatus> {
  try {
    const get = async (path: string): Promise<any> => {
      const r = await doFetch(new URL(path, baseUrl), { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`${path} → ${r.status}`);
      return r.json();
    };
    const [version, tags, ps] = await Promise.all([get("/api/version"), get("/api/tags"), get("/api/ps")]);
    const models: string[] = tags.models.map((m: { name: string }) => m.name);
    const same = (name: string) => name === model || name === `${model}:latest`;
    return {
      running: true,
      version: version.version,
      models,
      hasModel: models.some(same),
      loaded: ps.models.some((m: { name: string }) => same(m.name)),
    };
  } catch (e) {
    return { running: false, error: (e as Error).message };
  }
}

// ---- The provider -------------------------------------------------------------------------------------

/** How long the model stays loaded after each request of a batch. */
const KEEP_ALIVE_MINUTES = 5;
/** An expiry this much later than our own request explains means another app has used the model since. */
const OTHERS_MARGIN_MS = 60_000;

export class OllamaProvider implements LlmProvider {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly numCtx: number;
  private readonly temperature: number;
  private readonly doFetch: typeof fetch;
  /** When the model would expire after this provider's last request (keep_alive below), if it made one. */
  private ourExpiry: number | null = null;
  /** Another app asked Ollama to keep the model longer than this provider does. */
  private othersKeepIt = false;

  constructor(opts: { baseUrl: string; model: string; numCtx: number; temperature: number; doFetch?: typeof fetch }) {
    this.baseUrl = opts.baseUrl;
    this.model = opts.model;
    this.numCtx = opts.numCtx;
    this.temperature = opts.temperature;
    this.doFetch = opts.doFetch ?? fetch;
    this.id = `ollama:${opts.model}`;
  }

  private async post(path: string, body: unknown, timeoutMs: number): Promise<any> {
    const res = await this.doFetch(new URL(path, this.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Ollama ${path} → ${res.status} ${await res.text()}`);
    return res.json();
  }

  async chat(messages: ChatMessage[], opts: { numCtx?: number; maxTokens?: number } = {}): Promise<ChatResult> {
    // Each request resets how long Ollama keeps the model. If another app asked for longer, keep its time rather
    // than cutting it short to ours.
    let keepMs = KEEP_ALIVE_MINUTES * 60_000;
    const theirs = await this.expiresAt().catch(() => null);
    if (theirs !== null && theirs - Date.now() > keepMs + OTHERS_MARGIN_MS) {
      keepMs = theirs - Date.now();
      this.othersKeepIt = true;
    }
    const started = performance.now();
    const r = await this.post(
      "/api/chat",
      {
        model: this.model,
        messages,
        stream: false,
        think: false, // Phase 0: thinking was 2–6× slower with no better results
        keep_alive: `${Math.ceil(keepMs / 1000)}s`, // stays loaded between items of a batch; unloaded at the end
        options: { num_ctx: opts.numCtx ?? this.numCtx, temperature: this.temperature, ...(opts.maxTokens ? { num_predict: opts.maxTokens } : {}) },
      },
      10 * 60_000,
    );
    this.ourExpiry = Date.now() + keepMs;
    recordUsage(this.model, opts.numCtx ?? this.numCtx, r); // only while recording is on in Local AI Manager
    return {
      text: r.message?.content ?? "",
      promptTokens: r.prompt_eval_count ?? 0,
      outputTokens: r.eval_count ?? 0,
      seconds: (performance.now() - started) / 1000,
    };
  }

  /** When Ollama will unload this model (ms), or null if it isn't loaded. */
  private async expiresAt(): Promise<number | null> {
    const res = await this.doFetch(new URL("/api/ps", this.baseUrl), { signal: AbortSignal.timeout(5000) });
    const ps = (await res.json()) as { models: { name: string; expires_at?: string }[] };
    const m = ps.models.find((x) => x.name === this.model || x.name === `${this.model}:latest`);
    const t = m?.expires_at ? Date.parse(m.expires_at) : NaN;
    return m && Number.isFinite(t) ? t : null;
  }

  async isLoaded(): Promise<boolean> {
    const res = await this.doFetch(new URL("/api/ps", this.baseUrl), { signal: AbortSignal.timeout(5000) });
    const ps = (await res.json()) as { models: { name: string }[] };
    return ps.models.some((m) => m.name === this.model || m.name === `${this.model}:latest`);
  }

  /**
   * Other apps on this Mac may use the same model. If one has used it since this provider's last request, Ollama
   * expires it later than that request asked for: then it's left for that app (which would otherwise have to wait
   * for it to load again), and Ollama unloads it when that app's keep-alive runs out.
   */
  async unload(): Promise<boolean> {
    const res = await this.doFetch(new URL("/api/ps", this.baseUrl), { signal: AbortSignal.timeout(5000) });
    const ps = (await res.json()) as { models: { name: string; expires_at?: string }[] };
    const mine = ps.models.find((m) => m.name === this.model || m.name === `${this.model}:latest`);
    if (!mine) return true; // already gone
    const expires = mine.expires_at ? Date.parse(mine.expires_at) : NaN;
    if (this.othersKeepIt) return false;
    if (this.ourExpiry !== null && Number.isFinite(expires) && expires > this.ourExpiry + OTHERS_MARGIN_MS) return false;
    await this.post("/api/generate", { model: this.model, keep_alive: 0 }, 60_000);
    return true;
  }
}
