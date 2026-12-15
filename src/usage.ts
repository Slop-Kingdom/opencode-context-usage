export interface TokenUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface ModelRef {
  providerID: string
  id: string
}

export interface UsageMessage {
  id?: string
  type?: string
  status?: string
  model?: unknown
  tokens?: unknown
}

export interface ModelEntry {
  id?: string
  modelID?: string
  providerID?: string
  limit?: { context?: unknown; input?: unknown }
}

export interface Measurement {
  tokens: TokenUsage
  model?: ModelRef
}

export interface UsageReport {
  status: "measured" | "no_measurement"
  model: string | null
  measuredModel: string | null
  usedTokens: number | null
  limitTokens: number | null
  remainingTokens: number | null
  percentUsed: number | null
  lastRequest: {
    promptTokens: number
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
    reasoningTokens: number
  } | null
  sessionTotalTokens: number | null
  sessionCostUSD: number | null
}

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined

export function normalizeTokens(value: unknown): TokenUsage | undefined {
  const tokens = record(value)
  if (tokens === undefined) return undefined
  const cache = record(tokens.cache) ?? {}
  return {
    input: count(tokens.input),
    output: count(tokens.output),
    reasoning: count(tokens.reasoning),
    cacheRead: count(cache.read),
    cacheWrite: count(cache.write),
  }
}

export function normalizeRef(value: unknown): ModelRef | undefined {
  const ref = record(value)
  if (ref === undefined) return undefined
  if (typeof ref.providerID !== "string" || typeof ref.id !== "string") return undefined
  if (ref.providerID.length === 0 || ref.id.length === 0) return undefined
  return { providerID: ref.providerID, id: ref.id }
}

export const promptTokens = (tokens: TokenUsage): number => tokens.input + tokens.cacheRead + tokens.cacheWrite

export const totalTokens = (tokens: TokenUsage): number => promptTokens(tokens) + tokens.output + tokens.reasoning

export const refLabel = (ref: ModelRef | undefined): string | null =>
  ref === undefined ? null : `${ref.providerID}/${ref.id}`

export function lastMeasurement(
  messages: readonly UsageMessage[],
  revertMessageID?: string,
): Measurement | undefined {
  let end = messages.length
  if (revertMessageID !== undefined) {
    const found = messages.findIndex((message) => message.id === revertMessageID)
    if (found >= 0) end = found
  }
  for (let index = end - 1; index >= 0; index--) {
    const message = messages[index]
    if (message === undefined) continue
    if (message.type === "compaction" && message.status === "completed") return undefined
    if (message.type !== "assistant") continue
    const tokens = normalizeTokens(message.tokens)
    if (tokens === undefined) continue
    if (totalTokens(tokens) === 0) return undefined
    return { tokens, model: normalizeRef(message.model) }
  }
  return undefined
}

export function contextLimit(models: readonly ModelEntry[], ref: ModelRef | undefined): number | undefined {
  if (ref === undefined) return undefined
  const model =
    models.find((entry) => entry.providerID === ref.providerID && entry.id === ref.id) ??
    models.find((entry) => entry.providerID === ref.providerID && entry.modelID === ref.id)
  if (model === undefined) return undefined
  const context = count(model.limit?.context)
  const input = count(model.limit?.input)
  if (input > 0 && (context === 0 || input < context)) return input
  return context > 0 ? context : undefined
}

export function buildReport(input: {
  measurement: Measurement | undefined
  model: ModelRef | undefined
  limit: number | undefined
  sessionTokens?: unknown
  sessionCost?: unknown
}): UsageReport {
  const sessionTokens = normalizeTokens(input.sessionTokens)
  const sessionCost = typeof input.sessionCost === "number" && Number.isFinite(input.sessionCost) ? input.sessionCost : null
  const base = {
    model: refLabel(input.model),
    limitTokens: input.limit ?? null,
    sessionTotalTokens: sessionTokens === undefined ? null : totalTokens(sessionTokens),
    sessionCostUSD: sessionCost,
  }
  const measurement = input.measurement
  if (measurement === undefined) {
    return {
      ...base,
      status: "no_measurement",
      measuredModel: null,
      usedTokens: null,
      remainingTokens: null,
      percentUsed: null,
      lastRequest: null,
    }
  }
  const used = totalTokens(measurement.tokens)
  const limit = input.limit
  return {
    ...base,
    status: "measured",
    measuredModel: refLabel(measurement.model),
    usedTokens: used,
    remainingTokens: limit === undefined ? null : Math.max(0, limit - used),
    percentUsed: limit === undefined ? null : Math.round((used / limit) * 1000) / 10,
    lastRequest: {
      promptTokens: promptTokens(measurement.tokens),
      inputTokens: measurement.tokens.input,
      cacheReadTokens: measurement.tokens.cacheRead,
      cacheWriteTokens: measurement.tokens.cacheWrite,
      outputTokens: measurement.tokens.output,
      reasoningTokens: measurement.tokens.reasoning,
    },
  }
}

const number = (value: number): string => Math.round(value).toLocaleString("en-US")

export function renderReport(report: UsageReport): string {
  const lines: string[] = ["Context usage (as of the last completed model request in this session)"]
  lines.push(`Model: ${report.model ?? "unknown"}`)
  if (report.status === "no_measurement" || report.usedTokens === null || report.lastRequest === null) {
    lines.push("Used: not measured yet. No model request has completed since the session started or since the last compaction.")
    if (report.limitTokens !== null) lines.push(`Limit: ${number(report.limitTokens)} tokens`)
  } else {
    if (report.limitTokens !== null && report.percentUsed !== null && report.remainingTokens !== null) {
      lines.push(`Used: ${number(report.usedTokens)} of ${number(report.limitTokens)} tokens (${report.percentUsed.toFixed(1)}%)`)
      lines.push(`Remaining: ${number(report.remainingTokens)} tokens`)
    } else {
      lines.push(`Used: ${number(report.usedTokens)} tokens (model context limit unknown)`)
    }
    if (report.measuredModel !== null && report.measuredModel !== report.model) {
      lines.push(`Measured on: ${report.measuredModel}`)
    }
    const last = report.lastRequest
    lines.push(
      `Last request: prompt ${number(last.promptTokens)} (input ${number(last.inputTokens)}, cache read ${number(last.cacheReadTokens)}, cache write ${number(last.cacheWriteTokens)}), output ${number(last.outputTokens)}, reasoning ${number(last.reasoningTokens)}`,
    )
  }
  if (report.sessionTotalTokens !== null) {
    const cost = report.sessionCostUSD === null ? "" : `, cost $${report.sessionCostUSD.toFixed(2)}`
    lines.push(`Session total: ${number(report.sessionTotalTokens)} tokens across all requests${cost}`)
  }
  return lines.join("\n")
}
