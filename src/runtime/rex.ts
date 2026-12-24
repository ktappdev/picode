import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PicodeStore } from "../core/types";
import { isProtectedTabLabel } from "../tools/shared";

const CLI_ARGS = ["--autostart=false", "--timeout", "5s"];
const TERMINAL = "com.superlogical.terminal";
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

export function isRexId(id: unknown, kind: "block" | "window" | "session"): id is string {
  return typeof id === "string" && new RegExp(`^${kind}:${UUID}$`, "i").test(id);
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function terminalLines(output: string) {
  return output.replace(/\r?\n$/, "").split(/\r?\n/);
}

function rexJson(args: string[]) {
  const stdout = execFileSync("rex", [...CLI_ARGS, ...args], {
    encoding: "utf8",
    timeout: 8_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return object(JSON.parse(stdout));
}

function rexCommand(args: string[]) {
  execFileSync("rex", [...CLI_ARGS, ...args], { timeout: 8_000, stdio: "pipe" });
}

type Owner = { kind: "worker"; picodeId: string } | { kind: "root" | "command" | "tab" };
export type Rect = { x: number; y: number; width: number; height: number };
export type RexPane = {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  label: string;
  terminal_id?: string;
  agent_status?: string;
  owner?: Owner;
  cwd: string;
};
export type RexTab = { tab_id: string; label: string; managed: boolean };

function addLayoutRects(node: unknown, rects: Map<string, Rect>) {
  const item = object(node);
  if (isRexId(item.block_id, "block") && Array.isArray(item.rect) && item.rect.length === 4) {
    const [x, y, width, height] = item.rect.map(Number);
    if ([x, y, width, height].every(Number.isFinite)) {
      rects.set(item.block_id, { x, y, width, height });
    }
  }
  const split = object(item.split);
  if (split.before) addLayoutRects(split.before, rects);
  if (split.after) addLayoutRects(split.after, rects);
}

/** An instance is pinned to the exact session of the calling block. Never use
 * Rex's focused-pane or partial-ID fallback for orchestration. */
export class RexRuntime {
  readonly paneId: string;
  readonly workspaceId: string;
  private readonly ownershipDir: string;
  private readonly tracked = new Map<string, string>();

  constructor(
    readonly cwd: string,
    block = process.env.REX_BLOCK,
  ) {
    if (!isRexId(block, "block")) throw new Error("REX_BLOCK is not a full Rex block ID.");
    const context = rexJson(["whoami", "--json"]);
    if (context.block_id !== block || !isRexId(context.session_id, "session")) {
      throw new Error("Rex cannot verify the calling block from REX_BLOCK.");
    }
    this.paneId = block;
    this.workspaceId = context.session_id;
    this.ownershipDir = join(cwd, ".picode", "rex", this.workspaceId.slice("session:".length));
  }

  private args(args: string[]) {
    return [...args, "-s", this.workspaceId];
  }

  private ownershipPath(id: string) {
    if (!isRexId(id, "block") && !isRexId(id, "window"))
      throw new Error("Invalid Rex resource ID.");
    return join(this.ownershipDir, `${id.replace(":", "-")}.json`);
  }

  owner(id: string): Owner | undefined {
    try {
      const record = object(JSON.parse(readFileSync(this.ownershipPath(id), "utf8")));
      if (record.kind === "worker" && typeof record.picodeId === "string") {
        return { kind: "worker", picodeId: record.picodeId };
      }
      if (record.kind === "root" || record.kind === "command" || record.kind === "tab") {
        return { kind: record.kind };
      }
    } catch {
      // Unknown ownership is never a reason to change or close a pane.
    }
  }

  private remember(id: string, owner: Owner) {
    mkdirSync(this.ownershipDir, { recursive: true });
    const dest = this.ownershipPath(id);
    const tmp = `${dest}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600 });
    try {
      renameSync(tmp, dest);
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        /* already renamed */
      }
    }
    if (owner.kind === "worker") this.tracked.set(id, owner.picodeId);
  }

  private forget(id: string) {
    this.tracked.delete(id);
    try {
      unlinkSync(this.ownershipPath(id));
    } catch {
      /* already absent or cannot remove */
    }
  }

  private blockMethod(id: string, method: string, json?: Record<string, unknown>) {
    if (!isRexId(id, "block")) throw new Error("Use a full Rex pane ID from picode_panes().");
    return rexJson(
      this.args(["block", "call", "-b", id, method, ...(json ? [JSON.stringify(json)] : [])]),
    );
  }

  process(id: string) {
    const data = this.blockMethod(id, "process");
    const pid = object(data.child).pid;
    const foregroundPid = object(data.foreground).pid;
    return {
      pid: typeof pid === "number" ? pid : null,
      foregroundPid: typeof foregroundPid === "number" ? foregroundPid : null,
      cwd: str(object(data.foreground).cwd),
      exited: data.last_exit != null,
    };
  }

  /** Rex's layout rectangles are normalized; terminal cells provide the
   * comparable dimensions used by the split-direction heuristic. */
  paneSize(id: string): { columns: number; rows: number } | undefined {
    const size = this.blockMethod(id, "size");
    if (
      typeof size.columns !== "number" ||
      !Number.isFinite(size.columns) ||
      size.columns <= 0 ||
      typeof size.rows !== "number" ||
      !Number.isFinite(size.rows) ||
      size.rows <= 0
    )
      return;
    return { columns: size.columns, rows: size.rows };
  }

  status(id: string, pid: number): string {
    const records = rows(this.blockMethod(id, "program_status").records).filter(
      record => record.app === "pi" && object(record.owner).pid === pid,
    );
    // A blocked dialog or work in progress takes precedence over an old done record.
    return (
      ["blocked", "working", "idle", "done", "error"].find(state =>
        records.some(record => record.state === state),
      ) ?? "unknown"
    );
  }

  snapshot(includeStatus = false) {
    const view = rexJson(["session", "inspect", this.workspaceId, "--json"]);
    if (view.session_id !== this.workspaceId || !Array.isArray(view.windows)) {
      throw new Error("Rex did not return the calling session's layout.");
    }
    const panes: RexPane[] = [];
    const tabs: RexTab[] = [];
    const rectMap = new Map<string, Rect>();
    const layouts: Array<{ workspace_id: string; tab_id: string; area: Rect }> = [];
    for (const window of rows(view.windows)) {
      const tabId = window.window_id;
      if (!isRexId(tabId, "window") || !Array.isArray(window.layers)) {
        throw new Error("Rex returned an unreadable tab layout.");
      }
      tabs.push({
        tab_id: tabId,
        label: str(window.label),
        managed: this.owner(tabId)?.kind === "tab",
      });
      for (const layer of rows(window.layers)) {
        // An unreadable layer is not proof that a tab is empty and safe to close.
        if (!Array.isArray(layer.blocks)) throw new Error("Rex returned an unreadable pane list.");
        if (layer.kind === "tiled") {
          addLayoutRects(layer.layout, rectMap);
          // The tiled layer's geometry is normalized to the window, not pixels.
          layouts.push({
            workspace_id: this.workspaceId,
            tab_id: tabId,
            area: { x: 0, y: 0, width: 1, height: 1 },
          });
        }
        for (const block of rows(layer.blocks)) {
          const id = block.block_id;
          if (!isRexId(id, "block")) throw new Error("Rex returned an unreadable pane ID.");
          const owner = this.owner(id);
          const terminal = block.creator_name === TERMINAL;
          let agentStatus: string | undefined;
          let cwd = "";
          if (
            terminal &&
            (owner?.kind === "worker" || (includeStatus && owner?.kind === "command"))
          ) {
            agentStatus = "unknown";
            if (includeStatus) {
              try {
                const program = this.process(id);
                cwd = program.cwd;
                if (program.exited) agentStatus = "stopped";
                else if (program.pid)
                  agentStatus = owner.kind === "worker" ? this.status(id, program.pid) : "working";
              } catch {
                /* the worker may have closed while fetching its status */
              }
            }
          }
          panes.push({
            pane_id: id,
            tab_id: tabId,
            workspace_id: this.workspaceId,
            label: str(block.label) || (owner?.kind === "worker" ? owner.picodeId : ""),
            terminal_id: terminal ? id : undefined,
            agent_status: agentStatus,
            owner,
            cwd,
          });
        }
      }
    }
    const current = panes.find(pane => pane.pane_id === this.paneId);
    if (!current)
      throw new Error(
        "The calling Rex pane moved out of its original session. Restart Picode to manage its new session.",
      );
    return { current, panes, tabs, rectMap, layouts };
  }

  renameSelf(label: string) {
    this.snapshot();
    rexCommand(this.args(["block", "rename", this.paneId, label]));
  }

  /** Rename another worker's pane. Same guards as other mutations: a worker-owned
   * terminal in this session, outside protected tabs, and never the caller's own pane. */
  renameWorkerPane(id: string, label: string) {
    const { panes, tabs } = this.snapshot();
    const pane = panes.find(candidate => candidate.pane_id === id);
    const tab = tabs.find(candidate => candidate.tab_id === pane?.tab_id);
    if (
      !pane?.terminal_id ||
      pane.owner?.kind !== "worker" ||
      !tab ||
      isProtectedTabLabel(tab.label) ||
      id === this.paneId
    ) {
      throw new Error("Pane is not a Picode worker pane in an accessible tab of this Rex session.");
    }
    rexCommand(this.args(["block", "rename", id, label]));
  }

  createTab(label: string, cwd: string, focus: boolean) {
    this.snapshot();
    // A stopped placeholder, not a live shell that cleanup could accidentally kill.
    const result = rexJson([
      ...this.args([
        "window",
        "new",
        label || "workers",
        "-c",
        cwd,
        `--focus=${focus}`,
        "--keep-open",
        "--shell=none",
        "--json",
      ]),
      "--",
      "true",
    ]);
    const paneId: unknown = Array.isArray(result.block_ids) ? result.block_ids[0] : undefined;
    if (!isRexId(paneId, "block") || !isRexId(result.window_id, "window")) {
      throw new Error("Rex did not return the created tab and root pane IDs.");
    }
    this.remember(paneId, { kind: "root" });
    this.remember(result.window_id, { kind: "tab" });
    return { ok: true, tab_id: result.window_id, root_pane_id: paneId, label: label || "workers" };
  }

  split(
    anchor: string,
    direction: "right" | "down",
    cwd: string,
    focus: boolean,
    command: string[],
    owner: Owner,
    /** Initial pane label for non-worker panes (workers are labelled by id). */
    label?: string,
  ) {
    const snapshot = this.snapshot();
    const pane = snapshot.panes.find(candidate => candidate.pane_id === anchor);
    const tab = snapshot.tabs.find(candidate => candidate.tab_id === pane?.tab_id);
    if (
      !pane ||
      !pane.terminal_id ||
      !tab ||
      isProtectedTabLabel(tab.label) ||
      (anchor !== this.paneId && (!pane.owner || !["worker", "root"].includes(pane.owner.kind)))
    ) {
      throw new Error("The split target is not an available Picode pane in this Rex session.");
    }
    const result = rexJson([
      ...this.args([
        "split",
        "-b",
        anchor,
        "--split",
        direction === "down" ? "below" : "right",
        "-c",
        cwd,
        `--focus=${focus}`,
        "--keep-open",
        "--shell=none",
        "--env",
        "PATH",
        "--json",
        ...(owner.kind === "worker"
          ? [
              "--env",
              "PICODE_RUNTIME=rex",
              ...["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"]
                .filter(key => process.env[key])
                .flatMap(key => ["--env", key]),
            ]
          : []),
        "--label",
        owner.kind === "worker" ? owner.picodeId : (label ?? "picode-run"),
      ]),
      "--",
      ...command,
    ]);
    const id: unknown = Array.isArray(result.block_ids) ? result.block_ids[0] : undefined;
    if (!isRexId(id, "block")) throw new Error("Rex did not return the created pane ID.");
    this.remember(id, owner);
    // The placeholder served as an anchor. Give the new worker the whole tab.
    // Keep ownership of any placeholder we cannot close (safe for a later cleanup).
    if (pane.owner?.kind === "root") {
      try {
        this.closeOwnedPane(anchor);
      } catch {
        /* worker still launched successfully */
      }
    }
    return id;
  }

  /** closeOwnedPane and closeOwnedTab re-check membership, ownership, and the
   * current tab label at mutation time, even after a successful dry run. */
  closeOwnedPane(id: string, force = false) {
    const snap = this.snapshot();
    const pane = snap.panes.find(candidate => candidate.pane_id === id);
    if (!pane) throw new Error("Pane is outside the current Rex session.");
    const tab = snap.tabs.find(candidate => candidate.tab_id === pane.tab_id);
    this.assertPaneClosable(pane, tab, force);
    rexCommand(this.args(["block", "close", id]));
    this.forget(id);
  }

  assertPaneClosable(pane: RexPane, tab: RexTab | undefined, force: boolean) {
    if (!tab) throw new Error("Pane's tab is missing from the current Rex session.");
    if (isProtectedTabLabel(tab.label)) throw new Error("Pane is in a protected Rex tab.");
    if (pane.pane_id === this.paneId) throw new Error("Pane is the coordinator's current pane.");
    if (!pane.owner) throw new Error("Pane is unmanaged by Picode.");
    if (!pane.terminal_id) throw new Error("Pane is a non-terminal Rex block.");

    const program = this.process(pane.pane_id);
    if (program.exited && program.pid === null) return;
    if (!program.pid) throw new Error("Rex has no process ID or recorded exit for the pane.");
    if (pane.owner.kind !== "worker") throw new Error("Pane's process must exit before cleanup.");
    if (!force) {
      throw new Error(
        "The Pi process is still running. Use force=true for idle, done, or errored workers.",
      );
    }
    if (program.foregroundPid !== program.pid) {
      throw new Error("Rex could not verify Pi as the foreground process.");
    }
    const status = this.status(pane.pane_id, program.pid);
    if (!["idle", "done", "error"].includes(status)) {
      throw new Error(`Pi reports ${status}. Force cleanup requires idle, done, or error.`);
    }
  }

  closeOwnedTab(id: string, force: boolean) {
    const snap = this.snapshot();
    const tab = snap.tabs.find(candidate => candidate.tab_id === id);
    if (!tab) {
      throw new Error("Tab is already closed or not in this Rex session. Nothing to close.");
    }
    if (snap.current.tab_id === id) throw new Error("Refusing to close the coordinator's tab.");
    if (isProtectedTabLabel(tab.label)) throw new Error("Refusing to close a protected tab.");
    if (!tab.managed) throw new Error("Refusing to close a tab that Picode does not own.");
    const panes = snap.panes.filter(pane => pane.tab_id === id);
    for (const pane of panes) this.assertPaneClosable(pane, tab, force);
    rexCommand(this.args(["window", "close", id]));
    for (const pane of panes) this.forget(pane.pane_id);
    this.forget(id);
    return { ok: true, tab_id: id, closed: true };
  }

  read(id: string, lines: number, source = "recent-unwrapped", format = "text") {
    const { panes, tabs } = this.snapshot();
    const pane = panes.find(candidate => candidate.pane_id === id);
    const tab = tabs.find(candidate => candidate.tab_id === pane?.tab_id);
    if (
      !pane?.terminal_id ||
      !pane.owner ||
      !tab ||
      isProtectedTabLabel(tab.label) ||
      id === this.paneId
    ) {
      throw new Error(
        "Rex pane is not a Picode-owned terminal in an accessible tab of the current session.",
      );
    }
    const rexFormat = format === "ansi" ? "vt" : "text";
    const output =
      source === "visible" || source === "detection"
        ? terminalLines(
            str(
              this.blockMethod(id, "format", {
                area: { from: { tag: "active", x: 0, y: 0 } },
                trim: true,
                max_bytes: 512 * 1024,
                format: rexFormat,
              }).content,
            ),
          )
        : this.recentLines(id, lines, source === "recent-unwrapped", rexFormat);
    return output.slice(-lines).join("\n");
  }

  private recentLines(id: string, lines: number, unwrap: boolean, format: "text" | "vt") {
    const prefixBytes = 4 * 1024;
    try {
      const formatted = this.blockMethod(id, "format", {
        format,
        trim: true,
        unwrap,
        max_bytes: prefixBytes,
      });
      if (formatted.id === undefined && typeof formatted.content === "string") {
        return terminalLines(formatted.content);
      }
      if (typeof formatted.id === "number" && typeof formatted.total === "number") {
        const offset = Math.max(0, formatted.total - Math.max(prefixBytes, lines * 128));
        const tail = this.blockMethod(id, "blob_read", {
          id: formatted.id,
          offset,
          max_bytes: 512 * 1024,
        });
        if (tail.eof === true && typeof tail.data === "string") {
          const rows = terminalLines(tail.data);
          // An arbitrary byte offset can land mid-line or mid-character.
          if (offset === 0 || rows.length > lines) return rows;
        }
      }
    } catch {
      // Older Rex versions or an expired blob can still serve a full capture.
    }
    // Very long lines can leave too few complete rows in the byte window.
    return terminalLines(
      execFileSync(
        "rex",
        [
          ...CLI_ARGS,
          ...this.args([
            "capture",
            "-b",
            id,
            "--trim",
            `--format=${format}`,
            ...(unwrap ? ["--unwrap"] : []),
          ]),
        ],
        {
          encoding: "utf8",
          timeout: 8_000,
          maxBuffer: 80 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        },
      ),
    );
  }

  waitForExit(id: string, timeoutMs: number, signal?: AbortSignal) {
    return new Promise<{ exitCode: number | null; timedOut: boolean }>((resolve, reject) => {
      execFile(
        "rex",
        [...CLI_ARGS, ...this.args(["wait", id, "--for", `${timeoutMs}ms`, "--json"])],
        {
          encoding: "utf8",
          timeout: timeoutMs + 8_000,
          signal,
        },
        (error, stdout, stderr) => {
          if (stdout.trim()) {
            try {
              const code = object(JSON.parse(stdout)).exit_code;
              if (typeof code === "number") {
                resolve({ exitCode: code, timedOut: false });
                return;
              }
            } catch {
              /* report the wait failure below */
            }
          }
          if (error && stderr.includes("wait timed out")) {
            resolve({ exitCode: null, timedOut: true });
          } else {
            reject(error ?? new Error("Rex wait returned no process exit code."));
          }
        },
      );
    });
  }

  startupCleanup() {
    const { panes } = this.snapshot();
    for (const pane of panes) {
      if (!pane.owner || pane.owner.kind === "root") continue;
      try {
        if (this.process(pane.pane_id).exited) this.closeOwnedPane(pane.pane_id);
      } catch {
        /* protected or already gone */
      }
    }
  }

  get trackedPaneCount() {
    return this.tracked.size;
  }

  /** The event stream can lose its connection. Reconcile on reconnect so a
   * missed close or exit doesn't leave a dead worker counted indefinitely. */
  watch(onDeath: (message: string) => void) {
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let retryMs = 1_000;
    const notify = (id: string, exited: boolean) => {
      const label = this.tracked.get(id);
      if (!label) return;
      this.tracked.delete(id);
      onDeath(`[picode-system] Pane ${id} (${label}) ${exited ? "process exited" : "was closed"}.`);
    };
    try {
      for (const pane of this.snapshot().panes) {
        if (pane.owner?.kind === "worker" && pane.terminal_id) {
          try {
            if (!this.process(pane.pane_id).exited)
              this.tracked.set(pane.pane_id, pane.owner.picodeId);
          } catch {
            /* pane is no longer accessible */
          }
        }
      }
    } catch {
      /* first connect will retry */
    }
    const connect = () => {
      if (stopped) return;
      child = spawn("rex", [...CLI_ARGS, "events", "-s", this.workspaceId, "--json"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const stream = createInterface({ input: child.stdout! });
      stream.on("line", line => {
        retryMs = 1_000;
        try {
          const change = rexPaneDeath(JSON.parse(line), this.workspaceId);
          if (change) {
            notify(change.id, change.exited);
            if (!change.exited) this.forget(change.id);
          }
        } catch {
          /* ignore unknown event payloads */
        }
      });
      child.on("error", () => {
        /* followed by close; retry there */
      });
      child.once("close", () => {
        stream.close();
        if (stopped) return;
        timer = setTimeout(() => {
          connect();
          try {
            const { panes } = this.snapshot();
            for (const id of this.tracked.keys()) {
              if (!panes.some(pane => pane.pane_id === id)) notify(id, false);
              else {
                try {
                  if (this.process(id).exited) notify(id, true);
                } catch {
                  /* a later event can resolve an individual failed lookup */
                }
              }
            }
          } catch {
            /* a failed snapshot does not mean the panes are gone */
          }
        }, retryMs);
        timer.unref();
        retryMs = Math.min(retryMs * 2, 30_000);
      });
    };
    connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      child?.kill();
      this.tracked.clear();
    };
  }
}

/** Decode both layers of Rex's session-scoped NDJSON wire format. */
export function rexPaneDeath(value: unknown, sessionId: string) {
  const envelope = object(value);
  const scope = object(envelope.payload);
  if (envelope.type !== "session_event" || scope.session_id !== sessionId) return;
  const event = object(scope.event);
  const data = object(event.payload);
  if (!isRexId(data.block_id, "block")) return;
  if (event.type === "block_closed") return { id: data.block_id, exited: false };
  if (
    event.type === "block_event" &&
    data.creator_name === TERMINAL &&
    data.name === "child_exited"
  ) {
    return { id: data.block_id, exited: true };
  }
}

const runtimes = new WeakMap<ExtensionAPI, RexRuntime>();
export function setRexRuntime(pi: ExtensionAPI, runtime?: RexRuntime) {
  if (runtime) runtimes.set(pi, runtime);
  else runtimes.delete(pi);
}
export function getRexRuntime(pi: ExtensionAPI) {
  return runtimes.get(pi);
}

/** Rex can report idle before Picode's inbox is registered. Conversely an
 * immediate dispatch can make a newly registered worker busy. Check that the
 * actual Pi process (not a previous worker with the same ID) joined Picode. */
export async function waitForRexWorker(
  runtime: RexRuntime,
  paneId: string,
  store: PicodeStore,
  id: string,
  signal?: AbortSignal,
) {
  const end = Date.now() + 30_000;
  do {
    try {
      const program = runtime.process(paneId);
      if (program.exited)
        return "Pi exited before registering with Picode. Check picode_pane_read for startup output.";
      if (program.pid) {
        const state = await store.adapter.loadPicodeState(id);
        if (state?.status === "running" && state.pid === program.pid) return;
        if (runtime.status(paneId, program.pid) === "blocked") {
          return "Pi is blocked before registering with Picode. Check picode_pane_read before dispatching.";
        }
      }
    } catch {
      /* Rex or the worker may still be connecting */
    }
    await delay(350, undefined, { signal });
  } while (Date.now() < end);
  return "Pi did not register with Picode within 30s. Inspect with picode_pane_read before dispatching.";
}
