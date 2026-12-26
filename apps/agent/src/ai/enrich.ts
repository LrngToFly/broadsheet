// Ask the model to summarize, section and score one item (PLAN.md §5). Ollama can't enforce a JSON
// schema for gemma4:12b, so the schema goes in the prompt and the reply is checked in code: one retry
// with the validation error, then the item is marked failed and tried again on a later run.
import { z } from "zod";
import { enrichmentJsonSchema, enrichmentSchema, FALLBACK_SECTION_ID, type Enrichment } from "@broadsheet/shared";
import type { ChatMessage, LlmProvider } from "./provider.ts";
import { SCORING_GUIDE } from "./profile.ts";

export type EnrichInput = {
  title: string;
  source: string;
  author: string | null;
  text: string;
  /** A section the source is fixed to: the model is told, and its choice is ignored. */
  fixedSection: string | null;
  /** One piece of a split newsletter (PLAN.md §4.4): a brief from a roundup, or an article from a multi-section one. */
  piece?: { kind: "brief" | "article"; newsletter: string } | null;
};

export type EnrichContext = {
  sections: { id: string; name: string }[];
  instructionRules: { id: string; instruction: string; sourceId: string | null }[];
  sourceId: string;
  readerProfile: string;
  numCtx: number;
};

export type EnrichResult =
  | { ok: true; data: Enrichment; attempts: number; seconds: number; truncated: boolean; contextUsed?: number }
  | { ok: false; error: string; attempts: number; seconds: number; contextUsed?: number };

// ---- Fitting the article into the context -------------------------------------------------------------
// Ollama's MLX runner reads a prompt longer than num_ctx whole, but then uses more memory than it planned for and
// takes minutes; and whether it does so isn't promised. So the whole conversation, the retry included, is kept
// under num_ctx. Characters per token vary a lot (2026-12-14, from Ollama's log): prose is about 4, but a
// newsletter that is mostly a table of numbers was about 1.9, because digits and punctuation cost a token each.
// Fitting those two newsletters gave about 4.75 characters a token for letters and spaces, 1 token for each digit
// or punctuation mark and 0.5 for other non-ASCII characters; the estimate below counts words at 4, which put it
// about 5% over the table's real count and about 20% over the prose's.

/** The longest reply asked of the model (num_predict). A valid one is a few hundred tokens. */
export const MAX_REPLY_TOKENS = 1024;
/** Room kept for the reply, and for the one retry: the first reply and the correction go back in, then a new reply. */
export const REPLY_RESERVE_TOKENS = 2 * MAX_REPLY_TOKENS + 500;
/** The chat template's own tokens around the messages. */
const TEMPLATE_TOKENS = 50;
/** Read at least this much of an article, even with a very small context. */
const MIN_ARTICLE_TOKENS = 1000;
/** How long the schema problem sent back with the retry may be (it counts against the reserve). */
const MAX_PROBLEM_CHARS = 1000;

/** What one character costs, as an estimate on the high side for Gemma's tokenizer. */
function charTokens(c: number): number {
  if (c >= 0x2e80) return 1; // Chinese, Japanese, Korean, emoji: about one token each
  if (c > 127) return 0.5; // accented letters, curly quotes, dashes: mostly part of a word's token
  if (c >= 48 && c <= 57) return 1; // each digit is a token of its own
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 32 || c === 9 || c === 10 || c === 13) return 1 / 4; // words
  return 1; // punctuation and symbols: often a token each (tables, link-heavy text)
}

/** An estimate of how many tokens the text is, on the high side. */
export function estimateTokens(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) n += charTokens(text.charCodeAt(i));
  return Math.ceil(n);
}

/** The start of the text that fits in `budget` tokens (by estimateTokens), and whether any was cut. */
export function fitToTokens(text: string, budget: number): { text: string; truncated: boolean } {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    n += charTokens(text.charCodeAt(i));
    if (n > budget) {
      const high = i > 0 && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800; // don't split an emoji in half
      return { text: text.slice(0, high ? i - 1 : i), truncated: true };
    }
  }
  return { text, truncated: false };
}

/** How many tokens of article fit in numCtx after the instructions, the item's header and the reply reserve. */
export function articleBudget(numCtx: number, around: string[]): number {
  const fixed = around.reduce((sum, s) => sum + estimateTokens(s), 0) + TEMPLATE_TOKENS + REPLY_RESERVE_TOKENS;
  return Math.max(MIN_ARTICLE_TOKENS, numCtx - fixed);
}

const CUT_NOTE = "\n[… the rest of the article is cut for length]";

