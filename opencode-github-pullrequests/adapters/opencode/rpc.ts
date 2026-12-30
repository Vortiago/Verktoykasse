import { Rpc } from "@opencode/plugin/rpc"
import { SESSION_INPUT } from "../../sidecar-core/session.ts"
import type { PullRequest } from "../../scripts/github.ts"

export interface WireList {
  pullRequests: (Pick<PullRequest, "url"> & Partial<PullRequest>)[]
  problem?: string
}

export const PullRequests = Rpc.define({
  id: "opencode-github-pullrequests",
  methods: {
    list: {
      input: SESSION_INPUT,
      output: {
        type: "object",
        properties: {
          pullRequests: {
            type: "array",
            items: {
              type: "object",
              properties: {
                url: { type: "string" },
                title: { type: "string" },
                state: { type: "string", enum: ["open", "draft", "merged", "abandoned"] },
              },
              required: ["url"],
              additionalProperties: false,
            },
          },
          problem: { type: "string" },
        },
        required: ["pullRequests"],
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: SESSION_INPUT } },
})
