// Only the open dialog asks for text. A decision identifies a stored request and cannot supply new text.
import { Rpc } from "@opencode/plugin/rpc"
import { SESSION_INPUT } from "../sidecar-core/session.ts"
import { STATUS_PROPERTIES, type SidecarStatus } from "../sidecar-core/settings.js"

export interface Status extends Partial<SidecarStatus> {
  state: "off" | "on" | "checking" | "error"
  checks: number
  nudges: number
  pending?: number
}

const text = { type: "string" } as const
const lines = { type: "array", items: text } as const
const count = { type: "integer", minimum: 0 } as const
const action = {
  type: "object",
  properties: {
    ...SESSION_INPUT.properties, id: text, version: count, decision: { type: "string", enum: ["approve", "reject"] },
  },
  required: ["sessionID", "id", "version", "decision"],
  additionalProperties: false,
} as const

const scope = {
  type: "object",
  properties: {
    version: count,
    latest: {
      type: "object",
      properties: { at: count, version: count, verdict: text, work: text },
      required: ["at", "version", "verdict"],
      additionalProperties: false,
    },
    sources: {
      type: "array",
      items: {
        type: "object",
        properties: {
          key: text, ref: text, title: text, comments: count, criteria: lines, exclusions: lines,
          incomplete: { type: "boolean" },
          related: {
            type: "array",
            items: {
              type: "object",
              properties: { ref: text, title: text, description: text, relation: text },
              required: ["ref", "title", "description", "relation"],
              additionalProperties: false,
            },
          },
        },
        required: ["key", "ref", "title", "comments", "criteria", "exclusions", "incomplete", "related"],
        additionalProperties: false,
      },
    },
    history: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: text, at: count, text, kind: { type: "string", enum: ["initial", "instruction", "approved", "rejected"] },
          reason: text, work: text, unread: { type: "boolean" },
        },
        required: ["id", "at", "text", "kind"],
        additionalProperties: false,
      },
    },
    pending: {
      type: "array",
      items: {
        type: "object",
        properties: { id: text, change: text, reason: text, work: text, request: text, related: text },
        required: ["id", "change", "reason", "work", "request"],
        additionalProperties: false,
      },
    },
  },
  required: ["version", "history", "pending", "sources"],
  additionalProperties: false,
} as const

export const ScopeMonitor = Rpc.define({
  id: "scope-monitor",
  methods: {
    status: {
      input: SESSION_INPUT,
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["off", "on", "checking", "error"] },
          checks: count, nudges: count, pending: count,
          ...STATUS_PROPERTIES,
        },
        required: ["state", "checks", "nudges"],
        additionalProperties: false,
      },
    },
    scope: { input: SESSION_INPUT, output: scope },
    decide: {
      input: action,
      output: {
        type: "object", properties: { applied: { type: "boolean" } },
        required: ["applied"], additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: SESSION_INPUT } },
})
