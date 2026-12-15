import { test } from "node:test"
import assert from "node:assert/strict"
import { Ajv } from "ajv"
import plugin, { TOOL_INPUT, TOOL_NAME, TOOL_OUTPUT } from "../server.ts"

type Tool = {
  name: string
  description: string
  input: unknown
  output: unknown
  execute: (input: unknown, context: unknown) => Promise<{ content: string; output: unknown }>
}

const model = { id: "claude-test", modelID: "claude-test-20261201", providerID: "anthropic", limit: { context: 200000, output: 64000 } }

const sessionInfo = {
  id: "ses_test",
  projectID: "prj_test",
  model: { id: "claude-test", providerID: "anthropic" },
  cost: 1.5,
  tokens: { input: 5000, output: 4000, reasoning: 0, cache: { read: 90000, write: 1000 } },
  time: { created: 1, updated: 2 },
  location: { directory: "/project" },
}

const transcript = [
  { id: "msg_1", type: "user", text: "hello", time: { created: 1 } },
  {
    id: "msg_2",
    type: "assistant",
    agent: "build",
    model: { id: "claude-test", providerID: "anthropic" },
    content: [],
    time: { created: 2, completed: 3 },
    finish: "tool-calls",
    tokens: { input: 1200, output: 1310, reasoning: 0, cache: { read: 45000, write: 700 } },
  },
  {
    id: "msg_3",
    type: "assistant",
    agent: "build",
    model: { id: "claude-test", providerID: "anthropic" },
    content: [],
    time: { created: 4 },
  },
]

function fakeContext(overrides: Record<string, unknown> = {}) {
  const tools: Tool[] = []
  let disposed = 0
  const ctx = {
    tool: {
      transform: async (callback: (editor: { add: (tool: Tool) => void }) => void) => {
        callback({ add: (tool) => tools.push(tool) })
        return { dispose: async () => { disposed++ } }
      },
    },
    session: {
      get: async () => sessionInfo,
      context: async () => transcript,
    },
    model: {
      list: async () => ({ location: { directory: "/project" }, data: [model] }),
      default: async () => ({ location: { directory: "/project" }, data: model }),
    },
    ...overrides,
  }
  return { ctx, tools, disposed: () => disposed }
}

const validate = new Ajv({ strict: false }).compile(TOOL_OUTPUT)

async function setup(overrides: Record<string, unknown> = {}) {
  const fake = fakeContext(overrides)
  const cleanup = await plugin.setup(fake.ctx as never)
  assert.equal(fake.tools.length, 1)
  return { ...fake, tool: fake.tools[0]!, cleanup }
}

test("registers one read-only context_usage tool with no arguments", async () => {
  const { tool } = await setup()
  assert.equal(tool.name, TOOL_NAME)
  assert.equal(tool.input, TOOL_INPUT)
  assert.match(tool.description, /context window/)
  assert.match(tool.description, /Read-only/)
})

test("uses the current session without being told its id", async () => {
  const { tool } = await setup()
  const result = await tool.execute({}, { sessionID: "ses_test", messageID: "msg_3", agent: "build", id: "call_1" })
  assert.match(result.content, /Model: anthropic\/claude-test/)
  assert.match(result.content, /Used: 48,210 of 200,000 tokens \(24\.1%\)/)
  assert.match(result.content, /Remaining: 151,790 tokens/)
  assert.match(result.content, /Session total: 100,000 tokens across all requests, cost \$1\.50/)
  assert.ok(validate(result.output), JSON.stringify(validate.errors))
})

test("keeps working when the host refuses a read", async () => {
  const { tool } = await setup({
    session: {
      get: async () => { throw new Error("boom") },
      context: async () => transcript,
    },
  })
  const result = await tool.execute({}, { sessionID: "ses_test", messageID: "msg_3" })
  assert.match(result.content, /Used: 48,210 of 200,000 tokens/)
  assert.match(result.content, /Could not read the session: boom/)
  assert.ok(validate(result.output), JSON.stringify(validate.errors))
})

test("falls back to the default model when nothing names one", async () => {
  const { tool } = await setup({
    session: {
      get: async () => ({ ...sessionInfo, model: undefined }),
      context: async () => [{ id: "msg_1", type: "user", text: "hello", time: { created: 1 } }],
    },
  })
  const result = await tool.execute({}, { sessionID: "ses_test", messageID: "msg_x" })
  assert.match(result.content, /Model: anthropic\/claude-test/)
  assert.match(result.content, /not measured yet/)
  assert.match(result.content, /Limit: 200,000 tokens/)
  assert.ok(validate(result.output), JSON.stringify(validate.errors))
})

test("cleanup disposes the registration", async () => {
  const { cleanup, disposed } = await setup()
  assert.equal(typeof cleanup, "function")
  await (cleanup as () => Promise<void>)()
  assert.equal(disposed(), 1)
})
