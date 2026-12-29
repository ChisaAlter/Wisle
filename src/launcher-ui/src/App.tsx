import { I18nProvider } from '@/i18n';
import { LauncherProvider, useLauncher } from '@/lib/use-launcher';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AppShell } from '@/components/AppShell';
import { HomeView } from '@/views/HomeView';
import { ComponentsView } from '@/views/ComponentsView';
import { VersionsView } from '@/views/VersionsView';
import { ImportView } from '@/views/ImportView';
import { SettingsView } from '@/views/SettingsView';

function ActiveView() {
  const { activeTab } = useLauncher();
  if (activeTab === 'components') return <ComponentsView />;
  if (activeTab === 'versions') return <VersionsView />;
  if (activeTab === 'import') return <ImportView />;
  if (activeTab === 'settings') return <SettingsView />;
  return <HomeView />;
}

export function App() {
  return (
    <I18nProvider>
      <TooltipProvider>
        <LauncherProvider>
          <AppShell>
            <ActiveView />
          </AppShell>
        </LauncherProvider>
      </TooltipProvider>
    </I18nProvider>
  );
}
