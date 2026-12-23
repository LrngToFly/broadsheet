// Phase 4 S4 and S5 (docs/phase-4.md): the first-install scan, and doctor's setup checks.
import { describe, expect, it } from "vitest";
import { Config } from "@broadsheet/shared";
import { openDb, syncConfig } from "../src/db/db.ts";
import { backfill } from "../src/pipeline/backfill.ts";
import { stageAEmail, type MailPort } from "../src/pipeline/stage-a-email.ts";
import { checkBackups, checkReader, checkRuns, checkSchedulePaths } from "../src/setup.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NOW = new Date("2026-11-28T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
const post = `<p>${"The first frost came late this year, so the beds stayed green well into November. ".repeat(12)}</p>`;

const mime = (o: { subject: string; from: string; id: string; list?: boolean }) =>
  [
    `From: ${o.from}`,
    `To: reader@example.com`,
    `Subject: ${o.subject}`,
    `Message-ID: <${o.id}>`,
    `Date: Wed, 26 Nov 2026 10:00:00 +0000`,
    ...(o.list ? [`List-Id: <garden.example.com>`, `List-Unsubscribe: <https://garden.example/unsub>`] : []),
    `MIME-Version: 1.0`,
    `Content-Type: text/html; charset=utf-8`,
    ``,
    o.list ? post : `<p>Thanks for your order of 3 seed packets.</p>`,
  ].join("\r\n");

describe("the first-install scan (broadsheet backfill)", () => {
  function setup() {
    const config = Config.parse({ microsoft: { clientId: "11111111-2222-3333-4444-555555555555" } });
    const db = openDb(":memory:");
    syncConfig(db, config);
    db.prepare("INSERT INTO agent_state VALUES ('folder:_sorting', 'SORT'), ('folder:_add', 'ADD')").run();
    db.prepare("UPDATE sections SET mail_folder_id = 'F-' || id").run();
    const inbox = [
      { id: "new", subject: "This week in the garden", from: "Garden Letter <hi@garden.example>", at: daysAgo(1), list: true }, // the regular runs read this
      { id: "old1", subject: "Bulbs to plant now", from: "Garden Letter <hi@garden.example>", at: daysAgo(12), list: true },
      { id: "old2", subject: "Late tomatoes", from: "Garden Letter <hi@garden.example>", at: daysAgo(20), list: true },
      { id: "code", subject: "Your receipt from the seed shop", from: "Accounts <no-reply@service.example>", at: daysAgo(15), list: false },
      { id: "ancient", subject: "Seed catalogues", from: "Garden Letter <hi@garden.example>", at: daysAgo(60), list: true }, // older than asked
    ];
    const moves: [string, string][] = [];
    const mail: MailPort = {
      list: (async (folder: string, since?: Date) =>
        folder === "inbox"
          ? inbox
              .filter((m) => !moves.some(([id]) => id === m.id) && (!since || m.at >= since.toISOString()))
              .map((m) => ({ id: m.id, subject: m.subject, internetMessageId: `<${m.id}@x>`, receivedDateTime: m.at, isRead: true, from: { emailAddress: { address: "x" } } }))
          : folder === "ADD"
            ? inbox.filter((m) => moves.some(([id, to]) => id === m.id && to === "ADD")).map((m) => ({ id: m.id, subject: m.subject, internetMessageId: `<${m.id}@x>`, receivedDateTime: m.at, isRead: true }))
            : []) as MailPort["list"],
      mime: (async (id: string) => {
        const m = inbox.find((x) => x.id === id)!;
        return mime({ subject: m.subject, from: m.from, id: `${m.id}@x`, list: m.list });
      }) as MailPort["mime"],
      move: (async (id: string, to: string) => (moves.push([id, to]), id)) as MailPort["move"],
      markRead: (async () => {}) as MailPort["markRead"],
    };
    return { config, db, mail, moves };
  }

  it("says what it would do without moving anything", async () => {
    const t = setup();
    const r = await backfill({ mail: t.mail, db: t.db, config: t.config, days: 30, now: NOW, dryRun: true });
    expect(r).toMatchObject({ considered: 3, moved: 2, left: 1 });
    expect(r.emails.map((e) => [e.subject, e.move])).toEqual([["Late tomatoes", true], ["Your receipt from the seed shop", false], ["Bulbs to plant now", true]]);
    expect(t.moves).toEqual([]);
  });

  it("moves the older newsletters to _Add; the next run files them without putting them in the paper", async () => {
    const t = setup();
    const r = await backfill({ mail: t.mail, db: t.db, config: t.config, days: 30, now: NOW, dryRun: false });
    expect(r.moved).toBe(2);
    expect(t.moves).toEqual([["old2", "ADD"], ["old1", "ADD"]]);

    const a = await stageAEmail({ mail: t.mail, db: t.db, config: t.config, contentDir: mkdtempSync(join(tmpdir(), "bs-backfill-")), dryRun: false, now: NOW });
    const older = a.outcomes.filter((o) => ["Bulbs to plant now", "Late tomatoes"].includes(o.subject));
    expect(older.map((o) => o.destination)).toEqual(["_Sorting (older than 4 days: filed, not in the paper)", "_Sorting (older than 4 days: filed, not in the paper)"]);
    expect(t.db.prepare("SELECT count(*) n FROM sources WHERE channel = 'email'").get()).toEqual({ n: 1 }); // one newsletter, one source
    // Done: a second scan finds nothing (the run looked at the receipt too, and left it).
    expect(await backfill({ mail: t.mail, db: t.db, config: t.config, days: 30, now: NOW, dryRun: false })).toMatchObject({ considered: 0, moved: 0 });
  });

  it("takes 1 to 365 days, and has nothing to do inside the regular runs' window", async () => {
    const t = setup();
    await expect(backfill({ mail: t.mail, db: t.db, config: t.config, days: 0, now: NOW, dryRun: true })).rejects.toThrow(/1 to 365/);
    expect((await backfill({ mail: t.mail, db: t.db, config: t.config, days: 3, now: NOW, dryRun: true })).considered).toBe(0);
  });
});

