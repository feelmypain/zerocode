import * as HostProcess from "@zerocode/shared/HostProcess";
import { windowsPowerShellPath } from "@zerocode/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class DesktopNetworkCost extends Context.Service<
  DesktopNetworkCost,
  {
    /** False when the system cannot say. */
    readonly isMetered: Effect.Effect<boolean>;
  }
>()("@zerocode/desktop/app/DesktopNetworkCost") {}

const commandOptions = { stdin: "ignore", stderr: "ignore", forceKillAfter: "1 second" } as const;

// WinRT types load only in Windows PowerShell 5.1, not pwsh. Prints e.g. "Unrestricted False False"
// (cost type, roaming, over data limit), or nothing when no profile has internet access.
const windowsCostScript =
  "$null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]; " +
  "$p = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile(); " +
  "if ($p) { $c = $p.GetConnectionCost(); '{0} {1} {2}' -f $c.NetworkCostType, $c.Roaming, $c.OverDataLimit }";

/** @public */
export function isMeteredWindowsCost(output: string): boolean {
  const [costType, roaming, overDataLimit] = output.trim().split(" ");
  return (
    costType === "Fixed" ||
    costType === "Variable" ||
    roaming === "True" ||
    overDataLimit === "True"
  );
}

/** NMMetered: 1 is yes and 3 is guess-yes; 0, 2 and 4 are unknown, no and guess-no. @public */
export function isMeteredNetworkManagerState(output: string): boolean {
  return /^u [13]$/.test(output.trim());
}

const networkManagerMeteredQuery = ChildProcess.make(
  "busctl",
  [
    "get-property",
    "org.freedesktop.NetworkManager",
    "/org/freedesktop/NetworkManager",
    "org.freedesktop.NetworkManager",
    "Metered",
  ],
  commandOptions,
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const windowsCostQuery = ChildProcess.make(
    windowsPowerShellPath(env),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsCostScript],
    commandOptions,
  );

  const query =
    platform === "win32"
      ? spawner.string(windowsCostQuery).pipe(Effect.map(isMeteredWindowsCost))
      : platform === "linux"
        ? spawner.string(networkManagerMeteredQuery).pipe(Effect.map(isMeteredNetworkManagerState))
        : Effect.succeed(false);

  return DesktopNetworkCost.of({
    isMetered: query.pipe(
      // Windows PowerShell often needs several seconds to cold-start.
      Effect.timeout("15 seconds"),
      Effect.orElseSucceed(() => false),
      Effect.withSpan("DesktopNetworkCost.isMetered"),
    ),
  });
});

export const layer = Layer.effect(DesktopNetworkCost, make);
