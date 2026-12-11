import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PicodeStore } from "../core/types";
import { readHandoff } from "../core/handoff";
import { deriveAreaCached, headMovedSince } from "../core/worker-ledger";
import { resolveModelForRole } from "../core/model-config";
import { deadlineFromSeconds } from "../core/time";
import type { Inbox } from "../inbox";
import { validateLabel } from "./tab-create";
import { err, quietCallRenderer, quietToolResult } from "./shared";
import {
  buildWorkerLaunchArgs,
  resolveTheme,
  rexTabFull,
  rexWorkerTab,
  rexWorkerTarget,
} from "./spawn";
import { getRexRuntime, waitForRexWorker } from "../runtime/rex";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    if (e instanceof Error && (e as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true; // EPERM or other — the process exists
  }
}

/** picode ids are user-controlled, so validate before they reach a shell
 *  argument or a path join. */
function validatePicodeId(id: string): string | null {
  if (!id) return "picode_id is required";
  if (id.length > 64) return `picode_id too long: ${id.length} chars (max 64)`;
  if (!/^[a-zA-Z0-9-]+$/.test(id)) {
    return `picode_id contains invalid characters: ${id} (only a-z, A-Z, 0-9, hyphen)`;
  }
  return null;
}

/** Revive a stopped worker: split a pane, resume its own Pi
 *  session, and hand it the continuation with full tools, its mailbox, its
 *  handoff note, and whatever replies it still owed.
 *
 *  It is not the Restate `deliverDue` wake (`restate/wake-launch.ts`),
 *  which boots a *blank* agent that only has the due envelope. Reviving a
 *  session is strictly riskier than both: the resumed context is a snapshot
 *  of the tree at the moment the worker stopped, and a confident edit against
 *  a world that has moved on is worse than a fresh worker. Hence the freshness
 *  numbers in the result — the caller is expected to read them. */
