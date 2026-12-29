package api_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/vladoportos/omnirepo/internal/api"
	"github.com/vladoportos/omnirepo/internal/audit"
	"github.com/vladoportos/omnirepo/internal/auth"
	"github.com/vladoportos/omnirepo/internal/httpx"
	"github.com/vladoportos/omnirepo/internal/metadata"
	"github.com/vladoportos/omnirepo/internal/metadata/sqlitetest"
	"github.com/vladoportos/omnirepo/internal/storage"
	omrtls "github.com/vladoportos/omnirepo/internal/tls"
)

// newScanRESTServer wires api.Mount with ScanDeps populated so the scan
// endpoints are mounted.
func newScanRESTServer(t *testing.T) *testServer {
	t.Helper()
	db := sqlitetest.New(t)
	dataRoot := t.TempDir()
	for _, d := range []string{"certs", "repos", "trash", "tmp", "logs", "sboms", "trivy/db"} {
		if err := os.MkdirAll(filepath.Join(dataRoot, d), 0o750); err != nil {
			t.Fatal(err)
		}
	}
	// Pre-flight Trivy DB check in handleRescan requires trivy/db/trivy.db to
	// exist; create a placeholder so scan enqueue tests reach the real code
	// path instead of being 412'd by the missing-DB guard.
	if err := os.WriteFile(filepath.Join(dataRoot, "trivy", "db", "trivy.db"), []byte("placeholder"), 0o640); err != nil {
		t.Fatal(err)
	}
	auditLogger, err := audit.New(db, filepath.Join(dataRoot, "logs", "audit.log"), 10, 1)
	if err != nil {
		t.Fatal(err)
	}
	holder := omrtls.NewCertHolder()
	certPEM, keyPEM, err := omrtls.GenerateSelfSigned([]string{"localhost"}, time.Hour, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if err := holder.Swap(certPEM, keyPEM); err != nil {
		t.Fatal(err)
	}

	deps := api.Deps{
		DB:       db,
		Users:    metadata.NewUsersRepo(db),
		Sessions: metadata.NewSessionsRepo(db),
		APIKeys:  metadata.NewAPIKeysRepo(db),
		Projects: metadata.NewProjectsRepo(db),
		Members:  metadata.NewMembersRepo(db),
		Repos:    metadata.NewReposRepo(db),
		Settings: metadata.NewSettingsRepo(db),
		Holder:   holder,
		DataRoot: dataRoot,
		Audit:    auditLogger,
		Trash:    storage.NewTrash(filepath.Join(dataRoot, "trash")),
		ScanDeps: &api.ScansDeps{
			Scans:    metadata.NewScansRepo(db),
			ScanKick: func() {},
			SBOMRoot: filepath.Join(dataRoot, "sboms"),
		},
	}

	mux := chi.NewRouter()
	mux.Get("/healthz", httpx.Healthz())
	api.Mount(mux, deps)

	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return &testServer{mux: mux, ts: ts, db: db, deps: deps, dataRoot: dataRoot}
}

// seedScanProject creates a project, a docker repo, and adds the user as a
// member. Returns (projectName, repoName, projectID, repoID).
func seedScanProject(t *testing.T, s *testServer, userID int64, repoType string) (string, string, int64, int64) {
	t.Helper()
	ctx := context.Background()
	pid, err := metadata.NewProjectsRepo(s.db).Create(ctx, "scanproj", "")
	if err != nil {
		t.Fatal(err)
	}
	rid, err := metadata.NewReposRepo(s.db).Create(ctx, pid, repoType, "img", "", nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := metadata.NewMembersRepo(s.db).Add(ctx, pid, userID, "maintainer"); err != nil {
		t.Fatal(err)
	}
	return "scanproj", "img", pid, rid
}

const testDockerImage = `{"layers":[{"mediaType":"application/vnd.oci.image.layer.v1.tar+gzip"}]}`

func seedScanManifest(t *testing.T, s *testServer, repoID int64, digest, body string) {
	t.Helper()
	if _, err := s.db.Writer.ExecContext(t.Context(),
		`INSERT INTO docker_manifests(repo_id, digest, media_type, body, size_bytes)
		 VALUES (?, ?, 'application/vnd.oci.image.manifest.v1+json', ?, ?)`,
		repoID, digest, []byte(body), len(body)); err != nil {
		t.Fatal(err)
	}
}

func TestScansREST_Rescan_EnqueuesNewRow(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, code := s.login(t, "alice", pw)
	if code != 200 {
		t.Fatalf("login code=%d", code)
	}
	proj, repo, _, repoID := seedScanProject(t, s, uid, "docker")
	seedScanManifest(t, s, repoID, "sha256:abc", testDockerImage)

	resp, body := s.do(t, "POST",
		"/api/v1/projects/"+proj+"/repos/docker/"+repo+"/artifacts/sha256:abc/rescan",
		cookie, nil)
	if resp.StatusCode != 202 {
		t.Fatalf("rescan code=%d body=%v", resp.StatusCode, body)
	}
	sidF, ok := body["scan_id"].(float64)
	if !ok || sidF == 0 {
		t.Fatalf("scan_id missing: %v", body)
	}
	// Verify the row exists in DB.
	var status, kind, artifactID string
	var rid int64
	if err := s.db.Reader.QueryRowContext(context.Background(),
		`SELECT status, repo_id, artifact_kind, artifact_id FROM scans WHERE id=?`, int64(sidF),
	).Scan(&status, &rid, &kind, &artifactID); err != nil {
		t.Fatal(err)
	}
	if status != "pending" || rid != repoID || kind != "docker" || artifactID != "sha256:abc" {
		t.Fatalf("scan row wrong: status=%s rid=%d kind=%s id=%s", status, rid, kind, artifactID)
	}
}

// TestScansREST_RescanRepo_EnqueuesAllArtifacts — /repos/{...}/rescan
// must create one scans row for every artifact currently in the repo.
// Seed a docker repo with two distinct manifests, POST /rescan, and
// assert two new pending rows land in the scans table.
func TestScansREST_RescanRepo_EnqueuesAllArtifacts(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, _ := s.login(t, "alice", pw)
	proj, repo, _, repoID := seedScanProject(t, s, uid, "docker")

	// Only the two images are scannable.
	ctx := context.Background()
	seedScanManifest(t, s, repoID, "sha256:aaa", testDockerImage)
	seedScanManifest(t, s, repoID, "sha256:bbb", testDockerImage)
	seedScanManifest(t, s, repoID, "sha256:index", `{"manifests":[{"digest":"sha256:aaa"}]}`)
	seedScanManifest(t, s, repoID, "sha256:attest", `{"layers":[{"mediaType":"application/vnd.in-toto+json"}]}`)
	seedScanManifest(t, s, repoID, "sha256:empty", `{"layers":[]}`)

	resp, body := s.do(t, "POST",
		"/api/v1/projects/"+proj+"/repos/docker/"+repo+"/rescan",
		cookie, nil)
	if resp.StatusCode != 202 {
		t.Fatalf("rescan-all code=%d body=%v", resp.StatusCode, body)
	}
	if got, _ := body["enqueued"].(float64); got != 2 {
		t.Fatalf("enqueued=%v want 2 (body=%v)", got, body)
	}
	if body["repo_type"] != "docker" {
		t.Fatalf("repo_type=%v want docker", body["repo_type"])
	}
	// Confirm exactly two pending scan rows for this repo.
	var pending int
	if err := s.db.Reader.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM scans WHERE repo_id=? AND status='pending'`, repoID,
	).Scan(&pending); err != nil {
		t.Fatal(err)
	}
	if pending != 2 {
		t.Fatalf("pending rows=%d want 2", pending)
	}
}

func TestScansREST_Rescan_DockerIndex(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, _ := s.login(t, "alice", pw)
	proj, repo, projectID, repoID := seedScanProject(t, s, uid, "docker")
	otherRepo, err := s.deps.Repos.Create(t.Context(), projectID, "docker", "other", "", nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	seedScanManifest(t, s, otherRepo, "sha256:other", testDockerImage)
	seedScanManifest(t, s, repoID, "sha256:amd64", testDockerImage)
	seedScanManifest(t, s, repoID, "sha256:arm64", testDockerImage)
	seedScanManifest(t, s, repoID, "sha256:metadata", `{"layers":[{"mediaType":"application/vnd.in-toto+json"}]}`)
	seedScanManifest(t, s, repoID, "sha256:index", `{"manifests":[
		{"digest":"sha256:amd64"},{"digest":"sha256:amd64"},{"digest":"sha256:arm64"},
		{"digest":"sha256:other"},{"digest":"sha256:metadata"}]}`)
	seedScanManifest(t, s, repoID, "sha256:empty", `{"manifests":[{"digest":"sha256:metadata"}]}`)
	prefix := "/api/v1/projects/" + proj + "/repos/docker/" + repo + "/artifacts/sha256%3A"
	for _, digest := range []string{"empty", "metadata"} {
		resp, body := s.do(t, "POST", prefix+digest+"/rescan", cookie, nil)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("rescan %s code=%d body=%v", digest, resp.StatusCode, body)
		}
	}
	resp, body := s.do(t, "POST", prefix+"index/rescan", cookie, nil)
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("index rescan code=%d body=%v", resp.StatusCode, body)
	}
	ids, _ := body["scan_ids"].([]any)
	if len(ids) != 2 || body["scan_id"] != ids[0] {
		t.Fatalf("expected both scan IDs and a compatible scan_id, got %v", body)
	}
	var total, distinct int
	if err := s.db.Reader.QueryRowContext(t.Context(),
		`SELECT COUNT(*), COUNT(DISTINCT CASE WHEN artifact_id IN ('sha256:amd64','sha256:arm64')
		 AND status='pending' AND id IN (?, ?) THEN artifact_id END) FROM scans WHERE repo_id=?`,
		ids[0], ids[1], repoID).Scan(&total, &distinct); err != nil {
		t.Fatal(err)
	}
	if total != 2 || distinct != 2 {
		t.Fatalf("expected one scan per distinct local image, got %d of %d", distinct, total)
	}
}

// TestScansREST_RescanRepo_EmptyRepo — /rescan on a repo with no
// artifacts is not an error: returns 200 {enqueued:0} so the UI can
// surface "nothing to scan" without a red toast.
func TestScansREST_RescanRepo_EmptyRepo(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, _ := s.login(t, "alice", pw)
	proj, repo, _, _ := seedScanProject(t, s, uid, "helm")

	resp, body := s.do(t, "POST",
		"/api/v1/projects/"+proj+"/repos/helm/"+repo+"/rescan",
		cookie, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("empty rescan code=%d body=%v", resp.StatusCode, body)
	}
	if got, _ := body["enqueued"].(float64); got != 0 {
		t.Fatalf("enqueued=%v want 0", got)
	}
}

// TestScansREST_PruneScans_KeepsLatest — prune must delete every
// finished (done/failed) scan row except the newest per artifact, and
// must never touch rows still in pending/running state.
func TestScansREST_PruneScans_KeepsLatest(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, _ := s.login(t, "alice", pw)
	proj, repo, _, repoID := seedScanProject(t, s, uid, "docker")

	ctx := context.Background()
	scans := metadata.NewScansRepo(s.db)

	// Three finished scans for artifact A (should keep only the newest) +
	// two finished for artifact B (keep newest) + one running row (must
	// survive regardless).
	insertDoneScan := func(kind, artifactID string) int64 {
		t.Helper()
		var id int64
		if err := s.db.WriteTx(ctx, func(tx *sql.Tx) error {
			newID, err := scans.Enqueue(ctx, tx, repoID, kind, artifactID)
			if err != nil {
				return err
			}
			id = newID
			_, err = tx.ExecContext(ctx,
				`UPDATE scans SET status='done', finished_at=CURRENT_TIMESTAMP WHERE id=?`, id)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return id
	}
	old1 := insertDoneScan("docker", "sha256:a")
	insertDoneScan("docker", "sha256:a")
	keepA := insertDoneScan("docker", "sha256:a")
	insertDoneScan("docker", "sha256:b")
	keepB := insertDoneScan("docker", "sha256:b")

	// Seed vulnerabilities + cves_fts so the prune's orphan sweep is
	// observable end-to-end: CVE-ORPHAN is referenced only by a pruned
	// scan and must vanish from cves_fts; CVE-SHARED is also referenced
	// by a surviving scan and must stay.
	vrepo := metadata.NewVulnerabilitiesRepo(s.db)
	if err := s.db.WriteTx(ctx, func(tx *sql.Tx) error {
		if err := vrepo.InsertBatch(ctx, tx, old1, []metadata.Vuln{
			{CVEID: "CVE-ORPHAN", Severity: "HIGH", PackageName: "p"},
			{CVEID: "CVE-SHARED", Severity: "LOW", PackageName: "p"},
		}, 0); err != nil {
			return err
		}
		if err := vrepo.InsertBatch(ctx, tx, keepA, []metadata.Vuln{
			{CVEID: "CVE-SHARED", Severity: "LOW", PackageName: "p"},
		}, 0); err != nil {
			return err
		}
		if err := metadata.IndexVulnerability(ctx, tx, "CVE-ORPHAN", "p", "orphan"); err != nil {
			return err
		}
		return metadata.IndexVulnerability(ctx, tx, "CVE-SHARED", "p", "shared")
	}); err != nil {
		t.Fatal(err)
	}
	// Running row for a third artifact — must survive the prune.
	var running int64
	if err := s.db.WriteTx(ctx, func(tx *sql.Tx) error {
		id, err := scans.Enqueue(ctx, tx, repoID, "docker", "sha256:c")
		running = id
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE scans SET status='running' WHERE id=?`, id)
		return err
	}); err != nil {
		t.Fatal(err)
	}

	resp, body := s.do(t, "POST",
		"/api/v1/projects/"+proj+"/repos/docker/"+repo+"/scans/prune",
		cookie, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("prune code=%d body=%v", resp.StatusCode, body)
	}
	if got, _ := body["deleted"].(float64); got != 3 {
		t.Fatalf("deleted=%v want 3 (body=%v)", got, body)
	}

	// Orphan sweep: CVE-ORPHAN's only referencing scan (old1) was pruned,
	// so its cves_fts row must be gone; CVE-SHARED survives via keepA.
	// The pruned scans' vulnerabilities rows are gone too.
	var orphan, shared, oldVulns int
	_ = s.db.Reader.QueryRowContext(ctx, `SELECT COUNT(*) FROM cves_fts WHERE cve_id = ?`, "CVE-ORPHAN").Scan(&orphan)
	_ = s.db.Reader.QueryRowContext(ctx, `SELECT COUNT(*) FROM cves_fts WHERE cve_id = ?`, "CVE-SHARED").Scan(&shared)
	_ = s.db.Reader.QueryRowContext(ctx, `SELECT COUNT(*) FROM vulnerabilities WHERE scan_id = ?`, old1).Scan(&oldVulns)
	if orphan != 0 {
		t.Fatalf("CVE-ORPHAN cves_fts row should be swept on prune, count=%d", orphan)
	}
	if shared != 1 {
		t.Fatalf("CVE-SHARED cves_fts row should survive, count=%d", shared)
	}
	if oldVulns != 0 {
		t.Fatalf("pruned scan %d still has %d vulnerabilities rows", old1, oldVulns)
	}

	// What remains: keepA, keepB, running — three rows total.
	var ids []int64
	rows, err := s.db.Reader.QueryContext(ctx,
		`SELECT id FROM scans WHERE repo_id=? ORDER BY id`, repoID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	want := map[int64]bool{keepA: true, keepB: true, running: true}
	if len(ids) != len(want) {
		t.Fatalf("surviving ids=%v want %v", ids, want)
	}
	for _, id := range ids {
		if !want[id] {
			t.Fatalf("unexpected surviving id=%d (want %v)", id, want)
		}
	}
}

