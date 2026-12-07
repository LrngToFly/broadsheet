// Which model the agent uses, as chosen in Local AI Manager (~/Developer/Local AI Manager), the Mac app that
// tests every app that shares Ollama on this Mac and lets you switch an app to another model.
// The order, first one set wins:
//   1. LOCAL_AI_MODEL: the manager sets it to try a model with `pnpm ai-check` without changing anything
//   2. the "model" of this app's entry in the manager's apps.json
//   3. Admin's setting, then the config file (ai.model)
// The agent never writes apps.json. A separate data folder (BROADSHEET_HOME) is a separate instance, so it
// ignores the manager's choice.
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "@broadsheet/shared";

export const APP_ID = "the-broadsheet";

export function registryFile(env: NodeJS.ProcessEnv = process.env) {
  return env.LOCAL_AI_MANAGER_APPS ?? join(homedir(), "Library", "Application Support", "Local AI Manager", "apps.json");
}

export type ModelChoice = { model: string; from: "LOCAL_AI_MODEL" | "Local AI Manager" };

/** The model Local AI Manager chose for this app, or null to keep Admin's setting or the config file's. */
export function managerChoice(env: NodeJS.ProcessEnv = process.env, read = (f: string) => readFileSync(f, "utf8")): ModelChoice | null {
  const fromEnv = env.LOCAL_AI_MODEL?.trim();
  if (fromEnv) return { model: fromEnv, from: "LOCAL_AI_MODEL" };
  if (env.BROADSHEET_HOME && !env.LOCAL_AI_MANAGER_APPS) return null;
  try {
    const apps = (JSON.parse(read(registryFile(env))) as { apps?: { id?: unknown; model?: unknown }[] }).apps ?? [];
    const model = apps.find((a) => a.id === APP_ID)?.model;
    return typeof model === "string" && model.trim() ? { model: model.trim(), from: "Local AI Manager" } : null;
  } catch {
    return null; // no manager on this Mac, or its file can't be read: keep the agent's own setting
  }
}

/** The config with the manager's model choice on top. Read on every run, so a change applies from the next run. */
export function withManagerChoice(config: Config, env: NodeJS.ProcessEnv = process.env): Config {
  const choice = managerChoice(env);
  return choice ? { ...config, ai: { ...config.ai, model: choice.model } } : config;
}

// ---- Usage recording ------------------------------------------------------------------------------------------
// While recording is turned on for this app in Local AI Manager (usage/<id>.capture.json holds an end time),
// each AI request adds one line of numbers to usage/<id>.jsonl: no prompts, replies, titles or senders, and the
// date only to the day. The manager turns the lines into a summary when recording ends and deletes them.
// Checks and evals set LOCAL_AI_USAGE=off: made-up samples aren't real usage. Recording never stops AI work.

export type OllamaReply = {
  prompt_eval_count?: number; eval_count?: number; eval_duration?: number; load_duration?: number; total_duration?: number;
};

export function usagePaths(env: NodeJS.ProcessEnv = process.env) {
  const dir = join(dirname(registryFile(env)), "usage");
  return { dir, capture: join(dir, `${APP_ID}.capture.json`), lines: join(dir, `${APP_ID}.jsonl`) };
}

/** Is recording on now? Read before each request, so it stops on time even if the manager isn't running. */
export function recordingUsage(env: NodeJS.ProcessEnv = process.env, now = new Date()): boolean {
  if (env.LOCAL_AI_USAGE === "off") return false;
  if (env.BROADSHEET_HOME && !env.LOCAL_AI_MANAGER_APPS) return false;
  try {
    const until = Date.parse((JSON.parse(readFileSync(usagePaths(env).capture, "utf8")) as { until?: string }).until ?? "");
    return Number.isFinite(until) && until > now.getTime();
  } catch {
    return false;
  }
}

/** One request's numbers, in the shape every app shares. */
export function usageLine(model: string, numCtx: number, r: OllamaReply, now = new Date()) {
  const s = (ns?: number) => (ns ? Math.round(ns / 1e6) / 1000 : 0);
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return {
    v: 1, day, model, numCtx,
    promptTokens: r.prompt_eval_count ?? 0,
    outputTokens: r.eval_count ?? 0,
    seconds: s(r.total_duration),
    loadSeconds: s(r.load_duration),
    tokensPerSecond: r.eval_count && r.eval_duration ? Math.round((r.eval_count / (r.eval_duration / 1e9)) * 10) / 10 : null,
  };
}

export function recordUsage(model: string, numCtx: number, reply: OllamaReply, env: NodeJS.ProcessEnv = process.env) {
  try {
    if (!recordingUsage(env)) return;
    appendFileSync(usagePaths(env).lines, JSON.stringify(usageLine(model, numCtx, reply)) + "\n", { mode: 0o600 });
  } catch {
    // a full disk or a missing folder must not stop the agent's work
  }
}
