// Package api — dashboard endpoint.
//
// GET /api/v1/dashboard — returns storage stats, repo/user counts, scan
// findings summary, and recent audit activity.
// GET /api/v1/dashboard/storage — returns detailed per-repo storage breakdown.
package api

import (
	"log/slog"
	"net/http"
	"runtime"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/vladoportos/omnirepo/internal/auth"
)

// mountDashboard installs the dashboard endpoints.
func (d Deps) mountDashboard(r chi.Router) {
	r.Get("/dashboard", d.handleDashboard)
	r.Get("/dashboard/storage", d.handleStorageDetail)
	r.Get("/dashboard/findings", d.handleFindings)
}

// repoSizeExpr is a SQL scalar subquery that computes the live storage used
// by one repo row, summing across every artifact table. The `repos.size_bytes`
// column is currently never written, so reading it
// directly reported 0 B on every dashboard. Until a counter-update hook is
// added to each protocol's PUT path, we recompute on read.
//
// The inner correlated subqueries all filter by `r.id` which is the outer
// `repos` alias; every caller MUST alias the repos table as `r` for this
// fragment to bind.
//
// The docker sub-expression sums the manifest bodies themselves plus the
// de-duplicated config+layer blobs they reference. Blobs are ref-counted
// globally in `docker_blobs`, but the (repo_id → blob digest) graph is
// only carried in each manifest's JSON body — no join table exists — so
// we walk the `layers` array and `config.digest` with SQLite's JSON1
// functions.
//
// Ref-counted shared-blob bytes: each blob's bytes are split across
// referencing repos by COUNT(DISTINCT repo_id) of manifests referencing it.
// A blob of size S referenced by N distinct repos contributes ~S/N to each,
// matching how operators think about stored bytes per logical repo. This
// replaces the prior over-count (each repo was fully charged for every
// shared blob it touched). Billing-grade per-repo attribution is NOT in
// scope (deferred to v2.0); this trades precision for explanation — the
// aggregate `dashboard.storage_used_bytes` now reflects actual disk usage
// rather than an N× inflation when N repos share a blob.
//
// Arithmetic: `* 1.0` forces floating-point division so small blobs
// referenced by many repos don't truncate to zero per-repo. The inner SUM
// produces a REAL; we CAST back to INTEGER at the ref-counted blob
// sub-expression boundary so the outer addition and the Go-side Scan into
// int64 both stay integer-typed. modernc.org/sqlite's driver refuses to
// implicitly convert REAL→int64 on Scan (returns an error rather than
// silently truncating), so the explicit CAST here is required for
// correctness — not just formatting. Sub-byte fractional remainders are
// discarded at the CAST; fine at storage scale.
const repoSizeExpr = `(
	COALESCE((SELECT SUM(size_bytes) FROM rpm_packages  WHERE repo_id = r.id), 0) +
	COALESCE((SELECT SUM(size_bytes) FROM deb_packages  WHERE repo_id = r.id), 0) +
	COALESCE((SELECT SUM(size_bytes) FROM pypi_files    WHERE repo_id = r.id), 0) +
	COALESCE((SELECT SUM(size_bytes) FROM helm_charts   WHERE repo_id = r.id), 0) +
	COALESCE((SELECT SUM(size_bytes) FROM raw_files     WHERE repo_id = r.id), 0) +
	COALESCE((SELECT SUM(size_bytes) FROM docker_manifests WHERE repo_id = r.id), 0) +
	COALESCE((
		SELECT CAST(SUM(b.size_bytes * 1.0 / b.distinct_repos) AS INTEGER)
		FROM (
			SELECT
				db.digest,
				db.size_bytes,
				COUNT(DISTINCT m2.repo_id) AS distinct_repos
			FROM docker_blobs db
			JOIN docker_manifests m2 ON db.digest IN (
				SELECT json_extract(jl.value, '$.digest')
				FROM json_each(m2.body, '$.layers') jl
				UNION
				SELECT json_extract(m2.body, '$.config.digest')
				WHERE json_extract(m2.body, '$.config.digest') IS NOT NULL
			)
			WHERE db.digest IN (
				SELECT json_extract(jl.value, '$.digest')
				FROM docker_manifests m, json_each(m.body, '$.layers') jl
				WHERE m.repo_id = r.id
				UNION
				SELECT json_extract(m.body, '$.config.digest')
				FROM docker_manifests m
				WHERE m.repo_id = r.id AND json_extract(m.body, '$.config.digest') IS NOT NULL
			)
			GROUP BY db.digest
		) b
	), 0)
)`

