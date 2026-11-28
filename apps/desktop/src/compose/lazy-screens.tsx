import { parseSettingsRoute } from "@psyche/ui";
import { type ComponentType, lazy, type ReactElement, type ReactNode, Suspense } from "react";
import type { ShellPlatform } from "../shell/platform.ts";

/**
 * Whole screens load on first visit, so the startup chunk holds the shell, chat and Home only.
 * Each loader also runs once the app is idle (`prefetchScreens`), so the first navigation finds
 * the chunk already in memory and shows no fallback. Fallbacks are empty: the page section
 * around the screen is already drawn.
 */

// biome-ignore lint/suspicious/noExplicitAny: each loader keeps its own prop type through `lazyScreen`.
type Loader = () => Promise<{ default: ComponentType<any> }>;

const loaders: Loader[] = [];

/** `React.lazy` for a screen, registered for idle prefetch. */
function lazyScreen<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> {
  let started: ReturnType<typeof load> | undefined;
  const once = () => {
    started ??= load();
    return started;
  };
  loaders.push(once);
  return lazy(once) as unknown as ComponentType<P>;
}

export const LazySettings = lazyScreen<{
  route: string;
  navigate: (to: string) => void;
  platform: ShellPlatform;
}>(async () => {
  const { settingsRoute } = await import("./settings.tsx");
  return {
    default: ({ route, navigate, platform }) => <>{settingsRoute(route, navigate, platform)}</>,
  };
});

export const LazySearchScreen = lazyScreen(async () => ({
  default: (await import("@psyche/ui/screens/search")).SearchScreen,
}));
export const LazyGoalsScreen = lazyScreen(async () => ({
  default: (await import("@psyche/ui/screens/goals")).GoalsScreen,
}));
export const LazyScheduledScreen = lazyScreen(async () => ({
  default: (await import("@psyche/ui/screens/scheduled")).ScheduledScreen,
}));
export const LazyLibraryScreen = lazyScreen(async () => ({
  default: (await import("@psyche/ui/screens/library")).LibraryScreen,
}));
export const LazyInboxScreen = lazyScreen(async () => ({
  default: (await import("@psyche/ui/screens/inbox")).InboxScreen,
}));
export const LazyMemoryScreen = lazyScreen(async () => ({
  default: (await import("@psyche/ui/memory-page")).MemoryScreen,
}));
export const LazyOverviewScreen = lazyScreen(async () => ({
  default: (await import("@psyche/ui/overview")).OverviewScreen,
}));
export const LazyOverviewRun = lazyScreen(async () => ({
  default: (await import("@psyche/ui/overview")).OverviewRun,
}));
export const LazySpacesScreen = lazyScreen(async () => ({
  default: (await import("@psyche/ui/spaces")).SpacesScreen,
}));
export const LazySpacePage = lazyScreen(async () => ({
  default: (await import("@psyche/ui/spaces")).SpacePage,
}));

/** Suspense with a quiet (empty) fallback around one lazy screen. */
export function Quiet({ children }: { children: ReactNode }): ReactElement {
  return <Suspense fallback={null}>{children}</Suspense>;
}

/** Settings at `/settings/*`, or null for any other route. */
export function lazySettingsRoute(
  route: string,
  navigate: (to: string) => void,
  platform: ShellPlatform,
): ReactNode | null {
  if (parseSettingsRoute(route) === null) return null;
  return (
    <Suspense
      fallback={<section className="flex min-h-0 flex-1 flex-col" data-testid="settings-loading" />}
    >
      <LazySettings route={route} navigate={navigate} platform={platform} />
    </Suspense>
  );
}

let prefetched = false;

/** After first paint, loads every screen chunk in idle time, one at a time. */
export function prefetchScreens(): void {
  if (prefetched) return;
  prefetched = true;
  const queue = [...loaders];
  const idle: (cb: () => void) => void =
    typeof requestIdleCallback === "function"
      ? (cb) => requestIdleCallback(cb, { timeout: 4000 })
      : (cb) => setTimeout(cb, 1500);
  const next = (): void => {
    const load = queue.shift();
    if (load === undefined) return;
    void load()
      .catch(() => undefined)
      .finally(() => idle(next));
  };
  idle(next);
}
