import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { Project } from '@espera/shared';
import { LoginView } from './components/Auth/LoginView.js';
import { Logo } from './components/Common/Logo.js';
import { api, type AuthState } from './services/api.js';
import { agentsApi } from './services/agents.js';
import { useLanguage, describeError } from './i18n.js';
import { useTheme } from './theme.js';
import { href, navigate, parseRoute, useRoute } from './app/router.js';
import { ScreenBoundary } from './app/ScreenBoundary.js';
import { StatusProvider, ToastProvider } from './app/status.js';
import { RoomsProvider } from './app/rooms.js';
import { Shell, RoomsScreen } from './app/Shell.js';

const routeLoaders = {
  room: () => import('./screens/RoomScreen.js').then((m) => ({ default: m.RoomScreen })),
  new: () => import('./screens/NewRoomScreen.js').then((m) => ({ default: m.NewRoomScreen })),
  memory: () => import('./components/Memory/MemoryManager.js').then((m) => ({ default: m.MemoryManager })),
  work: () => import('./components/Work/WorkView.js').then((m) => ({ default: m.WorkView })),
  settings: () => import('./screens/SettingsScreen.js').then((m) => ({ default: m.SettingsScreen })),
};

const RoomScreen = lazy(routeLoaders.room);
const NewRoomScreen = lazy(routeLoaders.new);
const MemoryManager = lazy(routeLoaders.memory);
const WorkView = lazy(routeLoaders.work);
const SettingsScreen = lazy(routeLoaders.settings);

// Fetch only the deep-linked screen and any nested settings view in parallel with auth.
async function preloadInitialRoute() {
  const route = parseRoute(window.location.hash);
  if (route.name === 'rooms') return;
  const section = route.name === 'settings' ? route.section : null;
  await Promise.all([
    routeLoaders[route.name](),
    section === 'principles' && import('./components/Persona/PersonaEditor.js'),
    section === 'projects' && import('./components/Projects/ProjectsView.js'),
  ]);
}

export function App() {
  const { t } = useLanguage();
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const started = useRef(false);

  async function loadAuth() {
    setAuthError(null);
    try { setAuth(await api.getAuthState()); }
    catch (error) { setAuthError(describeError(t, error, t('app.authFailed'))); }
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const handoff = api.consumeGithubHandoff();
    void preloadInitialRoute().catch(() => { /* React.lazy will retry on render. */ });
    void (async () => {
      try {
        if (handoff) await api.exchangeGithubHandoff(handoff);
        await loadAuth();
      } catch (error) {
        setAuthError(describeError(t, error, t('app.githubFailed')));
      }
    })();
    const onAuthRequired = () => setAuth((current) => (current ? { ...current, authenticated: false, user: null } : current));
    window.addEventListener('espera:auth-required', onAuthRequired);
    return () => window.removeEventListener('espera:auth-required', onAuthRequired);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (authError) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-bg p-6 text-fg">
        <section className="w-full max-w-sm text-center">
          <Logo className="mx-auto h-10 w-10" />
          <h1 className="mt-6 text-xl font-semibold">{t('app.unreachable')}</h1>
          <p className="mt-2 text-sm leading-6 text-fg-2">{authError}</p>
          <button type="button" className="btn btn-primary mt-6" onClick={() => void loadAuth()}>{t('chat.retry')}</button>
        </section>
      </main>
    );
  }
  if (!auth) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg" role="status" aria-label={t('common.loading')}>
        <Logo className="h-9 w-9 animate-pulse text-fg-3" />
      </div>
    );
  }
  if (auth.required && !auth.authenticated) return <LoginView auth={auth} />;

  return (
    <ToastProvider>
      <StatusProvider>
        <RoomsProvider>
          <Workspace auth={auth} onLoggedOut={() => setAuth({ ...auth, authenticated: false, user: null })} />
        </RoomsProvider>
      </StatusProvider>
    </ToastProvider>
  );
}

function Workspace({ auth, onLoggedOut }: { auth: AuthState; onLoggedOut: () => void }) {
  const route = useRoute();
  const { t } = useLanguage();
  const { preference: theme, setPreference: setTheme } = useTheme();
  const [pendingMemories, setPendingMemories] = useState(0);
  const [waitingWork, setWaitingWork] = useState(0);
  const [projects, setProjects] = useState<Project[]>([]);

  const loadPending = useCallback(async () => {
    try { setPendingMemories((await api.getMemories('pending')).length); } catch { /* badge only */ }
  }, []);
  const loadWaiting = useCallback(async () => {
    try { setWaitingWork((await agentsApi.work()).agents.filter((a) => a && !a.archivedAt && a.pendingPermissions.length > 0).length); } catch { /* badge only */ }
  }, []);

  useEffect(() => { void loadPending(); }, [loadPending]);
  // Refresh the approval badge when switching screens and every minute while open.
  useEffect(() => { void loadWaiting(); }, [route.name, loadWaiting]);
  useEffect(() => {
    const timer = window.setInterval(() => { void loadPending(); void loadWaiting(); }, 60_000);
    return () => window.clearInterval(timer);
  }, [loadPending, loadWaiting]);
  useEffect(() => { if (route.name === 'memory') api.getProjects().then(setProjects).catch(() => undefined); }, [route.name]);

  let screen: React.ReactNode;
  switch (route.name) {
    case 'room': screen = <RoomScreen key={route.id} roomId={route.id} />; break;
    case 'new': screen = <NewRoomScreen />; break;
    case 'work': screen = <WorkView selectedId={route.id} />; break;
    case 'memory':
      screen = (
        <div className="flex-1 overflow-y-auto pt-[env(safe-area-inset-top)]">
          <MemoryManager onMemoryChanged={() => void loadPending()} projects={projects} />
        </div>
      );
      break;
    case 'settings':
      screen = (
        <SettingsScreen section={route.section} item={route.item} auth={auth}
          onLoggedOut={() => { onLoggedOut(); navigate({ name: 'rooms' }, true); }}
          theme={theme} onThemeChange={setTheme} />
      );
      break;
    default: screen = <RoomsScreen />;
  }

  return (
    <Shell route={route} pendingMemories={pendingMemories} waitingWork={waitingWork}>
      <ScreenBoundary routeKey={href(route)}>
        <Suspense fallback={
          <div role="status" className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-fg-3">
            <Logo className="h-9 w-9 animate-pulse" />
            {t('common.loading')}
          </div>
        }>
          {screen}
        </Suspense>
      </ScreenBoundary>
    </Shell>
  );
}

export default App;
