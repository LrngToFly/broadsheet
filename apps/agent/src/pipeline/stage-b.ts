// Stage B (PLAN.md §3.6 steps 9-10 and §6.2): while you're away from the Mac, Gemma reads each pending
// item: summary, key points, section, tags, interest, "why it's here", and your Instruction rules. Then the
// email is filed from _Sorting into its section folder. Between items the agent checks again whether you're
// back, and if you are it finishes that item and stops.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Config, InboxKind } from "@broadsheet/shared";
import type { Db } from "../db/db.ts";
import type { ActivitySample } from "../activity.ts";
import { aiMayRun, onlyBecauseActive } from "../activity.ts";
import type { LlmProvider } from "../ai/provider.ts";
import { enrich } from "../ai/enrich.ts";
import type { MailPort } from "./stage-a-email.ts";
import { learn } from "./affinity.ts";
import { scoringProfile } from "../ai/profile.ts";
import { draftOne, pendingRequests, rescoreOne } from "../ai/rule-draft.ts";
import { checkStory } from "../ai/stories.ts";
import { formatOf, splitIfDue } from "./split.ts";
import { FALLBACK_SECTION_ID } from "@broadsheet/shared";

export const MAX_AI_ATTEMPTS = 3;

/** An episode's email this long has a transcript or an article to read, whatever Gemma calls it. Pointers have been
 *  under about 700 words. */
export const EPISODE_READ_WORDS = 1000;

/** Why Gemma sent an email back to the Inbox, as Admin and the log say it. */
export const INBOX_WHY: Record<InboxKind, string> = {
  confirmation: "confirmation email",
  welcome: "welcome email",
  donation: "only asks for contributions",
  one_own_episode: "only points to an episode of its own podcast",
};

export type StageBOutcome = { title: string; result: string; seconds: number; error?: string };
export type StageBResult = { deferred: string | null; outcomes: StageBOutcome[]; pendingLeft: number; unloaded: boolean };

/**
 * File emails that are finished with but still in _Sorting: Gemma gave up on them, or Outlook refused the move. Their
 * records are removed once they're too old for the paper, and after that nothing would ever file them. One without a
 * section goes where you usually move that newsletter, or to Everything Else. Runs every time; no AI.
 */
export async function fileLeftInSorting(db: Db, mail: Pick<MailPort, "move">): Promise<{ filed: { title: string; section: string }[]; errors: string[] }> {
  const result = { filed: [] as { title: string; section: string }[], errors: [] as string[] };
  const sortingId = (db.prepare("SELECT value FROM agent_state WHERE key = 'folder:_sorting'").get() as { value: string } | undefined)?.value;
  if (!sortingId) return result;
  const left = db
    .prepare(
      `SELECT id, title, message_id, section_id, source_id FROM items i
       WHERE channel = 'email' AND parent_id IS NULL AND message_id IS NOT NULL AND mail_folder_id = ? AND hidden_by IS NULL
         AND ((kind != 'newsletter' AND ai_status IN ('done', 'failed'))
           OR (kind = 'newsletter' AND section_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM items p WHERE p.parent_id = i.id AND p.ai_status = 'pending' AND p.hidden_by IS NULL)))`,
    )
    .all(sortingId) as { id: string; title: string; message_id: string; section_id: string | null; source_id: string }[];
  if (!left.length) return result;
  const sections = new Map((db.prepare("SELECT id, name, mail_folder_id FROM sections").all() as { id: string; name: string; mail_folder_id: string | null }[]).map((s) => [s.id, s]));
  const learned = learn(db);
  for (const it of left) {
    const section = [it.section_id, learned.sectionHint(it.source_id), FALLBACK_SECTION_ID].map((id) => (id ? sections.get(id) : undefined)).find((s) => s?.mail_folder_id);
    if (!section) continue;
    try {
      await mail.move(it.message_id, section.mail_folder_id!);
      db.prepare("UPDATE items SET mail_folder_id = ?, section_source = CASE WHEN section_id IS NULL THEN 'ai' ELSE section_source END, section_id = coalesce(section_id, ?) WHERE id = ?")
        .run(section.mail_folder_id, section.id, it.id);
      result.filed.push({ title: it.title, section: section.name });
    } catch (e) {
      result.errors.push(`couldn't file "${it.title}" from _Sorting: ${(e as Error).message}`);
    }
  }
  return result;
}

