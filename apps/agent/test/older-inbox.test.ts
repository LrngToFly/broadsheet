// Newsletters in the Inbox that are too old for the paper (moved in from Junk, say) are still filed.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Config } from "@broadsheet/shared";
import { openDb, syncConfig } from "../src/db/db.ts";
import { OLDER_PER_RUN, stageAEmail, type MailPort } from "../src/pipeline/stage-a-email.ts";

const NOW = new Date("2026-12-23T12:00:00Z");
const DAY = 86_400_000;
const ago = (d: number, from = NOW) => new Date(from.getTime() - d * DAY).toISOString();

type Msg = { id: string; subject: string; age: number; folder?: string };

function setup(messages: Msg[], mode: "dedicated" | "shared" = "dedicated") {
  const config = Config.parse({
    microsoft: { clientId: "11111111-2222-3333-4444-555555555555" },
    mailbox: { mode },
    rules: [{ id: "no-promos", kind: "check", wording: "No promos", conditions: [{ field: "subject", op: "contains", value: "last chance" }] }],
  });
  const db = openDb(":memory:");
  syncConfig(db, config);
  db.prepare("INSERT INTO agent_state VALUES ('folder:_sorting', 'SORT'), ('folder:_add', 'ADD')").run();
  const box = messages.map((m) => ({ folder: "inbox", ...m }));
  const moves: [string, string][] = [];
  const mail: MailPort = {
    list: async (folder, since) =>
      box
        .filter((m) => m.folder === folder && (!since || ago(m.age) >= since.toISOString()))
        .map((m) => ({ id: m.id, internetMessageId: `<${m.id}@x>`, subject: m.subject, receivedDateTime: ago(m.age), isRead: false })),
    mime: async (id) => {
      const m = box.find((x) => x.id === id)!;
      return [
        "From: Garden Letter <hi@garden.example>", "To: reader@example.com", `Subject: ${m.subject}`, `Message-ID: <${id}@x>`,
        "List-Id: <garden.example>", "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "",
        `<p>${"The beds stayed green well into November. ".repeat(10)}</p>`,
      ].join("\r\n");
    },
    move: async (id, to) => {
      moves.push([id, to]);
      box.find((m) => m.id === id)!.folder = to;
      return id;
    },
    markRead: async () => {},
  };
  const contentDir = mkdtempSync(join(tmpdir(), "bs-older-"));
  const run = (now = NOW, dryRun = false) => stageAEmail({ mail, db, config, contentDir, dryRun, now });
  return { db, mail, box, moves, run };
}

describe("older newsletters in the Inbox", () => {
  it("files them, and leaves account mail and what a Check rule matches in the Inbox", async () => {
    const t = setup([
      { id: "new", subject: "This week in the garden", age: 1 },
      { id: "old", subject: "Bulbs to plant now", age: 20 },
      { id: "receipt", subject: "Your receipt", age: 20 },
      { id: "promo", subject: "Last chance to save", age: 20 },
    ]);
    const r = await t.run();
    expect(t.moves).toEqual([["new", "SORT"], ["old", "SORT"]]);
    expect(r.counts).toMatchObject({ included: 2, skipped: 2, hidden: 0, errors: 0 });
    expect(r.outcomes.find((o) => o.subject === "Bulbs to plant now")!.destination).toMatch(/filed, not in the paper/);
    expect((await t.run()).outcomes).toEqual([]); // each is looked at once
  });

  it("doesn't fight over one you drag back to the Inbox, even months later", async () => {
    const t = setup([{ id: "old", subject: "Bulbs to plant now", age: 20 }]);
    await t.run();
    t.box[0]!.folder = "inbox";
    const later = new Date(NOW.getTime() + 60 * DAY);
    expect((await t.run(later)).outcomes).toEqual([]);
    expect(t.db.prepare("SELECT first_seen_at FROM seen").all()).toEqual([{ first_seen_at: later.toISOString() }]); // so it isn't forgotten at 90 days
    expect(t.moves).toHaveLength(1);
  });

  it("files a big pile over several runs, newest first", async () => {
    const t = setup(Array.from({ length: OLDER_PER_RUN + 5 }, (_, i) => ({ id: `m${i}`, subject: `Letter ${i}`, age: 10 + i })));
    expect((await t.run()).counts.included).toBe(OLDER_PER_RUN);
    expect(t.moves[0]![0]).toBe("m0");
    expect((await t.run()).counts.included).toBe(5);
  });

  it("tries a failed one again a day later, not every run", async () => {
    const t = setup([{ id: "old", subject: "Bulbs to plant now", age: 20 }]);
    const move = t.mail.move;
    t.mail.move = async () => {
      throw new Error("Graph is down");
    };
    expect((await t.run()).counts.errors).toBe(1);
    t.mail.move = move;
    expect((await t.run()).outcomes).toEqual([]);
    expect((await t.run(new Date(NOW.getTime() + 1.1 * DAY))).counts.included).toBe(1);
    expect(t.db.prepare("SELECT count(*) n FROM agent_state WHERE key LIKE 'older-failed:%'").get()).toEqual({ n: 0 });
  });

  it("changes nothing in a dry run, and reads only the paper's window of a shared mailbox", async () => {
    const dry = setup([{ id: "old", subject: "Bulbs to plant now", age: 20 }]);
    expect((await dry.run(NOW, true)).counts.included).toBe(1);
    expect(dry.moves).toEqual([]);
    const shared = setup([{ id: "old", subject: "Bulbs to plant now", age: 20 }], "shared");
    expect((await shared.run()).outcomes).toEqual([]);
  });
});
