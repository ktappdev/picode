import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { err, toolJson } from "./shared";
import { getRexRuntime } from "../runtime/rex";
import type { PicodeStore } from "../core/types";

export function registerTabCloseTool(pi: ExtensionAPI, store: PicodeStore) {
  pi.registerTool({
    name: "picode_tab_close",
    label: "Close Tab",
    description:
      "Close an empty or stale worker tab in the current workspace. Refuses to close the coordinator's own tab or tabs with working/blocked panes. Use after cleanup_panes() when a tab is empty. Pass force=true to close tabs with idle/done panes too.",
    promptSnippet: "Close an empty worker tab after workers are cleaned up.",
    parameters: Type.Object({
      tab_id: Type.String({
        description: "Exact tab ID to close. Get from picode_panes() or picode_tab_create.",
      }),
      force: Type.Optional(
        Type.Boolean({
          description:
            "Close even if idle/done panes remain. Default: false. Working/blocked panes are always protected.",
        }),
      ),
    }),
    async execute(_id, params) {
      if (store.role !== "coordinator") {
        return err(
          "picode_tab_close is coordinator-only — request tab closure from your coordinator.",
        );
      }

      const rex = getRexRuntime(pi);
      if (!rex) return err("picode_tab_close requires a registered Rex runtime.");
      const tabId = (params.tab_id || "").trim();
      if (!tabId) {
        return err("tab_id is required — get it from picode_panes() or picode_tab_create.");
      }

      try {
        return toolJson(rex.closeOwnedTab(tabId, params.force === true));
      } catch (error) {
        return err(`Rex tab close failed: ${String(error)}`);
      }
    },
  });
}
