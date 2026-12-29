import { Fragment, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ChevronDown, ChevronRight, Clock, Download, ExternalLink, Search, ShieldAlert } from 'lucide-react';
import { ApiError, envelopeFromError } from '@/api/client';
import { useScan, useScanVulnerabilities, sbomDownloadURL } from '@/api/queries';
import type { Vulnerability } from '@/api/types';
import { Button, buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { CopyButton } from '@/components/common/CopyButton';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorEnvelopeRenderer } from '@/components/common/ErrorEnvelope';
import { SeverityBadge } from '@/components/common/SeverityBadge';
import { SkeletonCard } from '@/components/common/SkeletonCard';
import { formatDate } from '@/lib/format';
import {
  advisoryURL,
  filterFindings,
  parseScanSummary,
  severities,
  severityOf,
  summarizeFindings,
} from '@/lib/scan-report';

export function ScanReportPage() {
  const { name = '', type = '', repo = '', id = '' } = useParams();
  const repoHref = `/projects/${[name, type, repo].map(encodeURIComponent).join('/')}?tab=scan`;
  const scanID = /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : null;
  const scanQ = useScan(scanID);
  const scan = scanQ.data;
  // A queued scan can return an empty array before the worker commits its
  // findings. Never let that response enter the finished report's cache.
  const findings = useScanVulnerabilities(scan?.status === 'done' ? scan.id : null);

  if (scanQ.isLoading) return <SkeletonCard />;
  if (!scanID || (scanQ.error instanceof ApiError && scanQ.error.status === 404)) {
    return (
      <EmptyState
        icon={ShieldAlert}
        title="Scan not found"
        description="This scan may have been removed from the repository’s history."
        primaryCTA={{ label: 'Back to repo', to: repoHref }}
      />
    );
  }
  if (scanQ.isError || !scan) {
    return (
      <ErrorEnvelopeRenderer
        mode="page"
        envelope={envelopeFromError(scanQ.error, 'Unable to load scan.')}
        onRetry={() => void scanQ.refetch()}
      />
    );
  }

  const summary = parseScanSummary(scan.severity_summary_json);
  const expected = summary && Object.values(summary).reduce((sum, count) => sum + count, 0);
  const timestamp = scan.finished_at || scan.started_at || scan.created_at;
  const stage = scan.finished_at ? 'Finished' : scan.started_at ? 'Started' : 'Queued';

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link to={repoHref} className={buttonVariants({ variant: "ghost", size: "sm" })}>
          <ArrowLeft aria-hidden="true" />
          Back to repo
        </Link>
        {scan.status === 'done' && scan.sbom_path && (
          <a className={buttonVariants({ variant: "outline", size: "sm" })} href={sbomDownloadURL(scan.id)}>
            <Download aria-hidden="true" />
            Download SBOM
          </a>
        )}
      </div>
      <header className="space-y-1">
        <h1 className="text-balance text-2xl font-semibold">Scan report</h1>
        <div className="flex min-w-0 items-center gap-2">
          <code className="truncate text-sm" title={scan.artifact_id}>{scan.artifact_id}</code>
          <CopyButton text={scan.artifact_id} aria-label="Copy artifact ID" />
        </div>
        <p className="wrap-anywhere text-sm text-muted-foreground">
          {scan.artifact_kind} · {stage} {formatDate(timestamp)}
          {scan.trivy_db_version && <> · Trivy DB <code>{scan.trivy_db_version}</code></>}
        </p>
      </header>

      {scan.status === 'failed' ? (
        <EmptyState
          icon={ShieldAlert}
          title="Scan failed"
          description={<p className="wrap-anywhere whitespace-pre-wrap text-pretty">{scan.last_error || 'No report was produced.'}</p>}
          primaryCTA={{ label: 'View repository', to: repoHref }}
        />
      ) : scan.status !== 'done' ? (
        <EmptyState
          icon={Clock}
          title={scan.status === 'pending' ? 'Scan queued' : 'Scan in progress'}
          description="Findings will be available when the scan finishes."
          primaryCTA={{ label: 'Check status', onClick: () => void scanQ.refetch(), disabled: scanQ.isFetching }}
        />
      ) : findings.isError ? (
        <div className="space-y-2">
          <h2 className="text-lg font-semibold">Unable to load findings</h2>
          <ErrorEnvelopeRenderer
            envelope={envelopeFromError(findings.error, 'The complete report could not be loaded.')}
            onRetry={() => void findings.refetch()}
          />
        </div>
      ) : !findings.data ? (
        <SkeletonCard />
      ) : findings.data.length === 0 && expected !== 0 ? (
        <EmptyState
          icon={ShieldAlert}
          title="Incomplete report"
          description="The report is empty, but the scan summary does not confirm zero findings."
          primaryCTA={{ label: 'Retry', onClick: () => { void scanQ.refetch(); void findings.refetch(); } }}
        />
      ) : findings.data.length === 0 ? (
        <EmptyState title="No findings reported" primaryCTA={{ label: 'View repository', to: repoHref }} />
      ) : (
        <>
          {expected !== null && expected !== findings.data.length && (
            <p role="alert" className="text-sm text-status-warning-foreground">
              The scan summary reports {expected.toLocaleString()} findings. The list below contains {findings.data.length.toLocaleString()}.
            </p>
          )}
          <Findings rows={findings.data} />
        </>
      )}
    </div>
  );
}

