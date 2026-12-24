// Filing older newsletters on demand (docs/phase-4.md S4; PLAN.md §12 question 11). In a newsletter account the regular
// runs do this by themselves, a batch at a time (stage-a-email.ts). In a shared mailbox they read only the last few
// days, so older newsletters wait for this; --dry-run is also a preview in either. `broadsheet backfill --days N` decides about each of those with the same rules as the regular runs, and
// moves the newsletters into _Add. From there the regular runs file each into its section's folder (a fixed section
// straight away, otherwise once Gemma has picked one) and create its source, but never put it in the paper:
// mail in _Add older than the window is filed, not shown. Account mail and anything a rule skips stays in the Inbox.
import type { Config } from "@broadsheet/shared";
import type { Db } from "../db/db.ts";
import { parseEmail } from "../content/email.ts";
import { cleanArticle } from "../content/clean.ts";
import { classify, matchSource, newSourceFor } from "./classify.ts";
import { emailFacts, folderIds, loadRules, loadSources, seenKey, sentBefore, type MailPort } from "./stage-a-email.ts";

export const BACKFILL_DEFAULT_DAYS = 30;
export const BACKFILL_MAX_DAYS = 365;

export type BackfillEmail = { subject: string; from: string; receivedAt: string; move: boolean; why: string };
export type BackfillResult = { considered: number; moved: number; left: number; emails: BackfillEmail[] };

export async function backfill(opts: {
  mail: MailPort;
  db: Db;
  config: Config;
  days: number;
  now?: Date;
  /** Only say what it would do. */
  dryRun: boolean;
  log?: (line: string) => void;
}): Promise<BackfillResult> {
  const { mail, db, config } = opts;
  if (!Number.isInteger(opts.days) || opts.days < 1 || opts.days > BACKFILL_MAX_DAYS) throw new Error(`--days takes 1 to ${BACKFILL_MAX_DAYS}.`);
  const now = opts.now ?? new Date();
  const folders = folderIds(db);
  if (!folders.add) throw new Error("The Outlook folders aren't set up yet. Run: broadsheet folders --create");

  // Older than what the regular runs collect, and no older than you asked for.
  const windowStart = new Date(now.getTime() - config.retention.days * 86_400_000);
  const from = new Date(now.getTime() - opts.days * 86_400_000);
  if (from >= windowStart) return { considered: 0, moved: 0, left: 0, emails: [] };
  const seen = (id: string) => Boolean(db.prepare("SELECT 1 FROM seen WHERE key = ?").get(seenKey(id)));
  const older = (await mail.list("inbox", from)).filter((m) => new Date(m.receivedDateTime) < windowStart && !seen(m.internetMessageId));

  const sources = loadSources(db);
  const rules = loadRules(db);
  const result: BackfillResult = { considered: older.length, moved: 0, left: 0, emails: [] };
  for (const m of older.sort((a, b) => a.receivedDateTime.localeCompare(b.receivedDateTime))) {
    const sender = m.from?.emailAddress?.address?.toLowerCase() ?? "";
    let entry: BackfillEmail;
    try {
      const email = await parseEmail(await mail.mime(m.id));
      const article = cleanArticle(email.html, email.text, { title: email.subject, listPost: email.listPost });
      const base = emailFacts(email, article, sender, false);
      const facts = { ...base, sentBefore: sentBefore(db, base, m.receivedDateTime) };
      let source = matchSource(facts, sources);
      if (!source) {
        // Not created here: the regular run creates it when it files the email. Remembered so the same
        // newsletter's other emails count as one source while deciding.
        const created = newSourceFor(facts, new Set(sources.map((s) => s.id)));
        source = { id: created.id, match: created.match, status: "new", fixedSectionId: null };
        sources.push(source);
      }
      const decision = classify(facts, { mode: config.mailbox.mode, source, rules });
      const move = decision.action === "include";
      entry = { subject: email.subject, from: facts.sender, receivedAt: m.receivedDateTime, move, why: decision.why };
      if (move && !opts.dryRun) await mail.move(m.id, folders.add);
    } catch (e) {
      entry = { subject: m.subject ?? "(no subject)", from: sender, receivedAt: m.receivedDateTime, move: false, why: `error: ${(e as Error).message}` };
    }
    result.emails.push(entry);
    if (entry.move) result.moved++;
    else result.left++;
    opts.log?.(`${entry.move ? (opts.dryRun ? "would file" : "→ _Add") : "stays"}  ${entry.receivedAt.slice(0, 10)}  ${entry.subject}  (${entry.why})`);
  }
  return result;
}
