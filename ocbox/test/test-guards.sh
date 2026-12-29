#!/usr/bin/env bash
# A failed launch must leave no credentials, partial records or new workers.
source "$(dirname "$0")/fixture.sh"

export OCBOX_CONFIG="$tmp/invalid.json"
if ocbox spawn --allow-work 'test' >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'restricted --project' "$tmp/error"
echo '{"model":"missing-provider"}' >"$OCBOX_CONFIG"
if ocbox spawn >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'provider/model' "$tmp/error"
[[ ! -s $tmp/out && -z $(find "$XDG_STATE_HOME/ocbox" -mindepth 1 -print -quit) ]]

cat >"$OCBOX_CONFIG" <<'JSON'
{
  "model": "fixture/echo",
  "providers": {
    "fixture": {
      "name": "Fixture",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {"apiKey":"fixture", "baseURL":"http://127.0.0.1:7812/v1"},
      "models": {"echo":{"name":"Echo","variants":[{"id":"low","body":{"effort":"low"}}]}}
    }
  }
}
JSON
if ocbox spawn --model fixture/echo#unsupported >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'unsupported effort' "$tmp/error" || { cat "$tmp/error" >&2; exit 1; }
[[ ! -s $tmp/out && -z $(find "$XDG_STATE_HOME/ocbox" -mindepth 1 -print -quit) ]]
if ocbox spawn --model other/echo >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'approved model' "$tmp/error"
[[ ! -s $tmp/out && -z $(find "$XDG_STATE_HOME/ocbox" -mindepth 1 -print -quit) ]]

echo '{"model":"missing/no-such-model"}' >"$OCBOX_CONFIG"
if ocbox spawn >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'unavailable.*missing/no-such-model' "$tmp/error"
[[ ! -s $tmp/out && -z $(find "$XDG_STATE_HOME/ocbox" -mindepth 1 -print -quit) ]]

unset OCBOX_CONFIG
export XDG_CONFIG_HOME="$tmp/config"
mkdir -p "$XDG_CONFIG_HOME/ocbox/projects"
jq -n --arg directory "$PWD" '{directory:$directory,model:"openai/gpt-6.2-sol#medium",repository:"example/project"}' \
  >"$XDG_CONFIG_HOME/ocbox/projects/example.json"
if ocbox spawn --project ../example 'test' >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'project name' "$tmp/error"
if ocbox spawn --project missing 'test' >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'unknown project' "$tmp/error"
if ocbox spawn --project example --model openai/other#high 'test' >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'approved model' "$tmp/error"
[[ ! -s $tmp/out && -z $(find "$XDG_STATE_HOME/ocbox" -mindepth 1 -print -quit) ]]

fail_port_lookup() (
  export failed_id="$tmp/failed-id"
  # The child Bash process calls this function after starting a real container.
  # shellcheck disable=SC2329
  podman() {
    if [[ $1 == port ]]; then
      echo "$2" >"$failed_id"
      return 1
    fi
    command podman "$@"
  }
  export -f podman
  ocbox spawn
)
if fail_port_lookup >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
[[ -s $tmp/failed-id && ! -s $tmp/out ]]
if podman container exists "$(<"$tmp/failed-id")"; then exit 1; fi
[[ -z $(find "$XDG_STATE_HOME/ocbox" -mindepth 1 -print -quit) ]]

echo "# New recipe $tmp" >>.opencode/Containerfile
if ocbox spawn >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'build' "$tmp/error"
[[ ! -s $tmp/out && -z $(ocbox list) ]]
echo 'ok: failed launches leave no state or containers and changed recipes need an explicit build'
