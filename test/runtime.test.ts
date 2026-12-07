import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectRuntime } from "../src/runtime/detect";
import { rexPaneDeath } from "../src/runtime/rex";

// No real runtime environment is consulted in these tests. In particular,
// never open the inherited Herdr daemon socket from a developer pane.
const clear = () => ({
  HERDR_ENV: "",
  HERDR_PANE_ID: "",
  HERDR_WORKSPACE_ID: "",
  HERDR_SOCKET_PATH: "",
  PICODE_RUNTIME: "",
  REX_BLOCK: "",
  TUIOS_SOCKET: "",
  TUIOS_SESSION: "",
  TUIOS_PANE_ID: "",
});

describe("multiplexer selection", () => {
  it("leaves a standalone Pi session unmanaged", () =>
    assert.equal(detectRuntime(clear()), "none"));
  it("preserves Herdr auto-detection", () =>
    assert.equal(detectRuntime({ ...clear(), HERDR_ENV: "1", HERDR_PANE_ID: "w:p" }), "herdr"));
  it("honours an explicit Herdr selection", () =>
    assert.equal(
      detectRuntime({ ...clear(), PICODE_RUNTIME: "herdr", HERDR_ENV: "1", HERDR_PANE_ID: "w:p" }),
      "herdr",
    ));
  it("rejects an explicit Herdr selection with no pane identity", () =>
    assert.throws(() => detectRuntime({ ...clear(), PICODE_RUNTIME: "herdr" }), /needs HERDR_ENV/));
  it("auto-selects Rex inside a Rex block", () =>
    assert.equal(detectRuntime({ ...clear(), REX_BLOCK: "block:id" }), "rex"));
  it("refuses to guess when both terminal identities are present", () =>
    assert.throws(
      () =>
        detectRuntime({ ...clear(), HERDR_ENV: "1", HERDR_PANE_ID: "w:p", REX_BLOCK: "block:id" }),
      /Both Herdr and Rex/,
    ));
  it("lets explicit Rex selection resolve inherited Herdr identity", () =>
    assert.equal(
      detectRuntime({
        ...clear(),
        PICODE_RUNTIME: "rex",
        HERDR_ENV: "1",
        HERDR_PANE_ID: "w:p",
        REX_BLOCK: "block:id",
      }),
      "rex",
    ));
  // TUIOS is no longer a runtime. Its identity variables must not select
  // anything, and a stale PICODE_RUNTIME=tuios must fail loudly rather than
  // silently falling back to Herdr control calls against a foreign socket.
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
