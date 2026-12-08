export type RuntimeKind = "rex" | "none";

/** The selector is deliberately pure: no sockets or timers are opened while Pi
 *  loads extensions (including print mode and resource discovery). */
export function detectRuntime(env: NodeJS.ProcessEnv = process.env): RuntimeKind {
  const choice = env.PICODE_RUNTIME || "auto";
  if (choice === "herdr") {
    throw new Error(
      "PICODE_RUNTIME=herdr is no longer supported; migrate to Rex and unset PICODE_RUNTIME or set it to rex.",
    );
  }
  if (choice !== "auto" && choice !== "rex") {
    throw new Error(`Invalid PICODE_RUNTIME=${JSON.stringify(choice)}; use auto or rex.`);
  }
  const rex = !!env.REX_BLOCK;
  if (choice === "rex" && !rex) throw new Error("PICODE_RUNTIME=rex needs REX_BLOCK.");
  return rex ? "rex" : "none";
}
