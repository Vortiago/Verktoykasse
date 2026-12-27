// The contract between the server half and the status line. A plain object needs no package.

export interface Status {
  /** `misconfigured` when the options are wrong, so every call that needs a review asks the user. */
  mode: "log" | "enforce" | "misconfigured"
  model?: string
  quickPass?: boolean
}

export const AutoMode = {
  id: "auto-mode",
  methods: {
    status: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { mode: { type: "string" }, model: { type: "string" }, quickPass: { type: "boolean" } },
        required: ["mode"],
        additionalProperties: false,
      },
    },
  },
  events: {},
} as const
