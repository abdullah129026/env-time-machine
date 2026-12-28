// Env domain logic: current-state reads, server-side masking, key
// validation, and the change-set builders the API routes hand to the
// commit_version RPC. Everything here is pure or stub-testable; the DB
// contract itself is asserted against the migration SQL in the tests.
import { parseDotenv } from './dotenv.js'
import { diffBetween } from './diff.js'
import { selectAll, selectInChunks } from './paged.js'

export const ENVS = ['dev', 'staging', 'prod']

// server-side mask: fixed length for every value, reveals nothing about
// the real length. The only route that ever returns plaintext is reveal.
export const MASK = '●●●●●●'

// 400-class input errors. Routes map these to 400, anything else to 500.
export class InputError extends Error {
  constructor(message) {
    super(message)
    this.name = 'InputError'
    this.status = 400
  }
}

export function keyNameError(key) {
  if (typeof key !== 'string' || key === '') return 'key is required'
  if (key.length > 128) return 'key is too long (max 128 characters)'
  if (!/^[A-Za-z_]/.test(key)) return 'key must start with a letter or underscore'
  if (!/^[A-Za-z0-9_]+$/.test(key)) return 'key may only contain letters, digits, and underscores'
  return null
}

// Current state is derived, not stored: the highest-seq version's
// variable_states, rows with deleted = false. The states are read
// directly and paged (lib/paged.js): embedding them in the versions
// select caps the snapshot at 1000 keys, and a truncated current state
// makes import and rollback compute their change sets against a subset.
// ponytail: three round trips instead of a real join, because PostgREST
// has no subselect; the indexes keep each one cheap.
async function statesForVersion(svc, versionId, { liveOnly = false } = {}) {
  const { data, error } = await selectAll(() => {
    let q = svc
      .from('variable_states')
      .select('key, value, deleted')
      .eq('version_id', versionId)
    if (liveOnly) q = q.eq('deleted', false)
    return q.order('key')
  })
  if (error) throw error
  return data
}

