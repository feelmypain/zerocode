import * as ssh from "@osuki-dev/react-native-ssh";
import {
  SshGroup,
  SshHost,
  SshKey,
  containsPrivateKey,
  type SshAction,
  type SshCatalog,
  type SshReply,
} from "@zerocode/contracts/ssh";
import { mergeSshHosts } from "@zerocode/shared/sshHostImport";
import * as Schema from "effect/Schema";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";
import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { uuidv4 } from "../../lib/uuid";

const catalogStorageKey = "zerocode.ssh.catalog.v1";
const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const keyStorageKey = (id: string) => "zerocode.ssh.key." + id;
const decodeCatalog = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      installation: Schema.NonEmptyString,
      hosts: Schema.Array(SshHost),
      groups: Schema.Array(SshGroup),
      keys: Schema.Array(SshKey),
    }),
  ),
);
const decodePin = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      algorithm: Schema.NonEmptyString,
      fingerprint: Schema.NonEmptyString,
    }),
  ),
);
const decodeIdentity = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      privateKey: Schema.NonEmptyString,
      encrypted: Schema.Boolean,
      publicKey: Schema.NonEmptyString,
    }),
  ),
);
type Catalog = ReturnType<typeof decodeCatalog>;
type Pin = ReturnType<typeof decodePin>;

// The native library advises against RSA user signing until its timing advisory is resolved.
const keyTypes = new Map<string, ssh.SshKeyType>([
  ["ed25519", "ed25519"],
  ["ecdsa-256", "ecdsaP256"],
  ["ecdsa-384", "ecdsaP384"],
]);
const supportedKey =
  /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384)) ([a-zA-Z0-9+/]+={0,2})(?: [^\r\n\0]*)?$/;
export class DeviceSshError extends Schema.TaggedError<
  DeviceSshError,
  { readonly brand: unique symbol }
>()("DeviceSshError", { message: Schema.String }) {}
export const deviceSshError = (message: string) => new DeviceSshError({ message });

function replaceById<T extends { id: string }>(all: readonly T[], item: T) {
  return all.some((other) => other.id === item.id)
    ? all.map((other) => (other.id === item.id ? item : other))
    : [...all, item];
}
function assertPublic(value: unknown) {
  if (containsPrivateKey(JSON.stringify(value)))
    throw deviceSshError(m(msg("Keep private keys in the key importer.")));
}
export function checkDeviceHost(host: SshHost) {
  assertPublic(host);
  if (host.policy !== "auto" || host.cipher || host.kex || host.auth === "auto") {
    throw deviceSshError(
      m(msg("This device cannot enforce those SSH settings. Choose a supported profile.")),
    );
  }
  if (host.auth === "key" && !host.keyId)
    throw deviceSshError(m(msg("Choose a key before connecting.")));
}

async function registerKey(action: Extract<SshAction, { type: "generateKey" | "importKey" }>) {
  assertPublic(action.name);
  let privateKey: string, publicKey: string, fingerprint: string, encrypted: boolean;
  if (action.type === "generateKey") {
    const type = keyTypes.get(action.algorithm);
    if (!type || !action.passphrase.trim())
      throw deviceSshError(m(msg("Choose a supported key type and a passphrase.")));
    assertPublic(action.comment);
    const pair = await ssh.generateKeyPair({
      type,
      passphrase: action.passphrase,
      comment: action.comment,
    });
    ({ privateKey, publicKey, fingerprint } = pair);
    encrypted = true;
  } else {
    if (action.newPassphrase)
      throw deviceSshError(m(msg("Change the passphrase before importing this key.")));
    privateKey = action.privateKey;
    ({ publicKey, fingerprint, encrypted } = ssh.inspectPrivateKey(
      privateKey,
      action.passphrase || undefined,
    ));
  }
  publicKey = publicKey.trim();
  const algorithm = supportedKey.exec(publicKey)?.[1];
  if (!algorithm)
    throw deviceSshError(m(msg("This device supports Ed25519 and ECDSA P-256 or P-384 keys.")));
  assertPublic(publicKey);
  const key: SshKey = {
    id: uuidv4(),
    name: action.name,
    algorithm,
    publicKey,
    fingerprint,
    exportable: false,
  };
  await SecureStore.setItemAsync(
    keyStorageKey(key.id),
    JSON.stringify({ privateKey, encrypted, publicKey }),
    deviceOnly,
  );
  return key;
}

export async function readDeviceIdentity(key: SshKey) {
  const raw = await SecureStore.getItemAsync(keyStorageKey(key.id), deviceOnly);
  const identity = raw && decodeIdentity(raw);
  if (!identity || identity.publicKey !== key.publicKey)
    throw deviceSshError(
      m(msg("The key is unavailable on this device. Unlock your device or import it again.")),
    );
  return identity;
}

export function publicKeyInstallCommand(publicKey: string) {
  const match = supportedKey.exec(publicKey);
  if (!match) throw deviceSshError(m(msg("Invalid public key.")));
  const line = match[1] + " " + match[2];
  return (
    'umask 077; d="$HOME/.ssh"; f="$d/authorized_keys"; ' +
    'test -n "$HOME" && test ! -L "$d" && mkdir -p "$d" && test ! -L "$f" && ' +
    '(test ! -e "$f" || (test -f "$f" && test -r "$f")) && ' +
    '(test -f "$f" && grep -Fq \'' +
    match[2] +
    "' \"$f\" || { test $? -eq 1 && printf '\\n%s\\n' '" +
    line +
    '\' >> "$f"; })'
  );
}

