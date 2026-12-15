import { test } from "node:test"
import assert from "node:assert/strict"
import {
  buildReport,
  contextLimit,
  lastMeasurement,
  normalizeTokens,
  renderReport,
  totalTokens,
  type UsageMessage,
} from "../src/usage.ts"

const tokens = (input: number, read: number, write: number, output: number, reasoning = 0) => ({
  input,
  output,
  reasoning,
  cache: { read, write },
})

const assistant = (id: string, usage?: ReturnType<typeof tokens>, model = { id: "claude-test", providerID: "anthropic" }): UsageMessage => ({
  id,
  type: "assistant",
  model,
  tokens: usage,
})

test("normalizeTokens maps the host shape and clamps bad values to zero", () => {
  assert.deepEqual(normalizeTokens(tokens(10, 20, 30, 40, 5)), {
    input: 10,
    cacheRead: 20,
    cacheWrite: 30,
    output: 40,
    reasoning: 5,
  })
  assert.deepEqual(normalizeTokens({ input: -1, output: Number.NaN, cache: null }), {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
  })
  assert.equal(normalizeTokens(undefined), undefined)
})

test("the last assistant message with tokens is the measurement", () => {
  const messages: UsageMessage[] = [
    { id: "m1", type: "user" },
    assistant("m2", tokens(100, 0, 0, 10)),
    { id: "m3", type: "user" },
    assistant("m4", tokens(200, 1000, 50, 30)),
    assistant("m5"),
  ]
  const measurement = lastMeasurement(messages)
  assert.ok(measurement)
  assert.equal(totalTokens(measurement.tokens), 1280)
  assert.deepEqual(measurement.model, { providerID: "anthropic", id: "claude-test" })
})

test("a completed compaction hides older measurements", () => {
  const messages: UsageMessage[] = [
    assistant("m1", tokens(5000, 0, 0, 10)),
    { id: "c1", type: "compaction", status: "completed" },
    { id: "m2", type: "user" },
  ]
  assert.equal(lastMeasurement(messages), undefined)
  messages.push(assistant("m3", tokens(300, 0, 0, 20)))
  assert.equal(totalTokens(lastMeasurement(messages)!.tokens), 320)
})

test("running or failed compactions do not hide measurements", () => {
  const messages: UsageMessage[] = [
    assistant("m1", tokens(700, 0, 0, 10)),
    { id: "c1", type: "compaction", status: "running" },
    { id: "c2", type: "compaction", status: "failed" },
  ]
  assert.equal(totalTokens(lastMeasurement(messages)!.tokens), 710)
})

test("an explicit zero report is not replaced by older usage", () => {
  const messages: UsageMessage[] = [assistant("m1", tokens(700, 0, 0, 10)), assistant("m2", tokens(0, 0, 0, 0))]
  assert.equal(lastMeasurement(messages), undefined)
})

test("a staged revert excludes its boundary message and everything after it", () => {
  const messages: UsageMessage[] = [
    assistant("m1", tokens(100, 0, 0, 0)),
    { id: "u2", type: "user" },
    assistant("m3", tokens(900, 0, 0, 0)),
  ]
  assert.equal(totalTokens(lastMeasurement(messages, "u2")!.tokens), 100)
  assert.equal(totalTokens(lastMeasurement(messages, "missing")!.tokens), 900)
})

test("contextLimit matches by id, falls back to modelID, and prefers a smaller input cap", () => {
  const models = [
    { id: "a", modelID: "a-raw", providerID: "p", limit: { context: 200000, output: 8000 } },
    { id: "b", modelID: "b", providerID: "p", limit: { context: 400000, input: 272000, output: 128000 } },
    { id: "c", modelID: "c", providerID: "q", limit: { context: 0, output: 0 } },
  ]
  assert.equal(contextLimit(models, { providerID: "p", id: "a" }), 200000)
  assert.equal(contextLimit(models, { providerID: "p", id: "a-raw" }), 200000)
  assert.equal(contextLimit(models, { providerID: "p", id: "b" }), 272000)
  assert.equal(contextLimit(models, { providerID: "q", id: "c" }), undefined)
  assert.equal(contextLimit(models, { providerID: "x", id: "a" }), undefined)
  assert.equal(contextLimit(models, undefined), undefined)
})

test("a measured report has percent, remaining and the request breakdown", () => {
  const report = buildReport({
    measurement: { tokens: normalizeTokens(tokens(1200, 45000, 700, 1310))!, model: { providerID: "anthropic", id: "claude-test" } },
    model: { providerID: "anthropic", id: "claude-test" },
    limit: 200000,
    sessionTokens: tokens(10000, 200000, 5000, 9000, 1000),
    sessionCost: 0.8312,
  })
  assert.equal(report.status, "measured")
  assert.equal(report.usedTokens, 48210)
  assert.equal(report.remainingTokens, 151790)
  assert.equal(report.percentUsed, 24.1)
  assert.equal(report.lastRequest?.promptTokens, 46900)
  assert.equal(report.sessionTotalTokens, 225000)
  const text = renderReport(report)
  assert.match(text, /Used: 48,210 of 200,000 tokens \(24\.1%\)/)
  assert.match(text, /Remaining: 151,790 tokens/)
  assert.match(text, /cost \$0\.83/)
  assert.doesNotMatch(text, /Measured on/)
})

test("an unknown limit still reports used tokens", () => {
  const report = buildReport({
    measurement: { tokens: normalizeTokens(tokens(100, 0, 0, 20))! },
    model: undefined,
    limit: undefined,
  })
  assert.equal(report.percentUsed, null)
  assert.equal(report.remainingTokens, null)
  assert.match(renderReport(report), /Used: 120 tokens \(model context limit unknown\)/)
})

test("usage beyond the limit clamps remaining to zero", () => {
  const report = buildReport({
    measurement: { tokens: normalizeTokens(tokens(1100, 0, 0, 0))! },
    model: { providerID: "p", id: "m" },
    limit: 1000,
  })
  assert.equal(report.remainingTokens, 0)
  assert.equal(report.percentUsed, 110)
})

test("a model switch is called out", () => {
  const report = buildReport({
    measurement: { tokens: normalizeTokens(tokens(100, 0, 0, 0))!, model: { providerID: "p", id: "old" } },
    model: { providerID: "p", id: "new" },
    limit: 1000,
  })
  assert.match(renderReport(report), /Measured on: p\/old/)
})

test("no measurement yet says so and still shows the limit", () => {
  const report = buildReport({ measurement: undefined, model: { providerID: "p", id: "m" }, limit: 128000 })
  assert.equal(report.status, "no_measurement")
  const text = renderReport(report)
  assert.match(text, /not measured yet/)
  assert.match(text, /Limit: 128,000 tokens/)
})
