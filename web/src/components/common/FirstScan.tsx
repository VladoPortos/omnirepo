import { ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { envelopeFromError } from '@/api/client';
import { useRepoScans, useRescanRepo } from '@/api/queries';
import type { Repo } from '@/api/types';
import { useRoleFor } from '@/hooks/useAuth';
import { EmptyState } from './EmptyState';
import { ErrorEnvelopeRenderer } from './ErrorEnvelope';

export function FirstScan({ projectName, repo }: { projectName: string; repo: Repo }) {
  const canScan = useRoleFor(projectName) === 'maintainer';
  const history = useRepoScans(projectName, repo.type, repo.name, { limit: 1 });
  const rescan = useRescanRepo(projectName, repo.type, repo.name);
  if (history.isError) {
    return (
      <ErrorEnvelopeRenderer
        envelope={envelopeFromError(history.error, 'Unable to load scan history.')}
        onRetry={() => void history.refetch()}
      />
    );
  }
  if (history.data?.length !== 0) return null;

  // Use the server's artifact list, including items outside the loaded page.
  const start = () => {
    if (!canScan || rescan.isPending) return;
    rescan.mutate(undefined, {
      onSuccess: ({ enqueued }) => {
        if (enqueued === 0) toast.info('No scannable artifacts found.');
        else toast.success(`Queued ${enqueued.toLocaleString()} ${enqueued === 1 ? 'scan' : 'scans'}.`);
      },
    });
  };
  return (
    <>
      <EmptyState
        icon={ShieldAlert}
        title="No scan results yet"
        description="Scan all supported artifacts in this repository to see findings."
        primaryCTA={{
          label: 'Run first scan',
          onClick: start,
          disabled: !canScan || rescan.isPending,
          disabledHint: canScan ? 'Queuing scans' : 'Maintainer role required',
        }}
      />
      {rescan.error && (
        <ErrorEnvelopeRenderer envelope={envelopeFromError(rescan.error, 'Failed to start scans.')} onRetry={start} />
      )}
    </>
  );
}
