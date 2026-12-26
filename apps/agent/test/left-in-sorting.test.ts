// Nothing stays in _Sorting for good: replies with a doubled quote are read, and what Gemma gave up on is still filed.
import { describe, expect, it } from "vitest";
import { Config } from "@broadsheet/shared";
import { extractJson } from "../src/ai/enrich.ts";
import { openDb, syncConfig } from "../src/db/db.ts";
import { fileLeftInSorting } from "../src/pipeline/stage-b.ts";

describe("reading Gemma's reply", () => {
  it("repairs a doubled quote before a key, and nothing else", () => {
    expect(extractJson('```json\n{"summary":"A story.",""key_points":["a"], ""tags": []}\n```')).toEqual({ summary: "A story.", key_points: ["a"], tags: [] });
    expect(extractJson('{"summary":"","tags":[""]}')).toEqual({ summary: "", tags: [""] });
    expect(() => extractJson('{"summary": "A "quoted" word"}')).toThrow();
  });
});

describe("emails left in _Sorting", () => {
  function setup() {
    const db = openDb(":memory:");
    syncConfig(db, Config.parse({ microsoft: { clientId: "11111111-2222-3333-4444-555555555555" } }));
    db.prepare("UPDATE sections SET mail_folder_id = 'F-' || id").run();
    db.prepare("INSERT INTO agent_state VALUES ('folder:_sorting', 'SORT')").run();
    db.prepare("INSERT INTO sources (id, channel, display_name, status, origin, created_at) VALUES ('s', 'email', 'Garden Letter', 'enabled', 'auto', 'x')").run();
    const add = (id: string, status: string, o: { section?: string; folder?: string; kind?: string; parent?: string } = {}) =>
      db.prepare(
        `INSERT INTO items (id, source_id, channel, message_id, mail_folder_id, title, published_at, section_id, created_at, ai_status, kind, parent_id)
         VALUES (?, 's', 'email', ?, ?, ?, '2026-12-01T00:00:00Z', ?, 'x', ?, ?, ?)`,
      ).run(id, o.parent ? null : `m-${id}`, o.folder ?? "SORT", id, o.section ?? null, status, o.kind ?? "article", o.parent ?? null);
    const moves: [string, string][] = [];
    return { db, add, moves, mail: { move: async (id: string, to: string) => (moves.push([id, to]), id) } };
  }

  it("files what Gemma gave up on or Outlook refused to move, and leaves what's still waiting", async () => {
    const t = setup();
    t.add("gaveup", "failed");
    t.add("refused", "done", { section: "gardening" });
    t.add("waiting", "pending");
    t.add("filed", "done", { section: "gardening", folder: "F-gardening" });
    t.add("roundup", "done", { kind: "newsletter", section: "gardening" });
    t.add("piece", "pending", { kind: "brief", parent: "roundup" });
    const r = await fileLeftInSorting(t.db, t.mail);
    expect(t.moves).toEqual([["m-gaveup", "F-everything-else"], ["m-refused", "F-gardening"]]);
    expect(r.errors).toEqual([]);
    expect((await fileLeftInSorting(t.db, t.mail)).filed).toEqual([]); // once
  });

  it("tries again next run when the move fails", async () => {
    const t = setup();
    t.add("gaveup", "failed");
    const r = await fileLeftInSorting(t.db, { move: async () => { throw new Error("Graph is down"); } });
    expect(r.errors).toHaveLength(1);
    expect((await fileLeftInSorting(t.db, t.mail)).filed).toHaveLength(1);
  });
});
