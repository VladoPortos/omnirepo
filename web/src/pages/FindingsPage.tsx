import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Search, ShieldCheck } from 'lucide-react';
import { api, envelopeFromError } from '@/api/client';
import type { DashboardVulnRow } from '@/api/types';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorEnvelopeRenderer } from '@/components/common/ErrorEnvelope';
import { SeverityBadge } from '@/components/common/SeverityBadge';
import { SkeletonCard } from '@/components/common/SkeletonCard';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { severities, severityOf } from '@/lib/scan-report';
import { findingURL } from '@/lib/finding-url';

type Page = { items: DashboardVulnRow[]; has_more: boolean };
const pageSize = 50;

export function FindingsPage() {
  const [params, setParams] = useSearchParams();
  const search = params.get('q') ?? '';
  const severity = params.get('severity') ?? '';
  const fixes = params.get('fix') === '1';
  const page = Math.max(1, Number.parseInt(params.get('page') ?? '', 10) || 1);
  const offset = (page - 1) * pageSize;
  const filtered = !!(search || severity || fixes);
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['dashboard', 'findings', search, severity, fixes, offset],
    queryFn: () => api.get<Page>('/dashboard/findings', {
      q: search, severity, fix: fixes ? '1' : '0', offset: String(offset),
    }),
  });
  function update(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.delete('page');
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: key !== 'page' });
  }

  return (
    <div className="min-w-0 space-y-5">
      <header className="space-y-1">
        <h1 className="text-balance text-2xl font-semibold">Findings</h1>
        <p className="text-pretty text-sm text-muted-foreground">
          Latest successful scan of each artifact, highest severity first. Select a finding to open its report.
        </p>
      </header>
      <div className="flex flex-wrap items-center gap-3">
        <form
          key={search}
          role="search"
          className="relative flex w-full max-w-md gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            update('q', String(new FormData(event.currentTarget).get('q') ?? '').trim());
          }}
        >
          <Search className="pointer-events-none absolute top-2 left-2 size-4 text-muted-foreground" aria-hidden="true" />
          <Input name="q" type="search" defaultValue={search} className="min-w-0 pl-8"
            aria-label="Search findings" placeholder="ID, package, repo or artifact" />
          <Button variant="outline" type="submit">Search</Button>
        </form>
        <Label>
          <Checkbox checked={fixes} onCheckedChange={(on) => update('fix', on ? '1' : '')} />
          Fix available
        </Label>
        {filtered && <Button size="sm" variant="link" onClick={() => setParams({})}>Clear filters</Button>}
      </div>
      <ToggleGroup
        variant="outline" spacing={1} size="sm" className="max-w-full flex-wrap gap-1"
        aria-label="Filter by severity" value={[severity || 'all']}
        onValueChange={(values) => update('severity', values[0] === 'all' ? '' : values[0] ?? '')}
      >
        <ToggleGroupItem value="all">All</ToggleGroupItem>
        {severities.map((s) => <ToggleGroupItem key={s} value={s.toLowerCase()}>{s[0]}{s.slice(1).toLowerCase()}</ToggleGroupItem>)}
      </ToggleGroup>
      {isError ? (
        <ErrorEnvelopeRenderer mode="inline" envelope={envelopeFromError(error, 'Unable to load findings.')}
          onRetry={() => void refetch()} />
      ) : isLoading || !data ? <SkeletonCard rows={5} /> : (
        <>
          {data.items.length ? (
            <ul className="divide-y overflow-hidden rounded-lg border bg-card">
              {data.items.map((row) => (
                <li key={row.id}>
                  <Link to={findingURL(row)}
                    className="grid items-center gap-2 px-4 py-3 text-sm hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:grid-cols-[6rem_1fr_1fr_1fr_auto]">
                    <div className="flex items-center justify-between">
                      <SeverityBadge severity={severityOf(row.severity)} />
                      <ChevronRight className="size-4 md:hidden" aria-hidden="true" />
                    </div>
                    <div className="min-w-0">
                      <p className="truncate font-mono font-semibold" title={row.cve_id}>{row.cve_id}</p>
                      <p className="truncate text-muted-foreground" title={row.package}>{row.package || 'Unspecified package'}</p>
                    </div>
                    <div className="min-w-0">
                      <p className="truncate">{row.project} / {row.repo}</p>
                      <p className="truncate font-mono text-xs text-muted-foreground" title={row.artifact_id}>{row.artifact_id}</p>
                    </div>
                    <div className="min-w-0 wrap-anywhere tabular-nums">
                      {row.package_version && <p className="text-muted-foreground">Installed {row.package_version}</p>}
                      {row.fixed_version.trim() ? <p className="font-semibold">Fixed in {row.fixed_version}</p>
                        : <p className="text-muted-foreground">No fix listed</p>}
                    </div>
                    <ChevronRight className="hidden size-4 text-muted-foreground md:block" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={ShieldCheck} title={filtered || page > 1 ? 'No matching findings' : 'No findings reported'}
              description={filtered || page > 1 ? 'Try another filter or return to all findings.' : 'Run a scan from a repository to check its artifacts.'}
              primaryCTA={filtered || page > 1 ? { label: 'Show all findings', onClick: () => setParams({}) }
                : { label: 'Browse projects', to: '/projects' }} />
          )}
          {(page > 1 || data.has_more) && (
            <nav aria-label="Findings pages" className="flex items-center justify-between gap-2">
              <Button variant="outline" disabled={page === 1} onClick={() => update('page', String(page - 1))}>Previous</Button>
              <span className="text-sm tabular-nums" aria-live="polite">Page {page}</span>
              <Button variant="outline" disabled={!data.has_more} onClick={() => update('page', String(page + 1))}>Next</Button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}
