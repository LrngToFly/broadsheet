// Stage A for email (PLAN.md §3.6 steps 2, 3, 5 and 7): fetch new newsletters, decide what to do with
// each, file them in Outlook, and save the cleaned article for Gemma. Feeds and publishing come in M4.
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../backup.ts";
import type { Config } from "@broadsheet/shared";
import type { Db } from "../db/db.ts";
import { transaction } from "../db/db.ts";
import { parseEmail, platformOf } from "../content/email.ts";
import { cleanArticle, stripTracking } from "../content/clean.ts";
import type { Mail, MessageSummary } from "../microsoft/mail.ts";
import { afterFiling } from "./split.ts";
import { extractCartoon } from "../content/cartoon.ts";
import { classify, matchSource, newSourceFor, splitSenderName, type Decision, type RuleRow, type SourceRow } from "./classify.ts";

export type MailPort = Pick<Mail, "list" | "mime" | "move" | "markRead">;

export type EmailOutcome = {
  subject: string;
  from: string;
  decision: Decision;
  /** Where the email goes: a section name, "_Sorting", "Deleted Items" or "stays in Inbox". */
  destination: string;
  source: string;
  newSource: boolean;
  words: number;
  /** Split into this many briefs or articles (a roundup or multi-section newsletter). */
  pieces?: number;
  error?: string;
};

export type StageAEmailResult = { outcomes: EmailOutcome[]; counts: Record<string, number> };

export const itemIdFor = (messageId: string) => createHash("sha256").update(messageId).digest("base64url").slice(0, 16);
export const seenKey = (messageId: string) => `mail:${messageId}`;

export function loadSources(db: Db): SourceRow[] {
  // A newsletter switched to its feed keeps its email match, so emails still sent before you unsubscribe count as it.
  return (db.prepare("SELECT id, match_json, status, fixed_section_id FROM sources WHERE channel = 'email' OR match_json IS NOT NULL").all() as any[]).map((r) => ({
    id: r.id,
    match: r.match_json ? JSON.parse(r.match_json) : null,
    status: r.status,
    fixedSectionId: r.fixed_section_id,
  }));
}

export function loadRules(db: Db): RuleRow[] {
  const rows = db.prepare("SELECT * FROM rules WHERE status = 'active' AND kind IN ('check', 'include')").all() as any[];
  return rows.map((r) =>
    r.kind === "check"
      ? { id: r.id, kind: "check", match: r.match_mode, conditions: JSON.parse(r.conditions_json), sourceId: r.source_id, mail: r.mail_action }
      : { id: r.id, kind: "include", match: r.match_mode, conditions: JSON.parse(r.conditions_json), sourceId: r.source_id, sectionId: r.section_id },
  );
}

export function folderIds(db: Db) {
  const state = (key: string) => (db.prepare("SELECT value FROM agent_state WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  const sections = new Map((db.prepare("SELECT id, name, mail_folder_id FROM sections").all() as any[]).map((s) => [s.id as string, s as { id: string; name: string; mail_folder_id: string | null }]));
  return { sorting: state("folder:_sorting"), add: state("folder:_add"), sections };
}

/** What the rules look at for one email (classify.ts). */
export function emailFacts(email: Awaited<ReturnType<typeof parseEmail>>, article: ReturnType<typeof cleanArticle>, from: string, fromAddFolder: boolean) {
  return {
    sender: email.from.address || from,
    senderName: email.from.name,
    subject: email.subject,
    listId: email.listId,
    hasListUnsubscribe: email.hasListUnsubscribe,
    platform: platformOf(email),
    text: article.text,
    wordCount: article.wordCount,
    links: article.links,
    fromAddFolder,
  };
}

/** Older Inbox mail handled per run: a big pile (from Junk, or a new install) is filed over several runs. */
export const OLDER_PER_RUN = 50;
const olderFailedKey = (id: string) => `older-failed:${id}`;

/**
 * Inbox mail that's past the paper's window but was never looked at: moved in from Junk, say, or it arrived while the
 * Mac was off. It's filed like the rest, just not shown. Newest first, a batch per run. One that failed waits a day
 * before it's tried again: unlike new mail it never ages out, so it would otherwise fail every run.
 */
function olderUnseen(db: Db, inbox: MessageSummary[], since: Date, now: Date, isSeen: (id: string) => boolean): MessageSummary[] {
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const failedLately = (id: string) => {
    const at = (db.prepare("SELECT value FROM agent_state WHERE key = ?").get(olderFailedKey(id)) as { value: string } | undefined)?.value;
    return Boolean(at && at > dayAgo);
  };
  return inbox
    .filter((m) => m.internetMessageId && new Date(m.receivedDateTime) < since && !isSeen(m.internetMessageId) && !failedLately(m.id))
    .sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime))
    .slice(0, OLDER_PER_RUN);
}

