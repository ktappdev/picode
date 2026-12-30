# Changelog

All notable changes to picode are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/).

## [0.10.11] — 2026-12-30

### Changed

- The coordinator treats a brief handed off from the operator's helper Pi session as the operator's own request, limited to the brief's `Scope:` line, without questioning its origin or asking for approval again.

## [0.10.10] — 2026-12-24

### Fixed

- Worker and runner progress reports are plain notes. Sending one with `re=<id>` settled the coordinator's request before the final report.
- `picode_status` shows the request text under each owed reply (kept up to 4000 characters, with a truncation note), so a queued request can be read before replying. Records written by older versions still show their summary.
- The "no owed reply matches re" warning says the message was still sent.
- `picode_tab_close` on a tab that is already gone says so, and the coordinator-tab, protected-tab and unowned-tab refusals are reported separately.
- The coordinator dispatches reviews and worktree scans only after the writer's task has settled, against a fixed commit range or diff.

## [0.10.9] — 2026-12-15

### Changed

- `/picode-quiet` also collapses pi's `codemode` rows to one summary line (nested call names + duration) instead of the full script, call list, and output preview. A failed script keeps its line and names the failing call; expanding the row still shows pi's full view. Requires pi ≥1.0.1 for the tool-renderer hook — on an older host quiet leaves codemode rows loud.

## [0.10.8] — 2026-12-12

### Changed

- The coordinator leans on the team. When a worker role fits the work, the coordinator assigns it to that role: reviewers audit finished diffs, scouts handle discovery, bug-hunters diagnose, and testers reproduce. It keeps direction, decisions, quick checks, and final verification. Non-trivial diffs go to a reviewer rather than a line-by-line audit by the coordinator. Trivial changes skip review. Changes to auth, security, the data layer, or public APIs are always reviewed.
- The designer owns frontend UI from design through implementation instead of handing a spec to a builder. Each feature has one owner, chosen by its hard part. UI with thin glue stays with the designer. Real backend work, such as new endpoints, schema changes, auth, or business rules, goes to a builder. In that case the API contract is settled first, and the review names the point where the two sides meet.
- README and AGENTS.md describe the team-first coordinator.

## [0.10.7] — 2026-12-11

### Added

- `spawn_worker` and `revive_closed_session` take an optional `label` (a short task name such as `auth-fix`). The pane is named `📬 <label> · <emoji> <picodeId>`; the picodeId stays last so pane scans and the coordinator-split guard still work. A reused pane is relabelled, or reset to the default name when no label is given.

### Changed

- `picode_run` panes are labelled `▶ <command>` (whitespace collapsed, truncated to 32 characters) instead of `picode-run`.

## [0.10.6] — 2026-12-10

### Changed

- Scout prompts name the `agent_browser` tool and its console, error, and network checks, and say to stop at sign-in walls. The coordinator prompt points to the same tool and to the `agent-browser` binary it needs.

## [0.10.5] — 2026-12-10

### Changed

- The coordinator delegates project edits to a builder and stays hands-on with diagnosis, decisions, and verification. It dispatches broad discovery to a scout, starts independent work in parallel, and runs routine checks as commands.
- Scouts use progress notes that keep requests open and attach their findings to the final handoff.

### Fixed

- Rex pane cleanup explains why each pane was refused or skipped. The pane survey clarifies that idle and done workers still have a running Pi process.

## [0.10.4] — 2026-12-09

### Changed

- **Rex scrollback reads** fetch the requested tail when possible and fall back to a full capture when needed.

### Fixed

- **Rex worker placement** checks live worker statuses when choosing among eligible split targets, so idle panes receive the intended preference.

## [0.10.3] — 2026-12-08

### Changed

- **Clean up when the task is settled.** The coordinator closes finished worker panes and empty tabs once the task settles, instead of keeping idle workers for reuse. Cleanup waits while replies are owed, barriers are armed, or workers are working or blocked. Respawning with `spawn_worker` is cheap, so finished panes are not kept open.

## [0.10.2] — 2026-12-08

### Changed

- **Manager-first coordinator.** Delegate work early when it saves time or model cost, including parallel scouting across packages. The coordinator owns decisions and verification and can implement directly when needed.

### Fixed

- Align the investigation, worker selection, and review guidance with the coordinator's role. Allow reviewers to audit coordinator-authored diffs.

