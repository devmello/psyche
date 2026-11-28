import { useEffect, useMemo, useState } from "react";
import { onPasskeysChanged } from "../lib/passkey-state.ts";
import type { PasskeyCall } from "../lib/webauthn.ts";
import type { ShellPlatform } from "../shell/platform.ts";

/**
 * Touch ID for approvals on a client of another computer's Gateway (remote-gateway design §6.2,
 * R2). A card that needs presence (a purchase, a credential fill, a host command, a security
 * change) is approved here with a passkey made on this computer, whose Touch ID prompt the
 * Gateway's own site shows. Without one the card says "Answer on <host>". Ordinary approvals
 * never need it (owner decision G3).
 */

function call(platform: ShellPlatform): PasskeyCall {
  return (method, params) => platform.gateway.call(method, params);
}

/** What the approval card needs to know: the Host's name and whether this computer has a passkey. */
export function useRemotePresence(
  platform: ShellPlatform,
): { hostName: string; hasPasskey: boolean } | undefined {
  const hostName = platform.chrome?.remote?.hostName;
  const supported = hostName !== undefined && platform.passkeys !== undefined;
  const [hasPasskey, setHasPasskey] = useState(false);
  useEffect(() => {
    if (!supported) return;
    let live = true;
    const load = () => {
      void call(platform)("passkeys.list", {}).then(
        (r) => live && setHasPasskey(((r as { passkeys?: unknown[] }).passkeys ?? []).length > 0),
        () => live && setHasPasskey(false),
      );
    };
    load();
    const offStatus = platform.gateway.onStatus((s) => {
      if (s.phase === "paired") load();
    });
    const offChange = onPasskeysChanged(load);
    window.addEventListener("focus", load);
    return () => {
      live = false;
      offStatus();
      offChange();
      window.removeEventListener("focus", load);
    };
  }, [platform, supported]);
  return useMemo(
    () => (hostName === undefined ? undefined : { hostName, hasPasskey: supported && hasPasskey }),
    [hostName, hasPasskey, supported],
  );
}
