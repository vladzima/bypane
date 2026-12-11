import { execFileSync, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { loadConfig } from "./config.ts"
import { dockPhux, isPhuxPane, pasteToPhux, phuxOrigin, phuxSessionKey } from "./phux.ts"
import type { SurfaceOrigin } from "./types.ts"

export interface RexIdentity {
  sessionId?: string
  windowId?: string
  blockId?: string
}

export interface HerdrIdentity {
  workspaceId?: string
  tabId?: string
  paneId?: string
}

let cachedRex: RexIdentity | null | undefined

export function detectHerdrIdentity(): HerdrIdentity | null {
  if (process.env.HERDR_ENV !== "1" && !process.env.HERDR_PANE_ID) {
    return null
  }
  const workspaceId = process.env.HERDR_WORKSPACE_ID || undefined
  const tabId = process.env.HERDR_TAB_ID || undefined
  const paneId = process.env.HERDR_PANE_ID || undefined
  if (paneId || tabId) {
    return { workspaceId, tabId, paneId }
  }
  try {
    const out = execFileSync("herdr", ["pane", "current", "--current"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const parsed = JSON.parse(out) as {
      result?: { pane?: { workspace_id?: string; tab_id?: string; pane_id?: string } }
    }
    const p = parsed.result?.pane
    if (p?.pane_id || p?.tab_id) {
      return { workspaceId: p.workspace_id, tabId: p.tab_id, paneId: p.pane_id }
    }
  } catch {
    // Ignore if herdr server is unreachable.
  }
  return null
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

export function detectRexIdentity(): RexIdentity | null {
  if (!process.env.REX_BLOCK && !process.env.REX_SERVER) {
    return null
  }
  if (cachedRex !== undefined) return cachedRex
  try {
    const out = execFileSync("rex", ["whoami", "--json"], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    })
    const parsed = JSON.parse(out) as {
      session_id?: string
      window_id?: string
      block_id?: string
    }
    cachedRex = {
      sessionId: parsed.session_id,
      windowId: parsed.window_id,
      blockId: parsed.block_id ?? process.env.REX_BLOCK,
    }
    return cachedRex
  } catch {
    cachedRex = process.env.REX_BLOCK ? { blockId: process.env.REX_BLOCK } : null
    return cachedRex
  }
}

export function detectTmuxWindow(): { windowId: string; paneId: string } | null {
  if (!process.env.TMUX) return null
  try {
    const out = execFileSync(
      "tmux",
      ["display-message", "-p", "#{session_id}:#{window_id}|#{pane_id}"],
      {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim()
    const [win, pane] = out.split("|")
    if (win) {
      return { windowId: win, paneId: pane || process.env.TMUX_PANE || "" }
    }
  } catch {
    // Fallback to TMUX_PANE below.
  }
  if (process.env.TMUX_PANE) {
    return { windowId: process.env.TMUX_PANE, paneId: process.env.TMUX_PANE }
  }
  return null
}

export interface GhosttyIdentity {
  windowId?: string
  tabId: string
  terminalId: string
}

export type GhosttyScriptRunner = (script: string, args: string[]) => string

const defaultGhosttyRunner: GhosttyScriptRunner = (script, args) =>
  execFileSync("osascript", ["-", ...args], {
    input: script,
    encoding: "utf8",
    timeout: 4000,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim()

let ghosttyRunner: GhosttyScriptRunner = defaultGhosttyRunner
let cachedGhostty: GhosttyIdentity | null | undefined

/** Test hook: replace the AppleScript runner (pass `null` to restore `osascript`). Clears cached identity. */
export function setGhosttyScriptRunner(runner: GhosttyScriptRunner | null): void {
  ghosttyRunner = runner ?? defaultGhosttyRunner
  cachedGhostty = undefined
}

/**
 * True when running directly inside Ghostty on macOS (not nested in tmux/Herdr/Rex), where
 * Ghostty's AppleScript dictionary (1.3+) can split, focus, and type into terminal surfaces.
 * Set `BYPANE_GHOSTTY=0` to opt out.
 */
export function isGhosttyHost(): boolean {
  if (process.env.BYPANE_GHOSTTY === "0") return false
  if (process.platform !== "darwin" && process.env.BYPANE_GHOSTTY !== "1") return false
  if (process.env.TMUX || process.env.HERDR_ENV === "1" || process.env.HERDR_PANE_ID) return false
  if (process.env.REX_BLOCK || process.env.REX_SERVER) return false
  return process.env.TERM_PROGRAM === "ghostty" || process.env.BYPANE_GHOSTTY === "1"
}

// Note: inside \`tell application "Ghostty"\`, the bare word \`tab\` names Ghostty's tab class, so use a separator variable.
const GHOSTTY_LIST_SCRIPT = `
set sep to character id 9
tell application "Ghostty"
  set out to ""
  repeat with w in windows
    set wid to id of w
    repeat with t in tabs of w
      set tid to id of t
      repeat with term in terminals of t
        set out to out & wid & sep & tid & sep & (id of term) & sep & (name of term) & linefeed
      end repeat
    end repeat
  end repeat
  return out
end tell
`

const GHOSTTY_FOCUSED_SCRIPT = `
set sep to character id 9
tell application "Ghostty"
  set w to front window
  set t to selected tab of w
  return (id of w) & sep & (id of t) & sep & (id of focused terminal of t)
end tell
`

interface GhosttyTerminalRow {
  windowId: string
  tabId: string
  terminalId: string
  name: string
}

function listGhosttyTerminals(): GhosttyTerminalRow[] {
  const out = ghosttyRunner(GHOSTTY_LIST_SCRIPT, [])
  const rows: GhosttyTerminalRow[] = []
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [windowId = "", tabId = "", terminalId = "", ...rest] = line.split("\t")
    if (terminalId) rows.push({ windowId, tabId, terminalId, name: rest.join("\t") })
  }
  return rows
}

/**
 * Finds the controlling tty of this process or its nearest ancestor (MCP servers and agent
 * tool shells usually have none; the agent process that spawned them does).
 */
function findControllingTty(): string | null {
  let pid = process.pid
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    let out: string
    try {
      out = execFileSync("ps", ["-o", "ppid=,tty=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim()
    } catch {
      return null
    }
    const [ppidRaw, tty] = out.split(/\s+/)
    if (tty && tty !== "??" && tty !== "-") return tty.startsWith("/dev/") ? tty : `/dev/${tty}`
    pid = Number(ppidRaw)
    if (!Number.isFinite(pid)) return null
  }
  return null
}

function writeTitle(ttyPath: string, title: string): void {
  writeFileSync(ttyPath, `\x1b]2;${title.replace(/[\x00-\x1f\x7f]/g, "")}\x07`)
}

/**
 * Identifies which Ghostty terminal surface hosts this process: briefly sets a unique OSC 2
 * title on the caller's tty, finds the surface carrying it via AppleScript, then restores the
 * previous title. Falls back to the focused terminal of the front window.
 */
export function detectGhosttyIdentity(): GhosttyIdentity | null {
  if (!isGhosttyHost()) {
    return null
  }
  if (cachedGhostty !== undefined) return cachedGhostty

  const tty = process.env.BYPANE_GHOSTTY_TTY || findControllingTty()
  if (tty) {
    try {
      const before = listGhosttyTerminals()
      const marker = `bypane-probe-${randomBytes(4).toString("hex")}`
      writeTitle(tty, marker)
      let hit: GhosttyTerminalRow | undefined
      try {
        for (let attempt = 0; attempt < 6 && !hit; attempt++) {
          if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
          hit = listGhosttyTerminals().find((r) => r.name === marker)
        }
      } finally {
        const previous = hit ? before.find((r) => r.terminalId === hit?.terminalId)?.name : undefined
        try {
          writeTitle(tty, previous && !previous.startsWith("bypane-probe-") ? previous : "")
        } catch {
          // Title restore is best-effort.
        }
      }
      if (hit) {
        cachedGhostty = { windowId: hit.windowId || undefined, tabId: hit.tabId, terminalId: hit.terminalId }
        return cachedGhostty
      }
    } catch {
      // Fall through to the focused-terminal heuristic.
    }
  }

  try {
    const [windowId = "", tabId = "", terminalId = ""] = ghosttyRunner(GHOSTTY_FOCUSED_SCRIPT, []).split("\t")
    if (terminalId && tabId) {
      // Not cached: focus can move, so a later call may resolve the real caller via the probe.
      return { windowId: windowId || undefined, tabId, terminalId }
    }
  } catch {
    // Ghostty AppleScript unavailable (older Ghostty or Automation permission denied).
  }
  cachedGhostty = null
  return null
}

const GHOSTTY_SPLIT_SCRIPT = `
on run argv
  set originId to item 1 of argv
  set dirName to item 2 of argv
  set cmd to item 3 of argv
  set cwd to item 4 of argv
  set envLine to item 5 of argv
  tell application "Ghostty"
    set origin to terminal id originId
    set cfg to new surface configuration
    set command of cfg to cmd
    set initial working directory of cfg to cwd
    set environment variables of cfg to {envLine}
    if dirName is "left" then
      set newTerm to split origin direction left with configuration cfg
    else if dirName is "down" then
      set newTerm to split origin direction down with configuration cfg
    else if dirName is "up" then
      set newTerm to split origin direction up with configuration cfg
    else
      set newTerm to split origin direction right with configuration cfg
    end if
    -- The new split grabs focus asynchronously; hand it back to the agent pane once it settles.
    delay 0.15
    focus origin
    return id of newTerm
  end tell
end run
`

const GHOSTTY_INPUT_SCRIPT = `
on run argv
  tell application "Ghostty" to input text (item 2 of argv) to terminal id (item 1 of argv)
end run
`

const GHOSTTY_FOCUS_SCRIPT = `
on run argv
  tell application "Ghostty" to focus terminal id (item 1 of argv)
end run
`

function sanitizeKey(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 72)
}

/**
 * Resolves the workspace session key in priority order:
 * 1. explicit `--session` or `BYPANE_SESSION`
 * 2. current phux server and session
 * 3. current Herdr tab (`HERDR_TAB_ID` / `HERDR_PANE_ID`)
 * 4. current Rex window (`rex whoami --json` -> `window_id`)
 * 5. current tmux window (`session_id:window_id`)
 * 6. current Ghostty tab (AppleScript, macOS)
 * 7. stable short hash of `$PWD`
 */
export function resolveSessionKey(explicit?: string, fallbackCwd?: string): string {
  const chosen = explicit || process.env.BYPANE_SESSION
  if (chosen) return sanitizeKey(chosen)
  if (isPhuxPane()) return phuxSessionKey()

  const herdr = detectHerdrIdentity()
  if (herdr?.tabId) return `herdr-${sanitizeKey(herdr.tabId)}`
  if (herdr?.paneId) return `herdr-${sanitizeKey(herdr.paneId)}`

  const rex = detectRexIdentity()
  if (rex?.windowId) return `rex-${sanitizeKey(rex.windowId)}`
  if (rex?.blockId) return `rex-${sanitizeKey(rex.blockId)}`

  const tmux = detectTmuxWindow()
  if (tmux?.windowId) return `tmux-${sanitizeKey(tmux.windowId)}`

  const ghostty = detectGhosttyIdentity()
  if (ghostty?.tabId) return `ghostty-${sanitizeKey(ghostty.tabId)}`

  const cwdHash = createHash("sha256").update(fallbackCwd || process.cwd()).digest("hex").slice(0, 12)
  return `cwd-${cwdHash}`
}

export function detectCallerOrigin(label?: string): SurfaceOrigin {
  if (isPhuxPane()) return phuxOrigin(label)
  const herdr = detectHerdrIdentity()
  if (herdr?.paneId) {
    return {
      mux: "herdr",
      paneId: herdr.paneId,
      label,
      cwd: process.cwd(),
    }
  }
  const rex = detectRexIdentity()
  if (rex?.blockId) {
    return {
      mux: "rex",
      paneId: rex.blockId,
      label,
      cwd: process.cwd(),
    }
  }
  const tmux = detectTmuxWindow()
  if (tmux?.paneId) {
    return {
      mux: "tmux",
      paneId: tmux.paneId,
      label,
      cwd: process.cwd(),
    }
  }
  const ghostty = detectGhosttyIdentity()
  if (ghostty?.terminalId) {
    return {
      mux: "ghostty",
      paneId: ghostty.terminalId,
      label,
      cwd: process.cwd(),
    }
  }
  return {
    mux: "standalone",
    label,
    cwd: process.cwd(),
  }
}

/**
 * Resolves the argv needed to spawn another instance of this same `bypane` program,
 * working both under `node src/cli.ts` and as a `scriptc`-compiled native binary.
 */
function selfLaunchArgs(session: string): { cmd: string; args: string[] } {
  const selfUrl = import.meta.url
  const isTs = selfUrl.endsWith(".ts")
  const isJs = selfUrl.endsWith(".js") || selfUrl.endsWith(".mjs")
  if (isTs || isJs) {
    const cliPath = fileURLToPath(new URL(isTs ? "./cli.ts" : "./cli.js", selfUrl))
    return { cmd: process.execPath, args: [cliPath, "--session", session] }
  }
  return { cmd: process.execPath, args: ["--session", session] }
}

export function canAutoDock(): boolean {
  return Boolean(
    isPhuxPane() ||
      process.env.HERDR_ENV === "1" ||
      process.env.HERDR_PANE_ID ||
      process.env.REX_BLOCK ||
      process.env.REX_SERVER ||
      process.env.TMUX ||
      isGhosttyHost(),
  )
}

/**
 * Auto-splits a companion pane in phux, Herdr, Rex, tmux, or Ghostty without stealing focus from the agent pane.
 */
export function autoDockPane(
  session: string,
): { ok: boolean; via?: "phux" | "herdr" | "rex" | "tmux" | "ghostty"; error?: string } {
  const cfg = loadConfig()
  const launch = selfLaunchArgs(session)

  if (isPhuxPane()) {
    try {
      dockPhux(cfg, launch)
      return { ok: true, via: "phux" }
    } catch (err) {
      return { ok: false, error: `phux spawn failed: ${(err as Error).message}` }
    }
  }

  if (process.env.HERDR_ENV === "1" || process.env.HERDR_PANE_ID) {
    try {
      const direction = cfg.splitDirection === "below" || cfg.splitDirection === "above" ? "down" : "right"
      // Herdr `--ratio` sizes the existing pane; convert bypane's splitRatio (companion %) to the caller's share.
      const callerRatio = Math.max(0.15, Math.min(0.85, (100 - cfg.splitRatio) / 100))
      const targetFlags = process.env.HERDR_PANE_ID
        ? ["--pane", process.env.HERDR_PANE_ID]
        : ["--current"]
      const splitOut = execFileSync(
        "herdr",
        [
          "pane",
          "split",
          ...targetFlags,
          "--direction",
          direction,
          "--ratio",
          callerRatio.toFixed(2),
          "--cwd",
          process.cwd(),
          "--env",
          `BYPANE_SESSION=${session}`,
          "--no-focus",
        ],
        {
          encoding: "utf8",
          timeout: 4000,
          stdio: ["ignore", "pipe", "pipe"],
        },
      )
      const parsed = JSON.parse(splitOut) as {
        result?: { pane?: { pane_id?: string } }
      }
      const newPaneId = parsed.result?.pane?.pane_id
      if (!newPaneId) {
        return { ok: false, error: "herdr pane split did not return a pane_id" }
      }
      try {
        execFileSync("herdr", ["pane", "rename", newPaneId, "bypane"], {
          encoding: "utf8",
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        })
      } catch {
        // Rename is best-effort.
      }
      const execCmd = `exec ${shellQuote(launch.cmd)} ${launch.args.map(shellQuote).join(" ")}`
      execFileSync("herdr", ["pane", "run", newPaneId, execCmd], {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: "herdr" }
    } catch (err) {
      return { ok: false, error: `herdr pane split failed: ${(err as Error).message}` }
    }
  }

  if (process.env.REX_BLOCK || process.env.REX_SERVER) {
    try {
      const rexArgs = [
        "split",
        `--split=${cfg.splitDirection}`,
        `--ratio=${cfg.splitRatio}`,
        "--focus=false",
        "--label=bypane",
        "--shell=none",
      ]
      if (process.env.REX_BLOCK) {
        rexArgs.push("-b", process.env.REX_BLOCK)
      }
      rexArgs.push("--", launch.cmd, ...launch.args)
      execFileSync("rex", rexArgs, {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: "rex" }
    } catch (err) {
      return { ok: false, error: `rex split failed: ${(err as Error).message}` }
    }
  }

  if (process.env.TMUX) {
    try {
      const dirFlag = cfg.splitDirection === "below" || cfg.splitDirection === "above" ? "-v" : "-h"
      const beforeFlag = cfg.splitDirection === "left" || cfg.splitDirection === "above" ? ["-b"] : []
      const cmdArgs = [
        "split-window",
        dirFlag,
        ...beforeFlag,
        "-d",
        "-p",
        String(cfg.splitRatio),
        launch.cmd,
        ...launch.args,
      ]
      execFileSync("tmux", cmdArgs, {
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: "tmux" }
    } catch (err) {
      return { ok: false, error: `tmux split-window failed: ${(err as Error).message}` }
    }
  }

  if (isGhosttyHost()) {
    const ghostty = detectGhosttyIdentity()
    if (!ghostty) {
      return {
        ok: false,
        error:
          "Ghostty AppleScript unavailable (needs Ghostty 1.3+ and Automation permission for your terminal to control Ghostty)",
      }
    }
    try {
      const direction =
        cfg.splitDirection === "below" ? "down" : cfg.splitDirection === "above" ? "up" : cfg.splitDirection
      // Ghostty already runs custom commands as `exec -l <command>`, so pass the bare command line.
      const commandLine = [launch.cmd, ...launch.args].map(shellQuote).join(" ")
      ghosttyRunner(GHOSTTY_SPLIT_SCRIPT, [
        ghostty.terminalId,
        direction,
        commandLine,
        process.cwd(),
        `BYPANE_SESSION=${session}`,
      ])
      return { ok: true, via: "ghostty" }
    } catch (err) {
      return { ok: false, error: `ghostty split failed: ${(err as Error).message}` }
    }
  }

  return { ok: false, error: "Not inside phux, Herdr, Rex, tmux, or Ghostty; start `bypane` in another split." }
}

/**
 * Opens a file or URL on the user's machine (`rex open` on remote Rex hosts, `open`/`xdg-open` locally).
 */
export function openExternally(target: string): { ok: boolean; via: string; error?: string } {
  if (process.env.REX_BLOCK || process.env.REX_SERVER) {
    try {
      const child = spawn("rex", ["open", target], {
        detached: true,
        stdio: "ignore",
      })
      child.unref()
      return { ok: true, via: "rex open" }
    } catch (err) {
      return { ok: false, via: "rex open", error: (err as Error).message }
    }
  }

  const opener =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open"
  const args = process.platform === "win32" ? ["/c", "start", "", target] : [target]
  try {
    const child = spawn(opener, args, {
      detached: true,
      stdio: "ignore",
    })
    child.unref()
    return { ok: true, via: opener }
  } catch (err) {
    return { ok: false, via: opener, error: (err as Error).message }
  }
}

/**
 * Sends feedback text back to the originating pane (without pressing Enter so the user stays in control).
 */
export function sendToOriginPane(
  origin: SurfaceOrigin | undefined,
  text: string,
): { ok: boolean; via: string; error?: string } {
  const mux = origin?.mux
  const paneId = origin?.paneId
  if (origin?.mux === "phux") {
    try {
      pasteToPhux(origin, text)
      return { ok: true, via: "phux paste" }
    } catch (err) {
      return { ok: false, via: "phux paste", error: (err as Error).message }
    }
  }
  // End with a blank line so consecutive push-backs never glue onto the previous line in chat composers.
  const payload = text.endsWith("\n") ? text : `${text}\n\n`

  if (mux === "herdr" && paneId) {
    try {
      // Normalize CRLF -> LF so we never send raw CR (Enter) into raw-mode agent composers.
      const herdrPayload = payload.replace(/\r\n/g, "\n")
      execFileSync("herdr", ["pane", "send-text", paneId, herdrPayload], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: `herdr send (${paneId})` }
    } catch (err) {
      return { ok: false, via: "herdr send", error: (err as Error).message }
    }
  }

  if (mux === "rex" && paneId) {
    try {
      execFileSync("rex", ["send", "-b", paneId, payload], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: `rex send (${paneId.slice(0, 14)}…)` }
    } catch (err) {
      return { ok: false, via: "rex send", error: (err as Error).message }
    }
  }

  if (mux === "tmux" && paneId) {
    try {
      execFileSync("tmux", ["send-keys", "-t", paneId, "-l", payload], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: `tmux send-keys (${paneId})` }
    } catch (err) {
      return { ok: false, via: "tmux send-keys", error: (err as Error).message }
    }
  }

  if (mux === "ghostty" && paneId) {
    try {
      // Normalize CRLF -> LF so we never send raw CR (Enter) into raw-mode agent composers.
      ghosttyRunner(GHOSTTY_INPUT_SCRIPT, [paneId, payload.replace(/\r\n?/g, "\n")])
      return { ok: true, via: "ghostty input text" }
    } catch (err) {
      return { ok: false, via: "ghostty input text", error: (err as Error).message }
    }
  }

  return { ok: false, via: "clipboard", error: "No originating mux pane" }
}

/**
 * Jumps focus back to the originating Herdr/Rex/tmux/Ghostty pane.
 */
export function focusOriginPane(
  origin: SurfaceOrigin | undefined,
): { ok: boolean; via: string; error?: string } {
  if (origin?.mux === "phux") {
    return { ok: false, via: "phux", error: "Use your phux client's pane controls to focus the origin" }
  }
  if (origin?.mux === "herdr" && origin.paneId) {
    try {
      execFileSync("herdr", ["agent", "focus", origin.paneId], {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: "herdr agent focus" }
    } catch {
      // Originating pane may be a plain shell (not a recognized agent); locate via directional neighbor.
    }
    const selfFlags = process.env.HERDR_PANE_ID
      ? ["--pane", process.env.HERDR_PANE_ID]
      : ["--current"]
    for (const dir of ["left", "up", "right", "down"] as const) {
      try {
        const out = execFileSync(
          "herdr",
          ["pane", "neighbor", ...selfFlags, "--direction", dir],
          {
            encoding: "utf8",
            timeout: 1500,
            stdio: ["ignore", "pipe", "ignore"],
          },
        )
        const parsed = JSON.parse(out) as {
          result?: { neighbor?: { neighbor_pane_id?: string | null } }
        }
        if (parsed.result?.neighbor?.neighbor_pane_id === origin.paneId) {
          execFileSync("herdr", ["pane", "focus", ...selfFlags, "--direction", dir], {
            encoding: "utf8",
            timeout: 2000,
            stdio: ["ignore", "pipe", "pipe"],
          })
          return { ok: true, via: `herdr pane focus (${dir})` }
        }
      } catch {
        // Continue checking remaining directions.
      }
    }
    return { ok: false, via: "herdr focus", error: `Could not locate pane ${origin.paneId}` }
  }
  if (origin?.mux === "rex" && origin.paneId) {
    try {
      execFileSync("rex", ["focus", origin.paneId], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: "rex focus" }
    } catch (err) {
      return { ok: false, via: "rex focus", error: (err as Error).message }
    }
  }
  if (origin?.mux === "tmux" && origin.paneId) {
    try {
      execFileSync("tmux", ["select-pane", "-t", origin.paneId], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"],
      })
      return { ok: true, via: "tmux select-pane" }
    } catch (err) {
      return { ok: false, via: "tmux select-pane", error: (err as Error).message }
    }
  }
  if (origin?.mux === "ghostty" && origin.paneId) {
    try {
      ghosttyRunner(GHOSTTY_FOCUS_SCRIPT, [origin.paneId])
      return { ok: true, via: "ghostty focus" }
    } catch (err) {
      return { ok: false, via: "ghostty focus", error: (err as Error).message }
    }
  }
  return { ok: false, via: "none", error: "No originating pane recorded" }
}
