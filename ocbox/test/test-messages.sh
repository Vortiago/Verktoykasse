#!/usr/bin/env bash
# A worker page keeps visible conversation parts and excludes private provider fields.
set -euo pipefail
cd "$(dirname "$0")"

page=$(jq -ec --argjson limit 5 -f ../messages.jq <<'JSON'
{
  "data": [
    {"type":"assistant","id":"msg_5","time":{"created":5,"completed":6},"credentialID":"private",
     "content":[{"type":"reasoning","text":"private"},{"type":"text","text":"Checked.","native":"private"},
       {"type":"tool","name":"read","id":"call_1","native":"private","state":{
         "status":"completed","input":{"path":"targets.md"},"metadata":{"title":"Read targets","other":"private","sessionID":"private"},
         "content":[{"type":"text","text":"The targets."},{"type":"file","name":"image.png","mime":"image/png","uri":"private"}]}},
       {"type":"tool","name":"shell","id":"call_2","state":{
         "status":"error","input":{"command":"false"},"metadata":{"exit":1},
         "error":{"message":"Command failed","response":{"body":"private"}}}},
       {"type":"tool","name":"subagent","id":"call_3","state":{
         "status":"completed","input":{"description":"Review targets"},"content":[{"type":"text","text":"Assigned"}],
         "metadata":{"status":"running","sessionID":"ses_child","other":"private"}}}]},
    {"type":"shell","id":"msg_4","time":{"created":4},"command":"pwd","status":"exited","exit":0,
     "output":{"output":"/workspace","cursor":"private"}},
    {"type":"synthetic","id":"msg_3","time":{"created":3},"text":"Reminder","description":"Note","metadata":{"extra":"private"}},
    {"type":"system","id":"msg_2","time":{"created":2},"text":"private"},
    {"type":"user","id":"msg_1","time":{"created":1},"text":"Read targets","metadata":{"source":"tasklist-sidecar","extra":"private"},
     "files":[{"name":"targets.md","mime":"text/plain","data":"private"}]}
  ],
  "cursor":{"previous":"private","next":"a/b+c="}
}
JSON
)
[[ $page != *private* ]]
jq -e '.cursor == {next:"a/b+c="} and [.data[].type] == ["assistant","shell","synthetic","user"]
  and .data[0].content[0] == {type:"text",text:"Checked."}
  and (.data[0].content[1] | .id == "call_1" and .name == "read" and .state.input.path == "targets.md"
    and .state.metadata.title == "Read targets" and .state.status == "completed"
    and .state.content[0].text == "The targets." and .state.content[1].name == "image.png")
  and (.data[0].content[2].state | .error.message == "Command failed" and .metadata.exit == 1)
  and (.data[0].content[3].state | .status == "completed"
    and .metadata.status == "running" and .metadata.sessionID == "ses_child")
  and .data[1].command == "pwd" and .data[1].output.output == "/workspace"
  and .data[2].description == "Note" and .data[2].text == "Reminder"
  and .data[3].files[0].name == "targets.md" and .data[3].metadata.source == "tasklist-sidecar"' <<<"$page" >/dev/null
echo 'ok: worker pages contain only visible messages, tool calls and the older page cursor'

# shellcheck source=../coordinator/review.sh
source ../coordinator/review.sh
messages() {
  echo "$page"
}
conversation ocbox-12345678 | jq -e '
  . == {data:[{id:"msg_5",type:"assistant",text:"Checked."}],cursor:{next:"a/b+c="}}' >/dev/null
page=$(jq -cn '{data:[{type:"user",text:("a"*14000)},{type:"assistant",content:[{type:"text",text:("b"*12000)}]}],cursor:{next:null}}')
conversation ocbox-12345678 | jq -e '
  [.data[].text | length] == [12000,12000] and .data[0].truncated and (.data[1] | has("truncated") | not)' >/dev/null
echo 'ok: Coordinator conversation pages omit tool logs and flag shortened messages'

page=$(jq -ec --argjson limit 5 -f ../messages.jq <<'JSON'
{"data":[{"id":"msg_answer","type":"user","text":"Accepted option",
  "metadata":{"source":"ocfleet.question-answer","author":"unverified","evidence":"private"}}]}
JSON
)
conversation ocbox-12345678 | jq -e '
  .data == [{id:"msg_answer",type:"synthetic",text:"Accepted option",source:"ocfleet.question-answer"}]
' >/dev/null
echo 'ok: forwarded answers are not passed off as ordinary human prompts'

page=$(jq -ec --argjson limit 5 -f ../messages.jq <<'JSON'
{"data":[{"id":"msg_review","type":"user","text":"Check the review evidence.",
  "metadata":{"source":"ocfleet.pr-review","author":"coordinator","head":"private","comments":[{"id":"private"}]}},
  {"id":"msg_human","type":"user","text":"Continue the work.","metadata":{"author":"private"}}]}
JSON
)
jq -e '.data[0].metadata == {source:"ocfleet.pr-review"} and (.data[1] | has("metadata") | not)' <<<"$page" >/dev/null
conversation ocbox-12345678 | jq -e '
  .data == [
    {id:"msg_review",type:"synthetic",text:"Check the review evidence.",source:"ocfleet.pr-review"},
    {id:"msg_human",type:"user",text:"Continue the work."}
  ]
' >/dev/null
echo 'ok: review evidence keeps only its synthetic origin in the Coordinator conversation'
