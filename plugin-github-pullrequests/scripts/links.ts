const WEB_PREFIX = "https://github.com/"
const PR_PATH = /^([\w-]+)\/([\w.-]+)\/pull\/([1-9]\d{0,14})$/
const OUTPUT_URL = /(?:^|[\s"'`(<[{])https:\/\/(?:github\.com\/([\w-]+\/[\w.-]+)\/pull\/|api\.github\.com\/repos\/([\w-]+\/[\w.-]+)\/pulls\/)([1-9]\d{0,14})(?=$|[\s"'`>)\]},;]|\.(?=\s|$))/gi
/** A longer list is a search result. */
const MAX_LINKS = 10

export function pullRequestRef(url: string) {
  if (!url.startsWith(WEB_PREFIX)) return
  const [, owner, repo, number] = PR_PATH.exec(url.slice(WEB_PREFIX.length)) ?? []
  if (!number || repo === "." || repo === "..") return
  const repository = `${owner}/${repo}`.toLowerCase()
  return { repository, number, url: `${WEB_PREFIX}${repository}/pull/${number}` }
}

/** The pull requests that a tool result names and that its call can have created. */
export function resultLinks(output: string) {
  const urls = new Set<string>()
  for (const [, web, api, number] of output.matchAll(OUTPUT_URL)) {
    const ref = pullRequestRef(`${WEB_PREFIX}${web ?? api}/pull/${number}`)
    if (ref) urls.add(ref.url)
  }
  return urls.size > MAX_LINKS ? [] : [...urls]
}