export async function stageB(opts: {
  db: Db;
  config: Config;
  llm: LlmProvider;
  mail: MailPort;
  contentDir: string;
  sampleActivity: () => Promise<ActivitySample>;
  /** Ignore the idle checks (broadsheet run --force). */
  force?: boolean;
  limit?: number;
  log?: (line: string) => void;
  /** Which item Gemma is on (for Admin's "Working (3 of 12)"). */
  onProgress?: (n: number, total: number, title: string) => void;
  /** The time to judge "the last few days" by (tests); the real time otherwise. */
  now?: Date;
}): Promise<StageBResult> {
  const { db, config, llm, mail } = opts;
  const log = opts.log ?? (() => {});
  const pendingCount = () => (db.prepare("SELECT count(*) n FROM items WHERE ai_status = 'pending' AND hidden_by IS NULL").get() as { n: number }).n;
  const rescoreCount = () => (db.prepare("SELECT count(*) n FROM items WHERE rescore = 1 AND ai_status = 'done' AND hidden_by IS NULL").get() as { n: number }).n;
  const requestCount = () => (db.prepare("SELECT count(*) n FROM rule_requests WHERE status = 'pending'").get() as { n: number }).n;
  const storyWhere = `story_checked = 0 AND ai_status = 'done' AND hidden_by IS NULL AND coalesce(is_article, 1) = 1 AND kind != 'newsletter' AND published_at >= ?`;
  const storyCutoff = new Date(Date.now() - config.retention.days * 86_400_000).toISOString();
  const storyCount = () => (db.prepare(`SELECT count(*) n FROM items WHERE ${storyWhere}`).get(storyCutoff) as { n: number }).n;
  const result: StageBResult = { deferred: null, outcomes: [], pendingLeft: pendingCount(), unloaded: false };
  if (result.pendingLeft + rescoreCount() + requestCount() + storyCount() === 0) return result;

  const mayRun = async () => (opts.force ? ({ ok: true } as const) : aiMayRun(await opts.sampleActivity(), config.politeness));
  const first = await mayRun();
  // Backlog "trickle": items have waited longer than backlogHours and only your being at the Mac stops Gemma, so it
  // reads one item this run (and nothing else) rather than waiting for you to step away (PLAN.md §6.3).
  let trickle = false;
  if (!first.ok) {
    const oldest = (db.prepare("SELECT min(created_at) t FROM items WHERE ai_status = 'pending' AND hidden_by IS NULL").get() as { t: string | null }).t;
    const waitedHours = oldest ? (Date.now() - new Date(oldest).getTime()) / 3_600_000 : 0;
    if (config.politeness.backlog === "trickle" && onlyBecauseActive(first) && result.pendingLeft > 0 && waitedHours >= config.politeness.backlogHours) {
      trickle = true;
      log(`The backlog has waited ${Math.floor(waitedHours)} h: reading one item while you're at the Mac (backlog: trickle)`);
    } else {
      result.deferred = first.reason;
      return result;
    }
  }

  const sections = db.prepare("SELECT id, name, mail_folder_id FROM sections ORDER BY sort_order").all() as { id: string; name: string; mail_folder_id: string | null }[];
  const instructionRules = (db.prepare("SELECT id, instruction, source_id, mail_action FROM rules WHERE kind = 'instruction' AND status = 'active'").all() as any[]).map((r) => ({
    id: r.id as string,
    instruction: r.instruction as string,
    sourceId: r.source_id as string | null,
    mail: r.mail_action as "deleted-items" | "leave",
  }));
  const sortingId = (db.prepare("SELECT value FROM agent_state WHERE key = 'folder:_sorting'").get() as { value: string } | undefined)?.value;
  const droppedInAdd = (itemId: string) => Boolean(db.prepare("SELECT 1 FROM mail_log WHERE item_id = ? AND why = 'dropped in _Add'").get(itemId));
  const wasLoaded = await llm.isLoaded().catch(() => false);
  const learned = learn(db); // for section hints from your moves
  const readerProfile = scoringProfile(db, config); // your words, the learned profile, and your recent ratings

  const items = db
    .prepare(
      `SELECT i.id, i.title, i.author, i.channel, i.published_at, i.shown_anyway, i.message_id, i.mail_folder_id, i.section_id, i.section_source, i.source_id, i.ai_attempts, i.word_count,
              i.kind, i.parent_id, parent.title AS newsletter_title, coalesce(s.display_name, s.id) AS source_name, s.always_show
       FROM items i JOIN sources s ON s.id = i.source_id LEFT JOIN items parent ON parent.id = i.parent_id
       WHERE i.ai_status = 'pending' AND i.hidden_by IS NULL
       ORDER BY i.published_at DESC LIMIT ?`,
    )
    .all(trickle ? 1 : (opts.limit ?? 1000)) as any[];

  const paperCutoff = new Date(Date.now() - config.retention.days * 86_400_000); // older mail is only filed

  /** Once every piece of a split newsletter is read, its email is filed where most of its pieces landed. */
  const fileNewsletter = async (parentId: string): Promise<string> => {
    const waiting = db.prepare("SELECT count(*) n FROM items WHERE parent_id = ? AND ai_status = 'pending' AND hidden_by IS NULL").get(parentId) as { n: number };
    if (waiting.n) return "";
    const parent = db.prepare("SELECT title, message_id, mail_folder_id, section_source FROM items WHERE id = ?").get(parentId) as any;
    if (!parent || parent.section_source === "fixed" || parent.section_source === "user") return "";
    const top = db
      .prepare(
        `SELECT section_id FROM items WHERE parent_id = ? AND ai_status = 'done' AND hidden_by IS NULL AND coalesce(is_article, 1) = 1 AND section_id IS NOT NULL
         GROUP BY section_id ORDER BY count(*) DESC, min(piece) LIMIT 1`,
      )
      .get(parentId) as { section_id: string } | undefined;
    const sectionId = top?.section_id ?? FALLBACK_SECTION_ID;
    db.prepare("UPDATE items SET section_id = ?, section_source = 'ai' WHERE id = ?").run(sectionId, parentId);
    const target = sections.find((s) => s.id === sectionId)?.mail_folder_id;
    if (!parent.message_id || parent.mail_folder_id !== sortingId || !target) return "";
    try {
      await mail.move(parent.message_id, target);
      db.prepare("UPDATE items SET mail_folder_id = ? WHERE id = ?").run(target, parentId);
      return ` (the whole newsletter → ${sections.find((s) => s.id === sectionId)?.name})`;
    } catch (e) {
      return ` (couldn't file the newsletter's email: ${(e as Error).message}; it stays in _Sorting)`;
    }
  };

  try {
    for (const [n, it] of items.entries()) {
      if (n > 0) {
        const again = await mayRun();
        if (!again.ok) {
          result.deferred = again.reason;
          break;
        }
      }
      // A roundup's email that came back with "Show it again" (or was waiting when you set its format): split it
      // first. Its pieces are read on the next run.
      if (it.kind === "article" && !it.parent_id && it.channel === "email" && new Date(it.published_at) >= paperCutoff && formatOf(db, it.source_id) !== "normal") {
        const n = await splitIfDue(db, opts.contentDir, it.id, new Date().toISOString());
        if (n) {
          result.outcomes.push({ title: it.title, result: `split into ${n} pieces`, seconds: 0 });
          continue;
        }
      }
      const fixed = it.section_source === "fixed" ? it.section_id : null;
      const yours = it.section_source === "user" ? it.section_id : null; // you moved it: that stands
      let text: string;
      try {
        text = await readFile(join(opts.contentDir, it.id, "article.txt"), "utf8");
      } catch {
        db.prepare("UPDATE items SET ai_status = 'failed' WHERE id = ?").run(it.id);
        result.outcomes.push({ title: it.title, result: "failed", seconds: 0, error: "article text is missing" });
        continue;
      }

      log(`Gemma is reading: ${it.title}`);
      opts.onProgress?.(n + 1, items.length, it.title);
      const piece = it.parent_id ? { kind: it.kind as "brief" | "article", newsletter: it.newsletter_title ?? it.source_name } : null;
      const r = await enrich(llm, { title: it.title, source: it.source_name, author: it.author, text, fixedSection: fixed, piece }, {
        sections, instructionRules, sourceId: it.source_id, readerProfile, numCtx: config.ai.numCtx,
      }).catch((e: Error) => ({ ok: false as const, error: e.message, attempts: 1, seconds: 0, contextUsed: 0 }));
      // The article is cut to fit num_ctx by an estimate (ai/enrich.ts); say so when Ollama counted more, so the
      // estimate can be tuned. Numbers only.
      if (r.contextUsed && r.contextUsed > config.ai.numCtx) {
        log(`WARN the model used ${r.contextUsed} tokens of a ${config.ai.numCtx}-token context: the token estimate in ai/enrich.ts was too low for this item`);
      }

      if (!r.ok) {
        const attempts = it.ai_attempts + 1;
        db.prepare("UPDATE items SET ai_attempts = ?, ai_status = ? WHERE id = ?").run(attempts, attempts >= MAX_AI_ATTEMPTS ? "failed" : "pending", it.id);
        result.outcomes.push({ title: it.title, result: attempts >= MAX_AI_ATTEMPTS ? "failed (gave up)" : "failed (will retry)", seconds: r.seconds, error: r.error });
        if (it.parent_id) await fileNewsletter(it.parent_id);
        continue;
      }

      const d = r.data;
      // You keep moving this source's items to one section: new ones go there too.
      const hint = fixed || yours ? null : learned.sectionHint(it.source_id);
      const hinted = hint && sections.some((s) => s.id === hint) ? hint : null;
      const sectionId = fixed ?? yours ?? hinted ?? d.section;
      const sectionSource = fixed ? "fixed" : yours ? "user" : hinted ? "learned" : "ai";
      // You said "Show it again": no rule or "not an article" verdict hides it now.
      // A confirmation, welcome, donation request or podcast episode goes back to the Inbox and stays out of the paper,
      // unless you asked for it: "Show it again", "Always show", or dropped in _Add. It wins over a rule, which might
      // delete the email. A piece of a split newsletter has no email of its own.
      const inboxKind = it.channel === "email" && !it.parent_id && !it.shown_anyway && !it.always_show && !droppedInAdd(it.id)
        && !(d.inbox_kind === "one_own_episode" && it.word_count >= EPISODE_READ_WORDS) ? d.inbox_kind : null;
      const rule = d.hidden_by_rule && !it.shown_anyway && !inboxKind ? instructionRules.find((x) => x.id === d.hidden_by_rule) : undefined;
      // You said "Show it again", or you always want this newsletter: Gemma's "not an article" doesn't hide it.
      // One of those kinds that's kept anyway (you asked for it, or it has a transcript) is an article too.
      const isArticle = !inboxKind && (d.is_article || d.inbox_kind !== null || Boolean(it.shown_anyway) || Boolean(it.always_show));
      db.prepare(
        `UPDATE items SET summary = ?, key_points_json = ?, tags_json = ?, interest = ?, why_its_here = ?, read_minutes = ?, is_article = ?,
           section_id = ?, section_source = ?, hidden_by = ?, model = ?, ai_status = 'done', ai_attempts = ai_attempts + 1 WHERE id = ?`,
      ).run(
        d.summary, JSON.stringify(d.key_points), JSON.stringify(d.tags), d.interest, d.why_its_here, d.read_minutes, isArticle ? 1 : 0,
        sectionId, sectionSource, rule?.id ?? null, llm.id, it.id,
      );

      if (rule) db.prepare("INSERT OR IGNORE INTO rule_hits (rule_id, item_id, at) VALUES (?, ?, ?)").run(rule.id, it.id, new Date().toISOString());

      // File the email: from _Sorting into its section folder, or to Deleted Items if a rule hid it.
      // An email the AI filed earlier is re-filed if the AI changes its mind (re-reading after a prompt change).
      let filed = "";
      const previousAiFolder = it.section_source === "ai" || it.section_source === "learned" ? sections.find((s) => s.id === it.section_id)?.mail_folder_id : undefined;
      const fixedFolder = inboxKind && fixed ? sections.find((s) => s.id === fixed)?.mail_folder_id : undefined; // filed on arrival
      const movable = it.mail_folder_id === sortingId || [previousAiFolder, fixedFolder].some((f) => f && it.mail_folder_id === f);
      if (it.channel === "email" && it.message_id && it.mail_folder_id && movable) {
        const target = inboxKind ? "inbox" : rule ? (rule.mail === "deleted-items" ? "deleteditems" : null) : sections.find((s) => s.id === sectionId)?.mail_folder_id;
        if (target && target !== it.mail_folder_id) {
          try {
            await mail.move(it.message_id, target);
            db.prepare("UPDATE items SET mail_folder_id = ? WHERE id = ?").run(target, it.id);
            // Listed in Admin's Skipped mail, with "Include this one".
            if (inboxKind) db.prepare("UPDATE mail_log SET decision = 'skip', why = ? WHERE item_id = ?").run(INBOX_WHY[inboxKind], it.id);
            filed = inboxKind ? " → back to the Inbox" : target === "deleteditems" ? " → Deleted Items" : ` → ${sections.find((s) => s.id === sectionId)?.name}`;
          } catch (e) {
            filed = ` (couldn't file the email: ${(e as Error).message}; it stays in _Sorting)`;
          }
        }
      }
      if (it.parent_id) filed += await fileNewsletter(it.parent_id);
      const verdict = inboxKind ? `${INBOX_WHY[inboxKind]} (left out of the paper)` : rule ? `hidden by rule "${rule.id}"` : !isArticle ? "not an article (left out of the paper)" : `${sections.find((s) => s.id === sectionId)?.name}, interest ${d.interest}`;
      result.outcomes.push({ title: it.title, result: `${verdict}${filed}`, seconds: r.seconds });
    }

    if (trickle && !result.deferred) result.deferred = `${first.ok ? "" : first.reason} (read one item of the backlog)`.trim();

    // You changed "In your own words": re-score what's in the paper, from the summaries (a few seconds each).
    if (!result.deferred) {
      const rescore = db
        .prepare(
          `SELECT i.id, i.title, i.author, i.summary, i.key_points_json, i.tags_json, coalesce(s.display_name, s.id) AS source_name
           FROM items i JOIN sources s ON s.id = i.source_id WHERE i.rescore = 1 AND i.ai_status = 'done' AND i.hidden_by IS NULL`,
        )
        .all() as any[];
      for (const it of rescore) {
        const again = await mayRun();
        if (!again.ok) {
          result.deferred = again.reason;
          break;
        }
        const started = Date.now();
        try {
          const r = await rescoreOne(llm, { title: it.title, source: it.source_name, author: it.author, summary: it.summary ?? "", keyPoints: JSON.parse(it.key_points_json), tags: JSON.parse(it.tags_json) }, readerProfile);
          db.prepare("UPDATE items SET interest = ?, why_its_here = ?, rescore = 0 WHERE id = ?").run(r.interest, r.why_its_here, it.id);
          result.outcomes.push({ title: it.title, result: `re-scored for your words: interest ${r.interest}`, seconds: (Date.now() - started) / 1000 });
        } catch (e) {
          db.prepare("UPDATE items SET rescore = 0 WHERE id = ?").run(it.id); // keep the old score rather than retry forever
          result.outcomes.push({ title: it.title, result: "couldn't re-score (kept the old score)", seconds: (Date.now() - started) / 1000, error: (e as Error).message });
        }
      }
    }

    // The same story in other newsletters: each new item is compared once with likely candidates (ai/stories.ts).
    if (!result.deferred) {
      const toCheck = db.prepare(`SELECT id, title FROM items WHERE ${storyWhere} ORDER BY published_at`).all(storyCutoff) as { id: string; title: string }[];
      let compared = 0;
      for (const it of toCheck) {
        const again = await mayRun();
        if (!again.ok) {
          result.deferred = again.reason;
          break;
        }
        const started = Date.now();
        try {
          const matched = await checkStory(db, llm, it.id);
          compared++;
          if (matched.length) result.outcomes.push({ title: it.title, result: `same story as ${matched.join("; ")}`, seconds: (Date.now() - started) / 1000 });
        } catch (e) {
          db.prepare("UPDATE items SET story_checked = 1 WHERE id = ?").run(it.id); // don't retry forever
          result.outcomes.push({ title: it.title, result: "couldn't compare with other newsletters", seconds: (Date.now() - started) / 1000, error: (e as Error).message });
        }
      }
      if (compared) log(`Compared ${compared} item(s) with other newsletters for the same story`);
    }

    // Rules: draft suggestions from what you hid or typed, and redraft rules you reworded.
    if (!result.deferred) {
      const nowMs = (opts.now ?? new Date()).getTime();
      const cutoff = new Date(nowMs - config.retention.days * 86_400_000).toISOString();
      for (const q of pendingRequests(db)) {
        const again = await mayRun();
        if (!again.ok) {
          result.deferred = again.reason;
          break;
        }
        const started = Date.now();
        const label = q.kind === "typed" ? `your rule "${q.text}"` : q.kind === "edit" ? `your rewording "${q.text}"` : "an item you hid";
        log(`Gemma is drafting a rule from ${label}`);
        try {
          const line = await draftOne(db, q, { llm, contentDir: opts.contentDir, cutoff, now: new Date(nowMs).toISOString() });
          result.outcomes.push({ title: `Rule from ${label}`, result: line, seconds: (Date.now() - started) / 1000 });
        } catch (e) {
          db.prepare("UPDATE rule_requests SET attempts = attempts + 1, status = CASE WHEN attempts + 1 >= 3 THEN 'failed' ELSE 'pending' END, error = ?, updated_at = ? WHERE id = ?")
            .run((e as Error).message, new Date().toISOString(), q.id);
          result.outcomes.push({ title: `Rule from ${label}`, result: "failed", seconds: (Date.now() - started) / 1000, error: (e as Error).message });
        }
      }
    }
  } finally {
    // Give the memory back, unless the model was already loaded for someone else, or another app has used it since.
    if (!wasLoaded) result.unloaded = (await llm.unload().catch(() => false)) !== false;
  }
  result.pendingLeft = pendingCount();
  return result;
}
