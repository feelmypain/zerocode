import * as ssh from "@osuki-dev/react-native-ssh";
import type { SshClient } from "@zerocode/client-runtime/ssh";
import {
  SshAction,
  containsPrivateKey,
  type SshEvent,
  type SshPrompt,
  type SshReply,
  type SshSession,
} from "@zerocode/contracts/ssh";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import {
  checkDeviceHost,
  DeviceSshError,
  deviceSshError,
  DeviceSshStore,
  publicKeyInstallCommand,
  readDeviceIdentity,
} from "./deviceSshStore";

type Connection = {
  session: SshSession;
  abort: AbortController;
  history: string;
  offset: number;
  prompt?: { details: SshPrompt; answer: (value: string | null) => void };
  connection?: ssh.SshConnection;
  shell?: ssh.SshShell;
  installing?: boolean;
};
const decode = Schema.decodeUnknownOption(SshAction);
const isDeviceError = Schema.is(DeviceSshError);
const historyLimit = 128 * 1024;

function failure(error: unknown) {
  if (isDeviceError(error)) return error;
  if (ssh.SshError.is(error, "AUTH_FAILED"))
    return deviceSshError(m(msg("Sign-in failed. Check your username, key or password.")));
  if (ssh.SshError.is(error, "KEY"))
    return deviceSshError(m(msg("Could not unlock this key. Check its format and passphrase.")));
  if (ssh.SshError.is(error, "HOST_KEY_REJECTED"))
    return deviceSshError(
      m(msg("Server identity could not be verified. No credentials were sent.")),
    );
  if (ssh.SshError.is(error, "TIMEOUT") || ssh.SshError.is(error, "CONNECT"))
    return deviceSshError(
      m(msg("Could not reach this host. Check the address, port and network.")),
    );
  return deviceSshError(
    m(msg("Could not complete the SSH request. Check your settings and try again.")),
  );
}

