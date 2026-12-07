import type {
  BuildSystemPromptOptions,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PicodeStore, PicodeState } from "./core/types";
import { createInjectBatch, type Inbox, type Injection } from "./inbox";
import { clearInterruptPreempt, interruptPreemptBlockResult } from "./core/interrupt";
import { threadModelPrompt } from "./core/system-prompt";
import { registerCacheDiagnostics } from "./cache-diagnostics";
import {
  advanceSitrep,
  initialSitrepStreak,
  resolveSitrepMaxIdle,
  sitrepActionable,
  sitrepSignature,
  type SitrepInputs,
} from "./core/sitrep";
import { roleEmoji } from "./core/roles";
import { resolveQuietTui, setQuietTui } from "./core/quiet-tui";
import { purgeStalePcodes, referencedPicodeIds } from "./tools/purge";
import { isProtectedTabLabel, tabLabelMap } from "./tools/shared";
import {
  startHerdrListener,
  setListenerHandle,
  getTrackedPaneCount,
  type HerdrListenerHandle,
} from "./herdr/listener";
import { execSync } from "node:child_process";
import { detectRuntime, type RuntimeKind } from "./runtime/detect";
import { RexRuntime, setRexRuntime } from "./runtime/rex";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function hasSystemPromptSections(
  options: BuildSystemPromptOptions,
): options is BuildSystemPromptOptions & { sections: Record<string, string> } {
  if (!("sections" in options)) return false;
  const sections = options.sections;
  if (typeof sections !== "object" || sections === null || Array.isArray(sections)) return false;
  return Object.values(sections).every(section => typeof section === "string");
}

/** Default interval for periodic coordinator sit-rep injections (ms).
 *  Every N minutes, if the coordinator is idle and has tracked panes,
 *  inject a sit-rep prompt so it checks worker health and stale barriers.
 *  Override with PICODE_SITREP_INTERVAL_MS env var. */
export const SITREP_INTERVAL_MS_DEFAULT = 600_000; // 10 min

/** Resolved at arming time, not module load: env read at import time makes the
 *  policy untestable (and a shell-exported override silently rewrites it for
 *  every test that imports this file). */
function sitRepIntervalMs(): number {
  return Number(process.env.PICODE_SITREP_INTERVAL_MS) || SITREP_INTERVAL_MS_DEFAULT;
}

/** Consecutive unchanged checks tolerated before the timer stops itself —
 *  see core/sitrep.ts for the policy. 0 = poll forever. */
function sitRepMaxIdle(): number {
  return resolveSitrepMaxIdle(process.env.PICODE_SITREP_MAX_IDLE);
}

/** Wiring into pi's event stream: state transitions, the silent-debtor
 * nudge, and the picode-model system prompt. */

/** Where a picode settles between turns: On Hold must survive the turn
 *  boundary instead of being stomped to open/done (§11.1). */
function restingState(store: PicodeStore, whenFree: PicodeState): PicodeState {
  if (store.state === "on-hold") return "on-hold";
  return whenFree;
}

/** Rename this pane in herdr so the label names picode and the role
 *  (e.g. 📬 picode ⚪ coordinator). The leading badge is what tells a picode
 *  pane apart from a plain pi pane at a glance; the role stays the last word
 *  so pane-role parsing (extractRole) keeps working. Uses $HERDR_PANE_ID —
 *  never rely on focused pane. Startup-only, so execSync is fine. Errors
 *  logged, not fatal. */
function setHerdrPaneLabel(store: PicodeStore): void {
  if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID) return;
  const label = `📬 picode ${roleEmoji(store.role)} ${store.role ?? "worker"}`;
  try {
    execSync(`herdr pane rename "${process.env.HERDR_PANE_ID}" "${label}"`, {
      stdio: "pipe",
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`[picode] Failed to set herdr pane label: ${msg}`);
  }
}

/** True once this session has stamped its own picode-identity entry — the
 *  signal that lets a later launch of the *same* session stay a picode
 *  without repassing --picode-id. Mirrors the lookup in state.ts's init().
 *
 *  Forked sessions are excluded: `--fork` copies all entries (including
 *  picode-identity) into a new session with a `parentSession` header. Without
 *  this guard, a fork could inherit the coordinator's identity, activate,
 *  and persist state over the real picode (the old journal ghost-chain bug).
 *  A fork is never the same picode, even if it carries
 *  the identity entry. */
