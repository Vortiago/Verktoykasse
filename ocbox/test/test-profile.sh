#!/usr/bin/env bash
# Check the real registry and GitHub without publishing a branch. A third argument opts into local web review.
set -euo pipefail
cd "$(dirname "$0")/.."
export OPENCODE_SESSION_ID=ses_ocfleetNetworkTest
project=${1:?expected a project name}
worker=''
cleanup() {
  if [[ -n $worker ]]; then bash ocbox.sh destroy "$worker"; fi
}
trap cleanup EXIT

record=$(bash ocbox.sh spawn --project "$project")
worker=$(jq -er .worker <<<"$record")
jq -e '.allowWork == false' <<<"$record" >/dev/null
podman inspect "$worker" | jq -e '.[0].Mounts == []' >/dev/null
podman exec "$worker" bash -ec '
  [[ $(wc -l </proc/net/route) == 1 ]]
  if curl -qfs --max-time 5 https://registry.npmjs.org/-/ping; then exit 1; fi
  if ocfleet-web fetch http://localhost/ >/dev/null 2>&1; then exit 1; fi
  if ocfleet-web fetch https://127.0.0.1/ >/dev/null 2>&1; then exit 1; fi
  [[ $(curl -qs -o /dev/null -w "%{http_code}" "$(npm config get registry)marked") == 403 ]]
'
echo 'ok: the worker has no direct route and the proxy rejects unauthorised requests'
podman exec "$worker" bash -ec '
  mkdir -p /tmp/check
  cd /tmp/check
  npm init -y >/dev/null
  npm install --fetch-retries=0 --ignore-scripts marked@15.0.12 @types/node@24.10.1
  test -f node_modules/marked/package.json
  test -f node_modules/@types/node/package.json
  if grep -q 127.0.0.1 package-lock.json; then exit 1; fi
  npm ci --fetch-retries=0 --ignore-scripts --cache=/tmp/fresh
'
echo 'ok: npm installed scoped and unscoped packages twice without recording a worker address'
repository=$(jq -er .repository "${XDG_CONFIG_HOME:-$HOME/.config}/ocbox/projects/$project.json")
branch=${2:-main}
expected=$(git ls-remote --exit-code "https://github.com/$repository.git" "refs/heads/$branch" | cut -f1)
podman exec "$worker" git fetch --quiet --no-tags origin "$branch"
[[ $(podman exec "$worker" git rev-parse FETCH_HEAD) == "$expected" ]]
echo "ok: $worker fetched $repository $branch at $expected"
if [[ ${3:-} == --local-review ]]; then
  jq -e '.reviewModel == "koishi/current#low"' "${XDG_CONFIG_HOME:-$HOME/.config}/ocbox/projects/$project.json" >/dev/null
  podman exec "$worker" bash -ec '
    ocfleet-web fetch https://opencode.ai/docs/permissions >/tmp/public-docs || {
      grep -E "^The (web |reviewer |request )" /tmp/public-docs >&2
      exit 1
    }
    grep -qi Permissions /tmp/public-docs
  '
  echo 'ok: Koishi approved the public documentation and the worker received the page'
fi
