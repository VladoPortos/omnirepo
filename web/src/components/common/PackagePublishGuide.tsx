import { ChevronRight, Terminal } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { CopyInline } from './CopyInline';

type Props = {
  projectName: string;
  repoName: string;
  type: 'rpm' | 'deb' | 'helm' | 'pypi';
  defaultOpen: boolean;
};

// These protocols accept native package uploads, not RAW's REST endpoint.
export function PackagePublishGuide({ projectName, repoName, type, defaultOpen }: Props) {
  const base = `${window.location.origin}/${encodeURIComponent(projectName)}/${type}/${encodeURIComponent(repoName)}`;
  const commands = {
    rpm: `curl --fail --user USERNAME -T example-1.0-1.x86_64.rpm "${base}/packages/example-1.0-1.x86_64.rpm"`,
    deb: `curl --fail --user USERNAME -T example_1.0_amd64.deb "${base}/pool/e/example/example_1.0_amd64.deb?suite=stable&component=main"`,
    helm: `curl --fail --user USERNAME -T example-1.0.0.tgz "${base}/charts/example-1.0.0.tgz"`,
    pypi: `twine upload --username USERNAME --repository-url "${base}/legacy/" dist/*`,
  };
  return (
    <Collapsible defaultOpen={defaultOpen} className="rounded-lg border">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold hover:bg-muted/40">
        <Terminal aria-hidden="true" className="size-4" />
        {type === 'helm' ? 'Publish a chart' : 'Publish a package'}
        <ChevronRight aria-hidden="true" className="ml-auto size-4 group-aria-expanded:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 px-3 pb-3">
        <p className="text-pretty text-sm text-muted-foreground">
          Replace USERNAME and the example paths. Enter your OmniRepo API key at the password prompt.
        </p>
        <CopyInline value={commands[type]} label="Publish command" />
      </CollapsibleContent>
    </Collapsible>
  );
}
