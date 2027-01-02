#!/usr/bin/env bash
# Build the real project image and check its tools without host installations.
set -euo pipefail
cd "$(dirname "$0")/../.."

image=$(bash ocbox/ocbox.sh build)
[[ $image == localhost/ocbox-project:* ]]
podman run --rm --pull=never --network=none --cap-drop=all \
  --security-opt=no-new-privileges --entrypoint /bin/bash "$image" -ec '
  [[ $(id -u) != 0 && $PWD == /workspace && -w $PWD && -w $HOME ]]
  [[ $(opencode --version) == "opencode v2.6.7" ]]
  # The shared plugin tests create scripts here regardless of TMPDIR.
  folder=$(mktemp -d /tmp/opencode/auto-mode-script-XXXXXXXX)
  rmdir "$folder"
  git --version
  node --version
  npm --version
  shellcheck --version
'
cd ocbox
tar -cf - ocbox.sh activity.sh coordinator/review.sh image/ocbox-start image/ocfleet-web proxy/pre-receive package.json sidebar.ts threads.ts model-ref.ts test/*.sh test/model.cjs test/sidebar.test.ts |
  podman run -i --rm --pull=never --network=none --cap-drop=all \
    --security-opt=no-new-privileges --entrypoint /bin/bash "$image" -ec '
    tar -xf -
    shellcheck -x -P test ocbox.sh activity.sh image/ocbox-start image/ocfleet-web proxy/pre-receive test/*.sh
    shellcheck -s bash coordinator/review.sh
    node --check test/model.cjs
    node --test test/sidebar.test.ts
  '
echo 'ok: project image runs OpenCode and the Verktoykasse tools as a non-root user'
