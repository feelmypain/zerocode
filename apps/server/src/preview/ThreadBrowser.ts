import type { PreviewError, ThreadId } from "@zerocode/contracts";
import {
  type BrowserLinkTarget,
  ClientSettingsSchema,
  DEFAULT_BROWSER_LINK_TARGET,
} from "@zerocode/contracts/settings";
import { fromLenientJson } from "@zerocode/shared/schemaJson";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as ServerConfig from "../config.ts";
import * as PreviewManager from "./Manager.ts";

/** The desktop app keeps its client settings in this file in its state directory. */
export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

const LinkTargetSetting = ClientSettingsSchema.mapFields(Struct.pick(["browserLinkTarget"]));
// The file is `{ settings: {...} }`, or those settings alone in its older shape.
const decodeLinkTargetSetting = Schema.decodeEffect(
  fromLenientJson(
    Schema.Union([Schema.Struct({ settings: LinkTargetSetting }), LinkTargetSetting]),
  ),
);

export class ThreadBrowser extends Context.Service<
  ThreadBrowser,
  {
    /**
     * Opens `url` in a new, shown tab of the thread's browser, as the user opening it would, and
     * returns `"app"`. A desktop app's server follows its "Open links in" setting instead, so it
     * can return `"system"` with no tab, and the caller opens the page on the host. The thread
     * need not be stored yet: drafts have terminals too.
     */
    readonly open: (input: {
      readonly threadId: ThreadId;
      readonly url: string;
    }) => Effect.Effect<BrowserLinkTarget, PreviewError>;
  }
>()("zerocode/preview/ThreadBrowser") {}

const make = Effect.gen(function* () {
  const previews = yield* PreviewManager.PreviewManager;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // Other servers have no "Open links in" setting, and their users may be on any device.
  const linkTarget =
    config.mode === "desktop"
      ? fs.readFileString(path.join(config.stateDir, CLIENT_SETTINGS_FILE_NAME)).pipe(
          Effect.flatMap(decodeLinkTargetSetting),
          Effect.map((file) => ("settings" in file ? file.settings : file).browserLinkTarget),
          Effect.orElseSucceed(() => DEFAULT_BROWSER_LINK_TARGET),
        )
      : Effect.succeed<BrowserLinkTarget>("app");

  const open: ThreadBrowser["Service"]["open"] = Effect.fn("ThreadBrowser.open")(function* (input) {
    const target = yield* linkTarget;
    if (target === "system") return target;
    // A server tab with no automation owner: every client can show it, and no agent holds it.
    yield* previews.open({
      threadId: input.threadId,
      url: input.url,
      runtime: "server",
      reveal: true,
    });
    return target;
  });

  return ThreadBrowser.of({ open });
});

export const layer = Layer.effect(ThreadBrowser, make);
