# Render the worker's loopback-only model adapter from the route and relay records.
.[0].model as $model
| ($model | capture("^(?<provider>[^/]+)/(?<id>[^#]+)#(?<effort>.+)$")) as $ref
| .[2] as $workerModel
| .[1] | {settings:{
    apiKey:.token, baseURL:"http://127.0.0.1:\(.port)/v1", transport:"http", encoding:"none"
  },
    package:(if $workerModel.path == "/responses" then "@opencode/ai/providers/openai/responses"
      else "@opencode/ai/providers/openai-compatible" end),
    models:{($ref.id):($workerModel | {limit,capabilities} + {name:$ref.id,variants:[{id:$ref.effort}]})}
  }
| {model:$model,providers:{($ref.provider):.}}
