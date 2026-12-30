# Only the host record identifies the worker. Sidecars contribute display fields.
def activity($state):
  if $ARGS.named.waitingForPermission then "permission"
  elif $state.id != $meta.session then "unknown"
  elif ($state.busySince | type) == "number" then "busy"
  elif ($state.idleSince | type) != "number" then "unknown"
  elif $state.outcome == "failed" or $state.outcome == "interrupted" then $state.outcome
  else "idle" end;

def tasks:
  [ .data.list.tasks | arrays | .[] | objects
    | select((.subject | type) == "string")
    | select(.status == "pending" or .status == "in_progress" or .status == "waiting"
             or .status == "blocked" or .status == "completed")
    | {subject: .subject[:120], status} ];

def results:
  .data.results | objects
  | select((.columns | type) == "array" and (.rows | type) == "array")
  | select((.columns | length) >= 1 and (.columns | length) <= 2 and all(.columns[]; type == "string"))
  | (.columns | length + 1) as $width
  | {scope: ((.scope | strings | .[:64]) // null),
     columns: [.columns[] | .[:32]],
     rows: [.rows[:4][] | arrays | select(length == $width and all(.[]; type == "string")) | map(.[:40])]};

split("\u0000")[:3] | map(try fromjson catch null) as [$state, $list, $summary]
| (try ($list | tasks) catch []) as $tasks
| $meta | {worker, session, project, model, branch, allowWork: (.allowWork // false), $status, resolvedAt,
           activity: (try activity($state) catch "unknown")}
# Only monitor returns sidecar text. The listing contains the parent ID and counts.
| if $ARGS.named | has("coordinator") then
    . + {revision: $meta.revision, coordinator: ($ARGS.named.coordinator | select(. != "")) // null,
         completed: ([$tasks[] | select(.status == "completed")] | length), total: ($tasks | length)}
  else
    . + {title: (try ($state | select(.id == $meta.session) | .title | strings
                      | select(. != $meta.worker) | .[:72]) catch null) // null,
         tasks: $tasks,
         hasTaskList: (try ($list.data.list.tasks == [] or ($tasks | length) > 0) catch false),
         headline: (try ($summary.data.headline | strings | .[:72]) catch null) // null,
         pitch: (try ($summary.data.pitch | strings | .[:1500]) catch null) // null,
         markdown: (try ($summary.data.markdown == true) catch false),
         results: (try ($summary | results) catch null) // null}
  end
