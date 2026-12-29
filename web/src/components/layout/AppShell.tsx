/**
 * App shell layout: sidebar + content + maintenance banner.
 */

import { SidebarTrigger } from '@/components/ui/sidebar';
import { Outlet } from 'react-router-dom';
import { AppSidebar, AppSidebarProvider } from './Sidebar';
import { Breadcrumbs } from './Breadcrumbs';
import { MaintenanceBanner } from './MaintenanceBanner';
import { useMaintenance } from '@/hooks/useMaintenance';

export function AppShell() {
  const { isMaintenanceMode } = useMaintenance();

  return (
    <AppSidebarProvider>
      <MaintenanceBanner />
      <AppSidebar />
      <main
        className={`flex-1 overflow-auto ${isMaintenanceMode ? 'mt-10' : ''}`}
      >
        <SidebarTrigger aria-label="Open navigation" className="mt-2 ml-3 md:hidden" />
        <Breadcrumbs />
        <div className="min-w-0 p-4 md:p-8">
          <Outlet />
        </div>
      </main>
    </AppSidebarProvider>
  );
}
