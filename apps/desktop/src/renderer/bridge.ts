import type { SandboxPcState } from "@psyche/ui";
import { t } from "@psyche/ui/panel";
import type { GatewayEvent, GatewayStatus } from "../client/index.ts";
import type { PsycheBridge } from "../preload.ts";
import { hostTerminalPort } from "../shell/host-terminal-port.ts";
import {
  type BrowserHostState,
  type BrowserNav,
  type BrowserPort,
  type BundledHelperIdentity,
  browserStorage,
  type CookieImportPort,
  type CookieImportScanView,
  type CookieImportSourceView,
  type DiscoveredGatewayView,
  type DownloadNotice,
  type GatewayPort,
  type GatewayRunView,
  type HelperPermissionsState,
  type HostAppInfo,
  type KeptRecordingView,
  type MacHelperState,
  type PermissionKind,
  type PermissionState,
  type SavedGatewayView,
  type ShellCommand,
  type ShellPlatform,
  type SignedInSiteView,
  type SystemAppearance,
  type SystemDictationStatus,
  type SystemLocale,
  type TailnetListingView,
  type TeachAppChoiceView,
  type TeachAppStatusView,
  type TeachCapture,
  type UninstallPlanView,
  type UpdateStatusView,
  type WindowChrome,
} from "../shell/platform.ts";

declare global {
  interface Window {
    /** Exposed by src/preload.ts through contextBridge. */
    psyche: PsycheBridge;
  }
}

/** A Gateway error rebuilt in the renderer from the preload's envelope (code and details kept). */
export class GatewayCallError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: unknown;
  constructor(e: { code: string; message: string; retryable?: boolean; details?: unknown }) {
    super(e.message);
    this.name = "PsycheError";
    this.code = e.code;
    this.retryable = e.retryable ?? false;
    this.details = e.details;
  }
}

/** Unwraps the preload's `{ok, value} | {ok: false, error}` envelope. */
export async function unwrapCall(envelope: Promise<unknown>): Promise<unknown> {
  const res = (await envelope) as {
    ok?: boolean;
    value?: unknown;
    error?: { code: string; message: string; retryable?: boolean; details?: unknown };
  };
  if (res?.ok === true) return res.value;
  throw new GatewayCallError(res?.error ?? { code: "internal", message: "IPC failed" });
}

/**
 * The window chrome as the shell reads it: the shell lays out for Mica only (`material: "mica"`);
 * the quick-entry bar's acrylic is the preload's `data-material` alone.
 */
export function shellChrome(c: PsycheBridge["chrome"]): WindowChrome {
  const { material, titleBarOverlay: _height, ...rest } = c;
  return { ...rest, ...(material === "mica" ? { material } : {}) };
}

/** Adapts the preload bridge to the shell's `ShellPlatform` port. */
export function desktopPlatform(b: PsycheBridge = window.psyche): ShellPlatform {
  const full = fullDesktopPlatform(b);
  return b.chrome.remote ? remoteClientPlatform(full, b) : full;
}

type PasskeyHostPort = NonNullable<ShellPlatform["passkeys"]>;

/**
 * Passkeys of a remote window: main runs each ceremony in a hidden window of the Gateway's own
 * origin, so this side only passes WebAuthn JSON through. A refusal keeps the DOMException's name
 * (`NotAllowedError` for a cancelled sheet) so the same error text as the web client applies.
 */
export function remotePasskeys(b: PsycheBridge): PasskeyHostPort {
  const run = async (envelope: Promise<unknown>): Promise<never> => {
    try {
      return (await unwrapCall(envelope)) as never;
    } catch (err) {
      const name = (err as { details?: { name?: unknown } } | null)?.details?.name;
      if (typeof name !== "string") throw err;
      const named = new Error((err as Error).message);
      named.name = name;
      throw named;
    }
  };
  return {
    deviceId: async () => {
      const id = (await b.gateway.deviceId()) as string | undefined;
      if (id === undefined)
        throw new GatewayCallError({ code: "unavailable", message: "Not connected" });
      return id;
    },
    authenticator: {
      create: (options) => run(b.passkeys.create(options)),
      get: (options) => run(b.passkeys.get(options)),
    },
  };
}

