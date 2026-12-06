import { readDeepActiveElement } from "./editableFocus";

type VirtualKeyboardLike = EventTarget & {
  readonly boundingRect: Pick<DOMRectReadOnly, "height">;
  readonly overlaysContent: boolean;
};

type VisualViewportLike = EventTarget &
  Pick<VisualViewport, "width" | "height" | "offsetTop" | "offsetLeft" | "scale">;

export type VisualViewportWindow = Pick<
  Window,
  | "innerWidth"
  | "innerHeight"
  | "scrollY"
  | "scrollTo"
  | "addEventListener"
  | "removeEventListener"
  | "requestAnimationFrame"
  | "cancelAnimationFrame"
  | "getComputedStyle"
> & {
  readonly scrollX?: number;
  readonly getSelection?: Window["getSelection"];
  readonly matchMedia?: Window["matchMedia"];
  readonly visualViewport?: VisualViewportLike | null;
  readonly document: Document;
  readonly navigator: Pick<Navigator, "maxTouchPoints"> & {
    readonly virtualKeyboard?: VirtualKeyboardLike;
  };
};

export interface VisualViewportBounds {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
  readonly bottom: number;
  readonly right: number;
}

interface OverlayViewportMetrics {
  readonly keyboardOpen: boolean;
  readonly heightPx: number;
  readonly topPx: number;
  readonly bottomPx: number;
}

const OVERLAY_VIEWPORT_THRESHOLD_PX = 50;
const SOFTWARE_KEYBOARD_THRESHOLD_PX = 150;
const RESIZED_KEYBOARD_CLOSE_TOLERANCE_PX = 110;
const REVEAL_MARGIN_PX = 16;

const VIEWPORT_HEIGHT_VAR = "--app-viewport-height";
const VIEWPORT_TOP_VAR = "--app-viewport-top";
const VIEWPORT_BOTTOM_VAR = "--app-viewport-bottom";

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * Returns the live visual viewport bounds in layout-viewport coordinates
 * (matching `getBoundingClientRect()` and `position: fixed`).
 */
export function readVisualViewportBounds(
  win: Pick<Window, "innerWidth" | "innerHeight"> & {
    readonly visualViewport?: Pick<
      VisualViewport,
      "width" | "height" | "offsetTop" | "offsetLeft"
    > | null;
  } = window,
): VisualViewportBounds {
  const viewport = win.visualViewport;
  if (!viewport) {
    return {
      top: 0,
      left: 0,
      width: win.innerWidth,
      height: win.innerHeight,
      bottom: win.innerHeight,
      right: win.innerWidth,
    };
  }
  const height = Math.max(0, viewport.height);
  const width = Math.max(0, viewport.width);
  const top = Math.max(0, Math.min(viewport.offsetTop, Math.max(0, win.innerHeight - height)));
  const left = Math.max(0, Math.min(viewport.offsetLeft, Math.max(0, win.innerWidth - width)));
  return {
    top,
    left,
    width,
    height,
    bottom: top + height,
    right: left + width,
  };
}

/** Subscribes to window and `visualViewport` geometry changes. */
export function subscribeVisualViewport(
  listener: () => void,
  options: { readonly includeScroll?: boolean } = {},
): () => void {
  if (typeof window === "undefined") return () => {};
  const includeScroll = options.includeScroll ?? true;
  const viewport = window.visualViewport;
  window.addEventListener("resize", listener);
  viewport?.addEventListener("resize", listener);
  if (includeScroll) viewport?.addEventListener("scroll", listener);
  return () => {
    window.removeEventListener("resize", listener);
    viewport?.removeEventListener("resize", listener);
    if (includeScroll) viewport?.removeEventListener("scroll", listener);
  };
}

