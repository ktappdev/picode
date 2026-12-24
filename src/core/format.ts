import type { Barrier, Obligation, OwedReply, PicodeSummary } from "./types";

/** One picode per line — shared by picode_list and /picode-list. Coordination
 *  counts appear only when non-zero, so idle threads stay one short line.
 *  A trailing `[ghost]` tag marks terminal state + stale heartbeat — a record
 *  whose process is gone and whose `state` will never advance again without
 *  an explicit revive. Don't route to ghosts; reap them with picode_purge. */
export function formatThreadLine(t: PicodeSummary): string {
  const load = [
    t.obligations ? `obligations=${t.obligations}` : "",
    t.owed ? `owed=${t.owed}` : "",
    t.barriers ? `barriers=${t.barriers}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const ghost = t.ghost ? "  [ghost]" : "";
  return `${t.id.padEnd(16)} [${t.state}]  ${t.status}  role=${t.role ?? "-"}  parent=${t.parent ?? "-"}${load ? `  ${load}` : ""}  lastSeen=${t.lastSeen}${ghost}`;
}

/** Status-section list: indented bullets, or " none" inline when empty. */
function itemize<T>(items: T[], render: (item: T) => string): string {
  return items.length ? "\n" + items.map(i => `  - ${render(i)}`).join("\n") : " none";
}

export function obligationLines(obligations: Obligation[]): string {
  return itemize(
    obligations,
    o =>
      `request to ${o.to} #${o.id} "${o.summary}"${o.deadline ? ` (deadline ${o.deadline})` : ""}`,
  );
}

export function barrierLines(barriers: Barrier[]): string {
  return itemize(
    barriers,
    b =>
      `${b.id} (${b.mode}) pending: ${b.pending.join(", ")}${b.deadline ? ` (deadline ${b.deadline})` : ""}`,
  );
}

/** The request text under its owed line, when the summary doesn't hold it all. */
function fullBody(o: OwedReply): string {
  return o.body && o.body !== o.summary ? `\n      ${o.body.replaceAll("\n", "\n      ")}` : "";
}

export function owedLines(owed: OwedReply[]): string {
  return itemize(
    owed,
    o =>
      `you owe a reply to ${o.from} for their request #${o.id} "${o.summary}" — reply with re="${o.id}"${fullBody(o)}`,
  );
}
