# Keep the OpenCode page shape so the dashboard can reuse its conversation reader.
def error_note:
  if (.error.message | type) == "string" then {error: {message: .error.message}} else {} end;

def output:
  if .type == "text" then {type, text}
  elif .type == "file" then {type, name, mime}
  else empty end;

def tool_metadata($name):
  {title, exit} +
  if $name == "question" then {answers}
  elif $name == "subagent" and .status == "running" and (.sessionID | type) == "string" then {status, sessionID}
  else {} end;

def assistant_part:
  if .type == "tool" then
    .name as $name
    | {type, id, name, state: (.state | {
        status, input, content: [.content[]? | output],
        metadata: (.metadata | tool_metadata($name))
      } + error_note)}
  else output end;

def message:
  {id, type, time: (.time | {created, completed})} as $header
  | if .type == "user" then
      $header + {text, files: [.files[]? | {name, mime}]}
       + if .metadata.source == "tasklist-sidecar" or .metadata.source == "ocfleet.question-answer"
            or .metadata.source == "ocfleet.coordinator-answer" or .metadata.source == "ocfleet.pr-review"
         then {metadata: {source: .metadata.source}} else {} end
    elif .type == "synthetic" then $header + {text, description}
    elif .type == "shell" then $header + {command, status, exit, output: {output: .output.output}}
    elif .type == "assistant" then
      $header + {content: [.content[] | assistant_part]} + error_note
    else empty end;

# OpenCode 2.6.7 can return a cursor to an empty page after a short final page.
{data: [.data[] | message], cursor: {next: (if (.data | length) == $limit then .cursor.next else null end)}}
