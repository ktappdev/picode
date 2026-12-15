import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPicodeStore } from "./state";
import { createInbox } from "./inbox";
import { registerLifecycle } from "./lifecycle";
import { registerTools } from "./tools/index";
import { registerCommands } from "./commands";
import { envelopeMessageRenderer, quietCodemodeResolver, systemMessageRenderer } from "./renderers";
import { createConfiguredAdapter } from "./adapter/registry";

/** Extension entry point: register the CLI flags, build the configured
 *  storage adapter → store → inbox stack, and attach the three surfaces
 *  (lifecycle hooks, model-facing tools, human-facing slash commands). */
export default function (pi: ExtensionAPI) {
  pi.registerFlag("picode-id", {
    type: "string",
    description: "Stable id for this picode, used for cross-picode addressing (e.g. picode-b)",
  });
  pi.registerFlag("picode", {
    type: "boolean",
    description:
      "Shorthand for --picode-id coordinator. Use when you want the default coordinator role.",
  });
  pi.registerFlag("picode-parent", {
    type: "string",
    description: "Parent picode id, for Blocker escalation",
  });
  pi.registerFlag("picode-role", {
    type: "string",
    description:
      "Role label for this picode (e.g. dev, qa) — targetable via picode_send role:<role>",
  });
  pi.registerFlag("picode-revived", {
    type: "string",
    description:
      "Set by revive_closed_session to the ISO timestamp of this worker's last heartbeat before it stopped. Tells the resumed session its context may be stale.",
  });
  pi.registerFlag("picode-label", {
    type: "string",
    description:
      "Short task name set by spawn_worker/revive_closed_session; shown in this pane's Rex label.",
  });
  pi.registerFlag("picode-journal", {
    type: "string",
    description:
      "Deprecated, ignored: automatic work journaling has been replaced by explicit papercut reporting.",
  });
  pi.registerFlag("picode-journal-model", {
    type: "string",
    description: "Deprecated, ignored: papercut reporting makes no separate model calls.",
  });
  pi.registerFlag("picode-storage", {
    type: "string",
    description: 'Storage backend: "local" (default) or "restate"',
  });
  pi.registerFlag("picode-storage-url", {
    type: "string",
    description: "Backend connection URL (e.g. Restate ingress URL) — ignored by the local backend",
  });
  pi.registerFlag("theme", {
    type: "string",
    description:
      "Theme to apply (built-in name like 'tokyo-night' or path to custom .json theme file)",
  });

  const adapter = createConfiguredAdapter(pi);
  const store = createPicodeStore(pi, adapter);
  const inbox = createInbox(store, pi);

  registerLifecycle(pi, store, inbox);
  registerTools(pi, store, inbox);
  registerCommands(pi, store, inbox);

  // Operator-screen quieting: these renderers control the TUI view only —
  // the model always receives the full message content (pi's convertToLlm
  // ignores the display flag for custom-role messages).
  pi.registerMessageRenderer("picode-envelope", envelopeMessageRenderer);
  pi.registerMessageRenderer("picode-system", systemMessageRenderer);
  pi.registerMessageRenderer("picode-owed-reminder", systemMessageRenderer);

  // Quiet also covers pi's codemode rows, which are the bulk of a coordinator's
  // screen (the whole script plus every nested call). Registered only when pi
  // exposes the hook (pi ≥1.0.1) — on an older host quiet simply leaves
  // codemode loud, exactly as before.
  if (typeof pi.registerToolRenderer === "function") pi.registerToolRenderer(quietCodemodeResolver);
}
