import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync } from "fs";
import { join } from "path";
import { loadModelsConfig, resolveModelForRole } from "../core/model-config";
import {
  loadThinkingConfig,
  resolveThinkingFromConfigs,
  type ThinkingLevel,
} from "../core/thinking-config";
import {
  err,
  extractRole,
  isProtectedTabLabel,
  quietCallRenderer,
  quietToolResult,
  toolJson,
} from "./shared";
import type { PicodeStore } from "../core/types";
import { validateLabel } from "./tab-create";
import { detectWorkerRole, workerPaneName } from "../core/roles";
import { getRexRuntime, isRexId, waitForRexWorker, type RexRuntime } from "../runtime/rex";

/** Role name validation — prevents shell injection via params.role */
function validateRole(role: string): string | null {
  if (role.length > 32) {
    return `role too long: ${role.length} chars (max 32)`;
  }
  if (!/^[a-zA-Z0-9-]+$/.test(role)) {
    return `role contains invalid characters: ${role} (only a-z, A-Z, 0-9, hyphen)`;
  }
  return null;
}

/** Effective model config: project override → global override → built-in default. */
export function loadModelsJson(cwd = process.cwd()): Record<string, string> {
  return loadModelsConfig(cwd);
}

function resolveModel(role: string, override?: string): string {
  return override || resolveModelForRole(role);
}

export function resolveTheme(override?: string): string | null {
  if (override) return override;
  const cfg = loadModelsJson();
  const themeName = cfg["theme"];
  if (!themeName) return null;

  // If it's already a path with extension, use directly
  if (themeName.includes("/") || themeName.includes(".json")) return themeName;

  // Look in PICODE_THEMES_DIR
  const themesDir = process.env.PICODE_THEMES_DIR;
  if (themesDir) {
    const fullPath = join(themesDir, `${themeName}.json`);
    if (existsSync(fullPath)) return fullPath;
  }
  return null;
}

/** Resolve configured worker thinking. Unlisted roles inherit pi's default;
 * pi clamps requested levels to what the model supports. */
export function resolveThinking(
  role: string,
  cwd = process.cwd(),
  agentDir?: string,
): ThinkingLevel | null {
  const config = loadThinkingConfig(cwd, agentDir);
  return resolveThinkingFromConfigs(role, config.project, config.global) ?? null;
}

export function buildWorkerLaunchArgs(options: {
  picodeId: string;
  role: string;
  model: string | null;
  theme: string | null;
  sessionFile?: string;
  /** ISO timestamp of this worker's last heartbeat before it stopped. Set by
   *  revive_closed_session so the resumed session is told its context may be
   *  stale rather than silently trusting an old view of the tree. */
  revivedAt?: string;
  /** Short task name for the pane; the worker applies it in its own startup rename. */
  label?: string;
}): string[] {
  const parts = ["pi"];
  if (options.model) parts.push("--model", options.model);
  if (options.theme) parts.push("--theme", options.theme);
  const thinking = resolveThinking(options.role);
  if (thinking) parts.push("--thinking", thinking);
  if (options.sessionFile) parts.push("--session", options.sessionFile);
  if (options.revivedAt) parts.push("--picode-revived", options.revivedAt);
  if (options.label) parts.push("--picode-label", options.label);
  parts.push("--picode-id", options.picodeId);
  return parts;
}

interface SplitTarget {
  paneId: string;
  direction: "right" | "down";
}

/** Ratio thresholds relative to workspace area — screen-size independent. */
const MIN_PANE_RATIO = 0.2; // pane must be ≥20% of workspace dimension to be split candidate
const MIN_RESULT_RATIO = 0.15; // resulting pane must be ≥15% of workspace dimension

/** True when a pane label names the coordinator, e.g. "📬 picode ⚪ coordinator"
 *  or the legacy "⚪ coordinator". The role is the label's last word; the
 *  picode badge and the role emoji are decoration. Exported for tests: this
 *  gates the hard "never split the coordinator pane" rule, so a parsing
 *  regression must be caught before it can cost the user their command pane. */
export function isCoordinatorLabel(label: string): boolean {
  const words = label
    // Drop emoji, dots, and punctuation; keep letters, digits, spaces, hyphens.
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .trim()
    .split(/\s+/);
  return (words[words.length - 1] || "").toLowerCase() === "coordinator";
}

