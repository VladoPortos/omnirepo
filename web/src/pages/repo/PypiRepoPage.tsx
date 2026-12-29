/**
 * PyPI repository detail page.
 * Table grouped by normalized project name (expandable to see versions/files).
 * Columns: Name, Version, Size, Upload Date, Requires-Python, Scan Status.
 */

import { useState, useMemo } from 'react';
import { Link, useParams } from 'react-router-dom';
import { FirstScan } from '@/components/common/FirstScan';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, Package, Terminal, ShieldAlert, RefreshCw, Loader2, Trash2 } from 'lucide-react';
import { DataTable, type ColumnDef, type SortState } from '@/components/common/DataTable';
import { ContentScanBadge } from '@/components/common/ContentScanBadge';
import { Button } from '@/components/ui/button';
import { InlineSearch } from '@/components/common/InlineSearch';
import { PackagePublishGuide } from '@/components/common/PackagePublishGuide';
import { EmptyState } from '@/components/common/EmptyState';
import { SnippetList } from '@/components/common/SnippetList';
import { SeverityStrip } from '@/components/common/ArtifactDetail';
import { RepoContentList } from '@/components/common/RepoContentList';
import { RepoPageLayout } from './RepoPageLayout';
import { formatBytes, formatDate } from '@/lib/format';
import { envelopeFromError, type ApiErrorEnvelope, ApiError } from '@/api/client';
import {
  useRepoContentLoadMore,
  useRescanArtifact,
  useDeletePypiFile,
} from '@/api/queries';
import { useRoleFor } from '@/hooks/useAuth';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { ErrorEnvelopeRenderer } from '@/components/common/ErrorEnvelope';
import { SyncNowButton } from '@/components/SyncNowButton';
import { formatFilterSummary } from '@/lib/filter-summary';
import type { Repo } from '@/api/types';

interface PypiFile {
  id: number;
  project_name: string;
  normalized_name: string;
  version: string;
  filename: string;
  size: number;
  requires_python: string;
  scan_severity: string;
  scan_status: string;
  severity_counts: Record<string, number>;
  uploaded_at: string;
  latest_scan_id?: number;
}

/** Grouped view: one row per normalized project name. */
interface PypiProjectGroup {
  normalized_name: string;
  display_name: string;
  latest_version: string;
  file_count: number;
  total_size: number;
  requires_python: string;
  scan_severity: string;
  scan_status: string;
  severity_counts: Record<string, number>;
  uploaded_at: string;
  files: PypiFile[];
  latest_scan_id?: number;
}

interface PypiRepoPageProps {
  repo: Repo;
}

