import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { optional, recordFile, sameBinding, threadRecord, type Binding } from "../background/records.ts"
import type { connectWorker } from "../background/worker.ts"
import { isWorkerModel } from "../model-ref.ts"

export const reviewProfiles = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ocbox", "projects")
export const repositoryPattern = /^[\w-]+\/[\w-][\w.-]*$/
const policyFile = "pr-review-authority.json"

export type WatchPolicy = { reviewer: string, requiredPrefix: string }
export type ReviewApproval = {
  binding: Binding, repository: string, profile: string, project: string, model: string,
  label: string, check: string, watch?: WatchPolicy, lastResolvedAt: number
}

function validWatch(value: WatchPolicy | undefined) {
  return value && typeof value.reviewer === "string" && /^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/.test(value.reviewer) &&
    typeof value.requiredPrefix === "string" && value.requiredPrefix.trim() &&
    value.requiredPrefix.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(value.requiredPrefix)
}

export async function reviewApproval(record: string, worker: string, readThread = threadRecord, profiles = reviewProfiles) {
  const raw = await recordFile(record, policyFile)
  if (!raw) return
  const approval: ReviewApproval | null = JSON.parse(raw)
  if (!approval?.binding || !isWorkerModel(approval.model) || typeof approval.profile !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(approval.profile) ||
      typeof approval.repository !== "string" || !repositoryPattern.test(approval.repository) ||
      typeof approval.project !== "string" || !approval.project.startsWith("/") ||
      typeof approval.label !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,49}$/.test(approval.label) ||
      typeof approval.check !== "string" || !approval.check.trim() || approval.check.length > 100 ||
      /[\x00-\x1f\x7f]/.test(approval.check) || (approval.watch != null && !validWatch(approval.watch))) return
  const current = await readThread(worker, approval.binding.owner)
  if (!current || !sameBinding(current.thread, approval.binding) || current.assignment.resolvedAt != null ||
      current.assignment.project !== approval.project || current.assignment.model !== approval.model ||
      current.assignment.branch !== `ocfleet/${worker.slice(6)}`) return

  const [profileRaw, routeRaw] = await Promise.all([
    recordFile(profiles, `${approval.profile}.json`), recordFile(record, "route.json"),
  ])
  if (!profileRaw || !routeRaw) return
  const profile = JSON.parse(profileRaw), route = JSON.parse(routeRaw)
  const policy = profile?.prReview
  const watch = policy?.watch
  if (profile?.repository !== approval.repository || route?.repository !== approval.repository || route.model !== approval.model ||
      (route.profile != null && route.profile !== approval.profile) ||
      typeof profile.directory !== "string" || !profile.directory.startsWith("/") ||
      await optional(realpath(profile.directory)) !== approval.project ||
      policy?.label !== approval.label || policy.check !== approval.check ||
      (watch != null && !validWatch(watch)) || watch?.reviewer !== approval.watch?.reviewer ||
      watch?.requiredPrefix !== approval.watch?.requiredPrefix) return
  return { ...approval, lastResolvedAt: current.assignment.lastResolvedAt ?? 0 }
}

type WorkerSession = Awaited<ReturnType<typeof connectWorker>>["data"]
export function sameReviewModel(worker: WorkerSession, model: string) {
  return !worker.parentID && !worker.time.archived && !worker.revert && worker.model &&
    `${worker.model.providerID}/${worker.model.id}#${worker.model.variant ?? ""}` === model
}
