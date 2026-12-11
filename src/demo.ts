import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { deflateSync } from "node:zlib"
import { createDemoActivityEvents } from "./activity.ts"
import type { WorkspaceStore } from "./state.ts"

/** Generates a crisp synthetic PNG gradient + geometric card so the demo works anywhere offline. */
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

export function createDemoPng(width = 160, height = 96): Uint8Array {
  const stride = width * 4
  const raw = new Uint8Array(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0
    for (let x = 0; x < width; x++) {
      const i = rowStart + 1 + x * 4
      const nx = x / width
      const ny = y / height
      // Clean dark-slate backdrop with soft indigo/mint radial glow and crisp frame accents
      const dx1 = nx - 0.32
      const dy1 = ny - 0.42
      const g1 = Math.exp(-(dx1 * dx1 + dy1 * dy1) * 9)
      const dx2 = nx - 0.72
      const dy2 = ny - 0.62
      const g2 = Math.exp(-(dx2 * dx2 + dy2 * dy2) * 10)
      let r = 18 + g1 * 90 + g2 * 35
      let g = 22 + g1 * 125 + g2 * 175
      let b = 34 + g1 * 215 + g2 * 120
      // Subtle geometric rings
      const dist = Math.hypot((nx - 0.5) * (width / height), ny - 0.5)
      if (Math.abs(dist - 0.28) < 0.015 || Math.abs(dist - 0.14) < 0.012) {
        r = 225
        g = 236
        b = 255
      }
      raw[i] = Math.min(255, Math.round(r))
      raw[i + 1] = Math.min(255, Math.round(g))
      raw[i + 2] = Math.min(255, Math.round(b))
      raw[i + 3] = 255
    }
  }

  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, width)
  dv.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const idat = deflateSync(raw)

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const c1 = pngChunk("IHDR", ihdr)
  const c2 = pngChunk("IDAT", idat)
  const c3 = pngChunk("IEND", new Uint8Array(0))
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length)
  let off = 0
  for (const part of [sig, c1, c2, c3]) {
    out.set(part, off)
    off += part.length
  }
  return out
}

const DEMO_CODE_SNIPPET = `export interface CanaryPolicy {
  replicas: number
  canaryPct: number
  region: "us-east" | "eu-west" | "global"
  autoRollback: boolean
}

export interface RolloutGuard {
  maxErrorRatePct: number
  maxP99LatencyMs: number
  minBakeSeconds: number
}

export function shouldHaltCanary(
  policy: CanaryPolicy,
  guard: RolloutGuard,
  metrics: { errorRatePct: number; p99Ms: number },
): { halt: boolean; reason?: string } {
  if (!policy.autoRollback) return { halt: false }
  if (metrics.errorRatePct > guard.maxErrorRatePct) {
    return {
      halt: true,
      reason: \`5xx \${metrics.errorRatePct}% > \${guard.maxErrorRatePct}%\`,
    }
  }
  if (metrics.p99Ms > guard.maxP99LatencyMs) {
    return {
      halt: true,
      reason: \`p99 \${metrics.p99Ms}ms > \${guard.maxP99LatencyMs}ms\`,
    }
  }
  return { halt: false }
}
`

