import { createFileRoute } from '@tanstack/react-router';
import { RuntimeAccountsPage } from '@/features/runtime-accounts/runtime-accounts-page';
import { warmPageRead } from '@/lib/page-read';
import { noSearch } from '@/lib/search-params';

export const Route = createFileRoute('/settings_/runtime-accounts')({
  staticData: { pageId: 'runtime-accounts' },
  validateSearch: noSearch,
  loader: (match) => warmPageRead('runtime-accounts', match),
  component: RuntimeAccountsPage
});