export async function getCurrentState(svc, projectId, envName) {
  const { data: env, error: envErr } = await svc
    .from('environments')
    .select('id, version_seq')
    .eq('project_id', projectId)
    .eq('name', envName)
    .maybeSingle()
  if (envErr) throw envErr
  if (!env || env.version_seq === 0) return []

  const { data: head, error: verErr } = await svc
    .from('versions')
    .select('id')
    .eq('environment_id', env.id)
    .eq('seq', env.version_seq)
    .maybeSingle()
  if (verErr) throw verErr
  if (!head) return []

  const rows = await statesForVersion(svc, head.id, { liveOnly: true })
  return rows
    .map((r) => ({ key: r.key, value: r.value ?? '' }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

export function maskState(state) {
  return state.map(({ key }) => ({ key, value: MASK }))
}

// The single mutation path: version row + variable_states rows + audit
// row commit as one unit inside the RPC, or roll back together.
export async function writeVersion(svc, { projectId, env, actorId, actorEmail, message, kind, changes }) {
  const { data, error } = await svc.rpc('commit_version', {
    p_project_id: projectId,
    p_env_name: env,
    p_actor_id: actorId,
    p_actor_email: actorEmail ?? '',
    p_message: message,
    p_kind: kind,
    p_changes: changes,
  })
  if (error) throw error
  return data
}

// Bulk replace: the full new state minus the current state, as RPC
// change entries. Keys in the input are set (or tombstoned when deleted),
// keys in current state but absent from the input are tombstoned too.
// Tombstones carry value null and deleted true; the RPC copies deleted
// rows into every later snapshot, so deleted keys stay resurrectable.
export function replaceChanges(current, nextEntries) {
  const next = new Map()
  for (const e of nextEntries) next.set(e.key, e) // last wins

  const changes = []
  for (const { key, value, deleted } of next.values()) {
    changes.push({ key, value: deleted ? null : value, deleted: !!deleted })
  }
  const nextKeys = new Set(next.keys())
  for (const { key } of current) {
    if (!nextKeys.has(key)) changes.push({ key, value: null, deleted: true })
  }
  return changes
}

// Import preview diff: added / updated / deleted vs current state.
// Values shown are from the user's own paste, never from the database.
export function diffImport(current, parsedEntries) {
  const cur = new Map(current.map((e) => [e.key, e.value]))
  const next = new Map(parsedEntries.map((e) => [e.key, e.value]))
  const added = []
  const updated = []
  const deleted = []
  for (const [key, value] of next) {
    if (!cur.has(key)) added.push({ key, value })
    else if (cur.get(key) !== value) updated.push({ key, value })
  }
  for (const key of cur.keys()) {
    if (!next.has(key)) deleted.push({ key })
  }
  return { added, updated, deleted }
}

// Import apply: replace semantics. The paste is the source of truth, so
// keys absent from the paste are tombstoned; only pasted keys named in
// `apply` (or all of them with 'all') are written. Keys in the paste but
// not in `apply` stay untouched: nothing is silently overwritten.
export function importChanges(current, parsedEntries, apply) {
  const next = new Map(parsedEntries.map((e) => [e.key, e.value]))
  const overlayKeys = apply === 'all' ? [...next.keys()] : apply
  for (const k of overlayKeys) {
    if (!next.has(k)) throw new InputError(`key not in paste: ${k}`)
  }
  const changes = overlayKeys.map((k) => ({ key: k, value: next.get(k), deleted: false }))
  for (const { key } of current) {
    if (!next.has(key)) changes.push({ key, value: null, deleted: true })
  }
  return { changes, appliedCount: overlayKeys.length }
}

function invalidKeys(entries) {
  return entries.map((e) => e.key).filter((k) => keyNameError(k))
}

// Preview: parse and diff, never write.
export async function previewImport(svc, projectId, envName, text) {
  const { entries, errors, skipped } = parseDotenv(text)
  const current = await getCurrentState(svc, projectId, envName)
  return { entries, errors, skipped, invalid: invalidKeys(entries), diff: diffImport(current, entries) }
}

// Apply: one version via the RPC, kind 'import'.
export async function applyImport(svc, { projectId, envName, actorId, actorEmail, text, apply }) {
  if (apply !== 'all' && !Array.isArray(apply)) {
    throw new InputError("apply must be 'all' or a list of keys")
  }
  if (Array.isArray(apply)) {
    for (const k of apply) {
      const err = keyNameError(k)
      if (err) throw new InputError(err)
    }
  }
  const { entries, errors } = parseDotenv(text)
  if (errors.length) {
    throw new InputError(
      `parse errors: ${errors.map((e) => `line ${e.line}: ${e.message}`).join('; ')}`
    )
  }
  const invalid = invalidKeys(entries)
  if (invalid.length) throw new InputError(`invalid key names: ${invalid.join(', ')}`)

  const current = await getCurrentState(svc, projectId, envName)
  const { changes, appliedCount } = importChanges(current, entries, apply)
  return writeVersion(svc, {
    projectId,
    env: envName,
    actorId,
    actorEmail,
    message: `Import .env (${appliedCount} keys)`,
    kind: 'import',
    changes,
  })
}

// 409-class error for stale-head writes. The client rendered its confirm
// dialog from an older head, so the route hands back the current head seq
// and the freshly recomputed diff instead of applying a stale write.
export class HeadMovedError extends Error {
  constructor(currentSeq, diff) {
    super('head moved')
    this.name = 'HeadMovedError'
    this.status = 409
    this.currentSeq = currentSeq
    this.diff = diff
  }
}

// The prod confirm gate, one shared check for every write route: prod
// writes need the client to have shown the confirm dialog first and pass
// confirmed: true. dev and staging never require it.
export function requireProdConfirm(env, confirmed) {
  if (env === 'prod' && confirmed !== true) throw new InputError('confirm_required')
}

// The environment row, the only read the head-dependent functions share.
async function getEnvHead(svc, projectId, envName) {
  const { data, error } = await svc
    .from('environments')
    .select('id, version_seq')
    .eq('project_id', projectId)
    .eq('name', envName)
    .maybeSingle()
  if (error) throw error
  return data
}

// Live state of one specific version, plus its seq for rollback messages.
export async function getVersionState(svc, versionId) {
  const { data, error } = await svc
    .from('versions')
    .select('environment_id, seq')
    .eq('id', versionId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new InputError('version not found')
  const states = await statesForVersion(svc, versionId)
  const live = states
    .filter((r) => !r.deleted)
    .map((r) => ({ key: r.key, value: r.value ?? '' }))
  return { environmentId: data.environment_id, seq: data.seq, live }
}

// History: newest-first versions with each version's masked diff against
// its predecessor. Diffs are computed from the snapshots server-side, and
// diffBetween only ever emits the fixed mask, so the response carries no
// plaintext. Cap 100 versions per page; one extra row is fetched so the
// oldest shown version still has its predecessor for the diff. A search or
// key filter scans in batches past the newest 100 until it has 100 matches
// or runs out of versions: filtering only the newest page made older
// matches silently unfindable, and the UI hides the "100 newest" hint
// while a filter is active, so nothing said the search was partial.
export async function getHistory(svc, projectId, envName, { search = '', key = '' } = {}) {
  const head = await getEnvHead(svc, projectId, envName)
  if (!head) throw new InputError('unknown environment')
  if (head.version_seq === 0) return { versions: [], total: 0, hasMore: false }

  const q = search.trim().toLowerCase()
  const k = key.trim()
  const matches = (v) =>
    (!q || v.message.toLowerCase().includes(q) || v.diff.some((d) => d.key.toLowerCase().includes(q))) &&
    (!k || v.diff.some((d) => d.key === k))

  const versions = []
  let hasMore = false
  // Each batch is 100 candidates plus the next older version, whose
  // snapshot is the oldest candidate's predecessor. The next batch starts
  // at that extra row, so its own diff is computed against its real
  // predecessor instead of the empty state.
  for (let offset = 0; ; offset += 100) {
    const { data: rows, error } = await svc
      .from('versions')
      .select('id, seq, message, actor_email, kind, created_at')
      .eq('environment_id', head.id)
      .order('seq', { ascending: false })
      .range(offset, offset + 100)
    if (error) throw error
    if (!rows?.length) break

    const batch = await diffVersions(svc, rows)
    const candidates = batch.slice(0, 100)
    for (const v of candidates) {
      if (!matches(v)) continue
      if (versions.length === 100) {
        hasMore = true
        break
      }
      versions.push(v)
    }
    if (hasMore) break
    if (rows.length <= 100) break // reached the oldest version
    if (!q && !k) {
      hasMore = true // unfiltered page is just the newest 100
      break
    }
    if (versions.length === 100) {
      hasMore = true // older versions remain unscanned
      break
    }
  }
  return { versions, total: head.version_seq, hasMore }
}

// Masked diffs for one batch of version rows (newest first). States are
// read directly and paged: embedding them caps the whole response at 1000
// state rows across all versions in the batch, so diffs silently lose keys.
async function diffVersions(svc, rows) {
  const { data: states, error } = await selectInChunks(
    rows.map((v) => v.id),
    (chunk) =>
      svc
        .from('variable_states')
        .select('version_id, key, value, deleted')
        .in('version_id', chunk)
        .order('version_id')
        .order('key')
  )
  if (error) throw error
  const statesByVersion = new Map()
  for (const r of states) {
    if (!statesByVersion.has(r.version_id)) statesByVersion.set(r.version_id, [])
    statesByVersion.get(r.version_id).push(r)
  }
  const liveOf = (v) =>
    (statesByVersion.get(v?.id) ?? [])
      .filter((r) => !r.deleted)
      .map((r) => ({ key: r.key, value: r.value ?? '' }))

  return rows.map((v, i, all) => ({
    id: v.id,
    seq: v.seq,
    message: v.message,
    actor_email: v.actor_email,
    kind: v.kind,
    created_at: v.created_at,
    diff: diffBetween(liveOf(all[i + 1]), liveOf(v)),
  }))
}

// Rollback change set: make the new head match the target's live state.
// Target-live keys are set, current-live keys missing from the target are
// tombstoned. The RPC base-copies the current snapshot first, so deleted
// keys resurrect from their tombstones in the target version.
export function rollbackChanges(current, targetLive) {
  const t = new Map(targetLive.map((e) => [e.key, e.value]))
  const changes = []
  for (const [key, value] of t) changes.push({ key, value, deleted: false })
  for (const { key } of current) {
    if (!t.has(key)) changes.push({ key, value: null, deleted: true })
  }
  return changes
}

// Rollback preview: the masked diff the rollback would apply right now
// (current head -> target), plus the head seq it was computed against.
// The prod confirm dialog must show this, not the target version's own
// diff against its predecessor: that one invents changes that will not
// happen and hides deletions that will. Read-only, writes nothing.
export async function previewRollback(svc, { projectId, env, targetVersionId }) {
  if (!targetVersionId) throw new InputError('targetVersionId is required')
  const head = await getEnvHead(svc, projectId, env)
  if (!head) throw new InputError('unknown environment')
  const current = await getCurrentState(svc, projectId, env)
  const target = await getVersionState(svc, targetVersionId)
  if (target.environmentId !== head.id) throw new InputError('version not found in this environment')
  return { headSeq: head.version_seq, diff: diffBetween(current, target.live) }
}

// Rollback: non-destructive, one new version at the head, kind 'rollback'.
// The head seq the confirm dialog was rendered from must still match, or
// the client gets the fresh diff and a 409 to re-confirm against.
export async function rollbackVersion(svc, { projectId, env, actorId, actorEmail, targetVersionId, headSeq, confirmed }) {
  requireProdConfirm(env, confirmed)
  if (!targetVersionId) throw new InputError('targetVersionId is required')
  if (!Number.isInteger(headSeq)) throw new InputError('headSeq is required')

  const head = await getEnvHead(svc, projectId, env)
  if (!head) throw new InputError('unknown environment')
  const current = await getCurrentState(svc, projectId, env)
  const target = await getVersionState(svc, targetVersionId)
  if (target.environmentId !== head.id) throw new InputError('version not found in this environment')
  if (headSeq !== head.version_seq) {
    throw new HeadMovedError(head.version_seq, diffBetween(current, target.live))
  }
  if (target.seq === head.version_seq) throw new InputError('target is already the head version')

  const versionId = await writeVersion(svc, {
    projectId,
    env,
    actorId,
    actorEmail,
    message: `Rolled back to version ${target.seq}`,
    kind: 'rollback',
    changes: rollbackChanges(current, target.live),
  })
  return { versionId, seq: head.version_seq + 1 }
}
