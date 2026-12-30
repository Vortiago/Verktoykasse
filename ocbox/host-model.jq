# Select only the public model shape needed by the worker adapter.
($ref | capture("^(?<provider>[^/]+)/(?<id>[^#]+)#(?<effort>.+)$")) as $model
| first(.data[] | select(.providerID == $model.provider and .id == $model.id
    and .enabled and .capabilities.tools and any(.variants[]; .id == $model.effort)
    and ($model.provider == "openai" or .package == "@opencode/ai/providers/openai-compatible")))
| {limit, capabilities:{tools:true,input:[.capabilities.input[] | select(. == "text" or . == "image")],output:["text"]}}
