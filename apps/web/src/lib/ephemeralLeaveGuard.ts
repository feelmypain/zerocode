import type { ScopedThreadRef } from "@zerocode/contracts";

import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { isThreadRoutePathname } from "../threadRoutes";

export function shouldBlockLeavingEphemeralThread(input: {
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly isEphemeralServerThread: boolean;
  readonly currentPathname: string;
  readonly nextPathname: string;
}): boolean {
  if (!input.isEphemeralServerThread || input.activeThreadRef === null) {
    return false;
  }
  if (input.currentPathname === input.nextPathname) {
    return false;
  }
  if (isAppModalPage(input.nextPathname)) {
    return false;
  }
  if (isThreadRoutePathname(input.nextPathname, input.activeThreadRef)) {
    return false;
  }
  return true;
}
