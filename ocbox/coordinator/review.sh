# Read only the coordinator's thread records, sandbox changes and attached GitHub branches.

# Keep each page within the same text budget as a thread prompt.
readonly review_page_size=24000

approved_projects() {
  local pattern=$1 file name
  for file in "${XDG_CONFIG_HOME:-$HOME/.config}"/ocbox/projects/*.json; do
    [[ -f $file && ! -L $file ]] || continue
    name=${file##*/}
    name=${name%.json}
    [[ $name =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$ ]] || continue
    jq -c --arg project "$name" --arg pattern "$pattern" '
      select(.directory | strings | startswith("/"))
      | select(.model | strings | test($pattern))
      | {$project,model}' "$file" || fail "could not read project $name"
  done
}

coordinator_overview() {
  local projects
  projects=$(approved_projects "$2" | jq -cs .)
  monitor "$1" | jq -cs --argjson projects "$projects" '
    {$projects,threads:map({worker,session,title,headline,status,activity,queued,lastOutcome,resolvedAt,model,branch,allowWork,
      needsAnswer:(.needsAnswer // 0),
      completed:([.tasks[] | select(.status == "completed")]|length),total:(.tasks|length)})}'
}

conversation() {
  # The dashboard needs tool logs. The coordinator needs only the exchange with the thread.
  messages "$1" "${OPENCODE_SESSION_ID:-}" "${OCBOX_SESSION:-}" "${@:2}" | jq -ec --argjson size "$review_page_size" '
    .data |= [
      .[] | select(.type == "assistant" or (.type == "user" and .metadata.source != "tasklist-sidecar"))
      | {id,type,text:(.text // ([.content[]? | select(.type == "text") | .text] | join("\n")))}
        + if .metadata.source != null then {type:"synthetic", source:.metadata.source} else {} end
      | select(.text != "")
    ]
    | if ([.data[].text | length] | add) > $size then
        ($size / (.data | length) | floor) as $limit
        | .data |= map(if (.text | length) > $limit then .text = .text[:$limit] | .truncated = true else . end)
      else . end'
}

workspace_changes() {
  local revision
  [[ $2 =~ ^[a-f0-9]{64}$ ]] || fail 'expected a recorded container ID'
  revision=$(jq -er '.revision | strings | select(test("^[0-9a-f]{40}([0-9a-f]{24})?$"))' "$1/metadata.json") ||
    fail 'expected a recorded launch revision'
  timeout 30 podman exec -i --workdir /workspace "$2" /bin/sh -eu -s -- "$revision" <<'WORKER'
export GIT_OPTIONAL_LOCKS=0
git rev-parse HEAD
git -c core.fsmonitor=false status --short --untracked-files=all
git -c core.fsmonitor=false diff --no-ext-diff --no-textconv --no-color "$1" --
WORKER
}

github_review() {
  local record=$1 view=$2 repository branch number
  [[ -f $record/route.json ]] || fail 'this thread has no attached repository'
  command -v gh >/dev/null || fail 'GitHub review requires gh on the host'
  repository=$(jq -er '.repository | strings | select(test("^[a-zA-Z0-9_-]+/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$"))' "$record/route.json") ||
    fail 'expected a GitHub repository on this thread'
  branch="ocfleet/${record##*/ocbox-}"
  # A merged PR and its follow-up can share a branch. Exclude forks with the same name.
  number=$(gh pr list --repo "github.com/$repository" --head "$branch" --state all \
    --json number,headRefName,isCrossRepository,state |
    jq -er --arg branch "$branch" '
      map(select(.isCrossRepository == false and .headRefName == $branch)) |
      max_by([.state == "OPEN",.number]) | .number // 0') || fail 'could not list pull requests for this thread'
  if [[ $number == 0 ]]; then echo "No pull request for $branch"; return; fi
  [[ $number =~ ^[1-9][0-9]*$ ]] || fail 'expected a GitHub pull request number'
  case $view in
    pr)
      gh pr view "$number" --repo "github.com/$repository" \
        --json number,title,url,state,isDraft,baseRefName,headRefName,headRefOid,reviewDecision,statusCheckRollup,comments,reviews \
        --jq '{number,title,url,state,isDraft,baseRefName,headRefName,headRefOid,reviewDecision,
          checks:[.statusCheckRollup[]|{name:(.name//.context),status:(.status//.state),conclusion,url:(.detailsUrl//.targetUrl)}],
          comments:[.comments[]|{author:.author.login,body,url}],reviews:[.reviews[]|{author:.author.login,state,body}]}'
      ;;
    diff) gh pr diff "$number" --repo "github.com/$repository" --color never ;;
    comments)
      gh api --hostname github.com --paginate "repos/$repository/pulls/$number/comments?per_page=100" \
        --jq '.[]|{author:.user.login,path,line,body,url:.html_url}'
      ;;
  esac
}

review_page() {
  local offset=$1
  # A UTF-8 character takes up to four bytes. Drain the rest so the producer can report errors.
  tail -c "+$((offset + 1))" | {
    head -c "$((4 * (review_page_size + 1)))"
    cat >/dev/null
  } | jq -Rsc --argjson start "$offset" --argjson size "$review_page_size" '
    .[:$size] as $page | {text:$page,next:(if length > $size then $start + ($page | utf8bytelength) else null end)}'
}

review_thread() {
  local record=$1 container=$2 view=$3 offset=$4
  export GH_PROMPT_DISABLED=1
  if [[ $view == changes ]]; then
    workspace_changes "$record" "$container"
  else
    github_review "$record" "$view"
  fi | review_page "$offset"
}
