import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const home = mkdtempSync(join(tmpdir(), "plan-accept-"))
process.env.HOME = home
process.env.USERPROFILE = home
after(() => rmSync(home, { recursive: true, force: true }))
// It reads the home directory when it loads.
const { default: plugin } = await import("./index.ts")

const plans = join(home, ".opencode", "plan")
mkdirSync(plans, { recursive: true })

async function start() {
  const saved = new Map<string, unknown>()
  const steps: string[] = []
  const prompts: string[] = []
  let wrote!: (event: object) => unknown
  let accept!: (input: object) => Promise<void>
  const step = (name: string) => async () => { steps.push(name) }
  const ctx = {
    storage: { get: async (key: string) => saved.get(key), set: async (key: string, value: unknown) => { saved.set(key, value) } },
    tool: { hook: async (_name: string, hook: typeof wrote) => { wrote = hook } },
    command: { transform: async (edit: (editor: object) => void) => edit({ add: (command: { execute: typeof accept }) => { accept = command.execute } }) },
    agent: { get: async () => ({ data: { model: { id: "builder", providerID: "provider" } } }) },
    session: {
      compact: step("compact"), switchAgent: step("agent"), switchModel: step("model"),
      prompt: async ({ text }: { text: string }) => { steps.push("prompt"); prompts.push(text) },
    },
  }
  await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0])
  return {
    steps, prompts,
    async write(sessionID: string, name: string, text: string) {
      const path = join(plans, name)
      await wrote({ tool: "write", sessionID, input: { path } })
      writeFileSync(path, text)
      return path
    },
    accept: (sessionID: string) => accept({ sessionID }),
  }
}

test("sends the plan of its own session to the build agent after the compact", async () => {
  const app = await start()
  const path = await app.write("mine", "mine.md", "My plan")
  await app.write("other", "other.md", "Another plan")
  await app.accept("mine")
  assert.deepEqual(app.steps, ["compact", "agent", "model", "prompt"])
  assert.deepEqual(app.prompts, [`Implement the plan in ${path}:\n\nMy plan`])
})

test("never takes the plan of another session", async () => {
  const app = await start()
  await app.write("other", "other.md", "Another plan")
  await app.accept("mine")
  assert.deepEqual(app.prompts, ["Implement the plan."])
})

test("a plan file that is gone leaves the plan in the conversation", async () => {
  const app = await start()
  rmSync(await app.write("mine", "gone.md", "My plan"))
  await app.accept("mine")
  assert.deepEqual(app.prompts, ["Implement the plan."])
})
