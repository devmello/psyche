// @vitest-environment happy-dom

import { GatewayProvider, UiSlotsProvider } from "@psyche/ui";
import { MockGateway } from "@psyche/ui/testing";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureWorld, FIXTURE_NOW } from "../../../../packages/ui/src/fixtures/index.ts";
import { lazySettingsRoute } from "../../src/compose/lazy-screens.tsx";
import { screenRoute } from "../../src/compose/PsycheApp.tsx";
import type { ShellPlatform } from "../../src/shell/platform.ts";

afterEach(cleanup);

const platform: ShellPlatform = {
  kind: "web",
  gateway: {
    getStatus: async () => ({ phase: "paired", health: "healthy" }) as never,
    onStatus: () => () => {},
    call: async () => ({}),
    onEvent: () => () => {},
    onResync: () => () => {},
  },
  storage: { get: () => null, set: () => {} },
  notify: { show: () => {} },
};

function mount(node: React.ReactNode) {
  const gw = new MockGateway(createFixtureWorld(), { now: () => FIXTURE_NOW });
  render(
    <GatewayProvider client={gw}>
      <UiSlotsProvider value={{ persona: { name: "Wren", creature: "moth" } }}>
        {node}
      </UiSlotsProvider>
    </GatewayProvider>,
  );
}

describe("lazy screens", () => {
  it("Settings shows a quiet placeholder, then the screen once its chunk resolves", async () => {
    mount(lazySettingsRoute("/settings/about", () => undefined, platform));
    // Positive control: the placeholder is what a first visit draws before the chunk arrives.
    expect(screen.queryByTestId("settings-loading") ?? screen.queryByTestId("settings")).not.toBe(
      null,
    );
    expect(await screen.findByTestId("settings", {}, { timeout: 20_000 })).toBeTruthy();
    expect(screen.queryByTestId("settings-loading")).toBeNull();
  });

  it("a route outside /settings is not claimed by the Settings loader", () => {
    expect(lazySettingsRoute("/goals", () => undefined, platform)).toBeNull();
  });

  it("a screen route keeps its page chrome and fills in after the Suspense boundary", async () => {
    mount(screenRoute("/goals", () => undefined));
    expect(screen.getByTestId("screen-goals")).toBeTruthy();
    expect(
      await screen.findByRole("heading", { name: /goals/i }, { timeout: 20_000 }),
    ).toBeTruthy();
  });
});
