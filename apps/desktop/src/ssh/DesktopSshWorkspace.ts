import { SshError, type SshAction } from "@zerocode/contracts/ssh";
import { discoverSshDestinations } from "@zerocode/ssh/config";
import { createSshWorkspace, workspaceFailure } from "@zerocode/ssh/workspace";
import * as NodePtyAdapter from "@zerocode/shared/NodePtyAdapter";
import * as PtyAdapter from "@zerocode/shared/PtyAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { SSH_EVENT_CHANNEL } from "../ipc/channels.ts";

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const windows = yield* ElectronWindow.ElectronWindow;
  const pty = yield* PtyAdapter.PtyAdapter.pipe(
    Effect.provide(NodePtyAdapter.layer(environment.backendEntryPath)),
  );
  const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem | Path.Path>());
  const workspace = createSshWorkspace({
    directory: environment.path.join(environment.stateDir, "desktop-ssh"),
    desktop: true,
    spawnPty: (input) => run(pty.spawn(input)),
    discover: () => run(discoverSshDestinations()),
  });
  let active: { contents: Electron.WebContents; close: () => void; owner: string } | undefined;
  let generation = 0;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      active?.close();
      workspace.dispose();
    }),
  );

  const bind = (contents: Electron.WebContents) => {
    if (active?.contents === contents) return active.owner;
    active?.close();
    const owner = String(++generation);
    const frame = contents.mainFrame;
    const unsubscribe = workspace.subscribe(owner, (event) => {
      if (!contents.isDestroyed() && contents.mainFrame === frame)
        frame.send(SSH_EVENT_CHANNEL, event);
    });
    function close() {
      if (active?.owner !== owner) return;
      active = undefined;
      unsubscribe();
      workspace.closeOwner(owner);
      contents.off("destroyed", close);
      contents.off("render-process-gone", close);
      contents.off("did-start-navigation", navigating);
    }
    function navigating(
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ) {
      if (details.isMainFrame && !details.isSameDocument) close();
    }
    active = { contents, owner, close };
    contents.once("destroyed", close);
    contents.once("render-process-gone", close);
    contents.on("did-start-navigation", navigating);
    return owner;
  };

  const request = Effect.fn("DesktopSshWorkspace.request")(function* (
    id: number | undefined,
    action: SshAction,
  ) {
    const window = yield* windows.main;
    if (Option.isNone(window) || window.value.webContents.id !== id)
      return yield* new SshError({ message: "The SSH window is no longer available." });
    const owner = bind(window.value.webContents);
    return yield* Effect.tryPromise({
      try: () => workspace.request(owner, action),
      catch: workspaceFailure,
    });
  });
  return { request };
});

export class DesktopSshWorkspace extends Context.Service<
  DesktopSshWorkspace,
  Effect.Success<typeof make>
>()("@zerocode/desktop/ssh/DesktopSshWorkspace") {}
export const layer = Layer.effect(DesktopSshWorkspace, make);