export interface SnapshotData {
  panes: Array<Record<string, unknown>>;
  layouts: Array<Record<string, unknown>>;
  tabs: Array<Record<string, unknown>>;
  rectMap: Map<string, { x: number; y: number; width: number; height: number }>;
}

/** Count panes with agents in a specific tab. Used to detect whether a tab
 *  is full (no split candidates) vs. empty (first-worker exception). */
export function countPanesInTab(
  panes: Array<Record<string, unknown>>,
  workspaceId: string,
  tabId: string,
): number {
  return panes.filter(p => p.workspace_id === workspaceId && p.tab_id === tabId && p.agent_status)
    .length;
}

/** Find the sole pane in a tab (regardless of agent status). Returns pane_id
 *  or null if the tab has 0 or 2+ panes. Used for the first-worker-in-empty-tab
 *  exception — a freshly created tab has one agent-less root pane. */
export function solePaneInTab(
  panes: Array<Record<string, unknown>>,
  workspaceId: string,
  tabId: string,
): string | null {
  const tabPanes = panes.filter(p => p.workspace_id === workspaceId && p.tab_id === tabId);
  return tabPanes.length === 1 ? (tabPanes[0].pane_id as string) || null : null;
}

/** Find the best pane to split in the target tab. Returns null when the tab
 *  is full (no candidate ≥ MIN_PANE_RATIO and more than 1 pane) — the caller
 *  should open a new tab via picode_tab_create.
 *
 *  First-worker exception: if the tab has exactly 1 pane (e.g. a freshly
 *  created tab's root pane with no agent), that pane is returned as the
 *  split target even though it has no agent_status. */
export function getSplitTarget(
  currentPaneId: string,
  workspaceId: string,
  role: string,
  targetTabId: string,
  snap: SnapshotData,
  targetSize?: (paneId: string) => { columns: number; rows: number } | undefined,
): SplitTarget | null {
  const { panes, layouts, rectMap } = snap;

  // Find workspace area dimensions for ratio calculations
  const wsLayout = layouts.find(l => l.workspace_id === workspaceId && l.tab_id === targetTabId);
  const wsArea = wsLayout?.area as Record<string, unknown> | undefined;
  const wsWidth = Number(wsArea?.width) || 0;
  const wsHeight = Number(wsArea?.height) || 0;

  // Minimum pane size based on workspace ratios
  const minWidth = wsWidth * MIN_PANE_RATIO;
  const minHeight = wsHeight * MIN_PANE_RATIO;

  // Score candidates — never split coordinator if any other pane exists
  let bestPaneId: string | null = null;
  let bestScore = -1;

  for (const pane of panes) {
    const paneId = pane.pane_id as string;
    const tabId = pane.tab_id as string;
    const agentStatus = pane.agent_status as string | undefined;
    const label = (pane.label as string) || "";

    // Must be in same workspace
    if (pane.workspace_id !== workspaceId) continue;

    // Must be in target tab
    if (tabId !== targetTabId) continue;

    // Must have an agent
    if (!agentStatus) continue;

    // NEVER split coordinator — hard exclusion, not just a penalty.
    // Coordinator pane is the command center; keep it large.
    if (isCoordinatorLabel(label)) continue;

    // Never split own pane (safety — coordinator is own pane)
    if (paneId === currentPaneId) continue;

    const rect = rectMap.get(paneId);
    if (!rect) continue;

    // Score by area
    let score = rect.width * rect.height;

    // Penalize panes below minimum size — still prefer over coordinator,
    // but deprioritize so we pick the largest usable worker first
    if (rect.width < minWidth || rect.height < minHeight) {
      score = score * 0.3;
    }

    // Prefer idle/done (safe to split) over working (disruptive but better
    // than shrinking coordinator)
    if (agentStatus !== "idle" && agentStatus !== "done") {
      score = score * 0.5;
    }

    // Bonus for same role — groups same workers together
    const paneRole = extractRole(label).toLowerCase();
    if (paneRole === role.toLowerCase()) {
      score = score * 1.2;
    }

    if (score > bestScore) {
      bestScore = score;
      bestPaneId = paneId;
    }
  }

  // If we found a candidate, use it
  if (bestPaneId) {
    const direction = computeDirection(
      bestPaneId,
      rectMap,
      wsWidth,
      wsHeight,
      panes,
      targetTabId,
      targetSize,
    );
    return { paneId: bestPaneId, direction };
  }

  // First-worker-in-empty-tab exception: if the tab has only 1 pane (the
  // root pane from picode_tab_create, which has no agent), split it.
  const solePaneId = solePaneInTab(panes, workspaceId, targetTabId);
  if (solePaneId) {
    const direction = computeDirection(
      solePaneId,
      rectMap,
      wsWidth,
      wsHeight,
      panes,
      targetTabId,
      targetSize,
    );
    return { paneId: solePaneId, direction };
  }

  // 0 panes in tab: treat as full so caller opens a new tab
  // rather than crashing. The pane_count in the tab_full message will be 0,
  // which signals something is wrong with the tab.
  // 2+ panes but no candidate ≥ MIN_PANE_RATIO → tab is genuinely full.
  return null;
}