export function loadDemoSurfaces(store: WorkspaceStore): void {
  const demoCodePath = join(tmpdir(), `bypane-demo-rollout-${process.getuid?.() ?? 0}.ts`)
  try {
    writeFileSync(demoCodePath, DEMO_CODE_SNIPPET, "utf8")
  } catch {
    // Ignore if tmp write fails; inline content still renders cleanly.
  }

  const springAppPath = fileURLToPath(new URL("../examples/spring-studio.ts", import.meta.url))

  store.present({
    id: "demo-plan",
    kind: "markdown",
    title: "Plan",
    focus: true,
    origin: { mux: "standalone", label: "demo-agent" },
    content: [
      "# bypane v0.6 Release Checklist",
      "",
      "Drag-select any phrase to quote-comment with **`n`**, toggle tasks with **Space** (or click), or press **`s`** to push feedback straight back to your agent pane.",
      "",
      "- [x] Generative UIs (`bypane ui`) & custom `tui-sdk` apps (`bypane app`)",
      "- [x] Drag-to-quote Markdown & code review with state-scoped notes",
      "- [ ] Review `shouldHaltCanary` on tab `2` (`rollout.ts`)",
      "- [ ] Tune canary rollout on tab `3` & spring physics on tab `4`",
      "- [ ] Confirm rollout target on tab `7` (`Deploy`)",
      "",
      "## Tabs in this demo",
      "",
      "1. **Release Plan** — Markdown + interactive checklist",
      "2. **rollout.ts** — Code review with line highlights & drag-to-quote",
      "3. **Rollout Tuner** — Declarative generative UI (`bypane ui`)",
      "4. **Spring Studio** — Custom 30 fps `tui-sdk` app (`bypane app`)",
      "5. **Timeline** — Interactive Gantt waterfall (`bypane ui`)",
      "6. **Benchmarks** — Live `/` filter & `r` sort table",
      "7. **Deploy** — Human-only decision gate (`bypane ask`)",
    ].join("\n"),
  })

  store.present({
    id: "demo-code",
    kind: "file",
    title: "rollout.ts",
    path: demoCodePath,
    content: DEMO_CODE_SNIPPET,
    highlightStart: 14,
    highlightEnd: 33,
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
  })

  store.present({
    id: "demo-tuner",
    kind: "ui",
    title: "Tuner",
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
    state: {
      replicas: 4,
      canaryPct: 20,
      region: "us-east",
      autoRollback: true,
    },
    root: {
      type: "col",
      gap: 1,
      children: [
        {
          type: "row",
          gap: 1,
          children: [
            {
              type: "box",
              title: "Est. Cost",
              child: {
                type: "stat",
                label: "{{replicas}} pods · {{region}}",
                value: "${{replicas * 38}}/mo",
                delta: "{{region == 'global' ? '+2x edge' : 'single region'}}",
                tone: "{{replicas > 10 ? 'warn' : 'primary'}}",
              },
            },
            {
              type: "box",
              title: "Projected p99",
              child: {
                type: "stat",
                label: "at {{canaryPct}}% traffic",
                value: "{{round(14 + 48 / sqrt(replicas))}} ms",
                delta: "{{autoRollback ? 'guard ON' : 'guard OFF'}}",
                tone: "{{replicas >= 4 ? 'success' : 'warn'}}",
              },
            },
            {
              type: "box",
              title: "Blast Radius",
              child: {
                type: "meter",
                label: "Canary exposure",
                value: "{{canaryPct}}",
                min: 0,
                max: 100,
                format: "{{percent}}%",
                tone: "{{canaryPct > 50 ? 'warn' : 'success'}}",
              },
            },
          ],
        },
        {
          type: "box",
          title: "Controls (Tab to focus · ←/→ or drag sliders)",
          children: [
            {
              type: "slider",
              bind: "replicas",
              label: "Replicas",
              min: 1,
              max: 16,
              step: 1,
              unit: "pods",
            },
            {
              type: "slider",
              bind: "canaryPct",
              label: "Canary traffic",
              min: 5,
              max: 100,
              step: 5,
              unit: "%",
            },
            {
              type: "segmented",
              bind: "region",
              label: "Region",
              options: [
                { value: "us-east", label: "us-east" },
                { value: "eu-west", label: "eu-west" },
                { value: "global", label: "global" },
              ],
            },
            {
              type: "toggle",
              bind: "autoRollback",
              label: "Auto-rollback on error spike",
              description: "halts rollout if 5xx > 0.5%",
            },
          ],
        },
        {
          type: "chart",
          title: "Simulated p99 Latency Curve",
          unit: "ms",
          min: 0,
          max: 80,
          series: [
            {
              name: "p99",
              color: "#7aa2ff",
              values: {
                points: 24,
                expr: "round(14 + (48 / sqrt(replicas)) * (0.65 + 0.55 * t) + sin(t * 9) * 1.6, 1)",
              },
            },
            {
              name: "p50",
              color: "#5fd787",
              values: {
                points: 24,
                expr: "round(6 + (16 / sqrt(replicas)) * (0.75 + 0.35 * t), 1)",
              },
            },
          ],
        },
        {
          type: "row",
          gap: 1,
          children: [
            {
              type: "button",
              action: "preset-safe",
              label: "Safe Default",
              set: { replicas: 4, canaryPct: 10, region: "us-east", autoRollback: true },
            },
            {
              type: "button",
              action: "preset-scale",
              label: "High Scale",
              set: { replicas: 12, canaryPct: 50, region: "global", autoRollback: true },
            },
            {
              type: "button",
              action: "apply",
              label: "Apply Rollout",
              variant: "primary",
              submit: true,
            },
          ],
        },
      ],
    },
  })

  store.present({
    id: "demo-spring",
    kind: "app",
    title: "Spring",
    path: springAppPath,
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
  })

  store.present({
    id: "demo-timeline",
    kind: "ui",
    title: "Timeline",
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
    state: {
      stage: "canary",
    },
    root: {
      type: "col",
      gap: 1,
      children: [
        {
          type: "box",
          title: "Pipeline Waterfall (↑/↓ or click stage to inspect)",
          child: {
            type: "timeline",
            bind: "stage",
            mode: "gantt",
            unit: "s",
            min: 0,
            max: 120,
            items: [
              {
                id: "typecheck",
                label: "Typecheck & Lint",
                status: "done",
                start: 0,
                end: 14,
                meta: "14s",
                detail: "tsc --noEmit passed across 12 source files with 0 warnings.",
              },
              {
                id: "build",
                label: "scriptc Native Build",
                status: "done",
                start: 14,
                end: 36,
                meta: "22s",
                detail: "Compiled 1.9 MB native binary (darwin-arm64 + linux-x64).",
              },
              {
                id: "tests",
                label: "Headless TUI Suite",
                status: "done",
                start: 36,
                end: 58,
                meta: "22s",
                detail: "All createTestApp, IPC socket, MCP, and gate tests green.",
              },
              {
                id: "canary",
                label: "Canary Rollout (20%)",
                status: "active",
                start: 58,
                end: 94,
                meta: "live",
                detail: "Monitoring p99 latency (0.25 ms) and error rate (0.00%) across canary nodes.",
              },
              {
                id: "global",
                label: "Global Promotion",
                status: "pending",
                start: 94,
                end: 120,
                meta: "queued",
                detail: "Awaiting human approval or automated canary bake completion.",
              },
            ],
          },
        },
        {
          type: "box",
          title: "Selected Stage · {{stage_item.label}}",
          children: [
            {
              type: "row",
              gap: 2,
              children: [
                {
                  type: "stat",
                  label: "Status",
                  value: "{{upper(stage_item.status)}}",
                  tone: "{{stage_item.status == 'done' ? 'success' : stage_item.status == 'active' ? 'primary' : 'muted'}}",
                },
                {
                  type: "stat",
                  label: "Window",
                  value: "{{stage_item.start}}s → {{stage_item.end}}s",
                  delta: "{{stage_item.end - stage_item.start}}s span",
                  tone: "code",
                },
              ],
            },
            {
              type: "text",
              content: "{{stage_item.detail}}",
              tone: "default",
            },
          ],
        },
        {
          type: "meter",
          label: "Overall release progress",
          value: 72,
          min: 0,
          max: 100,
          format: "{{percent}}% complete",
          tone: "primary",
        },
      ],
    },
  })

  store.present({
    id: "demo-table",
    kind: "table",
    title: "Bench",
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
    columns: [
      { key: "runtime", label: "Runtime", width: 18 },
      { key: "startup", label: "Startup", align: "right", width: 10 },
      { key: "memory", label: "Peak RAM", align: "right", width: 10 },
      { key: "binary", label: "Size", align: "right", width: 10 },
      { key: "notes", label: "Notes" },
    ],
    rows: [
      { id: "scriptc", runtime: "bypane (scriptc)", startup: "1.8 ms", memory: "3.9 MB", binary: "1.9 MB", notes: "Native binary, zero runtime" },
      { id: "node24", runtime: "bypane (Node 24)", startup: "89 ms", memory: "96 MB", binary: "123 MB", notes: "Instant dev iteration" },
      { id: "ink", runtime: "Ink / React TUI", startup: "240 ms", memory: "148 MB", binary: "160 MB", notes: "Virtual DOM overhead" },
      { id: "electron", runtime: "Electron Sidecar", startup: "1450 ms", memory: "380 MB", binary: "210 MB", notes: "Heavy desktop shell" },
    ],
  })

  store.present({
    id: "demo-ask",
    kind: "ask",
    title: "Deploy",
    mode: "select",
    prompt: "Which distribution channel should we publish first?",
    context: "Agents can pre-highlight an option, but **`allow` blocks agents from submitting**. Only your keypress or click resolves this gate.",
    options: [
      { value: "npm", label: "npm + npx bypane (fastest JS onboarding)" },
      { value: "brew", label: "Homebrew tap + prebuilt scriptc binaries (~2 ms)" },
      { value: "both", label: "Both npm and GitHub Release native binaries" },
    ],
    defaultValue: "both",
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
  })

  store.present({
    id: "demo-activity",
    kind: "activity",
    title: "Activity",
    events: createDemoActivityEvents(),
    origin: { mux: "standalone", label: "demo-agent" },
    focus: false,
  })

  store.focus("demo-plan")
}
