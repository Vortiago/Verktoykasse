// Exercise the choice formats used by both trusted composers.
import assert from "node:assert/strict"
import { test } from "node:test"
import { instructionEvidence, optionsInText, type CardView } from "../questions/state.ts"

const format: CardView = { id: "card_00000001", text: "What format should the export use?", options: ["JSON", "CSV"],
  state: "open", openedAt: 1, needsUser: false }
const unrelated = { ...format, text: "What format should the cache use?" }
const yes = (id: string): CardView => ({ ...format, id, options: ["Yes", "No"] })

test("a mixed choice and instruction must refer to the question subject", () => {
  const text = "Use JSON for the export and add a test."
  assert.deepEqual(optionsInText(text, [format]), [{ id: format.id, option: "JSON" }])
  assert.deepEqual(optionsInText(text, [unrelated]), [])
})

test("bulk chat requires a stable explicitly named group in the Coordinator", () => {
  const group = [yes("card_00000001"), yes("card_00000002"), yes("card_00000003")]
  assert.deepEqual(optionsInText("Yes to all", group, "coordinator"), [])
  assert.deepEqual(optionsInText("Yes to all: #00000001, #00000002", group, "coordinator"), [
    { id: group[0].id, option: "Yes" }, { id: group[1].id, option: "Yes" },
  ])
})

test("evidence must be the full relevant instruction with no newer conflict", () => {
  const earlier = { id: "msg_original", text: "Use JSON for the export." }
  assert.equal(instructionEvidence(format, "JSON", earlier.text, []), undefined)
  assert.equal(instructionEvidence(format, "CSV", "CSV", [{ id: "msg_negated", text: "Do not use CSV." }]), undefined)
  assert.equal(instructionEvidence(yes("card_00000001"), "Yes", "Yes", [{ id: "msg_unrelated", text: "Yesterday was busy." }]), undefined)
  assert.equal(instructionEvidence(format, "JSON", earlier.text, [
    earlier, { id: "msg_later", text: "Use CSV for the export." },
  ]), undefined)
  assert.equal(instructionEvidence(format, "JSON", earlier.text, [
    earlier, { id: "msg_later", text: "Do not use JSON." },
  ]), undefined)
  assert.equal(instructionEvidence(unrelated, "JSON", earlier.text, [earlier]), undefined)
  assert.deepEqual(instructionEvidence(format, "JSON", earlier.text, [
    earlier, { id: "msg_other", text: "Use CSV for the cache." },
  ]), { kind: "instruction", messageID: earlier.id, text: earlier.text })
})