## [0.10.1] — 2026-12-08

### Fixed

- Preserve the original request during delayed worker delivery and show parallel dispatch to distinct workers with the returned envelope IDs.
- Document when Rex splits the coordinator pane and align cleanup and sit-rep instructions with Rex process guards.

## [0.10.0] — 2026-12-07

### Changed

- **Breaking: Rex-only coordinator runtime.** Herdr terminal integration has been removed; run coordinators in Rex and unset `PICODE_RUNTIME=herdr` or set it to `rex`. Existing Herdr-era Picode data and legacy work archives remain in place; terminal panes are not migrated automatically.

## [0.9.1] — 2026-12-07

### Fixed

- **Project secrets:** Document how to pass the executable and arguments separately, add a verification example that never displays the secret, and distinguish a command launch failure from a missing credential.

## [0.9.0] — 2026-12-07

### Changed

- **Project secrets:** Default to owner-only files outside the checkout, enabling Linux and unattended use without Keychain prompts. macOS Keychain remains opt-in via `PICODE_SECRET_STORE=keychain`; existing entries are not migrated.

## [0.8.0] — 2026-12-07

### Added

- **Project secrets:** On macOS, coordinators can collect named secrets through a masked Pi prompt, save them to Keychain for the current checkout, and pass them to a trusted command on stdin without displaying the value or command output. Verified in Rex.

## [0.7.1] — 2026-12-07

### Fixed

- **Rex worker layout:** choose the automatic split direction from the terminal's actual columns and rows rather than its normalized layout rectangle, matching Herdr's adaptive behavior.

## [0.7.0] — 2026-12-07

### Fixed

- **Four papercut regressions from real coordinator runs** (security-audit-suite workspace, PC-001/002/005/006):
  - `picode_finish` now says explicitly when a handoff settles a pending request — the handoff body doubles as the reply, and a worker closing out mid-assignment could silently clear the coordinator's obligation with a note that answered nothing.
  - `spawn_worker` no longer emits the spurious "did not become idle within 30s" warning on healthy slow-boot spawns: when the idle-wait lapses, it polls up to 30s more for the worker's picode registration (state.json newer than the launch moment) and only warns when neither signal appeared; new workers are therefore visible in an immediate `picode_list` after the tool returns.
  - `picode_purge` treats a `running`-state thread whose writer PID is dead as stale immediately, so a pane-closed worker is purgeable right after `cleanup_panes` instead of being skipped as "active (running)" until its heartbeat ages out.

### Changed

- **Hands-on coordinator.** The coordinator keeps its configured tools for direct inspection, verification, and routine Git/GitHub work. It delegates code implementation by default, but an operator can say “you do this” to have it implement and verify the task personally. Worker tool restrictions are unchanged.

- **Hypa removed from prompts and docs.** Picode no longer assumes Hypa compression tools: the scout prompt drops the "Hypa first" rule in favor of lean bash + compact summaries, and the README no longer advertises the extension (its listed install repo was already a 404).

- **Work journaling replaced by a papercut journal.** Coordinators and workers review their session context at the end of each work run and explicitly report actionable tool, harness, and setup friction before their final response/report through `picode_journal` into shared `.picode/issues.md`; repeat open issues accumulate evidence. Operators mark issues solved with `/picode-journal solve PC-001 [note]`, the monitoring CLI, or a Markdown checkbox. No automatic summaries, model forks, or compaction; old work journals remain read-only archives and obsolete model/cadence settings are ignored. CLI and MCP share the same atomic, cross-process-safe file storage, independently of the coordination backend.

### Added

