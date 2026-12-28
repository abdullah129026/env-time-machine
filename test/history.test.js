import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { getHistory, getVersionState, InputError } from '../lib/env.js'
import { MASK } from '../lib/env.js'

// stub supabase client. from('environments') resolves the env row;
// from('versions') is a thenable builder: order/limit chain and await
// resolves the full list (already desc), maybeSingle applies eq filters.
function stubSvc({ env, versions = [], rpcCalls = [] } = {}) {
  return {
    async rpc(name, args) {
      rpcCalls.push({ name, args })
      return { data: 'version-uuid-1', error: null }
    },
    from(table) {
      if (table === 'environments') {
        const b = {
          select() { return b },
          eq() { return b },
          async maybeSingle() { return { data: env ?? null, error: null } },
        }
        return b
      }
      if (table === 'variable_states') {
        const all = versions.flatMap((v) =>
          (v.variable_states ?? []).map((r) => ({ version_id: v.id, ...r }))
        )
        const filters = []
        let range = null
        const b = {
          select() { return b },
          eq(col, val) { filters.push(['eq', col, val]); return b },
          in(col, vals) { filters.push(['in', col, vals]); return b },
          order() { return b },
          range(from, to) { range = [from, to]; return b },
          then(resolve) {
            let list = all
            for (const [op, c, v] of filters) {
              list = op === 'in' ? list.filter((x) => v.includes(x[c])) : list.filter((x) => x[c] === v)
            }
            if (range) list = list.slice(range[0], range[1] + 1)
            resolve({ data: list.slice(0, 1000), error: null })
          },
        }
        return b
      }
      const filters = []
      let limitN = null
      let range = null
      const b = {
        select() { return b },
        eq(col, val) { filters.push([col, val]); return b },
        order() { return b },
        limit(n) { limitN = n; return b },
        range(from, to) { range = [from, to]; return b },
        then(resolve) {
          let budget = 1000
          let list = versions
          if (range) list = list.slice(range[0], range[1] + 1)
          if (limitN != null) list = list.slice(0, limitN)
          const capped = list.map((v) => {
            const states = (v.variable_states ?? []).slice(0, budget)
            budget -= states.length
            return { ...v, variable_states: states }
          })
          resolve({ data: capped, error: null })
        },
        async maybeSingle() {
          let list = versions
          for (const [c, v] of filters) {
            if (c === 'id') list = list.filter((x) => x.id === v)
            else if (c === 'seq') list = list.filter((x) => x.seq === v)
            else if (c === 'environment_id') list = list.filter((x) => x.environment_id === v)
          }
          const row = list[0]
          return {
            data: row ? { ...row, variable_states: (row.variable_states ?? []).slice(0, 1000) } : null,
            error: null,
          }
        },
      }
      return b
    },
  }
}

const SECRET_A = 'sk-live-alpha-hunter2'
const SECRET_B = 'sk-live-beta-rotated9'

function threeVersionSvc() {
  const env = { id: 'env-1', version_seq: 3 }
  const versions = [
    {
      id: 'v3', environment_id: 'env-1', seq: 3, message: 'Rotate API key',
      actor_email: 'a@x.com', kind: 'change', created_at: '2026-10-16T10:00:00Z',
      variable_states: [
        { key: 'A', value: SECRET_A, deleted: false },
        { key: 'B', value: SECRET_B, deleted: false },
      ],
    },
    {
      id: 'v2', environment_id: 'env-1', seq: 2, message: 'Add B',
      actor_email: 'a@x.com', kind: 'change', created_at: '2026-10-16T09:00:00Z',
      variable_states: [
        { key: 'A', value: SECRET_A, deleted: false },
        { key: 'B', value: 'sk-live-beta-old', deleted: false },
      ],
    },
    {
      id: 'v1', environment_id: 'env-1', seq: 1, message: 'Initial import',
      actor_email: 'a@x.com', kind: 'import', created_at: '2026-10-16T08:00:00Z',
      variable_states: [{ key: 'A', value: SECRET_A, deleted: false }],
    },
  ]
  return { svc: stubSvc({ env, versions }), env, versions }
}

