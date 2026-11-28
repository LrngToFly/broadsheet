// Failure alerts (PLAN.md §13): a Mac notification when runs keep failing, and one when they work again. One failed
// run isn't enough (a Wi-Fi blip or a sleeping Mac cuts the odd run short); two in a row is. The same problem is
// announced at most every 6 hours. The reader shows its own banner when the paper is more than 6 hours old.
import { execFile } from "node:child_process";
import type { Db } from "./db/db.ts";

export const REPEAT_HOURS = 6;
const KEY = "alert:runs";

type AlertState = { open: boolean; at: string };
export type Notice = { title: string; message: string };
type RunRow = { started_at: string; errors_json: string };

/** What to announce after a run, given the latest runs (newest first) and what was announced before. */
export function decideAlert(runs: RunRow[], before: AlertState | null, now: Date): { notice: Notice | null; state: AlertState | null } {
  const failed = (r: RunRow | undefined) => Boolean(r) && r!.errors_json !== "[]";
  if (failed(runs[0]) && failed(runs[1])) {
    const stale = !before?.open || now.getTime() - Date.parse(before.at) >= REPEAT_HOURS * 3_600_000;
    if (!stale) return { notice: null, state: before };
    const first = (JSON.parse(runs[0]!.errors_json) as string[])[0] ?? "an error";
    return {
      notice: { title: "The Broadsheet isn't updating", message: `The last runs failed: ${first.slice(0, 140)}. Run broadsheet doctor, or see Admin's Log.` },
      state: { open: true, at: now.toISOString() },
    };
  }
  if (!failed(runs[0]) && before?.open) return { notice: { title: "The Broadsheet is working again", message: "The latest run finished without errors." }, state: null };
  return { notice: null, state: before };
}

/** Show a notification on this Mac (through macOS's own osascript; macOS lists it under Script Editor). */
export function notify(n: Notice): Promise<void> {
  const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-e", `display notification ${q(n.message)} with title ${q(n.title)}`], () => resolve());
  });
}

/** After a run is recorded: announce it if runs keep failing (or have recovered). */
export async function alertAfterRun(db: Db, now = new Date(), show: (n: Notice) => Promise<void> = notify): Promise<Notice | null> {
  const runs = db.prepare("SELECT started_at, errors_json FROM runs WHERE stage != 'dry-run' ORDER BY id DESC LIMIT 2").all() as RunRow[];
  const raw = (db.prepare("SELECT value FROM agent_state WHERE key = ?").get(KEY) as { value: string } | undefined)?.value;
  const { notice, state } = decideAlert(runs, raw ? (JSON.parse(raw) as AlertState) : null, now);
  if (state) db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)").run(KEY, JSON.stringify(state));
  else db.prepare("DELETE FROM agent_state WHERE key = ?").run(KEY);
  if (notice) await show(notice);
  return notice;
}
