/**
 * RPM repository detail page.
 * Sortable table with Name, Version, Release, Arch, Size, Upload Date, Scan Status.
 */

import { useState, useMemo } from 'react';
import { useParams } from 'react-router-dom';
import { FirstScan } from '@/components/common/FirstScan';
import { Terminal, RefreshCw, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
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
import {
  ArtifactDetail,
  ArtifactDigest,
} from '@/components/common/ArtifactDetail';
import { InlineSearch } from '@/components/common/InlineSearch';
import { PackagePublishGuide } from '@/components/common/PackagePublishGuide';
import { EmptyState } from '@/components/common/EmptyState';
import { SnippetList } from '@/components/common/SnippetList';
import { RepoContentList } from '@/components/common/RepoContentList';
import { RepoPageLayout } from './RepoPageLayout';
import { formatBytes, formatDate } from '@/lib/format';
import { envelopeFromError, type ApiErrorEnvelope, ApiError } from '@/api/client';
import {
  useRepoContentLoadMore,
  useRescanArtifact,
  useDeleteRpmPackage,
} from '@/api/queries';
import { useRoleFor } from '@/hooks/useAuth';
import { ErrorEnvelopeRenderer } from '@/components/common/ErrorEnvelope';
import { SyncNowButton } from '@/components/SyncNowButton';
import { formatFilterSummary } from '@/lib/filter-summary';
import type { Repo } from '@/api/types';

interface RpmPackage {
  id: number;
  name: string;
  version: string;
  release: string;
  arch: string;
  size: number;
  scan_severity: string;
  uploaded_at: string;
  filename: string;
  digest: string;
  summary: string;
  license: string;
  scan_status: string;
  severity_counts: Record<string, number>;
  latest_scan_id?: number;
}

interface RpmRepoPageProps {
  repo: Repo;
}

export function RpmRepoPage({ repo }: RpmRepoPageProps) {
  const { name: projectName } = useParams<{ name: string }>();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortState>({ column: 'name', direction: 'asc' });
  const [selectedPkg, setSelectedPkg] = useState<RpmPackage | null>(null);
  // Row-delete: same confirm-dialog pattern as DockerRepoPage.
  const [pkgPendingDelete, setPkgPendingDelete] = useState<RpmPackage | null>(null);
  const [deleteError, setDeleteError] = useState<ApiErrorEnvelope | null>(null);
  const deletePkgMut = useDeleteRpmPackage(projectName ?? '', repo.name);

  const isMaintainer = useRoleFor(projectName ?? '') === 'maintainer';
  const hostname = window.location.host;

  const content = useRepoContentLoadMore(projectName ?? '', 'rpm', repo.name);
  const contentRows = content.items;
  // Per-row rescan for the content table. Tracks which row is in-flight
  // so we can show a spinner on just that button and disable only it —
  // mass-disabling the whole column while one RPM rescans would be
  // annoying on repos with many packages.
  const rescanRow = useRescanArtifact(projectName ?? '', 'rpm', repo.name);
  const [rescanningID, setRescanningID] = useState<number | null>(null);
  const handleRescanRow = async (id: number) => {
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
  const packages: RpmPackage[] = useMemo(
    () =>
      contentRows.map((row) => {
        const e = (row.extra ?? {}) as Record<string, unknown>;
        const counts = (e.severity_counts ?? {}) as Record<string, number>;
        return {
          id: row.id ?? 0,
          name: row.name,
          version: row.version ?? '',
          release: String(e.release ?? ''),
          arch: String(e.arch ?? ''),
          size: row.size_bytes,
          scan_severity: row.scan_severity ?? '',
          uploaded_at: row.uploaded_at,
          filename: String(e.filename ?? ''),
          digest: String(e.digest ?? ''),
          summary: String(e.summary ?? ''),
          license: String(e.license ?? ''),
          scan_status: String(e.scan_status ?? ''),
          severity_counts: counts,
          latest_scan_id: row.latest_scan_id,
        };
      }),
    [contentRows],
  );

  const filtered = useMemo(() => {
    if (!filter) return packages;
    const q = filter.toLowerCase();
    return packages.filter((p) => p.name.toLowerCase().includes(q));
  }, [packages, filter]);

  const columns: ColumnDef<RpmPackage>[] = [
    {
      id: 'name',
      name: 'Name',
      sortable: true,
      render: (row) => (
        <button
          className="text-sm font-medium text-primary hover:underline"
          onClick={() => setSelectedPkg(selectedPkg?.id === row.id ? null : row)}
        >
          {row.name}
        </button>
      ),
    },
    { id: 'version', name: 'Version', sortable: true, accessor: (row) => row.version },
    { id: 'release', name: 'Release', sortable: true, accessor: (row) => row.release },
    { id: 'arch', name: 'Arch', sortable: true, accessor: (row) => row.arch },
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
        {/* Mirror Sync Now affordance. */}
        {isMaintainer && repo.is_mirror && (
          <SyncNowButton
            projectName={projectName ?? ''}
            repoType="rpm"
            repoName={repo.name}
            upstreamUrl={repo.mirror_upstream_url}
            filterSummary={formatFilterSummary(repo.mirror_filter_json, 'rpm')}
          />
        )}

        {isMaintainer && !repo.is_mirror && !content.isLoading && (
          <PackagePublishGuide projectName={projectName ?? ''} repoName={repo.name} type="rpm" defaultOpen={contentRows.length === 0} />
        )}

        {/* Filter */}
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
                  repoType="rpm"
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
              // Inline accordion — clicking the Name column toggles
              // selectedPkg, and the detail panel now renders as a
              // full-width row directly below the click target rather than
              // floating at the bottom of the list.
              isRowExpanded={(row) => selectedPkg?.id === row.id}
              renderExpanded={(row) => (
                <ArtifactDetail
                  title={`${row.name}-${row.version}-${row.release}.${row.arch}`}
                  subtitle={row.summary || undefined}
                  sizeBytes={row.size}
                  uploadedAt={row.uploaded_at}
                  fields={[
                    { label: 'Filename', value: row.filename },
                    { label: 'Arch', value: row.arch },
                    {
                      label: 'Digest',
                      value: <ArtifactDigest value={row.digest} />,
                    },
                    ...(row.license
                      ? [{ label: 'License', value: row.license }]
                      : []),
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
                    row.filename
                      ? `/${encodeURIComponent(projectName ?? '')}/rpm/${encodeURIComponent(repo.name)}/packages/${encodeURIComponent(row.filename)}`
                      : undefined
                  }
                  downloadLabel="Download RPM"
                  onDelete={
                    isMaintainer && row.filename
                      ? () => {
                          setDeleteError(null);
                          setPkgPendingDelete(row);
                        }
                      : undefined
                  }
                  deleteLabel="Delete RPM"
                  deletePending={
                    deletePkgMut.isPending &&
                    pkgPendingDelete?.filename === row.filename
                  }
                />
              )}
            />
          )}
        </RepoContentList>
      </div>

      {/* Delete-package confirm (wired to
          DELETE /api/v1/projects/{name}/repos/rpm/{repo}/packages/{filename}). */}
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
              to the trash and regenerates repodata. The file can be restored
              from Admin → Trash within the retention window.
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
                  await deletePkgMut.mutateAsync(pkgPendingDelete.filename);
                  toast.success(`Deleted ${pkgPendingDelete.filename}`);
                  setPkgPendingDelete(null);
                  if (selectedPkg?.id === pkgPendingDelete.id) {
                    setSelectedPkg(null);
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
