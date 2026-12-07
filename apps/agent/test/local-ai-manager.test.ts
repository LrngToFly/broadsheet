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