describe('getHistory', () => {
  it('returns newest-first versions with a masked diff against each predecessor', async () => {
    const { svc } = threeVersionSvc()
    const h = await getHistory(svc, 'project-1', 'dev')
    assert.deepEqual(h.versions.map((v) => v.seq), [3, 2, 1])
    assert.deepEqual(h.versions[0].diff, [
      { key: 'B', kind: 'updated', oldValueMasked: MASK, newValueMasked: MASK },
    ])
    assert.deepEqual(h.versions[1].diff, [
      { key: 'B', kind: 'added', oldValueMasked: null, newValueMasked: MASK },
    ])
    // the first version diffs against the empty state
    assert.deepEqual(h.versions[2].diff, [
      { key: 'A', kind: 'added', oldValueMasked: null, newValueMasked: MASK },
    ])
    assert.equal(h.total, 3)
    assert.equal(h.hasMore, false)
  })

  it('filters by search across messages and keys', async () => {
    const { svc } = threeVersionSvc()
    const byMsg = await getHistory(svc, 'project-1', 'dev', { search: 'rotate' })
    assert.deepEqual(byMsg.versions.map((v) => v.seq), [3])
    const byKey = await getHistory(svc, 'project-1', 'dev', { search: 'b' })
    assert.deepEqual(byKey.versions.map((v) => v.seq), [3, 2])
  })

  it('filters by key for the per-key timeline', async () => {
    const { svc } = threeVersionSvc()
    const h = await getHistory(svc, 'project-1', 'dev', { key: 'B' })
    assert.deepEqual(h.versions.map((v) => v.seq), [3, 2])
    const onlyA = await getHistory(svc, 'project-1', 'dev', { key: 'A' })
    assert.deepEqual(onlyA.versions.map((v) => v.seq), [1])
  })

  it('caps at 100 versions and flags hasMore', async () => {
    const env = { id: 'env-1', version_seq: 105 }
    const versions = []
    for (let i = 105; i >= 1; i--) {
      versions.push({
        id: `v${i}`, environment_id: 'env-1', seq: i, message: `v${i}`,
        actor_email: 'a@x.com', kind: 'change', created_at: '2026-10-16T10:00:00Z',
        variable_states: [{ key: `K${i}`, value: 'x', deleted: false }],
      })
    }
    const svc = stubSvc({ env, versions })
    const h = await getHistory(svc, 'project-1', 'dev')
    assert.equal(h.versions.length, 100)
    assert.equal(h.hasMore, true)
    assert.equal(h.total, 105)
    // the oldest shown version still got its predecessor's diff
    const kinds = Object.fromEntries(h.versions[99].diff.map((d) => [d.key, d.kind]))
    assert.deepEqual(kinds, { K5: 'deleted', K6: 'added' })
  })


  it('search and key filters scan past the newest 100 versions', async () => {
    const env = { id: 'env-1', version_seq: 105 }
    const versions = []
    for (let i = 105; i >= 1; i--) {
      versions.push({
        id: `v${i}`, environment_id: 'env-1', seq: i,
        message: i === 1 ? 'needle rotation' : `routine ${i}`,
        actor_email: 'a@x.com', kind: 'change', created_at: '2026-10-16T10:00:00Z',
        variable_states: [{ key: i === 1 ? 'OLD_KEY' : `K${i}`, value: 'x', deleted: false }],
      })
    }
    const svc = stubSvc({ env, versions })
    const byMsg = await getHistory(svc, 'project-1', 'dev', { search: 'needle' })
    assert.deepEqual(byMsg.versions.map((v) => v.seq), [1])
    assert.equal(byMsg.hasMore, false)
    const byKey = await getHistory(svc, 'project-1', 'dev', { key: 'OLD_KEY' })
    // OLD_KEY is added in v1 and deleted again in v2, both past the cap
    assert.deepEqual(byKey.versions.map((v) => v.seq), [2, 1])
  })

  it('filtered history still caps at the 100 newest matches', async () => {
    const env = { id: 'env-1', version_seq: 150 }
    const versions = []
    for (let i = 150; i >= 1; i--) {
      versions.push({
        id: `v${i}`, environment_id: 'env-1', seq: i, message: `routine ${i}`,
        actor_email: 'a@x.com', kind: 'change', created_at: '2026-10-16T10:00:00Z',
        variable_states: [{ key: `K${i}`, value: 'x', deleted: false }],
      })
    }
    const h = await getHistory(stubSvc({ env, versions }), 'project-1', 'dev', { search: 'routine' })
    assert.equal(h.versions.length, 100)
    assert.equal(h.versions[0].seq, 150)
    assert.equal(h.versions[99].seq, 51)
    assert.equal(h.hasMore, true)
  })

  it('pages past the 1000-row cap so big snapshots diff in full', async () => {
    const env = { id: 'env-1', version_seq: 2 }
    const states = Array.from({ length: 1500 }, (_, i) => ({
      key: `K${String(i).padStart(4, '0')}`,
      value: 'x',
      deleted: false,
    }))
    const versions = [
      {
        id: 'v2', environment_id: 'env-1', seq: 2, message: 'big import',
        actor_email: 'a@x.com', kind: 'import', created_at: '2026-10-16T10:00:00Z',
        variable_states: states,
      },
      {
        id: 'v1', environment_id: 'env-1', seq: 1, message: 'empty',
        actor_email: 'a@x.com', kind: 'change', created_at: '2026-10-16T09:00:00Z',
        variable_states: [],
      },
    ]
    const h = await getHistory(stubSvc({ env, versions }), 'project-1', 'dev')
    assert.equal(h.versions[0].diff.length, 1500)
    const v = await getVersionState(stubSvc({ env, versions }), 'v2')
    assert.equal(v.live.length, 1500)
  })

  it('returns an empty history for an environment with no versions', async () => {
    const svc = stubSvc({ env: { id: 'env-1', version_seq: 0 } })
    assert.deepEqual(await getHistory(svc, 'project-1', 'dev'), {
      versions: [],
      total: 0,
      hasMore: false,
    })
  })

  it('carries no plaintext anywhere in the serialized response', async () => {
    const { svc } = threeVersionSvc()
    const body = JSON.stringify(await getHistory(svc, 'project-1', 'dev'))
    for (const secret of [SECRET_A, SECRET_B, 'sk-live-beta-old']) {
      assert.ok(!body.includes(secret), `leaked: ${secret.slice(0, 12)}...`)
    }
  })

  it('throws 400 for an unknown environment', async () => {
    const svc = stubSvc({ env: null })
    await assert.rejects(() => getHistory(svc, 'project-1', 'dev'), InputError)
  })
})

describe('getVersionState', () => {
  it('returns the live state of one version, tombstones excluded', async () => {
    const { svc } = threeVersionSvc()
    const v = await getVersionState(svc, 'v2')
    assert.equal(v.seq, 2)
    assert.deepEqual(v.live, [
      { key: 'A', value: SECRET_A },
      { key: 'B', value: 'sk-live-beta-old' },
    ])
  })

  it('throws 400 for a missing version', async () => {
    const { svc } = threeVersionSvc()
    await assert.rejects(() => getVersionState(svc, 'nope'), InputError)
  })
})