// TestScansREST_RescanRepo_GitRejected — git repos have no scannable
// artifacts; the endpoint must surface a clear 400 instead of silently
// enqueuing nothing.
func TestScansREST_RescanRepo_GitRejected(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, _ := s.login(t, "alice", pw)
	proj, repo, _, _ := seedScanProject(t, s, uid, "git")

	resp, _ := s.do(t, "POST",
		"/api/v1/projects/"+proj+"/repos/git/"+repo+"/rescan",
		cookie, nil)
	if resp.StatusCode != 400 {
		t.Fatalf("git rescan code=%d want 400", resp.StatusCode)
	}
}

func TestScansREST_CrossProjectAccessDenied(t *testing.T) {
	s := newScanRESTServer(t)
	aliceID, alicePW := seedTestUser(t, s.db, "alice", "a@x", false, false)
	_, bobPW := seedTestUser(t, s.db, "bob", "b@x", false, false)
	aliceCookie, _, _ := s.login(t, "alice", alicePW)
	bobCookie, _, _ := s.login(t, "bob", bobPW)

	proj, repo, _, repoID := seedScanProject(t, s, aliceID, "docker")
	seedScanManifest(t, s, repoID, "sha256:x", testDockerImage)

	// Bob is NOT in scanproj; rescan must 403.
	resp, _ := s.do(t, "POST",
		"/api/v1/projects/"+proj+"/repos/docker/"+repo+"/artifacts/sha256:x/rescan",
		bobCookie, nil)
	if resp.StatusCode != 403 {
		t.Fatalf("bob expected 403, got %d", resp.StatusCode)
	}

	// Alice can.
	resp2, _ := s.do(t, "POST",
		"/api/v1/projects/"+proj+"/repos/docker/"+repo+"/artifacts/sha256:x/rescan",
		aliceCookie, nil)
	if resp2.StatusCode != 202 {
		t.Fatalf("alice expected 202, got %d", resp2.StatusCode)
	}
}

