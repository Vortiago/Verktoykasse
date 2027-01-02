# shellcheck shell=bash disable=SC2154
# Read live OpenCode activity independently of sidecar display data.

activity_api() {
  api "$1" --max-time 2 --max-filesize 1048576
}

thread_activity() {
  local session_info=null queued=null pending=null execution=null
  if [[ -n $endpoint ]]; then
    session_info=$(activity_api "session/$session" 2>/dev/null |
      jq -ecs 'select(length == 1) | .[0].data | objects | {id,outcome,idle:.time.idle}') || session_info=null
    queued=$(activity_api "session/$session/inbox" 2>/dev/null |
      jq -ecs 'select(length == 1) | .[0].data | arrays | select(all(.[]; (.type | type) == "string"))
        | [ .[] | select(.type == "user") ] | length' 2>/dev/null) || queued=null
    pending=$(requests 2>/dev/null) || pending=null
    # Read execution last so a prompt moving out of the inbox is still seen as work.
    execution=$(activity_api session/active 2>/dev/null |
      jq -cs --arg session "$session" 'select(length == 1) | .[0].data | objects | has($session)') ||
      execution=null
  fi
  printf '%s\n' "${session_info:-null}" "${queued:-null}" "${pending:-null}" "${execution:-null}" |
    jq -cs --arg session "$session" '
    . as [$info,$queued,$requests,$running]
    | (if $info.id == $session then $info.outcome else null end) as $outcome
    | {queued:$queued,requests:$requests,lastOutcome:$outcome,
       activity:(if $info.id != $session then "unknown"
       elif ($requests | length) > 0 then "permission"
       elif $requests == null or $queued == null or $running == null then "unknown"
       elif $running then "busy"
       elif $queued > 0 then "queued"
       elif ($info.idle | type) != "number" then "unknown"
       elif $outcome == "failed" or $outcome == "interrupted" then $outcome
       else "idle" end)}'
}

last_thread_reply() {
  local page reply tmp cached
  cached=$(jq -c --arg session "$session" 'select(.session == $session) | .reply' "$record/last-reply.json" 2>/dev/null) || cached=null
  if [[ -n $endpoint ]] &&
     page=$(activity_api "session/$session/message?order=desc&limit=12" 2>/dev/null ||
            activity_api "session/$session/message?order=desc&limit=2" 2>/dev/null); then
    reply=$(jq -cs --arg mode "$1" '
      select(length == 1) | .[0].data as $messages | ($messages | map(.type) | index("idle")) as $at
      | select($at != null and ($mode != "fresh" or $at == 0))
      | $messages[$at] as $end | $messages[$at + 1] as $reply
      | select($reply != null)
      | {text:([ $reply.content[]? | select(.type == "text") | .text ] | join("\n") | .[:24000]),
         error:($end.error // $reply.error)}' <<<"$page") || reply=
    if [[ -n $reply ]]; then
      # A cached reply survives temporarily unavailable history without asserting idleness.
      if tmp=$(mktemp "$record/last-reply.XXXXXXXX"); then
        jq -c --arg session "$session" '{$session,reply:.}' <<<"$reply" >"$tmp" &&
          mv "$tmp" "$record/last-reply.json"
      fi
      jq -c '{reply:.}' <<<"$reply"
      return
    fi
  fi
  if [[ $1 == fresh ]]; then echo '{"reply":null}'; return; fi
  jq -c '{reply:.} + if . != null then {replyStale:true} else {} end' <<<"${cached:-null}"
}
