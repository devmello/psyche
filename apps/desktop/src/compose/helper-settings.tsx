import { DevicesSection, MacHelperStatusRow } from "@psyche/ui";
import type { ReactElement } from "react";
import type { ShellPlatform } from "../shell/platform.ts";
import { useMacHelper, useThisDeviceId } from "./helper.tsx";

/** Settings → Devices on the desktop: the helper's launch state above the Gateway's nodes. */
export function DesktopDevicesSettings({ platform }: { platform: ShellPlatform }): ReactElement {
  const helper = useMacHelper(platform);
  const deviceId = useThisDeviceId(platform);
  // "Restart helper": main's launcher starts it again (the Mac helper or the Windows helper).
  const launch = platform.helper?.launch?.bind(platform.helper);
  return (
    <div className="flex flex-col gap-4">
      {helper ? (
        <MacHelperStatusRow state={helper} {...(launch ? { onRestart: launch } : {})} />
      ) : null}
      <DevicesSection
        {...(deviceId === undefined ? {} : { thisDeviceId: deviceId })}
        {...(platform.helper?.touchId ? { touchId: platform.helper.touchId } : {})}
      />
    </div>
  );
}
