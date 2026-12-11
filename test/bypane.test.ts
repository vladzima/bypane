import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createTestApp } from "tui"
import { createAgent } from "tui/agent"
import { selectPrompt } from "tui/prompt"
import { createIpcHandler } from "../src/cli.ts"
import {
  activityAutoOpenedPathFor,
  activitySpoolPathFor,
  aggregateActivity,
  clearActivityAutoOpen,
  createDemoActivityEvents,
  readActivitySpool,
} from "../src/activity.ts"
import { loadConfig, saveConfig } from "../src/config.ts"
import { createDemoPng, loadDemoSurfaces } from "../src/demo.ts"
import { evalExpr, evalNumber, evalSeriesValues, interpolateText } from "../src/expr.ts"
import {
  discoverHookTargets,
  ingestHookPayload,
  parseHarnessHookPayload,
  removeHookTarget,
} from "../src/hooks.ts"
import { MAX_SOCKET_PATH_BYTES, sendIpc, socketPathFor, startIpcServer } from "../src/ipc.ts"
import { handleMcpToolCall } from "../src/mcp.ts"
import { discoverMcpTargets, removeMcpTarget } from "../src/mcp-register.ts"
import {
  autoDockPane,
  canAutoDock,
  detectCallerOrigin,
  detectGhosttyIdentity,
  detectHerdrIdentity,
  focusOriginPane,
  resolveSessionKey,
  sendToOriginPane,
  setGhosttyScriptRunner,
} from "../src/multiplexer.ts"
import { decodePng, isPngBuffer } from "../src/png.ts"
import { runHooksSubcommand, runSetupWizard } from "../src/setup.ts"
import { BYPANE_SKILL_MD, discoverSkillTargets, installSkillTo, removeSkillFrom } from "../src/skill.ts"
import { WorkspaceStore } from "../src/state.ts"
import { bypaneTheme, createBypaneUi } from "../src/ui.ts"

// Keep tests hermetic when run inside a real Ghostty or Rex: never probe or split the developer's terminal.
process.env.BYPANE_GHOSTTY = "0"
process.env.BYPANE_ACTIVITY_AUTODOCK = "0"

test("PNG pure-TS decoder roundtrips generated demo PNG and renders via Kitty and half-blocks", () => {
  const png = createDemoPng(32, 20)
  assert.equal(isPngBuffer(png), true)
  const decoded = decodePng(png)
  assert.equal(decoded.width, 32)
  assert.equal(decoded.height, 20)
  assert.equal(decoded.rgba.length, 32 * 20 * 4)
  assert.equal(decoded.rgba[3], 255)

  const imgPath = join(tmpdir(), `bypane-test-${process.pid}.png`)
  writeFileSync(imgPath, png)
  try {
    const store = new WorkspaceStore("test-img")
    store.present({ kind: "image", title: "shot.png", path: imgPath, caption: "Test shot" })

    const uiKitty = createBypaneUi(store, "/tmp/test.sock")
    const appKitty = createTestApp({ columns: 70, rows: 22, graphics: true, theme: bypaneTheme, view: uiKitty.view, keys: uiKitty.keys })
    assert.ok(appKitty.graphics().length > 0, "Expected Kitty graphics output")
    assert.ok(appKitty.screen().join("\n").includes("shot.png"))

    const uiBlocks = createBypaneUi(store, "/tmp/test.sock")
    const appBlocks = createTestApp({ columns: 70, rows: 22, graphics: false, theme: bypaneTheme, view: uiBlocks.view, keys: uiBlocks.keys })
    assert.equal(appBlocks.graphics().length, 0)
    assert.ok(appBlocks.screen().join("\n").includes("Test shot"))
  } finally {
    unlinkSync(imgPath)
  }
})

test("Markdown surface syncs checklist toggles, saves notes, and sends structured feedback on 's'", () => {
  const store = new WorkspaceStore("test-md")
  store.present({
    id: "plan",
    kind: "markdown",
    title: "Plan",
    content: "# Ship Plan\n\n- [x] Done task\n- [ ] Next task\n\n```bash\n- [ ] Not a real checklist item\n```\n",
    origin: { mux: "rex", paneId: "block:test-origin" },
  })

  const sent: { summary: string }[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push({ summary })
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 80, rows: 24, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  const initial = app.screen().join("\n")
  assert.ok(initial.includes("Ship Plan"))
  assert.ok(initial.includes("Checklist (1/2)"))

  // Tab from ScrollArea to CheckboxGroup, move to second task, toggle with Space.
  app.press("tab")
  app.press("down")
  app.press("space")

  const surface = store.get("plan")
  assert.ok(surface && surface.kind === "markdown")
  assert.equal(surface.checklist[1]?.checked, true)
  assert.ok(surface.content.includes("- [x] Next task"))
  assert.ok(app.screen().join("\n").includes("Checklist (2/2)"))

  // Add a note with Ctrl+E (works even when CheckboxGroup has focus) — Enter saves AND pushes only that note immediately!
  app.press("ctrl+e")
  app.type("Looks ready to ship")
  app.press("enter")
  assert.equal(surface.notes.length, 1)
  assert.equal(surface.notes[0]?.text, "Looks ready to ship")
  assert.equal(surface.notes[0]?.context, "2/2 checked")
  assert.ok(surface.notes[0]?.sentAt !== undefined)
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.summary.includes("Checked (2): Done task; Next task"))
  assert.ok(sent[0]!.summary.includes("Note: Looks ready to ship"))

  // Explicit Ctrl+S pushes current checklist state without duplicating the already-transmitted note.
  app.press("ctrl+s")
  assert.equal(sent.length, 2)
  assert.ok(sent[1]!.summary.includes("Checked (2): Done task; Next task"))
  assert.ok(!sent[1]!.summary.includes("Looks ready to ship"))

  // Clipboard copy ('y') still copies full snapshot including all historical scoped notes.
  app.press("y")
  assert.ok(app.copied().join("\n").includes("- [2/2 checked] Looks ready to ship"))
})

test("phux touch footer opens notes and pastes without implying submit", () => {
  const store = new WorkspaceStore("phux-0123456789abcdef0123")
  store.present({
    kind: "markdown", title: "Plan", content: "# Review",
    origin: { mux: "phux", paneId: "@1", phux: { socket: "/tmp/phux", paneKey: "fake", instance: "1:1" } },
  })
  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_surface, summary) => { sent.push(summary); return { ok: true, via: "phux paste" } },
  })
  const app = createTestApp({ columns: 36, rows: 22, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const header = app.screen()[0] ?? ""
  assert.ok(header.includes("1 surface · phux"), `Expected '1 surface · phux' badge in header, got: ${header}`)
  function tapLabel(label: string) {
    const rows = app.screen()
    const y = rows.findIndex((row) => row.includes(label))
    assert.notEqual(y, -1, label)
    app.click(rows[y]!.indexOf(label) + 1, y)
  }
  tapLabel("+ Note")
  app.type("Looks good")
  app.press("enter")
  assert.equal(sent.length, 1)
  assert.match(sent[0]!, /Looks good/)
  tapLabel("Paste to origin")
  assert.equal(sent.length, 2)
  assert.match(app.screen().join("\n"), /Pasted in origin · not submitted/)
})

test("QuickLook renders binary file card and invokes host opener on 'o'", () => {
  const pdfPath = join(tmpdir(), `bypane-test-${process.pid}.pdf`)
  writeFileSync(pdfPath, Buffer.from("%PDF-1.4\n%fake\n\0\0"))
  try {
    const store = new WorkspaceStore("test-file")
    store.present({ kind: "file", path: pdfPath })
    const opened: string[] = []
    const ui = createBypaneUi(store, "/tmp/test.sock", {
      onOpenExternal: (target) => {
        opened.push(target)
        return { ok: true, via: "rex open" }
      },
    })
    const app = createTestApp({ columns: 80, rows: 20, theme: bypaneTheme, view: ui.view, keys: ui.keys })
    const screen = app.screen().join("\n")
    assert.ok(screen.includes("QuickLook · External File"))
    assert.ok(screen.includes("Press [o] to open"))

    app.press("o")
    assert.deepEqual(opened, [pdfPath])
  } finally {
    unlinkSync(pdfPath)
  }
})

