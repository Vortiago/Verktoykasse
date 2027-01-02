import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { Message } from "../background/worker.ts"

test("replayed receipts withhold only the affected questions, including against a stale report", async t => {
  const folder = await mkdtemp(join(tmpdir(), "ocfleet-question-receipts-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  process.env.XDG_STATE_HOME = folder
  const { cardsFor, forgetSubmission, observeQuestions, submit } = await import("../questions/state.ts")
  const { reportBody } = await import("../background/reconcile.ts")

  const thread = { worker: "ocbox-00000001", session: "ses_worker", owner: "ses_owner", container: "a".repeat(64) }
  const path = join(folder, "ocbox", thread.worker)
  const journal = join(path, "questions.json")
  const metadata = join(path, "metadata.json")
  await mkdir(path, { recursive: true })
  await writeFile(join(path, "coordinator"), thread.owner)
  await writeFile(join(path, "container"), thread.container)
  await writeFile(metadata, JSON.stringify({ worker: thread.worker, session: thread.session, resolvedAt: null }))

  const start = Date.now() - 1000
  const message = (n: number, type: string, fields: Partial<Message> = {}): Message =>
    ({ id: `msg_${n}`, type, time: { created: start + n }, ...fields })
  const question = (n: number, text: string) => message(n, "assistant", { content: [{
    id: `call_${n}`, type: "tool", name: "ask_question", state: {
      status: "completed", content: [{ type: "text", text: JSON.stringify({ text, options: ["JSON", "CSV"] }) }],
    },
  }] })
  const initial = [message(1, "user", { text: "Prepare the export." }),
    question(2, "What format should the export use?"), message(3, "idle")]
  const observe = (history: Message[]) => observeQuestions(thread, [...history].reverse())
  await observe(initial)
  const [exportCard] = await cardsFor(thread)
  const stale = reportBody(thread, { kind: "question", card: exportCard })
  assert.deepEqual(stale.metadata.cards, [exportCard.id])

  const id = await submit(thread, { key: "fixture-choice", choices: [{ id: exportCard.id, option: "CSV" }], author: "user" })
  const body = JSON.parse(await readFile(journal, "utf8")).deliveries[id!].body
  await forgetSubmission(thread, id!)
  assert.equal((await cardsFor(thread))[0].answer?.option, "CSV")
  await rm(journal)

  const receipt = message(4, "user", body)
  const history = [...initial, receipt, message(5, "idle"),
    message(6, "user", { text: "Start the independent archive task." }), question(7, "What format should the archive use?"),
    message(8, "idle")]
  const automaticPrompt = message(9, "user", {
    text: "Continue with the current branch.", metadata: { source: "ocfleet.coordinator-answer" },
  })
  const automaticQuestion = question(10, "What format should the log use?")
  await observe([...history, automaticPrompt, automaticQuestion, message(11, "idle")])

  const [replayed, independent, followUp] = await cardsFor(thread)
  assert.equal(replayed.id, exportCard.id)
  assert.equal(replayed.answer, undefined)
  assert.equal(replayed.needsUser, true)
  assert.equal(independent.needsUser, false)
  assert.equal(followUp.needsUser, true)
  const report = (card: typeof replayed) => reportBody(thread, { kind: "question", card })
  assert.match(report(replayed).text, /prior answer unverified/i)
  assert.match(report(followUp).text, /automatic reply/i)
  assert.doesNotMatch(report(independent).text, /unverified|automatic reply/i)
  assert.deepEqual([replayed, independent, followUp].flatMap(card => report(card).metadata.cards), [independent.id])

  await assert.rejects(submit(thread, {
    key: "late-report", choices: [{ id: stale.metadata.cards[0], option: "JSON" }], author: "coordinator",
  }), /needs the user/)
  const contradiction = message(12, "user", { ...body, id: "msg_forged", text: body.text.replace("CSV", "JSON") })
  await observe([contradiction])
  const [stillUnverified, stillIndependent] = await cardsFor(thread)
  assert.equal(stillUnverified.answer, undefined)
  assert.equal(stillUnverified.needsUser, true)
  assert.equal(stillIndependent.needsUser, false)
  const accepted = await submit(thread, {
    key: "archive-choice", choices: [{ id: independent.id, option: "JSON" }], author: "coordinator",
  })
  assert.ok(accepted)
  const continuationID = await submit(thread, {
    key: "continue", text: "Continue the unrelated work.", choices: [], author: "user", ordinary: true,
  })
  assert.ok(continuationID)
  const continuation = JSON.parse(await readFile(journal, "utf8")).deliveries[continuationID].body
  await forgetSubmission(thread, continuationID)
  const resumedAt = Date.now() + 10
  await observe([message(13, "user", { ...continuation, time: { created: resumedAt } }),
    { ...question(14, "What format should the backup use?"), time: { created: resumedAt + 1 } }])
  assert.equal((await cardsFor(thread)).at(-1)?.needsUser, false)

  await writeFile(metadata, JSON.stringify({ worker: thread.worker, session: thread.session, resolvedAt: Date.now() }))
  await observe([message(15, "user", { text: "One more question" }), question(16, "What format should the release use?")])
  assert.equal((await cardsFor(thread)).length, 4)
  assert.equal((await cardsFor(thread))[0].state, "retired")

  // Records saved by older versions can already have the follow-up as eligible.
  await writeFile(metadata, JSON.stringify({ worker: thread.worker, session: thread.session, resolvedAt: null }))
  await rm(journal)
  await observe([{ ...automaticPrompt, metadata: undefined }, automaticQuestion])
  assert.equal((await cardsFor(thread))[0].needsUser, false)
  await observe([automaticPrompt, automaticQuestion])
  assert.equal((await cardsFor(thread))[0].needsUser, true)

  const reviewPrompt = message(17, "user", {
    text: "Check the review evidence.", metadata: { source: "ocfleet.pr-review" },
  })
  const reviewQuestion = question(18, "What format should the reviewed file use?")
  // The user page can recover the origin after tools push the prompt out of the mixed page.
  await observeQuestions(thread, [reviewQuestion], reviewPrompt)
  const reviewCard = (await cardsFor(thread)).at(-1)!
  assert.equal(reviewCard.needsUser, true)
  assert.deepEqual(report(reviewCard).metadata.cards, [])
  await assert.rejects(submit(thread, {
    key: "review-answer", choices: [{ id: reviewCard.id, option: "JSON" }], author: "coordinator",
  }), /needs the user/)
  assert.ok(await submit(thread, {
    key: "review-human-answer", choices: [{ id: reviewCard.id, option: "CSV" }], author: "user",
  }))
})
