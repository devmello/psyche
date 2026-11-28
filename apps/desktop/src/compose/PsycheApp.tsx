import type { Artifact } from "@psyche/protocol";
import {
  AgentHeader,
  AgentSheet,
  AgentSheetPanel,
  type AgentTab,
  AppearanceProvider,
  AutomationChat,
  agentSheetHref,
  agentSheetRoute,
  automationOfThread,
  ChatOutbox,
  ChatThread,
  CommandPalette,
  ConnectedSidebar,
  compactThread,
  compactWithToast,
  describeError,
  destinationFor,
  forkFromRoute,
  GatewayProvider,
  HOME_POST_PARAM,
  HomeScreen,
  LIBRARY_SECTIONS,
  type LibrarySection,
  legacyRedirect,
  mailSettings,
  type OnboardingResult,
  overviewAnchor,
  overviewRedirect,
  overviewRunHref,
  parseMemoryKind,
  parseOverviewPeriod,
  parseRecentFilter,
  type RailItem,
  recentHref,
  SpaceSwitcher,
  sheetTab,
  ThreadContextDialog,
  ThreadContextMeter,
  ThreadList,
  Toaster,
  t,
  type UiSlots,
  UiSlotsProvider,
  UpdateBanner,
  useClearChatHeader,
  useDefaultAgentTab,
  useStore,
  useThread,
  useThreadExport,
} from "@psyche/ui";
import {
  memo,
  type ReactElement,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShellComposerVoice } from "../shell/components/composer-voice.ts";
import { ConnectedStartupSplash } from "../shell/components/StartupSplash.tsx";
import { TitleBar } from "../shell/components/TitleBar.tsx";
import type { ShellPlatform, SystemAppearance } from "../shell/platform.ts";
import {
  type ChatSlotContext,
  openArtifactAction,
  ShellApp,
  type ShellSlots,
} from "../shell/ShellApp.tsx";
import { chatFileSlots } from "./attachments.tsx";
import { FirstRun, onboardingRoute } from "./first-run.tsx";
import { DesktopHelperBanner, fixTouchId } from "./helper.tsx";
import { kitClient } from "./kit-client.ts";
import {
  LazyGoalsScreen,
  LazyInboxScreen,
  LazyLibraryScreen,
  LazyMemoryScreen,
  LazyOverviewRun,
  LazyOverviewScreen,
  LazyScheduledScreen,
  LazySearchScreen,
  LazySpacePage,
  LazySpacesScreen,
  lazySettingsRoute,
  prefetchScreens,
  Quiet,
} from "./lazy-screens.tsx";
import { LazyCanvas, LazyFilesPane, renderLazyMarkdownEditor } from "./lazy-viewers.tsx";
import { renderLibraryThumbnail } from "./library-thumbnails.tsx";
import { writeOnboarding } from "./onboarding.ts";
import { saveHabits, saveMemory, saveNightShift, saveProgress } from "./onboarding-host.ts";
import { enableSearchSources } from "./onboarding-search.ts";
import { useRemotePresence } from "./remote-presence.tsx";
import {
  ClaimLanChoice,
  finishClaim,
  ServerSetupEntry,
  useClaimLanChoice,
} from "./server-setup.tsx";
import { SideChatPane } from "./side-chat.tsx";
import { useTranscriptMode } from "./transcript-mode.tsx";

/**
 * The composed Psyche app (INT-1): S11's shell (rail, threads, panes, browser, keyboard, `view.*`)
 * with the UI kit's screens in it (docs/06): onboarding on first run, the chat column with
 * message blocks, approval dock and question cards, and the agent sheet (Activity, Approvals,
 * Upcoming, Soul & Memory) behind the avatar and at `/agent/*`, and Settings at `/settings/*`.
 * One Gateway connection serves both.
 */

/** Cosmetic key (no admin needed) recording that onboarding finished on this Gateway. */
export const ONBOARDED_KEY = "ui.onboarding.completedAt";

