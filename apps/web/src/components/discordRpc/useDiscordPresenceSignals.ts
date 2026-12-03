import { useEffect, useState } from "react";

export function useWindowFocus(): boolean {
  const [isWindowFocused, setIsWindowFocused] = useState(() =>
    typeof document === "undefined"
      ? true
      : document.visibilityState === "visible" && document.hasFocus(),
  );

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- subscribes to browser focus and visibility changes for Discord Rich Presence
  useEffect(() => {
    const syncFocus = () => {
      setIsWindowFocused(document.visibilityState === "visible" && document.hasFocus());
    };
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    document.addEventListener("visibilitychange", syncFocus);
    return () => {
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      document.removeEventListener("visibilitychange", syncFocus);
    };
  }, []);

  return isWindowFocused;
}

export function useUserIdle(idleTimeoutMs: number): boolean {
  const [idleState, setIdleState] = useState<{
    readonly timeoutMs: number;
    readonly idle: boolean;
  }>({ timeoutMs: 0, idle: false });

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- maintains a single resettable inactivity timer for Discord Rich Presence idle detection
  useEffect(() => {
    if (idleTimeoutMs <= 0) return;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const armTimer = () => {
      if (timerId !== null) clearTimeout(timerId);
      timerId = setTimeout(() => {
        setIdleState({ timeoutMs: idleTimeoutMs, idle: true });
      }, idleTimeoutMs);
    };
    const handleActivity = () => {
      setIdleState((current) =>
        current.idle || current.timeoutMs !== idleTimeoutMs
          ? { timeoutMs: idleTimeoutMs, idle: false }
          : current,
      );
      armTimer();
    };
    armTimer();
    window.addEventListener("pointerdown", handleActivity, { passive: true });
    window.addEventListener("keydown", handleActivity, { passive: true });
    return () => {
      if (timerId !== null) clearTimeout(timerId);
      window.removeEventListener("pointerdown", handleActivity);
      window.removeEventListener("keydown", handleActivity);
    };
  }, [idleTimeoutMs]);

  return idleTimeoutMs > 0 && idleState.timeoutMs === idleTimeoutMs && idleState.idle;
}
