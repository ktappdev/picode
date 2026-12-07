import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decodeKittyPrintable, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { PicodeStore } from "../core/types";
import { MAX_SECRET_BYTES, projectSecretFile, SECRET_NAME } from "./project-secret-file";
import { err, quietCallRenderer, quietToolResult, toolJson } from "./shared";

const helper = fileURLToPath(new URL("./project-keychain.swift", import.meta.url));
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

function promptSecret(
  ctx: ExtensionContext,
  name: string,
  root: string,
  reason: string,
  signal?: AbortSignal,
) {
  return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
    let value = "";
    let paste: string | undefined;
    let overflow = false;
    let finished = false;
    const end = (save: boolean) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", abort);
      const result = save ? value : undefined;
      value = "";
      paste = undefined;
      done(result);
    };
    const abort = () => end(false);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) queueMicrotask(abort);
    const append = (text: string) => {
      if (Buffer.byteLength(value) + Buffer.byteLength(text) > MAX_SECRET_BYTES) overflow = true;
      else value += text;
    };
    return {
      invalidate() {},
      render(width) {
        const safe = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ");
        return [
          theme.bold(`Save project secret: ${name}`),
          safe(root),
          safe(reason),
          overflow
            ? "Secret too large. Ctrl+U to clear."
            : value
              ? "Secret entered (hidden)"
              : "Paste or type the secret",
          "Enter to save · Esc to cancel · Ctrl+U to clear",
        ].flatMap(line => wrapTextWithAnsi(line, width));
      },
      handleInput(data) {
        if (paste !== undefined || data.startsWith(PASTE_START)) {
          paste = (paste ?? "") + (paste === undefined ? data.slice(PASTE_START.length) : data);
          const endIndex = paste.indexOf(PASTE_END);
          if (endIndex !== -1) {
            append(paste.slice(0, endIndex));
            paste = undefined;
          } else if (Buffer.byteLength(paste) > MAX_SECRET_BYTES + PASTE_END.length) {
            overflow = true;
            paste = paste.slice(-PASTE_END.length);
          }
        } else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
          end(false);
        } else if (matchesKey(data, "enter")) {
          if (value && !overflow) end(true);
        } else if (matchesKey(data, "ctrl+u")) {
          value = "";
          overflow = false;
        } else if (matchesKey(data, "backspace")) {
          value = Array.from(value).slice(0, -1).join("");
        } else {
          const text = decodeKittyPrintable(data) ?? data;
          if (!/\p{Cc}/u.test(text)) append(text);
        }
        if (!finished) tui.requestRender();
      },
    };
  });
}

