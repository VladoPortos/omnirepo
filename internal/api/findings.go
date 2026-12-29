package api

import (
	"context"
	"database/sql"
	"net/http"
	"strconv"
	"strings"

	"github.com/vladoportos/omnirepo/internal/auth"
)

type vulnRow struct {
	ID             int64  `json:"id"`
	ScanID         int64  `json:"scan_id"`
	ArtifactID     string `json:"artifact_id"`
	CVEID          string `json:"cve_id"`
	Severity       string `json:"severity"`
	Package        string `json:"package"`
	PackageVersion string `json:"package_version"`
	FixedVersion   string `json:"fixed_version"`
	Project        string `json:"project"`
	Repo           string `json:"repo"`
	RepoType       string `json:"repo_type"`
	Occurrences    int64  `json:"occurrences"`
}

// nil is unrestricted. A signed-in user without projects has an empty, non-nil list.
func dashboardScope(ids []int64) (string, []any) {
	if ids == nil {
		return "", nil
	}
	if len(ids) == 0 {
		return " AND 0", nil
	}
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	return " AND project_id IN (?" + strings.Repeat(",?", len(ids)-1) + ")", args
}

// A rescan supersedes the last successful report only when it completes.
// Scope before grouping so counts, shortcuts and paginated rows agree.
func latestReports(scope string) string {
	return `WITH reports AS (
		SELECT MAX(s.id) AS scan_id, s.repo_id, s.artifact_id, p.name AS project,
		       r.name AS repo, r.type AS repo_type
		FROM scans s
		JOIN repos r ON r.id = s.repo_id
		JOIN projects p ON p.id = r.project_id
		WHERE s.status = 'done' AND r.deleted_at IS NULL AND p.deleted_at IS NULL` +
		strings.Replace(scope, "project_id", "r.project_id", 1) + `
		GROUP BY s.repo_id, s.artifact_kind, s.artifact_id
		HAVING CASE s.artifact_kind
			WHEN 'docker' THEN EXISTS (SELECT 1 FROM docker_manifests m WHERE m.repo_id = s.repo_id AND m.digest = s.artifact_id
				AND m.media_type NOT IN ('application/vnd.oci.image.index.v1+json','application/vnd.docker.distribution.manifest.list.v2+json'))
			WHEN 'raw' THEN EXISTS (SELECT 1 FROM raw_files a WHERE a.repo_id = s.repo_id AND a.path = s.artifact_id)
			WHEN 'pypi' THEN EXISTS (SELECT 1 FROM pypi_files a WHERE a.repo_id = s.repo_id AND a.filename = s.artifact_id)
			WHEN 'rpm' THEN (s.repo_id, s.artifact_id) IN (SELECT repo_id, filename FROM rpm_packages)
			WHEN 'deb' THEN (s.repo_id, s.artifact_id) IN (SELECT repo_id, filename FROM deb_packages)
			WHEN 'helm' THEN (s.repo_id, s.artifact_id) IN (SELECT repo_id, filename FROM helm_charts)
			ELSE 1
		END
	) `
}

const findingColumns = `v.id, v.scan_id, s.artifact_id, v.cve_id, v.severity,
	v.package_name, v.package_version, v.fixed_version, s.project, s.repo, s.repo_type`

func readFindings(rows *sql.Rows) ([]vulnRow, error) {
	defer func() { _ = rows.Close() }()
	items := make([]vulnRow, 0)
	for rows.Next() {
		var v vulnRow
		if err := rows.Scan(&v.ID, &v.ScanID, &v.ArtifactID, &v.CVEID, &v.Severity,
			&v.Package, &v.PackageVersion, &v.FixedVersion, &v.Project, &v.Repo, &v.RepoType, &v.Occurrences); err != nil {
			return nil, err
		}
		items = append(items, v)
	}
	return items, rows.Err()
}