describe("doctor's setup checks", () => {
  const CLIENT = "11111111-2222-3333-4444-555555555555";
  const site = (pages: Record<string, string>) =>
    (async (input: string | URL) => {
      const body = pages[String(input)];
      return body === undefined ? new Response("missing", { status: 404 }) : new Response(body, { status: 200 });
    }) as typeof fetch;
  const index = `<html><head><script type="module" crossorigin src="/paper/assets/main-x.js"></script></head></html>`;

  it("checks the reader website: up, built with this client ID, with its sign-in page", async () => {
    const good = site({ "https://me.github.io/paper/": index, "https://me.github.io/paper/assets/main-x.js": `const c="${CLIENT}"`, "https://me.github.io/paper/redirect.html": "ok" });
    expect((await checkReader("https://me.github.io/paper", CLIENT, good)).map((f) => f.level)).toEqual(["ok", "ok", "ok"]);

    const wrongId = site({ "https://me.github.io/paper/": index, "https://me.github.io/paper/assets/main-x.js": `const c=""`, "https://me.github.io/paper/redirect.html": "ok" });
    const f = await checkReader("https://me.github.io/paper/", CLIENT, wrongId);
    expect(f[1]).toMatchObject({ level: "fail", message: expect.stringContaining("ENTRA_CLIENT_ID") });

    const down = await checkReader("https://me.github.io/paper/", CLIENT, site({}));
    expect(down).toEqual([{ level: "fail", message: expect.stringContaining("Settings → Pages") }]);
    expect((await checkReader(undefined, CLIENT, site({})))[0]!.level).toBe("note");
  });

  it("checks the schedule still points at this folder", () => {
    const plist = (cli: string) => `<array><string>/opt/homebrew/bin/node</string><string>${cli}</string><string>run</string></array>`;
    const here = "/Users/me/Developer/The Broadsheet/apps/agent/src/cli.ts";
    expect(checkSchedulePaths(plist(here), here, () => true)[0]!.level).toBe("ok");
    expect(checkSchedulePaths(plist("/Users/me/Old/apps/agent/src/cli.ts"), here, () => false)[0]).toMatchObject({ level: "fail", message: expect.stringContaining("broadsheet install") });
    expect(checkSchedulePaths(plist("/Users/me/Other/apps/agent/src/cli.ts"), here, () => true)[0]!.level).toBe("note");
    expect(checkSchedulePaths(null, here, () => true)).toEqual([]);
  });

  it("checks the last runs and the backups", () => {
    const run = (minsAgo: number, errors: string[] = []) => ({ started_at: new Date(NOW.getTime() - minsAgo * 60_000).toISOString(), finished_at: null, errors_json: JSON.stringify(errors) });
    expect(checkRuns([run(5)], true, NOW)).toEqual([{ level: "ok", message: "last run 5 min ago" }]);
    expect(checkRuns([run(180)], true, NOW)[0]).toMatchObject({ level: "fail", message: expect.stringContaining("3 h ago") });
    expect(checkRuns([run(180)], false, NOW)[0]!.level).toBe("ok"); // not scheduled yet: nothing to expect
    expect(checkRuns([run(5, ["fetch failed"]), run(20)], true, NOW)[1]).toMatchObject({ level: "note", message: expect.stringContaining("fetch failed") });
    expect(checkRuns([], true, NOW)[0]!.level).toBe("note");

    expect(checkBackups(["2026-11-27", "2026-11-28"], "2026-11-28", null)).toEqual([{ level: "ok", message: "2 daily backups, the newest from 2026-11-28" }]);
    expect(checkBackups(["2026-11-20"], "2026-11-28", null)[0]!.level).toBe("fail");
    expect(checkBackups([], "2026-11-28", null)[0]!.level).toBe("note");
    expect(checkBackups(["2026-11-28"], "2026-11-28", "database disk image is malformed")[0]).toMatchObject({ level: "fail", message: expect.stringContaining("Restore a backup") });
  });
});
