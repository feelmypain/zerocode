import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@zerocode/contracts";
import { SshGroup, SshHost, SshKey } from "@zerocode/contracts/ssh";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { secretFileName } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { unmanagedSettings } from "../policy/managedSettings.ts";
import { decodeSettingsFile } from "../serverSettings.ts";
import { mapSettingsSecrets } from "../settingsSecrets.ts";
import { SETTINGS_NAME, SSH_CATALOG_NAMES } from "./exportFormat.ts";

const SavedSshHosts = Schema.fromJsonString(
  Schema.Struct({
    hosts: Schema.Array(SshHost),
    groups: Schema.Array(SshGroup),
    keys: Schema.Array(SshKey),
  }),
);

const readSaved = <A>(decode: (text: string) => Option.Option<A>) =>
  Effect.fnUntraced(function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    return Option.flatMap(yield* fs.readFileString(file).pipe(Effect.option), decode);
  });

/** None when the file is missing or the server could not use it either. */
export const readSettingsFile = readSaved((text) => {
  const { settings, failure } = decodeSettingsFile(text, unmanagedSettings);
  return failure === undefined ? Option.some(settings) : Option.none();
});

/** The files in the server's secrets folder that hold the keys these settings use. */
export const savedKeyFiles = (settings: ServerSettings): ReadonlyArray<string> => {
  const files: Array<string> = [];
  mapSettingsSecrets(settings, (secret) => {
    if (secret.sensitive && secret.redacted) files.push(secretFileName(secret.secretName));
    return secret;
  });
  return files;
};

export const readSshHosts = readSaved(Schema.decodeUnknownOption(SavedSshHosts));
export const encodeSshHosts = Schema.encodeEffect(SavedSshHosts);

/** False for settings or SSH hosts that this version cannot read. */
export const isReadable = Effect.fnUntraced(function* (name: string, file: string) {
  if (name === SETTINGS_NAME) return Option.isSome(yield* readSettingsFile(file));
  if (SSH_CATALOG_NAMES.some((catalog) => catalog === name)) {
    return Option.isSome(yield* readSshHosts(file));
  }
  return true;
});

/** This computer's settings as its server last saved them. */
export const readLiveSettings = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  return Option.getOrElse(yield* readSettingsFile(settingsPath), () => DEFAULT_SERVER_SETTINGS);
});

export const readEnvironmentId = Effect.gen(function* () {
  const { environmentIdPath } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(environmentIdPath).pipe(
    Effect.map((id) => id.trim()),
    Effect.orElseSucceed(() => ""),
  );
});
