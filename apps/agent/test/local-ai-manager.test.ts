import { describe, expect, it } from "vitest";
import { managerChoice } from "../src/ai/local-ai-manager.ts";

const file = (apps: unknown) => () => JSON.stringify({ apps });
const missing = () => { throw new Error("ENOENT"); };
const env = (e: Record<string, string> = {}) => ({ LOCAL_AI_MANAGER_APPS: "/x/apps.json", ...e }) as NodeJS.ProcessEnv;

describe("the model chosen in Local AI Manager", () => {
  it("LOCAL_AI_MODEL wins (the manager trying a model)", () => {
    expect(managerChoice(env({ LOCAL_AI_MODEL: "gemma4:4b" }), file([{ id: "the-broadsheet", model: "gemma4:12b" }])))
      .toEqual({ model: "gemma4:4b", from: "LOCAL_AI_MODEL" });
  });
  it("then this app's entry in apps.json", () => {
    expect(managerChoice(env(), file([{ id: "other", model: "x" }, { id: "the-broadsheet", model: "qwen3:8b" }])))
      .toEqual({ model: "qwen3:8b", from: "Local AI Manager" });
  });
  it("no choice when the entry has no model, the file is missing or broken", () => {
    expect(managerChoice(env(), file([{ id: "the-broadsheet", models: ["gemma4:12b"] }]))).toBeNull();
    expect(managerChoice(env(), missing)).toBeNull();
    expect(managerChoice(env(), () => "{not json")).toBeNull();
  });
  it("a separate data folder ignores the manager", () => {
    expect(managerChoice({ BROADSHEET_HOME: "/tmp/b" } as NodeJS.ProcessEnv, file([{ id: "the-broadsheet", model: "x" }]))).toBeNull();
  });
});

describe("usage recording", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { recordUsage, recordingUsage, usageLine } = await import("../src/ai/local-ai-manager.ts");
  const setup = (until: Date | null) => {
    const dir = mkdtempSync(join(tmpdir(), "lam-"));
    mkdirSync(join(dir, "usage"));
    if (until) writeFileSync(join(dir, "usage", "the-broadsheet.capture.json"), JSON.stringify({ until: until.toISOString() }));
    return { env: { LOCAL_AI_MANAGER_APPS: join(dir, "apps.json") } as NodeJS.ProcessEnv, lines: join(dir, "usage", "the-broadsheet.jsonl") };
  };
  const reply = { prompt_eval_count: 3000, eval_count: 200, eval_duration: 20e9, load_duration: 4.2e9, total_duration: 30e9 };

  it("records numbers only while recording is on", () => {
    const on = setup(new Date(Date.now() + 86400_000));
    recordUsage("gemma4:12b", 16384, reply, on.env);
    const line = JSON.parse(readFileSync(on.lines, "utf8").trim());
    expect(line).toMatchObject({ v: 1, model: "gemma4:12b", numCtx: 16384, promptTokens: 3000, outputTokens: 200, seconds: 30, loadSeconds: 4.2, tokensPerSecond: 10 });
    expect(Object.keys(line).sort()).toEqual(["day", "loadSeconds", "model", "numCtx", "outputTokens", "promptTokens", "seconds", "tokensPerSecond", "v"]);
    expect(line.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(statSync(on.lines).mode & 0o777).toBe(0o600);
  });
  it("records nothing when off, ended, or for checks", () => {
    const ended = setup(new Date(Date.now() - 1000));
    recordUsage("m", 1, reply, ended.env);
    expect(existsSync(ended.lines)).toBe(false);
    const none = setup(null);
    expect(recordingUsage(none.env)).toBe(false);
    const on = setup(new Date(Date.now() + 86400_000));
    recordUsage("m", 1, reply, { ...on.env, LOCAL_AI_USAGE: "off" });
    expect(existsSync(on.lines)).toBe(false);
  });
  it("a missing reply field doesn't break the line", () => {
    expect(usageLine("m", 1, {})).toMatchObject({ promptTokens: 0, outputTokens: 0, tokensPerSecond: null });
  });
});