export function registerReviveTool(pi: ExtensionAPI, store: PicodeStore, inbox: Inbox) {
  pi.registerTool({
    name: "revive_closed_session",
    label: "Revive Closed Session",
    description:
      "Bring a stopped worker back on duty in its own resumed Pi session — full tools, its handoff note, and its mailbox — and hand it the continuation. Use when new work lands in territory a specific stopped worker already mapped and its knowledge still holds. Prefer spawn_worker for anything a fresh worker could do from a brief. Pass dry_run=true to inspect a candidate first.",
    promptSnippet:
      "Revive a stopped worker with its session intact and give it the continuation (coordinator only).",
    parameters: Type.Object({
      picode_id: Type.String({
        description:
          "Exact id of the stopped worker to revive (e.g. 'builder-1'). Take it from `picode_list(recent=true)` — never guess or construct one.",
      }),
      task: Type.Optional(
        Type.String({
          description:
            "The continuation: what this worker should now do with the context it already has. Required unless it already has queued mail waiting. Be specific — this is the whole point of reviving it rather than spawning fresh.",
        }),
      ),
      model: Type.Optional(
        Type.String({ description: "Optional model override for the revived worker." }),
      ),
      label: Type.Optional(
        Type.String({
          description:
            "Short task name shown in the pane title, e.g. 'auth-fix' (a-z, 0-9, hyphen, underscore; max 32). Omit for the default pane name.",
        }),
      ),
      tab: Type.Optional(
        Type.String({
          description:
            "Exact Rex window ID to revive into (copy it from picode_panes() or picode_tab_create()). Default: current tab. Returns tab_full=true when the tab has no room — call picode_tab_create then retry.",
        }),
      ),
      direction: Type.Optional(
        Type.Union([Type.Literal("right"), Type.Literal("down")], {
          description: "Override split direction. Omit to auto-detect from pane geometry.",
        }),
      ),
      dry_run: Type.Optional(
        Type.Boolean({
          description:
            "Report what would be revived (session, context age, freshness, handoff) without opening a pane.",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (store.role !== "coordinator") {
        return err(
          "revive_closed_session is coordinator-only — report the need to your coordinator.",
        );
      }

      const idError = validatePicodeId(params.picode_id);
      if (idError) return err(idError);

      const label = params.label?.trim() || undefined;
      const labelError = label ? validateLabel(label) : null;
      if (labelError) return err(`invalid label: ${labelError}`);

      const picodeId = params.picode_id;
      if (picodeId === "coordinator") {
        return err("The coordinator is not a revive target — revive a worker instead.");
      }

      // Durable state first: it holds the session handle and the ground truth
      // about whether this picode is actually stopped.
      const state = await store.adapter.loadPicodeState(picodeId);
      if (!state) {
        return err(
          `No picode "${picodeId}" exists in this workspace. Use picode_list(recent=true) for exact ids.`,
        );
      }
      if (!state.sessionFile) {
        return err(
          `Picode "${picodeId}" has no saved session file — there is no conversation to resume. Spawn a fresh worker instead.`,
        );
      }
      if (!existsSync(state.sessionFile)) {
        return err(
          `The saved session for "${picodeId}" no longer exists on disk (${state.sessionFile}). Spawn a fresh worker instead.`,
        );
      }

      const role = state.role || "worker";
      if (role === "coordinator") {
        return err(`Picode "${picodeId}" is a coordinator — only workers can be revived.`);
      }
      if (state.cwd && state.cwd !== process.cwd()) {
        return err(
          `"${picodeId}" was last running in ${state.cwd}, not this workspace — its session cannot be resumed here.`,
        );
      }

      // Already running? Resuming a session that a live process is appending
      // to would corrupt it, so this is a hard refusal, not a warning.
      const live = (await store.listPcodes()).find(
        t => t.id === picodeId && t.status === "running",
      );
      if (live && (typeof live.pid !== "number" || isPidAlive(live.pid))) {
        return err(
          `"${picodeId}" is already running (pid ${live.pid}). Send it work with picode_send instead of reviving it.`,
        );
      }

      // The risk picture the caller must see before deciding.
      const picodeDir = join(store.picodesRootDir, picodeId);
      const handoff = readHandoff(picodeDir);
      const risk = {
        picode_id: picodeId,
        role,
        session_file: state.sessionFile,
        last_state: state.state,
        context_age_minutes: Math.max(
          0,
          Math.round((Date.now() - new Date(state.lastSeen).getTime()) / 60_000),
        ),
        head_moved_since_exit: headMovedSince(process.cwd(), state.lastSeen),
        area: deriveAreaCached(state.sessionFile, process.cwd()),
        handoff,
      };

      const warnings: string[] = [];
      if (risk.head_moved_since_exit === true) {
        warnings.push(
          "Commits landed after this worker stopped — its recalled state may be stale. Say so in the task.",
        );
      }
      if (handoff?.outcome === "abandoned") {
        warnings.push(
          "This worker last abandoned its task. Revive it only for a different, better-scoped job.",
        );
      }
      if (handoff?.outcome === "blocked") {
        warnings.push(
          `This worker last stopped blocked. Unblock it in the task or expect it to stall.`,
        );
      }
      if (handoff?.leftUnverified) {
        warnings.push(`Its last handoff left unverified: ${handoff.leftUnverified}`);
      }

      if (params.dry_run) {
        const result = {
          ok: true,
          dry_run: true,
          ...risk,
          ...(warnings.length ? { warnings } : {}),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          details: result,
        };
      }

      const queued = await store.adapter.countQueued(picodeId);
      const task = params.task?.trim();
      if (!task && queued === 0) {
        return err(
          `revive_closed_session needs a task — nothing is waiting in "${picodeId}"'s mailbox. Name the continuation so the revived worker knows what to do.`,
        );
      }

      const launchOptions = {
        picodeId,
        role,
        model: params.model ?? resolveModelForRole(role),
        theme: resolveTheme(),
        sessionFile: state.sessionFile,
        revivedAt: state.lastSeen,
        label,
      };
      let newPaneId: string;
      let launchWarning: string | undefined;
      const rex = getRexRuntime(pi);
      if (!rex) return err("revive_closed_session requires a registered Rex runtime.");
      try {
        const snapshot = rex.snapshot();
        // A parallel revive might have made a pane but not yet registered
        // its PID. Never start a second writer against the same file.
        for (const pane of snapshot.panes) {
          if (pane.owner?.kind !== "worker" || pane.owner.picodeId !== picodeId) continue;
          if (!rex.process(pane.pane_id).exited) {
            return err(
              `Picode "${picodeId}" already has a live or starting Rex pane. Inspect it before retrying.`,
            );
          }
        }
        const tabId = rexWorkerTab(snapshot, params.tab);
        const target = rexWorkerTarget(rex, snapshot, role, tabId);
        if (!target)
          return rexTabFull(tabId, snapshot.panes.filter(pane => pane.tab_id === tabId).length);
        newPaneId = rex.split(
          target.paneId,
          params.direction || target.direction,
          rex.cwd,
          false,
          buildWorkerLaunchArgs(launchOptions),
          { kind: "worker", picodeId },
        );
        launchWarning = await waitForRexWorker(rex, newPaneId, store, picodeId, _signal);
      } catch (error) {
        return err(`Rex worker revival failed: ${String(error)}`);
      }

      // The mailbox is durable, so the envelope is safe to send even before
      // the process is fully up: a cold-start drain delivers it at boot.
      let requestId: string | null = null;
      if (task) {
        try {
          const sent = await inbox.sendEnvelope(picodeId, task, {
            expects: true,
            deadline: deadlineFromSeconds(undefined),
          });
          requestId = sent.id;
        } catch (e) {
          return err(
            `Pane ${newPaneId} is running, but handing over the task failed: ${String(e)}. Send it with picode_send.`,
          );
        }
      }

      const result = {
        ok: true,
        pane_id: newPaneId,
        reused_pane: false,
        ...risk,
        task_sent: Boolean(task),
        queued_mail_waiting: queued,
        request_id: requestId,
        ...(launchWarning ? { launch_warning: launchWarning } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };

      ctx?.ui?.notify(
        `Revived ${picodeId} (${role}) — context ${risk.context_age_minutes}m old${
          risk.head_moved_since_exit ? ", commits landed since" : ""
        }.`,
        "info",
      );

      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: result,
      };
    },
    renderCall: quietCallRenderer("revive_closed_session"),
    renderResult: quietToolResult,
  });
}