const KitChat = memo(function KitChat({
  threadId,
  ctx,
}: {
  threadId: string;
  ctx: ChatSlotContext;
}): ReactElement {
  // The agent sheet (`/agent/*`) is the shell's (`RoutedAgentSheet`): beside this chat on wide
  // windows, over it on narrow ones (#625); the avatar and task rows open it by route.
  const current = useThread(threadId).thread?.thread;
  const incognito = current?.kind === "incognito";
  // An automation's chat is its runs, not a conversation; a run's own thread (an approval's
  // link, an old bookmark) opens the same chat with that run unfolded.
  const automation = automationOfThread(current);
  // The avatar opens Approvals when something needs you, otherwise the segment used last.
  const defaultTab = useDefaultAgentTab();
  const [limitsOpen, setLimitsOpen] = useState(false);
  const store = useStore();
  const [level, setLevel] = useTranscriptMode();
  const exportThread = useThreadExport(threadId);
  // `/chat/<id>?fork=<forkId>` opens that fork's Plans view.
  const forkId = forkFromRoute(ctx.route);
  const clearChat = useClearChatHeader(threadId, current?.kind);
  // File blocks open in the Files pane (P4); a ref keeps the slots stable across renders.
  const openPane = useRef(ctx.openPane);
  openPane.current = ctx.openPane;
  const openArtifact = useRef(ctx.openArtifact);
  openArtifact.current = ctx.openArtifact;
  const fileSlots = useMemo(
    () => ({
      ...chatFileSlots((pane, target) => openPane.current(pane, target)),
      // Artifact cards (and auto-open, §4.2) show the artifact in the canvas pane.
      openArtifact: (artifact: Artifact) => openArtifact.current(artifact.id, artifact.title),
      // Composer dictation (#690): the shell's capture, drawn by the kit.
      useComposerVoice: useShellComposerVoice,
    }),
    [],
  );
  if (current !== undefined && automation !== null) {
    return (
      <UiSlotsProvider value={fileSlots}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="kit-chat">
          <AutomationChat
            automationId={automation.automationId}
            title={current.title}
            focusThreadId={automation.runThread ? threadId : undefined}
          />
        </div>
      </UiSlotsProvider>
    );
  }
  return (
    <UiSlotsProvider value={fileSlots}>
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-testid="kit-chat"
        data-incognito={incognito ? "true" : undefined}
      >
        <AgentHeader
          onOpenSheet={() => ctx.navigate(agentSheetHref(defaultTab))}
          onOpenTask={() => ctx.navigate("/overview#now")}
          incognito={incognito}
          spaceSwitcher={<SpaceSwitcher threadId={threadId} onNavigate={ctx.navigate} />}
          onOpenApprovals={() => ctx.navigate(agentSheetHref("approvals"))}
          {...(ctx.thread?.modelRef
            ? { model: ctx.thread.modelRef, onOpenModelPicker: ctx.openModelPicker }
            : {})}
          context={
            <ThreadContextMeter threadId={threadId} onEditLimits={() => setLimitsOpen(true)} />
          }
          onContextLimits={() => setLimitsOpen(true)}
          onCompact={() => void compactWithToast(() => compactThread(store, threadId))}
          disclosure={level}
          onDisclosureChange={setLevel}
          onExport={(format) => void exportThread(format)}
          {...clearChat}
        />
        <ThreadContextDialog threadId={threadId} open={limitsOpen} onOpenChange={setLimitsOpen} />
        <ChatThread
          threadId={threadId}
          disclosure={level}
          onDisclosureChange={setLevel}
          {...(forkId === null ? {} : { forkId })}
        />
      </div>
    </UiSlotsProvider>
  );
});

/**
 * The agent sheet for `/agent/<tab>[/<task>][?file=][&from=]` (redesign §5.7) over the section
 * underneath, which stays mounted (#614): the avatar, the Feed's Schedule, Settings' tasks, and
 * Library's and Ideas' "Open in editor". On wide windows it sits beside the content as the inline
 * panel and the shell slides its column in (#625); on narrow ones it is the modal sheet, which
 * keeps its last route while it animates out. Tabs change the route; closing (×, Escape, the
 * backdrop) returns to the section, or to `?from=` when the sheet was opened cold (#614).
 */
