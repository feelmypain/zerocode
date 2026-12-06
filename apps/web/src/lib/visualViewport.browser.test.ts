import { describe, expect, it } from "vite-plus/test";
import appCss from "~/index.css?inline";
import { revealFocusedEditableInScrollers, trackVisualViewport } from "./visualViewport";

function installAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return {
    [Symbol.dispose]() {
      style.remove();
    },
  };
}

describe("visual viewport mobile keyboard layout", () => {
  it("pins fixed-visual-viewport bottom inputs above an iOS overlay keyboard", () => {
    using _css = installAppCss();
    const layoutHeight = window.innerHeight;
    const keyboardHeight = Math.max(240, Math.round(layoutHeight * 0.45));
    const visibleHeight = layoutHeight - keyboardHeight;
    const pannedOffsetTop = keyboardHeight;

    const fakeViewport = Object.assign(new EventTarget(), {
      width: window.innerWidth,
      height: layoutHeight,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
    });
    const fakeWindow = {
      innerWidth: window.innerWidth,
      innerHeight: layoutHeight,
      scrollX: 0,
      scrollY: 0,
      scrollTo: () => {},
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      requestAnimationFrame: window.requestAnimationFrame.bind(window),
      cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
      getComputedStyle: window.getComputedStyle.bind(window),
      getSelection: window.getSelection.bind(window),
      matchMedia: window.matchMedia.bind(window),
      visualViewport: fakeViewport,
      document,
      navigator: { maxTouchPoints: 5 },
    };

    const overlay = document.createElement("div");
    overlay.className = "fixed-visual-viewport flex flex-col justify-end";
    const composer = document.createElement("input");
    composer.style.cssText = "height: 48px; width: 100%;";
    overlay.append(composer);
    document.body.append(overlay);

    const stop = trackVisualViewport(fakeWindow, false);
    try {
      // Simulate iOS keyboard opening with visual viewport pan.
      fakeViewport.height = visibleHeight;
      fakeViewport.offsetTop = pannedOffsetTop;
      fakeViewport.dispatchEvent(new Event("resize"));

      const rect = composer.getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(pannedOffsetTop - 1);
      expect(rect.bottom).toBeLessThanOrEqual(pannedOffsetTop + visibleHeight + 1);

      // Simulate visual viewport panning back to top while keyboard remains open.
      fakeViewport.offsetTop = 0;
      fakeViewport.dispatchEvent(new Event("scroll"));

      const unpannedRect = composer.getBoundingClientRect();
      expect(unpannedRect.top).toBeGreaterThanOrEqual(-1);
      expect(unpannedRect.bottom).toBeLessThanOrEqual(visibleHeight + 1);
    } finally {
      stop();
      overlay.remove();
    }
  });

  it("keeps high-z overlays inside #root stacked above body portals", () => {
    using _css = installAppCss();
    const existingRoot = document.getElementById("root");
    const root = existingRoot ?? document.createElement("div");
    if (!existingRoot) {
      root.id = "root";
      document.body.append(root);
    }

    const themePanel = document.createElement("div");
    themePanel.style.cssText =
      "position: fixed; z-index: 110; left: 40px; top: 40px; width: 120px; height: 120px;";
    root.append(themePanel);

    const bodyPortal = document.createElement("div");
    bodyPortal.style.cssText =
      "position: fixed; z-index: 50; left: 0; top: 0; width: 240px; height: 240px;";
    document.body.append(bodyPortal);

    try {
      expect(document.elementFromPoint(80, 80)).toBe(themePanel);

      document.documentElement.style.setProperty("--app-viewport-top", "20px");
      document.documentElement.style.setProperty("--app-viewport-height", "360px");
      expect(document.elementFromPoint(80, 80)).toBe(themePanel);
    } finally {
      document.documentElement.style.removeProperty("--app-viewport-top");
      document.documentElement.style.removeProperty("--app-viewport-height");
      themePanel.remove();
      bodyPortal.remove();
      if (!existingRoot) root.remove();
    }
  });

  it("reveals a focused input inside a scrollable panel without scrolling overflow-hidden shells", () => {
    const shell = document.createElement("div");
    shell.style.cssText =
      "position: fixed; inset: 0; height: 320px; overflow: hidden; display: flex; flex-direction: column;";

    const scroller = document.createElement("div");
    scroller.style.cssText = "flex: 1; min-height: 0; overflow-y: auto;";

    const spacer = document.createElement("div");
    spacer.style.height = "600px";
    const input = document.createElement("input");
    input.style.cssText = "display: block; height: 40px; width: 100%;";
    const bottomSpacer = document.createElement("div");
    bottomSpacer.style.height = "120px";

    scroller.append(spacer, input, bottomSpacer);
    shell.append(scroller);
    document.body.append(shell);

    try {
      input.focus({ preventScroll: true });
      expect(scroller.scrollTop).toBe(0);

      revealFocusedEditableInScrollers(document, {
        innerWidth: window.innerWidth,
        innerHeight: 700,
        getComputedStyle: window.getComputedStyle.bind(window),
        getSelection: window.getSelection.bind(window),
        visualViewport: {
          width: window.innerWidth,
          height: 320,
          offsetTop: 0,
          offsetLeft: 0,
        },
      });

      const scrollerRect = scroller.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      expect(shell.scrollTop).toBe(0);
      expect(scroller.scrollTop).toBeGreaterThan(0);
      expect(inputRect.top).toBeGreaterThanOrEqual(scrollerRect.top);
      expect(inputRect.bottom).toBeLessThanOrEqual(scrollerRect.bottom);
    } finally {
      shell.remove();
    }
  });

  it("reveals shadow-DOM inputs, tall contenteditable carets, and stops at position:fixed", () => {
    // 1. Shadow DOM input inside light-DOM scroller with smooth scrolling.
    const outerScroller = document.createElement("div");
    outerScroller.style.cssText =
      "position: fixed; top: 0; left: 0; right: 0; height: 240px; overflow-y: auto; scroll-behavior: smooth;";
    const shadowSpacer = document.createElement("div");
    shadowSpacer.style.height = "400px";
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const shadowInput = document.createElement("input");
    shadowInput.style.cssText = "display: block; height: 36px; width: 100%;";
    shadow.append(shadowInput);
    outerScroller.append(shadowSpacer, host);
    document.body.append(outerScroller);

    // 2. Fixed overlay nested inside a scrollable background must not scroll the background.
    const bgScroller = document.createElement("div");
    bgScroller.style.cssText =
      "position: fixed; top: 0; left: 0; right: 0; height: 240px; overflow-y: auto;";
    const bgSpacer = document.createElement("div");
    bgSpacer.style.height = "800px";
    const fixedChild = document.createElement("div");
    fixedChild.style.cssText = "position: fixed; top: 280px; left: 0; width: 100%;";
    const fixedInput = document.createElement("input");
    fixedInput.style.cssText = "display: block; height: 36px; width: 100%;";
    fixedChild.append(fixedInput);
    bgScroller.append(bgSpacer, fixedChild);
    document.body.append(bgScroller);

    // 3. Tall contenteditable editor whose caret is at the bottom line.
    const editorScroller = document.createElement("div");
    editorScroller.style.cssText =
      "position: fixed; top: 0; left: 0; right: 0; height: 200px; overflow-y: auto;";
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    editor.style.cssText = "line-height: 24px;";
    for (let i = 0; i < 20; i++) {
      const line = document.createElement("div");
      line.textContent = `Line ${i}`;
      editor.append(line);
    }
    editorScroller.append(editor);
    document.body.append(editorScroller);

    const mockWin = {
      innerWidth: window.innerWidth,
      innerHeight: 700,
      getComputedStyle: window.getComputedStyle.bind(window),
      getSelection: window.getSelection.bind(window),
      visualViewport: {
        width: window.innerWidth,
        height: 240,
        offsetTop: 0,
        offsetLeft: 0,
      },
    };

    try {
      shadowInput.focus({ preventScroll: true });
      revealFocusedEditableInScrollers(document, mockWin);
      expect(outerScroller.scrollTop).toBeGreaterThan(0);

      fixedInput.focus({ preventScroll: true });
      revealFocusedEditableInScrollers(document, mockWin);
      expect(bgScroller.scrollTop).toBe(0);

      editor.focus({ preventScroll: true });
      const lastLine = editor.lastElementChild?.firstChild;
      const range = document.createRange();
      range.setStart(lastLine!, 0);
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      revealFocusedEditableInScrollers(document, mockWin);
      expect(editorScroller.scrollTop).toBeGreaterThan(0);
    } finally {
      outerScroller.remove();
      bgScroller.remove();
      editorScroller.remove();
    }
  });
});