function isTextEditableElement(element: unknown): element is HTMLElement {
  if (!element || typeof element !== "object") return false;
  const candidate = element as Partial<HTMLElement & HTMLInputElement>;
  if (candidate.disabled === true || candidate.readOnly === true) return false;
  if (typeof candidate.inputMode === "string" && candidate.inputMode.toLowerCase() === "none") {
    return false;
  }
  if (candidate.isContentEditable === true) return true;
  if (candidate.tagName === "TEXTAREA") return true;
  if (candidate.tagName === "INPUT") {
    const type = typeof candidate.type === "string" ? candidate.type.toLowerCase() : "text";
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

function isTouchDevice(win: VisualViewportWindow): boolean {
  return (
    win.navigator.maxTouchPoints > 0 || (win.matchMedia?.("(pointer: coarse)").matches ?? false)
  );
}

function computeOverlayMetrics(win: VisualViewportWindow): OverlayViewportMetrics | null {
  const virtualKeyboard = win.navigator.virtualKeyboard;
  if (
    virtualKeyboard &&
    (virtualKeyboard.overlaysContent || virtualKeyboard.boundingRect.height > 0)
  ) {
    const keyboardInsetPx = Math.max(0, Math.round(virtualKeyboard.boundingRect.height));
    if (keyboardInsetPx <= 0) return null;
    const layoutHeight = Math.round(win.innerHeight);
    const heightPx = Math.max(0, Math.floor(layoutHeight - keyboardInsetPx));
    return {
      keyboardOpen: true,
      heightPx,
      topPx: 0,
      bottomPx: Math.max(0, layoutHeight - heightPx),
    };
  }

  if (!isTouchDevice(win)) return null;
  const viewport = win.visualViewport;
  if (!viewport) return null;
  const scale = viewport.scale > 0 ? viewport.scale : 1;
  const layoutHeight = Math.round(win.innerHeight);
  // Ignore iOS elastic pinch-out bounce (scale < 1) when the viewport itself did not shrink.
  if (scale < 1 && viewport.height >= layoutHeight) return null;

  const occludedHeight = layoutHeight - viewport.height * scale;
  if (occludedHeight <= OVERLAY_VIEWPORT_THRESHOLD_PX) return null;

  const heightPx = Math.max(0, Math.floor(viewport.height));
  const maxTop = Math.max(0, layoutHeight - heightPx);
  const topPx = Math.max(0, Math.min(Math.round(viewport.offsetTop), maxTop));
  const bottomPx = Math.max(0, layoutHeight - topPx - heightPx);
  return {
    keyboardOpen: occludedHeight > SOFTWARE_KEYBOARD_THRESHOLD_PX,
    heightPx,
    topPx,
    bottomPx,
  };
}

function parentAcrossShadow(node: Element): Element | null {
  if (node.parentElement) return node.parentElement;
  if (typeof ShadowRoot !== "undefined" && typeof node.getRootNode === "function") {
    const root = node.getRootNode();
    if (root instanceof ShadowRoot) return root.host;
  }
  return null;
}

function readEditableFocusRect(
  target: HTMLElement,
  win: Pick<VisualViewportWindow, "getSelection">,
): DOMRectReadOnly {
  if (target.isContentEditable) {
    const selection = win.getSelection?.();
    if (selection && selection.rangeCount > 0 && selection.isCollapsed) {
      const range = selection.getRangeAt(0);
      if (target.contains(range.startContainer)) {
        const caretRect = range.getClientRects()[0] ?? range.getBoundingClientRect();
        if (caretRect && caretRect.height > 0) return caretRect;
      }
    }
  }
  return target.getBoundingClientRect();
}

function scrollElementInstant(element: Element, top: number): void {
  const clamped = Math.max(0, top);
  if (typeof element.scrollTo === "function") {
    element.scrollTo({ top: clamped, behavior: "instant" });
  } else {
    element.scrollTop = clamped;
  }
}

/**
 * Reveals the focused editable element (or collapsed caret in tall rich editors)
 * inside scrollable ancestors after the viewport shrinks for a software keyboard.
 * Never scrolls `overflow: hidden` layout shells or ancestors behind `position: fixed`.
 */
export function revealFocusedEditableInScrollers(
  doc: Document,
  win: Pick<Window, "innerWidth" | "innerHeight" | "getComputedStyle"> & {
    readonly getSelection?: Window["getSelection"];
    readonly visualViewport?: Pick<
      VisualViewport,
      "width" | "height" | "offsetTop" | "offsetLeft"
    > | null;
  },
): void {
  const target = readDeepActiveElement(doc);
  if (!isTextEditableElement(target)) return;
  if (typeof target.getClientRects === "function" && target.getClientRects().length === 0) return;

  const bounds = readVisualViewportBounds(win);
  for (
    let element = parentAcrossShadow(target);
    element && element !== doc.body && element !== doc.documentElement;
    element = parentAcrossShadow(element)
  ) {
    const style = win.getComputedStyle(element);
    const { overflowY, position } = style;
    const isScrollable =
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      element.scrollHeight > element.clientHeight;
    if (isScrollable) {
      const scrollerRect = element.getBoundingClientRect();
      const targetRect = readEditableFocusRect(target, win);
      const visibleTop = Math.max(scrollerRect.top + element.clientTop, bounds.top);
      const visibleBottom = Math.min(
        scrollerRect.top + element.clientTop + element.clientHeight,
        bounds.bottom,
      );
      if (visibleBottom > visibleTop) {
        const margin = Math.min(
          REVEAL_MARGIN_PX,
          Math.max(0, (visibleBottom - visibleTop - targetRect.height) / 2),
        );
        if (targetRect.top < visibleTop + margin) {
          scrollElementInstant(element, element.scrollTop - (visibleTop + margin - targetRect.top));
        } else if (targetRect.bottom > visibleBottom - margin) {
          const needed = targetRect.bottom - (visibleBottom - margin);
          const maxScroll = Math.max(0, targetRect.top - (visibleTop + margin));
          scrollElementInstant(element, element.scrollTop + Math.min(needed, maxScroll));
        }
      }
    }
    if (position === "fixed") break;
  }
}

/**
 * Publishes live visual viewport geometry to CSS custom properties on `:root`
 * when a mobile virtual keyboard overlays the layout viewport (notably iOS
 * Safari / WebKit, which ignores `interactive-widget=resizes-content`), and
 * marks `data-software-keyboard="open"` so layouts and safe-area spacers adapt.
 */
export function trackVisualViewport(
  win: VisualViewportWindow | undefined = typeof window === "undefined"
    ? undefined
    : (window as unknown as VisualViewportWindow),
  isDesktop = false,
): () => void {
  const root = win?.document?.documentElement;
  if (isDesktop || !win || !root?.style || !root.dataset || !win.navigator) return () => {};

  const viewport = win.visualViewport;
  const virtualKeyboard = win.navigator.virtualKeyboard;

  let disposed = false;
  let baselineWidth = Math.round(win.innerWidth);
  let baselineHeight = Math.round(win.innerHeight);
  let lastVisibleHeight = Math.round(win.innerHeight);
  let resizedKeyboardOpen = false;
  let lastOverlayActive = false;
  let lastKeyboardOpen = false;
  let lastHeightPx = -1;
  let lastTopPx = -1;
  let lastBottomPx = -1;
  let revealFrameId: number | null = null;
  let scrollResetFrameId: number | null = null;
  let focusOutFrameId: number | null = null;
  let orientationFrameId: number | null = null;

  const scheduleReveal = () => {
    if (disposed) return;
    if (revealFrameId !== null) {
      win.cancelAnimationFrame(revealFrameId);
      revealFrameId = null;
    }
    revealFrameId = win.requestAnimationFrame(() => {
      revealFrameId = null;
      if (disposed) return;
      revealFocusedEditableInScrollers(win.document, win);
    });
  };

  const resetDocumentScroll = () => {
    if (win.scrollY !== 0 || (win.scrollX ?? 0) !== 0) win.scrollTo(0, 0);
    if (win.document.body && win.document.body.scrollTop !== 0) win.document.body.scrollTop = 0;
    if (root.scrollTop && root.scrollTop !== 0) root.scrollTop = 0;
  };

  const scheduleScrollReset = () => {
    resetDocumentScroll();
    if (disposed) return;
    if (scrollResetFrameId !== null) {
      win.cancelAnimationFrame(scrollResetFrameId);
      scrollResetFrameId = null;
    }
    scrollResetFrameId = win.requestAnimationFrame(() => {
      scrollResetFrameId = null;
      if (disposed) return;
      resetDocumentScroll();
    });
  };

  const clearOverlayVars = () => {
    if (!lastOverlayActive) return;
    root.style.removeProperty(VIEWPORT_HEIGHT_VAR);
    root.style.removeProperty(VIEWPORT_TOP_VAR);
    root.style.removeProperty(VIEWPORT_BOTTOM_VAR);
    delete root.dataset.visualViewportActive;
    lastOverlayActive = false;
    lastHeightPx = -1;
    lastTopPx = -1;
    lastBottomPx = -1;
  };

  const sync = () => {
    if (disposed) return;
    const width = Math.round(win.innerWidth);
    const height = Math.round(win.innerHeight);
    const editableFocused = isTextEditableElement(readDeepActiveElement(win.document));
    const overlay = computeOverlayMetrics(win);

    if (overlay) {
      resizedKeyboardOpen = false;
      baselineWidth = width;
      baselineHeight = height;
    } else if (width !== baselineWidth) {
      baselineWidth = width;
      baselineHeight = height;
      resizedKeyboardOpen = false;
    } else if (isTouchDevice(win)) {
      if (
        !resizedKeyboardOpen &&
        editableFocused &&
        baselineHeight - height > SOFTWARE_KEYBOARD_THRESHOLD_PX
      ) {
        resizedKeyboardOpen = true;
      } else if (
        resizedKeyboardOpen &&
        height >= baselineHeight - RESIZED_KEYBOARD_CLOSE_TOLERANCE_PX
      ) {
        resizedKeyboardOpen = false;
        baselineHeight = height;
      } else if (
        !resizedKeyboardOpen &&
        baselineHeight - height <= SOFTWARE_KEYBOARD_THRESHOLD_PX
      ) {
        baselineHeight = height;
      }
    } else {
      baselineHeight = height;
      resizedKeyboardOpen = false;
    }

    const wasKeyboardOpen = lastKeyboardOpen;
    const keyboardOpen = Boolean(overlay?.keyboardOpen) || resizedKeyboardOpen;
    const currentVisibleHeight = overlay ? overlay.heightPx : height;
    const shrunk = currentVisibleHeight < lastVisibleHeight;
    lastVisibleHeight = currentVisibleHeight;

    if (overlay) {
      if (!lastOverlayActive) {
        root.dataset.visualViewportActive = "true";
        lastOverlayActive = true;
      }
      if (overlay.heightPx !== lastHeightPx) {
        root.style.setProperty(VIEWPORT_HEIGHT_VAR, `${overlay.heightPx}px`);
        lastHeightPx = overlay.heightPx;
      }
      if (overlay.topPx !== lastTopPx) {
        root.style.setProperty(VIEWPORT_TOP_VAR, `${overlay.topPx}px`);
        lastTopPx = overlay.topPx;
      }
      if (overlay.bottomPx !== lastBottomPx) {
        root.style.setProperty(VIEWPORT_BOTTOM_VAR, `${overlay.bottomPx}px`);
        lastBottomPx = overlay.bottomPx;
      }
      resetDocumentScroll();
    } else {
      const wasOverlayActive = lastOverlayActive;
      clearOverlayVars();
      if (wasOverlayActive) scheduleScrollReset();
    }

    if (keyboardOpen !== lastKeyboardOpen) {
      if (keyboardOpen) {
        root.dataset.softwareKeyboard = "open";
      } else {
        delete root.dataset.softwareKeyboard;
      }
      lastKeyboardOpen = keyboardOpen;
    }

    if (keyboardOpen && (!wasKeyboardOpen || shrunk)) {
      scheduleReveal();
    }
  };

  const onOrientationChange = () => {
    sync();
    if (disposed) return;
    if (orientationFrameId !== null) {
      win.cancelAnimationFrame(orientationFrameId);
      orientationFrameId = null;
    }
    orientationFrameId = win.requestAnimationFrame(() => {
      orientationFrameId = null;
      sync();
    });
  };

  const onFocusIn = (event: FocusEvent) => {
    const active = readDeepActiveElement(win.document);
    if (!isTextEditableElement(active) && !isTextEditableElement(event.target)) return;
    if (focusOutFrameId !== null) {
      win.cancelAnimationFrame(focusOutFrameId);
      focusOutFrameId = null;
    }
    sync();
    if (lastKeyboardOpen) scheduleReveal();
  };

  const onFocusOut = () => {
    if (!resizedKeyboardOpen) return;
    if (focusOutFrameId !== null) {
      win.cancelAnimationFrame(focusOutFrameId);
      focusOutFrameId = null;
    }
    // Let focus settle onto the next control before concluding the keyboard closed.
    focusOutFrameId = win.requestAnimationFrame(() => {
      focusOutFrameId = null;
      if (disposed) return;
      if (!isTextEditableElement(readDeepActiveElement(win.document))) {
        resizedKeyboardOpen = false;
        sync();
      }
    });
  };

  sync();
  viewport?.addEventListener("resize", sync);
  viewport?.addEventListener("scroll", sync);
  win.addEventListener("resize", sync);
  win.addEventListener("orientationchange", onOrientationChange);
  virtualKeyboard?.addEventListener("geometrychange", sync);
  win.document.addEventListener("focusin", onFocusIn, true);
  win.document.addEventListener("focusout", onFocusOut, true);

  return () => {
    if (disposed) return;
    disposed = true;
    if (revealFrameId !== null) {
      win.cancelAnimationFrame(revealFrameId);
      revealFrameId = null;
    }
    if (scrollResetFrameId !== null) {
      win.cancelAnimationFrame(scrollResetFrameId);
      scrollResetFrameId = null;
    }
    if (focusOutFrameId !== null) {
      win.cancelAnimationFrame(focusOutFrameId);
      focusOutFrameId = null;
    }
    if (orientationFrameId !== null) {
      win.cancelAnimationFrame(orientationFrameId);
      orientationFrameId = null;
    }
    viewport?.removeEventListener("resize", sync);
    viewport?.removeEventListener("scroll", sync);
    win.removeEventListener("resize", sync);
    win.removeEventListener("orientationchange", onOrientationChange);
    virtualKeyboard?.removeEventListener("geometrychange", sync);
    win.document.removeEventListener("focusin", onFocusIn, true);
    win.document.removeEventListener("focusout", onFocusOut, true);
    clearOverlayVars();
    if (lastKeyboardOpen) {
      delete root.dataset.softwareKeyboard;
      lastKeyboardOpen = false;
    }
  };
}