test("Table filters live, sorts numerically, copies selection; Chart and Log render cleanly", () => {
  const store = new WorkspaceStore("test-data")
  store.present({
    id: "tbl",
    kind: "table",
    title: "Bench",
    columns: ["name", "latency"],
    rows: [
      { id: "a", name: "alpha", latency: "120 ms" },
      { id: "b", name: "beta", latency: "14 ms" },
      { id: "c", name: "gamma", latency: "45 ms" },
    ],
  })
  store.present({
    id: "chr",
    kind: "chart",
    title: "Latency",
    unit: "ms",
    series: [{ name: "p95", values: [12, 18, 9, 25, 14, 11] }],
    focus: false,
  })
  store.present({
    id: "lg",
    kind: "log",
    title: "Worker Log",
    lines: ["INFO boot ok", "WARN retry 1", "ERROR timeout"],
    focus: false,
  })

  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 80, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // Filter table for "beta"
  app.press("ctrl+f")
  app.type("beta")
  app.press("enter")
  const filtered = app.screen().join("\n")
  assert.ok(filtered.includes("1/3"))
  assert.ok(filtered.includes("beta"))
  assert.ok(!filtered.includes("alpha"))

  // Copy selected row
  app.press("enter")
  app.press("y")
  assert.ok(app.copied().join("\n").includes("beta"))

  // Clear filter and verify numeric sort via 'r' (col 0 asc -> desc -> col 1 asc: 14 ms before 120 ms)
  app.press("ctrl+f")
  app.press("backspace")
  app.press("backspace")
  app.press("backspace")
  app.press("backspace")
  app.press("enter")
  app.press("r") // col 0 asc
  app.press("r") // col 0 desc
  app.press("r") // col 1 asc (latency: 14 ms, 45 ms, 120 ms)
  const sortedScreen = app.screen().join("\n")
  assert.ok(sortedScreen.indexOf("14 ms") < sortedScreen.indexOf("120 ms"))

  // Switch to Chart tab (tab 2)
  app.press("2")
  const chartScreen = app.screen().join("\n")
  assert.ok(chartScreen.includes("p95"))
  assert.ok(chartScreen.includes("last 11.00 ms"))

  // Switch to Log tab (tab 3), append a line, filter for ERROR
  app.press("3")
  store.appendLog("lg", ["ERROR fatal crash"])
  app.frame.redraw()
  app.settle()
  app.press("/")
  app.type("ERROR")
  app.press("enter")
  const logScreen = app.screen().join("\n")
  assert.ok(logScreen.includes("2/4 lines"))
  assert.ok(logScreen.includes("fatal crash"))
})

test("Ask surface enforces human-only submission against tui/agent while allowing real human submit", async () => {
  const store = new WorkspaceStore("test-ask")
  store.present({
    id: "gate",
    kind: "ask",
    title: "Approve Deploy",
    mode: "select",
    prompt: "Choose rollout channel",
    options: [
      { value: "canary", label: "Canary (5%)" },
      { value: "prod", label: "Production (100%)" },
    ],
  })

  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 80, rows: 22, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const agent = createAgent(app, { allow: ui.allowAgentStep })

  // Agent can inspect snapshot and highlight an option, but MUST be refused on select or untargeted enter.
  const snap = agent.snapshot()
  assert.ok(snap.components.some((c) => c.ref === "ask-select-gate"))

  const hiRes = agent.act({ steps: [{ ref: "ask-select-gate", action: "highlight", args: ["prod"] }] })
  assert.equal(hiRes.ok, true)

  const blockedSelect = agent.act({ steps: [{ ref: "ask-select-gate", action: "select", args: ["prod"] }] })
  assert.equal(blockedSelect.ok, false)

  const blockedEnter = agent.act({ steps: [{ ref: "", action: "press", args: ["enter"] }] })
  assert.equal(blockedEnter.ok, false)

  const askSurf = store.get("gate")
  assert.ok(askSurf && askSurf.kind === "ask")
  assert.equal(askSurf.answer.status, "pending")

  // Real human presses Enter -> waiter resolves immediately!
  const waiter = store.waitForAsk("gate", 2000)
  app.press("enter")
  const ans = await waiter
  assert.equal(ans.status, "submitted")
  assert.equal(ans.value, "prod")
  assert.ok(app.screen().join("\n").includes("✓ ANSWERED"))
})

test("Unix socket IPC and MCP tool bridge work end-to-end including blocking ask", async () => {
  const session = `bypane-test-ipc-${process.pid}`
  const store = new WorkspaceStore(session)
  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 80, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })

  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )

  try {
    // 1. Present a markdown plan over MCP tool handler
    const pres = await handleMcpToolCall(
      session,
      "bypane_present",
      {
        id: "spec",
        kind: "markdown",
        title: "Spec",
        content: "# Spec\n\n- [ ] Step A\n",
      },
      false,
    )
    assert.equal(pres.isError, false)

    // 2. List surfaces over IPC
    const listRes = await sendIpc(session, { id: "1", op: "list" }, { autoDock: false })
    assert.equal(listRes.ok, true)
    assert.equal(store.surfaces.length, 1)

    // 3. Call blocking bypane_ask over MCP while simulating human submit 40ms later
    const askPromise = handleMcpToolCall(
      session,
      "bypane_ask",
      {
        id: "confirm-1",
        title: "Confirm",
        mode: "confirm",
        prompt: "Proceed with release?",
        wait: true,
        timeoutMs: 3000,
      },
      false,
    )

    setTimeout(() => {
      app.press("enter")
    }, 50)

    const askOut = await askPromise
    assert.equal(askOut.isError, false)
    const parsed = JSON.parse(askOut.text) as { answer: { status: string; value: boolean } }
    assert.equal(parsed.answer.status, "submitted")
    assert.equal(parsed.answer.value, true)

    // 4. Snapshot + demo load sanity check
    const snapRes = await handleMcpToolCall(session, "bypane_snapshot", {}, false)
    assert.equal(snapRes.isError, false)
    assert.ok(snapRes.text.includes("ANSWERED"))

    loadDemoSurfaces(store)
    assert.ok(store.surfaces.length >= 7)
    assert.equal(store.get("demo-code")?.kind, "file")
    assert.equal(store.get("demo-spring")?.kind, "app")
    assert.equal(store.get("demo-chart"), undefined)
  } finally {
    server.close()
  }
})

test("Tab underline snaps cleanly under active tab when pane is resized / zoomed", () => {
  const store = new WorkspaceStore("test-resize")
  loadDemoSurfaces(store)
  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 60, rows: 24, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // Select tab 2 while narrow (60 cols) and settle spring
  app.press("2")
  for (let i = 0; i < 30; i++) app.advance(30)

  // Simulate Rex zoom to 140 cols
  app.resize(140, 40)
  app.settle()
  const zoomed = app.screen()
  const tabRow = zoomed[1] ?? ""
  const ruleRow = zoomed[2] ?? ""
  const tabStart = tabRow.indexOf("2:rollout.ts")
  const barStart = ruleRow.indexOf("━")
  assert.ok(tabStart > 0, `Expected full tab 2 label after zoom, got: ${tabRow}`)
  assert.ok(Math.abs(barStart - (tabStart - 1)) <= 1, `Expected underline near col ${tabStart - 1}, got ${barStart}`)

  // Unzoom back to 60 cols
  app.resize(60, 24)
  app.settle()
  const unzoomed = app.screen()
  const tab2Col = (unzoomed[1] ?? "").indexOf("2:")
  const barCol = (unzoomed[2] ?? "").indexOf("━")
  assert.ok(tab2Col > 0)
  assert.ok(Math.abs(barCol - (tab2Col - 1)) <= 1, `Expected underline near col ${tab2Col - 1}, got ${barCol}`)
})