export function PypiRepoPage({ repo }: PypiRepoPageProps) {
  const { name: projectName } = useParams<{ name: string }>();
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortState>({ column: 'normalized_name', direction: 'asc' });
  const [expandedProject, setExpandedProject] = useState<string | null>(null);
  // Row-delete state — one confirm dialog per file.
  const [filePendingDelete, setFilePendingDelete] = useState<PypiFile | null>(null);
  const [deleteError, setDeleteError] = useState<ApiErrorEnvelope | null>(null);
  const deleteFileMut = useDeletePypiFile(projectName ?? '', repo.name);

  const isMaintainer = useRoleFor(projectName ?? '') === 'maintainer';
  const hostname = window.location.host;

  const content = useRepoContentLoadMore(projectName ?? '', 'pypi', repo.name);
  const contentRows = content.items;
  const rescanRow = useRescanArtifact(projectName ?? '', 'pypi', repo.name);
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
  const files: PypiFile[] = useMemo(
    () =>
      contentRows.map((row) => {
        const e = (row.extra ?? {}) as Record<string, unknown>;
        return {
          id: row.id ?? 0,
          project_name: row.name,
          normalized_name: row.name,
          version: row.version ?? '',
          filename: String(e.filename ?? ''),
          size: row.size_bytes,
          requires_python: String(e.requires_python ?? ''),
          scan_severity: row.scan_severity ?? '',
          scan_status: String(e.scan_status ?? ''),
          severity_counts:
            (e.severity_counts as Record<string, number>) ?? {},
          uploaded_at: row.uploaded_at,
          latest_scan_id: row.latest_scan_id,
        };
      }),
    [contentRows],
  );

  // Group files by normalized project name
  const groups = useMemo<PypiProjectGroup[]>(() => {
    const map = new Map<string, PypiFile[]>();
    for (const f of files) {
      const existing = map.get(f.normalized_name) ?? [];
      existing.push(f);
      map.set(f.normalized_name, existing);
    }
    return Array.from(map.entries()).map(([name, projectFiles]) => {
      const sorted = [...projectFiles].sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
      const latest = sorted[0];
      return {
        normalized_name: name,
        display_name: latest.project_name,
        latest_version: latest.version,
        file_count: projectFiles.length,
        total_size: projectFiles.reduce((sum, f) => sum + f.size, 0),
        requires_python: latest.requires_python,
        scan_severity: latest.scan_severity,
        scan_status: latest.scan_status,
        severity_counts: latest.severity_counts,
        uploaded_at: latest.uploaded_at,
        files: sorted,
        latest_scan_id: latest.latest_scan_id,
      };
    });
  }, [files]);

  const filtered = useMemo(() => {
    if (!filter) return groups;
    const q = filter.toLowerCase();
    return groups.filter((g) => g.normalized_name.includes(q) || g.display_name.toLowerCase().includes(q));
  }, [groups, filter]);

  const columns: ColumnDef<PypiProjectGroup>[] = [
    {
      id: 'normalized_name',
      name: 'Package',
      sortable: true,
      render: (row) => (
        <button
          className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
          onClick={() =>
            setExpandedProject(expandedProject === row.normalized_name ? null : row.normalized_name)
          }
        >
          {expandedProject === row.normalized_name ? (
            <ChevronDown className="size-3.5" />
          ) : (
            <ChevronRight className="size-3.5" />
          )}
          <Package className="size-3.5" />
          {row.display_name}
        </button>
      ),
    },
    {
      id: 'latest_version',
      name: 'Version',
      sortable: true,
      accessor: (row) => row.latest_version,
    },
    {
      id: 'total_size',
      name: 'Size',
      sortable: true,
      accessor: (row) => formatBytes(row.total_size),
    },
    {
      id: 'uploaded_at',
      name: 'Upload Date',
      sortable: true,
      accessor: (row) => formatDate(row.uploaded_at),
    },
    {
      id: 'requires_python',
      name: 'Requires-Python',
      accessor: (row) => row.requires_python || '-',
      className: 'font-mono text-xs',
    },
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
        const latest = row.files[0];
        const busy = rescanningID === latest.id || row.scan_severity === 'scanning';
        return (
          <Button
            variant="outline"
            size="sm"
            title="Rescan the latest loaded file"
            onClick={() => handleRescanRow(latest.id)}
            disabled={busy || !latest.id}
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
            repoType="pypi"
            repoName={repo.name}
            upstreamUrl={repo.mirror_upstream_url}
            filterSummary={formatFilterSummary(repo.mirror_filter_json, 'pypi')}
          />
        )}

        {isMaintainer && !repo.is_mirror && !content.isLoading && (
          <PackagePublishGuide projectName={projectName ?? ''} repoName={repo.name} type="pypi" defaultOpen={contentRows.length === 0} />
        )}

        {/* Filter */}
        <InlineSearch
          value={filter}
          onChange={setFilter}
          placeholder="Filter by package name..."
          className="max-w-sm"
        />

        {contentRows.length > 0 && <FirstScan projectName={projectName ?? ''} repo={repo} />}

        <RepoContentList content={content} unit="files">
          {files.length === 0 ? (
            isMaintainer ? (
              <EmptyState
                icon={Terminal}
                title="No artifacts yet"
                description={repo.is_mirror ? 'Select Sync now to import files from upstream.' : 'Use the publish instructions above to add your first artifact.'}
              >
                <SnippetList
                  repoType="pypi"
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
                description={repo.is_mirror ? 'Ask a maintainer to sync this mirror.' : 'Ask a maintainer to upload an artifact.'}
              />
            )
          ) : (
            <DataTable
              columns={columns}
              data={filtered}
              emptyMessage="No loaded files match the filter."
              sort={sort}
              onSort={(col, dir) => setSort({ column: col, direction: dir })}
              stickyFirstColumn
              // Inline accordion — file list renders directly under the
              // clicked project row instead of floating at the bottom.
              isRowExpanded={(row) => expandedProject === row.normalized_name}
              renderExpanded={(row) => (
                <div className="space-y-3">
                  <div>
                    <h4 className="font-semibold leading-tight">
                      {row.display_name}
                    </h4>
                    <p className="text-xs text-muted-foreground">
                      {row.file_count} file{row.file_count === 1 ? '' : 's'} ·
                      latest loaded {row.latest_version} ·
                      requires-python {row.requires_python || '—'}
                    </p>
                  </div>
                  <div className="space-y-1">
                    {row.files.map((f) => (
                      <div
                        key={f.id}
                        className="flex items-center justify-between rounded-md border bg-background px-3 py-1.5 text-xs"
                      >
                        <a
                          className="font-mono text-primary hover:underline"
                          // Backend only serves wheels/sdists at
                          // `/<project>/pypi/<repo>/packages/<filename>`.
                          // The simple/ tree holds the PEP 503 index pages,
                          // not artefacts; linking inside it 404s the SPA.
                          // Session cookie auths the request same-origin.
                          href={`/${encodeURIComponent(projectName ?? '')}/pypi/${encodeURIComponent(repo.name)}/packages/${encodeURIComponent(f.filename)}`}
                          download={f.filename}
                        >
                          {f.filename}
                        </a>
                        <div className="flex items-center gap-3">
                          <span>{f.version}</span>
                          <span className="text-muted-foreground">
                            {formatBytes(f.size)}
                          </span>
                          <span className="text-muted-foreground">
                            {formatDate(f.uploaded_at)}
                          </span>
                          {f.latest_scan_id && f.scan_status === 'done' && (
                            <Link
                              to={`/projects/${encodeURIComponent(projectName ?? '')}/${encodeURIComponent(repo.type)}/${encodeURIComponent(repo.name)}/scans/${f.latest_scan_id}`}
                              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                            >
                              <ShieldAlert className="size-3" />
                              Scan report
                            </Link>
                          )}
                          {isMaintainer && (
                            <button
                              type="button"
                              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                              title="Delete file"
                              onClick={() => {
                                setDeleteError(null);
                                setFilePendingDelete(f);
                              }}
                              disabled={
                                deleteFileMut.isPending &&
                                filePendingDelete?.id === f.id
                              }
                            >
                              <Trash2 className="size-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <SeverityStrip
                      status={row.scan_status}
                      counts={row.severity_counts}
                    />
                    {row.latest_scan_id && row.scan_status === 'done' && (
                      <Button
                        variant="outline"
                        size="sm"
                        nativeButton={false}
                        render={
                          <Link
                            to={`/projects/${encodeURIComponent(projectName ?? '')}/${encodeURIComponent(repo.type)}/${encodeURIComponent(repo.name)}/scans/${row.latest_scan_id}`}
                          />
                        }
                      >
                        <ShieldAlert className="mr-1.5 size-3.5" />
                        View full scan report
                      </Button>
                    )}
                  </div>
                </div>
              )}
            />
          )}
        </RepoContentList>
      </div>

      {/* Delete-file confirm (wired to
          DELETE /api/v1/projects/{name}/repos/pypi/{repo}/packages/{filename}). */}
      <Dialog
        open={!!filePendingDelete}
        onOpenChange={(open) => {
          if (!open) {
            setFilePendingDelete(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete file?</DialogTitle>
            <DialogDescription>
              This moves{' '}
              <code className="rounded bg-muted px-1 text-xs">
                {filePendingDelete?.filename}
              </code>{' '}
              to the trash and regenerates the PEP 503 Simple index.
              Restore from Admin → Trash within the retention window.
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
              onClick={() => setFilePendingDelete(null)}
              disabled={deleteFileMut.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={async () => {
                if (!filePendingDelete) return;
                setDeleteError(null);
                try {
                  await deleteFileMut.mutateAsync(filePendingDelete.filename);
                  toast.success(`Deleted ${filePendingDelete.filename}`);
                  setFilePendingDelete(null);
                } catch (err) {
                  setDeleteError(envelopeFromError(err, 'Delete failed.'));
                }
              }}
              disabled={deleteFileMut.isPending}
            >
              {deleteFileMut.isPending ? 'Deleting…' : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </RepoPageLayout>
  );
}