func TestScansREST_ViewerCanReadButCannotMutateScans(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "viewer", "viewer@x", false, false)
	cookie, _, _ := s.login(t, "viewer", pw)
	proj, repo, projectID, _ := seedScanProject(t, s, uid, "docker")
	if _, err := s.db.Writer.ExecContext(context.Background(),
		`UPDATE project_members SET role='viewer' WHERE project_id=? AND user_id=?`, projectID, uid); err != nil {
		t.Fatal(err)
	}

	readResp, _ := s.do(t, http.MethodGet,
		"/api/v1/projects/"+proj+"/repos/docker/"+repo+"/artifacts/sha256:none/scans",
		cookie, nil)
	if readResp.StatusCode != http.StatusOK {
		t.Fatalf("viewer read status=%d want 200", readResp.StatusCode)
	}

	paths := []string{
		"/api/v1/projects/" + proj + "/repos/docker/" + repo + "/artifacts/sha256:none/rescan",
		"/api/v1/projects/" + proj + "/repos/docker/" + repo + "/rescan",
		"/api/v1/projects/" + proj + "/repos/docker/" + repo + "/scans/prune",
	}
	for _, path := range paths {
		resp, body := s.do(t, http.MethodPost, path, cookie, nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("POST %s status=%d want 403 body=%v", path, resp.StatusCode, body)
		}
	}
}