- **Rex support.** Start the coordinator in Rex or Herdr with the same Picode tools. Rex supports worker spawning and reuse, native Pi status, exit notifications, pane and tab cleanup, and explicit revival into the worker's saved session. Rex command panes report the actual process exit code. Automatic restoration after a Rex server restart is not supported.
- **Picode badge — tell a picode session apart from a plain pi one at a glance.** A fresh picode session and a plain pi session render identically until workers start appearing, so every picode now stamps `📬 picode · <role emoji> <role>` in three places: a persistent widget above the editor, the terminal title, and the Herdr pane label (`📬 picode ⚪ coordinator`). The role stays the last word of the pane label, so `extractRole` pane lookup still works; the `never split the coordinator` guard in `spawn.ts` now parses labels by their last word so the badge cannot defeat it.
- **`urgency="interrupt"` — redirect a worker mid-task.** A third wire urgency level between `high` and `low`: it steers like `high` _and_ preempts, so a course correction lands before the receiver's next model request instead of after it finishes the plan it was already on. The receiver's tool calls that have not started yet are refused (`tool_call` returning `block`), which ends the batch early and lets pi pull the interrupt into context at the next turn boundary; an interrupt is labelled `[interrupt request from …]` in the envelope header so it never reads as one more queued note. It cannot cancel a tool call already running — a long build still has to return first. `high` is unchanged, `low` is still the default, and receivers that do not know the level still read it as `low` (§6 must-ignore). Deliberately implemented without `ctx.abort()`: pi's abort contract returns queued messages to the editor, which in an autonomous worker pane strands picode traffic in an input box nobody submits. Wired through `picode_send`, `/picode-send`'s CLI equivalent (`picode-cli.mjs send --urgency interrupt`), the capability token, the coordinator prompt (new "Course correction (interrupt)" section), the shared communication model, and the worker contract. See `src/core/interrupt.ts`.

### Fixed

- Isolated sit-rep tests from the developer's global journal-cadence preference.
- **Sit-reps no longer fire while the work is finished.** The periodic sit-rep was gated on tracked worker panes, so an idle worker that had already replied kept waking the coordinator for a full agent run every ten minutes until the empty-check cap paused it — the coordinator's own "the task is delivered, what do I do with these panes?" loop. A sit-rep now only runs when coordination is actually in flight: a reply this picode is waiting on, an armed barrier, or a reply it owes. Idle workers that answered are reusable context, not unfinished work, and the injected prompt now says so explicitly instead of telling the coordinator to "reassign or close idle workers". `src/core/sitrep.ts`, `src/lifecycle.ts`, `src/prompts/herdr/coordinator.md`.

## [0.6.0] — 2026-09-16

### Added

- **`revive_closed_session` — bring a stopped worker back on duty.** Resumes a worker's own Pi session (`--session`) in a fresh or reclaimed Herdr pane with full tools, its journal, its mailbox, and any replies it still owed, then hands it the continuation in one call. Distinct from the Restate `deliverDue` wake (which boots a _blank_ agent that only has the due envelope). Coordinator-only, one worker at a time, and requires a `task` — the point is a specific continuation, not an aimless resurrection. The result reports `context_age_minutes` and `head_moved_since_exit` so a stale revival is visible before it does damage. Pass `dry_run=true` to inspect a candidate without opening a pane.
- **`picode_finish` — worker handoff notes.** Workers close an assigned task with one call that both records a durable handoff (`outcome`, `changed`, `leftUnverified`) and sends the final report. The note is written before the send, so a failed report cannot lose the record, and it is authored by the worker rather than the coordinator — the coordinator knows what it asked for, the worker knows what happened. Stored at `.picode/picodes/<id>/handoff.json` (per-picode, so no shared-file write races and purge takes it away).
- **Recent workers ledger.** A bounded digest of the most recent workers, on demand via `picode_list(recent=true)`: derived area (the directories each worker actually touched, read out of its session JSONL), liveness, context age, whether commits landed since it stopped, and what its handoff left unverified. This is the discovery layer that makes `revive_closed_session` reachable at all — without it the coordinator has no way to know which dead worker knows what. Deliberately derived, never authored: a worker whose pane was killed still appears. The `--picode-revived` flag carries the stop timestamp into a resumed session, which is told plainly that its context predates the gap and that it must re-read before editing.
- **Coordinator: "use the internet when in doubt" rule** — when uncertain, needs more info, or about to assume, coordinator should search using any available web search or URL fetch tools before directing workers. Works with any web extension (e.g. pi-web-access).
- **Journal model + cadence configurable via `/picode-models`** — the interactive model selector now includes a `journal` role and a `(journal cadence)` entry. Set a cheap model for journal forks and choose cadence (`turn`/`done`/`off`) without CLI flags. Both also configurable via `.picode/models.json` keys `"journal"` and `"journal-cadence"`. CLI flags (`--picode-journal-model`, `--picode-journal`) still override.
- **Journal model + cadence in auto-created default `models.json`** — fresh installs now get `"journal": "deepseek/deepseek-v4-flash"` and `"journal-cadence": "done"` out of the box, preventing 402 balance errors when the coordinator's model is out of quota.