function hasThreadIdentity(ctx: ExtensionContext): boolean {
  try {
    // A forked session (header.parentSession set) is never a picode, even if
    // it inherited a picode-identity entry from the source session.
    const header = ctx.sessionManager.getHeader();
    if (header?.parentSession) return false;
    for (const e of ctx.sessionManager.getEntries()) {
      if (e.type === "custom" && e.customType === "picode-identity") return true;
    }
  } catch {
    // --no-session or unreadable session — nothing to recover.
  }
  return false;
}

/** Strip the rendered-envelope header/hint/barrier wrapper to recover the
 *  raw message body. `renderEnvelope` produces `${header}\n${body}${hint}`
 *  and `deliver` may append `\n\n[barrier …]` notes after it.
 *  Falls back to the full string if no header newline is found. */
function extractBodyFromRendered(rendered: string): string {
  const nl = rendered.indexOf("\n");
  if (nl === -1) return rendered;
  let body = rendered.slice(nl + 1);
  const hint = body.indexOf("\n(this expects");
  if (hint !== -1) body = body.slice(0, hint);
  const barrier = body.indexOf("\n\n[barrier");
  if (barrier !== -1) body = body.slice(0, barrier);
  return body;
}

/** First non-empty content line of a task body, with leading markdown noise
 *  (`**` bold wrappers) stripped. Markdown headings (`#`, `##`, etc.) are
 *  skipped — they're structural, not content. Falls back to the first
 *  80 chars of the raw body when every line strips to empty. */
export function extractFirstLine(body: string): string {
  if (!body) return "";
  const lines = body.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip markdown headings — they're structural, not the task description
    if (/^#+\s/.test(trimmed)) continue;
    const cleaned = trimmed.replace(/\*\*/g, "").trim();
    if (cleaned) return cleaned.slice(0, 80);
  }
  return body.slice(0, 80);
}

