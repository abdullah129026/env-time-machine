// 90-day retention enforcement. The purge deletes versions older than
// 90 days, always keeping each environment's head, plus audit events
// older than 90 days. variable_states rows cascade from versions. The
// head is excluded by seq (monotonic per environment), so the current
// state is never touched. Returns the cutoff and what was removed.
import { selectAll } from './paged.js'

export const RETENTION_DAYS = 90

const PAGE_SIZE = 1000

// Delete in passes and count with count: 'exact'. Counting the returned
// representation underreports past the 1000-row response cap, and if the
// cap also limits how many rows one delete removes, a single pass leaves
// the rest behind. Looping while a full page was removed covers both:
// an uncapped delete finishes in one pass, the next pass removes 0.
// build() returns a fresh delete builder each call.
async function deleteBatched(build) {
  let total = 0
  for (;;) {
    const { count, error } = await build()
    if (error) throw error
    const removed = count ?? 0
    total += removed
    if (removed < PAGE_SIZE) return total
  }
}

export async function purgeOldData(svc, { now = new Date() } = {}) {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 3600 * 1000).toISOString()

  // Paged: past 1000 environments a plain select never reaches the rest,
  // so their old versions would never purge.
  const { data: envs, error: envErr } = await selectAll(() =>
    svc.from('environments').select('id, version_seq').order('id')
  )
  if (envErr) throw envErr

  let deletedVersions = 0
  for (const env of envs ?? []) {
    deletedVersions += await deleteBatched(() =>
      svc
        .from('versions')
        .delete({ count: 'exact' })
        .eq('environment_id', env.id)
        .lt('seq', env.version_seq) // never the head
        .lt('created_at', cutoff)
    )
  }

  const deletedAudits = await deleteBatched(() =>
    svc.from('audit_events').delete({ count: 'exact' }).lt('created_at', cutoff)
  )

  return {
    cutoff,
    deleted_versions: deletedVersions,
    deleted_audit_events: deletedAudits,
  }
}
