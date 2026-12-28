# Changelog

## 0.1.10 - 2026-12-28

- Fix history search and the per-key timeline only looking at the newest 100 versions: `getHistory` fetched the newest 101 versions, sliced to 100, and filtered that page, so a match older than the newest 100 versions silently returned nothing, and the UI hides the "Showing the 100 newest versions" hint while a filter is active, so the partial search looked complete. Filtered history now scans in batches of 100 candidates (plus the next older version as the diff predecessor) until it collects 100 matches or runs out of versions; the unfiltered page is unchanged. Two new tests cover a match past the cap for both search and key filters and the 100-match cap; the search test fails on the old code.

- Fix unchecked Supabase errors silently degrading reads and the reveal audit: supabase-js returns failures in the `{ error }` field instead of throwing, but the reveal route never destructured it, so a failed audit insert returned the plaintext with no audit row and no log line. The audit write is now `recordRevealAudit` in `lib/audit.js`, which throws on a returned error so the route's existing catch logs it (the read stays best-effort). Sibling sites that rendered DB failures as empty or not-found now surface them: home and layout project lists, the project page (a real DB error no longer renders as 404), project GET environments, and the settings PATCH role check (500, not a misleading 403). Project creation no longer returns `201 { project: null }` when the read-back fails. Three new tests cover the audit helper, including the returned-error shape; they fail on the old code.

## 0.1.9 - 2026-12-25

- Fix reads and the retention purge silently truncating at the PostgREST 1000-row response cap. Current state, version state, and history embedded `variable_states` in the versions select, so a snapshot over 1000 keys (or 101 history versions sharing 1000 state rows) read a subset with no error, and import and rollback computed their change sets against that subset. States are now read directly and paged through a shared `lib/paged.js` helper; project lists page and chunk their `.in()` reads the same way. The purge read environments unbounded, so past 1000 environments the rest never purged, and counted deleted rows from the capped returned representation. It now pages environments and deletes in passes with an exact count. Three new cap-enforcing stub tests fail on the old code.

## 0.1.8 - 2026-12-15

- Fix inline comments being stored as part of unquoted values on import: `PORT=3000 # dev server port` imported the value `3000 # dev server port`, and `EMPTY= # set this later` imported `# set this later`, while the quoted form already honored the trailing comment. The import preview shows only key and change kind, so nothing warned before Apply wrote the corrupted value. Whitespace then `#` now starts a comment in unquoted values too; a bare `#` with no space before it (URL fragment, `abc#123`) stays literal. One new test covers the comment, empty-with-comment, fragment, and bare-hash cases; it fails on the old code.

## 0.1.7 - 2026-12-14

- Fix import apply silently deleting keys whose pasted line failed to parse: `applyImport` discarded the parser's errors, so a line like `BROKEN="unterminated` read as absent from the paste and the key was tombstoned in the new version, with the import reporting success. Parse errors now reject the apply as an input error naming the line, same as invalid key names already did, and nothing is written. One new test covers the tombstone case; it fails on the old code.

## 0.1.6 - 2026-12-13

- Fix non-member project access returning 500 instead of 403: the project route's `json` helper takes `(data, status)`, but both membership-error branches passed `{ status: e.status }`, so `NextResponse.json` threw `RangeError` inside the catch block and the handler escaped as an unhandled error. Signed-in non-members (and nonexistent project ids) now get the intended `403` JSON on GET and PATCH. One new test pins the status argument shape.

## 0.1.5 - 2026-12-12

- Fix prod rollback confirm dialog listing the wrong keys: it showed the target version's diff against its own predecessor, not what the rollback changes from the current head, so it could invent changes that would not happen and hide deletions that would. The dialog now fetches a server-side preview (`previewRollback`, masked, read-only) and opens with the real head-to-target diff and head seq; on preview failure it does not open. Two new tests cover the preview diff, masking, no-write, and the cross-environment refusal.

## 0.1.4 - 2026-12-10

- Fix activity actor filter: the filter went straight into an ilike pattern, so `%` or `_` in the typed text acted as wildcards (a bare `%` matched every actor). The filter now escapes `\`, `%`, and `_` so it stays a literal substring search. One new test covers the escaped pattern.

## 0.1.3 - 2026-12-09

- Add: `package-lock.json`. The repo had no lockfile, so every `npm install` (CI, Vercel, local) resolved the floating ranges (`@supabase/*`, `react`) fresh, and `npm audit` refused to run at all. Installs now resolve to the pinned versions, and CI uses `npm ci` with the npm cache instead of `npm install`.

## 0.1.2 - 2026-12-08

- Fixed rollback from a filtered history view spuriously failing with 409 "head moved". The history view derived the head seq from versions[0], which under a search or key filter is the newest matching version, not the head. It now uses the true head seq the server already returns (total). The undo target is found by head seq instead of versions[0] for the same reason, and the "Showing the 100 newest versions" hint no longer shows while a filter is active.

## 0.1.1 - 2026-12-07

- Fixed the retention purge reporting zero rows deleted. The deletes in lib/retention.js never selected rows, so PostgREST returned null and the cron response always said 0 even when rows were purged. The deletes now select id, and the test stub only returns rows when select was called, so the count assertion is a real regression test.
