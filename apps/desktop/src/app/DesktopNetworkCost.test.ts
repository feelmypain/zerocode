import { assert, describe, it } from "@effect/vitest";

import { isMeteredNetworkManagerState, isMeteredWindowsCost } from "./DesktopNetworkCost.ts";

describe("DesktopNetworkCost", () => {
  it("reads the Windows connection cost", () => {
    assert.isFalse(isMeteredWindowsCost("Unrestricted False False\r\n"));
    assert.isTrue(isMeteredWindowsCost("Fixed False False\r\n"));
    assert.isTrue(isMeteredWindowsCost("Variable False False\r\n"));
    assert.isTrue(isMeteredWindowsCost("Unrestricted True False\r\n"));
    assert.isTrue(isMeteredWindowsCost("Unrestricted False True\r\n"));
    // Nothing is printed without a connection profile.
    assert.isFalse(isMeteredWindowsCost(""));
  });

  it("reads NetworkManager's metered state, guesses included", () => {
    assert.isTrue(isMeteredNetworkManagerState("u 1\n"));
    assert.isTrue(isMeteredNetworkManagerState("u 3\n"));
    for (const state of ["u 0\n", "u 2\n", "u 4\n", ""]) {
      assert.isFalse(isMeteredNetworkManagerState(state));
    }
  });
});
