import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { replacePrompt } from "./prompt.js";

const FIRST = "You MUST summarize the conversation above into a structured summary that will be given to another agent";
const UPDATE = "Update the existing checkpoint in the conversation above into one consolidated summary.";
const handoff = readFileSync(new URL("../prompt.md", import.meta.url), "utf8").trim().replaceAll("\r\n", "\n");
/** @param {object} body */
const replaced = (body) => JSON.parse(replacePrompt(JSON.stringify(body), "NEW") ?? "null");

test("the prompt is replaced in an Anthropic request, and its cache marker stays", () => {
  const history = { role: "user", content: [{ type: "text", text: "hello" }] };
  const marker = { cache_control: { type: "ephemeral" } };
  assert.deepEqual(
    replaced({ messages: [history, { role: "user", content: [{ type: "text", text: `${FIRST} ...`, ...marker }] }] }),
    { messages: [history, { role: "user", content: [{ type: "text", text: "NEW", ...marker }] }] },
  );
});

test("the prompt is replaced in OpenAI Responses and OpenAI-compatible requests", () => {
  assert.deepEqual(replaced({ input: [{ role: "user", content: [{ type: "input_text", text: UPDATE }] }] }), {
    input: [{ role: "user", content: [{ type: "input_text", text: "NEW" }] }],
  });
  assert.deepEqual(replaced({ messages: [{ role: "user", content: UPDATE }] }), {
    messages: [{ role: "user", content: "NEW" }],
  });
});

test("the prompt is found before the reminder that OpenCode adds when a reply had no headings", () => {
  const reminder = { role: "user", content: "The previous response did not fill in the required summary template." };
  assert.deepEqual(replaced({ messages: [{ role: "user", content: FIRST }, reminder] }), {
    messages: [{ role: "user", content: "NEW" }, reminder],
  });
});

test("text that OpenCode joins to the prompt in one message stays", () => {
  const update = "<system-update>\nThe available tools have changed.\n</system-update>";
  const prompt = `${FIRST} to resume the work.\n\nReturn only the structured summary in the requested format. Do not include a preamble, explanation, or other commentary.`;
  const reminder = "The previous response did not fill in the required summary template.";
  assert.deepEqual(replaced({ messages: [{ role: "user", content: `${update}\n${prompt}\n${reminder}` }] }), {
    messages: [{ role: "user", content: `${update}\nNEW\n${reminder}` }],
  });
});

test("a changed prompt is not found in an older message that quotes the known one", () => {
  const messages = [{ role: "user", content: FIRST }, { role: "assistant", content: "ok" }, { role: "user", content: "Summarise this." }];
  assert.equal(replacePrompt(JSON.stringify({ messages }), "NEW"), undefined);
});

test("the same words earlier in the conversation are left alone", () => {
  const quoted = { role: "user", content: FIRST };
  assert.deepEqual(replaced({ messages: [quoted, { role: "assistant", content: "ok" }, { role: "user", content: FIRST }] }), {
    messages: [quoted, { role: "assistant", content: "ok" }, { role: "user", content: "NEW" }],
  });
});

test("a request without the known prompt gives nothing, so OpenCode's own prompt is used", () => {
  assert.equal(replacePrompt(JSON.stringify({ messages: [{ role: "user", content: "Summarise this." }] }), "NEW"), undefined);
  assert.equal(replacePrompt("not json", "NEW"), undefined);
});

test("the prompt keeps a heading OpenCode checks for, or it rejects every reply", () => {
  assert.ok(handoff.split("\n").includes("## Objective"));
});

test("successive handoffs retire old history and defer to messages after the checkpoint", () => {
  assert.match(handoff, /Drop superseded decisions/);
  assert.match(handoff, /Before acting, read the messages after this checkpoint/);
  assert.match(handoff, /Do not repeat completed actions/);
});

test("a checkpoint update keeps the original request and the user's correction before the handoff prompt", () => {
  const history = [
    { role: "user", content: "<conversation-checkpoint>Check both layouts.</conversation-checkpoint>" },
    { role: "assistant", content: "I checked the wide layout." },
    { role: "user", content: "Check the outer gap on narrow screens too." },
  ];
  const body = JSON.stringify({ messages: [...history, { role: "user", content: UPDATE }] });
  const result = JSON.parse(replacePrompt(body, handoff) ?? "null");
  assert.deepEqual(result.messages, [...history, { role: "user", content: handoff }]);
});

test("Next Move asks for a separate action and completion check for each unfinished request", () => {
  const next = handoff.split("## Next Move\n")[1]?.split("\n## ")[0] ?? "";
  assert.match(next, /each unfinished request its own bullet/i);
  assert.match(next, /owner.*what would prove.*action or blocker/i);
  assert.match(next, /apply each correction to the affected action/i);
});

test("a pause follows its own request until the user resumes it", () => {
  assert.match(handoff, /paused work.*condition for resuming/i);
  assert.match(handoff, /remove the pause when the user resumes/i);
  assert.match(handoff, /do not invent requirements, pauses or approvals/i);
});

test("completed work leaves Next Move", () => {
  assert.match(handoff, /remove completed items from Next Move/i);
  assert.match(handoff, /wait for the user/i);
});

test("a partial result cannot close a request or expand the user's approval", () => {
  assert.match(handoff, /evidence.*requested outcome/i);
  assert.match(handoff, /scope of each approval/i);
  assert.match(handoff, /no extra permission/i);
});

test("a change of topic keeps the reasoning and evidence behind earlier decisions", () => {
  assert.match(handoff, /as much detail as the next agent needs/i);
  assert.match(handoff, /still.relevant.*topic changes/i);
  assert.match(handoff, /reasons.*exact limits.*failed approaches/i);
});
