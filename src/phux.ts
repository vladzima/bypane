import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { isAbsolute } from "node:path"
import type { BypaneConfig } from "./config.ts"
import type { SurfaceOrigin } from "./types.ts"

const recordKey = /^[a-z0-9]{26}$/

export function isPhuxPane(): boolean {
  // Never fall through to an enclosing mux when the phux route is broken.
  return Boolean(process.env.PHUX_TERMINAL_ID)
}

function localRoute() {
  const { PHUX_SOCKET: socket, PHUX_TERMINAL_ID: id } = process.env
  if (!socket || !isAbsolute(socket) || !id || !/^@?[1-9][0-9]*$/.test(id)) {
    throw new Error("Missing or invalid phux pane/socket environment")
  }
  return { socket: realpathSync(socket), paneId: id.startsWith("@") ? id : `@${id}` }
}

function phux(socket: string, args: string[], input?: string): string {
  return execFileSync("phux", ["--socket", socket, ...args], {
    encoding: "utf8", timeout: 3000, input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  })
}

interface Pane {
  resource?: string
  kind?: string
  lifecycle?: string
  session?: string
  process?: { child?: { pid?: number; start_ms?: number } }
}

function show(socket: string, target: string) {
  const pane = JSON.parse(phux(socket, ["resource", "show", "--json", target])) as Pane
  if (pane.kind !== "terminal" || pane.lifecycle !== "running" || !pane.session) {
    throw new Error("Not a running phux pane in a session")
  }
  const child = pane.process?.child
  const instance = child && Number.isSafeInteger(child.pid) && Number.isSafeInteger(child.start_ms)
    ? `${child.pid}:${child.start_ms}` : undefined
  return { paneId: pane.resource, session: pane.session, instance }
}

function identify() {
  const { socket, paneId } = localRoute()
  const pane = show(socket, paneId)
  if (pane.paneId !== paneId) throw new Error("phux returned a different pane")
  const listing = JSON.parse(phux(socket, ["ls", "--json"])) as {
    sessions?: { name?: string; key?: string }[]
    resources?: { id?: string; key?: string }[]
  }
  const sessionKey = listing.sessions?.find((s) => s.name === pane.session)?.key
  const paneKey = listing.resources?.find((r) => r.id === paneId)?.key
  if (!sessionKey || !recordKey.test(sessionKey) || !paneKey || !recordKey.test(paneKey)) {
    throw new Error("phux did not report stable session and pane keys")
  }
  return { socket, paneId, sessionKey, paneKey, instance: pane.instance }
}

export function phuxSessionKey(): string {
  const { socket, sessionKey } = identify()
  // Each phux session has one split tree. Names and numeric IDs can be reused.
  return `phux-${createHash("sha256").update(socket).update("\0").update(sessionKey).digest("hex").slice(0, 20)}`
}

export function phuxOrigin(label?: string): SurfaceOrigin {
  try {
    const { socket, paneId, paneKey, instance } = identify()
    return { mux: "phux", paneId, phux: instance ? { socket, paneKey, instance } : undefined, label, cwd: process.cwd() }
  } catch {
    return { mux: "phux", label, cwd: process.cwd() }
  }
}

export function dockPhux(cfg: BypaneConfig, launch: { cmd: string; args: string[] }): void {
  if (cfg.splitDirection !== "right" && cfg.splitDirection !== "below") {
    throw new Error("phux auto-dock supports right or below; change the layout with bypane setup")
  }
  const { socket, paneKey, paneId } = identify()
  // phux takes the origin's share and runs argv directly, without a shell.
  const spawned = JSON.parse(phux(socket, [
    "spawn", "--json", "--target", `^${paneKey}`, "--parent", paneId,
    "--split", cfg.splitDirection === "right" ? "vertical" : "horizontal",
    "--ratio", ((100 - cfg.splitRatio) / 100).toFixed(2),
    "--cwd", process.cwd(), "--", launch.cmd, ...launch.args,
  ])) as { terminal_id?: number }
  if (typeof spawned.terminal_id === "number" && Number.isSafeInteger(spawned.terminal_id) && spawned.terminal_id > 0) {
    try {
      phux(socket, ["rename", "--json", `@${spawned.terminal_id}`, "bypane"])
    } catch {
      // The companion still runs if a server refuses display metadata.
    }
  }
}

export function pasteToPhux(origin: SurfaceOrigin, text: string): void {
  const { socket } = localRoute()
  const captured = origin.phux
  if (!captured || !recordKey.test(captured.paneKey) || socket !== captured.socket) {
    throw new Error("No matching phux origin on this companion's server")
  }
  const target = `^${captured.paneKey}`
  if (!origin.paneId || !/^@[1-9][0-9]*$/.test(origin.paneId) ||
      !captured.instance || show(socket, origin.paneId).instance !== captured.instance) {
    throw new Error("The phux origin has restarted; present the item again before sending feedback")
  }
  // If DEC 2004 is off, phux sends raw bytes. No newlines or control characters
  // may reach a shell or composer, even without bracketed paste.
  const payload = text.trimEnd().replace(/\r\n|[\r\n\u2028\u2029]/g, " · ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
  if (!payload.trim()) throw new Error("No feedback text to paste")
  phux(socket, ["paste", "--untrusted", "--json", target], payload)
}
