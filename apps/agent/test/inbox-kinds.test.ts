// Confirmations, welcomes, donation requests and podcast pointers go back to the Inbox once Gemma has read them.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Config } from "@broadsheet/shared";
import { openDb, syncConfig } from "../src/db/db.ts";
import { stageB } from "../src/pipeline/stage-b.ts";
import type { LlmProvider } from "../src/ai/provider.ts";

const config = Config.parse({
  microsoft: { clientId: "11111111-2222-3333-4444-555555555555" },
  rules: [{ id: "no-ads", kind: "instruction", wording: "No ads", instruction: "Hide ads.", mail: "deleted-items" }],
});

async function read(kind: string | null | undefined, o: { folder?: string; fixed?: boolean; why?: string; alwaysShow?: boolean; rule?: string; words?: number; article?: boolean } = {}) {
  const db = openDb(":memory:");
  syncConfig(db, config);
  db.prepare("UPDATE rules SET status = 'active'").run();
  db.prepare("UPDATE sections SET mail_folder_id = 'F-' || id").run();
  db.prepare("INSERT INTO agent_state VALUES ('folder:_sorting', 'SORT')").run();
  db.prepare("INSERT INTO sources (id, channel, display_name, status, origin, created_at, always_show) VALUES ('s', 'email', 'Garden Letter', 'enabled', 'auto', 'x', ?)").run(o.alwaysShow ? 1 : 0);
  const at = new Date().toISOString();
  db.prepare(
    `INSERT INTO items (id, source_id, channel, message_id, mail_folder_id, title, published_at, section_id, section_source, created_at, ai_status, story_checked, word_count)
     VALUES ('a', 's', 'email', 'm-a', ?, 'Episode 12', ?, ?, ?, ?, 'pending', 1, ?)`,
  ).run(o.folder ?? "SORT", at, o.fixed ? "gardening" : null, o.fixed ? "fixed" : null, at, o.words ?? 200);
  db.prepare("INSERT INTO mail_log (message_key, received_at, sender, subject, decision, why, item_id) VALUES ('k', ?, 'x', 'Episode 12', 'include', ?, 'a')").run(at, o.why ?? "newsletter");
  const contentDir = mkdtempSync(join(tmpdir(), "bs-kinds-"));
  mkdirSync(join(contentDir, "a"));
  writeFileSync(join(contentDir, "a", "article.txt"), "Listen now.");
  const moves: [string, string][] = [];
  const reply = {
    is_article: o.article ?? true, inbox_kind: kind, summary: "A pointer to one episode of a podcast.", key_points: [], section: "gardening", tags: [],
    why_its_here: "A podcast.", interest: 40, read_minutes: 1, hidden_by_rule: o.rule ?? null,
  };
  const llm: LlmProvider = {
    id: "fake", isLoaded: async () => true, unload: async () => {},
    chat: async () => ({ text: JSON.stringify(reply), promptTokens: 1, outputTokens: 1, seconds: 0 }),
  };
  await stageB({
    db, config, llm, contentDir, force: true, sampleActivity: async () => { throw new Error("not used"); },
    mail: { list: async () => [], mime: async () => "", move: async (id, to) => (moves.push([id, to]), id), markRead: async () => {} },
  });
  return {
    moves,
    item: db.prepare("SELECT is_article, hidden_by, mail_folder_id FROM items").get(),
    log: db.prepare("SELECT decision, why FROM mail_log").get(),
  };
}

describe("emails that belong in the Inbox", () => {
  it("sends a podcast pointer back to the Inbox, out of the paper, and lists it as skipped", async () => {
    const r = await read("one_own_episode");
    expect(r.moves).toEqual([["m-a", "inbox"]]);
    expect(r.item).toEqual({ is_article: 0, hidden_by: null, mail_folder_id: "inbox" });
    expect(r.log).toEqual({ decision: "skip", why: "only points to an episode of its own podcast" });
  });

  it("does so from a fixed section's folder too, and rather than let a rule delete it", async () => {
    expect((await read("donation", { fixed: true, folder: "F-gardening" })).moves).toEqual([["m-a", "inbox"]]);
    const ruled = await read("one_own_episode", { rule: "no-ads" });
    expect(ruled.moves).toEqual([["m-a", "inbox"]]);
    expect(ruled.item).toMatchObject({ hidden_by: null });
  });

  it("keeps an episode with a full transcript in the paper, even if Gemma calls it a pointer", async () => {
    const r = await read("one_own_episode", { words: 6000, article: false });
    expect(r.moves).toEqual([["m-a", "F-gardening"]]);
    expect(r.item).toMatchObject({ is_article: 1 });
    expect((await read("donation", { words: 6000 })).moves).toEqual([["m-a", "inbox"]]); // only episodes
    expect((await read("one_own_episode", { why: "dropped in _Add", article: false })).item).toMatchObject({ is_article: 1 }); // you asked for it
  });

  it("files everything else as before, and what you asked for", async () => {
    for (const r of [await read(null), await read(undefined), await read("one_own_episode", { why: "dropped in _Add" }), await read("one_own_episode", { alwaysShow: true })]) {
      expect(r.moves).toEqual([["m-a", "F-gardening"]]);
      expect(r.item).toMatchObject({ is_article: 1 });
    }
  });
});
