import { describe, expect, it, vi } from "vite-plus/test";

import {
  readVisualViewportBounds,
  trackVisualViewport,
  type VisualViewportWindow,
} from "./visualViewport";

function createFakeStyle() {
  const properties = new Map<string, string>();
  return {
    properties,
    setProperty: (name: string, value: string) => {
      properties.set(name, value);
    },
    removeProperty: (name: string) => {
      properties.delete(name);
      return "";
    },
    getPropertyValue: (name: string) => properties.get(name) ?? "",
  };
}

function createFakeDocument(activeElement: Element | null = null) {
  const events = new EventTarget();
  const style = createFakeStyle();
  const dataset: Record<string, string | undefined> = {};
  const documentElement = { style, dataset, scrollTop: 0 };
  const body = { scrollTop: 0 };
  return {
    style,
    dataset,
    document: Object.assign(events, {
      documentElement,
      body,
      activeElement,
    }) as unknown as Document,
    setActiveElement: (element: Element | null) => {
      Object.assign(events, { activeElement: element });
    },
  };
}

function createFixture(
  options: {
    width?: number;
    height?: number;
    touch?: boolean;
    native?: boolean;
    overlay?: boolean;
    desktop?: boolean;
  } = {},
) {
  const width = options.width ?? 390;
  const height = options.height ?? 844;
  const viewport = Object.assign(new EventTarget(), {
    width,
    height,
    offsetTop: 0,
    offsetLeft: 0,
    scale: 1,
  });
  const virtualKeyboard = Object.assign(new EventTarget(), {
    boundingRect: { height: 0 },
    overlaysContent: options.overlay ?? false,
  });
  const fakeDoc = createFakeDocument();
  const scrollTo = vi.fn((_x: number, y: number) => {
    win.scrollY = y;
  });
  const pendingFrames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  let scheduledFrames = 0;
  const windowTarget = new EventTarget();
  const win = Object.assign(windowTarget, {
    innerWidth: width,
    innerHeight: height,
    scrollX: 0,
    scrollY: 0,
    scrollTo,
    visualViewport: viewport,
    document: fakeDoc.document,
    navigator: {
      maxTouchPoints: options.touch ? 5 : 0,
      ...(options.native ? { virtualKeyboard } : {}),
    },
    matchMedia: (query: string) =>
      ({
        matches: Boolean(options.touch && query.includes("coarse")),
      }) as MediaQueryList,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      scheduledFrames++;
      const id = nextFrameId++;
      pendingFrames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      pendingFrames.delete(id);
    },
    getComputedStyle: () => ({ overflowY: "visible", position: "static" }) as CSSStyleDeclaration,
  }) as unknown as VisualViewportWindow & {
    innerWidth: number;
    innerHeight: number;
    scrollX: number;
    scrollY: number;
  };

  const stop = trackVisualViewport(win, options.desktop ?? false);

  const resizeViewport = (
    next: Partial<{ width: number; height: number; offsetTop: number; scale: number }>,
  ) => {
    Object.assign(viewport, next);
    viewport.dispatchEvent(new Event("resize"));
  };
  const scrollViewport = (offsetTop: number) => {
    viewport.offsetTop = offsetTop;
    viewport.dispatchEvent(new Event("scroll"));
  };
  const resizeWindow = (nextWidth: number, nextHeight: number) => {
    win.innerWidth = nextWidth;
    win.innerHeight = nextHeight;
    viewport.width = nextWidth;
    viewport.height = nextHeight;
    windowTarget.dispatchEvent(new Event("resize"));
  };
  const geometry = (keyboardHeight: number) => {
    virtualKeyboard.boundingRect.height = keyboardHeight;
    virtualKeyboard.dispatchEvent(new Event("geometrychange"));
  };
  const dispatchFocusIn = () => {
    fakeDoc.document.dispatchEvent(new Event("focusin"));
  };
  const dispatchFocusOut = () => {
    fakeDoc.document.dispatchEvent(new Event("focusout"));
  };
  const flushFrames = () => {
    const callbacks = Array.from(pendingFrames.values());
    pendingFrames.clear();
    for (const callback of callbacks) callback(0);
  };

  return {
    win,
    viewport,
    style: fakeDoc.style,
    dataset: fakeDoc.dataset,
    setActiveElement: fakeDoc.setActiveElement,
    scrollTo,
    resizeViewport,
    scrollViewport,
    resizeWindow,
    geometry,
    dispatchFocusIn,
    dispatchFocusOut,
    pendingFrameCount: () => pendingFrames.size,
    scheduledFrameCount: () => scheduledFrames,
    flushFrames,
    stop,
  };
}