test("Skill repo file matches embedded SKILL.md, installs/removes safely, and setup wizard persists config", async () => {
  const repoSkill = readFileSync(new URL("../skills/bypane/SKILL.md", import.meta.url), "utf8")
  assert.equal(repoSkill, BYPANE_SKILL_MD)

  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-home-"))
  try {
    // Non-interactive setup wizard invokes permanent CLI install automatically, writes config + skill
    let installCalled = 0
    let setupOut = ""
    await runSetupWizard({
      yes: true,
      overrideHome: fakeHome,
      writeOut: (s) => {
        setupOut += s
      },
      installCli: () => {
        installCalled++
        return { status: "installed", via: "npm install -g @bypane/cli" }
      },
    })
    assert.equal(installCalled, 1)
    assert.ok(setupOut.includes("bypane mcp"))
    const cfg = loadConfig(fakeHome)
    assert.equal(cfg.autoDock, true)
    assert.equal(cfg.splitDirection, "right")
    assert.equal(cfg.splitRatio, 44)

    const targets = discoverSkillTargets(fakeHome, fakeHome)
    const agents = targets.find((t) => t.id === "agents")
    assert.ok(agents && agents.installed && agents.managed)
    assert.equal(existsSync(agents.path), true)

    // Save custom layout config and verify roundtrip
    saveConfig({ autoDock: true, activityAutoDock: true, splitDirection: "below", splitRatio: 38 }, fakeHome)
    const updatedCfg = loadConfig(fakeHome)
    assert.equal(updatedCfg.splitDirection, "below")
    assert.equal(updatedCfg.splitRatio, 38)

    // Managed skill removes cleanly
    const removed = removeSkillFrom(agents.path)
    assert.equal(removed.status, "removed")
    assert.equal(existsSync(agents.path), false)

    // Unmanaged custom SKILL.md is protected unless force=true
    installSkillTo(agents.path)
    writeFileSync(agents.path, "# Custom user skill\n", "utf8")
    assert.equal(removeSkillFrom(agents.path, false).status, "unmanaged")
    assert.equal(removeSkillFrom(agents.path, true).status, "removed")
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test("tui/prompt selectPrompt works cleanly with bypaneTheme for setup wizard", () => {
  let picked: string | null = null
  const app = createTestApp({
    columns: 72,
    rows: 10,
    ...selectPrompt(
      {
        theme: bypaneTheme,
        message: "Auto-dock placement?",
        items: [
          { value: "right:44", label: "Right (44%)" },
          { value: "below:38", label: "Below (38%)" },
        ],
        defaultValue: "right:44",
      },
      (v) => {
        picked = v
      },
    ),
  })
  assert.ok(app.screen().join("\n").includes("Auto-dock placement?"))
  app.press("down")
  app.press("enter")
  assert.equal(picked, "below:38")
})

test("Expression evaluator safely interpolates templates, math, ternaries, and formula series", () => {
  const scope = { replicas: 4, canaryPct: 20, region: "global", autoRollback: true }
  assert.equal(interpolateText("${{replicas * 38}}/mo ({{region}})", scope), "$152/mo (global)")
  assert.equal(
    interpolateText("{{canaryPct > 50 ? 'warn' : 'success'}}", scope),
    "success",
  )
  assert.equal(evalExpr("round(14 + 48 / sqrt(replicas))", scope), 38)
  assert.equal(evalNumber("{{clamp(replicas * 10, 0, 100)}}", scope), 40)

  const pts = evalSeriesValues({ points: 5, expr: "round(10 + replicas * t, 1)" }, scope)
  assert.deepEqual(pts, [10, 11, 12, 13, 14])
})

test("Generative UI Rollout Tuner updates reactive stats, meters, and charts live and enforces human-only submit", async () => {
  const store = new WorkspaceStore("test-ui-tuner")
  loadDemoSurfaces(store)
  store.focus("demo-tuner")

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 92, rows: 34, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const agent = createAgent(app, { allow: ui.allowAgentStep })

  // Initial render: replicas=4 -> $152/mo, 38 ms, canaryPct=20%
  const screen0 = app.screen().join("\n")
  assert.ok(screen0.includes("Est. Cost"))
  assert.ok(screen0.includes("$152/mo"))
  assert.ok(screen0.includes("38 ms"))
  assert.ok(screen0.includes("20%"))
  assert.ok(screen0.includes("Apply Rollout"))

  // First focusable control is Replicas slider; Shift+Right steps by 5 (4 -> 9)
  app.press("shift+right")
  const surf = store.get("demo-tuner")
  assert.ok(surf && surf.kind === "ui")
  assert.equal(surf.state.replicas, 9)

  // Reactive cost & p99 update immediately ($342/mo, round(14 + 48/3) = 30 ms)
  const screen1 = app.screen().join("\n")
  assert.ok(screen1.includes("$342/mo"), `Expected $342/mo in:\n${screen1}`)
  assert.ok(screen1.includes("30 ms"), `Expected 30 ms in:\n${screen1}`)

  // Tab to Canary slider, step right once (20 -> 25)
  app.press("tab")
  app.press("right")
  assert.equal(surf.state.canaryPct, 25)

  // Tab to Region segmented control, switch right (us-east -> eu-west)
  app.press("tab")
  app.press("right")
  assert.equal(surf.state.region, "eu-west")

  // Tab to Auto-rollback toggle, flip with Space (true -> false)
  app.press("tab")
  app.press("space")
  assert.equal(surf.state.autoRollback, false)
  assert.ok(app.screen().join("\n").includes("guard OFF"))

  // Agent snapshot exposes slider/toggle/segmented/button, and human-only submit is blocked!
  const snap = agent.snapshot()
  assert.ok(snap.components.some((c) => c.ref === "ui-slider-demo-tuner-replicas"))
  assert.ok(snap.components.some((c) => c.ref === "ui-submit-demo-tuner-apply"))
  const blocked = agent.act({ steps: [{ ref: "ui-submit-demo-tuner-apply", action: "press", args: [] }] })
  assert.equal(blocked.ok, false)
  assert.equal(surf.submission.status, "idle")

  // Ctrl+S pushes structured UI state back to originating agent pane
  app.press("ctrl+s")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("replicas=9"))
  assert.ok(sent[0]!.includes('region="eu-west"'))
  assert.ok(sent[0]!.includes("autoRollback=false"))

  // Tab across Safe Default -> High Scale -> Apply Rollout and submit as human
  app.press("tab") // Safe Default
  app.press("tab") // High Scale
  app.press("tab") // Apply Rollout
  const waiter = store.waitForUi("demo-tuner", 2000)
  app.press("enter")
  const sub = await waiter
  assert.equal(sub.status, "submitted")
  if (sub.status === "submitted") {
    assert.equal(sub.action, "apply")
    assert.equal(sub.state.replicas, 9)
  }
  assert.ok(app.screen().join("\n").includes("✓ SUBMITTED (apply)"))
})

test("Generative UI interactive Gantt timeline updates reactive stage inspector and works via MCP bypane_ui", async () => {
  const session = `bypane-test-ui-${process.pid}`
  const store = new WorkspaceStore(session)
  loadDemoSurfaces(store)
  store.focus("demo-timeline")

  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 92, rows: 28, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })

  const before = app.screen().join("\n")
  assert.ok(before.includes("Pipeline Waterfall"))
  assert.ok(before.includes("Selected Stage · Canary Rollout"))
  assert.ok(before.includes("58s → 94s"))
  assert.ok(before.includes("↑/↓ stages"))
  assert.ok(!before.includes("←/→ adjust"))

  // Move right/down to Global Promotion -> reactive stage card updates immediately!
  app.press("right")
  const after = app.screen().join("\n")
  assert.ok(after.includes("Selected Stage · Global Promotion"))
  assert.ok(after.includes("94s → 120s"))

  // Also test end-to-end blocking `bypane_ui` over Unix socket IPC + MCP
  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )
  try {
    const uiPromise = handleMcpToolCall(
      session,
      "bypane_ui",
      {
        id: "mcp-tuner",
        title: "Temp Tuner",
        wait: true,
        timeoutMs: 3000,
        state: { temp: 70 },
        root: {
          type: "col",
          gap: 1,
          children: [
            { type: "slider", bind: "temp", label: "Temperature", min: 0, max: 100, step: 5, unit: "%" },
            { type: "button", action: "confirm", label: "Save", variant: "primary", submit: true },
          ],
        },
      },
      false,
    )

    setTimeout(() => {
      app.press("right") // 70 -> 75
      app.press("tab") // focus Save button
      app.press("enter") // human submit
    }, 60)

    const out = await uiPromise
    assert.equal(out.isError, false)
    const parsed = JSON.parse(out.text) as {
      submission: { status: string; action: string; state: { temp: number } }
    }
    assert.equal(parsed.submission.status, "submitted")
    assert.equal(parsed.submission.action, "confirm")
    assert.equal(parsed.submission.state.temp, 75)
  } finally {
    server.close()
  }
})

test("Notes capture state scope, send only the new note on Enter, and keep per-note scope in full summary", () => {
  const store = new WorkspaceStore("test-note-scope")
  loadDemoSurfaces(store)
  store.focus("demo-timeline")

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 92, rows: 28, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // Note 1 while stage="canary": dialog shows scope, Enter sends ONLY note 1 under stage="canary"
  app.press("n")
  assert.ok(app.screen().join("\n").includes('Scope: stage="canary"'))
  app.type("canary looks slow")
  app.press("enter")

  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes('State: stage="canary"'))
  assert.ok(sent[0]!.includes("Note: canary looks slow"))

  // Move up to stage="build" (canary -> tests -> build = 2 up presses) and add Note 2
  app.press("up")
  app.press("up")
  const surf = store.get("demo-timeline")
  assert.ok(surf && surf.kind === "ui")
  assert.equal(surf.state.stage, "build")

  app.press("n")
  assert.ok(app.screen().join("\n").includes('Scope: stage="build"'))
  app.type("cache docker layers here")
  app.press("enter")

  // Second send MUST ONLY include Note 2 under stage="build" — never duplicate Note 1 under the wrong stage!
  assert.equal(sent.length, 2)
  assert.ok(sent[1]!.includes('State: stage="build"'))
  assert.ok(sent[1]!.includes("Note: cache docker layers here"))
  assert.ok(!sent[1]!.includes("canary looks slow"))

  // In-pane Notes strip displays each note tagged with its own captured stage and sent checkmark
  const stripScreen = app.screen().join("\n")
  assert.ok(stripScreen.includes('✓ [stage="build"] cache docker layers here'))
  assert.ok(stripScreen.includes('✓ [stage="canary"] canary looks slow'))

  // Explicit Ctrl+S does NOT re-dump already-transmitted notes; clipboard 'y' still exports full scoped history
  app.press("ctrl+s")
  assert.equal(sent.length, 3)
  assert.ok(sent[2]!.includes('State: stage="build"'))
  assert.ok(!sent[2]!.includes("canary looks slow"))
  assert.ok(!sent[2]!.includes("cache docker layers here"))

  app.press("y")
  const copied = app.copied().join("\n")
  assert.ok(copied.includes('- [stage="canary"] canary looks slow'))
  assert.ok(copied.includes('- [stage="build"] cache docker layers here'))
})

