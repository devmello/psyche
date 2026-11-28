// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScreenAskRegion } from "../../src/compose/ScreenAsk.tsx";
import { DictationHud } from "../../src/renderer/dictation-hud.tsx";

afterEach(cleanup);

// The screen-ask panel and quick entry are mounted by screen-ask.test.tsx and
// quick-entry-panel.test.tsx; these two cover the other panel windows.
describe("panel windows mount from the narrow entry", () => {
  it("mounts the region overlay", () => {
    render(<ScreenAskRegion bridge={{ region: vi.fn() } as never} />);
    expect(screen.getByTestId("screen-ask-region")).toBeTruthy();
  });

  it("mounts the dictation HUD and shows what main sends", () => {
    let onState: (s: unknown) => void = () => {};
    (window as unknown as { psyche: unknown }).psyche = {
      dictation: {
        onState: (cb: (s: unknown) => void) => {
          onState = cb;
          return () => {};
        },
        onCapture: () => () => {},
        sendAudio: vi.fn(),
        captured: vi.fn(),
      },
    };
    render(<DictationHud />);
    expect(screen.queryByRole("status")).toBeNull();
    act(() => onState({ phase: "message", text: "Nothing to dictate into" }));
    expect(screen.getByRole("status").textContent).toContain("Nothing to dictate into");
  });
});