func (d Deps) dashboardFindings(ctx context.Context, scope string, args []any) (scanFindings, []vulnRow, error) {
	var counts scanFindings
	reports := latestReports(scope)
	err := d.DB.Reader.QueryRowContext(ctx, reports+`
		SELECT COUNT(DISTINCT s.scan_id),
		       COUNT(*) FILTER (WHERE v.severity = 'CRITICAL'),
		       COUNT(*) FILTER (WHERE v.severity = 'HIGH'),
		       COUNT(*) FILTER (WHERE v.severity = 'MEDIUM'),
		       COUNT(*) FILTER (WHERE v.severity = 'LOW'),
		       COUNT(*) FILTER (WHERE v.severity NOT IN ('CRITICAL','HIGH','MEDIUM','LOW'))
		FROM reports s LEFT JOIN vulnerabilities v ON v.scan_id = s.scan_id`, args...).Scan(
		&counts.Scanned, &counts.Critical, &counts.High, &counts.Medium, &counts.Low, &counts.Unknown)
	if err != nil || counts.High+counts.Critical == 0 {
		return counts, []vulnRow{}, err
	}
	// Pick a real occurrence at the worst severity. Independently taking
	// MAX(scan_id) and MAX(severity) can link to the wrong report.
	rows, err := d.DB.Reader.QueryContext(ctx, reports+`, top AS (
		SELECT COALESCE(MAX(v.id) FILTER (WHERE v.severity = 'CRITICAL'), MAX(v.id)) AS finding_id,
		       COUNT(*) AS occurrences
		FROM reports s JOIN vulnerabilities v ON v.scan_id = s.scan_id
		WHERE v.severity IN ('CRITICAL','HIGH')
		GROUP BY s.repo_id, v.cve_id, v.package_name
	)
	SELECT `+findingColumns+`, top.occurrences
	FROM top JOIN vulnerabilities v ON v.id = top.finding_id
	JOIN reports s ON s.scan_id = v.scan_id
	ORDER BY v.severity, top.occurrences DESC, v.id DESC LIMIT 20`, args...)
	if err != nil {
		return counts, nil, err
	}
	items, err := readFindings(rows)
	return counts, items, err
}

const findingsPageSize = 50

// GET /dashboard/findings lists individual occurrences, including matches
// beyond the dashboard's 20 grouped shortcuts. Search is literal, not FTS syntax.
func (d Deps) handleFindings(w http.ResponseWriter, r *http.Request) {
	actor, ok := auth.ActorFromContext(r.Context())
	if !ok {
		writeJSONError(w, r, http.StatusUnauthorized, ErrUnauthenticated, "")
		return
	}
	q := r.URL.Query()
	offset, err := strconv.ParseUint(q.Get("offset"), 10, 31)
	if q.Get("offset") != "" && err != nil {
		writeJSONError(w, r, http.StatusBadRequest, ErrValidationFailed, "Invalid offset")
		return
	}
	scope, args := dashboardScope(visibleProjectIDs(r.Context(), d.Members, actor))
	query := latestReports(scope) + `
		SELECT ` + findingColumns + `, 1
		FROM reports s JOIN vulnerabilities v ON s.scan_id = v.scan_id
		WHERE 1`
	switch severity := strings.ToUpper(q.Get("severity")); severity {
	case "":
	case "CRITICAL", "HIGH", "MEDIUM", "LOW":
		query += " AND v.severity = ?"
		args = append(args, severity)
	case "UNKNOWN":
		query += " AND v.severity NOT IN ('CRITICAL','HIGH','MEDIUM','LOW')"
	default:
		writeJSONError(w, r, http.StatusBadRequest, ErrValidationFailed, "Invalid severity")
		return
	}
	if q.Get("fix") == "1" {
		query += " AND length(trim(v.fixed_version)) > 0"
	}
	if term := strings.TrimSpace(q.Get("q")); term != "" {
		query += ` AND instr(lower(v.cve_id || ' ' || v.package_name || ' ' || s.project || '/' ||
			s.repo || ' ' || s.artifact_id), lower(?)) > 0`
		args = append(args, term)
	}
	query += ` ORDER BY CASE v.severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1
		WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 3 ELSE 4 END, v.id DESC LIMIT ? OFFSET ?`
	rows, err := d.DB.Reader.QueryContext(r.Context(), query, append(args, findingsPageSize+1, offset)...)
	if err != nil {
		writeJSONError(w, r, http.StatusInternalServerError, ErrInternal, "")
		return
	}
	items, err := readFindings(rows)
	if err != nil {
		writeJSONError(w, r, http.StatusInternalServerError, ErrInternal, "")
		return
	}
	more := len(items) > findingsPageSize
	if more {
		items = items[:findingsPageSize]
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "has_more": more})
}
