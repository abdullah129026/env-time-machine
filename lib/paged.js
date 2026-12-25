// PostgREST caps every response at 1000 rows (Supabase db-max-rows), so
// a plain select over more than 1000 rows silently returns a subset:
// current state, history diffs, project lists, and the retention purge
// all read partial data with no error. Embedded resources cap the same
// way, so variable_states are read directly through here instead of
// being embedded in a versions select. Every unbounded read goes
// through this module. Callers must order by something stable with a
// unique tiebreak, or rows can repeat or vanish between pages. Results
// keep the supabase-js { data, error } shape.

const PAGE_SIZE = 1000
const CHUNK_SIZE = 500

// build() returns a fresh query builder each call; it is ranged here.
export async function selectAll(build) {
  const rows = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1)
    if (error) return { data: null, error }
    const batch = data ?? []
    rows.push(...batch)
    if (batch.length < PAGE_SIZE) return { data: rows, error: null }
  }
}

// An .in() list needs both treatments: chunked so the request URL stays
// sane, and paged because one chunk can still match over 1000 rows.
// build(chunk) returns the query for that chunk of ids. Chunk order is
// preserved, global order is not; callers that need one re-sort.
export async function selectInChunks(values, build) {
  const rows = []
  for (let i = 0; i < values.length; i += CHUNK_SIZE) {
    const chunk = values.slice(i, i + CHUNK_SIZE)
    const { data, error } = await selectAll(() => build(chunk))
    if (error) return { data: null, error }
    rows.push(...data)
  }
  return { data: rows, error: null }
}