func TestScansREST_PackageHistoryByRowID(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, _ := s.login(t, "alice", pw)
	proj, _, projectID, _ := seedScanProject(t, s, uid, "docker")
	for _, tc := range []struct{ kind, filename, insert string }{
		{"rpm", "demo.rpm", `INSERT INTO rpm_packages(repo_id,filename,digest,name,version,release,arch) VALUES (?,?,'abc','demo','1','1','x86_64')`},
		{"deb", "demo.deb", `INSERT INTO deb_packages(repo_id,filename,digest,package,version,architecture,suite_id) VALUES (?,?,'abc','demo','1','amd64',1)`},
		{"pypi", "demo.whl", `INSERT INTO pypi_files(repo_id,filename,digest,project_normalized,version,kind) VALUES (?,?,'abc','demo','1','wheel')`},
		{"helm", "demo.tgz", `INSERT INTO helm_charts(repo_id,filename,digest,name,version) VALUES (?,?,'abc','demo','1')`},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			repoID, err := s.deps.Repos.Create(t.Context(), projectID, tc.kind, "packages", "", nil, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			if tc.kind == "deb" {
				if _, err := s.db.Writer.ExecContext(t.Context(),
					`INSERT INTO apt_suites(id,repo_id,suite,component,architecture) VALUES (1,?,'stable','main','amd64')`,
					repoID); err != nil {
					t.Fatal(err)
				}
			}
			result, err := s.db.Writer.ExecContext(t.Context(), tc.insert, repoID, tc.filename)
			if err != nil {
				t.Fatal(err)
			}
			id, _ := result.LastInsertId()
			prefix := "/api/v1/projects/" + proj + "/repos/" + tc.kind + "/packages/artifacts/"
			resp, payload := s.do(t, "POST", prefix+strconvI(id)+"/rescan", cookie, nil)
			if resp.StatusCode != http.StatusAccepted {
				t.Fatalf("rescan: %d %v", resp.StatusCode, payload)
			}
			for _, key := range []string{strconvI(id), tc.filename} {
				resp, raw := s.doRaw(t, "GET", prefix+key+"/scans", cookie, nil)
				var rows []map[string]any
				if resp.StatusCode != http.StatusOK || json.Unmarshal(raw, &rows) != nil || len(rows) != 1 ||
					rows[0]["id"] != payload["scan_id"] || rows[0]["artifact_id"] != tc.filename {
					t.Fatalf("history for %s: %d %s", key, resp.StatusCode, raw)
				}
			}
		})
	}
}

