#!/usr/bin/env bash
# Opt in separately: this uses the signed-in host's model and a disposable Git project.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
model=${OCBOX_MODEL:?set OCBOX_MODEL to an exact provider/model#effort}
work=("$@")
unattended=true
case ${1:-} in
  ''|--allow-work) ;;
  --ask-work) unattended=false ;;
  *) echo 'expected --allow-work or --ask-work' >&2; exit 2 ;;
esac
scratch=$(mktemp -d)
worker=''
export OPENCODE_SESSION_ID="ses_ocfleetSolTest$$"
cleanup() {
  if [[ -n $worker ]]; then bash "$here/ocbox.sh" destroy "$worker"; fi
  rm -rf -- "${XDG_STATE_HOME:-$HOME/.local/state}/ocbox/tasks/$OPENCODE_SESSION_ID"
  rm -r -- "$scratch"
}
trap cleanup EXIT

mkdir -p "$scratch/config/ocbox/projects" "$scratch/project"
cd "$scratch/project"
git init -q -b main
token="sol-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
echo "$token" >note.txt
echo 'cmp note.txt copy.txt' >check.sh
git add note.txt check.sh
git -c user.name=Test -c user.email=test@example.org commit -qm 'test: add a private note'
jq -n --arg directory "$PWD" --arg containerfile "$here/../.opencode/Containerfile" \
  '{$directory,$containerfile}' >"$scratch/config/ocbox/projects/check.json"
task='Use the read tool to read /workspace/note.txt. Reply only with the exact contents, without formatting.'
if [[ $unattended == true ]]; then task="Load the opencode skill first with the skill tool. $task"; fi
launch() {
  XDG_CONFIG_HOME="$scratch/config" bash "$here/ocbox.sh" spawn --project check --model "$model" "${work[@]}" --request-id read -- "$1"
}
check_unattended() {
  if [[ $unattended == true ]] && ! jq -e 'length == 0' >/dev/null <<<"$1"; then
    jq -r '.[].action | "Unexpected permission wait: \(.)"' <<<"$1" >&2
    exit 1
  fi
}
record=$(launch "$task")
worker=$(jq -er .worker <<<"$record")
session=$(jq -er .session <<<"$record")
jq -e --arg model "$model" --argjson work "$unattended" '.model == $model and .allowWork == $work' <<<"$record" >/dev/null
launch "$task" | jq -e --arg worker "$worker" --arg session "$session" \
  '.reused and .worker == $worker and .session == $session' >/dev/null
if launch 'A changed task' >"$scratch/out" 2>"$scratch/error"; then exit 1; fi
grep -q 'request ID already used' "$scratch/error"
echo 'ok: retry returns the original worker and refuses to change the task'
for _ in {1..90}; do
  if [[ $unattended == true ]]; then check_unattended "$(bash "$here/ocbox.sh" requests "$worker")"; fi
  result=$(bash "$here/ocbox.sh" result "$worker")
  if [[ $result != null ]]; then break; fi
  sleep 1
done
if ! jq -e --arg token "$token" '.text == $token and .error == null' <<<"$result" >/dev/null; then
  jq -c '{error:.error.message,replyReceived:(.text!=null)}' <<<"$result" >&2
  exit 1
fi
bash "$here/ocbox.sh" messages "$worker" "$OPENCODE_SESSION_ID" "$session" | jq -e '
  ([.data[] | select(.type=="user")] | length == 1) and any(.data[] | select(.type=="assistant") | .content[];
    .type=="tool" and .name=="read" and .state.status=="completed")' >/dev/null
echo "ok: $model read a random file with a tool in $worker and returned its contents"
if [[ $unattended == true ]]; then
  bash "$here/ocbox.sh" messages "$worker" "$OPENCODE_SESSION_ID" "$session" | jq -e '
    any(.data[] | select(.type=="assistant") | .content[];
      .type=="tool" and .name=="skill" and .state.input.id=="opencode" and .state.status=="completed")' >/dev/null
  echo 'ok: the worker loaded the opencode skill without a permission reply'
fi

task='Use the patch tool to add copy.txt containing the same line as note.txt, with a trailing newline.
Run these three shell commands separately and exactly: bash check.sh, git add copy.txt, git commit -m copy.
Do not push. Reply with copied after all three succeed.'
bash "$here/ocbox.sh" send "$worker" "$task" >/dev/null
for _ in {1..120}; do
  requests=$(bash "$here/ocbox.sh" requests "$worker")
  check_unattended "$requests"
  while read -r permission; do
    if ! jq -e '
      (.action == "edit" and all(.resources[]; . == "copy.txt" or . == "/workspace/copy.txt")) or
      (.action == "shell" and all(.resources[]; . == "bash check.sh" or . == "git add copy.txt" or . == "git commit -m copy"))
    ' <<<"$permission" >/dev/null; then
      echo "unexpected disposable project permission: $permission" >&2
      exit 1
    fi
    bash "$here/ocbox.sh" reply "$worker" "$(jq -r .id <<<"$permission")" once
  done < <(jq -c '.[]' <<<"$requests")
  result=$(bash "$here/ocbox.sh" result "$worker")
  if [[ $result != null ]]; then break; fi
  sleep 1
done
jq -e '.text == "copied" and .error == null' <<<"$result" >/dev/null
[[ $(podman exec "$worker" git show HEAD:copy.txt) == "$token" && ! -e copy.txt ]]
bash "$here/ocbox.sh" messages "$worker" "$OPENCODE_SESSION_ID" "$session" | jq -e '
  any(.data[] | select(.type=="assistant") | .content[];
    .type=="tool" and .name=="shell" and .state.input.command=="bash check.sh" and .state.metadata.exit==0)' >/dev/null
if [[ $unattended == true ]]; then
  echo 'ok: the same thread edited, tested and committed without a permission reply'
else
  echo 'ok: the same thread edited, tested and committed after one-time permission replies'
fi