export class DeviceSshClient implements SshClient {
  readonly #store = new DeviceSshStore();
  readonly #connections = new Map<string, Connection>();
  readonly #listeners = new Set<(e: SshEvent) => void>();
  subscribe(listener: (event: SshEvent) => void) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  #emit(event: SshEvent) {
    for (const listener of this.#listeners) listener(event);
  }
  #update(state: Connection, update: Partial<SshSession>) {
    state.session = { ...state.session, ...update };
    this.#emit({ type: "session", session: state.session });
  }
  #end(state: Connection, message?: string, exitCode?: number) {
    if (state.abort.signal.aborted) return;
    state.abort.abort();
    state.prompt?.answer(null);
    void state.shell?.close().catch(() => {});
    void state.connection?.disconnect().catch(() => {});
    state.shell = undefined;
    state.connection = undefined;
    this.#update(state, { status: "exited", message, exitCode });
    const old = [...this.#connections.values()].filter((c) => c.session.status === "exited");
    for (const expired of old.slice(0, -8)) this.#connections.delete(expired.session.id);
  }
  #ask(state: Connection, kind: SshPrompt["kind"], message: string, fingerprint?: string) {
    return new Promise<string>((resolve, reject) => {
      if (state.abort.signal.aborted || state.prompt) {
        reject(deviceSshError(m(msg("Connection closed."))));
        return;
      }
      const details: SshPrompt = {
        kind,
        message,
        id: uuidv4(),
        sessionId: state.session.id,
        fingerprint,
      };
      const timer = setTimeout(() => {
        if (state.installing) state.prompt?.answer(null);
        else this.#end(state, m(msg("Sign-in timed out.")));
      }, 120_000);
      const answer = (value: string | null) => {
        clearTimeout(timer);
        state.prompt = undefined;
        if (value === null) reject(deviceSshError(m(msg("Sign-in canceled."))));
        else resolve(value);
      };
      state.prompt = { details, answer };
      this.#emit({ type: "prompt", prompt: details });
    });
  }
  async #auth(state: Connection, host = state.session.host): Promise<ssh.SshAuth> {
    if (host.auth === "key") {
      const key = await this.#store.key(host.keyId);
      const identity = await readDeviceIdentity(key);
      const passphrase = identity.encrypted
        ? await this.#ask(
            state,
            "passphrase",
            m(msg("Enter the passphrase to unlock your key on this device.")),
          )
        : undefined;
      return { type: "privateKey", privateKey: identity.privateKey, passphrase };
    }
    const password = await this.#ask(
      state,
      "password",
      m(msg("Password for this sign-in only. It will be sent after server verification.")),
    );
    return { type: "password", password };
  }
  async #open(state: Connection, action: Extract<SshAction, { type: "connect" }>) {
    const { host, cols, rows, command } = action;
    const signal = state.abort.signal;
    const known = await this.#store.pin(host);
    const auth = await this.#auth(state);
    if (signal.aborted) return;
    const connection = await ssh.connect({
      host: host.hostname,
      port: host.port,
      username: host.username,
      signal,
      auth,
      connectTimeoutMs: 150_000,
      hostKeyAlgorithms: known ? [known.algorithm] : undefined,
      verifyHostKey: async (key) => {
        if (signal.aborted || !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(key.fingerprint)) return false;
        this.#update(state, { fingerprint: key.fingerprint, hostKey: key.algorithm });
        if (!known) {
          const answer = await this.#ask(state, "trust", key.algorithm, key.fingerprint);
          if (answer !== "yes" || signal.aborted) return false;
        }
        const actual = await this.#store.pin(host, known ? undefined : key);
        if (
          !actual ||
          actual.fingerprint !== key.fingerprint ||
          actual.algorithm !== key.algorithm ||
          (known && known.fingerprint !== key.fingerprint)
        ) {
          this.#end(
            state,
            m(
              msg(
                "Server identity changed. Sign-in blocked. Verify the new fingerprint independently before forgetting the saved identity.",
              ),
            ),
          );
          return false;
        }
        return !signal.aborted;
      },
      onKeyboardInteractive: async (challenge) => {
        const values: string[] = [];
        for (const prompt of challenge.prompts) {
          values.push(
            await this.#ask(
              state,
              "challenge",
              prompt.prompt.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 512),
            ),
          );
        }
        return values;
      },
      onDisconnected: () => this.#end(state, m(msg("SSH connection lost."))),
    });
    if (signal.aborted) {
      await connection.disconnect();
      return;
    }
    state.connection = connection;
    const decoder = new TextDecoder();
    const onData = (data: string) => {
      if (!data || signal.aborted) return;
      state.offset += data.length;
      state.history = (state.history + data).slice(-historyLimit);
      this.#emit({ type: "data", sessionId: state.session.id, data, offset: state.offset });
    };
    const shell = await connection.openShell(
      { cols, rows, command },
      {
        onData: (bytes) => onData(decoder.decode(new Uint8Array(bytes), { stream: true })),
        onClosed: (code) => {
          onData(decoder.decode());
          this.#end(state, undefined, code);
        },
      },
    );
    if (signal.aborted) {
      await shell.close();
      return;
    }
    state.shell = shell;
    this.#update(state, { status: "connected" });
    void this.#store.markUsed(host).catch(() => {});
  }
  async request(input: SshAction): Promise<SshReply> {
    try {
      const decoded = decode(input);
      if (decoded._tag === "None")
        throw deviceSshError(m(msg("Check your SSH settings and try again.")));
      const action = decoded.value;
      if (action.type === "sessions") {
        const all = [...this.#connections.values()];
        return {
          sessions: all.map((c) => c.session),
          prompts: all.flatMap((c) => (c.prompt ? [c.prompt.details] : [])),
        };
      }
      if (!("sessionId" in action)) {
        try {
          ssh.nativeVersion();
        } catch {
          throw deviceSshError(
            m(
              msg(
                "This build does not support direct SSH. Update the app or select a paired machine.",
              ),
            ),
          );
        }
      }
      if (action.type === "connect") {
        checkDeviceHost(action.host);
        if (action.command && containsPrivateKey(action.command))
          throw deviceSshError(m(msg("Keep private keys in the key importer.")));
        if (
          [...this.#connections.values()].filter((c) => c.session.status !== "exited").length >= 8
        )
          throw deviceSshError(m(msg("Disconnect an SSH session before opening another.")));
        const session: SshSession = {
          host: action.host,
          id: uuidv4(),
          status: "connecting",
          ...(action.command !== undefined ? { oneOff: true } : {}),
        };
        const state: Connection = {
          session,
          abort: new AbortController(),
          history: "",
          offset: 0,
        };
        this.#connections.set(session.id, state);
        this.#emit({ type: "session", session });
        void this.#open(state, action).catch((error) => this.#end(state, failure(error).message));
        return { session };
      }
      if (!("sessionId" in action)) {
        if (
          action.type === "forgetTrust" &&
          [...this.#connections.values()].some(
            ({ session }) =>
              session.status !== "exited" &&
              session.host.hostname.toLowerCase() === action.hostname.toLowerCase() &&
              session.host.port === action.port,
          )
        ) {
          throw deviceSshError(
            m(msg("Disconnect active sessions on this server before resetting trust.")),
          );
        }
        return await this.#store.request(action);
      }
      const state = this.#connections.get(action.sessionId);
      if (!state) throw deviceSshError(m(msg("Session is no longer available.")));
      switch (action.type) {
        case "answer":
          if (state.prompt?.details.id !== action.id)
            throw deviceSshError(m(msg("This sign-in request has expired.")));
          if (action.value === null && !state.installing)
            this.#end(state, m(msg("Sign-in canceled.")));
          else state.prompt.answer(action.value);
          break;
        case "history":
          return {
            session: state.session,
            history: state.history,
            historyOffset: state.offset,
            prompts: state.prompt ? [state.prompt.details] : [],
          };
        case "disconnect":
          this.#end(state);
          this.#connections.delete(action.sessionId);
          break;
        case "resize":
        case "write":
          if (
            !state.shell ||
            state.session.status !== "connected" ||
            (action.type === "write" && (state.session.oneOff || state.prompt))
          )
            throw deviceSshError(m(msg("Session is no longer available.")));
          if (action.type === "resize") state.shell.resize(action.cols, action.rows);
          else state.shell.write(action.data);
          break;
        case "installKey": {
          const key = await this.#store.key(action.keyId);
          await readDeviceIdentity(key);
          if (
            state.installing ||
            state.session.oneOff ||
            !state.connection ||
            state.session.status !== "connected" ||
            !state.session.fingerprint
          )
            throw deviceSshError(m(msg("Sign in to a verified host before installing a key.")));
          state.installing = true;
          try {
            const { host, fingerprint, hostKey } = state.session;
            const auth = await this.#auth(state, { ...host, auth: "key", keyId: key.id });
            const result = await state.connection.exec(publicKeyInstallCommand(key.publicKey));
            if (result.exitCode !== 0)
              throw deviceSshError(
                m(
                  msg(
                    "Could not install this key. Copy the public key to your hosting panel instead.",
                  ),
                ),
              );
            try {
              const verification = await ssh.connect({
                host: host.hostname,
                port: host.port,
                username: host.username,
                auth,
                signal: state.abort.signal,
                hostKeyAlgorithms: hostKey ? [hostKey] : undefined,
                verifyHostKey: (presented) =>
                  presented.algorithm === hostKey && presented.fingerprint === fingerprint,
              });
              await verification.disconnect();
            } catch {
              throw deviceSshError(
                m(
                  msg(
                    "Key added, but sign-in failed. Keep this session open and verify the server’s authorized keys.",
                  ),
                ),
              );
            }
          } finally {
            state.installing = false;
          }
          break;
        }
      }
      return {};
    } catch (error) {
      throw failure(error);
    }
  }
}

export const deviceSshClient = new DeviceSshClient();
