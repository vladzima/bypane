import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs"
import { createConnection, createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadConfig } from "./config.ts"
import { autoDockPane, canAutoDock } from "./multiplexer.ts"
import type { IpcRequest, IpcResponse } from "./types.ts"

/**
 * Maximum usable UTF-8 byte length for a Unix domain socket path.
 * macOS/BSD define `sizeof(sockaddr_un.sun_path)` as 104 bytes including the NUL terminator
 * (Linux allows 108 / 107). A single 103-byte cap covers all Unix platforms.
 */
export const MAX_SOCKET_PATH_BYTES = 103

export function socketDir(baseDir = tmpdir()): string {
  const uid = process.getuid?.() ?? 0
  const dir = join(baseDir, `bypane-${uid}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // Ignore on platforms that disallow chmod.
  }
  return dir
}

export function socketPathFor(session: string, baseDir?: string): string {
  const dir = socketDir(baseDir)
  const safe = session.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 72)
  const candidate = join(dir, `${safe}.sock`)
  if (Buffer.byteLength(candidate, "utf8") <= MAX_SOCKET_PATH_BYTES) {
    return candidate
  }

  const hash = createHash("sha256").update(session).digest("hex").slice(0, 12)
  const hashed = join(dir, `${hash}.sock`)
  if (Buffer.byteLength(hashed, "utf8") <= MAX_SOCKET_PATH_BYTES) {
    return hashed
  }

  return join(socketDir("/tmp"), `${hash}.sock`)
}

function createLineParser(onLine: (line: string) => void): (chunk: Buffer | Uint8Array) => void {
  const decoder = new TextDecoder()
  let buf = ""
  return (chunk) => {
    buf += decoder.decode(chunk, { stream: true })
    let nl = buf.indexOf("\n")
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) onLine(line)
      nl = buf.indexOf("\n")
    }
  }
}

export type IpcHandler = (req: IpcRequest) => Promise<IpcResponse> | IpcResponse

export interface IpcServerHandle {
  path: string
  close: () => void
}

export function startIpcServer(session: string, handler: IpcHandler): IpcServerHandle {
  const path = socketPathFor(session)
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch {
    // Ignore stale unlink races.
  }

  const server: Server = createServer((socket: Socket) => {
    socket.on(
      "data",
      createLineParser((line) => {
        let parsed: IpcRequest
        try {
          parsed = JSON.parse(line) as IpcRequest
        } catch {
          const errRes: IpcResponse = { id: "", ok: false, error: "Invalid JSON request" }
          socket.write(`${JSON.stringify(errRes)}\n`)
          return
        }
        Promise.resolve(handler(parsed))
          .then((res) => {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify(res)}\n`)
            }
          })
          .catch((err) => {
            if (!socket.destroyed) {
              const errRes: IpcResponse = {
                id: parsed.id ?? "",
                ok: false,
                error: (err as Error).message,
              }
              socket.write(`${JSON.stringify(errRes)}\n`)
            }
          })
      }),
    )
    socket.on("error", () => {
      // Client disconnected mid-request; ignore cleanly.
    })
  })

  server.listen(path, () => {
    try {
      chmodSync(path, 0o600)
    } catch {
      // Ignore chmod failure.
    }
  })

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try {
      server.close()
    } catch {
      // Ignore.
    }
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      // Ignore.
    }
  }

  process.once("exit", close)
  return { path, close }
}

function sendOnce(path: string, req: IpcRequest, timeoutMs: number): Promise<IpcResponse> {
  return new Promise<IpcResponse>((resolvePromise, rejectPromise) => {
    const socket = createConnection(path)
    let settled = false
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true
              socket.destroy()
              rejectPromise(new Error(`bypane request timed out after ${timeoutMs}ms`))
            }
          }, timeoutMs)
        : null

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn()
    }

    socket.on(
      "data",
      createLineParser((line) => {
        finish(() => {
          socket.end()
          try {
            resolvePromise(JSON.parse(line) as IpcResponse)
          } catch {
            rejectPromise(new Error("Malformed JSON response from bypane"))
          }
        })
      }),
    )

    socket.on("error", (err) => {
      finish(() => rejectPromise(err))
    })

    socket.on("close", () => {
      finish(() => rejectPromise(new Error("bypane closed connection before responding")))
    })

    socket.write(`${JSON.stringify(req)}\n`)
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export interface SendOptions {
  autoDock?: boolean
  timeoutMs?: number
}

/**
 * Sends a request to the running `bypane` instance for `session`.
 * If no instance is running and `autoDock` is enabled inside phux/Rex/Herdr/tmux/Ghostty, automatically splits
 * a companion pane, waits briefly for its socket, and retries.
 */
export async function sendIpc(
  session: string,
  req: IpcRequest,
  options: SendOptions = {},
): Promise<IpcResponse> {
  const path = socketPathFor(session)
  const timeoutMs = options.timeoutMs ?? (req.op === "ask_wait" ? 0 : 5000)

  try {
    return await sendOnce(path, req, timeoutMs)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    const notRunning = code === "ENOENT" || code === "ECONNREFUSED"
    if (!notRunning) throw err

    if (code === "ECONNREFUSED") {
      try {
        unlinkSync(path)
      } catch {
        // Stale socket cleanup.
      }
    }

    const cfg = loadConfig()
    if (options.autoDock !== false && cfg.autoDock && canAutoDock()) {
      const docked = autoDockPane(session)
      if (!docked.ok) {
        throw new Error(
          `bypane is not running for session "${session}" and auto-dock failed (${docked.error}). Start \`bypane --session ${session}\` in another pane.`,
        )
      }
      const deadline = Date.now() + 4000
      while (Date.now() < deadline) {
        await sleep(60)
        if (!existsSync(path)) continue
        try {
          return await sendOnce(path, req, timeoutMs)
        } catch (retryErr) {
          const rc = (retryErr as NodeJS.ErrnoException).code
          if (rc !== "ENOENT" && rc !== "ECONNREFUSED") throw retryErr
        }
      }
      throw new Error(
        `Auto-docked bypane via ${docked.via}, but socket did not become ready within 4s.`,
      )
    }

    throw new Error(
      `bypane is not running for session "${session}". Run \`bypane\` in a split pane first.`,
    )
  }
}
