import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Repo } from '@/api/types';
import { AptRepoPage } from '@/pages/repo/AptRepoPage';
import { GoRepoPage } from '@/pages/repo/GoRepoPage';
import { HelmRepoPage } from '@/pages/repo/HelmRepoPage';
import { MavenRepoPage } from '@/pages/repo/MavenRepoPage';
import { NpmRepoPage } from '@/pages/repo/NpmRepoPage';
import { PypiRepoPage } from '@/pages/repo/PypiRepoPage';
import { RawRepoPage } from '@/pages/repo/RawRepoPage';
import { RpmRepoPage } from '@/pages/repo/RpmRepoPage';
import { RepoContentList } from './RepoContentList';

vi.mock('react-router-dom', async (original) => ({
  ...await original<typeof import('react-router-dom')>(),
  useParams: () => ({ name: 'team' }),
}));
vi.mock('@/pages/repo/RepoPageLayout', () => ({
  RepoPageLayout: ({ children }: { children: ReactNode }) => children,
}));

const pages = { deb: AptRepoPage, rpm: RpmRepoPage, helm: HelmRepoPage, pypi: PypiRepoPage,
  go: GoRepoPage, maven: MavenRepoPage, npm: NpmRepoPage, raw: RawRepoPage };
const item = { id: 1, name: 'example', version: '1.0', uploaded_at: '2026-01-01', size_bytes: 32 };

function renderRepo(type: keyof typeof pages, role: 'viewer' | 'maintainer', empty = false) {
  const client = new QueryClient();
  client.setQueryData(['me'], { project_roles: { team: role } });
  client.setQueryData(['repo-scans', 'team', type, 'release', '', 1, 0], []);
  const page = { items: empty ? [] : [item], total: empty ? 0 : 101, next_offset: empty ? null : 1 };
  if (type === 'raw') {
    client.setQueryData(['repo-content', 'team', type, 'release', 'all', 0], page);
  } else {
    client.setQueryData(['repo-content', 'team', type, 'release', 'load-more', 100], {
      pages: [page], pageParams: [0],
    });
  }
  const repo = { type, name: 'release', is_mirror: false } as Repo;
  return renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, null, createElement(pages[type], { repo }))));
}

describe('repository content', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: new URL('https://example.test') });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['deb', 'rpm', 'helm', 'pypi', 'go', 'maven', 'npm'] as const)(
    '%s shows how to load remaining records and hides write actions from viewers', (type) => {
      const html = renderRepo(type, 'viewer');
      expect(html).toContain('Loaded 1 of 101');
      expect(html).toContain('Load more');
      expect(html).not.toContain('>Rescan');
      expect(html).not.toContain('type="file"');
      expect(html).not.toContain('Publish a package');
      expect(html).not.toContain('title="Delete');
      expect(renderRepo(type, 'viewer', true)).toContain('Ask a maintainer');
    },
  );

  it.each(['deb', 'rpm', 'pypi'] as const)('shows first and per-row scans to %s maintainers', (type) => {
    const html = renderRepo(type, 'maintainer');
    expect(html).toContain('Run first scan');
    expect(html).toContain('Rescan');
    expect(html).not.toContain('Sync from URL');
  });

  it.each([
    ['deb', '/pool/e/example/example_1.0_amd64.deb'],
    ['rpm', '/packages/example-1.0-1.x86_64.rpm'],
    ['helm', '/charts/example-1.0.0.tgz'],
    ['pypi', '/legacy/'],
  ] as const)('uses the %s protocol upload path on an empty repository', (type, suffix) => {
    const html = renderRepo(type, 'maintainer', true);
    expect(html).toContain(`https://example.test/team/${type}/release${suffix}`);
    expect(html).not.toContain('type="file"');
    expect(html).not.toContain('Load more');
  });

  it('keeps the working RAW upload and rescan actions for maintainers only', () => {
    const viewer = renderRepo('raw', 'viewer');
    expect(viewer).not.toContain('type="file"');
    expect(viewer).not.toContain('Rescan');
    const maintainer = renderRepo('raw', 'maintainer');
    expect(maintainer).toContain('type="file"');
    expect(maintainer).toContain('Rescan');
  });
});

it('keeps loaded records on a later page error and distinguishes failures from empty content', () => {
  const content = {
    items: [], total: 0, hasMore: true, isLoading: false, isFetching: false,
    isFetchNextPageError: false, error: new Error('offline'), refetch: vi.fn(), loadMore: vi.fn(),
  };
  const render = (overrides = {}) => renderToStaticMarkup(createElement(RepoContentList, {
    content: { ...content, ...overrides }, children: 'Current list',
  }));
  expect(render()).not.toContain('Current list');
  expect(render()).toContain('Try again');
  expect(render({ isLoading: true })).toContain('aria-label="Loading"');
  const laterPage = render({ items: [item], total: 101, isFetchNextPageError: true });
  expect(laterPage).toContain('Current list');
  expect(laterPage).toContain('Unable to load more artifacts.');
  expect(laterPage).toContain('Try again');
});
