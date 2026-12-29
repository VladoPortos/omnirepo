import type { Severity, Vulnerability } from '@/api/types';

export const severities: readonly Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];

// Trivy can supply vendor-specific severities. Keep them in the same bucket
// as the server's severity summary instead of making them impossible to select.
export function severityOf(value: string): Severity {
  const severity = value.toUpperCase() as Severity;
  return severities.includes(severity) ? severity : 'UNKNOWN';
}

export function parseScanSummary(raw?: string) {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    const counts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
    if (!data || !Object.keys(data).length) return null;
    for (const [key, count] of Object.entries(data)) {
      if (!Object.hasOwn(counts, key) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
        return null;
      }
      counts[key as keyof typeof counts] = count;
    }
    return counts;
  } catch {
    return null;
  }
}

export function advisoryURL(id: string) {
  if (/^CVE-\d{4}-\d{4,}$/i.test(id)) return `https://nvd.nist.gov/vuln/detail/${id}`;
  if (/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i.test(id)) return `https://github.com/advisories/${id}`;
  // Configuration checks, secret rules and vendor IDs have no NVD record.
  return null;
}

export function summarizeFindings(rows: Vulnerability[]) {
  const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
  const packages = new Map<string, number>();
  let fixable = 0;
  for (const row of rows) {
    counts[severityOf(row.severity)]++;
    if (row.package_name) packages.set(row.package_name, (packages.get(row.package_name) ?? 0) + 1);
    if (row.fixed_version.trim()) fixable++;
  }
  const topPackages = Array.from(packages).sort((a, b) => b[1] - a[1]).slice(0, 8);
  // Order the complete report once, before filtering or paging. Never
  // mutate the shared query cache.
  const ordered = [...rows].sort((a, b) =>
    severities.indexOf(severityOf(a.severity)) - severities.indexOf(severityOf(b.severity))
    || Number(!!b.fixed_version.trim()) - Number(!!a.fixed_version.trim()),
  );
  return { counts, topPackages, fixable, ordered };
}

export function filterFindings(rows: Vulnerability[], params: URLSearchParams) {
  const cve = params.get('cve');
  const pkg = params.get('package');
  const q = params.get('q')?.trim().toLowerCase();
  const selected = params.getAll('severity').filter((s) => severities.includes(s as Severity));
  const fixable = params.get('fix') === '1';
  return rows.filter((row) => {
    if (cve && row.cve_id !== cve) return false;
    if (pkg && row.package_name !== pkg) return false;
    if (selected.length && !selected.includes(severityOf(row.severity))) return false;
    if (fixable && !row.fixed_version.trim()) return false;
    return !q || [row.cve_id, row.package_name, row.title, row.package_version, row.fixed_version]
      .some((value) => value.toLowerCase().includes(q));
  });
}
