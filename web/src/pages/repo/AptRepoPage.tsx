/**
 * APT/Debian repository detail page.
 * Sortable table with Name, Version, Arch, Suite, Component, Size, Upload Date, Scan Status.
 * Filter dropdowns for suite and component.
 */

import { useState, useMemo } from 'react';
import { useParams } from 'react-router-dom';
import { FirstScan } from '@/components/common/FirstScan';
import { Terminal, RefreshCw, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { DataTable, type ColumnDef, type SortState } from '@/components/common/DataTable';
import { ContentScanBadge } from '@/components/common/ContentScanBadge';
import { InlineSearch } from '@/components/common/InlineSearch';
import { PackagePublishGuide } from '@/components/common/PackagePublishGuide';
import { FilterChips } from '@/components/common/FilterChips';
import { EmptyState } from '@/components/common/EmptyState';
import { SnippetList } from '@/components/common/SnippetList';
import {
  ArtifactDetail,
  ArtifactDigest,
} from '@/components/common/ArtifactDetail';
import { RepoContentList } from '@/components/common/RepoContentList';
import { RepoPageLayout } from './RepoPageLayout';
import { formatBytes, formatDate } from '@/lib/format';
import { envelopeFromError, type ApiErrorEnvelope, ApiError } from '@/api/client';
import {
  useRepoContentLoadMore,
  useRescanArtifact,
  useDeleteDebPackage,
} from '@/api/queries';
import { useRoleFor } from '@/hooks/useAuth';
import { ErrorEnvelopeRenderer } from '@/components/common/ErrorEnvelope';
import { SyncNowButton } from '@/components/SyncNowButton';
import { formatFilterSummary } from '@/lib/filter-summary';
import type { Repo } from '@/api/types';

interface DebPackage {
  id: number;
  name: string;
  version: string;
  arch: string;
  suite: string;
  component: string;
  size: number;
  scan_severity: string;
  uploaded_at: string;
  filename: string;
  digest: string;
  section: string;
  maintainer: string;
  depends: string;
  storage_pool_path: string;
  scan_status: string;
  severity_counts: Record<string, number>;
  latest_scan_id?: number;
}

interface AptRepoPageProps {
  repo: Repo;
}

export function AptRepoPage({ repo }: AptRepoPageProps) {
  const { name: projectName } = useParams<{ name: string }>();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortState>({ column: 'name', direction: 'asc' });
  const [suiteFilter, setSuiteFilter] = useState<string[]>([]);
  const [componentFilter, setComponentFilter] = useState<string[]>([]);
  const [expandedID, setExpandedID] = useState<number | null>(null);
  // Row-delete confirm state.
  const [pkgPendingDelete, setPkgPendingDelete] = useState<DebPackage | null>(null);
  const [deleteError, setDeleteError] = useState<ApiErrorEnvelope | null>(null);
  const deletePkgMut = useDeleteDebPackage(projectName ?? '', repo.name);

  const isMaintainer = useRoleFor(projectName ?? '') === 'maintainer';
  const hostname = window.location.host;

  const content = useRepoContentLoadMore(projectName ?? '', 'deb', repo.name);
  const contentRows = content.items;
  const rescanRow = useRescanArtifact(projectName ?? '', 'deb', repo.name);
  const [rescanningID, setRescanningID] = useState<number | null>(null);
  const handleRescanRow = async (id: number) => {
    if (!id) return;
    setRescanningID(id);
    try {
      await rescanRow.mutateAsync(String(id));
      toast.success('Scan queued.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        toast.error('Trivy database is not installed. See /admin/trivy.');
      } else if (err instanceof ApiError) {
        toast.error(err.detail || 'Rescan failed.');
      } else {
        toast.error('Rescan failed.');
      }
    } finally {
      setRescanningID(null);
    }
  };
  const packages: DebPackage[] = useMemo(
    () =>
      contentRows.map((row) => {
        const e = (row.extra ?? {}) as Record<string, unknown>;
        const counts = (e.severity_counts ?? {}) as Record<string, number>;
        return {
          id: row.id ?? 0,
          name: row.name,
          version: row.version ?? '',
          arch: String(e.architecture ?? ''),
          suite: String(e.suite ?? ''),
          component: String(e.component ?? ''),
          size: row.size_bytes,
          scan_severity: row.scan_severity ?? '',
          uploaded_at: row.uploaded_at,
          filename: String(e.filename ?? ''),
          digest: String(e.digest ?? ''),
          section: String(e.section ?? ''),
          maintainer: String(e.maintainer ?? ''),
          depends: String(e.depends ?? ''),
          storage_pool_path: String(e.storage_pool_path ?? ''),
          scan_status: String(e.scan_status ?? ''),
          severity_counts: counts,
          latest_scan_id: row.latest_scan_id,
        };
      }),
    [contentRows],
  );

  // Derive available suites and components from packages
  const suiteOptions = useMemo(
    () => [...new Set(packages.map((p) => p.suite))].sort().map((s) => ({ label: s, value: s })),
    [packages],
  );
  const componentOptions = useMemo(
    () => [...new Set(packages.map((p) => p.component))].sort().map((c) => ({ label: c, value: c })),
    [packages],
  );

  const filtered = useMemo(() => {
    let result = packages;
    if (suiteFilter.length > 0) result = result.filter((p) => suiteFilter.includes(p.suite));
    if (componentFilter.length > 0) result = result.filter((p) => componentFilter.includes(p.component));
    if (filter) {
      const q = filter.toLowerCase();
      result = result.filter((p) => p.name.toLowerCase().includes(q));
    }
    return result;
  }, [packages, filter, suiteFilter, componentFilter]);

  const columns: ColumnDef<DebPackage>[] = [
    {
      id: 'name',
      name: 'Name',
      sortable: true,
      render: (row) => (
        <button
          className="text-sm font-semibold text-primary hover:underline"
          onClick={() =>
            setExpandedID(expandedID === row.id ? null : row.id)
          }
        >
          {row.name}
        </button>
      ),
    },
    { id: 'version', name: 'Version', sortable: true, accessor: (row) => row.version },
    { id: 'arch', name: 'Arch', sortable: true, accessor: (row) => row.arch },
    {
      id: 'suite',
      name: 'Suite',
      sortable: true,
      render: (row) => <Badge variant="outline" className="text-xs">{row.suite}</Badge>,
    },
    {
      id: 'component',
      name: 'Component',
      sortable: true,
      render: (row) => <Badge variant="outline" className="text-xs">{row.component}</Badge>,
    },
    { id: 'size', name: 'Size', sortable: true, accessor: (row) => formatBytes(row.size) },
    { id: 'uploaded_at', name: 'Upload Date', sortable: true, accessor: (row) => formatDate(row.uploaded_at) },
    {
      id: 'scan',
      name: 'Scan Status',
      render: (row) => <ContentScanBadge severity={row.scan_severity} />,
    },
  ];
  if (isMaintainer) {
    columns.push({
      id: 'scan_action',
      name: '',
      className: 'w-28 text-right',
      render: (row) => {
        const busy = rescanningID === row.id || row.scan_severity === 'scanning';
        return (
          <Button
            variant="outline"
            size="sm"
            title="Queue a fresh Trivy scan for this package"
            onClick={() => handleRescanRow(row.id)}
            disabled={busy || !row.id}
          >
            {busy ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="mr-1.5 size-3.5" />
            )}
            {busy ? 'Rescanning…' : 'Rescan'}
          </Button>
        );
      },
    });
  }

  return (
    <RepoPageLayout repo={repo}>
      <div className="space-y-4">
        {/* Mirror Sync Now affordance — visible only on is_mirror=true repos,
            reads upstream config from the repo row. */}
        {isMaintainer && repo.is_mirror && (
          <SyncNowButton
            projectName={projectName ?? ''}
            repoType="deb"
            repoName={repo.name}
            upstreamUrl={repo.mirror_upstream_url}
            filterSummary={formatFilterSummary(repo.mirror_filter_json, 'deb')}
          />
        )}

        {isMaintainer && !repo.is_mirror && !content.isLoading && (
          <PackagePublishGuide projectName={projectName ?? ''} repoName={repo.name} type="deb" defaultOpen={contentRows.length === 0} />
        )}

        {/* Suite/Component filters */}
        <div className="flex flex-wrap gap-4">
          {suiteOptions.length > 0 && (
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Suite</Label>
              <FilterChips
                options={suiteOptions}
                selected={suiteFilter}
                onChange={setSuiteFilter}
              />
            </div>
          )}
          {componentOptions.length > 0 && (
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Component</Label>
              <FilterChips
                options={componentOptions}
                selected={componentFilter}
                onChange={setComponentFilter}
              />
            </div>
          )}
        </div>

        {/* Name filter */}
        <InlineSearch
          value={filter}
          onChange={setFilter}
          placeholder="Filter by package name..."
          className="max-w-sm"
        />

        {contentRows.length > 0 && <FirstScan projectName={projectName ?? ''} repo={repo} />}

        <RepoContentList content={content} unit="packages">
          {packages.length === 0 ? (
            isMaintainer ? (
              <EmptyState
                icon={Terminal}
                title={
                  repo.is_mirror ? 'Mirror not yet synced' : 'No artifacts yet'
                }
                description={
                  repo.is_mirror
                    ? 'Click Sync now to pull from upstream, then use the snippet below to install from this mirror.'
                    : 'Use the publish instructions above to add your first artifact.'
                }
              >
                <SnippetList
                  repoType="deb"
                  projectName={projectName ?? ''}
                  repoName={repo.name}
                  hostname={hostname}
                  hidePush
                  className="w-full max-w-2xl"
                />
              </EmptyState>
            ) : (
              <EmptyState
                icon={Terminal}
                title="No artifacts yet"
                description={
                  repo.is_mirror
                    ? 'Ask a maintainer to sync this mirror from upstream.'
                    : 'Ask a maintainer to upload an artifact.'
                }
              />
            )
          ) : (
            <DataTable
              columns={columns}
              data={filtered}
              emptyMessage="No loaded packages match the filter."
              sort={sort}
              onSort={(col, dir) => setSort({ column: col, direction: dir })}
              stickyFirstColumn
              isRowExpanded={(row) => expandedID === row.id}
              renderExpanded={(row) => (
                <ArtifactDetail
                  title={`${row.name} ${row.version} (${row.arch})`}
                  subtitle={row.suite ? `${row.suite}/${row.component}` : undefined}
                  sizeBytes={row.size}
                  uploadedAt={row.uploaded_at}
                  fields={[
                    { label: 'Filename', value: row.filename },
                    { label: 'Pool path', value: row.storage_pool_path },
                    { label: 'Arch', value: row.arch },
                    ...(row.section
                      ? [{ label: 'Section', value: row.section }]
                      : []),
                    ...(row.maintainer
                      ? [{ label: 'Maintainer', value: row.maintainer }]
                      : []),
                    ...(row.depends
                      ? [
                          {
                            label: 'Depends',
                            value: (
                              <span className="font-mono text-xs">
                                {row.depends}
                              </span>
                            ),
                          },
                        ]
                      : []),
                    {
                      label: 'Digest',
                      value: <ArtifactDigest value={row.digest} />,
                    },
                  ]}
                  severity={{
                    status: row.scan_status,
                    counts: row.severity_counts,
                  }}
                  scanReportURL={
                    row.latest_scan_id
                      ? `/projects/${encodeURIComponent(projectName ?? '')}/${encodeURIComponent(repo.type)}/${encodeURIComponent(repo.name)}/scans/${row.latest_scan_id}`
                      : undefined
                  }
                  downloadURL={
                    row.storage_pool_path
                      ? `/${encodeURIComponent(projectName ?? '')}/deb/${encodeURIComponent(repo.name)}/${row.storage_pool_path}`
                      : undefined
                  }
                  downloadLabel="Download .deb"
                  onDelete={
                    isMaintainer && row.storage_pool_path
                      ? () => {
                          setDeleteError(null);
                          setPkgPendingDelete(row);
                        }
                      : undefined
                  }
                  deleteLabel="Delete .deb"
                  deletePending={
                    deletePkgMut.isPending &&
                    pkgPendingDelete?.id === row.id
                  }
                />
              )}
            />
          )}
        </RepoContentList>
      </div>

      {/* Delete-package confirm (wired to
          DELETE /api/v1/projects/{name}/repos/deb/{repo}/pool/*). */}
      <Dialog
        open={!!pkgPendingDelete}
        onOpenChange={(open) => {
          if (!open) {
            setPkgPendingDelete(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete package?</DialogTitle>
            <DialogDescription>
              This moves{' '}
              <code className="rounded bg-muted px-1 text-xs">
                {pkgPendingDelete?.filename}
              </code>{' '}
              to the trash and regenerates Packages/Release. Restore from
              Admin → Trash within the retention window.
            </DialogDescription>
          </DialogHeader>
          {deleteError && (
            <div className="py-2">
              <ErrorEnvelopeRenderer envelope={deleteError} mode="inline" />
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setPkgPendingDelete(null)}
              disabled={deletePkgMut.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={async () => {
                if (!pkgPendingDelete) return;
                setDeleteError(null);
                try {
                  await deletePkgMut.mutateAsync(pkgPendingDelete.storage_pool_path);
                  toast.success(`Deleted ${pkgPendingDelete.filename}`);
                  setPkgPendingDelete(null);
                  if (expandedID === pkgPendingDelete.id) {
                    setExpandedID(null);
                  }
                } catch (err) {
                  setDeleteError(envelopeFromError(err, 'Delete failed.'));
                }
              }}
              disabled={deletePkgMut.isPending}
            >
              {deletePkgMut.isPending ? 'Deleting…' : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </RepoPageLayout>
  );
}
