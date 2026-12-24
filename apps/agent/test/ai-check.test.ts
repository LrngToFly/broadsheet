// broadsheet ai-check, with a fake model; and leaving the model loaded when another app is using it (2026-12-06).
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiCheck, lastReport, longPrompt, saveReport, type CheckReport } from "../src/ai/check.ts";
import { OllamaProvider } from "../src/ai/ollama.ts";
import type { ChatMessage, LlmProvider } from "../src/ai/provider.ts";

const enrichment = (o: Partial<Record<string, unknown>>) =>
  JSON.stringify({ is_article: true, summary: "A sample summary of the article, in a sentence.", key_points: [], section: "technology", tags: [], why_its_here: "x", interest: 50, read_minutes: 2, hidden_by_rule: null, ...o });

/** A fake model that answers each of the check's questions; `bad` breaks one kind of answer. */
function fakeModel(bad: "none" | "context" | "json" | "judgment" = "none", opts: { loaded?: boolean; seconds?: number } = {}) {
  let unloaded = false;
  const llm: LlmProvider = {
    id: "fake",
    chat: async (m: ChatMessage[]) => {
      const all = m.map((x) => x.content).join("\n");
      const r = (text: string, promptTokens = 900) => ({ text, promptTokens, outputTokens: 50, seconds: opts.seconds ?? 10 });
      if (all.includes("code word")) return bad === "context" ? r(`{"code": "I don't know"}`, 4096) : r(`{"code": "HERON-42"}`, 12100);
      if (all.includes("SAME specific story")) return r(`{"same": [1]}`);
      if (bad === "json") return r("Sorry, I can't help with that.");
      if (all.includes("Black Friday")) return r(enrichment({ is_article: bad === "judgment", section: "everything-else", interest: 0 }));
      if (all.includes("restoring old orchards")) return r(enrichment({ is_article: false, inbox_kind: "one_own_episode" }));
      if (all.includes("crypto token")) return r(enrichment({ section: "everything-else", hidden_by_rule: "rule-crypto" }));
      if (all.includes("seawall")) return r(enrichment({ section: "current-events", summary: "Residents voted for a seawall." }));
      return r(enrichment({}));
    },
    isLoaded: async () => !unloaded,
    unload: async () => void (unloaded = true),
  };
  return llm;
}

const run = (llm: LlmProvider, previous: CheckReport | null = null, loadedBefore = false) =>
  aiCheck({ llm, model: "fake", numCtx: 16384, server: { version: "1.2.3", digest: "abc123def456", loadedBefore }, previous });
const levels = (r: CheckReport) => Object.fromEntries(r.lines.map((l) => [l.name, l.level]));

describe("broadsheet ai-check", () => {
  it("passes a model that answers everything properly, and unloads it afterwards", async () => {
    const r = await run(fakeModel());
    expect(r.lines.filter((l) => l.level !== "ok")).toEqual([]);
    expect(levels(r)).toMatchObject({ "long newsletters": "ok", "a sales email": "ok", "same-story matching": "ok", unloading: "ok" });
    expect(r.secondsPerItem).toBe(10);
  });

  it("fails when Ollama cuts long prompts short", async () => {
    const r = await run(fakeModel("context"));
    expect(r.lines.find((l) => l.name === "long newsletters")).toMatchObject({ level: "fail", message: expect.stringContaining("cutting long prompts short") });
  });

  it("fails on replies that aren't valid JSON, and warns on a wrong judgment", async () => {
    expect(levels(await run(fakeModel("json")))).toMatchObject({ "a technology article": "fail", "a sales email": "fail" });
    const r = await run(fakeModel("judgment"));
    expect(r.lines.find((l) => l.name === "a sales email")).toMatchObject({ level: "warn", message: expect.stringContaining("is_article true (expected false)") });
  });

  it("warns when it's much slower than the last check, and says what changed", async () => {
    const before = await run(fakeModel());
    const after = await aiCheck({ llm: fakeModel("none", { seconds: 30 }), model: "fake", numCtx: 16384, server: { version: "1.2.4", digest: "999999999999aa", loadedBefore: false }, previous: before });
    expect(after.lines.find((l) => l.name === "speed")).toMatchObject({ level: "warn", message: expect.stringContaining("noticeably slower") });
    expect(after.lines[0]!.message).toBe("Ollama 1.2.3 → 1.2.4; the model's files changed (abc123def456 → 999999999999)");
  });

  it("leaves a model that was already loaded", async () => {
    const r = await run(fakeModel(), null, true);
    expect(r.lines.at(-1)).toMatchObject({ name: "unloading", message: expect.stringContaining("left loaded") });
  });

  it("keeps each report, and finds the last one for the same model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bs-aicheck-"));
    expect(await lastReport(dir, "fake")).toBeNull();
    const first = await run(fakeModel());
    await saveReport(dir, first);
    await saveReport(dir, { ...first, model: "other" });
    expect((await lastReport(dir, "fake"))?.at).toBe(first.at);
  });

  it("builds a long prompt with the code word at its very start", () => {
    const p = longPrompt(12000, "HERON-42");
    expect(p.startsWith("Remember this code word")).toBe(true);
    expect(p.length).toBeGreaterThan(12000 * 4);
  });
});

describe("unloading when other apps use the same model", () => {
  /** A fake Ollama: /api/ps reports an expiry; /api/chat and /api/generate are recorded. */
  function fakeOllama(expiresInMinutes: () => number) {
    const calls: string[] = [];
    const keepAlive: string[] = [];
    const f = (async (input: string | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === "/api/chat") keepAlive.push(JSON.parse(String(init!.body)).keep_alive);
      const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
      if (path === "/api/ps") return json({ models: [{ name: "gemma", expires_at: new Date(Date.now() + expiresInMinutes() * 60_000).toISOString() }] });
      if (path === "/api/chat") return json({ message: { content: "{}" }, prompt_eval_count: 1, eval_count: 1, body: init?.body });
      return json({});
    }) as typeof fetch;
    return { llm: new OllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: "gemma", numCtx: 8192, temperature: 0.2, doFetch: f }), calls, keepAlive };
  }

  it("unloads when nobody else has used it since the agent's last request", async () => {
    const o = fakeOllama(() => 5); // our own 5-minute keep-alive
    await o.llm.chat([{ role: "user", content: "hi" }]);
    expect(await o.llm.unload()).toBe(true);
    expect(o.calls).toContain("/api/generate");
  });

  it("keeps another app's longer keep-alive instead of cutting it short, and then leaves the model loaded", async () => {
    const o = fakeOllama(() => 30); // another app asked for 30 minutes
    await o.llm.chat([{ role: "user", content: "hi" }]);
    expect(Number(o.keepAlive[0]!.replace("s", ""))).toBeGreaterThan(29 * 60);
    expect(await o.llm.unload()).toBe(false);
    expect(o.calls).not.toContain("/api/generate");
  });

  it("leaves it loaded when another app used it after the agent's last request", async () => {
    let minutes = 5;
    const o = fakeOllama(() => minutes);
    await o.llm.chat([{ role: "user", content: "hi" }]);
    expect(o.keepAlive[0]).toBe("300s");
    minutes = 30; // another app's request since
    expect(await o.llm.unload()).toBe(false);
  });
});
