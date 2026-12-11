import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execSync } from "child_process";
import { err, toolJson } from "./shared";
import { getRexRuntime } from "../runtime/rex";

/** Default timeout for blocking mode (60s). */
const DEFAULT_TIMEOUT_MS = 60_000;
/** Max lines of output to return in blocking mode. */
const DEFAULT_TAIL_LINES = 50;
const COMMAND_LABEL_MAX = 32;

/** Pane label for a picode_run command: whitespace collapsed, truncated. */
export function commandPaneLabel(command: string): string {
  const text = command.replace(/\s+/g, " ").trim();
  const clipped =
    text.length > COMMAND_LABEL_MAX ? `${text.slice(0, COMMAND_LABEL_MAX - 1)}…` : text;
  return `▶ ${clipped}`;
}

export function registerRunTool(pi: ExtensionAPI) {
  pi.registerTool({
    name: "picode_run",
    label: "Run Command",
    description:
      "Run a shell command in a disposable terminal pane. Blocking mode (default): waits for completion, returns output + exit code, auto-closes pane. Non-blocking mode (wait=false): returns pane_id immediately for user/coordinator to watch. Use for builds, tests, type checks, scripts — anything that doesn't need a full worker agent.",
    promptSnippet:
      "Run a shell command in a disposable pane (build, test, typecheck). Returns output + exit code.",
    parameters: Type.Object({
      command: Type.String({
        description: "Shell command to run (e.g. 'npm run build', 'npx tsc --noEmit', 'npm test').",
      }),
      wait: Type.Optional(
        Type.Boolean({
          description:
            "If true (default), block until command exits and return output + exit code. If false, return pane_id immediately — user or coordinator watches the pane.",
        }),
      ),
      timeout_ms: Type.Optional(
        Type.Integer({
          description:
            "Max milliseconds to wait in blocking mode. Default 60000 (60s). On timeout, returns partial output and leaves pane open.",
        }),
      ),
      close_on_done: Type.Optional(
        Type.Boolean({
          description:
            "If true (default in blocking mode), close the pane after command exits. Set false to keep pane open for inspection. Ignored in non-blocking mode (pane always stays open).",
        }),
      ),
      focus: Type.Optional(
        Type.Boolean({
          description:
            "If true, bring the pane to foreground (for user to watch). Default false — pane runs in background.",
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description:
            "Working directory for the command. Default: current project root (git rev-parse --show-toplevel).",
        }),
      ),
      tail_lines: Type.Optional(
        Type.Integer({
          description:
            "Number of output lines to return in blocking mode (from the end). Default 50.",
        }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      const rex = getRexRuntime(pi);
      if (!rex) return err("picode_run requires a registered Rex runtime.");
      const paneId = rex.paneId;

      if (!params.command || !params.command.trim()) {
        return err("command is required and must not be empty");
      }

      const wait = params.wait !== false; // default true
      const timeoutMs = params.timeout_ms ?? DEFAULT_TIMEOUT_MS;
      const closeOnDone = wait ? params.close_on_done !== false : false; // default true in blocking, always false in non-blocking
      const focus = params.focus === true;
      const tailLines = params.tail_lines ?? DEFAULT_TAIL_LINES;

      // Resolve cwd — default to project root
      let cwd = params.cwd;
      if (!cwd) {
        try {
          cwd = execSync("git rev-parse --show-toplevel", { encoding: "utf-8" }).trim();
        } catch {
          cwd = process.cwd();
        }
      }

      if (
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 2_147_470_000 ||
        !Number.isInteger(tailLines) ||
        tailLines < 1 ||
        tailLines > 500
      ) {
        return err(
          "timeout_ms must be a positive millisecond duration and tail_lines must be between 1 and 500.",
        );
      }
      let id: string | undefined;
      try {
        const started = Date.now();
        id = rex.split(
          paneId,
          "down",
          cwd,
          focus,
          ["bash", "-c", params.command],
          { kind: "command" },
          commandPaneLabel(params.command),
        );
        const base = { pane_id: id, command: params.command, cwd };
        if (!wait)
          return toolJson({
            ...base,
            ok: true,
            status: "running",
            focused: focus,
            message: `Check output with picode_pane_read(pane_id="${id}").`,
          });
        const result = await rex.waitForExit(id, timeoutMs, _signal);
        let output = "";
        let warning: string | undefined;
        try {
          output = rex.read(id, tailLines);
        } catch (error) {
          warning = `Could not read Rex command output: ${String(error)}`;
        }
        if (result.timedOut)
          return toolJson({
            ...base,
            ok: false,
            timed_out: true,
            output,
            message: `Command timed out after ${timeoutMs}ms. Pane left open; inspect with picode_pane_read.`,
            ...(warning ? { warning } : {}),
          });
        let closed = false;
        if (closeOnDone && !warning) {
          try {
            rex.closeOwnedPane(id);
            closed = true;
          } catch (error) {
            warning = `Could not close Rex command pane: ${String(error)}`;
          }
        }
        return toolJson({
          ...base,
          ok: true,
          output,
          closed,
          exit_code: result.exitCode,
          duration_ms: Date.now() - started,
          ...(warning ? { warning } : {}),
        });
      } catch (error) {
        return err(
          `Rex command failed: ${String(error)}${id ? `; inspect pane ${id} before retrying` : ""}`,
        );
      }
    },
  });
}