/**
 * The platform of a window that is a client of a Gateway on another computer (remote-gateway
 * design §4.2). What only works on the machine the Gateway runs on is left out, so the shell
 * hides it or says where it runs: the agent's browser, the folder picker (a path chosen here
 * means nothing there), the Mac helper and Touch ID (the Host's), system-wide dictation,
 * revealing a folder or the logs (they are the Host's), opening a cited source in this Mac's Mail
 * or Finder, and the local terminal: a shell is started here from what the Gateway answers, so a
 * Gateway on another computer must never be able to ask for one. Main refuses the same calls too
 * (`REMOTE_REFUSED` in main.ts), whatever this window sends. The terminal pane instead gets a
 * session on the Host's own shell over the Gateway connection (`hostTerminalPort`, R4): the
 * PTY runs there, this window only renders it, and nothing is ever spawned from Gateway data.
 */
export function remoteClientPlatform(full: ShellPlatform, b?: PsycheBridge): ShellPlatform {
  const hostName = full.chrome?.remote?.hostName;
  const {
    browser: _browser,
    dialogs: _dialogs,
    helper: _helper,
    dictation: _dictation,
    terminal: _terminal,
    sources: _sources,
    permissions: _permissions,
    // The password dialog is on this computer, not on the Host's: a remote window must not
    // promise "type your password in the system dialog".
    password: _password,
    ...rest
  } = full;
  const { showLogs: _showLogs, ...gateway } = full.gateway;
  return {
    ...rest,
    gateway,
    // Touch ID for risky approvals is a passkey for the Host's Gateway, not the Host's helper.
    ...(b === undefined ? {} : { passkeys: remotePasskeys(b) }),
    ...(hostName === undefined ? {} : { terminal: hostTerminalPort({ gateway, hostName }) }),
    ...(full.app ? { app: { info: () => full.app?.info() as Promise<HostAppInfo> } } : {}),
  };
}