// dashboardResponse is the JSON shape returned by GET /dashboard.
type dashboardResponse struct {
	StorageUsedBytes  int64         `json:"storage_used_bytes"`
	StorageTotalBytes int64         `json:"storage_total_bytes"`
	ProjectCount      int64         `json:"project_count"`
	RepoCount         int64         `json:"repo_count"`
	UserCount         int64         `json:"user_count"`
	ScanFindings      scanFindings  `json:"scan_findings"`
	HighSeverity      []vulnRow     `json:"high_severity"`
	RecentActivity    []activityRow `json:"recent_activity"`
}

type scanFindings struct {
	Scanned  int64 `json:"scanned"`
	Critical int64 `json:"critical"`
	High     int64 `json:"high"`
	Medium   int64 `json:"medium"`
	Low      int64 `json:"low"`
	Unknown  int64 `json:"unknown"`
}

type activityRow struct {
	ID        int64  `json:"id"`
	Action    string `json:"action"`
	TargetID  string `json:"target_id"`
	CreatedAt string `json:"created_at"`
}

func (d Deps) handleDashboard(w http.ResponseWriter, r *http.Request) {
	actor, ok := auth.ActorFromContext(r.Context())
	if !ok {
		writeJSONError(w, r, http.StatusUnauthorized, ErrUnauthenticated, "")
		return
	}

	// Super-admins see global stats; regular users see only stats from
	// projects they are members of.
	ids := visibleProjectIDs(r.Context(), d.Members, actor)
	if ids != nil && len(ids) == 0 {
		writeJSON(w, http.StatusOK, dashboardResponse{
			HighSeverity:   []vulnRow{},
			RecentActivity: []activityRow{},
		})
		return
	}

	scopeClause, scopeArgs := dashboardScope(ids)

	// Log DB errors instead of silently swallowing. COALESCE still
	// guarantees zero on missing rows, but a driver/connection failure now
	// surfaces in the server log rather than masquerading as "empty data."
	logDashErr := func(err error, query string) {
		if err != nil {
			slog.WarnContext(r.Context(), "dashboard.query_failed", "query", query, "err", err)
		}
	}

	// Every dashboard aggregate that crosses into `repos`, `vulnerabilities`,
	// or `s3_buckets` now joins `projects` and filters
	// `p.deleted_at IS NULL` so a soft-deleted project stops contributing
	// immediately — without this, the tile math silently includes ghost
	// repos / ghost CVEs under projects that were "deleted" from the list
	// view.

	// Repo count.
	var repoCount int64
	repoArgs := make([]any, len(scopeArgs))
	copy(repoArgs, scopeArgs)
	logDashErr(d.DB.Reader.QueryRowContext(r.Context(),
		`SELECT COUNT(*) FROM repos r JOIN projects p ON p.id = r.project_id
		 WHERE r.deleted_at IS NULL AND p.deleted_at IS NULL`+strings.Replace(scopeClause, "project_id", "r.project_id", 1),
		repoArgs...).Scan(&repoCount),
		"repo_count")

	// User count (always global — not sensitive).
	userCount, userErr := d.Users.Count(r.Context())
	logDashErr(userErr, "user_count")

	// Storage: live sum across artifact tables per-repo. `repos.size_bytes`
	// is never written, so we rebuild it at read time using repoSizeExpr.
	storageArgs := make([]any, len(scopeArgs))
	copy(storageArgs, scopeArgs)
	var storageUsed int64
	logDashErr(d.DB.Reader.QueryRowContext(r.Context(),
		`SELECT COALESCE(SUM(`+repoSizeExpr+`), 0)
		 FROM repos r JOIN projects p ON p.id = r.project_id
		 WHERE r.deleted_at IS NULL AND p.deleted_at IS NULL`+strings.Replace(scopeClause, "project_id", "r.project_id", 1),
		storageArgs...).Scan(&storageUsed),
		"storage_used")

	// S3 buckets are project-scoped, not repo-scoped, so they don't fit
	// into repoSizeExpr. Add the total of stored objects in every bucket
	// owned by a visible, live project. Deleted buckets and buckets
	// under soft-deleted projects are skipped.
	s3Args := make([]any, len(scopeArgs))
	copy(s3Args, scopeArgs)
	var s3Used int64
	s3Scope := strings.Replace(scopeClause, "project_id", "b.project_id", 1)
	logDashErr(d.DB.Reader.QueryRowContext(r.Context(),
		`SELECT COALESCE(SUM(o.size_bytes), 0)
		 FROM s3_objects o
		 JOIN s3_buckets b ON b.id = o.bucket_id
		 JOIN projects p ON p.id = b.project_id
		 WHERE b.deleted_at IS NULL AND p.deleted_at IS NULL`+s3Scope,
		s3Args...).Scan(&s3Used),
		"storage_used_s3")
	storageUsed += s3Used

	findings, highSev, err := d.dashboardFindings(r.Context(), scopeClause, scopeArgs)
	if err != nil {
		logDashErr(err, "scan_findings")
		writeJSONError(w, r, http.StatusInternalServerError, ErrInternal, "")
		return
	}

	// Project count. Exclude soft-deleted projects so the dashboard tile
	// matches /api/v1/projects list semantics.
	var projectCount int64
	if scopeClause == "" {
		logDashErr(d.DB.Reader.QueryRowContext(r.Context(),
			`SELECT COUNT(*) FROM projects WHERE deleted_at IS NULL`).Scan(&projectCount), "project_count")
	} else {
		projArgs := make([]any, len(scopeArgs))
		copy(projArgs, scopeArgs)
		ph := make([]string, len(scopeArgs))
		for i := range ph {
			ph[i] = "?"
		}
		logDashErr(d.DB.Reader.QueryRowContext(r.Context(),
			`SELECT COUNT(*) FROM projects WHERE deleted_at IS NULL AND id IN (`+strings.Join(ph, ",")+`)`, projArgs...).Scan(&projectCount),
			"project_count_scoped")
	}

	// Recent activity: last 20 audit events.
	var activitySQL string
	var activityArgs []any
	if scopeClause == "" {
		activitySQL = `
			SELECT id, event_kind, COALESCE(target_id, ''), occurred_at
			FROM audit_log
			ORDER BY id DESC
			LIMIT 20`
	} else {
		// Scope to audit events whose target_id references a repo in the
		// member projects. Join projects + filter p.deleted_at IS NULL so a
		// project-scoped API key attached to a soft-deleted project doesn't
		// surface audit rows for that project's repos.
		activityArgs = make([]any, len(scopeArgs))
		copy(activityArgs, scopeArgs)
		activitySQL = `
			SELECT a.id, a.event_kind, COALESCE(a.target_id, ''), a.occurred_at
			FROM audit_log a
			JOIN repos r ON CAST(a.target_id AS INTEGER) = r.id
			JOIN projects p ON p.id = r.project_id
			WHERE r.deleted_at IS NULL AND p.deleted_at IS NULL` + strings.Replace(scopeClause, "project_id", "r.project_id", 1) + `
			ORDER BY a.id DESC
			LIMIT 20`
	}

	rows, err := d.DB.Reader.QueryContext(r.Context(), activitySQL, activityArgs...)
	activity := make([]activityRow, 0)
	if err == nil {
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var a activityRow
			if err := rows.Scan(&a.ID, &a.Action, &a.TargetID, &a.CreatedAt); err != nil {
				break
			}
			activity = append(activity, a)
		}
		_ = rows.Err()
	}

	// Storage total: try filesystem Statfs first, fall back to settings.
	storageTotalBytes := statfsTotal(d.DataRoot)
	if storageTotalBytes == 0 {
		var totalStr string
		if err := d.DB.Reader.QueryRowContext(r.Context(),
			`SELECT value FROM settings WHERE key='storage_total_bytes'`).Scan(&totalStr); err == nil {
			var n int64
			for _, c := range totalStr {
				if c >= '0' && c <= '9' {
					n = n*10 + int64(c-'0')
				}
			}
			storageTotalBytes = n
		}
	}

	writeJSON(w, http.StatusOK, dashboardResponse{
		StorageUsedBytes:  storageUsed,
		StorageTotalBytes: storageTotalBytes,
		ProjectCount:      projectCount,
		RepoCount:         repoCount,
		UserCount:         userCount,
		ScanFindings:      findings,
		HighSeverity:      highSev,
		RecentActivity:    activity,
	})
}