export function buildMessages(item: EnrichInput, ctx: EnrichContext): { messages: ChatMessage[]; schema: ReturnType<typeof enrichmentSchema>; truncated: boolean } {
  const rules = ctx.instructionRules.filter((r) => !r.sourceId || r.sourceId === ctx.sourceId);
  const schema = enrichmentSchema(ctx.sections.map((s) => s.id) as [string, ...string[]], rules.map((r) => r.id));

  const system = [
    `You are the editor of "The Broadsheet", a private newspaper built from one reader's newsletters.`,
    `For the item you are given, reply with ONLY a JSON object (no prose, no code fence) matching this JSON Schema:`,
    enrichmentJsonSchema(schema),
    ``,
    `Sections (use the id):`,
    ...ctx.sections.map((s) => `- ${s.id}: ${s.name}`),
    ``,
    `Be accurate and neutral; never invent facts that are not in the text.`,
    `Choose the single most specific section that fits, even loosely. Use ${FALLBACK_SECTION_ID} only when no other section fits at all.`,
    `Set is_article to false ONLY when the email's main purpose is to sell something (a sale, discount or upgrade offer), to ask for money or votes, or to manage an account (receipt, sign-in, welcome).`,
    `Everything else IS an article, including short posts, personal essays, holiday reflections, and video posts with a description. When unsure, set is_article to true.`,
    `Set inbox_kind when the WHOLE email is one of these, and to null otherwise:`,
    `- "confirmation": asks to confirm a subscription or address, or confirms a sign-up, order or payment.`,
    `- "welcome": greets a new subscriber and says what to expect.`,
    `- "donation": its purpose is to ask for donations or contributions to the sender (any news in it only leads up to the ask). Not a sale or subscription offer, and not an article with an appeal above or below it.`,
    `- "one_own_episode": points to exactly ONE episode of the sender's OWN podcast or show, with little more than a description, guest bio, show notes or player links.`,
    `  An email that lists or recommends TWO OR MORE episodes ("ten episodes for your trip", "best of the podcast") is NOT this: set inbox_kind to null and is_article to true. Also null: an episode of someone else's podcast, a written article or transcript that can be read instead of listening, and an article that only mentions a podcast.`,
    `  Count episodes, not topics: "On today's show, we discuss:" followed by a list of topics, links, films or books is the show notes of ONE episode, so that email is "one_own_episode".`,
    `When unsure, set inbox_kind to null.`,
    `Tags are 1-3 word topics, lower case.`,
    rules.length
      ? [`The reader has these rules. If the item clearly breaks one, set hidden_by_rule to its id; otherwise null:`, ...rules.map((r) => `- ${r.id}: ${r.instruction}`)].join("\n")
      : `Set hidden_by_rule to null.`,
    ``,
    SCORING_GUIDE,
    ``,
    `The reader:`,
    ctx.readerProfile.trim() ||
      `No description or ratings yet. They follow these sections: ${ctx.sections.map((s) => s.name).join(", ")}. Score on substance: original reporting and analysis high, thin or promotional posts low.`,
  ].join("\n");

  const header = [
    `Title: ${item.title}`,
    `Source: ${item.source}${item.author ? ` (by ${item.author})` : ""}`,
    item.fixedSection ? `This source always goes in section "${item.fixedSection}".` : ``,
    item.piece?.kind === "brief"
      ? `This is ONE short story from the roundup newsletter "${item.piece.newsletter}". Judge it on its own. Write the summary in 1-2 sentences; key_points may be empty.`
      : item.piece
        ? `This is one piece of the newsletter "${item.piece.newsletter}", which covers several subjects. Judge it on its own.`
        : ``,
    ``,
  ].join("\n");

  const fit = fitToTokens(item.text, articleBudget(ctx.numCtx, [system, header, CUT_NOTE]));
  const truncated = fit.truncated;
  const user = `${header}\n${truncated ? fit.text + CUT_NOTE : item.text}`;

  return { messages: [{ role: "system", content: system }, { role: "user", content: user }], schema, truncated };
}

export function extractJson(raw: string): unknown {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1]! : raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1);
  try {
    return JSON.parse(body);
  } catch (e) {
    // Gemma sometimes doubles the quote before a key ({"a": 1, ""b": 2}), and does it again on every retry.
    const repaired = body.replace(/([{,]\s*)""(?=\w+"\s*:)/g, '$1"');
    if (repaired === body) throw e;
    return JSON.parse(repaired);
  }
}

export async function enrich(llm: LlmProvider, item: EnrichInput, ctx: EnrichContext): Promise<EnrichResult> {
  const { messages, schema, truncated } = buildMessages(item, ctx);
  let seconds = 0;
  /** The most of the context any attempt used (prompt and reply, as Ollama counted them). */
  let contextUsed = 0;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const reply = await llm.chat(messages, { numCtx: ctx.numCtx, maxTokens: MAX_REPLY_TOKENS });
    seconds += reply.seconds;
    contextUsed = Math.max(contextUsed, reply.promptTokens + reply.outputTokens);
    let problem: string;
    try {
      const parsed = schema.safeParse(extractJson(reply.text));
      if (parsed.success) return { ok: true, data: parsed.data, attempts: attempt, seconds, truncated, contextUsed };
      problem = z.prettifyError(parsed.error);
    } catch (e) {
      problem = `the reply was not valid JSON (${(e as Error).message})`;
    }
    if (attempt === 2) return { ok: false, error: problem, attempts: attempt, seconds, contextUsed };
    const shortProblem = problem.length > MAX_PROBLEM_CHARS ? `${problem.slice(0, MAX_PROBLEM_CHARS)}…` : problem;
    messages.push({ role: "assistant", content: reply.text }, { role: "user", content: `That reply doesn't match the schema:\n${shortProblem}\nReply again with ONLY the corrected JSON object.` });
  }
  throw new Error("unreachable");
}