function keychain(
  action: "save" | "read" | "remove",
  service: string,
  name: string,
  signal?: AbortSignal,
  input?: string,
) {
  return new Promise<{ code: number | null; value: Buffer }>(resolve => {
    const child = execFile(
      "/usr/bin/swift",
      [helper, action, service, name],
      {
        encoding: "buffer",
        signal,
        timeout: 60_000,
        maxBuffer: MAX_SECRET_BYTES + 8192,
      },
      (error, stdout) =>
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : null) : 0,
          value: stdout,
        }),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

function runWithSecret(
  command: string,
  args: string[],
  cwd: string,
  value: Buffer,
  signal?: AbortSignal,
) {
  return new Promise<number | null>((resolve, reject) => {
    // Never forward stdout/stderr: even a legitimate command can echo its stdin.
    const child = spawn(command, args, {
      cwd,
      shell: false,
      stdio: ["pipe", "ignore", "ignore"],
      signal,
      timeout: 60_000,
    });
    child.once("error", reject);
    child.once("close", resolve);
    child.stdin.on("error", reject);
    child.stdin.end(value);
  });
}

export function registerProjectSecretTool(pi: ExtensionAPI, store: PicodeStore) {
  pi.registerTool({
    name: "picode_secret",
    label: "Project secret",
    description:
      "Coordinator only. Request any named project secret in a masked operator prompt, remove it with operator confirmation, or pass a saved value once to a specific command on stdin. Command output is suppressed. Never ask for a secret in chat or arguments.",
    parameters: Type.Object({
      name: Type.String({ pattern: SECRET_NAME }),
      action: Type.Union([
        Type.Object({
          type: Type.Literal("request"),
          reason: Type.String({ minLength: 1, maxLength: 400 }),
          replace: Type.Optional(Type.Boolean()),
        }),
        Type.Object({
          type: Type.Literal("run"),
          command: Type.String({
            minLength: 1,
            description:
              "Executable name or path only (e.g. python3), not a shell command line. Picode does not invoke a shell.",
          }),
          args: Type.Optional(
            Type.Array(Type.String(), {
              description:
                "One entry per argument, including flags and scripts. Do not shell-quote these entries or include the secret.",
            }),
          ),
        }),
        Type.Object({ type: Type.Literal("remove") }),
      ]),
    }),
    renderCall: quietCallRenderer("picode_secret"),
    renderResult: quietToolResult,
    async execute(_id, { name, action }, signal, _update, ctx) {
      if (!store.picodeId || store.role !== "coordinator")
        return err("Only a Picode coordinator can manage project secrets.");
      if (!new RegExp(SECRET_NAME).test(name)) return err("Invalid project secret name.");
      const backend = process.env.PICODE_SECRET_STORE ?? "file";
      if (backend !== "file" && backend !== "keychain")
        return err("PICODE_SECRET_STORE must be file or keychain.");
      if (backend === "keychain" && process.platform !== "darwin")
        return err("The Keychain backend requires macOS. Use PICODE_SECRET_STORE=file instead.");
      if (signal?.aborted) return err("Secret operation canceled.");
      try {
        const root = await realpath(ctx.cwd);
        const scope = createHash("sha256").update(root).digest("hex");
        const service = `picode.project.${scope}`;
        const file = backend === "file" ? await projectSecretFile(root, scope, name) : undefined;
        if (action.type === "remove") {
          if (!ctx.hasUI) return err("Removing a project secret requires interactive approval.");
          if (!(await ctx.ui.confirm(`Remove project secret ${name}?`, root)) || signal?.aborted)
            return toolJson({ status: "declined" });
          if (file) await file.remove();
          else if ((await keychain("remove", service, name, signal)).code !== 0)
            return err("Could not remove the project secret from Keychain.");
          return toolJson({ status: "removed" });
        }
        if (action.type === "request" && action.replace) {
          if (!ctx.hasUI) return err("Replacing a project secret requires the interactive prompt.");
        } else {
          let value: Buffer | undefined;
          if (file) value = await file.read();
          else {
            const saved = await keychain("read", service, name, signal);
            if (saved.code === 0) value = saved.value;
            else {
              saved.value.fill(0);
              if (saved.code !== 3) return err("Could not read the project secret from Keychain.");
            }
          }
          try {
            if (action.type === "run") {
              if (!value) return err("No saved secret with that name. Request it first.");
              try {
                const exitCode = await runWithSecret(
                  action.command,
                  action.args ?? [],
                  root,
                  value,
                  signal,
                );
                return toolJson({ ok: exitCode === 0, exitCode, outputSuppressed: true });
              } catch (error) {
                if (signal?.aborted) return err("Secret handoff canceled.");
                if (error instanceof Error && "code" in error && error.code === "ENOENT")
                  return err(
                    "The saved secret was found, but the executable could not be launched. Set command to the executable only and pass flags and other arguments in args. No shell is used.",
                  );
                return err(
                  "The saved secret was found, but the command handoff failed. No command output was retained.",
                );
              }
            }
            if (value) return toolJson({ status: "already_saved" });
          } finally {
            value?.fill(0);
          }
        }
        if (!ctx.hasUI) return err("Saving a project secret requires the interactive prompt.");
        const value = await promptSecret(ctx, name, root, action.reason, signal);
        if (value === undefined || signal?.aborted) return toolJson({ status: "declined" });
        if (file) {
          const saved = await file.save(value, action.replace === true);
          return toolJson({ status: saved ? "saved" : "already_saved" });
        }
        const result = await keychain("save", service, name, signal, value);
        return result.code === 0
          ? toolJson({ status: "saved" })
          : err("Could not save the project secret to Keychain.");
      } catch {
        // Errors from the Keychain helper or secret-consuming command are not model-facing.
        return err(
          "Project secret operation failed or was canceled. No command output was retained.",
        );
      }
    },
  });
}
