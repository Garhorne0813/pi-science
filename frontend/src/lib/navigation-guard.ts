import type { Location } from "react-router-dom";

/** One router-wide navigation blocker, with pages and editors registering the
 *  conditions they need to resolve before a route change. React Router only
 *  supports one blocker; this registry keeps the shell in control. */
export interface NavigationGuardContext {
  current: Location;
  next: Location;
}

export interface NavigationGuard {
  id: string;
  /** Lower numbers resolve first, so cheap confirmations run before saves. */
  order?: number;
  shouldBlock: (context: NavigationGuardContext) => boolean;
  /** Resolve true to allow the navigation, false to cancel it. */
  resolve: (context: NavigationGuardContext) => boolean | Promise<boolean>;
}

const guards = new Map<string, NavigationGuard>();

export function registerNavigationGuard(guard: NavigationGuard): () => void {
  guards.set(guard.id, guard);
  return () => {
    if (guards.get(guard.id) === guard) guards.delete(guard.id);
  };
}

export function blockingGuards(context: NavigationGuardContext): NavigationGuard[] {
  return [...guards.values()].filter((guard) => guard.shouldBlock(context));
}

export function hasBlockingGuard(context: NavigationGuardContext): boolean {
  return guards.size > 0 && blockingGuards(context).length > 0;
}

/** Test and lifecycle helper; mount/unmount cleanup normally handles this. */
export function clearNavigationGuards(): void {
  guards.clear();
}
