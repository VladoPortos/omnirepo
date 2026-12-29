import type { DashboardVulnRow } from '@/api/types';

export function findingURL(row: DashboardVulnRow) {
  const path = [row.project, row.repo_type, row.repo].map(encodeURIComponent).join('/');
  const filters = new URLSearchParams({ cve: row.cve_id, package: row.package });
  return `/projects/${path}/scans/${row.scan_id}?${filters}`;
}