/**
 * "Seen" is forgotten after 90 days (publish.ts). Renew it for mail that's still in the Inbox, so what was left there,
 * or what you dragged back, isn't taken for unseen older mail one day.
 */
function keepSeen(db: Db, inbox: MessageSummary[], now: Date): void {
  const monthAgo = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const renew = db.prepare("UPDATE seen SET first_seen_at = ? WHERE key = ? AND first_seen_at < ?");
  transaction(db, () => {
    for (const m of inbox) if (m.internetMessageId) renew.run(now.toISOString(), seenKey(m.internetMessageId), monthAgo);
  });
}

/** Has this sender, under this name, sent a newsletter before this email? From the mail log (90 days). The name matters:
 *  one address can send several newsletters, each with its own welcome email. */
export function sentBefore(db: Db, f: { sender: string; senderName: string }, receivedAt: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM mail_log WHERE sender = ? AND sender_name IS ? AND received_at < ? AND decision != 'skip' LIMIT 1").get(f.sender, f.senderName || null, receivedAt),
  );
}

export async function stageAEmail(opts: {
  mail: MailPort;
  db: Db;
  config: Config;
  contentDir: string;
  dryRun: boolean;
  now?: Date;
  log?: (line: string) => void;
}): Promise<StageAEmailResult> {
  const { mail, db, config, dryRun } = opts;
  const now = opts.now ?? new Date();
  const folders = folderIds(db);
  if (!folders.sorting || !folders.add) throw new Error("The Outlook folders aren't set up yet. Run: broadsheet folders --create");

  const sources = loadSources(db);
  const rules = loadRules(db);
  const since = new Date(now.getTime() - config.retention.days * 24 * 3600 * 1000);
  const isSeen = (messageId: string) => Boolean(db.prepare("SELECT 1 FROM seen WHERE key = ?").get(seenKey(messageId)));

  // The newsletter account's whole Inbox, so older newsletters are filed too. A shared mailbox can hold years of
  // personal mail, so there only the paper's window is read (`broadsheet backfill` does the rest, when you ask).
  const inbox = await mail.list("inbox", config.mailbox.mode === "dedicated" ? undefined : since);
  if (!dryRun) keepSeen(db, inbox, now);
  await repairStranded(db, mail, inbox, opts.contentDir, isSeen, opts.log, now);
  const queue: { m: MessageSummary; fromAdd: boolean }[] = [
    ...(await mail.list(folders.add)).map((m) => ({ m, fromAdd: true })),
    ...inbox.filter((m) => new Date(m.receivedDateTime) >= since && !isSeen(m.internetMessageId)).map((m) => ({ m, fromAdd: false })),
    ...olderUnseen(db, inbox, since, now, isSeen).map((m) => ({ m, fromAdd: false })),
  ];

  const outcomes: EmailOutcome[] = [];
  const counts: Record<string, number> = { included: 0, skipped: 0, hidden: 0, errors: 0, newSources: 0 };

  for (const { m, fromAdd } of queue) {
    const from = m.from?.emailAddress?.address?.toLowerCase() ?? "";
    const tooOld = new Date(m.receivedDateTime) < since; // filed, but not in the paper
    try {
      const email = await parseEmail(await mail.mime(m.id));
      const article = cleanArticle(email.html, email.text, { title: email.subject, listPost: email.listPost });
      const base = emailFacts(email, article, from, fromAdd);
      const facts = { ...base, sentBefore: sentBefore(db, base, m.receivedDateTime) };

      let source = matchSource(facts, sources);
      let created: ReturnType<typeof newSourceFor> | null = null;
      if (!source) {
        created = newSourceFor(facts, new Set(sources.map((s) => s.id)));
        source = { id: created.id, match: created.match, status: "new", fixedSectionId: null };
      }

      let decision = classify(facts, { mode: config.mailbox.mode, source, rules });
      // A Check rule keeps things out of the paper, and older mail isn't going there: leave it, rather than delete
      // something you may have just moved to the Inbox.
      if (tooOld && decision.action === "hide") decision = { action: "skip", why: `${decision.why}, older mail` };
      const sectionName = (id: string | null) => (id ? (folders.sections.get(id)?.name ?? id) : "_Sorting");
      const destination =
        decision.action === "include" ? sectionName(decision.sectionId)
        : decision.action === "hide" ? (decision.mail === "deleted-items" ? "Deleted Items" : "stays in Inbox")
        : "stays in Inbox";
      // A skipped email doesn't create a source.
      if (decision.action === "skip") created = null;

      outcomes.push({
        subject: email.subject, from: facts.sender, decision, source: source.id, newSource: Boolean(created), words: article.wordCount,
        destination: tooOld && decision.action === "include" ? `${destination} (older than ${config.retention.days} days: filed, not in the paper)` : destination,
      });
      counts[decision.action === "include" ? "included" : decision.action === "skip" ? "skipped" : "hidden"]!++;
      if (created) {
        counts.newSources!++;
        sources.push(source);
      }
      if (dryRun) continue;

      // Record first, then move. If the move fails, undo the record so the next run tries again.
      const nowIso = now.toISOString();
      const itemId = itemIdFor(email.messageId);
      // The same post may already be here from a feed you follow (PLAN.md §3.4): keep the fuller version.
      const dupe = article.canonicalUrl
        ? (db.prepare("SELECT id, word_count FROM items WHERE url = ? AND channel = 'feed'").get(article.canonicalUrl) as { id: string; word_count: number } | undefined)
        : undefined;
      const keep = decision.action !== "skip" && !(dupe && dupe.word_count > article.wordCount);
      const targetFolder =
        decision.action === "include" ? (decision.sectionId ? folders.sections.get(decision.sectionId)?.mail_folder_id : folders.sorting)
        : decision.action === "hide" && decision.mail === "deleted-items" ? "deleteditems"
        : fromAdd ? folders.sorting // a skipped/kept-in-Inbox decision never applies to _Add, but be safe
        : null;
      if (decision.action === "include" && !targetFolder) throw new Error(`no Outlook folder for section ${decision.sectionId}`);

      transaction(db, () => {
        if (created) {
          db.prepare("INSERT INTO sources (id, channel, display_name, match_json, platform, status, origin, created_at, last_post_at) VALUES (?, 'email', ?, ?, ?, 'new', 'auto', ?, ?)")
            .run(created.id, created.displayName, JSON.stringify(created.match), facts.platform, nowIso, m.receivedDateTime);
        } else if (keep) {
          db.prepare("UPDATE sources SET last_post_at = max(coalesce(last_post_at, ''), ?) WHERE id = ?").run(m.receivedDateTime, source.id);
        }
        if (decision.action !== "skip" && email.listUnsubscribe) db.prepare("UPDATE sources SET unsubscribe_url = ? WHERE id = ?").run(email.listUnsubscribe, source.id);
        if (keep && dupe) db.prepare("DELETE FROM items WHERE id = ?").run(dupe.id);
        if (keep) {
          const { author } = splitSenderName(email.from.name);
          db.prepare(
            `INSERT OR REPLACE INTO items (id, source_id, channel, message_id, internet_message_id, mail_folder_id, title, author, published_at, url,
               content_origin, opening, word_count, section_id, section_source, hidden_by, ai_status, created_at, sender, list_id)
             VALUES (?, ?, 'email', ?, ?, ?, ?, ?, ?, ?, 'email', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            itemId, source.id, m.id, email.messageId, targetFolder ?? null, email.subject, author, m.receivedDateTime, article.canonicalUrl,
            article.opening, article.wordCount,
            decision.action === "include" ? decision.sectionId : null,
            decision.action === "include" && decision.sectionFrom ? "fixed" : null,
            decision.action === "hide" ? decision.ruleId : null,
            decision.action === "hide" ? "skipped" : "pending",
            nowIso,
            facts.sender,
            facts.listId,
          );
          if (decision.action === "hide") db.prepare("INSERT OR IGNORE INTO rule_hits (rule_id, item_id, at) VALUES (?, ?, ?)").run(decision.ruleId, itemId, nowIso);
        }
        // Outlook's id for the email is what the next run checks; it's normally the same as the one in the email.
        for (const id of new Set([email.messageId, m.internetMessageId || email.messageId])) {
          db.prepare("INSERT OR IGNORE INTO seen (key, first_seen_at) VALUES (?, ?)").run(seenKey(id), nowIso);
        }
        db.prepare("DELETE FROM agent_state WHERE key = ?").run(olderFailedKey(m.id));
        // The mail log (90 days): for testing rules against recent mail, and the skipped-mail list.
        db.prepare(
          `INSERT OR REPLACE INTO mail_log (message_key, message_id, received_at, sender, sender_name, subject, list_id, word_count, links_json, source_id, decision, why, rule_id, item_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          email.messageId, m.id, m.receivedDateTime, facts.sender, facts.senderName || null, facts.subject, facts.listId, facts.wordCount,
          JSON.stringify([...new Set(facts.links.map(stripTracking))].slice(0, 50)), decision.action === "skip" ? null : source.id,
          decision.action, decision.why, decision.action === "hide" ? decision.ruleId : null, keep ? itemId : null,
        );
      });

      const dir = join(opts.contentDir, itemId);
      try {
        if (keep) {
          await mkdir(dir, { recursive: true });
          await writeFileAtomic(join(dir, "article.html"), article.html);
          await writeFileAtomic(join(dir, "article.txt"), article.text);
        }
        if (targetFolder) {
          await mail.move(m.id, targetFolder);
          if (config.mailbox.markFiledAsRead && decision.action === "include" && !m.isRead) await mail.markRead(m.id);
        }
      } catch (e) {
        transaction(db, () => {
          db.prepare("DELETE FROM items WHERE id = ?").run(itemId);
          db.prepare("DELETE FROM seen WHERE key IN (?, ?)").run(seenKey(email.messageId), seenKey(m.internetMessageId));
          db.prepare("DELETE FROM mail_log WHERE message_key = ?").run(email.messageId);
          if (created) db.prepare("DELETE FROM sources WHERE id = ?").run(created.id);
        });
        await rm(dir, { recursive: true, force: true });
        throw e;
      }
      // A roundup or multi-section newsletter becomes its pieces (PLAN.md §4.4). If that goes wrong it's
      // still in the paper as one article.
      // Too old for the paper: it's only filed, so there's nothing to split.
      if (keep && decision.action === "include" && !tooOld) {
        // A cartoon of the day, from a newsletter set to show its cartoons: kept with the item for Everything Else.
        const showsCartoons = (db.prepare("SELECT cartoon FROM sources WHERE id = ?").get(source.id) as { cartoon: number } | undefined)?.cartoon === 1;
        const cartoon = showsCartoons ? extractCartoon(article.html) : null;
        if (cartoon) db.prepare("UPDATE items SET cartoon_json = ? WHERE id = ?").run(JSON.stringify(cartoon), itemId);
        const n = await afterFiling(db, opts.contentDir, itemId, source.id, article.html, nowIso, { subject: email.subject, receivedAt: m.receivedDateTime }).catch((e: Error) => (opts.log?.(`Couldn't split "${email.subject}": ${e.message}`), 0));
        if (n) outcomes.at(-1)!.pieces = n;
      }
    } catch (e) {
      counts.errors!++;
      if (tooOld && !fromAdd && !dryRun) db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)").run(olderFailedKey(m.id), now.toISOString());
      outcomes.push({ subject: m.subject, from, decision: { action: "skip", why: "error" }, destination: "stays where it is", source: "-", newSource: false, words: 0, error: (e as Error).message });
    }
  }
  return { outcomes, counts };
}

/**
 * After a power cut mid-run: an email can be recorded (and so "seen") but still in the Inbox, because the cut came
 * between saving its record and moving it; or its article text was never written. Each is repaired once, on a later
 * run: an email whose text is missing is forgotten so it's read again from scratch; one whose text is there is moved
 * to the folder its record says. Only emails recorded in the last day, and only once each, so an email you drag
 * back to the Inbox yourself isn't fought over.
 */
export async function repairStranded(
  db: Db,
  mail: Pick<MailPort, "move">,
  inbox: MessageSummary[],
  contentDir: string,
  isSeen: (internetMessageId: string) => boolean,
  log?: (line: string) => void,
  now = new Date(),
): Promise<number> {
  const { access } = await import("node:fs/promises");
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  let n = 0;
  for (const m of inbox) {
    if (!m.internetMessageId || !isSeen(m.internetMessageId)) continue;
    const it = db
      .prepare("SELECT id, mail_folder_id, created_at FROM items WHERE (message_id = ? OR internet_message_id = ?) AND parent_id IS NULL")
      .get(m.id, m.internetMessageId) as { id: string; mail_folder_id: string | null; created_at: string } | undefined;
    if (!it || it.created_at < dayAgo || !it.mail_folder_id || it.mail_folder_id === "inbox") continue; // skipped, old, or meant to stay
    const onceKey = `repaired:${m.internetMessageId}`;
    if (db.prepare("SELECT 1 FROM agent_state WHERE key = ?").get(onceKey)) continue;
    db.prepare("INSERT OR REPLACE INTO agent_state (key, value) VALUES (?, ?)").run(onceKey, now.toISOString());
    const hasText = await access(join(contentDir, it.id, "article.txt")).then(() => true, () => false);
    if (!hasText) {
      transaction(db, () => {
        db.prepare("DELETE FROM items WHERE id = ? OR parent_id = ?").run(it.id, it.id);
        db.prepare("DELETE FROM seen WHERE key = ?").run(seenKey(m.internetMessageId));
        db.prepare("DELETE FROM mail_log WHERE message_key = ?").run(m.internetMessageId);
      });
      log?.(`Repaired "${m.subject}": its text was missing (a run was cut off), so it's read again.`);
    } else {
      await mail.move(m.id, it.mail_folder_id).then(
        () => log?.(`Repaired "${m.subject}": filed it (a run was cut off before moving it).`),
        (e: Error) => log?.(`Couldn't file "${m.subject}" after a cut-off run: ${e.message}`),
      );
    }
    n++;
  }
  return n;
}
