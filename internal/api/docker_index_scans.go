package api

import (
	"context"
	"encoding/json"

	"github.com/vladoportos/omnirepo/internal/scan"
)

type dockerPlatformScan struct {
	Digest   string `json:"digest"`
	Platform string `json:"platform"`
	ScanID   int64  `json:"scan_id"`
	Status   string `json:"status"`
	Severity string `json:"severity"`
	summary  string
}

// indexPlatformScans returns each runnable child stored in this repo once,
// in descriptor order. The LEFT JOIN keeps children awaiting their first
// scan so a manual rescan can enqueue them too.
func (d Deps) indexPlatformScans(ctx context.Context, repoID int64, body []byte) ([]dockerPlatformScan, error) {
	// CROSS JOIN keeps the short descriptor list outermost in SQLite so
	// every lookup uses both columns of the (repo_id, digest) primary key.
	query := `
		SELECT m.digest, m.body, descriptor.value,
		       COALESCE(ls.id, 0), COALESCE(ls.status, ''), COALESCE(ls.severity_summary_json, '')
		FROM json_each(?, '$.manifests') descriptor
		CROSS JOIN docker_manifests m ON m.repo_id=? AND m.digest=json_extract(descriptor.value, '$.digest')
		` + fmtLatestScanJoin("m.digest") + `
		WHERE descriptor.type='object'
		ORDER BY descriptor.key`
	rows, err := d.DB.Reader.QueryContext(ctx, query, string(body), repoID, repoID, "docker")
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var children []dockerPlatformScan
	seen := make(map[string]bool)
	for rows.Next() {
		var child dockerPlatformScan
		var manifest, descriptor []byte
		if err := rows.Scan(&child.Digest, &manifest, &descriptor, &child.ScanID, &child.Status, &child.summary); err != nil {
			return nil, err
		}
		if seen[child.Digest] || child.Digest == "" {
			continue
		}
		var ref struct {
			Annotations map[string]string                          `json:"annotations"`
			Platform    struct{ OS, Architecture, Variant string } `json:"platform"`
		}
		if err := json.Unmarshal(descriptor, &ref); err != nil || ref.Annotations["vnd.docker.reference.type"] == "attestation-manifest" {
			continue
		}
		if runnable, _ := scan.IsScannableManifest(manifest); !runnable {
			continue
		}
		seen[child.Digest] = true
		child.Platform = child.Digest
		if p := ref.Platform; p.OS != "" && p.Architecture != "" {
			child.Platform = p.OS + "/" + p.Architecture
			if p.Variant != "" {
				child.Platform += "/" + p.Variant
			}
		}
		child.Severity = deriveScanSeverity(child.Status, child.summary)
		children = append(children, child)
	}
	return children, rows.Err()
}

// An index is clean only when every runnable platform has completed its
// scan. Keep known findings visible while another platform is unscanned.
func aggregatePlatformScans(children []dockerPlatformScan) (status, summary string) {
	counts := severityCounts("")
	var scanning, failed, unscanned, findings bool
	for _, child := range children {
		switch child.Status {
		case "pending", "running":
			scanning = true
		case "failed":
			failed = true
		case "done":
			for severity, n := range severityCounts(child.summary) {
				counts[severity] += n
				findings = findings || n > 0
			}
		default:
			unscanned = true
		}
	}
	switch {
	case scanning:
		status = "pending"
	case failed:
		status = "failed"
	case len(children) == 0 || (unscanned && !findings):
		return "", ""
	default:
		status = "done"
	}
	encoded, _ := json.Marshal(counts)
	return status, string(encoded)
}
