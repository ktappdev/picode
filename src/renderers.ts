import { Box, Text, type Component } from "@earendil-works/pi-tui";
import type {
  AgentToolResult,
  MessageRenderer,
  Theme,
  ToolRendererResolver,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { isQuietTui } from "./core/quiet-tui";

/** CustomMessage content is a string or content parts; the model sees the
 *  same text either way, so collapse to plain text for rendering. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: "text"; text: string } => c?.type === "text")
    .map(c => c.text)
    .join("\n");
}

/** Worker→coordinator envelope batches, hidden from the operator's screen.
 *  Collapsed → one-line header per batch (sender + id, "+N more" if batched,
 *  ⚠ when any part was high urgency). Expanded → the full rendered envelope
 *  text, so the operator can still inspect a message on demand. The full
 *  content always reaches the model regardless of what this renders. */
export const envelopeMessageRenderer: MessageRenderer = (message, { expanded }, theme) => {
  const content = messageText(message.content);
  const details = message.details as
    { count?: number; highUrgency?: boolean; interrupt?: boolean } | undefined;
  const count = details?.count ?? 1;

  // Quiet mode: a collapsed low-priority batch renders as an empty Text — zero
  // lines under the component's Spacer. The empty component MUST stay truthy:
  // CustomMessageComponent falls back to DEFAULT rendering (full content) when
  // a renderer returns nothing. Steered (⚠) and interrupt (⛔) batches keep
  // their line so escalations and course corrections still surface, and
  // expanded still shows everything — expand is the in-place escape hatch
  // while quiet.
  if (!expanded && isQuietTui() && !details?.highUrgency && !details?.interrupt)
    return new Text("", 0, 0);

  // First envelope header line looks like "[kind from <id> #<eid> re #<rid>]".
  const firstHeader = /^\[([^\]]+)\]/.exec(content)?.[1] ?? "incoming envelope";
  const more = count > 1 ? theme.fg("dim", `  (+${count - 1} more)`) : "";
  const marker = details?.interrupt
    ? theme.fg("error", "⛔ ")
    : details?.highUrgency
      ? theme.fg("warning", "⚠ ")
      : "";
  const collapsed = `${marker}${theme.fg("customMessageLabel", "📨 ")}${theme.fg("dim", firstHeader)}${more}`;

  return systemBox(
    theme,
    expanded,
    collapsed,
    theme.fg("customMessageLabel", "📨 incoming envelopes"),
    content,
  );
};

/** Coordinator-internal system prompts (sit-rep timer, startup resume, owed
 *  reminder) — machine traffic the operator doesn't act on. Collapsed → one
 *  line naming the traffic; expanded → the full prompt text. */
export const systemMessageRenderer: MessageRenderer = (message, { expanded }, theme) => {
  const content = messageText(message.content);
  // Quiet mode: same truthy-empty rule as the envelope renderer above.
  if (!expanded && isQuietTui()) return new Text("", 0, 0);
  const firstLine = content.split("\n", 1)[0] ?? "";
  const summary = firstLine.replace(/^\[picode-system\]\s*/, "").slice(0, 72);
  const collapsed = `${theme.fg("customMessageLabel", "⚙ ")}${theme.fg("dim", summary)}`;
  return systemBox(
    theme,
    expanded,
    collapsed,
    theme.fg("customMessageLabel", "⚙ picode system"),
    content,
  );
};

function systemBox(
  theme: Theme,
  expanded: boolean,
  collapsedLine: string,
  expandedLabel: string,
  content: string,
): Component {
  const box = new Box(1, 1, t => theme.bg("customMessageBg", t));
  if (expanded) {
    box.addChild(new Text(expandedLabel, 0, 0));
    box.addChild(new Text(theme.fg("customMessageText", content), 0, 0));
  } else {
    box.addChild(new Text(collapsedLine, 0, 0));
  }
  return box;
}

