// Which model the agent uses, as chosen in Local AI Manager (~/Developer/Local AI Manager), the Mac app that
// tests every app that shares Ollama on this Mac and lets you switch an app to another model.
// The order, first one set wins:
//   1. LOCAL_AI_MODEL: the manager sets it to try a model with `pnpm ai-check` without changing anything
//   2. the "model" of this app's entry in the manager's apps.json
//   3. Admin's setting, then the config file (ai.model)
// The agent never writes apps.json. A separate data folder (BROADSHEET_HOME) is a separate instance, so it
// ignores the manager's choice.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