function computeDirection(
  paneId: string,
  rectMap: Map<string, { x: number; y: number; width: number; height: number }>,
  wsWidth: number,
  wsHeight: number,
  panes: Array<Record<string, unknown>>,
  currentTabId: string,
  targetSize?: (paneId: string) => { columns: number; rows: number } | undefined,
): "right" | "down" {
  const rect = rectMap.get(paneId);
  if (!rect) return "right";

  const width = rect.width;
  const height = rect.height;

  // Rex layout rectangles are normalized; use the target's real terminal
  // dimensions for aspect ratio, but keep normalized geometry for grid tests.
  const size = targetSize?.(paneId);
  const aspectWidth = size?.columns ?? width;
  const aspectHeight = size?.rows ?? height;

  // Extreme aspect ratios take priority
  if (aspectHeight > aspectWidth * 2) return "down";
  if (aspectWidth > aspectHeight * 4) return "right";

  // Check resulting pane sizes using ratios — avoid creating unusable panes
  const minResultWidth = wsWidth * MIN_RESULT_RATIO;
  const minResultHeight = wsHeight * MIN_RESULT_RATIO;
  const rightOk = width / 2 >= minResultWidth;
  const downOk = height / 2 >= minResultHeight;

  // If only one direction keeps panes usable, pick it
  if (rightOk && !downOk) return "right";
  if (downOk && !rightOk) return "down";

  // Grid awareness: count panes that share the same x-range (vertical stack)
  // vs same y-range (horizontal row) in the same tab. If we already have a
  // tall stack, split right to start a new column. If we have a wide row,
  // split down to start a new row.
  const tolerance = Math.max(width, height) * 0.1; // 10% tolerance for alignment
  let verticalStack = 0; // panes above/below each other (same x, different y)
  let horizontalRow = 0; // panes side by side (same y, different x)

  for (const pane of panes) {
    if ((pane.tab_id as string) !== currentTabId) continue;
    const pid = pane.pane_id as string;
    const pr = rectMap.get(pid);
    if (!pr) continue;

    // Same x-range (within tolerance) → vertical stack neighbor
    if (Math.abs(pr.x - rect.x) < tolerance) {
      verticalStack++;
    }
    // Same y-range (within tolerance) → horizontal row neighbor
    if (Math.abs(pr.y - rect.y) < tolerance) {
      horizontalRow++;
    }
  }

  // If 2+ panes already stacked vertically, split right to balance the grid
  if (verticalStack >= 3 && rightOk) return "right";
  // If 2+ panes already in a horizontal row, split down to balance the grid
  if (horizontalRow >= 3 && downOk) return "down";

  // Both OK or both bad — prefer right for wide panes, down for square-ish
  return aspectWidth > aspectHeight * 1.5 ? "right" : "down";
}

export function rexWorkerTab(snapshot: ReturnType<RexRuntime["snapshot"]>, requested?: string) {
  const id = requested || snapshot.current.tab_id;
  const tab = isRexId(id, "window")
    ? snapshot.tabs.find(candidate => candidate.tab_id === id)
    : undefined;
  if (!tab) throw new Error("Use an exact tab ID in the current Rex session from picode_panes().");
  if (isProtectedTabLabel(tab.label) || (!tab.managed && id !== snapshot.current.tab_id)) {
    throw new Error(
      "That Rex tab is user-owned. Use the coordinator tab or create one with picode_tab_create().",
    );
  }
  return id;
}