### Changed

- **Journal cadence default is now `done`** — was `turn` (one forked LLM call per ~2 min of work). Now defaults to one entry per run at agent_end, drastically reducing background model calls. Still switchable to `turn` or `off`.

### Fixed

- **`npm run test:unit` no longer hangs when the suite runs inside a Herdr pane.** The suite inherited `HERDR_ENV`/`HERDR_WORKSPACE_ID` from the developer's shell, so the two tests that flip `HERDR_ENV=1` to get past the coordinator's must-run-in-herdr guard also satisfied `startHerdrListener`'s guard and opened a real subscription to the live daemon — a socket nothing closed, which kept libuv alive so `node --test` never exited after reporting every test green. `test/unit.test.ts` now clears the Herdr env in `beforeEach` and restores it in `afterEach`, and `herdr/listener.ts` exports `getListenerHandle()` so a started listener can be released without a `session_shutdown` (the only path that stopped it before). Documented in AGENTS.md under "Test hermeticity".
- **Forced purge reconciles coordinator ledgers** — purging a dead worker with `force=true` now clears matching obligations, owed replies, and barrier references from the coordinator instead of waiting for deadline expiry. Normal purge also protects workers referenced by the current coordinator.
- **Journal fork 402 errors** — when the coordinator's model is out of balance, journal forks (and compaction forks) that inherited it would die silently. Now: fresh installs get a cheap journal model, users can set one via `/picode-models`, and 402/balance errors produce an actionable message pointing to `/picode-models`.
- **Idle sit-reps are now bounded** — the periodic sit-rep wakes the coordinator with a full agent run over its whole context (measured at ~470k tokens of prefill per turn on a long-lived session), and it used to fire every 10 minutes for as long as any worker pane was still tracked — all night, on nothing. It now compares the picture it inspects (tracked panes, obligations, barriers, owed replies) against the last check: after 3 consecutive checks find no changes the timer stops itself, tells the operator once, and stays silent until an operator message or a delivered envelope re-arms it. Tune with `PICODE_SITREP_MAX_IDLE` (`0` = poll forever) alongside the existing `PICODE_SITREP_INTERVAL_MS`. A sit-rep run that changed nothing also skips its journal fork, so a no-op check costs one model call instead of two.

## [0.5.19] — 2026-07-18

### Removed

- **Custom picode footer** — removed the custom footer implementation (computeTps, buildStatsRows, formatTokens, etc.) and all footer reactivity. Picode now falls back to whatever footer the user has installed for pi. 430 lines removed.

### Fixed

- **cleanup_panes never closes coordinator** — added `HERDR_PANE_ID` check to skip the current pane unconditionally, preventing the coordinator from closing itself.
- **Coordinator sets agent_status to working** — coordinators now stamp their status as `working` at startup so cleanup_panes never considers them stale.

## [0.5.18] — 2026-07-17

### Added

- **Current-task widget** — workers now show the first line of their most recent incoming `picode_send` request above the input box (🎯 prefix), via `ctx.ui.setWidget("current-task", ...)`. Updates on new task arrival, workers only (coordinator excluded). `extractFirstLine` helper strips markdown headers/bold and truncates to 80 chars. 8 unit tests. `src/lifecycle.ts`.

### Fixed

- **Theme declaration in package manifest** — added `pi.themes` to `package.json` so pi discovers and loads picode's bundled themes on install. `e95d842`.

### Docs

- **Quick Start section** — added a top-level install + run walkthrough to `README.md` with fenced code blocks for `pi install`, worker launch, and coordinator launch. Links to Coordinator Mode and Worker Roles sections.
- **Duplicate README section headings** — renamed `###` under Features to `Coordinator features`, `Worker role types`, and `Journal features` to avoid confusion with the `##` top-level sections (`Coordinator Mode`, `Worker Roles`, `Journal Compaction`).

## [0.5.17] — 2026-07-17

### Fixed

- **Slash command error handling** — 5 commands (`/picode-status`, `/picode-journal`, `/picode-list`, `/picode-suspend`, `/picode-resume`) now wrap their handler bodies in try/catch with `ctx.ui.notify` on error, matching the pattern from `/picode-send` and `/picode-models`. Previously, errors propagated to pi's command wrapper silently.

