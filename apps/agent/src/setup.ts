// Setting up a new copy (docs/phase-4.md, docs/DEPLOY.md).

/** Your fork's reader address from its GitHub remote: github.com/<owner>/<repo> → https://<owner>.github.io/<repo>/
 *  (GitHub Pages lowercases the owner; the repository name is kept as it is). */
export function readerUrlFromRemote(remote: string): string | null {
  const m = remote.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `https://${m[1]!.toLowerCase()}.github.io/${m[2]}/` : null;
}

// ---- broadsheet doctor's setup checks (docs/phase-4.md S5): each finding says what to do about a problem ----------

export type Finding = { level: "ok" | "fail" | "note"; message: string };
const ok = (message: string): Finding => ({ level: "ok", message });
const fail = (message: string): Finding => ({ level: "fail", message });
const note = (message: string): Finding => ({ level: "note", message });

/** The reader website: it loads, has its sign-in page, and was built with this copy's Microsoft client ID. */
export async function checkReader(readerUrl: string | undefined, clientId: string, doFetch: typeof fetch = fetch): Promise<Finding[]> {
  if (!readerUrl) return [note('no reader address in the config file ("readerUrl"); broadsheet init --reader-url <address> sets it. Admin\'s "Open the Broadsheet" needs it.')];
  const base = readerUrl.endsWith("/") ? readerUrl : `${readerUrl}/`;
  const get = (u: string) => doFetch(u, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  const page = await get(base);
  if (!page?.ok) {
    return [fail(`${base} ${page ? `answers ${page.status}` : "can't be reached"}. In your fork on GitHub: Settings → Pages → Source "GitHub Actions", then Actions → "Deploy reader to GitHub Pages" → Run workflow (docs/DEPLOY.md step 3).`)];
  }
  const out = [ok(`${base} is up`)];
  const html = await page.text();
  const script = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/)?.[1];
  const js = script ? await get(new URL(script, base).toString()) : null;
  if (!js?.ok) out.push(note("couldn't read the reader's code to check its client ID"));
  else if ((await js.text()).includes(clientId)) out.push(ok("built with this copy's Microsoft client ID"));
  else {
    out.push(fail(`the reader wasn't built with this copy's client ID, so signing in will fail. In your fork: Settings → Secrets and variables → Actions → Variables: ENTRA_CLIENT_ID = the client ID in your config file; then run "Deploy reader to GitHub Pages" again.`));
  }
  const redirect = await get(`${base}redirect.html`);
  if (redirect?.ok) out.push(ok("its sign-in page (redirect.html) is there"));
  else out.push(fail(`${base}redirect.html is missing, so signing in can't finish. Run "Deploy reader to GitHub Pages" again.`));
  return out;
}

/** The scheduled job still points at this folder (it breaks if the folder is moved or renamed). */
export function checkSchedulePaths(plist: string | null, cliPath: string, exists: (p: string) => boolean): Finding[] {
  if (plist === null) return [];
  const args = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
  const cli = args.find((a) => a.endsWith("/cli.ts"));
  if (!cli || !exists(cli)) return [fail(`the schedule runs ${cli ?? "an unknown program"}, which isn't there any more (was the folder moved?). Run: broadsheet install`)];
  if (cli !== cliPath) return [note(`the schedule runs the copy in ${cli.replace(/\/apps\/agent\/src\/cli\.ts$/, "")}, not this one. To use this one, run: broadsheet install`)];
  return [ok("the schedule runs this folder's agent")];
}

/** The last runs: recent, and finishing without errors. */
export function checkRuns(runs: { started_at: string; finished_at: string | null; errors_json: string }[], scheduled: boolean, now: Date): Finding[] {
  const last = runs[0];
  if (!last) return [note("no runs yet; the first runs within 15 minutes of broadsheet install (or now: broadsheet run)")];
  const minutes = Math.round((now.getTime() - Date.parse(last.started_at)) / 60_000);
  const out: Finding[] = [];
  const ago = minutes < 120 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
  if (scheduled && minutes > 60) out.push(fail(`the last run was ${ago}. Is the Mac asleep, or the schedule stopped? Check System Settings → Energy, then: broadsheet status`));
  else out.push(ok(`last run ${ago}`));
  const failed = runs.slice(0, 4).filter((r) => r.errors_json !== "[]");
  if (failed.length) {
    const first = (JSON.parse(failed[0]!.errors_json) as string[])[0] ?? "an error";
    out.push(note(`${failed.length} of the last ${Math.min(4, runs.length)} runs had errors, most recently: ${first.slice(0, 160)}. The log: ~/Library/Logs/Broadsheet/agent.log`));
  }
  return out;
}

/** Daily backups: the newest isn't more than two days old. */
export function checkBackups(dates: string[], today: string, problem: string | null): Finding[] {
  if (problem) return [fail(`the database was found damaged: ${problem}. Restore a backup (Admin → Data, or broadsheet restore)`)];
  const newest = [...dates].sort().at(-1);
  if (!newest) return [note("no backups yet; one is made on the first run each day")];
  const days = Math.round((Date.parse(today) - Date.parse(newest)) / 86_400_000);
  if (days > 2) return [fail(`the newest backup is from ${newest}, ${days} days ago: runs aren't happening. Check the schedule (broadsheet status)`)];
  return [ok(`${dates.length} daily backup${dates.length === 1 ? "" : "s"}, the newest from ${newest}`)];
}
