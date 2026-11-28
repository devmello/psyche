import type { PermissionResult, TccPermission } from "@psyche/ui";
import type { ShellPlatform } from "../shell/platform.ts";

/**
 * macOS privacy permissions in the composed app (issue #384): onboarding's Allow buttons and
 * Settings → Computer use ask through the desktop's permissions port. The web build has none,
 * so a request answers `unavailable` and the row says so rather than "Skipped".
 */

export function requestPermission(
  platform: ShellPlatform,
  permission: TccPermission,
): Promise<PermissionResult> {
  return platform.permissions
    ? platform.permissions.request(permission)
    : Promise.resolve("unavailable");
}

export function readPermissions(
  platform: ShellPlatform,
): Promise<Partial<Record<TccPermission, PermissionResult>>> {
  return platform.permissions ? platform.permissions.status() : Promise.resolve({});
}
