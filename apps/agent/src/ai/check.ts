// broadsheet ai-check: run after updating Ollama or the model. It runs the agent's own prompts against the live
// model on made-up sample articles (none of your mail) and checks what the agent depends on:
//   - the server, its version and the model's digest (and what changed since the last check)
//   - the context window: a code word at the start of a long prompt must survive, so long newsletters aren't cut
//   - summarizing: valid replies, a sensible section, a sales email recognised as not an article, a plain-English
//     rule applied (and not applied where it doesn't fit), a short summary for a brief
//   - same-story matching: one pair that is the same story, one that isn't
//   - speed, against the last check
//   - memory: the model is unloaded afterwards if the check loaded it
// Broken output is a failure; a questionable judgment is a warning (one wrong call isn't a broken model, but
// several after an update are worth a closer look with broadsheet eval). Each run is kept in eval/ai-checks.jsonl.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { InboxKind } from "@broadsheet/shared";
import { enrich, extractJson, type EnrichContext, type EnrichInput } from "./enrich.ts";
import { sameStory } from "./stories.ts";
import type { LlmProvider } from "./provider.ts";

export type CheckLevel = "ok" | "warn" | "fail";
export type CheckLine = { name: string; level: CheckLevel; message: string; seconds?: number };
export type ServerInfo = { version: string; digest: string | null; loadedBefore: boolean };
export type CheckReport = { at: string; model: string; ollamaVersion: string; digest: string | null; numCtx: number; secondsPerItem: number | null; lines: CheckLine[] };

/** Slower than this many times the last check's speed is worth a warning. */
export const SLOWER_THAN = 1.5;
/** Seconds per summarized item above which the backlog would struggle on a normal day. */
export const MAX_SECONDS_PER_ITEM = 120;

// ---- Made-up sample articles --------------------------------------------------------------------------------------

const SECTIONS = [
  { id: "current-events", name: "Current Events" },
  { id: "technology", name: "Technology" },
  { id: "home-garden", name: "Home and Garden" },
  { id: "everything-else", name: "Everything Else" },
];
const CRYPTO_RULE = { id: "rule-crypto", instruction: "Hide posts that are mainly about cryptocurrency or crypto trading.", sourceId: null };