export function registerLifecycle(pi: ExtensionAPI, store: PicodeStore, inbox: Inbox) {
  let toolUsedThisTurn = false;
  // Opt-in gate (§2.3 — participation is opt-in): this extension only turns
  // a directory into a picode workspace when explicitly asked —
  // --picode-id on this launch, or a picode-identity entry already stamped
  // into this session's own history from an earlier one. Every handler below
  // no-ops while this is false, so an unrelated session (including forked
  // children, which never inherit participation) never gets a .picode/ dir,
  // a random identity, the picode_* tools, or the picode-model system prompt.
  let active = false;
  let stopHerdrListener: HerdrListenerHandle | null = null;
  let runtimeKind: RuntimeKind = "none";
  let rex: RexRuntime | undefined;
  let stopRexListener: (() => void) | undefined;
  const trackedPaneCount = () => rex?.trackedPaneCount ?? getTrackedPaneCount();
  let sitRepTimer: NodeJS.Timeout | null = null;
  const cacheDiagnostics = registerCacheDiagnostics(pi, store, () => active);

  // --- Periodic sit-rep, bounded (core/sitrep.ts) -------------------------
  // Armed only for a coordinator with an active terminal runtime. The timer stops itself
  // once consecutive checks stop finding news, and restarts on real activity.
  let sitRepEligible = false;
  let sitRepCtx: ExtensionContext | null = null;
  let sitRepStreak = initialSitrepStreak();
  /** The picture a sit-rep inspects, right now. */
  function currentSitrepInputs(): SitrepInputs {
    return {
      trackedPanes: trackedPaneCount(),
      obligations: store.obligations.map(o => o.id),
      barriers: store.barriers.map(b => b.id),
      owed: store.owed.map(o => o.id),
    };
  }

  function stopSitRepTimer(): void {
    if (sitRepTimer) clearInterval(sitRepTimer);
    sitRepTimer = null;
  }

  /** Real activity: the next check gets a fresh baseline, and a timer that
   *  paused itself starts checking again. Deliberately NOT called for the
   *  sit-rep's own injection — that would reset the very cap it enforces. */
  function notePicodeActivity(): void {
    sitRepStreak = initialSitrepStreak();
    if (sitRepEligible && sitRepCtx && !sitRepTimer) armSitRepTimer(sitRepCtx);
  }

  /** (Re)start the sit-rep interval against this session's context. */
  function armSitRepTimer(ctx: ExtensionContext): void {
    stopSitRepTimer();
    sitRepCtx = ctx;
    sitRepTimer = setInterval(() => {
      // Skip if coordinator is actively working or thinking
      if (store.state === "thinking" || store.state === "working" || store.state === "on-hold") {
        return;
      }
      // Skip if compaction is in progress — injection would race context rewrite
      if (!inbox.canInject()) {
        return;
      }
      // Only wake the model when coordination is actually in flight — a reply
      // this picode is waiting on, an armed barrier, or a reply it owes. Idle
      // worker panes that already answered need nothing: they are reusable
      // context, and treating their pane as the gate is what made sit-reps
      // fire after the work was delivered.
      const inputs = currentSitrepInputs();
      if (!sitrepActionable(inputs)) {
        return;
      }

      const signature = sitrepSignature(inputs);
      const maxIdle = sitRepMaxIdle();
      const { streak, decision } = advanceSitrep(sitRepStreak, signature, maxIdle);
      sitRepStreak = streak;

      // Nothing has changed for maxIdle checks in a row: stop waking the model
      // over an unchanged picture. The session stays alive and silent — the
      // next operator message or delivered envelope re-arms the timer via
      // notePicodeActivity. `maxIdle === 0` never pauses.
      if (decision === "pause") {
        stopSitRepTimer();
        ctx.ui.notify(
          `Sit-rep paused: ${maxIdle} checks in a row found no changes. No further checks until you send a message or picode traffic arrives.`,
          "info",
        );
        return;
      }

      // Inject sit-rep as followUp (non-interrupting — waits for current
      // turn). A picode-system CustomMessage keeps it collapsed on the quiet
      // operator screen; Pi still fires before_agent_start for the triggered
      // run, so Picode's system-prompt sections are re-applied.
      const sitrep =
        "[picode-system] Periodic sit-rep: coordination is still in flight. Run picode_panes(), picode_list(), and picode_status(tail=5). Check for: (1) zombie workers — working but no recent activity, (2) stale barriers — expired deadlines from dead picodes. Act on real problems — close zombie panes (cleanup_panes), purge stale barriers (picode_purge), answer any reply you owe. Leave idle workers that already replied alone: they are reusable context, not clutter. Don't just report.";
      pi.sendMessage(
        { customType: "picode-system", content: sitrep, display: true, details: {} },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    }, sitRepIntervalMs());
  }

  // Targeted guard: upstream extensions (e.g. pi-windsurf) can throw
  // ERR_INVALID_STATE when cancelling a locked ReadableStream on idle
  // timeout. The error escapes as an uncaughtException because the
  // cancel() Promise rejection isn't awaited. Pi has no global handler,
  // so the process dies. Catch only this specific error — let everything
  // else crash normally so real bugs surface.
  const streamGuard = (err: Error) => {
    if (
      err instanceof Error &&
      (err as NodeJS.ErrnoException).code === "ERR_INVALID_STATE" &&
      /ReadableStream|cancel/i.test(err.message)
    ) {
      console.error(
        `[picode] Suppressed upstream stream error (likely pi-windsurf idle timeout): ${err.message}`,
      );
      return;
    }
    // Re-throw — not ours to handle
    throw err;
  };
  process.on("uncaughtException", streamGuard);

  pi.on("session_start", async (_event, ctx) => {
    // Export bundled themes dir so worker spawn commands can resolve
    // --theme <name> to an absolute file path (pi treats --theme as a
    // file path, not a name). In ESM, __dirname doesn't exist — derive
    // it from import.meta.url. At runtime this is dist/lifecycle.js, so
    // dirname is dist/ and ../themes points to the project-root themes/.
    const themesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "themes");
    process.env.PICODE_THEMES_DIR = themesDir;

    const flagId = pi.getFlag("picode-id");
    const picodeShorthand = pi.getFlag("picode");
    // --picode (boolean) defaults to coordinator when no --picode-id given
    const resolvedId =
      typeof flagId === "string" && flagId.length > 0
        ? flagId
        : picodeShorthand === true
          ? "coordinator"
          : undefined;
    active = typeof resolvedId === "string" || hasThreadIdentity(ctx);
    if (!active) {
      // Keep the picode_* tools out of this session's active set entirely —
      // an unrelated session shouldn't see them offered, let alone have the
      // model attempt one against an uninitialized store.
      const PICODE_TOOLS = new Set([
        "picode_send",
        "picode_wait",
        "picode_status",
        "picode_list",
        "picode_journal",
        "picode_suspend",
        "picode_resume",
        "picode_purge",
        "picode_panes",
        "picode_pane_read",
        "spawn_worker",
        "cleanup_panes",
        "picode_run",
        "picode_tab_create",
        "picode_tab_close",
        "picode_finish",
        "revive_closed_session",
      ]);
      pi.setActiveTools(pi.getActiveTools().filter(name => !PICODE_TOOLS.has(name)));
      return;
    }

    try {
      await store.init(ctx.cwd, ctx);
    } catch (e) {
      if (e instanceof Error) {
        ctx.ui.notify(e.message, "error");
        ctx.shutdown();
        return;
      }
      // Non-Error throwable (string, number, etc.) — notify and shutdown
      // instead of re-throwing, which would crash pi.
      ctx.ui.notify(String(e), "error");
      ctx.shutdown();
      return;
    }

    // Operator quiet screen: resolve the display-only preference now that cwd
    // is known — render callbacks get no ctx, so they read this module flag
    // (refreshed again by /picode-quiet).
    setQuietTui(resolveQuietTui(ctx.cwd).value);

    // Reset diagnostics when switching sessions; rules remain per-run sections.
    cacheDiagnostics.reset();

    try {
      runtimeKind = detectRuntime();
      if (store.role === "coordinator" && runtimeKind === "none") {
        throw new Error(
          "Coordinator must run inside Herdr or Rex. Set PICODE_RUNTIME=herdr or rex to select a runtime explicitly.",
        );
      }
      if (runtimeKind === "rex") {
        rex = new RexRuntime(ctx.cwd);
        setRexRuntime(pi, rex);
      }
    } catch (error) {
      ctx.ui.notify(`Picode runtime: ${String(error)}`, "error");
      ctx.shutdown();
      return;
    }

    // Clean up stale worker panes BEFORE starting the event listener,
    // so their close events don't flood the coordinator on startup.
    if (store.role === "coordinator" && runtimeKind === "herdr" && process.env.HERDR_WORKSPACE_ID) {
      try {
        // List panes and close stale workers synchronously
        const listRaw = execSync(`herdr api snapshot`, {
          encoding: "utf-8",
          timeout: 10_000,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const snap = JSON.parse(listRaw).result?.snapshot;
        const panes = snap?.panes || [];
        const ws = process.env.HERDR_WORKSPACE_ID;
        const myPane = process.env.HERDR_PANE_ID;
        // User-owned tabs (e.g. "don't close — frontend") are off-limits:
        // never close their panes during startup cleanup.
        const tabLabels = tabLabelMap(snap?.tabs);
        for (const p of panes) {
          if (p.workspace_id !== ws) continue;
          if (p.pane_id === myPane) continue;
          if (isProtectedTabLabel(tabLabels.get(p.tab_id as string) || "")) continue;
          const status = p.agent_status;
          if (status === "working" || status === "idle") continue;
          try {
            execSync(`herdr pane close ${p.pane_id}`, { stdio: "pipe", timeout: 5_000 });
          } catch {
            // Non-fatal — pane may already be gone
          }
        }
      } catch {
        // Non-fatal — snapshot or close failed
      }
    }

    // Start Herdr real-time event listener AFTER stale cleanup so close
    // events from dead panes don't flood the coordinator.
    if (store.role === "coordinator" && runtimeKind === "herdr" && process.env.HERDR_WORKSPACE_ID) {
      stopHerdrListener = startHerdrListener(inbox, ctx, process.env.HERDR_WORKSPACE_ID);
      setListenerHandle(stopHerdrListener);
    }
    if (store.role === "coordinator" && rex) {
      try {
        rex.startupCleanup();
      } catch {
        /* unavailable session is not safe to clean */
      }
      stopRexListener = rex.watch(text => inbox.inject([{ text, urgency: "high" }], ctx));
    }
    if (stopHerdrListener || stopRexListener) {
      // Start periodic sit-rep timer — wakes the coordinator to check worker
      // health and stale barriers. Only fires when the coordinator is idle
      // (done/open state), not during active work, compaction, or suspend. A
      // delivered envelope is real activity: it restarts a paused timer.
      sitRepEligible = true;
      inbox.onInjected = () => notePicodeActivity();
      armSitRepTimer(ctx);
    }

    // Auto-purge stale picode data on coordinator startup (fire-and-forget)
    if (store.role === "coordinator") {
      try {
        const root = execSync("git rev-parse --show-toplevel", {
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const result = purgeStalePcodes(root, store.picodeId, false, referencedPicodeIds(store));
        if (result.count > 0) {
          ctx.ui.notify(`Auto-purged ${result.count} stale picode(s) on startup`, "info");
        }
      } catch {
        // Non-fatal — git not available or purge failed
      }
    }

    // Restore outstanding coordination state passively. Work journals are
    // archives, not current task memory; papercuts are read on demand.
    if (store.role === "coordinator") {
      const parts: string[] = [];
      if (store.obligations.length) {
        parts.push(
          `[picode-system] Outstanding obligations: ${store.obligations.map(o => o.id).join(", ")}`,
        );
      }
      if (store.owed.length) {
        parts.push(`[picode-system] Owed replies: ${store.owed.map(o => o.id).join(", ")}`);
      }
      if (store.barriers.length) {
        parts.push(`[picode-system] Active barriers: ${store.barriers.map(b => b.id).join(", ")}`);
      }
      if (parts.length) {
        setImmediate(() => {
          // The coordination context (obligations, owed, barriers)
          // rides as a collapsed picode-system message appended to context
          // without triggering a turn. The next operator prompt supplies the
          // turn that re-orients the coordinator.
          pi.sendMessage(
            {
              customType: "picode-system",
              content: parts.join("\n\n"),
              display: true,
              details: {},
            },
            { triggerTurn: false },
          );
        });
      }
    }

    // Current-task widget: workers only. Use onInject to display the first
    // line of the most recent request.
    if (store.role !== "coordinator") {
      inbox.onInject = (parts: Injection[], injectCtx: ExtensionContext) => {
        const taskParts = parts.filter(p => /^\[(request|reply\+request) from /.test(p.text));
        if (taskParts.length > 0) {
          const lastTask = taskParts[taskParts.length - 1];
          const body = extractBodyFromRendered(lastTask.text);
          const firstLine = extractFirstLine(body);
          const ui = injectCtx.ui as unknown as Record<string, unknown>;
          if (typeof ui.setWidget === "function") {
            ui.setWidget("current-task", ["🎯 " + firstLine], { placement: "aboveEditor" });
          }
        }
      };
    }

    // Set the terminal title so the role is visible in window lists and tmux
    // status bars, even when the user is not in herdr. The leading "picode"
    // is what distinguishes a picode session from a plain pi one at a glance.
    const titleRole = `${roleEmoji(store.role)} ${store.role ?? "worker"}`;
    ctx.ui.setTitle(`picode · ${titleRole} · ${basename(ctx.cwd)}`);
    // A plain pi session and a fresh picode session render identically, and
    // the role emoji alone does not say "picode". Stamp a persistent badge
    // above the editor so the pane is identifiable before any work — or any
    // worker panes — appear.
    if (ctx.hasUI) {
      ctx.ui.setWidget("picode-badge", [`📬 picode · ${titleRole}`], {
        placement: "aboveEditor",
      });
    }
    if (runtimeKind === "herdr") {
      setHerdrPaneLabel(store);
    } else if (rex) {
      try {
        rex.renameSelf(`📬 picode ${roleEmoji(store.role)} ${store.picodeId}`);
      } catch (error) {
        console.log(`[picode] Failed to set Rex pane label: ${String(error)}`);
      }
    }

    // The coordinator keeps the session's configured tools for direct work.
    // Delegating implementation by default is a role rule, not a tool restriction.
    const READ_ONLY_ROLES = new Set([
      "reviewer",
      "scout",
      "bug-hunter",
      "planner",
      "runner",
      "visionary",
    ]);
    if (READ_ONLY_ROLES.has(store.role)) {
      const DENIED = new Set(["write", "edit", "picode_run"]);
      pi.setActiveTools(pi.getActiveTools().filter(name => !DENIED.has(name)));
    }
    // Defer initial drain to next tick — calling the send API synchronously
    // from session_start deadlocks turn scheduling.
    setImmediate(() => void inbox.drainInbox(ctx));
    store.startWatcher(inbox.drainInbox, ctx);
    // The heartbeat also re-attempts the drain: it is the retry path for
    // messages the injection gate left on disk (compaction, idle preflight)
    // and for deliverAfter envelopes that have come due.
    store.startHeartbeat(async () => {
      // Coalesce both heartbeat-driven sources into ONE inject() per tick
      // (§7.5, Errata 3): if drainInbox injected on its own here, its
      // idle-time inFlightSince write would gate out the deadline check for
      // a full heartbeat interval. The batch carries each source's commit
      // (drain finalize, deadline persist) so they run only once the batch
      // actually reaches the send API — a gated batch stays durable on
      // disk instead of being marked delivered while it sits in RAM.
      const batch = createInjectBatch();
      await inbox.drainInbox(ctx, batch);
      await inbox.checkDeadlines(ctx, batch);
      inbox.inject(batch.parts, ctx, async () => {
        for (const commit of batch.onDelivered) await commit();
      });
    });
  });

  // The TUI holds user input while a compaction runs; extension-initiated
  // prompts get no such guard, and one injected mid-compaction starts an
  // agent run that races the context rewrite. Mirror the TUI: hold the
  // inbox during compaction, flush as soon as it ends.
  pi.on("session_before_compact", async () => {
    if (active) inbox.noteCompactionStart();
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!active) return;
    inbox.noteCompactionEnd();
    await inbox.drainInbox(ctx);
  });

  pi.on("session_shutdown", async event => {
    stopSitRepTimer();
    sitRepEligible = false;
    sitRepCtx = null;
    process.off("uncaughtException", streamGuard);
    if (stopHerdrListener) {
      stopHerdrListener.stop();
      stopHerdrListener = null;
      setListenerHandle(null);
    }
    stopRexListener?.();
    stopRexListener = undefined;
    rex = undefined;
    setRexRuntime(pi);
    if (active) await store.shutdown(event.reason);
  });

  pi.on("input", async event => {
    if (!active) return;
    // Extension-sourced input is picode's own machinery (envelope injections,
    // system prompts) — the operator-activity signal is for humans and
    // RPC clients only.
    if (event.source !== "extension") {
      // The operator is back: give an idle or self-paused sit-rep timer a
      // fresh baseline and let it check again.
      notePicodeActivity();
    }
  });

  // --- Interrupt preemption ------------------------------------------------
  // `urgency: "interrupt"` arms the gate in src/core/interrupt.ts while this
  // picode is mid-run (inbox.ts arms it right after the steer message is
  // queued). Refusing the call is the whole mechanism: a tool call that was
  // never started costs nothing, and cutting the batch short is what lets pi
  // pull the interrupt into context before the next model request. It is
  // deliberately not an abort — see the module comment for why aborting is
  // unsafe in an autonomous pane.
  pi.on("tool_call", async () => {
    if (!active) return;
    return interruptPreemptBlockResult();
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (!active) return;
    // A steering message is pulled into context on this boundary, so an
    // interrupt armed by the previous batch has done its job: tool calls from
    // here on belong to a response the model has not produced yet.
    clearInterruptPreempt();
    inbox.noteRunStarted();
    const wasOnHold = store.state === "on-hold";
    toolUsedThisTurn = false;
    await store.transition("thinking", ctx);
    if (wasOnHold) {
      // A prompt landing on a suspended picode is an implicit resume.
      store.holdReason = null;
      await store.persist();
      await inbox.drainInbox(ctx);
    }
  });

  pi.on("tool_execution_start", async (_event, ctx) => {
    if (!active) return;
    toolUsedThisTurn = true;
    await store.transition("working", ctx);
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (!active) return;
    await store.transition(restingState(store, "open"), ctx);

    // Silent-debtor nudge (§9.4): a picode holding owed replies that ends a
    // pure-text turn instead of replying via picode_send — the classic
    // channel confusion, where the model "answers" but only the human sees
    // it. Inject a passive reminder (no turn trigger — a forced turn goads
    // the model into acting just to have something to do). Gated by
    // owedNudgePending so a long run of consecutive silent+owed turns queues
    // exactly one reminder, not one per turn; agent_end re-arms the gate so
    // a persistently silent picode still gets one fresh, escalating nudge
    // per run rather than exactly one ever. The reminder solicits the
    // "Standing by" canary — an acknowledged hold is conforming (§9.4/§9.5).
    if (toolUsedThisTurn) {
      store.owedSilentStreak = 0;
      store.owedNudgePending = false;
    } else if (store.owed.length > 0) {
      store.owedSilentStreak = Math.min(store.owedSilentStreak + 1, 3);
      if (!store.owedNudgePending) {
        store.owedNudgePending = true;
        const items = store.owed.map(o => `${o.from} (re #${o.id})`).join(", ");
        const escalation =
          store.owedSilentStreak >= 2
            ? ` This is turn ${store.owedSilentStreak} with no reply — restating it as plain text is invisible to them.`
            : "";
        // triggerTurn:false with no deliverAs appends the reminder passively:
        // it lands in context for the next turn without forcing one. It must
        // NOT use deliverAs:"nextTurn" — that queue is only flushed by
        // prompt()-driven turns, and a coordinator woken solely by envelope
        // injections never runs one, so the reminder would starve forever.
        pi.sendMessage(
          {
            customType: "picode-owed-reminder",
            content: `[picode-system] Automated reminder (not from the human): you still owe a reply to ${items}. Plain text reaches only the human — never them. Reply for real via picode_send with the re id.${escalation} Still working on it? Acknowledge with "Standing by". Missing information from the requester? Pass the ball: reply with what you need and expects=true.`,
            display: true,
          },
          { triggerTurn: false },
        );
      }
    }

    // The turn boundary is the documented "Open" moment — pick up anything
    // the watcher couldn't deliver while the injection gate was closed.
    await inbox.drainInbox(ctx);
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (!active) return;
    await store.transition(restingState(store, "done"), ctx);
    // Re-arm the owed-reply nudge gate: each new run gets one fresh chance to
    // remind, while owedSilentStreak (untouched here) keeps climbing across
    // consecutive silent runs — that's what makes the streak>=2 escalation
    // in turn_end's guard reachable at all.
    store.owedNudgePending = false;
    // Messages steered from agent_end handlers are still consumed: pi checks
    // its queues once more after these handlers settle and continues the run.
    await inbox.drainInbox(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!active) return;
    // Every run — prompt()-driven and sendMessage-triggered alike — assembles
    // the system prompt through this handler. Persist the Picode rules as a
    // structured section so later runs inherit them from the transcript; a
    // forced systemPrompt override applies only to this run and is not
    // persisted.

    // The roster never enters the system prompt. Any text that moves when a
    // worker spawns, finishes, dies, or is revived lands in the request head,
    // and a changed head re-bills the whole conversation on every transport
    // (see CACHE-DIAGNOSTICS.md, "Observed 2026-09-27"). The coordinator
    // discovers workers on demand through picode_list(), which the coordinator
    // prompt already requires before every dispatch.

    // Stamped by revive_closed_session at launch with the timestamp of this
    // worker's last heartbeat before it stopped, so a resumed session knows
    // how stale its own context is. Rendered once below and frozen into the
    // rules — see the revivedNotice comment in system-prompt.ts.
    const revivedFlag = pi.getFlag("picode-revived");
    const revived =
      typeof revivedFlag === "string" && revivedFlag ? { since: revivedFlag } : undefined;

    const picodePrompt = threadModelPrompt(store, { revived });
    const basePrompt = event.systemPrompt;
    if (hasSystemPromptSections(event.systemPromptOptions)) {
      // One section, holding stable rules only. The rules must be byte-stable
      // for the life of the session: a changed section value re-sends the whole
      // value and — because the transport folds sections into the leading
      // instructions/head message — moves the request head, re-billing the
      // conversation (CACHE-DIAGNOSTICS.md, "Observed 2026-09-27"). Anything
      // session-volatile belongs in injected messages or on-demand tools,
      // never here.
      event.systemPromptOptions.sections.picode = picodePrompt;
      cacheDiagnostics.recordPrompt(ctx, basePrompt, picodePrompt, "", 0, "sections");
      return;
    }

    // Older Pi versions do not expose structured sections; preserve their
    // existing prompt behavior while using transcript-backed sections when available.
    const renderedPrompt = `${basePrompt}\n\n${picodePrompt}`;
    cacheDiagnostics.recordPrompt(ctx, basePrompt, picodePrompt, "", 0, "override");
    return { systemPrompt: renderedPrompt };
  });
}
