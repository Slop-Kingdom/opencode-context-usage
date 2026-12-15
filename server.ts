import type { Plugin } from "@opencode/plugin"
import {
  buildReport,
  contextLimit,
  lastMeasurement,
  normalizeRef,
  renderReport,
  type ModelEntry,
  type ModelRef,
  type UsageMessage,
} from "./src/usage.ts"

export const PLUGIN_ID = "opencode-context-usage"

export const TOOL_NAME = "context_usage"

export const TOOL_DESCRIPTION = [
  "Report how full this session's context window is: tokens used by the last completed model request, the model's context limit, percent used and tokens remaining, plus that request's breakdown (input, cache read, cache write, output, reasoning) and session totals.",
  "Read-only. Takes no arguments and always inspects the current session.",
  "Call it before deciding whether to compress, prune or summarize context, before starting a large task in a long session, or when asked about token or context usage.",
].join(" ")

export const TOOL_INPUT = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

const nullableNumber = { type: ["number", "null"] } as const

export const TOOL_OUTPUT = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["measured", "no_measurement"] },
    model: { type: ["string", "null"] },
    measuredModel: { type: ["string", "null"] },
    usedTokens: nullableNumber,
    limitTokens: nullableNumber,
    remainingTokens: nullableNumber,
    percentUsed: nullableNumber,
    lastRequest: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          properties: {
            promptTokens: { type: "number" },
            inputTokens: { type: "number" },
            cacheReadTokens: { type: "number" },
            cacheWriteTokens: { type: "number" },
            outputTokens: { type: "number" },
            reasoningTokens: { type: "number" },
          },
          required: ["promptTokens", "inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "reasoningTokens"],
          additionalProperties: false,
        },
      ],
    },
    sessionTotalTokens: nullableNumber,
    sessionCostUSD: nullableNumber,
  },
  required: [
    "status",
    "model",
    "measuredModel",
    "usedTokens",
    "limitTokens",
    "remainingTokens",
    "percentUsed",
    "lastRequest",
    "sessionTotalTokens",
    "sessionCostUSD",
  ],
  additionalProperties: false,
} as const

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function attempt<T>(read: () => Promise<T>, label: string, notes: string[]): Promise<T | undefined> {
  try {
    return await read()
  } catch (error) {
    notes.push(`Could not read ${label}: ${messageOf(error)}`)
    return undefined
  }
}

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

export async function inspect(
  ctx: Pick<Plugin.Context, "session" | "model">,
  sessionID: SessionID,
  messageID?: string,
): Promise<{ text: string; report: ReturnType<typeof buildReport> }> {
  const notes: string[] = []
  const session = await attempt(() => ctx.session.get({ sessionID }), "the session", notes)
  const messages: readonly UsageMessage[] =
    (await attempt(() => ctx.session.context({ sessionID }), "the session context", notes)) ?? []
  const measurement = lastMeasurement(messages, session?.revert?.messageID)
  const current = messageID === undefined ? undefined : messages.find((message) => message.id === messageID)
  let model: ModelRef | undefined =
    normalizeRef(current?.model) ?? normalizeRef(session?.model) ?? measurement?.model
  if (model === undefined) {
    const fallback = await attempt(() => ctx.model.default(), "the default model", notes)
    model = normalizeRef(fallback?.data)
  }
  const listed = await attempt(() => ctx.model.list(), "the model list", notes)
  const models: readonly ModelEntry[] = listed?.data ?? []
  const report = buildReport({
    measurement,
    model,
    limit: contextLimit(models, model),
    sessionTokens: session?.tokens,
    sessionCost: session?.cost,
  })
  const text = notes.length === 0 ? renderReport(report) : `${renderReport(report)}\n${notes.join("\n")}`
  return { text, report }
}

const plugin: Plugin.Plugin = {
  id: PLUGIN_ID,
  async setup(ctx) {
    const registration = await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description: TOOL_DESCRIPTION,
        input: TOOL_INPUT,
        output: TOOL_OUTPUT,
        async execute(_input, context) {
          const { text, report } = await inspect(ctx, context.sessionID, context.messageID)
          return { content: text, output: report }
        },
      })
    })
    return async () => {
      await registration.dispose()
    }
  },
}

export default plugin