export function rexWorkerTarget(
  rex: Pick<RexRuntime, "paneId" | "workspaceId" | "paneSize" | "process" | "status">,
  snapshot: ReturnType<RexRuntime["snapshot"]>,
  role: string,
  tabId: string,
) {
  const hasRoom = (id: string) => {
    const rect = snapshot.rectMap.get(id);
    return !!rect && rect.width >= MIN_PANE_RATIO && rect.height >= MIN_PANE_RATIO;
  };
  const candidates = snapshot.panes.filter(
    pane =>
      pane.tab_id === tabId &&
      pane.pane_id !== rex.paneId &&
      pane.terminal_id &&
      pane.owner?.kind === "worker" &&
      !isCoordinatorLabel(pane.label) &&
      hasRoom(pane.pane_id),
  );
  const statuses = new Map<string, string>();
  // Status only affects scoring when there are multiple eligible workers.
  if (candidates.length > 1) {
    for (const { pane_id: id } of candidates) {
      try {
        const program = rex.process(id);
        if (program.exited) statuses.set(id, "stopped");
        else if (program.pid) statuses.set(id, rex.status(id, program.pid));
      } catch {
        // Keep the layout snapshot's status if the terminal is unavailable.
      }
    }
  }
  const panes = snapshot.panes.map(pane => ({
    ...pane,
    agent_status: hasRoom(pane.pane_id)
      ? (statuses.get(pane.pane_id) ?? pane.agent_status)
      : undefined,
  }));
  const target = getSplitTarget(
    rex.paneId,
    rex.workspaceId,
    role,
    tabId,
    { ...snapshot, panes },
    id => {
      try {
        return rex.paneSize(id);
      } catch {
        return undefined;
      } // A disconnected client can leave size unavailable.
    },
  );
  if (!target || !hasRoom(target.paneId)) return null;
  const pane = snapshot.panes.find(candidate => candidate.pane_id === target.paneId);
  if (
    !pane?.terminal_id ||
    (target.paneId !== rex.paneId && pane.owner?.kind !== "worker" && pane.owner?.kind !== "root")
  )
    return null;
  return target;
}

export function rexTabFull(tabId: string, paneCount: number) {
  return toolJson({
    ok: false,
    tab_full: true,
    tab_id: tabId,
    pane_count: paneCount,
    message:
      "No eligible Rex pane has room to split. Call picode_tab_create() and retry in its tab.",
  });
}

