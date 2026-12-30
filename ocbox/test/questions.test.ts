// Exercise the choice formats used by both trusted composers.
import assert from "node:assert/strict"
import { test } from "node:test"
import { asksCurrentBranch, instructionEvidence, optionsInText, type CardView } from "../questions/state.ts"

const format: CardView = { id: "card_00000001", text: "What format should the export use?", options: ["JSON", "CSV"],
  state: "open", openedAt: 1, needsUser: false }
const unrelated = { ...format, text: "What format should the cache use?" }
const auditLog = { ...format, text: "Which format should the audit log for the export use?" }
const yes = (id: string): CardView => ({ ...format, id, options: ["Yes", "No"] })

test("a mixed choice and instruction must refer to the question subject", () => {
  const text = "Use JSON for the export and add a test."
  assert.deepEqual(optionsInText(text, [format]), [{ id: format.id, option: "JSON" }])
  assert.deepEqual(optionsInText(text, [unrelated]), [])
  assert.deepEqual(optionsInText("Use JSON for the export.", [auditLog]), [])
})

test("a question, hedge, or condition is not an affirmative choice", () => {
  for (const text of [
    "Use JSON for the export?", "Use JSON for the export, maybe.", "Use JSON for the export, unless I change my mind.",
    "Use JSON for the export and add a test if we decide to ship.",
    "Use JSON for the export and add a test once I decide.", "Do not use JSON for the export.",
  ]) {
    assert.deepEqual(optionsInText(text, [format], "coordinator"), [], text)
    assert.equal(instructionEvidence(format, "JSON", text, [{ id: "msg_quote", text }]), undefined, text)
  }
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
  assert.equal(instructionEvidence(auditLog, "JSON", earlier.text, [earlier]), undefined)
  for (const text of ["Cancel the export.", "I have not decided on the export format.", "Use CSV for it."]) {
    assert.equal(instructionEvidence(format, "JSON", earlier.text, [earlier, { id: "msg_later", text }]), undefined, text)
  }
  assert.deepEqual(instructionEvidence(format, "JSON", earlier.text, [
    earlier, { id: "msg_other", text: "Use CSV for the cache." },
  ]), { kind: "instruction", messageID: earlier.id, text: earlier.text })
})

test("identical questions in different threads require an explicit card reference for evidence", () => {
  const other = { ...format, id: "card_00000002" }
  const text = "Use JSON for the export."
  assert.equal(instructionEvidence(format, "JSON", text, [{ id: "msg_unspecific", text }], [other]), undefined)
  const scoped = "Use JSON for the export #00000001."
  assert.deepEqual(instructionEvidence(format, "JSON", scoped, [{ id: "msg_specific", text: scoped }], [other]),
    { kind: "instruction", messageID: "msg_specific", text: scoped })
})

test("a verified branch is only relevant to a question about the current checkout", () => {
  assert.equal(asksCurrentBranch("What is this thread's current branch?"), true)
  assert.equal(asksCurrentBranch("Which Git branch are we currently on?"), true)
  assert.equal(asksCurrentBranch("Which branch should we merge into?"), false)
  assert.equal(asksCurrentBranch("What is the current branch for the release?"), false)
})

test("an instruction cannot automatically approve access", () => {
  const access = { ...format, text: "Which permissions should the exporter use?", options: ["read", "write"] }
  const text = "Use write for the exporter."
  assert.equal(instructionEvidence(access, "write", text, [{ id: "msg_access", text }]), undefined)
})
