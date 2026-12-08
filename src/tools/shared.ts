import { Text, type Component } from "@earendil-works/pi-tui";
import type {
  AgentToolResult,
  ToolRenderResultOptions,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { isQuietTui } from "../core/quiet-tui";

/** Collapsed → blank tool row (operator doesn't read sit-rep output — it's
 *  for the model). Expanded → the full text. The model always receives the
 *  complete result.content regardless of what the renderer shows. */
export function quietToolResult(
  result: AgentToolResult<unknown>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
): Component {
  if (!expanded) return new Text("", 0, 0);
  const t = result.content.find(c => c.type === "text");
  return new Text(t && t.type === "text" ? `\n${theme.fg("toolOutput", t.text)}` : "", 0, 0);
}

/** Call-slot renderer for the operator-quiet picode tools. Loud: the tool
 *  name, byte-identical to pi's own fallback (createCallFallback styles
 *  toolCall.name as toolTitle), so the row looks unchanged. Quiet: an empty
 *  Text while *collapsed* — ToolExecutionComponent's header Box then has no
 *  lines and collapses, leaving only the row's Spacer — and the name when
 *  expanded, so expand-all still anchors every row.
 *
 *  The empty Text must be truthy: the component renders whatever the renderer
 *  returns, and only `undefined` means "fall back to full default rendering".
 *  Args never render through this call renderer in pi (the default arg row is
 *  skipped whenever a custom renderCall is registered) — same in quiet. */
export function quietCallRenderer(toolName: string) {
  // `context` is structurally typed: ToolRenderContext lives in pi's
  // dist/core/extensions/types and isn't part of the package's public
  // exports — every render call receives it, and `expanded` is all we read.
  return (_args: unknown, theme: Theme, context: { expanded: boolean }): Text => {
    if (isQuietTui() && !context.expanded) return new Text("", 0, 0);
    return new Text(theme.fg("toolTitle", theme.bold(toolName)), 0, 0);
  };
}

/** Uniform tool-error payload: message for the model, ok:false for callers. */
export function err(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: { ok: false },
  };
}

export function toolJson<Details>(details: Details) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

/** Strip emoji prefix from label to get the role name.
 *  Labels may have emoji prefix like "🔨 builder" — take the last word. */
export function extractRole(label: string): string {
  const parts = label.trim().split(/\s+/);
  return parts[parts.length - 1] || "";
}

/** Tabs whose label says "don't close" are user-owned — never touch.
 *  Matches don't close / dont close / do not close (case- and
 *  apostrophe-insensitive, substring match so "don't close — frontend"
 *  and "dont-close-backend" both count). Coordinator can never create
 *  these via picode_tab_create (it rejects spaces/apostrophes), so any
 *  match is unambiguously the user's own tab. */
export function isProtectedTabLabel(label: string | undefined | null): boolean {
  if (!label) return false;
  const normalized = label
    .toLowerCase()
    .replace(/[\u2019\u2018`\u00b4]/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return false;
  return (
    normalized.includes("don't close") ||
    normalized.includes("dont close") ||
    normalized.includes("do not close")
  );
}

/** Build tab_id → label map from a snapshot `tabs` array. */
export function tabLabelMap(tabs: Array<Record<string, unknown>> | undefined): Map<string, string> {
  const m = new Map<string, string>();
  if (!tabs) return m;
  for (const t of tabs) {
    const id = t.tab_id as string;
    if (!id) continue;
    m.set(id, (t.label as string) || "");
  }
  return m;
}