async function spawnRexWorker(
  rex: RexRuntime,
  store: PicodeStore,
  params: {
    role: string;
    tab?: string;
    direction?: "right" | "down";
    reuse?: boolean;
    model?: string;
    theme?: string;
    label?: string;
  },
  signal?: AbortSignal,
) {
  const roleError = validateRole(params.role);
  if (roleError) return err(`invalid role: ${roleError}`);
  const label = params.label?.trim() || undefined;
  const labelError = label ? validateLabel(label) : null;
  if (labelError) return err(`invalid label: ${labelError}`);
  try {
    const threads = await store.listPcodes();
    // No await between this snapshot and split: another tool call may have
    // reserved an ID by starting a pane but not yet registered in storage.
    const snap = rex.snapshot();
    const tabId = rexWorkerTab(snap, params.tab);
    const paneCount = countPanesInTab(snap.panes, rex.workspaceId, tabId);
    const model = resolveModel(params.role, params.model);
    const theme = resolveTheme(params.theme);
    const details = {
      role: params.role,
      model: model || "(pi default)",
      theme: theme || "(none)",
      tab_id: tabId,
    };
    if (params.reuse !== false) {
      const existing = snap.panes.find(
        pane =>
          pane.tab_id === tabId &&
          pane.owner?.kind === "worker" &&
          pane.owner.picodeId === params.role,
      );
      const live = threads.find(
        thread =>
          thread.id === params.role &&
          thread.status === "running" &&
          ["idle", "open", "done"].includes(thread.state),
      );
      if (existing && live) {
        try {
          const current = rex.process(existing.pane_id);
          if (
            current.pid === live.pid &&
            ["idle", "done"].includes(rex.status(existing.pane_id, current.pid))
          ) {
            // Always rename: a reused pane would otherwise keep its old task name.
            let warning: string | undefined;
            try {
              rex.renameWorkerPane(
                existing.pane_id,
                workerPaneName(detectWorkerRole(params.role), params.role, label),
              );
            } catch (error) {
              console.log("[pdbg] spawn.ts: reused pane rename failed", error);
              warning = `Reused the pane but could not rename it: ${String(error)}`;
            }
            return toolJson({
              ok: true,
              pane_id: existing.pane_id,
              reused: true,
              ...details,
              ...(warning ? { warning } : {}),
              ...(paneCount >= 4 ? { tab_near_full: true, pane_count: paneCount } : {}),
            });
          }
        } catch {
          /* a disappearing pane is not reusable */
        }
      }
    }
    const used = new Set(threads.map(thread => thread.id));
    for (const pane of snap.panes) if (pane.owner?.kind === "worker") used.add(pane.owner.picodeId);
    let id = params.role;
    for (let suffix = 1; used.has(id); suffix++) id = `${params.role}-${suffix}`;
    const target = rexWorkerTarget(rex, snap, params.role, tabId);
    if (!target) return rexTabFull(tabId, paneCount);
    const direction = params.direction || target.direction;
    const newPaneId = rex.split(
      target.paneId,
      direction,
      rex.cwd,
      false,
      buildWorkerLaunchArgs({ picodeId: id, role: id, model, theme, label }),
      { kind: "worker", picodeId: id },
    );
    const warning = await waitForRexWorker(rex, newPaneId, store, id, signal);
    return toolJson({
      ...details,
      ok: true,
      pane_id: newPaneId,
      role: id,
      direction,
      reused: false,
      ...(target.paneId !== rex.paneId ? { split_from: target.paneId } : {}),
      ...(paneCount >= 3 ? { tab_near_full: true, pane_count: paneCount + 1 } : {}),
      ...(warning ? { warning } : {}),
    });
  } catch (error) {
    return err(`Rex spawn failed: ${String(error)}`);
  }
}

export function registerSpawnTool(pi: ExtensionAPI, store: PicodeStore) {
  pi.registerTool({
    name: "spawn_worker",
    label: "Spawn Worker",
    description:
      "Spawn a new worker pane in one call: splits the current pane, names it, launches pi with the right model/theme, and waits for it to be ready.",
    promptSnippet:
      "Spawn a new worker pane in one call: split, name, launch pi, check readiness (coordinator only).",
    parameters: Type.Object({
      role: Type.String({
        description: "Worker role / picode-id (e.g. 'builder', 'visionary', 'scout', 'worker-1')",
      }),
      direction: Type.Optional(
        Type.Union([Type.Literal("right"), Type.Literal("down")], {
          description: "Override split direction. Omit to auto-detect from pane geometry.",
        }),
      ),
      model: Type.Optional(
        Type.String({
          description:
            "Override model (provider/model). Omit to use project override, global default, or built-in default.",
        }),
      ),
      theme: Type.Optional(
        Type.String({
          description:
            "Override theme name or path. Omit to use project config, then global config.",
        }),
      ),
      reuse: Type.Optional(
        Type.Boolean({
          description:
            "If false, always create a new pane. Default: true (reuse existing idle/done pane if available).",
        }),
      ),
      label: Type.Optional(
        Type.String({
          description:
            "Short task name shown in the pane title, e.g. 'auth-fix' (a-z, 0-9, hyphen, underscore; max 32). Helps the operator tell panes apart. On a reused pane it relabels the pane; omitting it resets the default name.",
        }),
      ),
      tab: Type.Optional(
        Type.String({
          description:
            "Exact Rex window ID to spawn in (copy it from picode_panes() or picode_tab_create()). Default: current tab. Get from picode_panes() or picode_tab_create. When the requested tab is full, returns tab_full=true instead of splitting — call picode_tab_create then retry.",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      if (store.role !== "coordinator") {
        return err("spawn_worker is coordinator-only — send work to your coordinator instead.");
      }

      const rex = getRexRuntime(pi);
      if (!rex) return err("spawn_worker requires a registered Rex runtime.");
      return spawnRexWorker(rex, store, params, _signal);
    },
    renderCall: quietCallRenderer("spawn_worker"),
    renderResult: quietToolResult,
  });
}
