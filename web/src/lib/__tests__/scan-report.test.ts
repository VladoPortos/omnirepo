import { describe, expect, it } from 'vitest';
import type { Vulnerability } from '@/api/types';
import { advisoryURL, filterFindings, parseScanSummary, summarizeFindings } from '../scan-report';

const finding: Vulnerability = {
  id: 1,
  scan_id: 7,
  cve_id: 'CVE-2026-1234',
  severity: 'CRITICAL',
  package_name: '@example/client+lib',
  package_version: '1.0.0',
  fixed_version: '1.2.0',
  title: 'Client update',
  description: '',
};
const rows: Vulnerability[] = [
  finding,
  { ...finding, id: 2, severity: 'LOW', package_name: '@example/client+lib-tools', fixed_version: '' },
  { ...finding, id: 3, severity: 'HIGH', cve_id: 'CVE-2026-12345', fixed_version: ' ' },
  { ...finding, id: 4, severity: 'UNKNOWN', cve_id: 'GHSA-abcd-efgh-1234', package_name: 'other' },
];

describe('scan drill-down', () => {
  it('requires both the exact advisory and exact package, including URL-encoded characters', () => {
    const params = new URLSearchParams('cve=CVE-2026-1234&package=%40example%2Fclient%2Blib');
    expect(filterFindings(rows, params)).toEqual([finding]);
    params.delete('package');
    expect(filterFindings(rows, params)).toEqual([finding, rows[1]]);
    params.set('package', 'missing');
    expect(filterFindings(rows, params)).toEqual([]);
  });

  it('intersects severity, fix and free-text filters across the entire report', () => {
    const params = new URLSearchParams('severity=UNKNOWN&severity=HIGH&fix=1&q=1.2.0');
    expect(filterFindings(rows, params)).toEqual([rows[3]]);
    expect(filterFindings(rows, new URLSearchParams('q=+CLIENT+update+'))).toEqual(rows);
    expect(filterFindings(rows, new URLSearchParams('fix=1'))).toEqual([finding, rows[3]]);
    expect(filterFindings(rows, new URLSearchParams())).toEqual(rows);
  });

  it('uses the fetched rows for counts, including unrecognized severity names', () => {
    const data = [...rows, { ...finding, id: 5, severity: 'OTHER' as Vulnerability['severity'] }];
    expect(summarizeFindings(data)).toMatchObject({
      counts: { CRITICAL: 1, HIGH: 1, MEDIUM: 0, LOW: 1, UNKNOWN: 2 },
      fixable: 3,
    });
    expect(summarizeFindings(data).topPackages[0]).toEqual([finding.package_name, 3]);
    expect(filterFindings(data, new URLSearchParams('severity=UNKNOWN'))).toHaveLength(2);
  });

  it('orders by severity, then available fixes, without reordering cached rows', () => {
    const data = [rows[1], rows[2], finding, { ...finding, severity: 'HIGH' as const, id: 8 }];
    const { ordered } = summarizeFindings(data);
    expect(ordered.map((row) => row.id)).toEqual([1, 8, 3, 2]);
    expect(data.map((row) => row.id)).toEqual([2, 3, 1, 8]);
  });

  it('routes CVEs and GHSA records to their advisory sites and keeps other IDs local', () => {
    expect(advisoryURL(finding.cve_id)).toBe('https://nvd.nist.gov/vuln/detail/CVE-2026-1234');
    expect(advisoryURL(rows[3].cve_id)).toBe('https://github.com/advisories/GHSA-abcd-efgh-1234');
    expect(advisoryURL('SECRET-key')).toBeNull();
    expect(advisoryURL('AVD-KSV-0001')).toBeNull();
    expect(advisoryURL('CVE-2026-1234/extra')).toBeNull();
  });
});

describe('scan summary', () => {
  it('distinguishes missing and invalid summaries from a zero count', () => {
    for (const raw of [undefined, '', '{', 'null', '{}', '{"high":"0"}', '{"critical":-1}', '{"other":1}']) {
      expect(parseScanSummary(raw)).toBeNull();
    }
    expect(parseScanSummary('{"unknown":2}')).toEqual({
      critical: 0, high: 0, medium: 0, low: 0, unknown: 2,
    });
    expect(parseScanSummary('{"high":0}')?.high).toBe(0);
  });
});
