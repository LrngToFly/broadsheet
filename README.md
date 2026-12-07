# The Broadsheet

**A private, AI-ranked newspaper made from your newsletters, running on your own Mac.**

The Broadsheet reads the newsletters arriving in a dedicated email account (Substack, beehiiv, Ghost and the like), plus blogs and sites you follow by URL (RSS, Atom or JSON Feed), and turns them into a sectioned "newspaper" you read on your iPhone, iPad or any browser. A local AI model summarizes, files and ranks every item for *you*, learning from your ratings and your own words. Nothing about your reading leaves your own Mac and your own Microsoft account.

---

## Executive summary

| | |
|---|---|
| **Problem** | Dozens of newsletters a day bury the few pieces worth reading, and the inbox has no notion of what you care about. |
| **Solution** | An agent on a Mac reads each newsletter as it arrives, has a local AI model summarize, file and score it, and publishes a ranked paper to a private folder that a web app on your phone reads. |
| **Privacy** | No cloud AI, no server, no third-party service. The AI runs on the Mac; the paper lives in your own OneDrive App Folder; the reader signs in with your Microsoft account. Article text is kept only for a few days. |
| **Cost** | Free to run: open-source model (Gemma via Ollama), a free Outlook.com account, GitHub Pages for the web app. |
| **Status** | In daily use, and ready for others to run their own copy. Personalization, hiding and rules, roundups, model comparison, a native Mac admin app, and a setup guide with an install script are all built (Phases 0–4; see [Install your own copy](#install-your-own-copy)). |

## What it does

- **Reads and files your newsletters.** New mail is collected every 15 minutes. Each newsletter becomes a source automatically, and its emails are filed into Outlook folders that mirror the paper's sections. Account mail (sign-ins, receipts, welcomes) is left alone. Sites you follow by URL are checked every hour, or as often as you choose for each one.
- **Summarizes and ranks with a local AI.** Gemma 4 (12B) writes a summary and key points, picks a section, and scores how interesting each item is *to you*. The ranking blends that with your ratings of authors and topics, freshness, and how widely a story is covered.
- **Learns from you.** 👍 👌 👎 ratings with an optional "why", newsletters you mark as paid ranked higher, a free-text **In your own words** profile, and rules written in plain English ("never show crypto posts") or as exact conditions. Gemma drafts rule suggestions from what you hide, and nothing is hidden beyond one item until you approve.
- **Handles real newsletters.** Roundups (many short stories in one email) are split into briefs: **News in Brief** on the Front Page, **In brief** on each section. The same story from several newsletters is matched, shown once as a brief, and ranked higher. Newsletters you always want, such as a daily letter, get a pinned panel, and the day's cartoon has its own spot.
- **Respects the Mac it runs on.** The Mac is also someone's personal computer, so AI work runs only when nobody is using it (idle time, memory, load and thermal checks) and gives the memory back when done.
- **Keeps your place across devices.** Ratings, saves, hides and what you've read sync between your phone, tablet and computer; read articles drop out after a refresh, and their emails are marked read in Outlook.
- **Stays safe on a home computer.** Daily database backups (and a weekly copy in OneDrive), an integrity check before every run, atomic file writes, and repair of anything a power cut interrupts. A Mac notification says when runs keep failing, and the reader says when the paper is out of date.

## How it works

```mermaid
flowchart LR
  subgraph Mac["Your Mac"]
    AG["Agent<br/>(TypeScript / Node, every 15 min)"]
    AI["Ollama + Gemma 4<br/>(local AI)"]
    DB[("SQLite<br/>sources · rules · preferences")]
    AD["Broadsheet Admin<br/>(SwiftUI menu-bar app)"]
  end
  MAIL["Newsletter mailbox<br/>(Outlook.com)"]
  FEEDS["Blogs and feeds"]
  OD["Your OneDrive<br/>App Folder"]
  PWA["Reader web app<br/>(GitHub Pages)"]
  PHONE["iPhone · iPad · browser"]

  MAIL -- Microsoft Graph --> AG
  FEEDS --> AG
  AG <--> AI
  AG <--> DB
  AD -- reads; runs agent commands --> DB
  AG -- edition, articles, images --> OD
  PWA -- your Microsoft sign-in --> OD
  PHONE --> PWA
  PWA -- ratings, hides, reads --> OD
```

1. **Collect** (no AI): fetch new mail and feed posts, recognise the source, apply exact rules, file the email, clean the article, split roundups.
2. **Publish**: rank and write the edition and its articles to the OneDrive App Folder, so new items appear straight away with their opening lines.
3. **Read** (AI, only while the Mac is idle): Gemma summarizes, sections and scores each item, checks your plain-English rules, matches the same story across newsletters, and the paper is republished.
4. **Your actions** from any device travel back through the same private folder and are applied at the start of the next run.

## Privacy by design

- **One dedicated account.** The Broadsheet signs in only to a newsletter-only Outlook.com account, never your personal mailbox.
- **No cloud AI.** Every summary, score and rule check is done by an open model on your own Mac.
- **No server.** The web app is static files; it reads only its own OneDrive App Folder, with your own Microsoft sign-in, and can't see the rest of your OneDrive.
- **Little kept, briefly.** Articles, summaries and images are deleted after a few days. What's kept long term is your sources, rules, settings, your own words, and what you rated (titles and ratings, never article text).
- **Your data, exportable.** Export and import everything as one file; forget any rating, or all of them.

## Install your own copy

The full step-by-step guide is **[docs/DEPLOY.md](docs/DEPLOY.md)** (about an hour, mostly downloads). In short:

**You'll need:** a Mac with Apple silicon and 16 GB of memory or more (it runs the AI model), about 15 GB of free disk space, a free GitHub account, and Xcode only if you want the Mac admin app.

1. **A mailbox just for newsletters:** a free Outlook.com account; move your subscriptions to it.
2. **Register the app with Microsoft** (free, in the Entra admin center) to get a client ID; the guide lists the exact settings.
3. **Your reader website:** fork this repository, turn on GitHub Pages, add the client ID as the `ENTRA_CLIENT_ID` variable, and run the deploy workflow.
4. **The Mac:** clone your fork and run the install script, which checks the Mac and asks before installing anything (Node, pnpm, Ollama and the Gemma model):
   ```bash
   scripts/install.sh --client-id <your client id>
   ```
   It creates the config file, signs in to the newsletter account, creates the Outlook folders, offers to file older newsletters already in the Inbox (`broadsheet backfill`, kept out of the paper), checks everything, schedules the agent every 15 minutes and builds Broadsheet Admin. It's safe to run again; `--check` only reports what it would do.
   If anything goes wrong later, `pnpm agent doctor` checks the whole setup (sign-in, folders, OneDrive, the AI model, the schedule, runs and backups, and your reader site) and says what to fix.
5. **Read it:** open `https://<you>.github.io/broadsheet/` on your phone, sign in with the newsletter account, and add it to your Home Screen.

## Repository

| Path | What it is |
|---|---|
| [`apps/agent`](apps/agent) | The agent and its `broadsheet` command line (TypeScript, Node 26, SQLite via `node:sqlite`, Microsoft Graph, Ollama). |
| [`apps/reader`](apps/reader) | The reader web app (React, Vite, installable PWA, works offline), deployed to GitHub Pages. |
| [`apps/admin`](apps/admin) | Broadsheet Admin, the Mac menu-bar app (SwiftUI): status, sources, sections, email, rules, settings, data. |
| [`packages/shared`](packages/shared) | Schemas shared by the agent and the reader (Zod): config, edition, actions, rules. |
| [`PLAN.md`](PLAN.md) | The architecture and implementation plan, with every design decision. |
| [`docs/`](docs) | The setup guide ([DEPLOY.md](docs/DEPLOY.md)), and what each phase built: [Phase 1](docs/phase-1.md) · [Phase 2](docs/phase-2.md) · [Phase 3](docs/phase-3.md) · [Phase 4](docs/phase-4.md). |
| [`scripts/install.sh`](scripts/install.sh) | Sets up a Mac: checks it, installs what's missing with your OK, signs in, schedules the agent, builds Admin. |

## Getting around

```bash
pnpm install
pnpm test                    # the agent's tests (Vitest)
pnpm typecheck
apps/admin/build.sh --test   # Broadsheet Admin's tests (Swift Testing)
apps/admin/build.sh          # build and install Broadsheet Admin
pnpm agent doctor            # check the whole setup and say what to fix
pnpm ai-check                # after updating Ollama or the model: the agent's prompts on made-up samples
pnpm agent run               # what the schedule runs every 15 minutes
```

Every change Admin makes is also a `broadsheet` command (`sources`, `sections`, `rules`, `mail`, `settings`, `backups`, `eval` and more); `pnpm agent` on its own lists them.

## Status

| Phase | Scope | |
|---|---|---|
| 0 | Spikes: sign-in, mail, OneDrive, Gemma, activity sensing | ✅ |
| 1 | The working paper: collect, summarize, file, publish, read on the phone, run unattended | ✅ |
| 2 | Personalization: ratings, learning, hiding and rules, your own words, roundups, model comparison | ✅ |
| 3 | Broadsheet Admin, the Mac app; following by URL (RSS, Atom, JSON Feed); backups and crash safety | ✅ |
| 4 | Ready to share: the [setup guide](docs/DEPLOY.md) and [install script](scripts/install.sh), nothing tied to one copy, a first-install scan that files an existing mailbox, and `doctor` as a full setup checker ([docs/phase-4.md](docs/phase-4.md)) | ✅ |