/** One nested call row of pi's codemode result details (`result.details.calls`).
 *  Only the fields the operator's quiet line reads — args preview, cost, and
 *  error text stay in the expanded view. */
type CodemodeCall = {
  name?: string;
  status?: "running" | "ok" | "error" | "cancelled";
};

/** The slice of pi's ToolRenderContext this module reads. The full type lives
 *  in pi's internals, not its public exports, so this is structural — same
 *  approach as the renderers in src/tools/shared.ts. */
type ToolDrawContext = {
  expanded: boolean;
  durationMs?: number;
  isError?: boolean;
};

const CODEMODE_TOOL = "codemode";
const MAX_CALL_NAMES = 3;

function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** "read, bash, picode_panes ×2, +1" — first-seen order, counts only where a
 *  name repeats, capped so a wide fan-out script stays one line. */
function summarizeCalls(calls: CodemodeCall[]): string {
  const counts = new Map<string, number>();

  for (const call of calls) {
    const name = call.name ?? CODEMODE_TOOL;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const parts = [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  const shown = parts.slice(0, MAX_CALL_NAMES);
  if (parts.length > shown.length) shown.push(`+${parts.length - shown.length}`);
  return shown.join(", ");
}

/** Quiet mode's codemode row. pi draws the whole script, its nested call list,
 *  and an output preview — 10 + 8 + 5 lines per call. Collapsed, that becomes
 *  one line: what ran and how long it took. An error keeps the row and names
 *  what failed, so quiet cannot swallow a failure; the full script and output
 *  are still one ctrl+o away (expanded delegates to pi's own renderers).
 *
 *  The nested call names are also the operator's only view of outbound
 *  picode_send traffic, since quiet hides picode's own tool rows. */
export const quietCodemodeResolver: ToolRendererResolver = (toolName, next) => {
  const base = next();
  if (toolName !== CODEMODE_TOOL || !base) return base;

  return {
    renderShell: base.renderShell,
    renderCall: (args, theme, context) => {
      // Quiet: the call row stays blank and the result row carries the single
      // line — same split as the quiet call/result renderers in
      // src/tools/shared.ts.
      if (isQuietTui() && !(context as unknown as ToolDrawContext).expanded)
        return new Text("", 0, 0);
      return (
        base.renderCall?.(args, theme, context) ??
        new Text(theme.fg("toolTitle", theme.bold(CODEMODE_TOOL)), 0, 0)
      );
    },
    renderResult: (result, options, theme, context) => {
      const ctx = context as unknown as ToolDrawContext;
      if (!isQuietTui() || options.expanded)
        return base.renderResult?.(result, options, theme, context) ?? new Text("", 0, 0);
      return collapsedCodemodeRow(result, options, theme, ctx);
    },
  };
};

function collapsedCodemodeRow(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ToolDrawContext,
): Component {
  const calls = (result.details as { calls?: CodemodeCall[] } | undefined)?.calls ?? [];
  const failed = calls.filter(c => c.status === "error" || c.status === "cancelled");
  const isError = context.isError === true || failed.length > 0;

  const timing = options.isPartial
    ? "running…"
    : context.durationMs === undefined
      ? ""
      : formatDuration(context.durationMs);
  const names = summarizeCalls(calls);
  const parts = [theme.fg("toolTitle", CODEMODE_TOOL)];
  if (isError) {
    const offender = failed[0]?.name;
    const who = offender ? `${offender} failed` : "script failed";
    const more = failed.length > 1 ? ` (+${failed.length - 1})` : "";
    parts.push(theme.fg("error", `${who}${more}`));
  } else if (names) {
    parts.push(theme.fg("muted", names));
  }
  if (timing) parts.push(theme.fg("dim", timing));

  const icon = theme.fg(isError ? "error" : "muted", isError ? "✗ " : "⚙ ");
  return new Text(`${icon}${parts.join(theme.fg("dim", " · "))}`, 0, 0);
}