test("Non-blocking UI submit button immediately pushes state + action without needing 's' or duplicating sent notes", () => {
  const store = new WorkspaceStore("test-ui-autosend")
  loadDemoSurfaces(store)
  store.focus("demo-tuner")

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 92, rows: 34, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  // Leave a note first (auto-sent immediately and marked sentAt)
  app.press("n")
  app.type("note state 1")
  app.press("enter")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("Note: note state 1"))

  // Adjust replicas (4 -> 9) and press Apply Rollout without ever pressing 's'
  app.press("shift+right")
  app.press("tab") // canaryPct
  app.press("tab") // region
  app.press("tab") // autoRollback
  app.press("tab") // Safe Default
  app.press("tab") // High Scale
  app.press("tab") // Apply Rollout
  app.press("enter")

  // Apply Rollout MUST immediately push state + Submitted action, WITHOUT re-sending "note state 1"
  assert.equal(sent.length, 2)
  assert.ok(sent[1]!.includes("replicas=9"))
  assert.ok(sent[1]!.includes("Submitted action: apply"))
  assert.ok(!sent[1]!.includes("note state 1"))

  // Subsequent 's' after modifying replicas (9 -> 10) sends fresh state with no stale submit or old notes
  app.press("tab") // workspace-tabs
  app.press("tab") // back to Replicas slider
  app.press("right")
  app.press("ctrl+s")
  assert.equal(sent.length, 3)
  assert.ok(sent[2]!.includes("replicas=10"))
  assert.ok(!sent[2]!.includes("Submitted action: apply"))
  assert.ok(!sent[2]!.includes("note state 1"))
})

