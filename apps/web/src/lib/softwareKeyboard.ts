type VirtualKeyboard = EventTarget & {
  readonly boundingRect: Pick<DOMRectReadOnly, "height">;
  readonly overlaysContent: boolean;
};

type KeyboardWindow = Pick<Window, "innerHeight" | "visualViewport"> & {
  readonly innerWidth?: number;
  readonly addEventListener?: Window["addEventListener"];
  readonly removeEventListener?: Window["removeEventListener"];
  readonly matchMedia?: Window["matchMedia"];
  readonly document?: Pick<Document, "documentElement">;
  readonly navigator: Partial<Pick<Navigator, "maxTouchPoints">> & {
    readonly virtualKeyboard?: VirtualKeyboard;
  };
};

const KEYBOARD_THRESHOLD = 150;
const RESIZED_CLOSE_TOLERANCE = 110;

function viewportSnapshot(viewport: VisualViewport) {
  return {
    width: Math.round(viewport.width),
    height: Math.round(viewport.height),
    scale: viewport.scale,
  };
}

function isTouchKeyboardWindow(win: KeyboardWindow): boolean {
  return (
    (win.navigator.maxTouchPoints ?? 0) > 0 ||
    (win.matchMedia?.("(pointer: coarse)").matches ?? false)
  );
}

export function createSoftwareKeyboardStore(win: KeyboardWindow | undefined, isDesktop: boolean) {
  const listeners = new Set<() => void>();
  let viewportOpen = false;
  let resizedOpen = false;
  let resizedOpenFromDocument = false;
  const viewport = isDesktop ? undefined : win?.visualViewport;
  const keyboard = isDesktop ? undefined : win?.navigator.virtualKeyboard;
  let previous = viewport ? viewportSnapshot(viewport) : undefined;
  let baselineWidth = win ? Math.round(win.innerWidth ?? viewport?.width ?? 0) : 0;
  let baselineHeight = win ? Math.round(win.innerHeight) : 0;

  const getSnapshot = () => {
    // Chromium can expose the API while withholding geometry outside overlay mode.
    // Keep the browser's automatic viewport resizing instead of enabling overlays.
    if (keyboard && (keyboard.overlaysContent || keyboard.boundingRect.height > 0)) {
      return keyboard.boundingRect.height > 0;
    }
    return viewportOpen || resizedOpen;
  };

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const syncResizedLayout = (): boolean => {
    if (!win) return false;
    const previousResizedOpen = resizedOpen;
    const width = Math.round(win.innerWidth ?? viewport?.width ?? baselineWidth);
    const height = Math.round(win.innerHeight);

    if (width !== baselineWidth || !isTouchKeyboardWindow(win)) {
      baselineWidth = width;
      baselineHeight = height;
      resizedOpen = false;
      resizedOpenFromDocument = false;
    } else if (!resizedOpen && baselineHeight - height > KEYBOARD_THRESHOLD) {
      resizedOpen = true;
      resizedOpenFromDocument = false;
    } else if (
      resizedOpen &&
      height >= baselineHeight - RESIZED_CLOSE_TOLERANCE &&
      (!resizedOpenFromDocument || height > baselineHeight + 50)
    ) {
      resizedOpen = false;
      resizedOpenFromDocument = false;
      baselineHeight = height;
    } else if (!resizedOpen && baselineHeight - height <= KEYBOARD_THRESHOLD) {
      baselineHeight = height;
    }

    return resizedOpen !== previousResizedOpen;
  };

  const onViewportResize = () => {
    if (!viewport || !win) return;
    const current = viewportSnapshot(viewport);
    // Adapted from Ionic's keyboard assist, MIT, Copyright (c) 2015-present Drifty Co.
    // https://github.com/ionic-team/ionic-framework/blob/main/core/src/utils/keyboard/keyboard.ts
    const scaledHeightDifference = previous
      ? (previous.height - current.height) * current.scale
      : 0;
    if (Math.abs(current.height - win.innerHeight / current.scale) <= 1) {
      viewportOpen = false;
    } else if (
      !viewportOpen &&
      previous?.width === current.width &&
      scaledHeightDifference > KEYBOARD_THRESHOLD
    ) {
      viewportOpen = true;
    }
    previous = current;
    syncResizedLayout();
    notify();
  };

  const onWindowResize = () => {
    if (syncResizedLayout()) notify();
  };

  const subscribe = (listener: () => void) => {
    if (isDesktop || !win) return () => {};
    if (listeners.size === 0) {
      baselineWidth = Math.round(win.innerWidth ?? viewport?.width ?? 0);
      baselineHeight = Math.round(win.innerHeight);
      if (viewport) {
        previous = viewportSnapshot(viewport);
        // A composer can mount after the keyboard has already opened.
        viewportOpen = win.innerHeight - previous.height * previous.scale > KEYBOARD_THRESHOLD;
        viewport.addEventListener("resize", onViewportResize);
      }
      resizedOpenFromDocument =
        !viewportOpen && win.document?.documentElement?.dataset?.softwareKeyboard === "open";
      resizedOpen = resizedOpenFromDocument;
      win.addEventListener?.("resize", onWindowResize);
      keyboard?.addEventListener("geometrychange", notify);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        viewport?.removeEventListener("resize", onViewportResize);
        win.removeEventListener?.("resize", onWindowResize);
        keyboard?.removeEventListener("geometrychange", notify);
      }
    };
  };

  return { getSnapshot, subscribe };
}