function fullDesktopPlatform(b: PsycheBridge): ShellPlatform {
  const gateway: GatewayPort = {
    getStatus: () => b.gateway.getStatus() as Promise<GatewayStatus>,
    deviceId: () => b.gateway.deviceId() as Promise<string | undefined>,
    onStatus: (cb) => b.gateway.onStatus((s) => cb(s as GatewayStatus)),
    // A retry of the same call (the chat outbox) carries its key, so the Host runs it once.
    call: (method, params, options) =>
      unwrapCall(
        options?.timeoutMs === undefined
          ? b.gateway.call(method, params, options?.idempotencyKey)
          : b.gateway.call(method, params, options.idempotencyKey, options.timeoutMs),
      ),
    onEvent: (cb) => b.gateway.onEvent((e) => cb(e as GatewayEvent)),
    onResync: (cb) => b.gateway.onResync(cb),
    getRun: () => b.gateway.getRun() as Promise<GatewayRunView>,
    onRun: (cb) => b.gateway.onRun((s) => cb(s as GatewayRunView)),
    showLogs: async () => void (await b.gateway.showLogs()),
    retry: async () => void (await b.gateway.retry()),
    restoredByHand: async () => void (await b.gateway.restoredByHand()),
  };
  return {
    kind: "desktop",
    chrome: shellChrome(b.chrome),
    storage: browserStorage(),
    gateway,
    gateways: {
      list: () => b.gateways.list() as Promise<SavedGatewayView[]>,
      add: (address, name) => b.gateways.add(address, name) as Promise<SavedGatewayView>,
      addLink: (link) => b.gateways.addLink(link) as Promise<SavedGatewayView>,
      takePendingLink: () => b.gateways.takePendingLink() as Promise<string | null>,
      onPendingLink: (cb) => b.gateways.onPendingLink(cb),
      discover: () => b.gateways.discover() as Promise<DiscoveredGatewayView[]>,
      addDiscovered: (id) => b.gateways.addDiscovered(id) as Promise<SavedGatewayView>,
      tailnet: (probe) => b.gateways.tailnet(probe) as Promise<TailnetListingView>,
      addTailnet: (id) => b.gateways.addTailnet(id) as Promise<SavedGatewayView>,
      openTailscale: async () => void (await b.gateways.openTailscale()),
      claim: (target, code) => b.gateways.claim(target, code) as Promise<SavedGatewayView>,
      rename: async (id, name) => void (await b.gateways.rename(id, name)),
      remove: async (id) => void (await b.gateways.remove(id)),
      switchTo: async (id, opts) => void (await b.gateways.switchTo(id, opts)),
      repair: async (id) => void (await b.gateways.repair(id)),
    },
    browser: {
      getState: () => b.browser.getState() as Promise<BrowserHostState>,
      onState: (cb) => b.browser.onState((s) => cb(s as BrowserHostState)),
      onDownload: (cb) => b.browser.onDownload((d) => cb(d as DownloadNotice)),
      setViewport: (rect) => b.browser.setViewport(rect),
      openTab: (url, profile) => b.browser.openTab(url, profile) as Promise<string>,
      closeTab: async (id) => void (await b.browser.closeTab(id)),
      activateTab: async (id) => void (await b.browser.activateTab(id)),
      navigate: async (id, action: BrowserNav) => void (await b.browser.navigate(id, action)),
      find: async (id, text, opts) => void (await b.browser.find(id, text, opts)),
      stopFind: async (id) => void (await b.browser.stopFind(id)),
      setControl: async (id, take) => void (await b.browser.setControl(id, take)),
      popOut: async (id, full) => void (await b.browser.popOut(id, full)),
      clearBrowsingData: async (profile) => void (await b.browser.clearBrowsingData(profile)),
      answerPrompt: async (id, action) => void (await b.browser.answerPrompt(id, action)),
      listSignedInSites: () => b.browser.listSignedInSites() as Promise<SignedInSiteView[]>,
      forgetSignedInSite: async (origin) => void (await b.browser.forgetSignedInSite(origin)),
      cookieImport: {
        sources: () => b.browser.cookieImportSources() as Promise<CookieImportSourceView[]>,
        scan: (browser, profileId) =>
          b.browser.cookieImportScan(browser, profileId) as Promise<CookieImportScanView>,
        import: (scanId, domains, sensitive = []) =>
          b.browser.cookieImportImport(scanId, domains, sensitive) as ReturnType<
            CookieImportPort["import"]
          >,
        discard: async (scanId) => void (await b.browser.cookieImportDiscard(scanId)),
        imported: () => b.browser.cookieImportList() as ReturnType<CookieImportPort["imported"]>,
        remove: async (domain) => void (await b.browser.cookieImportRemove(domain)),
      },
      openRealChromeProfile: (profile) =>
        b.browser.openRealChromeProfile(profile) as Promise<{ path: string }>,
      teachStart: async (tabId) => void (await b.browser.teachStart(tabId)),
      teachStop: () => b.browser.teachStop() as Promise<TeachCapture>,
      teachCancel: async () => void (await b.browser.teachCancel()),
      teachKeep: (id, title, steps) =>
        b.browser.teachKeep(id, title, steps) as Promise<KeptRecordingView>,
      teachKept: () => b.browser.teachKept() as Promise<KeptRecordingView[]>,
      teachStorage: () => b.browser.teachStorage() as Promise<{ encrypted: boolean }>,
      teachOpenKept: (id) => b.browser.teachOpenKept(id) as Promise<KeptRecordingView>,
      teachDeleteKept: async (id) => void (await b.browser.teachDeleteKept(id)),
      teachAppApps: () => b.browser.teachAppApps() as Promise<{ apps: TeachAppChoiceView[] }>,
      teachAppStart: (bundleId) =>
        b.browser.teachAppStart(bundleId) as Promise<{
          sessionId: string;
          app: { bundleId: string; name: string };
        }>,
      teachAppStop: () =>
        b.browser.teachAppStop() as ReturnType<NonNullable<BrowserPort["teachAppStop"]>>,
      teachAppCancel: () => b.browser.teachAppCancel() as Promise<{ cancelled: boolean }>,
      teachAppStatus: () => b.browser.teachAppStatus() as Promise<TeachAppStatusView>,
    },
    // The terminal pane is a session on the Host over this Gateway connection (R4): on This Mac
    // the Host is this Mac. Main starts nothing from what a Gateway answers.
    terminal: hostTerminalPort({ gateway, hostName: () => t("web.remote.thisMac") }),
    windows: {
      popOutPane: async (route, title) => void (await b.windows.popOutPane(route, title)),
      focusPopOut: async (route) => (await b.windows.focusPopOut(route)) === true,
      closeWindow: () => b.windows.closeWindow(),
      openSettings: (section) => b.windows.openSettings(section),
      prefillComposer: (text) => b.windows.prefillComposer(text),
      openInMain: (route) => b.windows.openInMain(route),
      focusMain: () => b.windows.focusMain(),
      onCommand: (cb) => b.windows.onCommand((c) => cb(c as ShellCommand)),
    },
    notify: { show: (n) => b.notify.show(n) },
    dialogs: {
      pickFolder: (opts) => b.dialogs.pickFolder(opts) as Promise<string | null>,
      pathOfFile: (file) => b.dialogs.pathOfFile(file) || null,
    },
    permissions: {
      status: () =>
        b.permissions.status() as Promise<Partial<Record<PermissionKind, PermissionState>>>,
      request: (kind) => b.permissions.request(kind) as Promise<PermissionState>,
      openFullDiskAccess: () => b.permissions.openFullDiskAccess() as Promise<boolean>,
      helperStatus: () => b.permissions.helperStatus() as Promise<HelperPermissionsState>,
      helperRequest: (kind) => b.permissions.helperRequest(kind) as Promise<HelperPermissionsState>,
    },
    helper: {
      getState: () => b.helper.getState() as Promise<MacHelperState>,
      onState: (cb) => b.helper.onState((s) => cb(s as MacHelperState)),
      launch: (restart) => b.helper.launch(restart) as Promise<MacHelperState>,
      // Not on Linux: there the helper has no Touch ID, and offering it would send Allow to
      // `approveWithTouchId` (helper_offline) instead of the password path.
      ...(b.platform === "linux"
        ? {}
        : {
            touchId: {
              identity: () => b.helper.touchIdIdentity() as Promise<BundledHelperIdentity | null>,
              register: (confirmReplacesKeyId?: string) =>
                unwrapCall(b.helper.touchIdRegister(confirmReplacesKeyId)),
              approve: (p: { approvalId: string; answerToken: string }) =>
                unwrapCall(b.helper.touchIdApprove(p)),
            },
          }),
    },
    // Linux only: Allow on a card that needs presence asks the Gateway to run the polkit check;
    // the owner types the password into the system's own dialog (linux design §9).
    ...(b.platform === "linux"
      ? {
          password: {
            approve: (p: { approvalId: string; answerToken: string }) =>
              unwrapCall(b.password.approve(p)),
          },
        }
      : {}),
    // Windows only: the sandbox PC's one-time setup. Elsewhere main answers "unsupported".
    ...(b.platform === "win32"
      ? {
          sandboxPc: {
            getState: () => b.sandboxPc.getState() as Promise<SandboxPcState>,
            refresh: () => b.sandboxPc.refresh() as Promise<SandboxPcState>,
            turnOn: () => b.sandboxPc.turnOn() as Promise<SandboxPcState>,
            updateService: () => b.sandboxPc.updateService() as Promise<SandboxPcState>,
            cancel: async () => void (await b.sandboxPc.cancel()),
            onState: (cb: (s: SandboxPcState) => void) =>
              b.sandboxPc.onState((s) => cb(s as SandboxPcState)),
          },
        }
      : {}),
    clipboard: {
      writeText: async (text, opts) => {
        await b.clipboard.writeText(text, opts);
      },
    },
    external: {
      open: async (url) => {
        await b.external.open(url);
      },
    },
    sources: {
      open: async (docId) => (await unwrapCall(b.sources.open(docId))) as "mail" | "file" | "none",
    },
    locale: {
      get: () => b.locale.get() as Promise<SystemLocale>,
    },
    app: {
      info: () => b.app.info() as Promise<HostAppInfo>,
      revealHome: async () => void (await b.app.revealHome()),
      revealLibraryItem: async (itemId) => void (await b.library.reveal(itemId)),
      update: {
        status: () => b.update.status() as Promise<UpdateStatusView>,
        subscribe: (cb) => b.update.on((s) => cb(s as UpdateStatusView)),
        restart: async () => void (await b.update.restart()),
      },
      ...(b.chrome.uninstall === true
        ? {
            uninstallPlan: (req: { deleteData: boolean; removeKeychain?: boolean }) =>
              b.app.uninstallPlan(req) as Promise<UninstallPlanView>,
            uninstall: async (req: {
              deleteData: boolean;
              removeKeychain?: boolean;
              confirm?: string;
              approvalId?: string;
            }) => void (await unwrapCall(b.app.uninstall(req))),
          }
        : {}),
    },
    systemAppearance: {
      get: () => b.systemAppearance.get() as Promise<SystemAppearance>,
      on: (cb) => b.systemAppearance.on((a) => cb(a as SystemAppearance)),
    },
    dictation: {
      getStatus: () => b.dictation.getStatus() as Promise<SystemDictationStatus>,
      onStatus: (cb) => b.dictation.onStatus((s) => cb(s as SystemDictationStatus)),
      recheck: () => b.dictation.recheck() as Promise<SystemDictationStatus>,
      checkHotkey: (accelerator, purpose) =>
        b.dictation.checkHotkey(accelerator, purpose) as Promise<"ok" | "taken" | "invalid">,
      openAccessibilitySettings: () => b.dictation.openAccessibilitySettings(),
    },
  };
}
