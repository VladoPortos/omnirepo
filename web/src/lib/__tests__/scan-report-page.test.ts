import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import type { ScanStatus } from '@/api/types';
import { RepoScanResults } from '@/components/common/RepoScanResults';
import { ScanReportPage } from '@/pages/repo/ScanReportPage';

const api = vi.hoisted(() => ({ scan: vi.fn(), findings: vi.fn(), role: vi.fn(), history: vi.fn() }));
vi.mock('@/hooks/useAuth', () => ({ useRoleFor: api.role }));
vi.mock('@/api/queries', () => ({
  useScan: api.scan,
  useScanVulnerabilities: api.findings,
  useRepoScans: api.history,
  useRescanRepo: () => ({}),
  usePruneScans: () => ({}),
  sbomDownloadURL: (id: number) => `/api/v1/scans/${id}/sbom`,
}));
vi.mock('react-router-dom', async (original) => ({
  ...await original<typeof import('react-router-dom')>(),
  useParams: () => ({ name: 'team', type: 'docker', repo: 'app', id: '7' }),
}));

function renderReport() {
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ScanReportPage)));
}

function scan(status: ScanStatus, fields = {}) {
  api.scan.mockReturnValue({
    data: {
      id: 7, artifact_id: 'sha256:example', artifact_kind: 'docker',
      status, created_at: '2026-01-01T00:00:00Z', severity_summary_json: '{"critical":0}', ...fields,
    },
  });
}

describe('scan report states', () => {
  beforeEach(() => {
    api.findings.mockReturnValue({ data: [] });
  });

  it.each([
    ['pending', 'Scan queued'], ['running', 'Scan in progress'], ['failed', 'Scan failed'],
  ] as const)('does not fetch findings or claim a clean %s scan', (status, message) => {
    scan(status, { last_error: 'Test failure', sbom_path: '/sbom' });
    const html = renderReport();
    expect(api.findings).toHaveBeenLastCalledWith(null);
    expect(html).toContain(message);
    expect(html).not.toContain('No findings reported');
    expect(html).not.toContain('Download SBOM');
  });

  it('only offers a download for scans with an SBOM', () => {
    scan('done');
    const html = renderReport();
    expect(api.findings).toHaveBeenLastCalledWith(7);
    expect(html).toContain('No findings reported');
    expect(html).toContain('/projects/team/docker/app?tab=scan');
    expect(html).not.toContain('Download SBOM');
    scan('done', { sbom_path: '/data/sboms/7.json' });
    expect(renderReport()).toContain('href="/api/v1/scans/7/sbom"');
  });

  it('rejects an empty report that contradicts its summary', () => {
    scan('done', { severity_summary_json: '{"unknown":1}' });
    expect(renderReport()).toContain('Incomplete report');
  });

  it('distinguishes a missing scan from a failure to load findings', () => {
    api.scan.mockReturnValue({ isError: true, error: new ApiError(404, { code: 'not_found', message: 'Missing', class: 'validation' }) });
    api.findings.mockReturnValue({ isError: true, error: new Error('Try again') });
    expect(renderReport()).toContain('Scan not found');
    scan('done');
    expect(renderReport()).toContain('Unable to load findings');
  });
});

it('opens the newest day, keeps unknown findings visible and limits actions to maintainers', () => {
  api.history.mockReturnValue({
    data: [
      { id: 8, status: 'done', artifact_id: 'image', created_at: '2026-02-02', severity_summary_json: '{"unknown":1}' },
      { id: 7, status: 'done', artifact_id: 'index', created_at: '2026-02-02', severity_summary_json: '{"high":0}' },
      { id: 6, status: 'done', artifact_id: 'old', created_at: '2026-02-01' },
    ],
  });
  const history = () => renderToStaticMarkup(createElement(MemoryRouter, null,
    createElement(RepoScanResults, { projectName: 'team', repoType: 'docker', repoName: 'app' })));
  api.role.mockReturnValue('viewer');
  const html = history();
  expect(html).toContain('href="/projects/team/docker/app/scans/8"');
  expect(html).not.toContain('href="/projects/team/docker/app/scans/6"');
  expect(html).toContain('Unknown: 1');
  expect(html).not.toContain('Clean');
  expect(html).not.toContain('Rescan all');
  expect(html).not.toContain('Prune old scans');
  api.role.mockReturnValue('maintainer');
  expect(history()).toContain('Rescan all');
  expect(history()).toContain('Prune old scans');
});