### Added

- **4 missing unit tests** — `/picode-list` and `/picode-models` had zero test coverage. Both now have tests. Added `cwd` to test harness ctx (was `undefined`, caused `/picode-models` handler to crash in tests).

## [0.5.16] — 2026-07-17

### Changed

- **Example prompts refreshed** — `examples/prompts/worker.md` now includes the Communication contract block (`picode_send` mandate, plain-text warning) that the bundled `WORKER_BASE_RULES` ships with since v0.5.13. `examples/prompts/coordinator.md` now includes bug-hunter delegation + the four coordinator rules (bug-investigation, parallelize, always-be-working, silent-recovery). `examples/prompts/builder.md` is unchanged in behavior (minor genericization only).

## [0.5.15] — 2026-07-17

### Fixed

- **`/picode-send` body-size guard gap** — the slash command previously called `inbox.sendToMany` directly, bypassing the 256KB body-size guard added to `picode_send` in v0.5.14. An operator could `/picode-send alice <5MB blob>` and overflow the inbox dir. Now the command applies the same `checkBodySize` guard before queuing, with the same error message format. `src/commands.ts:150-156`.

## [0.5.14] — 2026-07-17

### Added

- **`picode_send` body-size guard** — `src/tools/messaging.ts:8` exports `MAX_BODY_BYTES = 256 * 1024` (256 KB) and a `checkBodySize(body)` helper that returns an error string when the UTF-8 byte length of the body exceeds the limit. The `picode_send` executor (`src/tools/messaging.ts:117-120`) calls the guard before any inbox work, so oversize payloads never touch the disk. `sendToMany` is transitively covered since it calls `send`. Error message includes the actual size, the limit, and a recovery hint ("split into multiple sends, or use file refs for large content"). 5 new unit tests covering boundary, UTF-8 multibyte, empty body, and sendToMany.

## [0.5.13] — 2026-07-17

### Added

- **Strict-reply contract for all worker subtypes** — `WORKER_BASE_RULES` in `src/core/system-prompt.ts` now leads with a "Communication contract" block reminding every worker (builder, reviewer, scout, explorer, designer, tester, bug-hunter) that they must reply via `picode_send` with `re=<id>`. Plain text output in a worker's pane reaches only the human user, not the coordinator.

- **Silent-recovery coordinator rule** — COORDINATOR_RULES now includes "Worker silent? Check their pane": if a worker hasn't sent a `picode_send` reply within 5–10 minutes, the coordinator should read the worker's pane output (visible to the human user) to find any plain-text reply, then either accept it or resend the request explicitly reminding the worker to use `picode_send`.

## [0.5.12] — 2026-07-17

### Fixed

- **tokens-per-second in custom footer** — was using `m.timestamp` (message start) as the end time, producing 1000x inflated values (~430000 t/s). Now captures real end time via `message_end` handler. `computeTps` helper with 7 unit tests.
- **`deadlineFromSeconds` no-op guard** — time.ts had an obfuscated multiplication-by-1 unit conversion and no protection against zero/negative inputs. Now explicit and validates.

### Changed

- **Dynamic footer layout** — 2 rows on terminals ≥100 cols (`dir` / `model • thinking  ctx  ↑in ↓out  t/s`), 3 rows on narrower terminals (splits stats into two lines). Prevents truncation in small panes. `buildStatsRows` helper with 6 unit tests.

### Added

- **"Always be working" coordinator rule** — workers should be reassigned or shut down, not left idle when work is pending.

## [0.5.11] — 2026-07-17

### Added

- **`bug-hunter` worker subtype** — read-only bug-finding specialist. Reports root cause with `file:line` refs and suggested fix (one paragraph); does NOT implement. Auto-detected from `bug-hunter` or `bug-hunter-*` picode-id. Emoji: 🐛. Model: `deepseek/deepseek-v4-pro`.
- **"Use explorer or bug-hunter for bug investigations" coordinator rule** — coordinator delegates bug investigations, never spelunks code itself.
- **"Parallelize unrelated new tasks" coordinator rule** — spawn new workers in parallel instead of queuing on busy ones.

### Changed

- **Explorer summarization contract** — explorers now follow an output contract: return TL;DR + numbered findings with `file:line` refs + suggested next steps. Must not dump raw grep output or full file contents.
