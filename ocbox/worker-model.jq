# Render the worker's loopback-only model adapter from the route and relay records.
.[0].model as $model
| ($model | capture("^(?<provider>[^/]+)/(?<id>[^#]+)#(?<effort>.+)$")) as $ref
| .[2] as $workerModel
| .[1] | {settings:{
    apiKey:.token, baseURL:"http://127.0.0.1:\(.port)/v1", transport:"http", encoding:"none"
  }} + (if $ref.provider == "openai" then {} else {
    package:"@opencode/ai/providers/openai-compatible",
    models:{($ref.id):(($workerModel | objects) + {name:$ref.id,variants:[{id:$ref.effort}]})}
  } end)
| {model:$model,providers:{($ref.provider):.}}
