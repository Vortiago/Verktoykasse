#!/usr/bin/env bash
# A failed launch must leave no credentials, partial records or new workers.
source "$(dirname "$0")/fixture.sh"

export OCBOX_CONFIG="$tmp/invalid.json"
echo '{"model":"missing-provider"}' >"$OCBOX_CONFIG"
if ocbox spawn >"$tmp/out" 2>"$tmp/error"; then exit 1; fi
grep -q 'provider/model' "$tmp/error"
[[ ! -s $tmp/out && -z $(find "$XDG_STATE_HOME/ocbox" -mindepth 1 -print -quit) ]]

unset OCBOX_CONFIG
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
