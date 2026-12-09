import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectRuntime } from "../src/runtime/detect";
import { rexPaneDeath, type RexPane, type RexRuntime } from "../src/runtime/rex";
import { getSplitTarget, rexWorkerTarget, type SnapshotData } from "../src/tools/spawn";

// No real runtime environment is consulted in these tests. `REX_BLOCK` is
// deliberately cleared: an inherited block id from the developer's own Rex
// pane would otherwise make every "unmanaged" case select Rex.
const clear = () => ({
  PICODE_RUNTIME: "",
  REX_BLOCK: "",
});

describe("runtime selection", () => {
  it("leaves a standalone Pi session unmanaged", () =>
    assert.equal(detectRuntime(clear()), "none"));
  it("auto-selects Rex inside a Rex block", () =>
    assert.equal(detectRuntime({ ...clear(), REX_BLOCK: "block:id" }), "rex"));
  it("honours an explicit Rex selection", () =>
    assert.equal(
      detectRuntime({ ...clear(), PICODE_RUNTIME: "rex", REX_BLOCK: "block:id" }),
      "rex",
    ));
  it("rejects an explicit Rex selection with no block identity", () =>
    assert.throws(() => detectRuntime({ ...clear(), PICODE_RUNTIME: "rex" }), /needs REX_BLOCK/));

  // Herdr coordinator support is retired: the selector must fail loudly rather
  // than silently fall back to an unmanaged session the coordinator gate would
  // then refuse with a misleading "not in Rex" message.
  it("rejects the retired Herdr selection", () =>
    assert.throws(
      () => detectRuntime({ ...clear(), PICODE_RUNTIME: "herdr" }),
      /no longer supported.*migrate to Rex/,
    ));
  it("does not select Herdr from inherited Herdr identity", () =>
    assert.equal(
      detectRuntime({ ...clear(), HERDR_ENV: "1", HERDR_PANE_ID: "w:p", REX_BLOCK: "" }),
      "none",
    ));

  // TUIOS is no longer a runtime. Its identity variables must not select
  // anything, and a stale PICODE_RUNTIME=tuios must fail loudly rather than
  // silently falling back to an unmanaged session.
  it("ignores TUIOS identity variables", () =>
    assert.equal(
      detectRuntime({
        ...clear(),
        TUIOS_SOCKET: "/tmp/tuios",
        TUIOS_SESSION: "work",
        TUIOS_PANE_ID: "pane",
      }),
      "none",
    ));
  it("rejects a removed TUIOS selection", () =>
    assert.throws(
      () => detectRuntime({ ...clear(), PICODE_RUNTIME: "tuios", TUIOS_SOCKET: "/tmp/tuios" }),
      /Invalid PICODE_RUNTIME/,
    ));
});

describe("Rex adaptive splits", () => {
  const snapshot: SnapshotData = {
    panes: [{ pane_id: "coordinator", workspace_id: "session", tab_id: "tab" }],
    layouts: [{ workspace_id: "session", tab_id: "tab", area: { width: 1, height: 1 } }],
    tabs: [],
    rectMap: new Map([["coordinator", { x: 0, y: 0, width: 1, height: 1 }]]),
  };
  const select = (columns: number, rows: number) =>
    getSplitTarget("coordinator", "session", "builder", "tab", snapshot, () => ({ columns, rows }));

  it("splits a wide terminal to the right despite square normalized geometry", () =>
    assert.equal(select(142, 55)?.direction, "right"));
  const runtime = {
    paneId: "coordinator",
    workspaceId: "session",
    paneSize: () => ({ columns: 142, rows: 55 }),
    process: (id: string) => ({
      pid: id === "working" ? 1 : 2,
      foregroundPid: null,
      cwd: "",
      exited: false,
    }),
    status: (_id: string, pid: number) => (pid === 1 ? "working" : "idle"),
  };
  const current = {
    pane_id: "coordinator",
    tab_id: "tab",
    workspace_id: "session",
    label: "coordinator",
    terminal_id: "coordinator",
    cwd: "",
  };
  const rexSnapshot: ReturnType<RexRuntime["snapshot"]> = {
    current,
    panes: [current],
    layouts: [
      { workspace_id: "session", tab_id: "tab", area: { x: 0, y: 0, width: 1, height: 1 } },
    ],
    tabs: [],
    rectMap: snapshot.rectMap,
  };

  it("selects the real Rex terminal size for the spawned worker", () => {
    assert.equal(rexWorkerTarget(runtime, rexSnapshot, "builder", "tab")?.direction, "right");
  });

  it("prefers an idle Rex worker even when the layout snapshot has no live statuses", () => {
    const workers = ["working", "idle"].map((id): RexPane => ({
      ...current,
      pane_id: id,
      terminal_id: id,
      label: "builder",
      agent_status: "unknown",
      owner: { kind: "worker", picodeId: id },
    }));
    const withWorkers = {
      ...rexSnapshot,
      panes: [current, ...workers],
      rectMap: new Map([
        ["coordinator", { x: 0, y: 0, width: 0.5, height: 1 }],
        ["working", { x: 0.5, y: 0, width: 0.5, height: 0.5 }],
        ["idle", { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }],
      ]),
    };
    assert.equal(rexWorkerTarget(runtime, withWorkers, "builder", "tab")?.paneId, "idle");
  });
  it("splits a tall terminal downward", () => assert.equal(select(40, 80)?.direction, "down"));
  it("falls back to normalized geometry when terminal dimensions are unavailable", () =>
    assert.equal(
      getSplitTarget("coordinator", "session", "builder", "tab", snapshot, () => undefined)
        ?.direction,
      "down",
    ));
});

const sessionId = "session:024ca747-8b96-4fe4-93bf-878459276482";
const blockId = "block:b10df360-8cf2-4782-ba68-759a7e1cf14d";
const exitEvent = {
  type: "session_event",
  payload: {
    session_id: sessionId,
    event: {
      type: "block_event",
      payload: {
        block_id: blockId,
        creator_name: "com.superlogical.terminal",
        name: "child_exited",
        payload: { exit_code: 7 },
      },
    },
  },
};

describe("Rex pane events", () => {
  it("recognizes a child exit inside its session event", () =>
    assert.deepEqual(rexPaneDeath(exitEvent, sessionId), { id: blockId, exited: true }));
  it("ignores other Rex sessions' events", () =>
    assert.equal(rexPaneDeath(exitEvent, "session:other"), undefined));
  it("recognizes a closed block", () =>
    assert.deepEqual(
      rexPaneDeath(
        {
          type: "session_event",
          payload: {
            session_id: sessionId,
            event: { type: "block_closed", payload: { block_id: blockId } },
          },
        },
        sessionId,
      ),
      { id: blockId, exited: false },
    ));
});