func TestScansREST_ListArtifactScans(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, _ := s.login(t, "alice", pw)
	proj, repo, _, repoID := seedScanProject(t, s, uid, "docker")

	// Seed two scans.
	ctx := context.Background()
	scans := metadata.NewScansRepo(s.db)
	if err := s.db.WriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := scans.Enqueue(ctx, tx, repoID, "docker", "sha256:abc"); err != nil {
			return err
		}
		_, err := scans.Enqueue(ctx, tx, repoID, "docker", "sha256:abc")
		return err
	}); err != nil {
		t.Fatal(err)
	}

	req, _ := http.NewRequest("GET",
		s.ts.URL+"/api/v1/projects/"+proj+"/repos/docker/"+repo+"/artifacts/sha256:abc/scans",
		nil)
	req.AddCookie(&http.Cookie{Name: "omnirepo_session", Value: cookie})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != 200 {
		t.Fatalf("list code=%d", resp.StatusCode)
	}
}

func TestScansREST_GetSBOMStreamsFile(t *testing.T) {
	s := newScanRESTServer(t)
	uid, pw := seedTestUser(t, s.db, "alice", "a@x", false, false)
	cookie, _, _ := s.login(t, "alice", pw)
	_, _, _, repoID := seedScanProject(t, s, uid, "docker")

	// Write a sample SBOM file under sboms/.
	sbomDir := filepath.Join(s.dataRoot, "sboms")
	if err := os.MkdirAll(sbomDir, 0o750); err != nil {
		t.Fatal(err)
	}

	// Insert a scan row pointing at an existing SBOM file.
	ctx := context.Background()
	scans := metadata.NewScansRepo(s.db)
	var sid int64
	if err := s.db.WriteTx(ctx, func(tx *sql.Tx) error {
		s2, err := scans.Enqueue(ctx, tx, repoID, "docker", "sha256:withsbom")
		if err != nil {
			return err
		}
		sid = s2
		// Mark done with sbom_path set.
		sbomPath := filepath.Join(sbomDir, "test.json")
		if err := os.WriteFile(sbomPath, []byte(`{"bomFormat":"CycloneDX"}`), 0o640); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE scans SET status='done', finished_at=CURRENT_TIMESTAMP, sbom_path=? WHERE id=?`,
			sbomPath, sid); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// GET /api/v1/scans/{id}/sbom
	req, _ := http.NewRequest("GET",
		s.ts.URL+"/api/v1/scans/"+strconvI(sid)+"/sbom", nil)
	req.AddCookie(&http.Cookie{Name: "omnirepo_session", Value: cookie})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != 200 {
		t.Fatalf("sbom code=%d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type=%q want application/json", ct)
	}
}

// TestScansREST_Rescan_UserOwnedAPIKey_Accepted is the regression for a site
// found after the initial fix: Deps.actorIsProjectMember used to early-return
// on `actor.Kind != ActorKindUser`, denying user-owned API keys on every
// scan/content/artifact endpoint even when the owning user was a project
// member. The fix drops that Kind guard so Actor.ID (already the owning
// user's id per the Actor.ID doc) flows into the project_members lookup.
//
// Wire: seed alice + a user-owned API key, add her to the project, POST
// rescan with HTTP Basic (alice / raw token). A session-cookie path is
// already covered by TestScansREST_Rescan_EnqueuesNewRow — this one pins the
// API-key path that was broken.
func TestScansREST_Rescan_UserOwnedAPIKey_Accepted(t *testing.T) {
	s := newScanRESTServer(t)
	uid, _ := seedTestUser(t, s.db, "alice", "a@x", false, false)
	proj, repo, _, repoID := seedScanProject(t, s, uid, "docker")
	seedScanManifest(t, s, repoID, "sha256:abc", testDockerImage)

	k, err := auth.GenerateAPIKey(auth.APIKeyKindUser)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	if _, err := metadata.NewAPIKeysRepo(s.db).CreateUserKey(
		context.Background(), uid, "alice-dev", k.Prefix, k.SHA256,
	); err != nil {
		t.Fatalf("create key: %v", err)
	}

	req, _ := http.NewRequest("POST",
		s.ts.URL+"/api/v1/projects/"+proj+"/repos/docker/"+repo+"/artifacts/sha256:abc/rescan",
		nil)
	req.SetBasicAuth("alice", k.Plaintext)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != 202 {
		t.Fatalf("user-owned API key rescan got status=%d, want 202", resp.StatusCode)
	}
}

func strconvI(i int64) string {
	const digits = "0123456789"
	if i == 0 {
		return "0"
	}
	var b [20]byte
	pos := len(b)
	for i > 0 {
		pos--
		b[pos] = digits[i%10]
		i /= 10
	}
	return string(b[pos:])
}