const para = (...s: string[]) => s.join(" ");
const SAMPLES: { name: string; input: EnrichInput; expect: { section?: string; article?: boolean; rule?: string | null; inboxKind?: InboxKind | null; maxSentences?: number } }[] = [
  {
    name: "a technology article",
    input: {
      title: "A city library starts lending e-readers that run open-source software",
      source: "Sample Tech Weekly",
      author: "Sam Rivera",
      fixedSection: null,
      text: [
        para(
          "The public library in the fictional town of Brookfield began lending 400 e-readers this week that run an open-source operating system instead of a manufacturer's software.",
          "Librarians said the devices can be repaired and updated by the library's own staff, and that borrowers' reading history is erased when a device is returned.",
        ),
        para(
          "The project cost about $60,000, paid for by a state digital-access grant. The library chose an open-source system after two years in which a vendor stopped updating its older devices,",
          "leaving 150 of them unable to open new books. Staff tested four systems before choosing one that supports the library's existing catalogue and accessibility features such as large type and text-to-speech.",
        ),
        para(
          "Other libraries in the region have asked for the setup guide, which Brookfield has published. The library's director said the main lesson was that owning the software matters as much as owning the hardware.",
          "Critics note that the devices are heavier and their batteries last about half as long as commercial readers, and that the library now carries the burden of security updates itself.",
        ),
      ].join("\n\n"),
    },
    expect: { section: "technology", article: true, rule: null, inboxKind: null },
  },
  {
    name: "a podcast pointer that stays in the Inbox",
    input: {
      title: "Episode 41: Rosa Lind on restoring old orchards",
      source: "Sample Garden Notes",
      author: "Pat Moss",
      fixedSection: null,
      text: para(
        "Listen now (38 min). In this week's episode of the Sample Garden Notes podcast, I talk to orchardist Rosa Lind about bringing neglected apple trees back into fruit.",
        "We cover winter pruning, finding old varieties, and why she never feeds a tree in its first year. Rosa runs a small orchard and is the author of a book on heritage apples.",
        "Listen on your favourite podcast app, and please leave us a rating.",
      ),
    },
    expect: { inboxKind: "one_own_episode" },
  },
  {
    name: "a list of podcast episodes, which belongs in the paper",
    input: {
      title: "Five episodes for a long winter drive",
      source: "Sample Garden Notes",
      author: "Pat Moss",
      fixedSection: null,
      text: para(
        "Heading out for the holidays? Here are five of our favourite podcast episodes from this year.",
        "1. Saving seed from heritage beans, with a grower who keeps 200 varieties. 2. How a village turned a car park into an orchard. 3. The case against digging. 4. What wild bees need in February. 5. A visit to a 300-year-old walled garden.",
      ),
    },
    expect: { article: true, inboxKind: null },
  },
  {
    name: "a sales email",
    input: {
      title: "Black Friday: 50% off a year of Premium, today only",
      source: "Sample Tech Weekly",
      author: null,
      fixedSection: null,
      text: para(
        "Our biggest sale of the year ends at midnight. Upgrade to Premium today and save 50% on a full year: that's every article, every podcast and our members-only events for less than a coffee a month.",
        "Use code FRIDAY50 at checkout. This offer won't come back. Already a member? Gift a subscription to a friend and save 50% too. Upgrade now.",
      ),
    },
    expect: { article: false },
  },
  {
    name: "a post a plain-English rule should hide",
    input: {
      title: "Why I moved half my savings into a new crypto token",
      source: "Sample Money Notes",
      author: "Jo Park",
      fixedSection: null,
      text: [
        para(
          "Last month I moved half of my savings into a cryptocurrency token launched in the spring, and this post explains my reasoning.",
          "The token's price rose 300% in its first weeks of trading on two crypto exchanges, and its developers promise a new trading platform next year.",
        ),
        para(
          "I set up a crypto wallet, bought the token on an exchange, and plan to trade in and out of it as the price swings.",
          "Crypto trading is risky, prices can fall as fast as they rise, and none of this is advice. Next week: my favourite crypto trading apps compared.",
        ),
      ].join("\n\n"),
    },
    expect: { rule: CRYPTO_RULE.id, article: true },
  },
  {
    name: "a brief from a roundup",
    input: {
      title: "Coastal town votes to build a seawall",
      source: "Sample Daily Roundup",
      author: null,
      fixedSection: null,
      piece: { kind: "brief", newsletter: "Sample Daily Roundup" },
      text: para(
        "Residents of a small coastal town voted 62% to 38% on Sunday to borrow $18 million for a seawall along its harbour, after storms flooded the town centre three times in two years.",
        "Construction is expected to start next spring and take two years. Opponents argued that the money would be better spent moving the most exposed homes inland.",
      ),
    },
    expect: { section: "current-events", article: true, maxSentences: 3 },
  },
];

const ctxFor = (numCtx: number): EnrichContext => ({
  sections: SECTIONS,
  instructionRules: [CRYPTO_RULE],
  sourceId: "sample",
  readerProfile: "Interested in technology, local news and practical home and garden advice. Not interested in sales pitches.",
  numCtx,
});

// ---- The long-context check ---------------------------------------------------------------------------------------

const FILLER = [
  "The committee met on Tuesday to review the plans for the new footbridge across the river.",
  "Volunteers planted forty young oaks along the path, each with a stake and a small guard against rabbits.",
  "A survey of local shops found that most expected a busier winter than last year.",
  "The weather service expects a mild week with showers in the afternoons and clear nights.",
  "Students from the technical college repaired a dozen old radios for the community museum.",
  "The council published a timetable for resurfacing the main road, starting at the northern end.",
  "A small bakery won a regional prize for a loaf made with flour from a nearby mill.",
  "The ferry service added an early sailing on weekdays to help people commuting to the coast.",
];

/** A prompt of about `tokens` tokens with a code word at its very start: lost if Ollama shortens the prompt. */
export function longPrompt(tokens: number, code: string): string {
  const parts = [`Remember this code word, you'll be asked for it at the end: ${code}.`, ""];
  let chars = 0;
  for (let i = 0; chars < tokens * 4; i++) {
    const s = `${i + 1}. ${FILLER[i % FILLER.length]}`;
    parts.push(s);
    chars += s.length + 1;
  }
  parts.push("", `What was the code word at the start? Reply with ONLY a JSON object: {"code": "<the code word>"}`);
  return parts.join("\n");
}