describe("visual viewport keyboard tracking", () => {
  it("tracks an iOS overlay keyboard, visual viewport pan, and clean dismissal", () => {
    const fixture = createFixture({ width: 390, height: 715, touch: true });

    expect(fixture.style.getPropertyValue("--app-viewport-height")).toBe("");
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();
    expect(fixture.dataset.visualViewportActive).toBeUndefined();

    // iOS Safari shrinks visualViewport and pans offsetTop while innerHeight stays fixed.
    fixture.resizeViewport({ height: 379, offsetTop: 336 });
    expect(fixture.dataset.softwareKeyboard).toBe("open");
    expect(fixture.dataset.visualViewportActive).toBe("true");
    expect(fixture.style.getPropertyValue("--app-viewport-height")).toBe("379px");
    expect(fixture.style.getPropertyValue("--app-viewport-top")).toBe("336px");
    expect(fixture.style.getPropertyValue("--app-viewport-bottom")).toBe("0px");

    // Panning back to offsetTop=0 moves the inset to the bottom edge.
    fixture.scrollViewport(0);
    expect(fixture.style.getPropertyValue("--app-viewport-top")).toBe("0px");
    expect(fixture.style.getPropertyValue("--app-viewport-bottom")).toBe("336px");

    // Rubber-band overscroll offsets clamp cleanly within layout bounds.
    fixture.scrollViewport(-24);
    expect(fixture.style.getPropertyValue("--app-viewport-top")).toBe("0px");
    fixture.scrollViewport(500);
    expect(fixture.style.getPropertyValue("--app-viewport-top")).toBe("336px");
    expect(fixture.style.getPropertyValue("--app-viewport-bottom")).toBe("0px");

    // Dismissing the keyboard restores CSS defaults and resets stale document scroll.
    fixture.win.scrollY = 48;
    fixture.resizeViewport({ height: 715, offsetTop: 0 });
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();
    expect(fixture.dataset.visualViewportActive).toBeUndefined();
    expect(fixture.style.getPropertyValue("--app-viewport-height")).toBe("");
    expect(fixture.style.getPropertyValue("--app-viewport-top")).toBe("");
    expect(fixture.style.getPropertyValue("--app-viewport-bottom")).toBe("");
    expect(fixture.scrollTo).toHaveBeenCalledWith(0, 0);

    fixture.stop();
  });

  it("distinguishes iPad hardware-keyboard bars from full software keyboards and ignores pinch bounce", () => {
    const fixture = createFixture({ width: 820, height: 1180, touch: true });

    // iOS elastic pinch-out bounce (scale < 1 with unshrunk viewport height) stays inactive.
    fixture.resizeViewport({ width: 820, height: 1180, scale: 0.9 });
    expect(fixture.dataset.visualViewportActive).toBeUndefined();
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    // A 64px shortcut bar activates visual-viewport pinning without claiming a full keyboard.
    fixture.resizeViewport({ width: 820, height: 1116, scale: 1 });
    expect(fixture.dataset.visualViewportActive).toBe("true");
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();
    expect(fixture.style.getPropertyValue("--app-viewport-height")).toBe("1116px");
    expect(fixture.style.getPropertyValue("--app-viewport-bottom")).toBe("64px");

    // Expanding to a full on-screen keyboard marks softwareKeyboard open.
    fixture.resizeViewport({ width: 820, height: 820, scale: 1 });
    expect(fixture.dataset.visualViewportActive).toBe("true");
    expect(fixture.dataset.softwareKeyboard).toBe("open");

    fixture.stop();
  });

  it("ignores pinch zoom without a keyboard and still detects a keyboard while zoomed", () => {
    const fixture = createFixture({ width: 390, height: 844, touch: true });

    fixture.resizeViewport({ width: 195, height: 422, scale: 2 });
    expect(fixture.dataset.visualViewportActive).toBeUndefined();
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    fixture.resizeViewport({ width: 195, height: 250, scale: 2, offsetTop: 120 });
    expect(fixture.dataset.visualViewportActive).toBe("true");
    expect(fixture.dataset.softwareKeyboard).toBe("open");
    expect(fixture.style.getPropertyValue("--app-viewport-height")).toBe("250px");
    expect(fixture.style.getPropertyValue("--app-viewport-top")).toBe("120px");

    fixture.resizeViewport({ width: 195, height: 422, scale: 2, offsetTop: 0 });
    expect(fixture.dataset.visualViewportActive).toBeUndefined();
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    fixture.stop();
  });

  it("handles Android resizes-content keyboards, toolbar drift, height growth, and blur cleanup", () => {
    const fixture = createFixture({ width: 390, height: 800, touch: true });
    const fakeInput = {
      tagName: "TEXTAREA",
      isContentEditable: false,
      readOnly: false,
      disabled: false,
    } as unknown as HTMLElement;

    // Browser chrome toolbar appears (56px shrink) before keyboard opens -> updates baseline.
    fixture.resizeWindow(390, 744);
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    // Read-only or non-text inputs must not open resizedKeyboardOpen.
    fixture.setActiveElement({
      tagName: "TEXTAREA",
      readOnly: true,
    } as unknown as HTMLElement);
    fixture.resizeWindow(390, 480);
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    // Restore and focus real editable input.
    fixture.resizeWindow(390, 744);
    fixture.setActiveElement(fakeInput);
    fixture.resizeWindow(390, 480);
    expect(fixture.dataset.softwareKeyboard).toBe("open");
    expect(fixture.dataset.visualViewportActive).toBeUndefined();
    expect(fixture.style.getPropertyValue("--app-viewport-height")).toBe("");

    // Growing an already-open keyboard (e.g. emoji tray) schedules another reveal frame.
    const framesBeforeGrow = fixture.scheduledFrameCount();
    fixture.resizeWindow(390, 380);
    expect(fixture.scheduledFrameCount()).toBeGreaterThan(framesBeforeGrow);

    // Closing back to toolbar height (even with 56px chrome still visible) clears open state.
    fixture.resizeWindow(390, 744);
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    // Blurring an editable clears resizedKeyboardOpen after a settle frame even if height stays small.
    fixture.resizeWindow(390, 480);
    expect(fixture.dataset.softwareKeyboard).toBe("open");
    fixture.setActiveElement(null);
    fixture.dispatchFocusOut();
    expect(fixture.dataset.softwareKeyboard).toBe("open");
    fixture.flushFrames();
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    // Rotation changes width and must not be mistaken for a keyboard.
    fixture.setActiveElement(fakeInput);
    fixture.resizeWindow(800, 390);
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    fixture.stop();
  });

  it("treats native VirtualKeyboard overlay mode as authoritative over visualViewport", () => {
    const fixture = createFixture({
      width: 390,
      height: 844,
      touch: true,
      native: true,
      overlay: true,
    });

    // When overlaysContent is true and boundingRect.height is 0, do not fall through to visualViewport.
    fixture.resizeViewport({ height: 500 });
    expect(fixture.dataset.visualViewportActive).toBeUndefined();
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    fixture.geometry(320);
    expect(fixture.dataset.visualViewportActive).toBe("true");
    expect(fixture.dataset.softwareKeyboard).toBe("open");
    expect(fixture.style.getPropertyValue("--app-viewport-height")).toBe("524px");
    expect(fixture.style.getPropertyValue("--app-viewport-bottom")).toBe("320px");

    fixture.geometry(0);
    expect(fixture.dataset.visualViewportActive).toBeUndefined();
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();

    fixture.stop();
  });

  it("cancels pending frames and clears active state on dispose", () => {
    const fixture = createFixture({ width: 390, height: 844, touch: true });
    fixture.resizeViewport({ height: 480, offsetTop: 120 });
    expect(fixture.pendingFrameCount()).toBeGreaterThan(0);

    fixture.stop();
    expect(fixture.pendingFrameCount()).toBe(0);
    expect(fixture.dataset.visualViewportActive).toBeUndefined();
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();
    expect(fixture.style.getPropertyValue("--app-viewport-height")).toBe("");

    // Subsequent viewport events after dispose must be ignored.
    fixture.resizeViewport({ height: 420, offsetTop: 100 });
    expect(fixture.dataset.softwareKeyboard).toBeUndefined();
    expect(fixture.pendingFrameCount()).toBe(0);
  });

  it("stays inactive on desktop Electron and desktop browser window resizes", () => {
    const desktopApp = createFixture({
      width: 1200,
      height: 900,
      native: true,
      overlay: true,
      desktop: true,
    });
    desktopApp.geometry(300);
    desktopApp.resizeViewport({ height: 500 });
    expect(desktopApp.dataset.softwareKeyboard).toBeUndefined();
    expect(desktopApp.dataset.visualViewportActive).toBeUndefined();
    desktopApp.stop();

    const desktopWeb = createFixture({ width: 1200, height: 900, touch: false });
    const fakeInput = {
      tagName: "TEXTAREA",
      isContentEditable: false,
    } as unknown as HTMLElement;
    desktopWeb.setActiveElement(fakeInput);
    desktopWeb.resizeWindow(1200, 600);
    desktopWeb.resizeViewport({ height: 500 });
    expect(desktopWeb.dataset.softwareKeyboard).toBeUndefined();
    expect(desktopWeb.dataset.visualViewportActive).toBeUndefined();
    desktopWeb.stop();
  });

  it("reads clamped visual viewport bounds in layout coordinates", () => {
    expect(
      readVisualViewportBounds({
        innerWidth: 390,
        innerHeight: 715,
        visualViewport: { width: 390, height: 379, offsetTop: 336, offsetLeft: 0 },
      }),
    ).toEqual({
      top: 336,
      left: 0,
      width: 390,
      height: 379,
      bottom: 715,
      right: 390,
    });

    expect(
      readVisualViewportBounds({
        innerWidth: 390,
        innerHeight: 715,
        visualViewport: { width: 390, height: 379, offsetTop: -40, offsetLeft: 0 },
      }),
    ).toEqual({
      top: 0,
      left: 0,
      width: 390,
      height: 379,
      bottom: 379,
      right: 390,
    });
  });
});
