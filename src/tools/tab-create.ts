import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { err, toolJson } from "./shared";
import { getRexRuntime } from "../runtime/rex";
import type { PicodeStore } from "../core/types";

/** Label validation — same pattern as validateRole in spawn.ts. */
export function validateLabel(label: string): string | null {
  if (label.length > 32) {
    return `label too long: ${label.length} chars (max 32)`;
  }
  if (!/^[a-zA-Z0-9_-]*$/.test(label)) {
    return `label contains invalid characters: ${label} (only a-z, A-Z, 0-9, hyphen, underscore)`;
  }
  return null;
}

export function registerTabCreateTool(pi: ExtensionAPI, store: PicodeStore) {
  pi.registerTool({
    name: "picode_tab_create",
    label: "Create Tab",
    description:
      "Open a new tab in the current workspace for spawning workers when the current tab is full. Returns tab_id and root_pane_id. The root pane is empty — spawn workers into it with spawn_worker(tab=<tab_id>).",
    promptSnippet: "Open a new tab for worker spawning when the current tab is full.",
    parameters: Type.Object({
      label: Type.Optional(
        Type.String({
          description:
            "Tab label (e.g. 'frontend', 'workers-2'). Default: assigned by the runtime.",
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description: "Working directory for the new tab's root pane. Default: current cwd.",
        }),
      ),
      focus: Type.Optional(
        Type.Boolean({
          description: "Focus the new tab. Default: false (keep coordinator focused).",
        }),
      ),
    }),
    async execute(_id, params) {
      if (store.role !== "coordinator") {
        return err(
          "picode_tab_create is coordinator-only — request a new tab from your coordinator.",
        );
      }

      const rex = getRexRuntime(pi);
      if (!rex) return err("picode_tab_create requires a registered Rex runtime.");

      const label = (params.label || "").trim();
      if (label) {
        const labelErr = validateLabel(label);
        if (labelErr) {
          return err(`invalid label: ${labelErr}`);
        }
      }

      try {
        return toolJson(rex.createTab(label, params.cwd || rex.cwd, params.focus === true));
      } catch (error) {
        return err(`Rex tab creation failed: ${String(error)}`);
      }
    },
  });
}
