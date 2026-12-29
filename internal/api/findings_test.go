package api_test

import (
	"context"
	"database/sql"
	"fmt"
	"testing"
)

func seedFindingFile(t *testing.T, db *sql.DB, repo int64, name string) {
	t.Helper()
	if _, err := db.Exec(`INSERT INTO pypi_files(repo_id, project_normalized, version, filename, kind, digest)
		VALUES (?, 'demo', '1.0', ?, 'wheel', 'sha256:example') ON CONFLICT(repo_id,filename) DO NOTHING`, repo, name); err != nil {
		t.Fatal(err)
	}
}

func TestFindingsLatestReports(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	uid, pw := seedTestUser(t, s.db, "reader", "reader@example.org", false, false)
	cookie, _, code := s.login(t, "reader", pw)
	if code != 200 {
		t.Fatalf("login %d", code)
	}
	get := func(path string) map[string]any {
		t.Helper()
		resp, body := s.do(t, "GET", "/api/v1/dashboard"+path, cookie, nil)
		if resp.StatusCode != 200 {
			t.Fatalf("%s: %d %v", path, resp.StatusCode, body)
		}
		return body
	}
	scan := func(repo int64, artifact, status, severity string) int64 {
		t.Helper()
		seedFindingFile(t, s.db.Writer, repo, artifact)
		res, err := s.db.Writer.ExecContext(ctx, `INSERT INTO scans(repo_id, artifact_kind, artifact_id, status)
			VALUES (?, 'pypi', ?, ?)`, repo, artifact, status)
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		if severity != "" {
			_, err = s.db.Writer.ExecContext(ctx, `INSERT INTO vulnerabilities
				(scan_id, cve_id, severity, package_name, package_version, fixed_version)
				VALUES (?, 'CVE-2026-1234', ?, 'lib+demo', '1.0', ?)`, id, severity,
				map[string]string{"CRITICAL": "1.1"}[severity])
			if err != nil {
				t.Fatal(err)
			}
		}
		return id
	}
	pid, _ := s.deps.Projects.Create(ctx, "visible", "")
	repo, _ := s.deps.Repos.Create(ctx, pid, "pypi", "wheels", "", nil, nil, nil)
	other, _ := s.deps.Projects.Create(ctx, "other", "")
	hidden, _ := s.deps.Repos.Create(ctx, other, "pypi", "wheels", "", nil, nil, nil)
	scan(hidden, "private", "done", "CRITICAL")
	const path = "/findings"
	if rows := get(path)["items"].([]any); len(rows) != 0 {
		t.Fatal("non-member got results", rows)
	}
	if err := s.deps.Members.Add(ctx, pid, uid, "maintainer"); err != nil {
		t.Fatal(err)
	}
	if got := get("")["scan_findings"].(map[string]any)["scanned"]; got != float64(0) {
		t.Fatalf("unexpected scanned count %v", got)
	}
	scan(repo, "resolved", "done", "HIGH")
	scan(repo, "resolved", "done", "")
	critical := scan(repo, "affected", "done", "CRITICAL")
	scan(repo, "affected", "failed", "")
	scan(repo, "other", "done", "HIGH")
	dashboard := get("")
	counts := dashboard["scan_findings"].(map[string]any)
	if counts["scanned"] != float64(3) || counts["critical"] != float64(1) || counts["high"] != float64(1) {
		t.Fatalf("wrong dashboard counts %v", counts)
	}
	groups := dashboard["high_severity"].([]any)
	if len(groups) != 1 {
		t.Fatalf("expected one shortcut, got %v", groups)
	}
	row := groups[0].(map[string]any)
	if row["occurrences"] != float64(2) || row["scan_id"] != float64(critical) || row["fixed_version"] != "1.1" {
		t.Fatalf("shortcut must identify the worst real occurrence: %v", row)
	}
	for i := range 50 {
		scan(repo, fmt.Sprintf("medium-%d", i), "done", "MEDIUM")
	}
	page := get(path)
	items := page["items"].([]any)
	if len(items) != 50 || page["has_more"] != true || items[0].(map[string]any)["scan_id"] != float64(critical) {
		t.Fatalf("wrong first page %v", page)
	}
	next := get(path + "?offset=50")
	if len(next["items"].([]any)) != 2 || next["has_more"] != false {
		t.Fatalf("wrong next page %v", next)
	}
	for query, want := range map[string]int{
		"?q=LiB%2Bdemo&fix=1": 1, "?severity=high": 1, "?severity=high&fix=1": 0,
		"?q=resolved": 0, "?q=private": 0, "?q=visible%2Fwheels&severity=medium": 50,
	} {
		if got := len(get(path + query)["items"].([]any)); got != want {
			t.Errorf("%s got %d, want %d", query, got, want)
		}
	}
	for _, query := range []string{"?offset=-1", "?severity=mistyped"} {
		if resp, _ := s.do(t, "GET", "/api/v1/dashboard/findings"+query, cookie, nil); resp.StatusCode != 400 {
			t.Errorf("%s status %d, want 400", query, resp.StatusCode)
		}
	}
	if _, err := s.db.Writer.Exec("DELETE FROM pypi_files WHERE repo_id=? AND filename='affected'", repo); err != nil {
		t.Fatal(err)
	}
	if len(get(path + "?severity=critical")["items"].([]any)) != 0 {
		t.Error("removed artifact still in findings")
	}
	if err := s.deps.Projects.SoftDelete(ctx, pid); err != nil {
		t.Fatal(err)
	}
	if len(get(path)["items"].([]any)) > 0 {
		t.Fatal("deleted project's reports still visible")
	}
}
