import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { purgeOldData, RETENTION_DAYS } from '../lib/retention.js'

// PostgREST stub: environments.select() pages with order/range and caps
// every response at 1000 rows, versions/audit_events.delete() chains
// eq/lt and resolves an exact count of the rows it removed (also capped
// per pass, so a purge that deletes once leaves rows behind).
function stubSvc({ envs = [], deletedVersions = [], deletedAudits = [] } = {}) {
  const calls = []
  const queues = { versions: [...deletedVersions], audit_events: [...deletedAudits] }
  const deleteChain = (table) => {
    let counted = false
    return {
      eq(c, v) {
        calls.push(['eq', table, c, v])
        return this
      },
      lt(c, v) {
        calls.push(['lt', table, c, v])
        return this
      },
      select(columns) {
        calls.push(['select', table, columns])
        return this
      },
      then(resolve) {
        const removed = queues[table].splice(0, 1000)
        return Promise.resolve({
          data: removed,
          count: counted ? removed.length : null,
          error: null,
        }).then(resolve)
      },
      _counted() {
        counted = true
      },
    }
  }
  return {
    calls,
    from(table) {
      calls.push(['from', table])
      if (table === 'environments') {
        let range = null
        const b = {
          select() {
            calls.push(['select', table])
            return b
          },
          order() { return b },
          range(from, to) { range = [from, to]; return b },
          then(resolve) {
            const list = range ? envs.slice(range[0], range[1] + 1) : envs
            resolve({ data: list.slice(0, 1000), error: null })
          },
        }
        return b
      }
      return {
        delete(options) {
          calls.push(['delete', table, options])
          const chain = deleteChain(table)
          if (options?.count === 'exact') chain._counted()
          return chain
        },
      }
    },
  }
}

const now = new Date('2026-10-17T09:00:00Z')
const cutoff = new Date(now.getTime() - 90 * 24 * 3600 * 1000).toISOString()

describe('purgeOldData', () => {
  it('deletes non-head versions older than 90 days, never the head', async () => {
    const svc = stubSvc({
      envs: [{ id: 'env-1', version_seq: 10 }],
      deletedVersions: [{ id: 'v-old' }],
    })
    const result = await purgeOldData(svc, { now })

    assert.equal(result.cutoff, cutoff)
    assert.equal(result.deleted_versions, 1)
    assert.equal(result.deleted_audit_events, 0)
    // The counts above only come back with an exact count: counting the
    // returned representation underreports past the 1000-row cap.
    assert.ok(
      svc.calls.some((c) => c[0] === 'delete' && c[1] === 'versions' && c[2]?.count === 'exact'),
      'versions delete must count exact'
    )
    assert.ok(
      svc.calls.some((c) => c[0] === 'delete' && c[1] === 'audit_events' && c[2]?.count === 'exact'),
      'audit delete must count exact'
    )

    const ltCalls = svc.calls.filter((c) => c[0] === 'lt')
    assert.ok(
      ltCalls.some((c) => c[1] === 'versions' && c[2] === 'seq' && c[3] === 10),
      'head exclusion by seq missing'
    )
    assert.ok(
      ltCalls.some((c) => c[1] === 'versions' && c[2] === 'created_at' && c[3] === cutoff),
      'versions cutoff missing'
    )
    assert.ok(
      ltCalls.some((c) => c[1] === 'audit_events' && c[2] === 'created_at' && c[3] === cutoff),
      'audit cutoff missing'
    )
  })

  it('purges each environment separately so heads survive per env', async () => {
    const svc = stubSvc({ envs: [{ id: 'a', version_seq: 3 }, { id: 'b', version_seq: 7 }] })
    await purgeOldData(svc, { now })
    const seqLts = svc.calls.filter((c) => c[0] === 'lt' && c[1] === 'versions' && c[2] === 'seq')
    assert.deepEqual(seqLts.map((c) => c[3]).sort(), [3, 7])
  })

  it('returns zero counts when nothing is old enough', async () => {
    const svc = stubSvc()
    const result = await purgeOldData(svc, { now })
    assert.deepEqual(result, { cutoff, deleted_versions: 0, deleted_audit_events: 0 })
  })

  it('propagates a delete failure instead of reporting success', async () => {
    const failed = { data: null, error: new Error('db down') }
    const chain = {
      select: () => chain,
      eq: () => chain,
      lt: () => chain,
      then: (resolve) => Promise.resolve(failed).then(resolve),
    }
    const svc = {
      from(table) {
        if (table === 'environments') {
          const b = {
            select: () => b,
            order: () => b,
            range: () => b,
            then: (resolve) => resolve({ data: [], error: null }),
          }
          return b
        }
        return { delete: () => chain }
      },
    }
    await assert.rejects(() => purgeOldData(svc, { now }), /db down/)
  })


  it('pages past 1000 environments and deletes in passes past the cap', async () => {
    const envs = Array.from({ length: 1500 }, (_, i) => ({ id: `env-${i}`, version_seq: 5 }))
    const svc = stubSvc({
      envs,
      deletedVersions: Array.from({ length: 2 }, (_, i) => ({ id: `v${i}` })),
      deletedAudits: Array.from({ length: 1700 }, (_, i) => ({ id: `a${i}` })),
    })
    const result = await purgeOldData(svc, { now })
    // every environment is visited, not just the first 1000
    const visited = new Set(
      svc.calls.filter((c) => c[0] === 'eq' && c[1] === 'versions' && c[2] === 'environment_id').map((c) => c[3])
    )
    assert.equal(visited.size, 1500)
    assert.equal(result.deleted_versions, 2)
    // 1700 audit rows take two capped passes and count in full
    assert.equal(result.deleted_audit_events, 1700)
  })

  it('retention is exactly 90 days', () => {
    assert.equal(RETENTION_DAYS, 90)
  })
})