export class DeviceSshStore {
  #tail = Promise.resolve();
  #catalog?: Catalog;

  // Serialize writes, including the read-after-confirm check for simultaneous first connections.
  #run<T>(fn: (catalog: Catalog) => Promise<T>): Promise<T> {
    const operation = this.#tail.then(async () => {
      if (!this.#catalog) {
        await whenProtectedDataAvailable();
        const raw = await Storage.getItemAsync(catalogStorageKey);
        if (raw === null)
          await this.#write({ installation: uuidv4(), hosts: [], groups: [], keys: [] });
        else this.#catalog = decodeCatalog(raw);
      }
      if (!this.#catalog) throw deviceSshError(m(msg("Unlock your device to use SSH.")));
      return fn(this.#catalog);
    });
    this.#tail = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }
  async #write(catalog: Catalog) {
    const json = JSON.stringify(catalog);
    const checked = decodeCatalog(json);
    await Storage.setItemAsync(catalogStorageKey, json);
    this.#catalog = checked;
  }
  #public({ hosts, groups, keys }: Catalog): SshCatalog {
    return {
      hosts,
      groups,
      keys,
      capabilities: {
        hostImport: "file",
        keyTypes: [...keyTypes.keys()],
        kex: [],
        ciphers: [],
        ppk: true,
        agent: false,
        version: ssh.nativeVersion(),
      },
    };
  }
  key(id: string | undefined) {
    return this.#run(async (c) => {
      const key = c.keys.find((k) => k.id === id);
      if (!key) throw deviceSshError(m(msg("Choose an available key.")));
      return key;
    });
  }
  markUsed(host: SshHost) {
    return this.#run(async (c) => {
      const saved = c.hosts.find((h) => h.id === host.id);
      if (
        saved &&
        saved.hostname === host.hostname &&
        saved.port === host.port &&
        saved.username === host.username
      ) {
        await this.#write({
          ...c,
          hosts: replaceById(c.hosts, { ...saved, lastUsedAt: new Date().toISOString() }),
        });
      }
    });
  }

  pin(host: Pick<SshHost, "hostname" | "port">, action?: "forget" | Pin) {
    return this.#run(async (c) => {
      const hash = await Crypto.digestStringAsync(
        Crypto.CryptoDigestAlgorithm.SHA256,
        [c.installation, host.hostname.toLowerCase(), host.port].join("/"),
      );
      const address = "zerocode.ssh.host." + hash;
      if (action === "forget") {
        await SecureStore.deleteItemAsync(address, deviceOnly);
        return null;
      }
      const raw = await SecureStore.getItemAsync(address, deviceOnly);
      if (raw !== null) return decodePin(raw);
      if (action)
        await SecureStore.setItemAsync(
          address,
          JSON.stringify({ algorithm: action.algorithm, fingerprint: action.fingerprint }),
          deviceOnly,
        );
      return action ?? null;
    });
  }

  request(action: SshAction): Promise<SshReply> {
    if (action.type === "forgetTrust") return this.pin(action, "forget").then(() => ({}));
    return this.#run(async (c) => {
      let next = c;
      let key: SshKey | undefined;
      switch (action.type) {
        case "catalog":
          break;
        case "importHosts":
          next = { ...c, ...mergeSshHosts(c, action.hosts, uuidv4) };
          break;
        case "saveGroup":
          assertPublic(action.group);
          next = { ...c, groups: replaceById(c.groups, action.group) };
          break;
        case "deleteGroup":
          next = {
            ...c,
            groups: c.groups.filter((g) => g.id !== action.id),
            hosts: c.hosts.map((h) => (h.groupId === action.id ? { ...h, groupId: undefined } : h)),
          };
          break;
        case "saveHost": {
          checkDeviceHost(action.host);
          if (action.host.groupId && !c.groups.some((g) => g.id === action.host.groupId))
            throw deviceSshError(m(msg("Choose an available group.")));
          if (action.host.keyId && !c.keys.some((k) => k.id === action.host.keyId))
            throw deviceSshError(m(msg("Choose an available key.")));
          next = { ...c, hosts: replaceById(c.hosts, action.host) };
          break;
        }
        case "deleteHost":
          next = { ...c, hosts: c.hosts.filter((h) => h.id !== action.id) };
          break;
        case "generateKey":
        case "importKey":
          key = await registerKey(action);
          next = { ...c, keys: [...c.keys, key] };
          break;
        case "renameKey":
          assertPublic(action.name);
          next = {
            ...c,
            keys: c.keys.map((k) => (k.id === action.id ? { ...k, name: action.name } : k)),
          };
          break;
        case "deleteKey":
          if (c.hosts.some((h) => h.keyId === action.id))
            throw deviceSshError(
              m(msg("Choose another sign-in method for hosts using this key first.")),
            );
          await SecureStore.deleteItemAsync(keyStorageKey(action.id), deviceOnly);
          next = { ...c, keys: c.keys.filter((k) => k.id !== action.id) };
          break;
        default:
          throw deviceSshError(m(msg("That SSH operation is unavailable on this device.")));
      }
      if (next !== c) {
        try {
          await this.#write(next);
        } catch (error) {
          if (key) await SecureStore.deleteItemAsync(keyStorageKey(key.id), deviceOnly);
          throw error;
        }
      }
      return {
        catalog: this.#public(next),
        key,
        ...(action.type === "importHosts" ? { imported: next.hosts.length - c.hosts.length } : {}),
      };
    });
  }
}
