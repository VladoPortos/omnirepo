# Changelog

All notable changes to OmniRepo are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows a milestone-based versioning scheme — minor versions
bundle a coherent set of phases (typically 3–8), patch versions are reserved
for security fixes against an active minor.

## [Unreleased]

## [v1.2.1] — 2026-12-30

### Added
- Download a Linux amd64 Docker image and SHA-256 checksum directly from GitHub Releases without a registry account ([#134](https://github.com/VladoPortos/omnirepo/issues/134)).
- Open Findings from the dashboard or sidebar. Search by advisory, package, repository or artifact, filter by severity and available fixes, and open the matching report with its installed and fixed versions.

### Fixed
- Count the latest successful scan of each existing artifact. Scope search and findings to visible projects before limiting results.
- Rescan the stored platform manifests of multi-platform Docker images and link their reports. Show failures, missing coverage and unknown severity explicitly.
- Keep report filters, scan history, repository sorting, pagination and package publishing controls consistent across desktop and mobile.
- Return the request allowance after a successful password check, including direct Docker and crane requests. Failed attempts and concurrent checks remain limited.

### Changed
- Start the release image and check setup, health, the embedded UI and the bundled Trivy database before promoting registry tags. Test pulls without saved credentials and report when registry access is restricted.
- A named Docker volume is the default in the quick start. Existing bind mounts must be writable by UID 1000.

### Upgrade notes
- Check private mirror and image sources before upgrading. The outbound HTTP transport now requires publicly routable destinations for these requests. Synchronization and external image pulls from internal addresses can fail.
- Set `server.http_enabled` to `false` for HTTPS-only deployments.

## [v1.1.1] — 2026-09-07

### Security
- Enforce repository ownership for OCI blobs and authorization for S3 copy sources.
- Bind Git mirror credentials to their configured upstream host.
- Count secret and UNKNOWN scan findings without persisting matched secret values.
- Update Go to 1.26.7 and patch go-git, Chi, and Go crypto/text dependencies for newly reported reachable advisories.
- Ignore untrusted forwarded client-IP headers when identifying peers for audit and IP-based controls.

### Fixed
- Preserve artifact bytes across failed S3/npm publications and concurrent OCI garbage collection.
- Preserve DEB suite memberships/shared pool files and refresh PyPI hashes and yank metadata.
- Load complete project lists, RAW directories, scan history and vulnerability reports.
- Repair authenticated browser RAW uploads and Trivy pull completion polling.
- Keep authentication and Git reads available in maintenance mode; apply configured application logging and coalesce authentication timestamps.
- Include all protocol tables in development resets.

### Changed
- Use `release` as the default integration branch and require exact-commit CI before publishing release images.
- Prevent prerelease and older tags from replacing stable image aliases; run frontend and strict browser checks in CI.

### Upgrade notes
- Migration 044 derives OCI blob ownership from stored manifests. Legacy uploads without manifest references may require re-upload.
- Migration 045 persists PyPI yank metadata. Existing unsupported S3 path aliases may need manual recovery; already-lost bytes cannot be reconstructed by these repairs.
- Source builds now require Go 1.26. Reverse-proxy deployments report the proxy's socket address rather than trusting caller-supplied forwarding headers.

## [v1.1.0] — 2026-06-10

Three new hosted repository types (Go module proxy, npm registry, Maven),
S3 protocol audit coverage, a shared protocol-handler scaffold, and a full
React strict-mode lint cleanup.

### Added
- **Go module proxy** repo type (`go`): serves the GOPROXY protocol
  (`/@v/list`, `.info`, `.mod`, `.zip`, `/@latest`) at
  `/<project>/go/<repo>`. Publish by `PUT` of a module zip (validated
  against `module@version` with `x/mod/zip`); module paths are
  GOPROXY-escaped and validated before any filesystem access. Full UI
  (repo page, snippets, content listing) and an end-to-end conformance
  test driving the real `go` toolchain.
- **npm registry** repo type (`npm`): packument + tarball serving and
  npm-native `npm publish` (base64 attachment decoded and
  integrity-verified server-side), scoped packages, dist-tags with
  automatic `latest` re-pointing on version delete, immutable versions
  (403 on republish). npm CLI conformance test (`npm publish` +
  `npm install`).
- **Maven repository** repo type (`maven`): standard repository layout
  over HTTP for `mvn deploy` / Gradle `maven-publish` — artifacts,
  checksum sidecars, and `maven-metadata.xml` stored verbatim; GAV +
  classifier parsed from the layout path for the content listing.
- **S3 protocol audit events**: object put/delete (incl. batch delete),
  multipart complete/abort, and protocol-path bucket create/delete are
  now recorded in the audit log with S3-access-key actor attribution
  and outcome (ok/denied/failed). gofakes3's internal error logging now
  lands in the process slog stream.
- GitHub Actions security automation: CodeQL (Go + JS/TS), Trivy (filesystem
  + Dockerfile + image), govulncheck, OpenSSF Scorecard, Dependabot.
- Repo metadata: `LICENSE` (Apache-2.0), `SECURITY.md`, `NOTICE`,
  `CONTRIBUTING.md`, `CHANGELOG.md`, PR template, `.editorconfig`,
  `.gitattributes`.

### Changed
- Protocol handlers now share one scaffolding package
  (`internal/protocol/common`) for auth checks, anonymous public-read
  wiring, upload staging, and audit emission — behavior-preserving
  dedup of ~900 duplicated lines across rpm/deb/pypi/helm/raw/oci/git.
- Frontend: all React 19 strict-mode lint findings fixed (zero ESLint
  warnings); infinite-scroll listing rewritten on TanStack
  `useInfiniteQuery`; shared CSV-filter and duration-format helpers.

### Removed
- Dead production API surface in `internal/httperr` (`WithCause` option
  removed; `IsInternalString` leak screening moved to a test-only
  package).

### Security
- Bumped the `hono` npm override to `^4.12.21` (resolved 4.12.25),
  clearing four moderate Dependabot advisories
  (GHSA-3hrh-pfw6-9m5x, GHSA-2gcr-mfcq-wcc3, GHSA-xrhx-7g5j-rcj5,
  GHSA-f577-qrjj-4474). `hono` is a build-time devtool dependency
  (shadcn CLI → MCP SDK), not shipped at runtime.

## [v1.0.1] — 2026-06-09

Security and correctness patch against v1.0, plus a dead-code / duplication
cleanup pass. No new features; no functional change to any documented config.

### Security
- **S3 object delete** now rejects path-traversal keys. `DeleteObject` /
  `DeleteMulti` joined the raw object key into a filesystem path and removed
  it with no validation, and the DB delete is idempotent (no matching row
  required) — an authenticated project S3 key could delete a file outside its
  bucket (e.g. `../../certs/server.key`).
- **S3 multipart abort** now rejects path-traversal upload ids. The abort
  cleanup `RemoveAll`'d the per-upload staging directory even for an unknown
  upload, so a crafted `uploadId` could recursively delete an arbitrary
  directory tree.

### Fixed
- **Drift purge**: trash moves are deferred until after the purge transaction
  commits, so a rolled-back multi-row purge can no longer strand restored rows
  against already-trashed files (rpm/deb/pypi/helm).
- **Git audit**: push (`git.refs.synced`) and fetch (`git.fetch`) events now
  carry the authenticated actor (`actor_user_id` / `actor_api_key_id`);
  previously authenticated Git activity appeared anonymous in the audit log.
- **OCI**: failed `pull_external` jobs now emit a terminal
  `oci.pull_external.failed` audit event — a failure previously left a
  `started` event with no resolution in the trail.

### Removed
- Dead config knobs that were parsed but never read: `auth.docker_jwt_ttl`
  (the live knob is `docker.jwt_ttl_seconds`), `scan.auto_scan_default`,
  `scan.db_warn_age_days` (read from the settings table, not config), and the
  `air_gap` block / `air_gap.allow_external_actions` (never enforced).
- Internal dead-code and duplication cleanup: unused exported identifiers,
  methods, and struct fields removed; per-protocol drift-audit emission and
  registry-shutdown helpers consolidated.

## [v1.8] — 2026-04-26

Walkthrough #4 close-out. 5 findings opened, 5 closed (3 BLOCKERs +
2 R-bugs).

### Fixed
- **F-04.1** — last-super-admin demotion / deletion guard.
- **F-04.2** — minimum password floor enforcement.
- **F-06.1** — RPM mirror rejected upstreams whose `primary.xml` was
  compressed with `xz` or `zst`; codec list now matches dnf.
- **F-12.1** — S3 multipart uploads now emit `Last-Modified` on
  `HeadObject` / `GetObject` for every object, including parts.

### Verified
- `go test ./...` green across 39 packages.
- Docker image rebuilt; protocol round-trips re-verified against live
  upstreams (Docker Hub, charts.bitnami.com, etc.) and Trivy scan
  pipeline confirmed end-to-end.

## [v1.6] — 2026-04-25

QA hardening release — 7 phases, 48 requirements, 14 audit findings
closed, independently peer-reviewed.

### Phases shipped
- **Phase 1** — Lifecycle correctness (audits #1, #8, #9, #18).
- **Phase 2** — S3 protocol hardening (audits #2, #10, #11, #14).
- **Phase 3** — Audit attribution (audit #7).
- **Phase 4** — Atomic delete ordering (audit #6).
- **Phase 5** — Streaming I/O for large artifacts (audits #3, #4, #5).
- **Phase 6** — Operational consistency (audits #12, #17).
- **Phase 7** — Frontend correctness (audits #13, #15).

## [v1.5] — 2026-04-25

Stability & RBAC depth — 6 phases, 28 plans shipped 2026-04-23 → 2026-04-25.

### Added
- **Phase 1** — E2E state isolation: `POST /api/v1/admin/_reset` (gated
  on `OMNIREPO_DEV`); `workers: 1` in `playwright.config.ts` is now
  load-bearing for the reset contract. 92/97 e2e green post-Phase-1.1.
- **Phase 2** — Maintainer / viewer RBAC split: `project_members.role`
  column, `RequireCanWith(ActionUpdateRepo)` middleware, surface on
  `/me` and `/projects/{name}`.

## [v1.4] — 2026-04-23

Walkthrough #3 (WT3) fix batch — 134 commits since v1.3, 15 batches
signed off.

### Added
- **Admin** — TLS cert upload + history + hot-reload (BATCH 14).
- **Admin** — SQLite health card, manual integrity check, rate-limiter.
- **Admin** — Trash: soft-deleted projects listed + collision-aware
  restore + repo-gate `HardDelete` + panic-safe audit.
- **Admin** — Audit filter facets via `/admin/audit/facets`; dropdowns
  match real data.

## [v1.3] — 2026-04-21

Walkthrough #2 fix batch — 41 commits since v1.2.

### Fixed
- **F-13** — severity filter case-mismatch in search.
- **F-14** — `/admin/*` route-level super-admin gate.
- **F-16** — Git browse handled refs containing `/` (e.g. `feature/x`,
  `release/v1.2`).

## [v1.2] — 2026-04-20

"Polish & Stability" — close the quality debt accumulated during v1.1.

### Added
- **Sync success pill** — `SyncNowButton` renders
  `Sync complete · N files · X MB` with healthy-variant `StatusBadge`,
  8s auto-dismiss, `role="status"` + `aria-live`.
- Two new lint gates.
- End-to-end verification of PyPI and Helm mirror protocols against
  live upstreams (parity with the APT/RPM/Docker live tests from v1.1).

## [v1.0] — 2026-04-17

MVP. Single Go binary serving OCI/Docker, RPM/YUM, APT/Debian, PyPI,
Helm, RAW, S3 (SigV4), and Git on one HTTP/HTTPS port.

### Added
- Embedded React 19 SPA.
- Trivy-powered vulnerability scanning.
- Project-scoped access control.
- Hard "no outbound network at runtime" invariant.

### Stats
- 5 phases, 52 plans, 175 requirements, 230 commits
  (2026-04-14 → 2026-04-17).

[Unreleased]: https://github.com/VladoPortos/omnirepo/compare/v1.2.1...HEAD
[v1.2.1]: https://github.com/VladoPortos/omnirepo/compare/v1.1.1...v1.2.1
[v1.1.1]: https://github.com/VladoPortos/omnirepo/compare/v1.1.0...v1.1.1
[v1.1.0]: https://github.com/VladoPortos/omnirepo/compare/v1.0.1...v1.1.0
[v1.0.1]: https://github.com/VladoPortos/omnirepo/compare/v1.0.0...v1.0.1
[v1.0.0]: https://github.com/VladoPortos/omnirepo/releases/tag/v1.0.0
[v1.8]: https://github.com/VladoPortos/omnirepo/releases/tag/v1.8
[v1.6]: https://github.com/VladoPortos/omnirepo/releases/tag/v1.6
[v1.5]: https://github.com/VladoPortos/omnirepo/releases/tag/v1.5
[v1.4]: https://github.com/VladoPortos/omnirepo/releases/tag/v1.4
[v1.3]: https://github.com/VladoPortos/omnirepo/releases/tag/v1.3
[v1.2]: https://github.com/VladoPortos/omnirepo/releases/tag/v1.2
[v1.0]: https://github.com/VladoPortos/omnirepo/releases/tag/v1.0