async function waitForCondition(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`)
}

test("Tier 2 app runs external Spring Studio .ts worker with tui + bypane/primitives, live state streaming, notes, and submit", async () => {
  const store = new WorkspaceStore("test-t2-spring")
  const springPath = new URL("../examples/spring-studio.ts", import.meta.url).pathname
  store.present({
    id: "spring",
    kind: "app",
    title: "Spring Studio",
    path: springPath,
    state: { stiffness: 260, damping: 20, mass: 1 },
    origin: { mux: "rex", paneId: "block:test-origin" },
  })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 92, rows: 30, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  try {
    // Wait for worker to boot, compile TS natively, and blit its first frame
    await waitForCondition(() => {
      app.settle()
      const screen = app.screen().join("\n")
      return screen.includes("Motion Stage") && screen.includes("Apply Spring")
    })

    const initial = app.screen().join("\n")
    assert.ok(initial.includes("Stiffness"))
    assert.ok(initial.includes("k260 d20 m1.0"))

    // Keyboard input forwards to focused Stiffness slider (Shift+Right = +50 -> 310)
    app.press("shift+right")
    await waitForCondition(() => {
      app.settle()
      const s = store.get("spring")
      return Boolean(s && s.kind === "app" && s.state.stiffness === 310)
    })
    assert.ok(app.screen().join("\n").includes("k310"))

    // Stream live state update from agent WITHOUT reloading worker (revision stays 1!)
    const beforeSurf = store.get("spring")
    assert.ok(beforeSurf && beforeSurf.kind === "app")
    const revBefore = beforeSurf.revision
    store.present({ id: "spring", kind: "app", state: { stiffness: 420, damping: 14 } })
    app.frame.redraw()
    app.settle()
    const afterSurf = store.get("spring")
    assert.ok(afterSurf && afterSurf.kind === "app")
    assert.equal(afterSurf.revision, revBefore)

    await waitForCondition(() => {
      app.settle()
      return app.screen().join("\n").includes("k420 d14")
    })

    // Add a scoped note ('n') — captures custom summary() from the running worker!
    app.press("n")
    assert.ok(app.screen().join("\n").includes("stiffness=420, damping=14"))
    app.type("love this bounce")
    app.press("enter")
    assert.equal(sent.length, 1)
    assert.ok(sent[0]!.includes("Summary: stiffness=420, damping=14"))
    assert.ok(sent[0]!.includes("Note: love this bounce"))

    // Adding the note opened the Notes strip and resized the app viewport — wait for resized frame, then click Apply Spring!
    await waitForCondition(() => {
      app.settle()
      return app.find("Apply Spring") !== null
    })
    const applyPos = app.find("Apply Spring")
    assert.ok(applyPos, "Expected Apply Spring button on screen")
    app.click(applyPos.x + 2, applyPos.y)
    await waitForCondition(() => {
      app.settle()
      return sent.length === 2
    })
    assert.ok(sent[1]!.includes("Submitted action: apply"))
    assert.ok(sent[1]!.includes("stiffness=420"))
    assert.ok(!sent[1]!.includes("love this bounce"))
  } finally {
    ui.dispose()
  }
})

test("Tier 2 app isolates syntax/runtime errors, hot-reloads cleanly, and supports blocking MCP bypane_app", async () => {
  const session = `bypane-test-app-${process.pid}`
  const store = new WorkspaceStore(session)
  const ui = createBypaneUi(store, "/tmp/test.sock")
  const app = createTestApp({ columns: 84, rows: 24, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })
  const driver = createAgent(app, { allow: ui.allowAgentStep })

  const server = startIpcServer(
    session,
    createIpcHandler(
      store,
      () => driver,
      () => {
        app.frame.redraw()
        app.settle()
      },
    ),
  )

  try {
    // 1. Broken inline code renders an isolated App Error card without crashing bypane
    await handleMcpToolCall(
      session,
      "bypane_app",
      {
        id: "custom-1",
        title: "Broken View",
        code: `export default function () { throw new Error("boom from worker") }`,
      },
      false,
    )
    await waitForCondition(() => {
      app.settle()
      return app.screen().join("\n").includes("boom from worker")
    })
    assert.ok(app.screen().join("\n").includes("App Error"))

    // 2. Hot-reload same ID with valid interactive inline tui code + wait: true!
    const validCode = `
      import { drawBox, text } from "tui";
      export default function (ctx: any) {
        let count = Number(ctx.state.count ?? 0);
        return {
          hints: ["↑ inc", "Enter confirm"],
          view(frame: any) {
            const inner = drawBox(frame.cells, frame.rect, { title: "Counter App" });
            text(frame, inner.x + 1, inner.y + 1, "Count: " + count, frame.theme.primary, inner);
          },
          keys(key: any) {
            if (key.name === "up") {
              count++;
              ctx.setState({ count });
              return true;
            }
            if (key.name === "enter") {
              ctx.submit("confirm", { count });
              return true;
            }
            return false;
          },
        };
      }
    `

    const waitPromise = handleMcpToolCall(
      session,
      "bypane_app",
      {
        id: "custom-1",
        title: "Counter App",
        code: validCode,
        state: { count: 5 },
        wait: true,
        timeoutMs: 5000,
      },
      false,
    )

    await waitForCondition(() => {
      app.settle()
      return app.screen().join("\n").includes("Count: 5")
    })

    // Agent cannot bypass human gate while wait: true is pending!
    const blocked = driver.act({ steps: [{ ref: "", action: "press", args: ["enter"] }] })
    assert.equal(blocked.ok, false)

    // Real human increments twice (5 -> 7) and presses Enter -> MCP waiter resolves with { count: 7 }!
    app.press("up")
    app.press("up")
    await waitForCondition(() => {
      app.settle()
      return app.screen().join("\n").includes("Count: 7")
    })
    app.press("enter")

    const out = await waitPromise
    assert.equal(out.isError, false)
    const parsed = JSON.parse(out.text) as {
      submission: { status: string; action: string; state: { count: number } }
    }
    assert.equal(parsed.submission.status, "submitted")
    assert.equal(parsed.submission.action, "confirm")
    assert.equal(parsed.submission.state.count, 7)
  } finally {
    ui.dispose()
    server.close()
  }
})

function sgrDrag(x0: number, y0: number, x1: number, y1: number): string {
  return (
    `\x1b[<0;${x0 + 1};${y0 + 1}M` +
    `\x1b[<32;${x1 + 1};${y1 + 1}M` +
    `\x1b[<0;${x1 + 1};${y1 + 1}m`
  )
}

test("Markdown and File surfaces support mouse drag fragment highlight, quoted notes, clipboard copy, and Esc clear", () => {
  const store = new WorkspaceStore("test-selection")
  store.present({
    id: "doc",
    kind: "markdown",
    title: "README.md",
    content: "# bypane\n\nAnything beyond the chat, right beside it.\n\nSecond paragraph for scrolling.\n",
    origin: { mux: "rex", paneId: "block:test-origin" },
  })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 80, rows: 22, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  const hit = app.find("beyond the chat")
  assert.ok(hit, "Expected phrase on screen")

  // Drag-select "beyond the chat"
  app.input(sgrDrag(hit.x, hit.y, hit.x + "beyond the chat".length - 1, hit.y))

  const mdSurf = store.get("doc")
  assert.ok(mdSurf && mdSurf.kind === "markdown")
  assert.equal(mdSurf.selection?.text, "beyond the chat")
  // Highlighted cell uses highlight background color (#7aa2ff)
  assert.equal(app.cell(hit.x, hit.y).bg, "#7aa2ff")

  // 'y' copies only the selected fragment
  app.press("y")
  assert.equal(app.copied().at(-1), "beyond the chat")

  // 'n' opens note dialog scoped to the quoted fragment, Enter sends Quote + Note and clears highlight!
  app.press("n")
  assert.ok(app.screen().join("\n").includes('Scope: "beyond the chat"'))
  app.type("tighten wording")
  app.press("enter")

  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes('Quote: "beyond the chat"'))
  assert.ok(sent[0]!.includes("Note: tighten wording"))
  assert.equal(mdSurf.selection, undefined)

  // Drag again and verify Esc clears selection cleanly
  app.input(sgrDrag(hit.x, hit.y, hit.x + 5, hit.y))
  const mdSurf2 = store.get("doc")
  assert.ok(mdSurf2 && mdSurf2.kind === "markdown")
  assert.equal(mdSurf2.selection?.text, "beyond")
  app.press("escape")
  assert.equal(mdSurf2.selection, undefined)

  // Now verify File surface drag selection captures exact line range + quoted code!
  const codePath = join(tmpdir(), `bypane-sel-${process.pid}.ts`)
  writeFileSync(codePath, "const alpha = 1\nconst beta = alpha + 2\nexport default beta\n")
  try {
    store.present({
      id: "code",
      kind: "file",
      title: "sample.ts",
      path: codePath,
      origin: { mux: "rex", paneId: "block:test-origin" },
    })
    app.frame.redraw()
    app.settle()

    const codeHit = app.find("alpha + 2")
    assert.ok(codeHit, "Expected code snippet on screen")
    app.input(sgrDrag(codeHit.x, codeHit.y, codeHit.x + "alpha + 2".length - 1, codeHit.y))

    const fileSurf = store.get("code")
    assert.ok(fileSurf && fileSurf.kind === "file")
    assert.equal(fileSurf.selection?.text, "alpha + 2")
    assert.equal(fileSurf.selection?.startLine, 2)
    assert.equal(fileSurf.selection?.endLine, 2)

    app.press("n")
    app.type("make this configurable")
    app.press("enter")
    assert.equal(sent.length, 2)
    assert.ok(sent[1]!.includes(`${codePath}:2`))
    assert.ok(sent[1]!.includes('Quote: "alpha + 2"'))
    assert.ok(sent[1]!.includes("Note: make this configurable"))
  } finally {
    unlinkSync(codePath)
  }
})

test("bypane setup automatically registers and cleanly removes MCP across Claude, Codex, Antigravity, OpenCode, and Cursor", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-mcp-home-"))
  try {
    // Seed existing configs for all 5 harnesses to verify non-destructive merging!
    mkdirSync(join(fakeHome, ".claude"), { recursive: true })
    writeFileSync(
      join(fakeHome, ".claude.json"),
      JSON.stringify({ mcpServers: { existing: { type: "stdio", command: "foo", args: [] } }, otherKey: 42 }),
    )
    mkdirSync(join(fakeHome, ".codex"), { recursive: true })
    writeFileSync(join(fakeHome, ".codex", "config.toml"), '[mcp_servers.other]\ncommand = "bar"\n')
    mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true })
    writeFileSync(join(fakeHome, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { deja: { command: "deja", args: ["mcp"] } } }))
    mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true })
    writeFileSync(join(fakeHome, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { keenable: { type: "remote", url: "https://example.com" } } }))
    mkdirSync(join(fakeHome, ".cursor"), { recursive: true })

    let out = ""
    await runSetupWizard({
      yes: true,
      overrideHome: fakeHome,
      writeOut: (s) => {
        out += s
      },
      installCli: () => ({ status: "installed", via: "mock" }),
    })

    // All 5 harnesses should now report registered while preserving pre-existing servers!
    const targets = discoverMcpTargets(fakeHome)
    assert.equal(targets.length, 5)
    for (const t of targets) {
      assert.equal(t.detected, true, `Expected ${t.id} detected`)
      assert.equal(t.installed, true, `Expected ${t.id} registered`)
    }
    assert.ok(out.includes("MCP installed (claude)"))
    assert.ok(out.includes("MCP installed (codex)"))
    assert.ok(out.includes("MCP installed (agy)"))
    assert.ok(out.includes("MCP installed (opencode)"))
    assert.ok(out.includes("MCP installed (cursor)"))

    // Verify existing keys were preserved intact
    const claudeJson = JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8")) as {
      otherKey: number
      mcpServers: Record<string, { command: string; args: string[] }>
    }
    assert.equal(claudeJson.otherKey, 42)
    assert.ok(claudeJson.mcpServers.existing)
    assert.equal(claudeJson.mcpServers.bypane?.command, "bypane")
    assert.deepEqual(claudeJson.mcpServers.bypane?.args, ["mcp"])

    const codexToml = readFileSync(join(fakeHome, ".codex", "config.toml"), "utf8")
    assert.ok(codexToml.includes("[mcp_servers.other]"))
    assert.ok(codexToml.includes("[mcp_servers.bypane]"))

    const opencodeJson = JSON.parse(readFileSync(join(fakeHome, ".config", "opencode", "opencode.json"), "utf8")) as {
      mcp: Record<string, { type: string; command?: string[] }>
    }
    assert.ok(opencodeJson.mcp.keenable)
    assert.equal(opencodeJson.mcp.bypane?.type, "local")
    assert.deepEqual(opencodeJson.mcp.bypane?.command, ["bypane", "mcp"])

    // Clean removal removes ONLY bypane and leaves other entries intact
    for (const t of targets) {
      const rm = removeMcpTarget(t, fakeHome)
      assert.equal(rm.status, "removed")
    }
    const afterTargets = discoverMcpTargets(fakeHome)
    for (const t of afterTargets) {
      assert.equal(t.installed, false, `Expected ${t.id} removed`)
    }
    assert.ok(readFileSync(join(fakeHome, ".codex", "config.toml"), "utf8").includes("[mcp_servers.other]"))
    assert.ok(JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8")).mcpServers.existing)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test("Herdr native detection resolves tab-scoped session, caller origin, auto-dock, and header badge", () => {
  const prevEnv = {
    BYPANE_SESSION: process.env.BYPANE_SESSION,
    PHUX_TERMINAL_ID: process.env.PHUX_TERMINAL_ID,
    PHUX_SOCKET: process.env.PHUX_SOCKET,
    HERDR_ENV: process.env.HERDR_ENV,
    HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID,
    HERDR_TAB_ID: process.env.HERDR_TAB_ID,
    HERDR_PANE_ID: process.env.HERDR_PANE_ID,
  }
  try {
    delete process.env.BYPANE_SESSION
    delete process.env.PHUX_TERMINAL_ID
    delete process.env.PHUX_SOCKET
    process.env.HERDR_ENV = "1"
    process.env.HERDR_WORKSPACE_ID = "w2"
    process.env.HERDR_TAB_ID = "w2:t3"
    process.env.HERDR_PANE_ID = "w2:p5"

    const id = detectHerdrIdentity()
    assert.deepEqual(id, { workspaceId: "w2", tabId: "w2:t3", paneId: "w2:p5" })
    assert.equal(canAutoDock(), true)

    const session = resolveSessionKey()
    assert.equal(session, "herdr-w2_t3")

    const origin = detectCallerOrigin("agent")
    assert.equal(origin.mux, "herdr")
    assert.equal(origin.paneId, "w2:p5")
    assert.equal(origin.label, "agent")

    const store = new WorkspaceStore(session)
    store.present({ kind: "markdown", title: "Plan", content: "# Hello Herdr", origin })
    const ui = createBypaneUi(store, "/tmp/herdr-test.sock")
    const app = createTestApp({ view: ui.view, keys: ui.keys, columns: 80, rows: 20, theme: bypaneTheme })
    const header = app.screen()[0] ?? ""
    assert.ok(header.includes("agent · herdr"), `Expected 'agent · herdr' badge in header, got: ${header}`)
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("Ghostty native detection probes the caller surface, scopes session per tab, docks, pushes back, and focuses", () => {
  const prevEnv = {
    BYPANE_SESSION: process.env.BYPANE_SESSION,
    BYPANE_GHOSTTY: process.env.BYPANE_GHOSTTY,
    BYPANE_GHOSTTY_TTY: process.env.BYPANE_GHOSTTY_TTY,
    TERM_PROGRAM: process.env.TERM_PROGRAM,
    PHUX_TERMINAL_ID: process.env.PHUX_TERMINAL_ID,
    PHUX_SOCKET: process.env.PHUX_SOCKET,
    TMUX: process.env.TMUX,
    HERDR_ENV: process.env.HERDR_ENV,
    HERDR_PANE_ID: process.env.HERDR_PANE_ID,
    REX_BLOCK: process.env.REX_BLOCK,
    REX_SERVER: process.env.REX_SERVER,
  }
  const dir = mkdtempSync(join(tmpdir(), "bypane-ghostty-"))
  const ttyPath = join(dir, "tty")
  writeFileSync(ttyPath, "")
  const calls: { script: string; args: string[] }[] = []
  // Fake Ghostty: two tabs; the agent's surface (T-AGENT) reflects whatever OSC 2 title was last written to its tty.
  const titleOf = () => {
    const raw = readFileSync(ttyPath, "utf8")
    const m = [...raw.matchAll(/\x1b\]2;([^\x07]*)\x07/g)].pop()
    return m ? m[1] : "✳ Claude Code"
  }
  setGhosttyScriptRunner((script, args) => {
    calls.push({ script, args })
    if (script.includes("repeat with w in windows")) {
      return [
        `win-1\ttab-A\tT-OTHER\tzsh`,
        `win-1\ttab-B\tT-AGENT\t${titleOf()}`,
      ].join("\n")
    }
    if (script.includes("split origin")) return "T-NEW"
    if (script.includes("focused terminal")) return "win-1\ttab-A\tT-OTHER"
    return ""
  })
  try {
    for (const k of ["BYPANE_SESSION", "PHUX_TERMINAL_ID", "PHUX_SOCKET", "TMUX", "HERDR_ENV", "HERDR_PANE_ID", "REX_BLOCK", "REX_SERVER"]) delete process.env[k]
    process.env.BYPANE_GHOSTTY = "1"
    process.env.TERM_PROGRAM = "ghostty"
    process.env.BYPANE_GHOSTTY_TTY = ttyPath

    const id = detectGhosttyIdentity()
    assert.deepEqual(id, { windowId: "win-1", tabId: "tab-B", terminalId: "T-AGENT" })
    assert.equal(titleOf(), "✳ Claude Code", "probe title must be restored")
    assert.equal(canAutoDock(), true)
    assert.equal(resolveSessionKey(), "ghostty-tab-B")

    const origin = detectCallerOrigin("agent")
    assert.equal(origin.mux, "ghostty")
    assert.equal(origin.paneId, "T-AGENT")

    const docked = autoDockPane("ghostty-tab-B")
    assert.equal(docked.ok, true)
    assert.equal(docked.via, "ghostty")
    const split = calls.find((c) => c.script.includes("split origin"))
    assert.ok(split)
    assert.equal(split.args[0], "T-AGENT")
    assert.equal(split.args[1], "right")
    assert.match(split.args[2] ?? "", /^'[^']+' .*'--session' 'ghostty-tab-B'$/)
    assert.equal(split.args[4], "BYPANE_SESSION=ghostty-tab-B")

    const sent = sendToOriginPane(origin, "[bypane · Plan]\r\nNote: hi")
    assert.equal(sent.ok, true)
    const input = calls.find((c) => c.script.includes("input text"))
    assert.deepEqual(input?.args, ["T-AGENT", "[bypane · Plan]\nNote: hi\n\n"])

    assert.equal(focusOriginPane(origin).ok, true)
    assert.deepEqual(calls.find((c) => c.script.includes("to focus terminal"))?.args, ["T-AGENT"])

    const store = new WorkspaceStore("ghostty-tab-B")
    store.present({ kind: "markdown", title: "Plan", content: "# Hello Ghostty", origin })
    const ui = createBypaneUi(store, "/tmp/ghostty-test.sock")
    const app = createTestApp({ view: ui.view, keys: ui.keys, columns: 80, rows: 20, theme: bypaneTheme })
    assert.ok((app.screen()[0] ?? "").includes("agent · ghostty"))
  } finally {
    setGhosttyScriptRunner(null)
    rmSync(dir, { recursive: true, force: true })
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test("Activity aggregator folds bursts, deduplicates edits, infers phases, branches subagents, and suppresses hook/agent duplicates", () => {
  const cwd = process.cwd()
  const base = createDemoActivityEvents(cwd)
  // Add a redundant agent-pushed edit matching a hook edit within 5s (should be deduplicated)
  // plus an agent-pushed semantic note (should be preserved!).
  const events = [
    ...base,
    {
      id: "dup-agent-edit",
      ts: base[4]!.ts + 500,
      source: "agent" as const,
      harness: "agent",
      kind: "edit" as const,
      title: "Edit src/multiplexer.ts",
      path: base[4]!.path,
      added: 34,
      removed: 8,
      cwd,
    },
  ]

  const agg = aggregateActivity(events)
  assert.equal(agg.stats.hooksActive, true)
  assert.deepEqual(agg.stats.harnesses, ["claude"])
  assert.equal(agg.stats.running, 0)
  assert.equal(agg.stats.filesEdited, 5)
  assert.equal(agg.stats.subagents, 1)
  assert.equal(agg.stats.testsFailed, 1)
  assert.equal(agg.stats.testsPassed, 1)

  // Verify auto-inferred phase progression: Explore -> Build -> Verify -> Fix -> Verify -> Ship
  const phases = agg.rows.filter((r) => r.rowType === "phase").map((r) => r.phase)
  assert.deepEqual(phases, ["Explore", "Build", "Verify", "Fix", "Verify", "Ship"])

  // Verify the 6 consecutive Edit calls folded into one 5-file group with multiplexer.ts coalesced (x2).
  const editGroup = agg.rows.find((r) => r.title === "Updated 5 files")
  assert.ok(editGroup)
  assert.equal(editGroup.collapsible, true)
  assert.equal(editGroup.children.length, 5)
  const muxChild = editGroup.children.find((c) => c.displayPath === "src/multiplexer.ts")
  assert.ok(muxChild)
  assert.equal(muxChild.count, 2)
  assert.equal(muxChild.added, 48)
  assert.equal(muxChild.removed, 12)
  // Non-lockfile chips are ordered ahead of lockfiles.
  assert.equal(editGroup.artifacts[0]?.label, "multiplexer.ts +48 -12")
  assert.equal(editGroup.artifacts[editGroup.artifacts.length - 1]?.label, "package-lock.json +2 -2")

  // Subagent opened lane 1, ran child work on lane 1, and merged cleanly.
  const subStart = agg.rows.find((r) => r.rowType === "branch_start")
  const subWork = agg.rows.find((r) => r.lane === 1 && r.rowType === "group")
  const subEnd = agg.rows.find((r) => r.rowType === "branch_end")
  assert.ok(subStart && subWork && subEnd)
  assert.equal(subStart.lane, 1)
  assert.equal(subEnd.lane, 1)

  // Files view puts edited non-lockfiles first by change magnitude, followed by read-only files.
  assert.equal(agg.files[0]?.displayPath, "src/multiplexer.ts")
  assert.equal(agg.files[0]?.edits, 3)
  assert.equal(agg.files[0]?.added, 54)
})

test("Activity TUI expands folded groups, opens files on Enter, switches Milestones/Files/All, filters, and quotes steps", () => {
  const cwd = process.cwd()
  const store = new WorkspaceStore("test-activity-ui")
  store.present({
    id: "activity",
    kind: "activity",
    title: "Activity",
    events: createDemoActivityEvents(cwd),
    origin: { mux: "rex", paneId: "block:act-origin", label: "claude", cwd },
    focus: true,
  })

  const sent: string[] = []
  const ui = createBypaneUi(store, "/tmp/test-act.sock", {
    onSendFeedback: (_s, summary) => {
      sent.push(summary)
      return { ok: true, via: "mock-rex" }
    },
  })
  const app = createTestApp({ columns: 86, rows: 28, mouse: true, theme: bypaneTheme, view: ui.view, keys: ui.keys })

  const initial = app.screen().join("\n")
  assert.ok(initial.includes("Milestones"))
  assert.ok(initial.includes("hooks · claude"))
  assert.ok(initial.includes("Updated 5 files +94 -21"))
  assert.ok(initial.includes("├─╮"))
  assert.ok(initial.includes("├─╯"))
  assert.ok(initial.includes("[1 of 20 failed]"))
  assert.ok(initial.includes("[20/20 passed]"))

  // Navigate up to "Updated 5 files", expand with Space, move to first child (src/multiplexer.ts), open with Enter.
  for (let i = 0; i < 7; i++) app.press("up")
  app.press("space")
  const expanded = app.screen().join("\n")
  assert.ok(expanded.includes("├─ src/multiplexer.ts"))
  assert.ok(expanded.includes("└─ package-lock.json"))

  app.press("down")
  app.press("enter")
  const activeAfterOpen = store.activeSurface()
  assert.ok(activeAfterOpen && activeAfterOpen.kind === "file")
  assert.equal(activeAfterOpen.title, "multiplexer.ts")

  // Switch back to Activity tab with '1', press 'v' -> Files view, press 'v' -> All view.
  app.press("1")
  app.press("v")
  const filesScreen = app.screen().join("\n")
  assert.ok(filesScreen.includes("M src/multiplexer.ts"))
  assert.ok(filesScreen.includes("+54 -14"))

  app.press("v")
  const allScreen = app.screen().join("\n")
  assert.ok(allScreen.includes("Read src/multiplexer.ts"))

  // Switch back to Milestones, filter with '/', then quote-comment highlighted step with Ctrl+E.
  app.press("v")
  app.press("/")
  app.type("failed")
  app.press("enter")
  const filtered = app.screen().join("\n")
  assert.ok(filtered.includes("1 of 20 failed"))
  assert.ok(!filtered.includes("Updated 5 files"))

  app.press("ctrl+e")
  app.type("Check this failure first")
  app.press("enter")
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes("Verify · Test suite [1 of 20 failed]"))
  assert.ok(sent[0]!.includes("Note: Check this failure first"))

  // Command/test row without stdout detail (like agy PostToolUse): Space expands command inline, Enter opens full detail tab!
  const cmdStore = new WorkspaceStore("test-activity-cmd")
  const longCmd = "cd /home/exedev/dev/bypane && npm run typecheck && npm run build && npm test"
  cmdStore.present({
    id: "activity",
    kind: "activity",
    title: "Activity",
    events: [
      { id: "r1", ts: 1000, source: "hook", harness: "agy", kind: "read", title: "Read a.ts", path: join(cwd, "src/cli.ts"), cwd },
      { id: "r2", ts: 1100, source: "hook", harness: "agy", kind: "read", title: "Read b.ts", path: join(cwd, "src/ui.ts"), cwd },
      { id: "r3", ts: 1200, source: "hook", harness: "agy", kind: "read", title: "Check git status", command: "git status --short", cwd },
      { id: "t1", ts: 2000, source: "hook", harness: "agy", kind: "test", status: "done", title: "Typecheck, rebuild dist, and run all 24 tests", command: longCmd, cwd },
    ],
    focus: true,
  })
  const cmdUi = createBypaneUi(cmdStore, "/tmp/test-cmd.sock")
  const cmdApp = createTestApp({ columns: 76, rows: 30, theme: bypaneTheme, view: cmdUi.view, keys: cmdUi.keys })
  const beforeCmd = cmdApp.screen().join("\n")
  assert.ok(beforeCmd.includes("Explored 2 files, 1 cmd"), "Mixed read burst must distinguish files vs commands")
  assert.ok(beforeCmd.includes("npm test"), "Bottom detail sheet must wrap long commands instead of truncating")

  // Space expands the command inline on the rail.
  cmdApp.press("space")
  const expandedCmd = cmdApp.screen().join("\n")
  assert.ok(expandedCmd.includes("✓ Typecheck, rebuild dist, and run all 24 tests"))
  assert.ok(expandedCmd.includes("$ cd /home/exedev/dev/bypane"))

  // Enter opens a full inspectable Markdown detail tab with the complete command.
  cmdApp.press("enter")
  const detailSurf = cmdStore.activeSurface()
  assert.ok(detailSurf && detailSurf.kind === "markdown" && detailSurf.id === "activity-detail")
  assert.ok(detailSurf.content.includes(longCmd))
  assert.ok(detailSurf.content.includes("# Typecheck, rebuild dist, and run all 24 tests"))
})

test("4-harness hooks install non-destructively across Claude, Codex, agy, OpenCode, remove cleanly, and parse all payloads", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-hooks-test-"))
  try {
    mkdirSync(join(fakeHome, ".claude"), { recursive: true })
    mkdirSync(join(fakeHome, ".codex"), { recursive: true })
    mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true })
    mkdirSync(join(fakeHome, ".config", "opencode", "plugins"), { recursive: true })

    // Pre-existing third-party hooks that must remain untouched.
    writeFileSync(
      join(fakeHome, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "/other/tool.sh" }] }],
        },
      }),
      "utf8",
    )
    writeFileSync(
      join(fakeHome, ".codex", "hooks.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [{ hooks: [{ type: "command", command: "/other/codex.sh" }] }],
        },
      }),
      "utf8",
    )
    writeFileSync(
      join(fakeHome, ".gemini", "config", "hooks.json"),
      JSON.stringify({
        rex: { SessionStart: [{ type: "command", command: "/other/rex.sh" }] },
      }),
      "utf8",
    )

    const out: string[] = []
    await runSetupWizard({
      yes: true,
      skipInstall: true,
      overrideHome: fakeHome,
      writeOut: (s) => out.push(s),
    })

    const targets = discoverHookTargets(fakeHome)
    assert.equal(targets.every((t) => t.detected && t.installed), true)

    // Verify existing hooks preserved AND agy deliberately omits PreToolUse.
    const claudeCfg = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8")) as {
      hooks: Record<string, unknown[]>
    }
    assert.equal(claudeCfg.hooks.PostToolUse?.length, 2)
    assert.ok(JSON.stringify(claudeCfg.hooks.PostToolUse).includes("/other/tool.sh"))

    const codexCfg = JSON.parse(readFileSync(join(fakeHome, ".codex", "hooks.json"), "utf8")) as {
      hooks: Record<string, unknown[]>
    }
    assert.equal(codexCfg.hooks.PostToolUse?.length, 2)
    assert.ok(JSON.stringify(codexCfg.hooks.PostToolUse).includes("/other/codex.sh"))

    const agyCfg = JSON.parse(readFileSync(join(fakeHome, ".gemini", "config", "hooks.json"), "utf8")) as Record<
      string,
      Record<string, unknown>
    >
    assert.ok(agyCfg.rex?.SessionStart, "Pre-existing agy hooks must be preserved")
    assert.ok(agyCfg.bypane?.PostToolUse)
    assert.equal(agyCfg.bypane?.PreToolUse, undefined, "agy hook must never override PreToolUse permission decisions")

    const ocPlugin = readFileSync(join(fakeHome, ".config", "opencode", "plugins", "bypane-activity.js"), "utf8")
    assert.ok(ocPlugin.includes("tool.execute.after"))

    // Verify clean removal leaves third-party hooks intact.
    for (const t of targets) {
      assert.equal(removeHookTarget(t).status, "removed")
    }
    assert.equal(discoverHookTargets(fakeHome).every((t) => !t.installed), true)
    const claudeAfter = JSON.parse(readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8")) as {
      hooks: Record<string, unknown[]>
    }
    assert.equal(claudeAfter.hooks.PostToolUse?.length, 1)
    assert.ok(JSON.stringify(claudeAfter.hooks.PostToolUse).includes("/other/tool.sh"))

    // Verify payload parsing across all 4 harnesses.
    const claudeEdit = parseHarnessHookPayload("claude", {
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_use_id: "tu_1",
      cwd: "/repo",
      tool_input: { file_path: "src/a.ts", old_string: "a\nb", new_string: "a\nc\nd" },
    })
    assert.equal(claudeEdit.events.length, 1)
    assert.equal(claudeEdit.events[0]?.kind, "edit")
    assert.equal(claudeEdit.events[0]?.added, 2)
    assert.equal(claudeEdit.events[0]?.removed, 1)

    // Self-calls to bypane MCP/CLI are filtered out.
    const selfCall = parseHarnessHookPayload("claude", {
      hook_event_name: "PostToolUse",
      tool_name: "mcp__bypane__bypane_state",
      tool_input: {},
    })
    assert.equal(selfCall.events.length, 0)

    // Codex apply_patch parses multiple files + diff counts.
    const codexPatch = parseHarnessHookPayload("codex", {
      hook_event_name: "PostToolUse",
      tool_name: "apply_patch",
      cwd: "/repo",
      tool_input: {
        patch: [
          "*** Begin Patch",
          "*** Update File: src/x.ts",
          "@@",
          "-old",
          "+new1",
          "+new2",
          "*** Add File: src/y.ts",
          "+export const y = 1",
          "*** End Patch",
        ].join("\n"),
      },
    })
    assert.equal(codexPatch.events.length, 2)
    assert.equal(codexPatch.events[0]?.added, 2)
    assert.equal(codexPatch.events[0]?.removed, 1)
    assert.equal(codexPatch.events[1]?.added, 1)

    // Antigravity (agy) camelCase contract.
    const agyEdit = parseHarnessHookPayload("agy", {
      hookEventName: "PostToolUse",
      cwd: "/repo",
      toolCall: {
        id: "call_1",
        name: "edit_file",
        args: { Path: "/repo/src/z.ts", Edits: [{ Target: "x", Replacement: "x\ny" }] },
      },
    })
    assert.equal(agyEdit.events.length, 1)
    assert.equal(agyEdit.events[0]?.kind, "edit")
    assert.equal(agyEdit.events[0]?.added, 1)

    const agySelf = parseHarnessHookPayload("agy", {
      hookEventName: "PostToolUse",
      toolCall: { id: "call_2", name: "call_mcp_tool", args: { ServerName: "bypane", ToolName: "bypane_present" } },
    })
    assert.equal(agySelf.events.length, 0)

    // OpenCode plugin payload including child subagent session.
    const ocTool = parseHarnessHookPayload("opencode", {
      event: "tool.execute.after",
      tool: "bash",
      callID: "oc_1",
      sessionID: "child-1",
      parentID: "root-1",
      args: { command: "npm test" },
      output: "ℹ tests 12\nℹ pass 12\nℹ fail 0",
      exitCode: 0,
      cwd: "/repo",
    })
    assert.equal(ocTool.events.length, 1)
    assert.equal(ocTool.events[0]?.kind, "test")
    assert.equal(ocTool.events[0]?.branchId, "child-1")
    const ocAgg = aggregateActivity(ocTool.events)
    assert.equal(ocAgg.rows.find((r) => r.kind === "test")?.artifacts[0]?.label, "12/12 passed")
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test("Hook ingestion buffers silently without auto-docking, hydrates cleanly, and auto-negotiates MCP activityMode", async () => {
  const session = `bypane-act-e2e-${process.pid}-${Date.now()}`
  const spoolPath = activitySpoolPathFor(session)
  try {
    // 1. Hook event arrives BEFORE bypane is open: buffers silently, never auto-docks.
    const hookRes = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_use_id: "tu_buf_1",
        cwd: process.cwd(),
        tool_input: { file_path: "src/cli.ts", old_string: "a", new_string: "a\nb" },
      }),
      session,
    )
    assert.equal(hookRes.count, 1)
    assert.equal(hookRes.deliveredLive, false)
    assert.equal(readActivitySpool(session).length, 1)

    // 2. Agent calls bypane_activity without open:true -> spools silently & self-negotiates hooksActive=true!
    const mcpBuffered = await handleMcpToolCall(
      session,
      "bypane_activity",
      { kind: "note", title: "Refactoring CLI flags" },
      false,
    )
    assert.equal(mcpBuffered.isError, false)
    const bufData = JSON.parse(mcpBuffered.text) as Record<string, unknown>
    assert.equal(bufData.deliveredLive, false)
    assert.equal(bufData.hooksActive, true)
    assert.equal(bufData.activityMode, "hooks")
    assert.ok(typeof bufData.hint === "string" && bufData.hint.includes("hooks"))

    // 3. Companion pane opens later -> hydrates spool and receives live hook + MCP events without duplicates!
    const store = new WorkspaceStore(session)
    store.ingestActivity(readActivitySpool(session), { focus: true })
    assert.equal(store.surfaces.length, 1)

    const server = startIpcServer(session, createIpcHandler(store, () => null, () => {}))
    try {
      const liveHook = await ingestHookPayload(
        "claude",
        JSON.stringify({
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_use_id: "tu_live_1",
          cwd: process.cwd(),
          tool_input: { command: "npm test" },
          tool_response: { stdout: "# tests 20\n# pass 20\n# fail 0", exit_code: 0 },
        }),
        session,
      )
      assert.equal(liveHook.deliveredLive, true)

      const stateRes = await handleMcpToolCall(session, "bypane_state", {}, false)
      assert.equal(stateRes.isError, false)
      const stateData = JSON.parse(stateRes.text) as Record<string, unknown>
      assert.equal(stateData.hooksActive, true)
      assert.equal(stateData.activityMode, "hooks")

      const act = store.get("activity")
      assert.ok(act && act.kind === "activity")
      assert.equal(act.events.length, 3)
    } finally {
      server.close()
    }
  } finally {
    try {
      unlinkSync(spoolPath)
    } catch {
      // Ignore if already removed.
    }
    clearActivityAutoOpen(session)
  }
})

test("Hook auto-open triggers once on first substantive event, stays closed after dismiss, and obeys auto-open off", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "bypane-autoopen-test-"))
  const session = `bypane-autoopen-${process.pid}-${Date.now()}`
  const prevEnv = process.env.BYPANE_ACTIVITY_AUTODOCK
  delete process.env.BYPANE_ACTIVITY_AUTODOCK
  const dockCalls: string[] = []
  const mockDock = (s: string) => {
    dockCalls.push(s)
    return { ok: true, via: "mock-rex" }
  }
  try {
    // 1. Read-only lookup never pops open a pane.
    const r1 = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        cwd: process.cwd(),
        tool_input: { file_path: "src/cli.ts" },
      }),
      session,
      { overrideHome: fakeHome, onAutoDock: mockDock },
    )
    assert.equal(r1.autoOpened, false)
    assert.equal(dockCalls.length, 0)

    // 2. First substantive Edit auto-opens once.
    const r2 = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        cwd: process.cwd(),
        tool_input: { file_path: "src/cli.ts", old_string: "a", new_string: "a\nb" },
      }),
      session,
      { overrideHome: fakeHome, onAutoDock: mockDock },
    )
    assert.equal(r2.autoOpened, true)
    assert.deepEqual(dockCalls, [session])
    assert.equal(existsSync(activityAutoOpenedPathFor(session)), true)

    // 3. Subsequent substantive event after dismiss (still no socket) never re-opens in the same session.
    const r3 = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        cwd: process.cwd(),
        tool_input: { command: "npm test" },
      }),
      session,
      { overrideHome: fakeHome, onAutoDock: mockDock },
    )
    assert.equal(r3.autoOpened, false)
    assert.equal(dockCalls.length, 1)

    // 4. Disabling via `bypane hooks auto-open off` persists activityAutoDock: false and prevents future auto-opens.
    clearActivityAutoOpen(session)
    assert.equal(runHooksSubcommand("auto-open", {}, fakeHome, ["off"]), 0)
    assert.equal(loadConfig(fakeHome).activityAutoDock, false)

    const r4 = await ingestHookPayload(
      "claude",
      JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        cwd: process.cwd(),
        tool_input: { file_path: "src/ui.ts", old_string: "x", new_string: "y" },
      }),
      session,
      { overrideHome: fakeHome, onAutoDock: mockDock },
    )
    assert.equal(r4.autoOpened, false)
    assert.equal(dockCalls.length, 1)

    // Re-enabling works cleanly too.
    assert.equal(runHooksSubcommand("auto-open", {}, fakeHome, ["on"]), 0)
    assert.equal(loadConfig(fakeHome).activityAutoDock, true)
  } finally {
    if (prevEnv === undefined) delete process.env.BYPANE_ACTIVITY_AUTODOCK
    else process.env.BYPANE_ACTIVITY_AUTODOCK = prevEnv
    rmSync(fakeHome, { recursive: true, force: true })
    clearActivityAutoOpen(session)
    try {
      unlinkSync(activitySpoolPathFor(session))
    } catch {
      // Ignore.
    }
  }
})

test("socketPathFor caps Unix socket paths at MAX_SOCKET_PATH_BYTES", async () => {
  const root = mkdtempSync(join(tmpdir(), "bypane-sock-test-"))
  try {
    // 1. Short session keeps its readable filename when the full path fits.
    const shortDir = join(root, "s")
    mkdirSync(shortDir, { recursive: true })
    const shortPath = socketPathFor("work", shortDir)
    assert.ok(shortPath.endsWith("/work.sock"))
    assert.ok(Buffer.byteLength(shortPath, "utf8") <= MAX_SOCKET_PATH_BYTES)

    // 2. Long Rex-style UUID session in a ~49-byte macOS-like tmpdir hashes to <12hex>.sock.
    const macLikeBase = join(root, "a".repeat(Math.max(1, 49 - root.length - 1)))
    mkdirSync(macLikeBase, { recursive: true })
    const rexSession = "rex-window_01a2522f-e799-75d4-90e7-5fe2a2c3c77d"
    const rexPath = socketPathFor(rexSession, macLikeBase)
    assert.ok(Buffer.byteLength(rexPath, "utf8") <= MAX_SOCKET_PATH_BYTES)
    assert.match(rexPath, /\/[0-9a-f]{12}\.sock$/)
    assert.equal(rexPath, socketPathFor(rexSession, macLikeBase))

    // Two distinct sessions sharing the same first 72 characters produce distinct hashed paths.
    const longA = `${"x".repeat(72)}-a`
    const longB = `${"x".repeat(72)}-b`
    assert.notEqual(socketPathFor(longA, macLikeBase), socketPathFor(longB, macLikeBase))

    // 3. Extremely long baseDir (> 85 bytes) falls back to /tmp/bypane-<uid>/<12hex>.sock.
    const deepBase = join(root, "d".repeat(30), "e".repeat(30), "f".repeat(30))
    mkdirSync(deepBase, { recursive: true })
    const fallbackPath = socketPathFor(rexSession, deepBase)
    assert.ok(Buffer.byteLength(fallbackPath, "utf8") <= MAX_SOCKET_PATH_BYTES)
    assert.ok(fallbackPath.startsWith("/tmp/bypane-"))
    assert.match(fallbackPath, /\/[0-9a-f]{12}\.sock$/)

    // 4. Real IPC server + client round-trip works with a Rex-length UUID session key.
    const liveSession = `rex-window_01a2522f-e799-75d4-90e7-${String(process.pid).padStart(12, "0")}`
    const server = startIpcServer(liveSession, (req) => ({ id: req.id, ok: true, data: { pong: true } }))
    try {
      assert.ok(Buffer.byteLength(server.path, "utf8") <= MAX_SOCKET_PATH_BYTES)
      const res = await sendIpc(liveSession, { id: "ping-1", op: "ping" }, { autoDock: false, timeoutMs: 2000 })
      assert.equal(res.ok, true)
    } finally {
      server.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
