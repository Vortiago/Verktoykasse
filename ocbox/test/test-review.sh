#!/usr/bin/env bash
# Review one real Podman workspace and a fixture GitHub branch through the coordinator's launcher.
source "$(dirname "$0")/fixture.sh"
export OPENCODE_SESSION_ID=ses_owner XDG_CONFIG_HOME="$tmp/config"
profiles="$XDG_CONFIG_HOME/ocbox/projects"
mkdir -p "$profiles"
echo '{"model":"openai/example#low","directory":"/private","reviewModel":"private"}' >"$profiles/Demo.json"
ln -s "$profiles/Demo.json" "$profiles/Other.json"
launch=$(ocbox spawn --title 'Review changes')
worker=$(jq -er .worker <<<"$launch")
branch=$(jq -er .branch <<<"$launch")
record="$XDG_STATE_HOME/ocbox/$worker"
OCBOX_SESSION=$(jq -er .session <<<"$launch")
export OCBOX_SESSION
view=$(ocbox overview)
jq -e --arg worker "$worker" --arg session "$OCBOX_SESSION" '
  .projects == [{project:"Demo",model:"openai/example#low"}] and
  (.threads | length == 1 and .[0].worker == $worker and .[0].session == $session)' <<<"$view" >/dev/null
[[ $view != *private* && $view != *"$tmp"* && $view != *endpoint* ]]
OPENCODE_SESSION_ID=ses_other ocbox overview | jq -e '.threads == []' >/dev/null
if OPENCODE_SESSION_ID=ses_other ocbox review "$worker" changes 0 2>/dev/null; then exit 1; fi
if OCBOX_SESSION=ses_other ocbox review "$worker" changes 0 2>/dev/null; then exit 1; fi
if OPENCODE_SESSION_ID=ses_other ocbox conversation "$worker" 2>/dev/null; then exit 1; fi
if OCBOX_SESSION=ses_other ocbox conversation "$worker" 2>/dev/null; then exit 1; fi
if ocbox review "$worker" shell 0 2>/dev/null; then exit 1; fi
if ocbox review "$worker" diff -1 2>/dev/null; then exit 1; fi
if ocbox review "$worker" pr 0 >"$tmp/out" 2>/dev/null; then exit 1; fi
echo 'ok: the overview omits private settings and reviews require both owner and thread session'

podman exec "$worker" bash -ec '
  echo committed >shared
  git commit -qam change
  echo staged >added
  git add added
  echo edited >>shared
  echo unsaved >untracked
'
ocbox review "$worker" changes 0 | jq -e '.next == null and (.text |
  contains("+committed") and contains("+edited") and contains("+staged") and contains("?? untracked"))' >/dev/null
[[ $(cat shared) == original && ! -e added && ! -e untracked ]]
echo 'ok: local review includes commits, pending edits, staged files and untracked names without touching the host'

echo '{"repository":"example/project"}' >"$record/route.json"
# shellcheck disable=SC2329
gh() {
  if [[ $1 == api ]]; then
    [[ $* == *'repos/example/project/pulls/9/comments?'* ]] || return 1
    echo 'Review comment'
    return
  fi
  [[ $1 == pr && $* == *'--repo github.com/example/project'* ]] || return 1
  case $2 in
    list)
      [[ $* == *"--head $branch"* ]] || return 1
      jq -cn --arg branch "$branch" '[
        {number:12, headRefName:$branch, isCrossRepository:true, state:"OPEN"},
        {number:10, headRefName:"other", isCrossRepository:false, state:"OPEN"},
        {number:1, headRefName:$branch, isCrossRepository:false, state:"MERGED"},
        {number:9, headRefName:$branch, isCrossRepository:false, state:"OPEN"}]' ;;
    view)
      [[ $3 == 9 && $* == *statusCheckRollup* ]] || return 1
      echo '{"number":9,"statusCheckRollup":[{"name":"build","conclusion":"SUCCESS"}]}' ;;
    diff)
      [[ $3 == 9 ]] || return 1
      printf '%023999d📌é%076000dend' 1 2 ;;
    *) return 1 ;;
  esac
}
export branch
export -f gh
ocbox review "$worker" pr 0 | jq -e '.text | contains("SUCCESS")' >/dev/null
ocbox review "$worker" comments 0 | jq -e '.text | contains("Review comment")' >/dev/null
page=$(ocbox review "$worker" diff 0)
jq -e '.next == 24003 and (.text | length == 24000 and endswith("1📌"))' <<<"$page" >/dev/null
for _ in {1..5}; do
  jq -jr .text <<<"$page" >>"$tmp/diff"
  offset=$(jq -r .next <<<"$page")
  if [[ $offset == null ]]; then break; fi
  page=$(ocbox review "$worker" diff "$offset")
done
[[ $offset == null ]]
printf '%023999d📌é%076000dend' 1 2 | cmp - "$tmp/diff"
echo 'ok: reviews select only the owned branch and page long diffs without dropping text'
