// Opening an article marks its email read in Outlook; newsletters you pay for rank higher; failure alerts (2026-11-28).
import { describe, expect, it } from "vitest";
import { Config } from "@broadsheet/shared";
import { openDb, syncConfig } from "../src/db/db.ts";
import { applyActions, emailToMarkRead } from "../src/pipeline/reader-actions.ts";
import type { MailPort } from "../src/pipeline/stage-a-email.ts";
import { score } from "../src/pipeline/ranking.ts";
import { alertAfterRun, decideAlert, type Notice } from "../src/alerts.ts";

const NOW = new Date("2026-11-28T12:00:00Z");
const config = Config.parse({ microsoft: { clientId: "11111111-2222-3333-4444-555555555555" } });

function setup() {
  const db = openDb(":memory:");
  syncConfig(db, config);
  db.prepare("INSERT INTO sources (id, channel, display_name, status, origin, created_at) VALUES ('g', 'email', 'Garden Letter', 'enabled', 'auto', 'x'), ('blog', 'feed', 'A Blog', 'enabled', 'auto', 'x')").run();
  const add = (id: string, o: { channel?: string; message?: string | null; parent?: string | null; kind?: string; hidden?: string | null } = {}) =>
    db.prepare(
      `INSERT INTO items (id, source_id, channel, message_id, parent_id, kind, hidden_by, title, published_at, created_at, ai_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-11-28T08:00:00Z', 'x', 'done')`,
    ).run(id, o.channel === "feed" ? "blog" : "g", o.channel ?? "email", o.message ?? null, o.parent ?? null, o.kind ?? "article", o.hidden ?? null, `Item ${id}`);
  const marked: string[] = [];
  const mail = { markRead: async (id: string) => void marked.push(id) } as unknown as MailPort;
  const read = (itemId: string, markOpenedAsRead = true) =>
    applyActions({ db, mail, actions: [{ type: "read", itemId, read: true, at: NOW.toISOString() } as any], now: NOW, markOpenedAsRead });
  return { db, add, mail, marked, read };
}

describe("opening an article marks its email read in Outlook", () => {
  it("marks an article's own email read, and leaves feed posts alone", async () => {
    const t = setup();
    t.add("a", { message: "MSG-A" });
    t.add("f", { channel: "feed" });
    await t.read("a");
    await t.read("f");
    expect(t.marked).toEqual(["MSG-A"]);
    expect(t.db.prepare("SELECT read_at FROM items WHERE id = 'a'").get()).toEqual({ read_at: NOW.toISOString() });
  });

  it("marks a split newsletter's email read only once every piece shown in the paper is read", async () => {
    const t = setup();
    t.add("n", { message: "MSG-N", kind: "newsletter" });
    t.add("n1", { parent: "n", kind: "brief" });
    t.add("n2", { parent: "n", kind: "brief" });
    t.add("n3", { parent: "n", kind: "brief", hidden: "rule-x" }); // hidden: not in the paper, so it doesn't count
    await t.read("n1");
    expect(t.marked).toEqual([]);
    expect(emailToMarkRead(t.db, "n1")).toBeNull();
    await t.read("n2");
    expect(t.marked).toEqual(["MSG-N"]);
  });

  it("can be turned off", async () => {
    const t = setup();
    t.add("a", { message: "MSG-A" });
    await t.read("a", false);
    expect(t.marked).toEqual([]);
  });

  it("a failure to mark the email doesn't undo reading it", async () => {
    const t = setup();
    t.add("a", { message: "MSG-A" });
    const mail = { markRead: async () => Promise.reject(new Error("Graph is down")) } as unknown as MailPort;
    const r = await applyActions({ db: t.db, mail, actions: [{ type: "read", itemId: "a", read: true, at: NOW.toISOString() } as any], now: NOW, markOpenedAsRead: true });
    expect(r.errors).toEqual(["couldn't mark its email read: Graph is down"]);
    expect(t.db.prepare("SELECT read_at IS NOT NULL r FROM items WHERE id = 'a'").get()).toEqual({ r: 1 });
  });
});

describe("newsletters you pay for", () => {
  it("rank higher by ranking.paid", () => {
    const item = { publishedAt: "2026-11-28T08:00:00Z", interest: 60, sourceId: "g", author: null, tags: [], section: null };
    const free = score(item, NOW, config);
    const paid = score({ ...item, paid: true }, NOW, config);
    expect(Number((paid - free).toFixed(4))).toBe(0.15);
    const none = Config.parse({ microsoft: { clientId: "11111111-2222-3333-4444-555555555555" }, ranking: { paid: 0 } });
    expect(score({ ...item, paid: true }, NOW, none)).toBe(score(item, NOW, none));
  });
});

describe("failure alerts", () => {
  const ok = (at: string) => ({ started_at: at, errors_json: "[]" });
  const bad = (at: string, e = "fetch failed") => ({ started_at: at, errors_json: JSON.stringify([e]) });

  it("says nothing about one failed run, and speaks up on the second in a row", () => {
    expect(decideAlert([bad("2"), ok("1")], null, NOW).notice).toBeNull();
    const d = decideAlert([bad("2"), bad("1", "older")], null, NOW);
    expect(d.notice).toMatchObject({ title: "The Broadsheet isn't updating", message: expect.stringContaining("fetch failed") });
    expect(d.state).toEqual({ open: true, at: NOW.toISOString() });
  });

  it("repeats at most every 6 hours, and says when it's working again", () => {
    const open = { open: true, at: "2026-11-28T09:00:00.000Z" };
    expect(decideAlert([bad("3"), bad("2")], open, NOW).notice).toBeNull(); // 3 h later
    expect(decideAlert([bad("3"), bad("2")], open, new Date("2026-11-28T15:30:00Z")).notice).not.toBeNull(); // 6.5 h later
    expect(decideAlert([ok("4"), bad("3")], open, NOW)).toEqual({ notice: { title: "The Broadsheet is working again", message: "The latest run finished without errors." }, state: null });
    expect(decideAlert([ok("4"), ok("3")], null, NOW)).toEqual({ notice: null, state: null });
  });

  it("keeps its state in the database between runs", async () => {
    const db = openDb(":memory:");
    const shown: Notice[] = [];
    const show = async (n: Notice) => void shown.push(n);
    const run = (errors: string[]) => db.prepare("INSERT INTO runs (started_at, stage, errors_json) VALUES ('x', 'ab', ?)").run(JSON.stringify(errors));
    run(["fetch failed"]);
    await alertAfterRun(db, NOW, show);
    run(["fetch failed"]);
    await alertAfterRun(db, NOW, show);
    run(["fetch failed"]);
    await alertAfterRun(db, new Date("2026-11-28T12:15:00Z"), show); // too soon to repeat
    run([]);
    await alertAfterRun(db, new Date("2026-11-28T12:30:00Z"), show);
    expect(shown.map((n) => n.title)).toEqual(["The Broadsheet isn't updating", "The Broadsheet is working again"]);
    expect(db.prepare("SELECT count(*) n FROM agent_state WHERE key = 'alert:runs'").get()).toEqual({ n: 0 });
  });
});
