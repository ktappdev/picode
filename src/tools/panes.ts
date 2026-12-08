import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  err,
  isProtectedTabLabel,
  quietCallRenderer,
  quietToolResult,
  tabLabelMap,
} from "./shared";
import { getRexRuntime } from "../runtime/rex";

/** Statuses that mean the pane is still useful — don't close these. */
const ACTIVE_STATUSES = new Set(["working", "idle", "done"]);

interface PaneSummary {
  pane_id: string;
  label: string;
  agent_status: string;
  workspace_id: string;
  tab_id: string;
  cwd: string;
  rect?: { x: number; y: number; width: number; height: number };
  suggestion?: string;
}

export function registerPanesTool(pi: ExtensionAPI) {
  pi.registerTool({
    name: "picode_panes",
    label: "Picode Panes",
    description:
      "Survey terminal panes in the current workspace. Shows agent status, position, and role for each pane. Use this to check which workers are idle (reuse them), working (leave alone), or stopped (clean them up). Prefer reusing idle workers over spawning new ones.",
    promptSnippet:
      "Survey current-workspace panes: status, position, role (find idle workers to reuse).",
    parameters: Type.Object({
      workspace: Type.Optional(
        Type.String({
          description:
            "Compatibility filter. Must exactly match the current workspace or Rex session ID; omit it to use the current workspace automatically.",
        }),
      ),
      status: Type.Optional(
        Type.String({
          description:
            "Filter by agent_status (idle, working, blocked, done, stopped, error, or unknown). Default: all.",
        }),
      ),
      includeLayout: Type.Optional(
        Type.Boolean({
          description: "Include position/size rect for each pane. Default: false.",
        }),
      ),
    }),
    async execute(_id, params) {
      const rex = getRexRuntime(pi);
      if (!rex) return err("picode_panes requires a registered Rex runtime.");
      const workspaceId = rex.workspaceId;
      if (params.workspace && params.workspace !== workspaceId) {
        return err(
          `workspace "${params.workspace}" is outside current Rex session "${workspaceId}". Picode pane tools are workspace-locked; omit workspace or use the exact current id.`,
        );
      }

      try {
        const rexSnapshot = rex.snapshot(true);
        const panes: Record<string, unknown>[] = rexSnapshot.panes;
        const tabLabels = tabLabelMap(rexSnapshot.tabs);
        const rectMap = rexSnapshot.rectMap;

        let filtered: Record<string, unknown>[] = panes
          .filter(p => p.workspace_id === workspaceId)
          .map(p => ({ ...p, agent_status: p.agent_status || "unknown" }));
        if (params.status) {
          filtered = filtered.filter(p => p.agent_status === params.status);
        }

        // Build summaries with suggestions
        const summaries: PaneSummary[] = filtered.map(p => {
          const label = (p.label as string) || "";
          const status = (p.agent_status as string) || "unknown";
          const paneId = (p.pane_id as string) || "";

          // User-owned tabs (e.g. "don't close — frontend") are off-limits:
          // never suggest reuse or cleanup for panes inside them.
          const paneTabId = (p.tab_id as string) || "";
          const paneTabLabel = tabLabels.get(paneTabId) || "";
          const inProtectedTab = isProtectedTabLabel(paneTabLabel);

          // Suggestion for coordinator
          let suggestion: string | undefined;
          if (inProtectedTab) {
            suggestion = 'OFF-LIMITS: user-owned tab ("don\'t close") — leave alone';
          } else if (p.pane_id === rexSnapshot.current.pane_id) {
            suggestion = "Current pane — leave alone";
          } else if (!p.owner) {
            suggestion = "Unmanaged by Picode — leave alone";
          } else if (status === "unknown") {
            suggestion = "Inspect before acting — activity has not been verified";
          } else if (ACTIVE_STATUSES.has(status)) {
            if (status === "idle" || status === "done") {
              suggestion = "REUSE: idle and available for new work";
            } else {
              suggestion = "LEAVE: currently working";
            }
          } else if (status === "blocked") {
            suggestion = "CHECK: blocked — may need input";
          } else if (status === "error") {
            suggestion = "CHECK: Pi reported an error — inspect output";
          } else {
            suggestion = "CLEANUP: not active, candidate for removal";
          }

          return {
            pane_id: paneId,
            label,
            agent_status: status,
            workspace_id: (p.workspace_id as string) || "",
            tab_id: (p.tab_id as string) || "",
            cwd: (p.cwd as string) || "",
            ...(params.includeLayout && rectMap.has(paneId) ? { rect: rectMap.get(paneId) } : {}),
            suggestion,
          };
        });

        // Format text output
        const lines: string[] = [];
        const workspaces = new Map<string, PaneSummary[]>();
        for (const s of summaries) {
          const ws = workspaces.get(s.workspace_id) || [];
          ws.push(s);
          workspaces.set(s.workspace_id, ws);
        }

        // Summary counts
        const idleCount = summaries.filter(
          s => s.agent_status === "idle" || s.agent_status === "done",
        ).length;
        const workingCount = summaries.filter(s => s.agent_status === "working").length;
        const blockedCount = summaries.filter(s => s.agent_status === "blocked").length;
        const unknownCount = summaries.filter(s => s.agent_status === "unknown").length;

        lines.push(
          `Panes: ${summaries.length} total (${workingCount} working, ${idleCount} idle, ${blockedCount} blocked, ${unknownCount} unknown)`,
        );
        lines.push("");

        for (const [wsId, wsPanes] of workspaces) {
          lines.push(`Workspace: ${wsId}`);

          // Group by tab
          const tabs = new Map<string, PaneSummary[]>();
          for (const p of wsPanes) {
            const t = tabs.get(p.tab_id) || [];
            t.push(p);
            tabs.set(p.tab_id, t);
          }

          for (const [tabId, tabPanes] of tabs) {
            const headerLabel = tabLabels.get(tabId) || "";
            const headerProtected = isProtectedTabLabel(headerLabel);
            lines.push(
              `  Tab ${tabId}${headerLabel ? ` ("${headerLabel}")` : ""}${headerProtected ? ' — OFF-LIMITS ("don\'t close")' : ""}`,
            );
            for (const p of tabPanes) {
              const rectStr = p.rect
                ? ` [${p.rect.x}x${p.rect.y}, ${p.rect.width}x${p.rect.height}]`
                : "";
              lines.push(
                `    ${p.pane_id}  ${p.label.padEnd(20)} ${p.agent_status.padEnd(10)} ${p.cwd}${rectStr}`,
              );
              lines.push(`      → ${p.suggestion}`);
            }
          }
          lines.push("");
        }

        return {
          content: [
            {
              type: "text" as const,
              text: lines.join("\n") || `Workspace ${workspaceId} — no agent panes found.`,
            },
          ],
          details: {
            ok: true,
            workspace_id: workspaceId,
            total: summaries.length,
            byStatus: {
              working: workingCount,
              idle: idleCount,
              blocked: blockedCount,
              unknown: unknownCount,
            },
            panes: summaries,
          },
        };
      } catch (e) {
        return err(`picode_panes unexpected error: ${String(e)}`);
      }
    },
    renderCall: quietCallRenderer("picode_panes"),
    renderResult: quietToolResult,
  });
}
