/**
 * The narrow entry for the always-warm panel windows (screen ask, region overlay, dictation HUD,
 * quick entry; docs/design/lightweight-2026.md). Each panel is its own renderer process, so what
 * its entry imports is parsed again there: the `@psyche/ui` barrel pulls in every screen, the
 * block renderers and the markdown stack. A panel imports from here instead, and gets only the
 * providers, the data hooks, the language loader and the screen-ask views.
 */
export {
  type ConnectionState,
  type GatewayClient,
  type GatewayEvent,
  GatewayRequestError,
} from "./data/client.ts";
export { useSettings, useThread } from "./data/hooks.ts";
export { GatewayProvider, useStore } from "./data/provider.tsx";
export { isLocaleLoaded, loadLocale } from "./i18n/catalogues.ts";
export { t } from "./i18n/core.ts";
export { describeError } from "./i18n/errors.ts";
export {
  canonicalLocale,
  type MessageLocale,
  messageLocaleFor,
  runtimeLocale,
} from "./i18n/locale.ts";
export {
  type ScreenAskAnswer,
  type ScreenAskCaptureView,
  type ScreenAskDictation,
  ScreenAskRegionView,
  type ScreenAskRegionViewProps,
  ScreenAskView,
  type ScreenAskViewProps,
} from "./screen-ask/ScreenAskView.tsx";
export { AppearanceProvider, type AppearanceProviderProps } from "./shell/AppearanceProvider.tsx";
export { type UiSlots, UiSlotsProvider } from "./slots.tsx";
export { mentionsScreen } from "./voice/phrases.ts";
export { readVoiceSettings, VOICE_DEFAULTS, type VoiceSettings } from "./voice/settings.ts";