// storageDetailResponse is the JSON shape for GET /dashboard/storage.
type storageDetailResponse struct {
	TotalBytes int64            `json:"total_bytes"`
	UsedBytes  int64            `json:"used_bytes"`
	Repos      []storageRepoRow `json:"repos"`
}

type storageRepoRow struct {
	Project   string `json:"project"`
	Name      string `json:"name"`
	Type      string `json:"type"`
	SizeBytes int64  `json:"size_bytes"`
}

func (d Deps) handleStorageDetail(w http.ResponseWriter, r *http.Request) {
	actor, ok := auth.ActorFromContext(r.Context())
	if !ok {
		writeJSONError(w, r, http.StatusUnauthorized, ErrUnauthenticated, "")
		return
	}

	ids := visibleProjectIDs(r.Context(), d.Members, actor)
	if ids != nil && len(ids) == 0 {
		writeJSON(w, http.StatusOK, storageDetailResponse{Repos: []storageRepoRow{}})
		return
	}
	scopeClause, scopeArgs := dashboardScope(ids)
	scopeClause = strings.Replace(scopeClause, "project_id", "r.project_id", 1)

	// Used bytes — live computed. Also adds S3 bucket contents which
	// are project-scoped, not repo-scoped, and therefore outside repoSizeExpr.
	// p.deleted_at IS NULL filters repos/buckets whose project has been
	// soft-deleted, matching the behaviour at /api/v1/dashboard.
	usedArgs := make([]any, len(scopeArgs))
	copy(usedArgs, scopeArgs)
	var usedBytes int64
	_ = d.DB.Reader.QueryRowContext(r.Context(),
		`SELECT COALESCE(SUM(`+repoSizeExpr+`), 0)
		 FROM repos r JOIN projects p ON p.id = r.project_id
		 WHERE r.deleted_at IS NULL AND p.deleted_at IS NULL`+scopeClause, usedArgs...).Scan(&usedBytes)

	s3Args := make([]any, len(scopeArgs))
	copy(s3Args, scopeArgs)
	var s3Used int64
	_ = d.DB.Reader.QueryRowContext(r.Context(),
		`SELECT COALESCE(SUM(o.size_bytes), 0)
		 FROM s3_objects o
		 JOIN s3_buckets b ON b.id = o.bucket_id
		 JOIN projects p ON p.id = b.project_id
		 WHERE b.deleted_at IS NULL AND p.deleted_at IS NULL`+strings.Replace(scopeClause, "r.project_id", "b.project_id", 1),
		s3Args...).Scan(&s3Used)
	usedBytes += s3Used

	// Total bytes: Statfs or settings fallback.
	totalBytes := statfsTotal(d.DataRoot)
	if totalBytes == 0 {
		var totalStr string
		if err := d.DB.Reader.QueryRowContext(r.Context(),
			`SELECT value FROM settings WHERE key='storage_total_bytes'`).Scan(&totalStr); err == nil {
			var n int64
			for _, c := range totalStr {
				if c >= '0' && c <= '9' {
					n = n*10 + int64(c-'0')
				}
			}
			totalBytes = n
		}
	}

	// Per-repo breakdown sorted by size DESC (live-computed).
	// Filter soft-deleted projects too — otherwise a hidden project's repos
	// keep appearing in the breakdown list.
	repoArgs := make([]any, len(scopeArgs))
	copy(repoArgs, scopeArgs)
	rows, err := d.DB.Reader.QueryContext(r.Context(), `
		SELECT p.name, r.name, r.type, `+repoSizeExpr+` AS bytes
		FROM repos r
		JOIN projects p ON p.id = r.project_id
		WHERE r.deleted_at IS NULL AND p.deleted_at IS NULL`+scopeClause+`
		ORDER BY bytes DESC
	`, repoArgs...)
	repos := make([]storageRepoRow, 0)
	if err == nil {
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var rr storageRepoRow
			if err := rows.Scan(&rr.Project, &rr.Name, &rr.Type, &rr.SizeBytes); err != nil {
				break
			}
			repos = append(repos, rr)
		}
		_ = rows.Err()
	}

	// S3 buckets as type="s3" rows. Every non-deleted bucket is
	// surfaced, even if it currently has zero objects — the dashboard's
	// aggregate already charges them, so hiding empty buckets would make
	// the math inconsistent.
	bktArgs := make([]any, len(scopeArgs))
	copy(bktArgs, scopeArgs)
	bktRows, bErr := d.DB.Reader.QueryContext(r.Context(), `
		SELECT p.name, b.name, COALESCE(SUM(o.size_bytes), 0) AS bytes
		FROM s3_buckets b
		JOIN projects p ON p.id = b.project_id
		LEFT JOIN s3_objects o ON o.bucket_id = b.id
		WHERE b.deleted_at IS NULL AND p.deleted_at IS NULL`+strings.Replace(scopeClause, "r.project_id", "b.project_id", 1)+`
		GROUP BY b.id
		ORDER BY bytes DESC
	`, bktArgs...)
	if bErr == nil {
		defer func() { _ = bktRows.Close() }()
		for bktRows.Next() {
			var rr storageRepoRow
			rr.Type = "s3"
			if err := bktRows.Scan(&rr.Project, &rr.Name, &rr.SizeBytes); err != nil {
				break
			}
			repos = append(repos, rr)
		}
		_ = bktRows.Err()
	}

	sort.SliceStable(repos, func(i, j int) bool { return repos[i].SizeBytes > repos[j].SizeBytes })
	writeJSON(w, http.StatusOK, storageDetailResponse{
		TotalBytes: totalBytes,
		UsedBytes:  usedBytes,
		Repos:      repos,
	})
}

// statfsTotal returns the total capacity of the filesystem containing path.
// Returns 0 on any error or on non-Linux platforms (graceful degradation).
func statfsTotal(path string) int64 {
	if runtime.GOOS != "linux" {
		return 0
	}
	return statfsTotalLinux(path)
}