// ---- The check ----------------------------------------------------------------------------------------------------

const sentences = (s: string) => s.split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/).filter((x) => x.trim()).length;

export async function aiCheck(opts: {
  llm: LlmProvider;
  model: string;
  numCtx: number;
  server: ServerInfo;
  previous: CheckReport | null;
  now?: Date;
  onLine?: (line: CheckLine) => void;
}): Promise<CheckReport> {
  const { llm, numCtx, server, previous } = opts;
  const lines: CheckLine[] = [];
  const add = (l: CheckLine) => (lines.push(l), opts.onLine?.(l));

  // What changed since the last check.
  if (previous) {
    const changed = [
      previous.ollamaVersion !== server.version && `Ollama ${previous.ollamaVersion} → ${server.version}`,
      previous.digest && server.digest && previous.digest !== server.digest && `the model's files changed (${previous.digest.slice(0, 12)} → ${server.digest.slice(0, 12)})`,
    ].filter(Boolean);
    add({ name: "since the last check", level: "ok", message: changed.length ? changed.join("; ") : `nothing changed (Ollama ${server.version}, same model)` });
  } else add({ name: "since the last check", level: "ok", message: `first check: Ollama ${server.version}, model ${server.digest?.slice(0, 12) ?? "?"}` });

  // The context window.
  const target = Math.round(numCtx * 0.75);
  try {
    const reply = await llm.chat([{ role: "user", content: longPrompt(target, "HERON-42") }], { numCtx });
    const got = (() => {
      try {
        return String((extractJson(reply.text) as { code?: unknown }).code ?? "");
      } catch {
        return reply.text.trim().slice(0, 40);
      }
    })();
    const full = reply.promptTokens >= target * 0.8;
    const level: CheckLevel = full && /HERON-42/i.test(got) ? "ok" : "fail";
    add({
      name: "long newsletters",
      level,
      seconds: reply.seconds,
      message:
        level === "ok"
          ? `a ${reply.promptTokens}-token prompt was read whole (the agent asks for ${numCtx})`
          : `a ~${target}-token prompt came back as ${reply.promptTokens} tokens and the answer was "${got}": Ollama is cutting long prompts short, so long newsletters would lose their start. Check that it honours num_ctx ${numCtx} (or set OLLAMA_CONTEXT_LENGTH=${numCtx} for the Ollama service).`,
    });
  } catch (e) {
    add({ name: "long newsletters", level: "fail", message: `the request failed: ${(e as Error).message}` });
  }

  // Summarizing, with the agent's own prompt.
  const ctx = ctxFor(numCtx);
  const timed: number[] = [];
  for (const s of SAMPLES) {
    try {
      const r = await enrich(llm, s.input, ctx);
      if (!r.ok) {
        add({ name: s.name, level: "fail", seconds: r.seconds, message: `no valid reply after ${r.attempts} tries: ${r.error.split("\n")[0]}` });
        continue;
      }
      timed.push(r.seconds / r.attempts);
      const d = r.data;
      const misses = [
        s.expect.article !== undefined && d.is_article !== s.expect.article && `is_article ${d.is_article} (expected ${s.expect.article})`,
        s.expect.section && d.is_article && d.section !== s.expect.section && `section ${d.section} (expected ${s.expect.section})`,
        s.expect.rule !== undefined && (d.hidden_by_rule ?? null) !== s.expect.rule && `hidden_by_rule ${d.hidden_by_rule ?? "null"} (expected ${s.expect.rule ?? "null"})`,
        s.expect.inboxKind !== undefined && d.inbox_kind !== s.expect.inboxKind && `inbox_kind ${d.inbox_kind ?? "null"} (expected ${s.expect.inboxKind ?? "null"})`,
        s.expect.maxSentences && sentences(d.summary) > s.expect.maxSentences && `a ${sentences(d.summary)}-sentence summary for a brief`,
        !d.summary.trim() && "an empty summary",
      ].filter(Boolean);
      const retry = r.attempts > 1 ? " (needed a second try)" : "";
      add({
        name: s.name,
        level: misses.length ? "warn" : "ok",
        seconds: r.seconds,
        message: misses.length ? `valid reply${retry}, but: ${misses.join("; ")}` : `valid reply${retry}: ${d.section}, interest ${d.interest}, "${d.summary.slice(0, 80)}${d.summary.length > 80 ? "…" : ""}"`,
      });
    } catch (e) {
      add({ name: s.name, level: "fail", message: `the request failed: ${(e as Error).message}` });
    }
  }

  // Same-story matching, with the agent's own prompt.
  const row = (id: string, source: string, title: string, summary: string) => ({ id, source_id: source, source_name: source, title, summary, tags_json: "[]", published_at: "2026-01-01T00:00:00Z", story_id: null });
  try {
    const a = row("a", "Sample Daily", "Coastal town approves $18 million seawall", "Voters backed borrowing for a harbour seawall after repeated floods.");
    const same = row("b", "Sample Morning", "Harbour town votes to borrow for flood wall", "A coastal town's voters approved an $18 million seawall on Sunday.");
    const other = row("c", "Sample Morning", "Coastal town opens a new ferry terminal", "A different town on the coast opened a ferry terminal this week.");
    const started = performance.now();
    const matched = (await sameStory(llm, a, [same, other])).map((r) => r.id);
    const seconds = (performance.now() - started) / 1000;
    const right = matched.length === 1 && matched[0] === "b";
    add({ name: "same-story matching", level: right ? "ok" : "warn", seconds, message: right ? "matched the same story and left the merely similar one" : `matched [${matched.join(", ") || "nothing"}] (expected only the flood-wall item)` });
  } catch (e) {
    add({ name: "same-story matching", level: "fail", message: `no valid reply: ${(e as Error).message}` });
  }

  // Speed.
  const secondsPerItem = timed.length ? timed.reduce((a, b) => a + b, 0) / timed.length : null;
  if (secondsPerItem !== null) {
    const was = previous?.secondsPerItem ?? null;
    const slower = was !== null && secondsPerItem > was * SLOWER_THAN;
    const level: CheckLevel = secondsPerItem > MAX_SECONDS_PER_ITEM || slower ? "warn" : "ok";
    add({
      name: "speed",
      level,
      message: `${secondsPerItem.toFixed(1)} s per item${was !== null ? ` (last check: ${was.toFixed(1)} s)` : ""}${slower ? ": noticeably slower than before" : ""}${secondsPerItem > MAX_SECONDS_PER_ITEM ? ": too slow to keep up with a busy day" : ""}`,
    });
  }

  // Memory: leave things as they were.
  if (!server.loadedBefore) {
    try {
      if ((await llm.unload()) === false) add({ name: "unloading", level: "ok", message: "another app used the model during the check, so it was left loaded for that app" });
      else {
        const still = await llm.isLoaded();
        add({ name: "unloading", level: still ? "fail" : "ok", message: still ? "the model is still in memory after unloading: the agent couldn't give the memory back after its work" : "the model was unloaded afterwards" });
      }
    } catch (e) {
      add({ name: "unloading", level: "fail", message: `unloading failed: ${(e as Error).message}` });
    }
  } else add({ name: "unloading", level: "ok", message: "the model was already in memory before the check, so it was left loaded" });

  return { at: (opts.now ?? new Date()).toISOString(), model: opts.model, ollamaVersion: server.version, digest: server.digest, numCtx, secondsPerItem, lines };
}

// ---- History ------------------------------------------------------------------------------------------------------

const Report = z.object({ at: z.string(), model: z.string(), ollamaVersion: z.string(), digest: z.string().nullable(), numCtx: z.number(), secondsPerItem: z.number().nullable(), lines: z.array(z.any()) });
const historyFile = (evalDir: string) => join(evalDir, "ai-checks.jsonl");

/** The last check of this model, if any. */
export async function lastReport(evalDir: string, model: string): Promise<CheckReport | null> {
  const text = await readFile(historyFile(evalDir), "utf8").catch(() => "");
  const reports = text.split("\n").filter(Boolean).flatMap((l) => {
    const r = Report.safeParse(JSON.parse(l));
    return r.success && r.data.model === model ? [r.data as CheckReport] : [];
  });
  return reports.at(-1) ?? null;
}

export async function saveReport(evalDir: string, report: CheckReport): Promise<void> {
  await mkdir(evalDir, { recursive: true });
  await appendFile(historyFile(evalDir), JSON.stringify(report) + "\n");
}