function RoutedAgentSheet({
  route,
  presentation,
  navigate,
  onClose,
  threadId = null,
}: {
  route: string | null;
  presentation: "inline" | "overlay";
  navigate: (to: string) => void;
  onClose: () => void;
  threadId?: string | null;
}): ReactElement | null {
  const routed = route === null ? null : agentSheetRoute(route);
  // Activity, Upcoming and Growth moved to the Overview (agent-overview-2026 §3): the old
  // routes still parse, and are sent on here (`?step=` is kept on a run's Timeline).
  const redirect = routed === null ? null : overviewRedirect(routed);
  useEffect(() => {
    if (redirect !== null) navigate(redirect);
  }, [redirect, navigate]);
  const lastRouted = useRef(routed);
  if (routed !== null && redirect === null) lastRouted.current = routed;
  if (redirect !== null) return null;
  const sheet = routed ?? lastRouted.current;
  if (sheet === null) return null;
  const close = () => (sheet.back ? navigate(sheet.back) : onClose());
  const body = {
    tab: sheetTab(sheet.tab),
    onTabChange: (tab: AgentTab) =>
      navigate(agentSheetHref(tab, sheet.back ? { back: sheet.back } : {})),
    ...(sheet.view === undefined ? {} : { view: sheet.view }),
    ...(sheet.file === undefined ? {} : { file: sheet.file }),
    onClose: close,
    currentThreadId: threadId,
  };
  return presentation === "inline" ? (
    <AgentSheetPanel {...body} />
  ) : (
    <AgentSheet
      open={routed !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      {...body}
    />
  );
}

/** The destination a route belongs to (the agent sheet routes belong to Chat). */
export function railItemFor(route: string): RailItem | null {
  return destinationFor(route);
}

/**
 * The screens (docs/design/consolidation-2026.md §3): Home, Memory, Library, and the pages reached
 * from them or ⌘K (Search, Goals, Scheduled, the Overview, the notification inbox), each the UI
 * kit's connected screen in a scrolling page. Old routes (`/feed`, `/ideas`) are sent on.
 */
export function screenRoute(route: string, navigate: (to: string) => void): ReactNode | null {
  const [path = "", query = ""] = route.split("#")[0]?.split("?") ?? [];
  const parts = path.split("/").filter(Boolean);
  const page = (label: string, child: ReactNode) => (
    <section
      className="flex min-h-0 flex-1 flex-col overflow-auto"
      aria-label={label}
      data-testid={`screen-${parts[0]}`}
    >
      <Quiet>{child}</Quiet>
    </section>
  );
  // The Feed and Ideas are Home sections and People is the Memory page: an old route shows its new place in place
  // (navigating would push history, and Back would land on the old route and bounce forward).
  const moved = legacyRedirect(route);
  if (moved !== null) return screenRoute(moved, navigate);
  switch (parts[0]) {
    case "home": {
      // `/home[?post=<id>][#section]`; `/home/instructions` has the brief's instructions sheet
      // open (docs/design/consolidation-2026.md §3.1).
      const hash = route.split("#")[1];
      const post = new URLSearchParams(query).get(HOME_POST_PARAM);
      const review = new URLSearchParams(query).get("review");
      return page(
        "Home",
        <HomeScreen
          onNavigate={navigate}
          instructionsOpen={parts[1] === "instructions"}
          {...(hash ? { anchor: hash } : {})}
          {...(post ? { post } : {})}
          {...(review ? { review } : {})}
        />,
      );
    }
    case "memory": {
      // `/memory[?kind=people|projects|due|events|more][&entity=<id>]`; `/memory/review` is the
      // review queue's tab (docs/design/memory-everything-2026.md §6.4, §6.5).
      const params = new URLSearchParams(query);
      const entity = params.get("entity");
      return page(
        "Memory",
        <LazyMemoryScreen
          key={`${entity ?? ""}${params.get("add") === "1" ? ":add" : ""}`}
          kind={parseMemoryKind(params.get("kind"))}
          startAdding={params.get("add") === "1"}
          onNavigate={navigate}
          {...(parts[1] === "review"
            ? { view: "review" as const }
            : params.get("view") === "map"
              ? { view: "map" as const }
              : {})}
          {...(entity ? { entity } : {})}
        />,
      );
    }
    case "search": {
      const q = new URLSearchParams(query).get("q") ?? "";
      return page(
        "Search",
        <LazySearchScreen
          initialQuery={q}
          autoFocus
          onOpen={(hit) => {
            if (hit.threadId) navigate(`/chat/${hit.threadId}`);
          }}
        />,
      );
    }
    case "goals":
      return page(
        "Goals",
        <LazyGoalsScreen
          key={new URLSearchParams(query).get("add") === "1" ? "add" : "goals"}
          startAdding={new URLSearchParams(query).get("add") === "1"}
          selectedGoalId={parts[1] ?? null}
          onOpenGoal={(goal) => navigate(`/goals/${goal.id}`)}
        />,
      );
    case "spaces": {
      // `/spaces` is the list (`?new=1` opens New Space, `#archived` scrolls to the archived
      // ones); `/spaces/<id>` is a Space's page. Off the sidebar, like `/goals/<id>`.
      const hash = route.split("#")[1];
      return page(
        "Spaces",
        parts[1] === undefined ? (
          <LazySpacesScreen
            key={new URLSearchParams(query).get("new") === "1" ? "new" : "list"}
            onNavigate={navigate}
            startAdding={new URLSearchParams(query).get("new") === "1"}
            {...(hash ? { anchor: hash } : {})}
          />
        ) : (
          <LazySpacePage
            key={parts[1]}
            spaceId={decodeURIComponent(parts[1])}
            onNavigate={navigate}
          />
        ),
      );
    }
    case "scheduled":
      return page(
        "Scheduled",
        <LazyScheduledScreen
          key={route}
          onNavigate={navigate}
          {...(new URLSearchParams(query).get("tab") === "runs"
            ? { initialTab: "runs" as const }
            : {})}
        />,
      );
    case "library": {
      const section = (LIBRARY_SECTIONS.find((s) => s.id === parts[1])?.id ??
        "documents") as LibrarySection;
      return page(
        "Library",
        <LazyLibraryScreen
          section={section}
          onSectionChange={(next) => navigate(`/library/${next}`)}
          renderThumbnail={renderLibraryThumbnail}
        />,
      );
    }
    case "overview": {
      // `/overview[?period=7d|30d|all][&filter=all|failed|automation|chat][#section]` is
      // "{persona} & you"; `/overview/run/<id>[?step=]` is a run's Timeline at full width
      // (agent-overview-2026 §3).
      if (parts[1] === "run" && parts[2] !== undefined) {
        return page(
          "Overview",
          <LazyOverviewRun
            runId={decodeURIComponent(parts[2])}
            {...(new URLSearchParams(query).get("step")
              ? { stepId: new URLSearchParams(query).get("step") as string }
              : {})}
            onBack={() => navigate("/overview")}
            onOpenRun={(child) => navigate(overviewRunHref(child))}
          />,
        );
      }
      const period = parseOverviewPeriod(query);
      const filter = parseRecentFilter(query);
      const anchor = overviewAnchor(route);
      return page(
        "Overview",
        <LazyOverviewScreen
          period={period}
          onPeriodChange={(next) => navigate(recentHref(next, filter))}
          onNavigate={navigate}
          route={route}
          {...(anchor === undefined ? {} : { anchor })}
          onTry={() => navigate("/chat")}
        />,
      );
    }
    case "inbox":
      return page(
        "Inbox",
        <LazyInboxScreen
          onOpen={(n) => {
            if (n.route) navigate(n.route);
          }}
        />,
      );
    default:
      return null;
  }
}

/** Turns the onboarding answers into workspace writes and remembers that onboarding is done. */
export async function completeOnboarding(
  platform: ShellPlatform,
  result: OnboardingResult,
  now: () => Date = () => new Date(),
  options: { rerun?: boolean; keepLan?: boolean } = {},
): Promise<void> {
  const call = (m: string, p: unknown, o?: { idempotencyKey?: string }) =>
    platform.gateway.call(m, p, o ?? {});
  const owner = result.owner;
  await writeOnboarding(call, {
    name: result.persona.name,
    creature: result.persona.creatureDescription || result.persona.creatureId,
    tagline: result.persona.tagline,
    ...(options.rerun ? { skipIdentity: true } : {}),
    ...(owner?.name.trim() ? { ownerName: owner.name.trim() } : {}),
    ...(owner?.timeZone.trim() ? { timeZone: owner.timeZone.trim() } : {}),
    ...(owner?.work.trim() ? { work: owner.work.trim() } : {}),
    ...(owner?.city.trim() ? { city: owner.city.trim() } : {}),
  });
  if (result.habits) await saveHabits(call, result.habits);
  if (result.nightShift) await saveNightShift(call);
  if (result.memory) await saveMemory(call, result.memory);
  // The mail and meetings decision screen (§7.5), when it was offered: one setting per switch.
  // Best effort: a failed write leaves that workflow off, the safe default, and the owner can
  // turn it on in Settings → Mail & meetings.
  if (result.mail !== undefined) {
    for (const [settingKey, value] of Object.entries(mailSettings(result.mail))) {
      // A re-run keeps the digest time the owner chose in Settings.
      if (options.rerun && settingKey === "mail.digest.time") continue;
      try {
        await call(
          "settings.set",
          { key: settingKey, value },
          { idempotencyKey: `onboarding:mail:${settingKey}:${now().getTime()}` },
        );
      } catch {
        // See above.
      }
    }
  }
  // "Make these searchable" (on unless the owner turned it off): the sources for what was
  // connected. A re-run only adds; it never switches a source the owner turned off back on.
  if (result.searchable !== false && !options.rerun) {
    await enableSearchSources(
      call,
      result.connectors.filter((c) => (c.status ?? "connected") === "connected").map((c) => c.type),
      now,
    );
  }
  await call(
    "settings.set",
    { key: ONBOARDED_KEY, value: now().toISOString() },
    { idempotencyKey: `onboarding:done:${now().getTime()}` },
  );
  // The You answers kept for a resumed onboarding must not outlive USER.md: leave only the step.
  await saveProgress(call, { step: "done", done: [] }).catch(() => undefined);
  if (!options.rerun) await greetMainChat(call, now);
  // A server this computer just claimed (design §3.6): last, since off can end this connection.
  if (options.keepLan !== undefined) await finishClaim(call, options.keepLan, now);
}

/**
 * The Done step promises "{name}'s first message" (#555): ask the Gateway to start the agent's
 * greeting in the main chat. The Gateway does nothing when the chat already has messages, and a
 * failure here (an older Gateway, a model error) never blocks finishing onboarding.
 */
export async function greetMainChat(
  call: (m: string, p: unknown, o?: { idempotencyKey?: string }) => Promise<unknown>,
  now: () => Date = () => new Date(),
): Promise<void> {
  try {
    const list = (await call("threads.list", { kind: "main" })) as {
      threads: { thread: { id: string } }[];
    };
    const main = list.threads[0]?.thread.id;
    if (main === undefined) return;
    await call(
      "chat.greet",
      { threadId: main },
      { idempotencyKey: `onboarding:greet:${main}:${now().getTime()}` },
    );
  } catch {
    // The chat still opens; the owner can say hello first.
  }
}

/** Waits between tries of the onboarded-flag read before the gate shows an error. */
const GATE_RETRY_MS = [500, 1500, 3000] as const;
/** Gateway phases where the shell's own offline and pairing UI must show while the gate loads. */
const GATE_SHELL_PHASES: ReadonlySet<string> = new Set([
  "pending",
  "denied",
  "error",
  "disconnected",
]);

type Gate = "loading" | "onboarding" | "ready" | "error";
type Persona = NonNullable<UiSlots["persona"]>;

/** `name` / `creature` from IDENTITY.md's frontmatter (quoted or bare YAML scalars). */
export function personaFromIdentity(content: string): Persona | null {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (fm === undefined) return null;
  const field = (key: string): string | undefined => {
    const raw = new RegExp(`^${key}:\\s*(.*)$`, "m").exec(fm)?.[1]?.trim();
    if (raw === undefined || raw === "") return undefined;
    if (raw.startsWith('"')) {
      try {
        return JSON.parse(raw) as string;
      } catch {
        return raw.slice(1, -1);
      }
    }
    return raw.replace(/^'(.*)'$/, "$1");
  };
  const name = field("name");
  if (!name) return null;
  const creature = field("creature");
  return creature ? { name, creature } : { name };
}

/** The agent's name and creature for the kit's cards, kept in step with IDENTITY.md. */
function useWorkspacePersona(platform: ShellPlatform): [Persona | null, () => void] {
  const [persona, setPersona] = useState<Persona | null>(null);
  const load = useMemo(
    () => () => {
      void (
        platform.gateway.call("memory.read", { path: "IDENTITY.md" }) as Promise<{
          content: string;
        }>
      )
        .then((r) => setPersona(personaFromIdentity(r.content)))
        .catch(() => undefined);
    },
    [platform],
  );
  useEffect(() => {
    void platform.gateway.getStatus().then(
      (s) => s.phase === "paired" && load(),
      () => undefined,
    );
    // Status arrives on every health check; read IDENTITY.md again only when pairing begins.
    let paired = false;
    const offStatus = platform.gateway.onStatus((s) => {
      if (s.phase === "paired" && !paired) load();
      paired = s.phase === "paired";
    });
    const offEvent = platform.gateway.onEvent((e) => {
      if (
        e.event === "memory.file.changed" &&
        (e.payload as { path?: string }).path === "IDENTITY.md"
      ) {
        load();
      }
    });
    return () => {
      offStatus();
      offEvent();
    };
  }, [platform, load]);
  return [persona, load];
}

/**
 * The owner's region format for numbers, dates and times (A12): macOS's on the desktop, the
 * browser's language on the web. Settings → Appearance → Language and region can override it.
 */
function useSystemLocale(platform: ShellPlatform): string | null {
  const [locale, setLocale] = useState<string | null>(() => globalThis.navigator?.language ?? null);
  useEffect(() => {
    let live = true;
    void platform.locale?.get().then(
      (l) => live && setLocale(l.system),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [platform]);
  return locale;
}

/** macOS Reduce Transparency / Increase Contrast from the desktop main (redesign §3.4, §8). */
function useSystemAppearance(platform: ShellPlatform): SystemAppearance | null {
  const [appearance, setAppearance] = useState<SystemAppearance | null>(null);
  useEffect(() => {
    const port = platform.systemAppearance;
    if (!port) return;
    let live = true;
    void port.get().then(
      (a) => live && setAppearance(a),
      () => undefined,
    );
    const off = port.on((a) => setAppearance(a));
    return () => {
      live = false;
      off();
    };
  }, [platform]);
  return appearance;
}

export function PsycheApp({ platform }: { platform: ShellPlatform }): ReactElement {
  const client = useMemo(
    () =>
      kitClient(platform.gateway, platform.passkeys, platform.helper?.touchId, platform.password),
    [platform],
  );
  // The screens load on demand; fetch them in idle time so the first visit shows no fallback.
  useEffect(() => prefetchScreens(), []);
  // Messages typed while a remote Host is unreachable wait here and go out on reconnect, once.
  const outbox = useMemo(
    () =>
      platform.chrome?.remote
        ? new ChatOutbox(
            {
              get: (k) => platform.storage.get(k),
              set: (k, v) => platform.storage.set(k, v),
              // The main window and Settings share this store: each hears the other's writes.
              onChange: (key, cb) => {
                const h = (e: StorageEvent) => {
                  if (e.key === key) cb();
                };
                window.addEventListener("storage", h);
                return () => window.removeEventListener("storage", h);
              },
            },
            // Nothing is sent until this computer's device id for the Gateway is known, so a
            // queue from before "Forget and pair again" is dropped, not sent as the new device.
            { requireOwner: true },
          )
        : undefined,
    [platform],
  );
  useEffect(() => {
    if (!outbox) return;
    let live = true;
    const bind = () =>
      void platform.gateway.deviceId?.().then(
        (id) => {
          if (live && id !== undefined) outbox.bindOwner(id);
        },
        () => undefined,
      );
    bind();
    const off = platform.gateway.onStatus((s) => {
      if (s.phase === "paired") bind();
    });
    return () => {
      live = false;
      off();
    };
  }, [outbox, platform]);
  const remotePresence = useRemotePresence(platform);
  const systemLocale = useSystemLocale(platform);
  const systemAppearance = useSystemAppearance(platform);
  const [gate, setGate] = useState<Gate>("loading");
  const [error, setError] = useState<string | null>(null);
  const [persona, reloadPersona] = useWorkspacePersona(platform);
  const claimLan = useClaimLanChoice(platform, gate === "onboarding");

  // Once the Gateway has been unreachable or unapproved, the shell stays up until it is paired:
  // the transient connecting/challenge/verifying phases of each retry must not swap the body.
  const [shellLatched, setShellLatched] = useState(false);
  const noteGatePhase = (phase: string) => {
    if (GATE_SHELL_PHASES.has(phase)) setShellLatched(true);
    else if (phase === "paired") setShellLatched(false);
  };
  const [gateNonce, setGateNonce] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: gateNonce re-runs the check (Retry)
  useEffect(() => {
    let cancelled = false;
    let run = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      const status = await platform.gateway.getStatus();
      if (!cancelled) noteGatePhase(status.phase);
      if (status.phase !== "paired") return;
      const res = (await platform.gateway.call("settings.get", { keys: [ONBOARDED_KEY] })) as {
        settings: Record<string, unknown>;
      };
      if (!cancelled) setGate(res.settings[ONBOARDED_KEY] ? "ready" : "onboarding");
    };
    // A failed read retries a few times with backoff, then shows an error with Retry: the app
    // never opens (and the main chat never greets) before the gate is known.
    const retry = async () => {
      const mine = ++run;
      for (let attempt = 0; ; attempt++) {
        try {
          await check();
          return;
        } catch {
          if (cancelled || mine !== run) return;
          const wait = GATE_RETRY_MS[attempt];
          if (wait === undefined) {
            setGate("error");
            return;
          }
          await new Promise<void>((resolve) => {
            timer = setTimeout(resolve, wait);
          });
          if (cancelled || mine !== run) return;
        }
      }
    };
    void retry();
    let paired = false;
    const off = platform.gateway.onStatus((s) => {
      if (!cancelled) noteGatePhase(s.phase);
      if (s.phase === "paired" && !paired) void retry();
      paired = s.phase === "paired";
    });
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      off();
    };
  }, [platform, gateNonce]);

  const slots = useMemo<ShellSlots>(
    () => ({
      chat: (threadId, ctx) => <KitChat threadId={threadId} ctx={ctx} />,
      section: (route, navigate) =>
        onboardingRoute(route, navigate, platform, (r) =>
          completeOnboarding(platform, r, undefined, { rerun: true }),
        ) ??
        lazySettingsRoute(route, navigate, platform) ??
        screenRoute(route, navigate),
      agentSheet: (p) => <RoutedAgentSheet {...p} />,
      // The 2026 sidebar (redesign §5.1); the compact drawer shows its threads alone (§5.11).
      // The update banner sits above the sidebar when a verified update is ready (desktop, macOS).
      sidebar: (p) => (
        <div className="flex h-full min-h-0 flex-col">
          <UpdateBanner {...(platform.app?.update ? { port: platform.app.update } : {})} />
          <div className="flex min-h-0 flex-1 flex-col">
            <ConnectedSidebar
              route={p.route}
              onNavigate={p.navigate}
              activeThreadId={p.threadId}
              onOpenThread={p.onOpenThread}
              onNewSideChat={p.onNew}
              width={p.width}
              onWidthChange={p.onWidthChange}
              mode={p.mode}
              onModeChange={p.onModeChange}
              onOpenSearch={p.onOpenSearch}
              {...(p.header ? { header: p.header } : {})}
            />
          </div>
        </div>
      ),
      threadList: ({ threadId, onOpen, onNew }) => (
        <ThreadList activeThreadId={threadId} onOpen={onOpen} onNewSideChat={onNew} />
      ),
      // One search surface for ⌘K and the Search destination (§5.5).
      palette: ({ open, onClose, navigate, actions, onOpenInSideChat }) => (
        <CommandPalette
          open={open}
          onOpenChange={(o) => {
            if (!o) onClose();
          }}
          onNavigate={navigate}
          actions={actions}
          onOpenInSideChat={onOpenInSideChat}
        />
      ),
      // The Files pane renders the viewers (§3.7, P4); other panes keep the shell's views.
      pane: (pane, ctx) =>
        pane.pane === "sidechat" && pane.target ? (
          // A side chat beside the view; expanding opens it full screen and closes the pane.
          <SideChatPane
            threadId={pane.target}
            onExpand={() => {
              ctx.dispatch({ type: "close", paneId: pane.paneId });
              ctx.navigate(`/chat/${pane.target}`);
            }}
          />
        ) : pane.pane === "files" ? (
          <LazyFilesPane target={pane.target} navigate={ctx.navigate} />
        ) : pane.pane === "artifact" && (pane.artifactId ?? pane.target) ? (
          // The output canvas (chat-experience-2026 §4.2): one pane, its artifact swapped in.
          <LazyCanvas
            artifactId={(pane.artifactId ?? pane.target) as string}
            threadId={ctx.threadId}
            onOpen={(id, title) => ctx.dispatch(openArtifactAction(id, title))}
          />
        ) : null,
    }),
    [platform],
  );

  let body: ReactNode;
  if (gate === "onboarding") {
    body = (
      <div className="flex h-dvh flex-col" data-testid="onboarding">
        <TitleBar chrome={platform.chrome}>
          <span className="title">{t("web.onboarding.title")}</span>
        </TitleBar>
        <main
          className="flex min-h-0 flex-1 flex-col overflow-auto"
          data-testid="onboarding-scroll"
        >
          {error ? (
            <p
              role="alert"
              className="mx-auto mt-4 w-full max-w-4xl px-6 text-danger-text sm:px-10"
            >
              {error}
            </p>
          ) : null}
          <ClaimLanChoice keepLan={claimLan.keepLan} onChange={claimLan.setKeepLan} />
          <FirstRun
            platform={platform}
            mode="first"
            onComplete={(result) => {
              completeOnboarding(
                platform,
                result,
                undefined,
                claimLan.keepLan === null ? {} : { keepLan: claimLan.keepLan },
              ).then(
                () => {
                  reloadPersona();
                  // The folders needed a card that cannot be answered here: land on File access.
                  if (result.openFileAccess) {
                    try {
                      globalThis.history?.pushState(null, "", "/settings/files");
                    } catch {
                      // The shell then opens on the main chat.
                    }
                  }
                  // A "Try next" button on Done picked where to land (the default is the chat).
                  if (result.openAfter === "search" || result.openAfter === "home") {
                    try {
                      globalThis.history?.pushState(null, "", `/${result.openAfter}`);
                    } catch {
                      // The shell then opens on the main chat.
                    }
                  }
                  setGate("ready");
                },
                (err: unknown) =>
                  setError(t("web.onboarding.saveError", { error: describeError(err) })),
              );
            }}
          />
          {/* Below the flow, not above step 1: most owners never need it (S22). */}
          <ServerSetupEntry platform={platform} />
        </main>
      </div>
    );
  } else if (gate === "error") {
    body = (
      <div
        className="flex h-dvh flex-col items-center justify-center gap-4 bg-canvas px-6"
        data-testid="gate-error"
      >
        <p role="alert" className="max-w-md text-center text-label-secondary">
          {t("web.gate.error")}
        </p>
        <button
          type="button"
          className="rounded-md border border-separator px-4 py-2 text-label-primary"
          onClick={() => {
            setGate("loading");
            setGateNonce((n) => n + 1);
          }}
        >
          {t("web.gate.retry")}
        </button>
      </div>
    );
  } else if (gate === "loading" && !shellLatched) {
    // Not known yet whether onboarding is done: a neutral splash, never the app (its empty main
    // chat would greet before the owner has set anything up).
    body = (
      <div
        className="flex h-dvh items-center justify-center bg-canvas"
        role="status"
        aria-busy="true"
        aria-label={t("web.gate.loading")}
        data-testid="gate-loading"
      />
    );
  } else {
    // While the Gateway is unreachable or waiting for approval the shell shows its offline and
    // pairing banners; it is the same app.
    body = <ShellApp platform={platform} slots={slots} />;
  }
  const uiSlots = useMemo<UiSlots>(
    () => ({
      ...(persona ? { persona } : {}),
      // Soul & Memory's file editor: the viewers' Markdown editor (Rich / Source / Diff).
      renderEditor: renderLazyMarkdownEditor,
      // The desktop session refuses navigator.clipboard; copy goes through main (#507).
      ...(platform.clipboard ? { writeClipboard: platform.clipboard.writeText } : {}),
      // Connector sign-ins open in the default browser; app windows refuse window.open (#505).
      ...(platform.external ? { openExternal: platform.external.open } : {}),
      // A cited passage opens in Mail or Finder through main, which resolves the target itself.
      ...(platform.sources ? { openSource: platform.sources.open } : {}),
      // A Touch ID card the window cannot confirm yet: start the helper or register its key.
      ...(platform.helper ? { touchIdFix: (fix) => fixTouchId(platform, fix) } : {}),
      ...(platform.helper?.touchId || platform.password ? { touchIdOnceOnly: true } : {}),
      ...(platform.password ? { passwordPresence: true } : {}),
      // Windows: Settings → Sandbox PC turns it on through main (elevated install, image download).
      ...(platform.sandboxPc ? { sandboxPc: platform.sandboxPc } : {}),
      // A risky card on a remote window needs this computer's own passkey, or says to answer on the Host.
      ...(remotePresence ? { remotePresence } : {}),
    }),
    [persona, platform, remotePresence],
  );
  return (
    <GatewayProvider client={client} {...(outbox ? { outbox } : {})}>
      {/* Appearance (theme, contrast, reduce motion) and the kit's toasts (docs/a11y-audit.md A1, A2). */}
      <AppearanceProvider systemLocale={systemLocale} system={systemAppearance}>
        <UiSlotsProvider value={uiSlots}>
          {body}
          {/* The desktop's helper notice: offline → one dismissable banner with Reconnect. */}
          <DesktopHelperBanner platform={platform} />
          <Toaster />
          {/* The startup splash is the main window's first content (#539). */}
          <ConnectedStartupSplash platform={platform} />
        </UiSlotsProvider>
      </AppearanceProvider>
    </GatewayProvider>
  );
}
