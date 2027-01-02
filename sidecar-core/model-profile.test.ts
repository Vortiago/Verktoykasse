// Plugins can share a route without changing the meaning of their direct model settings.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { loadModelProfile, modelAt, modelProfile } from "./model-profile.ts"

const defaults = { timeoutMs: 240_000 }
const weekday = { days: ["Mon", "Tue", "Wed", "Thu", "Fri"], start: "12:00", end: "18:00", model: "peak/included#low" }
const scheduled = { model: "off/discount", schedule: { timeZone: "UTC", windows: [weekday] } }

test("only named consumers read the shared JSON file and a model override replaces its schedule", t => {
  const folder = mkdtempSync(join(tmpdir(), "profiles-"))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const config = join(folder, "opencode")
  mkdirSync(config)
  const path = join(config, "sidecar-profiles.json")
  const named = { profile: "review" }
  assert.throws(() => loadModelProfile(named, defaults, folder), /sidecar-profiles.json/)
  writeFileSync(path, '{"invalid JSON": sensitive}')
  assert.throws(() => loadModelProfile(named, defaults, folder), /expected valid JSON/)
  assert.equal(loadModelProfile({}, defaults, folder).primary.model, undefined)
  writeFileSync(path, JSON.stringify({ review: scheduled }))
  const now = Date.parse("2027-01-01T13:00Z")
  const route = loadModelProfile(named, defaults, folder)
  assert.equal(modelAt(route.primary, undefined, now).model?.providerID, "peak")
  const other = loadModelProfile({ ...named, model: "other/new" }, defaults, folder)
  assert.equal(modelAt(other.primary, undefined, now).model?.providerID, "other")
})

test("every tier selects the weekday window from its inclusive start to its exclusive end", () => {
  const profile = modelProfile({ ...scheduled, backups: [scheduled, scheduled] }, defaults)
  for (const tier of [profile.primary, ...profile.backups]) {
    const provider = (time: string) => modelAt(tier, undefined, Date.parse(time)).model?.providerID
    assert.equal(provider("2027-01-01T11:59:59Z"), "off")
    assert.equal(provider("2027-01-01T12:00:00Z"), "peak")
    assert.equal(provider("2027-01-01T17:59:59Z"), "peak")
    assert.equal(provider("2027-01-01T18:00:00Z"), "off")
    assert.equal(provider("2027-01-02T12:30:00Z"), "off")
    assert.equal(provider("2027-01-03T16:30:00Z"), "off")
  }
})

test("an overnight window starts on the named day and follows both daylight saving transitions", () => {
  const window = { ...weekday, days: ["Sat"], start: "23:00", end: "03:30" }
  const schedule = { timeZone: "America/New_York", windows: [window] }
  const { primary } = modelProfile({ ...scheduled, schedule }, defaults)
  const matched = (time: string) => modelAt(primary, undefined, Date.parse(time)).window
  assert.equal(matched("2027-03-14T03:59Z"), undefined)
  assert.equal(matched("2027-03-14T04:00Z"), 1)
  assert.equal(matched("2027-03-14T05:00Z"), 1)
  assert.equal(matched("2027-03-14T07:29Z"), 1)
  assert.equal(matched("2027-03-14T07:30Z"), undefined)
  assert.equal(matched("2027-11-07T05:30Z"), 1)
  assert.equal(matched("2027-11-07T06:30Z"), 1)
  assert.equal(matched("2027-11-07T08:30Z"), undefined)
})

test("a misspelt or ambiguous schedule cannot silently select a paid model", () => {
  const overnight = { ...weekday, days: ["Sun"], start: "20:00", end: "13:00" }
  for (const windows of [
    [weekday, overnight], [weekday, weekday], [{ ...weekday, start: "12" }], [{ ...weekday, end: "25:00" }],
    [{ ...weekday, days: ["holiday"] }], [{ ...weekday, days: ["Tue", "Tue"] }], [{ ...weekday, end: "12:00" }],
    [{ ...weekday, model: "session" }], [],
  ]) {
    const backup = { ...scheduled, schedule: { timeZone: "UTC", windows } }
    assert.throws(() => modelProfile({ backups: [backup] }, defaults), /expected|overlap/)
  }
  assert.throws(() => modelProfile({ ...scheduled, schedule: { windows: [weekday] } }, defaults), /timeZone/)
  assert.throws(() => modelProfile({ ...scheduled, schedule: { timeZone: "nowhere", windows: [weekday] } }, defaults), /zone/i)
  const { primary } = modelProfile({ ...scheduled, schedule: {
    timeZone: "UTC", windows: [weekday, { ...weekday, start: "18:00", end: "00:00" }],
  } }, defaults)
  assert.equal(modelAt(primary, undefined, Date.parse("2027-01-04T18:00Z")).window, 2)
})

test("direct model, timeout and backup list override a profile without affecting other consumers", () => {
  assert.equal(modelProfile({}, defaults).primary.model, undefined)
  const direct = modelProfile({ model: "other/new" }, defaults)
  assert.deepEqual(direct.primary.model, { providerID: "other", id: "new" })
  assert.equal(direct.primary.timeoutMs, defaults.timeoutMs)
  const profiles = { shared: { model: "local/one", backups: [{ model: "cloud/other" }] } }
  const custom = modelProfile({ profile: "shared", model: "session", timeoutMs: 50, backups: [] }, defaults, profiles)
  assert.equal(custom.primary.model, undefined)
  assert.equal(custom.primary.timeoutMs, 50)
  assert.equal(custom.backups.length, 0)
  assert.equal(modelProfile({ profile: "shared" }, defaults, profiles).backups.length, 1)
})

test("a named profile configures an hour on the primary and five minutes on one backup", () => {
  const profiles = {
    review: {
      model: "local/team/reviewer#high", timeoutMs: 3_600_000,
      backups: [{ model: "cloud/fast#low", timeoutMs: 300_000 }],
    },
  }
  const route = modelProfile({ profile: "review" }, defaults, profiles)
  assert.deepEqual(route.primary.model, { providerID: "local", id: "team/reviewer", variant: "high" })
  assert.equal(route.primary.timeoutMs, 3_600_000)
  assert.equal(route.backups.length, 1)
  assert.deepEqual(route.backups[0].model, { providerID: "cloud", id: "fast", variant: "low" })
  assert.equal(route.backups[0].timeoutMs, 300_000)
})

test("invalid or recursive backups fail at configuration time", () => {
  const backup = { model: "cloud/fast" }
  assert.equal(modelProfile({ backups: [backup, { model: "other/light" }] }, defaults).backups.length, 2)
  for (const backups of [
    [backup, backup, backup], [null], [{}], [{ model: "session" }], [{ ...backup, timeoutMs: 0 }],
    [{ ...backup, backups: [backup] }], [{ ...backup, timeout: 250 }], [{ model: "bad" }], "provider/model",
  ]) {
    assert.throws(() => modelProfile({ backups }, defaults), /expected/)
  }
  for (const profile of ["missing", "", "toString", false]) {
    assert.throws(() => modelProfile({ profile }, defaults), /profile/)
  }
  assert.throws(() => modelProfile({ profile: "review" }, defaults, { review: { ...backup, backups: null } }), /backups/)
})
