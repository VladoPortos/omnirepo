import type { ReactNode } from 'react';
import type { useRepoContentLoadMore } from '@/api/queries';
import { envelopeFromError } from '@/api/client';
import { Button } from '@/components/ui/button';
import { ErrorEnvelopeRenderer } from './ErrorEnvelope';
import { SkeletonTable } from './SkeletonTable';

type Props = {
  content: ReturnType<typeof useRepoContentLoadMore>;
  children: ReactNode;
  unit?: string;
};

// Count loaded records, even on pages that group several files into one
// row or filter locally. A filter with no matches must not hide Load more.
export function RepoContentList({ content, children, unit = 'artifacts' }: Props) {
  const { items, total, hasMore, isLoading, isFetching, loadMore, error, refetch, isFetchNextPageError } = content;
  if (isLoading) return <SkeletonTable rows={5} columns={4} />;
  const failure = error && (
    <ErrorEnvelopeRenderer
      envelope={envelopeFromError(error, isFetchNextPageError ? 'Unable to load more artifacts.' : 'Unable to load repository contents.')}
      onRetry={isFetchNextPageError ? loadMore : () => void refetch()}
    />
  );
  if (items.length === 0) return failure || children;
  return (
    <>
      {children}
      {failure}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span role="status" className="tabular-nums">
          Loaded {items.length.toLocaleString()} of {total.toLocaleString()} {total === 1 ? unit.replace(/s$/, '') : unit}
          {hasMore && ' · Filters apply to loaded items'}
        </span>
        {hasMore && !isFetchNextPageError && (
          <Button variant="outline" size="sm" onClick={loadMore} disabled={isFetching}>
            {isFetching ? 'Loading…' : 'Load more'}
          </Button>
        )}
      </div>
    </>
  );
}