function Findings({ rows }: { rows: Vulnerability[] }) {
  const [params, setParams] = useSearchParams();
  const { counts, topPackages, fixable, ordered } = useMemo(() => summarizeFindings(rows), [rows]);
  const filtered = useMemo(() => filterFindings(ordered, params), [ordered, params]);
  const cve = params.get('cve');
  const pkg = params.get('package');
  const severity = params.getAll('severity');
  const query = params.get('q') ?? '';
  const onlyFixes = params.get('fix') === '1';
  const hasFilters = cve || pkg || severity.length > 0 || query || onlyFixes;

  function setFilter(key: string, values: string[]) {
    const next = new URLSearchParams(params);
    next.delete(key);
    for (const value of values) if (value) next.append(key, value);
    setParams(next, { replace: true });
  }

  return (
    <section className="space-y-3" aria-label="Scan findings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold tabular-nums" aria-live="polite">
          {hasFilters && `${filtered.length.toLocaleString()} of `}
          {rows.length.toLocaleString()} {rows.length === 1 ? 'finding' : 'findings'}
        </h2>
        {hasFilters && (
          <Button variant="link" size="sm" onClick={() => setParams({}, { replace: true })}>Clear filters</Button>
        )}
      </div>
      {(cve || pkg) && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-md border bg-muted/40 px-3 py-2 text-sm wrap-anywhere">
          {cve && <span>Finding <code className="text-xs">{cve}</code></span>}
          {pkg && <span>Package <code className="text-xs">{pkg}</code></span>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full sm:max-w-sm">
          <Search aria-hidden="true" className="absolute top-2 left-2 size-4 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search findings"
            placeholder="Search ID, package, title or version"
            className="pl-8"
            value={query}
            onChange={(e) => setFilter('q', [e.target.value])}
          />
        </div>
        <Label>
          <Checkbox checked={onlyFixes} onCheckedChange={(checked) => setFilter('fix', checked ? ['1'] : [])} />
          Fix available
          <span aria-hidden="true" className="text-muted-foreground tabular-nums">({fixable.toLocaleString()})</span>
        </Label>
      </div>
      <ToggleGroup
        multiple
        aria-label="Filter by severity"
        variant="outline"
        spacing={1}
        size="sm"
        className="max-w-full flex-wrap gap-1"
        value={severity}
        onValueChange={(selected) => setFilter('severity', selected)}
      >
        {severities.map((level) => counts[level] > 0 && (
          <ToggleGroupItem key={level} value={level} className="text-xs tabular-nums aria-pressed:border-foreground">
            {level.charAt(0) + level.slice(1).toLowerCase()} ({counts[level].toLocaleString()})
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {topPackages.length > 1 && !cve && !pkg && (
        <Collapsible>
          <CollapsibleTrigger className="group flex items-center gap-1 rounded-sm text-sm font-semibold focus-visible:ring-2">
            <ChevronRight className="size-4 group-aria-expanded:rotate-90" aria-hidden="true" />
            Top affected packages
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="flex flex-wrap gap-2 pt-2">
              {topPackages.map(([name, count]) => (
                <Button
                  key={name}
                  size="sm"
                  variant="outline"
                  className="max-w-full"
                  onClick={() => setFilter('package', [name])}
                >
                  <code className="truncate text-xs">{name}</code>
                  <span className="text-xs text-muted-foreground tabular-nums">{count.toLocaleString()}</span>
                </Button>
              ))}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
      {filtered.length === 0 ? (
        <p role="status" className="rounded-lg border py-6 text-center text-sm text-muted-foreground">
          No findings match these filters.
        </p>
      ) : (
        <FindingTable key={params.toString()} rows={filtered} />
      )}
    </section>
  );
}

const PAGE_SIZE = 50;

function FindingTable({ rows }: { rows: Vulnerability[] }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [expanded, setExpanded] = useState<number | null>(null);
  return (
    <div className="rounded-lg border">
      <table className="block w-full table-fixed text-left text-sm lg:table">
        <caption className="sr-only">Findings with installed and fixed versions</caption>
        <thead className="hidden border-b bg-muted/40 lg:table-header-group">
          <tr>
            <th className="w-28 px-3 py-2 font-semibold">Severity</th>
            <th className="px-3 py-2 font-semibold">Finding</th>
            <th className="w-1/5 px-3 py-2 font-semibold">Package</th>
            <th className="w-1/6 px-3 py-2 font-semibold">Installed</th>
            <th className="w-1/6 px-3 py-2 font-semibold">Fixed in</th>
          </tr>
        </thead>
        <tbody className="block divide-y lg:table-row-group">
          {rows.slice(0, limit).map((v) => {
            const url = advisoryURL(v.cve_id);
            const open = expanded === v.id;
            return (
              <Fragment key={v.id}>
                <tr className="grid grid-cols-2 gap-2 p-3 align-top wrap-anywhere hover:bg-muted/20 lg:table-row">
                  <td className="col-span-2 lg:p-3">
                    <SeverityBadge severity={severityOf(v.severity)} />
                  </td>
                  <td className="col-span-2 lg:p-3">
                    <div className="flex items-start gap-2">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Details for ${v.cve_id} in ${v.package_name}`}
                        aria-expanded={open}
                        aria-controls={open ? `details-${v.id}` : undefined}
                        onClick={() => setExpanded(open ? null : v.id)}
                      >
                        {open ? <ChevronDown /> : <ChevronRight />}
                      </Button>
                      <div className="min-w-0">
                        {url ? (
                          <a
                            className="font-mono text-xs underline underline-offset-2"
                            target="_blank"
                            rel="noopener noreferrer"
                            href={url}
                          >
                            {v.cve_id} <ExternalLink aria-hidden="true" className="inline size-3" />
                          </a>
                        ) : <code className="text-xs">{v.cve_id || 'Unspecified ID'}</code>}
                        <p className="line-clamp-2 text-pretty text-sm">{v.title}</p>
                      </div>
                    </div>
                  </td>
                  <td className="col-span-2 font-mono text-xs lg:p-3">
                    <span className="mr-2 font-sans text-muted-foreground lg:hidden">Package</span>
                    {v.package_name || '—'}
                  </td>
                  <td className="font-mono text-xs tabular-nums lg:p-3">
                    <span className="block font-sans text-muted-foreground lg:hidden">Installed</span>
                    {v.package_version || '—'}
                  </td>
                  <td className="text-xs lg:p-3">
                    <span className="block text-muted-foreground lg:hidden">Fixed in</span>
                    {v.fixed_version.trim() ? (
                      <code className="text-status-healthy-foreground tabular-nums">{v.fixed_version}</code>
                    ) : (
                      <span className="text-muted-foreground">No fix listed</span>
                    )}
                  </td>
                </tr>
                {open && (
                  <tr className="block bg-muted/30 lg:table-row">
                    <td colSpan={5} id={`details-${v.id}`} className="block space-y-2 p-3 wrap-anywhere lg:table-cell">
                      <p className="font-semibold text-pretty">{v.title || v.cve_id}</p>
                      <p className="whitespace-pre-wrap text-pretty">{v.description || 'No description provided.'}</p>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {rows.length > limit && (
        <div className="flex justify-center border-t p-3">
          <Button variant="outline" size="sm" onClick={() => setLimit(limit + PAGE_SIZE)}>
            Show more ({(rows.length - limit).toLocaleString()} remaining)
          </Button>
        </div>
      )}
    </div>
  );
}
