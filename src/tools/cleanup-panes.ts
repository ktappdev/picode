import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { err, isProtectedTabLabel, quietCallRenderer, quietToolResult, toolJson } from "./shared";
import { getRexRuntime, isRexId, type RexRuntime } from "../runtime/rex";
import type { PicodeStore } from "../core/types";

function cleanupRexPanes(
  rex: RexRuntime,
  params: { pane_id?: string; force?: boolean; dry_run?: boolean },
) {
  try {
    const snap = rex.snapshot();
    const target = params.pane_id?.trim();
    if (params.pane_id !== undefined && !isRexId(target, "block"))
      return err("Use the exact Rex pane ID from picode_panes().");
    const candidates = snap.panes.filter(pane =>
      target
        ? pane.pane_id === target
        : pane.owner?.kind === "worker" || pane.owner?.kind === "command",
    );
    if (target && !candidates.length) return err("Pane is not in the current Rex session.");
    const closed: string[] = [];
    const skipped: string[] = [];
    const force = params.force === true;
    for (const pane of candidates) {
      const label = snap.tabs.find(tab => tab.tab_id === pane.tab_id)?.label;
      try {
        if (isProtectedTabLabel(label) || !rex.canClose(pane, force)) {
          throw new Error("Pane is live, protected, or not owned by Picode.");
        }
        if (!params.dry_run) rex.closeOwnedPane(pane.pane_id, force);
        closed.push(pane.pane_id);
      } catch (error) {
        if (target) return err(`Rex cleanup refused: ${String(error)}`);
        skipped.push(pane.pane_id);
      }
    }
    return toolJson({
      ok: true,
      action: params.dry_run ? "would close" : "closed",
      closed,
      skipped,
      count: closed.length,
    });
  } catch (error) {
    return err(`Rex cleanup failed: ${String(error)}`);
  }
}

export function registerCleanupPanesTool(pi: ExtensionAPI, store: PicodeStore) {
  pi.registerTool({
    name: "cleanup_panes",
    label: "Cleanup Panes",
    description:
      "Close stale worker panes spawned by the coordinator. Use when the picode list is cluttered with dead workers. Pass pane_id to close a specific pane. Pass force=true to close idle/done workers too (e.g. when user says 'close all').",
    promptSnippet: "Close stale worker panes (use when workspace is cluttered with dead workers).",
    parameters: Type.Object({
      dry_run: Type.Optional(
        Type.Boolean({
          description: "If true, list what would be closed without actually closing them.",
        }),
      ),
      pane_id: Type.Optional(
        Type.String({
          description:
            "Close a specific pane by its exact ID. When provided, only that pane is targeted — no bulk scan. Get the ID from picode_panes() or spawn_worker return.",
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description:
            "If true, close idle/done workers too — not just stale ones. Use when user says 'close all' or 'close everything'. Default: false (only close stale/non-active panes).",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      if (store.role !== "coordinator") {
        return err("cleanup_panes is coordinator-only — report pane problems to your coordinator.");
      }

      const rex = getRexRuntime(pi);
      if (!rex) return err("cleanup_panes requires a registered Rex runtime.");
      return cleanupRexPanes(rex, params);
    },
    renderCall: quietCallRenderer("cleanup_panes"),
    renderResult: quietToolResult,
  });
}
