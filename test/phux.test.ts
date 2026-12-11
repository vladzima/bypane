import assert from "node:assert/strict"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { canAutoDock, detectCallerOrigin, focusOriginPane, resolveSessionKey, sendToOriginPane } from "../src/multiplexer.ts"

const cli = process.env.BYPANE_TEST_PHUX_ENTRY
  ? resolve(process.env.BYPANE_TEST_PHUX_ENTRY)
  : fileURLToPath(new URL("../src/cli.ts", import.meta.url))

async function waitFor<T>(check: () => T | undefined): Promise<T> {
  for (let i = 0; i < 120; i++) {
    const result = check()
    if (result !== undefined) return result
    await delay(25)
  }
  throw new Error("Timed out waiting for private phux server or pane")
}

test("phux auto-docks a real companion and pastes feedback only to its origin", {
  skip: process.env.BYPANE_TEST_PHUX !== "1", timeout: 20000,
}, async () => {
  const dir = realpathSync(mkdtempSync("/tmp/bypane-phux-"))
  const previousEnv = { ...process.env }
  const servers: ChildProcess[] = []
  try {
    Object.assign(process.env, { HOME: dir, TMPDIR: dir, SHELL: "/bin/sh", TERM: "xterm-256color" })
    delete process.env.NODE_TEST_CONTEXT
    delete process.env.BYPANE_SESSION
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("PHUX_")) delete process.env[key]
    }
    for (const name of ["CONFIG", "DATA", "STATE", "CACHE"]) {
      process.env[`XDG_${name}_HOME`] = join(dir, name.toLowerCase())
    }
    async function startServer(name: string) {
      // The two independent servers have the same initial session and pane IDs.
      const root = join(dir, name)
      mkdirSync(root)
      const socket = join(root, "s")
      const env = { ...process.env, XDG_STATE_HOME: root, XDG_DATA_HOME: root }
      const server = spawn("phux", ["--socket", socket, "server", "--session", "test"], { env, stdio: "ignore" })
      servers.push(server)
      await waitFor(() => existsSync(socket) ? true : undefined)
      return socket
    }
    const socket = await startServer("a")
    const otherSocket = await startServer("b")
    const run = (...args: string[]) => JSON.parse(execFileSync("phux", ["--socket", socket, ...args], { encoding: "utf8", timeout: 3000 }))
    const capture = join(dir, "capture")
    const program = `process.stdin.setRawMode(true); process.stdin.on('data', b => require('fs').appendFileSync(process.argv[1], b)); console.log('ready')`
    const from = run("spawn", "--json", "--target", "@1", "--", process.execPath, "-e", program, capture).terminal_id
    run("wait", "--json", "--timeout", "3", "--until", "ready", `@${from}`)
    process.env.PHUX_SOCKET = socket
    process.env.PHUX_TERMINAL_ID = String(from)
    process.env.TMUX = "sentinel-enclosing-mux"
    assert.equal(canAutoDock(), true)
    const origin = detectCallerOrigin("test")
    assert.equal(origin.mux, "phux")
    assert.ok(origin.phux)
    assert.equal(focusOriginPane(origin).ok, false)
    const session = resolveSessionKey()
    process.env.PHUX_TERMINAL_ID = "1"
    assert.equal(resolveSessionKey(), session, "panes in the same session share a companion")
    process.env.PHUX_SOCKET = otherSocket
    assert.notEqual(resolveSessionKey(), session)
    assert.equal(sendToOriginPane(origin, "wrong server").ok, false)
    process.env.PHUX_SOCKET = socket
    const elsewhere = run("new", "--json", "-s", "elsewhere", "--", "sleep", "30").terminal_id
    process.env.PHUX_TERMINAL_ID = String(elsewhere)
    assert.notEqual(resolveSessionKey(), session)
    process.env.PHUX_TERMINAL_ID = String(from)
    assert.equal(resolveSessionKey("manual"), "manual")

    execFileSync(process.execPath, [cli, "md", "# Plan", "--id", "phux-smoke"], { timeout: 12000 })
    const before = run("ls", "--json")
    const companions = before.resources.filter((r: { parent: string }) => r.parent === `@${from}`)
    assert.equal(companions.length, 1)
    const shown = run("resource", "show", "--json", companions[0].id)
    assert.equal(shown.session, "test")
    const record = run("resource", "show", "--json", `^${companions[0].key}`)
    assert.equal(record.name, "bypane", "Rune reads the companion label from the resource record")
    execFileSync(process.execPath, [cli, "md", "# Updated", "--id", "phux-smoke"], { timeout: 5000 })
    assert.equal(run("ls", "--json").resources.length, before.resources.length)

    process.env.PHUX_TERMINAL_ID = companions[0].id
    const sent = sendToOriginPane(origin, "feedback\r\nsecond line\u001b\u0003")
    assert.equal(sent.ok, true, sent.error)
    const expected = "feedback · second line  "
    await waitFor(() => existsSync(capture) && readFileSync(capture, "utf8").length >= expected.length ? true : undefined)
    assert.equal(readFileSync(capture, "utf8"), expected)
    run("kill", "--yes", "--json", `@${from}`)
    assert.equal(sendToOriginPane(origin, "closed origin").ok, false)
  } finally {
    for (const server of servers) {
      if (server.exitCode !== null || server.signalCode !== null) continue
      const ended = once(server, "exit")
      server.kill()
      await ended
    }
    process.env = previousEnv
    rmSync(dir, { recursive: true, force: true })
  }
})
