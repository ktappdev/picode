export type RuntimeKind = "herdr" | "rex" | "none";

/** The selector is deliberately pure: no sockets or timers are opened while Pi
 *  loads extensions (including print mode and resource discovery). */
export function detectRuntime(env: NodeJS.ProcessEnv = process.env): RuntimeKind {
  const choice = env.PICODE_RUNTIME || "auto";
  if (choice !== "auto" && choice !== "herdr" && choice !== "rex") {
    throw new Error(`Invalid PICODE_RUNTIME=${JSON.stringify(choice)}; use auto, herdr, or rex.`);
  }
  const herdr = env.HERDR_ENV === "1" && !!env.HERDR_PANE_ID;
  if (choice === "herdr" && !herdr) {
    throw new Error("PICODE_RUNTIME=herdr needs HERDR_ENV=1 and HERDR_PANE_ID.");
  }
  const rex = !!env.REX_BLOCK;
  if (choice === "rex" && !rex) throw new Error("PICODE_RUNTIME=rex needs REX_BLOCK.");
  if (choice !== "auto") return choice;
  if (herdr && rex)
    throw new Error(
      "Both Herdr and Rex identities are present; set PICODE_RUNTIME=herdr or rex explicitly.",
    );
  return herdr ? "herdr" : rex ? "rex" : "none";
}
