import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { terminalOutputReplay, terminalOutputText } from "@zerocode/client-runtime/state/terminal";
import type { EnvironmentId } from "@zerocode/contracts";
import {
  containsPrivateKey,
  isSshHybridExchange,
  type SshCatalog,
  type SshKey,
  type SshPrompt,
  type SshSession,
} from "@zerocode/contracts/ssh";
import * as Clipboard from "expo-clipboard";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AppState, ScrollView, View } from "react-native";
import {
  KeyboardAvoidingView,
  KeyboardController,
  useKeyboardState,
} from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { Sheet } from "../../components/ui/Sheet";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { TerminalSurface, type TerminalSurfaceHandle } from "../terminal/NativeTerminalSurface";
import { TerminalContextSheet } from "../terminal/TerminalContextSheet";
import {
  hasNativeTerminalSurface,
  supportsNativeTerminalOutput,
} from "../terminal/nativeTerminalModule";
import {
  encodeTerminalPaste,
  resolveModifiedTerminalInput,
  type PendingModifier,
} from "../terminal/terminalInput";
import { sshSharing, useSshAgent, useSshAttachment } from "./SshAgentNotice";
import { observeSession, type SshView } from "./sshStream";
import {
  Help,
  SshField,
  SshForm,
  endpoint,
  sshProblem,
  useSshOrigin,
  type SshOrigin,
  type ThreadContext,
} from "./sshUi";

type Params = ThreadContext & { environmentId: EnvironmentId | null; sessionId: string };
type Panel = "details" | "search" | "install";
type SessionDisplay =
  | { phase: "loading"; view?: SshView | undefined }
  | { phase: "ready"; view: SshView }
  | { phase: "failed"; view: SshView | undefined; error: string };

export function SshSessionRouteScreen({ route }: StaticScreenProps<Params>) {
  const params = route.params;
  const { origin, label } = useSshOrigin(params.environmentId);
  const gt = useGT();
  const navigation = useNavigation();
  if (!origin)
    return (
      <>
        <AppBar title={gt("SSH terminal")} subtitle={label} onBack={() => navigation.goBack()} />
        <ScreenContent surface="screen">
          <SshForm>
            <Help error>
              {gt(
                "This machine is unavailable. Reconnect it to check whether the SSH session is still running.",
              )}
            </Help>
          </SshForm>
        </ScreenContent>
      </>
    );
  return (
    <SessionView key={origin.owner + "/" + params.sessionId} origin={origin} params={params} />
  );
}

function SignIn({
  prompt,
  session,
  origin,
  onDone,
}: {
  prompt: SshPrompt;
  session: SshSession;
  origin: SshOrigin;
  onDone: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trust = prompt.kind === "trust";
  const valid = !trust || /^SHA256:[A-Za-z0-9+/]{43}=?$/.test(prompt.fingerprint ?? "");
  const submit = async (answer: string | null) => {
    if (busy) return;
    setBusy(true);
    setValue("");
    try {
      await origin.transport.request({
        type: "answer",
        sessionId: session.id,
        id: prompt.id,
        value: answer,
      });
      onDone();
    } catch (cause) {
      setError(sshProblem(cause));
      setBusy(false);
    }
  };
  return (
    <SshForm>
      <AppText textRole="body" selectable>
        {origin.label + "\n" + endpoint(session.host)}
      </AppText>
      {session.host.production ? <Help error>{gt("Production")}</Help> : null}
      {trust ? (
        <>
          <AppText textRole="body">{gt("Verify the server identity")}</AppText>
          <Help>
            {gt(
              "Compare this SHA-256 fingerprint with your hosting panel or ask your administrator over a trusted channel. Cancel if you cannot verify it.",
            )}
          </Help>
          <AppText textRole="body" selectable className="rounded-2xl bg-card-alt p-4">
            {prompt.fingerprint}
          </AppText>
        </>
      ) : (
        <>
          <Help>
            {origin.environmentId === null
              ? prompt.kind === "challenge"
                ? gt("This answer is used for this sign-in only.")
                : prompt.message
              : gt(
                  "This answer is sent through the selected ZeroCode machine. Continue only if you trust it.",
                )}
          </Help>
          {prompt.kind === "challenge" ? (
            <AppText textRole="body">
              {gt("Server challenge · {message}", { message: prompt.message })}
            </AppText>
          ) : null}
          <SshField
            autoFocus
            secureTextEntry
            maxLength={4096}
            label={
              prompt.kind === "passphrase"
                ? gt("Key passphrase")
                : prompt.kind === "password"
                  ? gt("Password")
                  : gt("Response")
            }
            value={value}
            onChangeText={setValue}
            onSubmitEditing={() => void submit(value)}
          />
        </>
      )}
      {error ? <Help error>{error}</Help> : null}
      <Button
        fullWidth
        tone="primary"
        label={trust ? gt("Trust and continue") : gt("Continue")}
        loading={busy}
        disabled={!valid}
        onPress={() => void submit(trust ? "yes" : value)}
      />
      <Button fullWidth label={gt("Cancel")} disabled={busy} onPress={() => void submit(null)} />
    </SshForm>
  );
}

function ConnectionInfo({ origin, session }: { origin: SshOrigin; session: SshSession }) {
  const gt = useGT();
  const unknown = gt("Unknown");
  const fields = [
    [gt("Connection"), origin.label],
    [gt("Destination"), endpoint(session.host)],
    [gt("SSH key exchange"), session.kex ?? unknown],
    [gt("SSH session cipher"), session.cipher ?? unknown],
    [gt("Server key"), session.hostKey ?? unknown],
    [gt("Server fingerprint"), session.fingerprint ?? unknown],
    [
      gt("Sign-in method"),
      session.host.auth === "key"
        ? gt("Private key")
        : session.host.auth === "password"
          ? gt("Password")
          : gt("SSH agent"),
    ],
  ];
  return (
    <SshForm>
      {fields.map(([name, value]) => (
        <View key={name} className="gap-1">
          <Help>{name}</Help>
          <AppText textRole="body" selectable>
            {value}
          </AppText>
        </View>
      ))}
      <Help>
        {origin.environmentId === null
          ? gt(
              "This SSH connection goes directly from your device. The native client does not report negotiated key exchange or cipher details.",
            )
          : gt(
              "SSH protects the connection from your ZeroCode machine to the destination. The connection to that machine is separate.",
            )}
      </Help>
    </SshForm>
  );
}

function SearchOutput({ view }: { view: SshView }) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const lines = terminalOutputText(view.buffer.output).split("\n");
  const matches = query
    ? lines.filter((line) => line.toLowerCase().includes(query.toLowerCase()))
    : [];
  return (
    <SshForm>
      <SshField
        autoFocus
        label={gt("Search terminal output")}
        value={query}
        onChangeText={setQuery}
      />
      {query ? (
        <Help>{gt("Matches in recent output · {count}", { count: matches.length })}</Help>
      ) : null}
      <AppText selectable textRole="footnote">
        {matches.slice(-100).join("\n")}
      </AppText>
    </SshForm>
  );
}

function SessionView({ params, origin }: { params: Params; origin: SshOrigin }) {
  const gt = useGT();
  const { sessionId, threadId, threadEnvironmentId } = params;
  const { transport } = origin;
  const navigation = useNavigation();
  const focused = useIsFocused();
  const [active, setActive] = useState(AppState.currentState === "active");
  const contentTopInset = useContentTopInset();
  const insets = useSafeAreaInsets();
  const visibleKeyboard = useKeyboardState((state) => state.isVisible);
  const { appearance } = useAppearancePreferences();
  const [display, setDisplay] = useState<SessionDisplay>({ phase: "loading" });
  const { view } = display;
  const live = useRef(false);
  const [retry, setRetry] = useState(0);
  const [answered, setAnswered] = useState("");
  const [panel, setPanel] = useState<Panel | null>(null);
  const [catalog, setCatalog] = useState<SshCatalog>();
  const [installing, setInstalling] = useState(false);
  const [modifier, setModifier] = useState<PendingModifier | null>(null);
  const [captureRequest, setCaptureRequest] = useState(0);
  const [captured, setCaptured] = useState("");
  const [keyboardRequest, setKeyboardRequest] = useState(0);
  const surface = useRef<TerminalSurfaceHandle>(null);
  const agent = useSshAgent(threadEnvironmentId);
  const attached = useSshAttachment();
  const sharing = attached?.session.id === sessionId && attached.origin === origin.id;
  const session = view?.session;
  const connected = display.phase === "ready" && session?.status === "connected";
  const interactive = connected && !session?.oneOff;
  const exited = session?.status === "exited";
  const prompt = view?.prompt?.id !== answered && !exited ? view?.prompt : undefined;

  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- Hide sign-in fields on suspension and restore from the owner stream.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      setActive(state === "active");
    });
    return () => subscription.remove();
  }, []);
  // oxlint-disable-next-line zerocode/no-unreasoned-state-sync -- Reattach to the surviving transport, with at most one terminal update per frame.
  useEffect(() => {
    if (!focused || !active) return;
    let pending: SshView;
    let frame: number | undefined;
    function pause() {
      live.current = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    }
    const stop = observeSession(
      transport,
      sessionId,
      (value) => {
        pending = value;
        if (value.session.status !== "connected") live.current = false;
        if (frame !== undefined) return;
        frame = requestAnimationFrame(() => {
          frame = undefined;
          live.current = pending.session.status === "connected";
          setDisplay({ phase: "ready", view: pending });
        });
      },
      (cause) => {
        pause();
        setDisplay(({ view }) => ({ phase: "failed", view, error: sshProblem(cause) }));
      },
      () => {
        pause();
        setDisplay(({ view }) => ({ phase: "loading", view }));
      },
    );
    return () => {
      pause();
      stop();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Checking the same session again restarts its stream.
  }, [transport, sessionId, focused, active, retry]);

  const fail = (cause: unknown) => Dialog.alert(gt("SSH request failed"), sshProblem(cause));
  const takeOver = () => {
    sshSharing.manualInput(sessionId);
  };
  const disconnect = () => {
    takeOver();
    void transport
      .request({ type: "disconnect", sessionId })
      .then(() => navigation.goBack())
      .catch(fail);
  };
  const reconnect = () => {
    if (!session) return;
    takeOver();
    void transport
      .request({ type: "connect", host: session.host, cols: 80, rows: 24 })
      .then((reply) => {
        if (!reply.session) throw new Error();
        navigation.dispatch(
          StackActions.replace("SshSession", { ...params, sessionId: reply.session.id }),
        );
      })
      .catch(fail);
  };
  function send(data: string) {
    if (!data || !live.current || !interactive || prompt || !active || !focused) return;
    if (containsPrivateKey(data)) {
      Dialog.alert(
        gt("Private key blocked"),
        gt("Use the SSH key importer instead of pasting a private key into the terminal."),
      );
      return;
    }
    takeOver();
    void transport.request({ type: "write", sessionId, data }).catch(fail);
  }
  function paste(text: string) {
    const data = encodeTerminalPaste(text);
    if (data.includes("\r"))
      Dialog.confirm({
        title: gt("Paste multiple lines?"),
        message: gt("Line breaks can execute commands immediately."),
        confirmText: gt("Paste"),
        onConfirm: () => send(data),
      });
    else send(data);
  }
  const input = (data: string) => {
    const resolved = modifier
      ? resolveModifiedTerminalInput({ data, modifier, hostPlatform: "unknown" })
      : { kind: "write" as const, data };
    setModifier(null);
    if (resolved.kind === "paste") void Clipboard.getStringAsync().then(paste).catch(fail);
    else send(resolved.data);
  };
  function install(key: SshKey) {
    if (!session || !interactive || installing) return;
    setPanel(null);
    Dialog.confirm({
      title: gt("Install public key?"),
      message: gt(
        "Add {key} to the authorized keys for {host} on this Unix server and test a second login. The current session stays open.",
        {
          key: key.name + " · " + key.fingerprint,
          host: origin.label + " · " + endpoint(session.host),
        },
      ),
      confirmText: gt("Install and verify"),
      onConfirm: () => {
        takeOver();
        setInstalling(true);
        void transport
          .request({ type: "installKey", sessionId, keyId: key.id })
          .then(() => {
            Dialog.alert(
              gt("Key verified"),
              gt(
                "A second sign-in with this key succeeded. Select it in the saved host’s sign-in settings.",
              ),
            );
          })
          .catch(fail)
          .finally(() => setInstalling(false));
      },
    });
  }
  const attach = () => {
    if (!session || !threadEnvironmentId || !threadId || !agent || !interactive) return;
    Dialog.confirm({
      title: gt("Attach to this chat?"),
      message: gt(
        "Allow the agent to request actions on {host}. Each action needs your approval. Typing in the session stops AI control.",
        { host: origin.label + " · " + endpoint(session.host) },
      ),
      confirmText: gt("Attach session"),
      onConfirm: () => {
        void sshSharing
          .attach({
            threadId,
            threadEnvironmentId,
            agent,
            transport,
            session,
            origin: origin.id,
            label: origin.label,
          })
          .catch(fail);
      },
    });
  };
  const requestCapture = () => {
    if (!view) return;
    KeyboardController.dismiss();
    if (hasNativeTerminalSurface()) setCaptureRequest((n) => n + 1);
    else setCaptured(terminalOutputText(view.buffer.output).slice(-4096));
  };
  const classical = Boolean(session?.kex && !isSshHybridExchange(session.kex));
  const openInstall = () => {
    void transport
      .request({ type: "catalog" })
      .then((reply) => {
        setCatalog(reply.catalog);
        setPanel("install");
      })
      .catch(fail);
  };
  const save = () => {
    if (!session) return;
    void transport
      .request({ type: "catalog" })
      .then((reply) => {
        if (reply.catalog?.hosts.some((h) => h.id === session.host.id)) {
          Dialog.alert(
            gt("Host already saved"),
            gt("Edit it in SSH hosts to change the saved settings."),
          );
          return;
        }
        Dialog.confirm({
          title: gt("Save host?"),
          message: origin.label + "\n" + endpoint(session.host),
          confirmText: gt("Save host"),
          onConfirm: () => {
            void transport
              .request({ type: "saveHost", host: session.host })
              .then(() => Dialog.alert(gt("Host saved")))
              .catch(fail);
          },
        });
      })
      .catch(fail);
  };
  return (
    <>
      <AppBar
        title={session?.host.label ?? gt("SSH terminal")}
        subtitle={session ? origin.label + " · " + endpoint(session.host) : origin.label}
        onBack={() => navigation.goBack()}
        actions={
          session
            ? [
                {
                  icon: { ios: "lock", android: "lock" },
                  accessibilityLabel: gt("Connection details"),
                  onPress: () => setPanel("details"),
                },
              ]
            : []
        }
        menus={
          session
            ? [
                {
                  title: gt("SSH options"),
                  icon: "ellipsis",
                  items: [
                    {
                      id: "search",
                      title: gt("Search terminal"),
                      icon: "magnifyingglass",
                      onPress: () => setPanel("search"),
                    },
                    { id: "save", title: gt("Save host"), disabled: !connected, onPress: save },
                    {
                      id: "install",
                      title: gt("Install public key"),
                      disabled: !interactive || installing || !!prompt,
                      onPress: openInstall,
                    },
                    ...(agent && threadId && threadEnvironmentId
                      ? [
                          {
                            id: "attach",
                            title: sharing ? gt("Stop AI control") : gt("Attach to chat"),
                            disabled:
                              !sharing &&
                              (!interactive || !session.fingerprint || !!attached || !!prompt),
                            onPress: sharing ? takeOver : attach,
                          },
                          {
                            id: "selection",
                            title: gt("Explain selection"),
                            onPress: requestCapture,
                          },
                        ]
                      : []),
                    {
                      id: "disconnect",
                      title: exited ? gt("Close session") : gt("Disconnect"),
                      destructive: true,
                      onPress: () =>
                        exited
                          ? disconnect()
                          : Dialog.confirm({
                              title: gt("Disconnect SSH?"),
                              message: gt(
                                "This ends the remote session. Go back to leave it running.",
                              ),
                              confirmText: gt("Disconnect"),
                              destructive: true,
                              onConfirm: disconnect,
                            }),
                    },
                  ],
                },
              ]
            : []
        }
      />
      <ScreenContent surface="screen">
        <KeyboardAvoidingView
          behavior="padding"
          className="flex-1 bg-screen"
          style={{
            paddingTop: contentTopInset,
            paddingBottom: visibleKeyboard ? 0 : insets.bottom,
          }}
        >
          {!active || !focused ? null : display.phase === "failed" ? (
            <SshForm>
              <Help error>{display.error}</Help>
              <Button label={gt("Check session")} onPress={() => setRetry((n) => n + 1)} />
              {session ? <Button label={gt("Reconnect")} onPress={reconnect} /> : null}
            </SshForm>
          ) : display.phase === "loading" || !view || !session ? (
            <SshForm>
              <Help>{gt("Opening SSH session…")}</Help>
            </SshForm>
          ) : prompt ? (
            <SignIn
              key={prompt.id}
              prompt={prompt}
              session={session}
              origin={origin}
              onDone={() => setAnswered(prompt.id)}
            />
          ) : (
            <>
              {session.host.production || classical || sharing || installing ? (
                <View className="gap-1 px-4 py-2">
                  {session.host.production ? (
                    <Help error>{gt("Production · {host}", { host: endpoint(session.host) })}</Help>
                  ) : null}
                  {classical ? (
                    <Help>{gt("This connection uses classical key exchange.")}</Help>
                  ) : null}
                  {installing ? <Help>{gt("Installing and verifying the key…")}</Help> : null}
                  {sharing ? (
                    <Button
                      size="compact"
                      tone="text"
                      label={gt("Stop AI control")}
                      onPress={takeOver}
                    />
                  ) : null}
                </View>
              ) : null}
              {session.status === "connecting" ? (
                <SshForm>
                  <Help>{gt("Connecting to {host}…", { host: endpoint(session.host) })}</Help>
                  <Button label={gt("Cancel connection")} onPress={disconnect} />
                </SshForm>
              ) : (
                <>
                  <TerminalSurface
                    ref={surface}
                    terminalKey={"ssh/" + origin.id + "/" + session.id}
                    isRunning={connected}
                    readOnly={!interactive}
                    output={view.buffer.output}
                    buffer={
                      supportsNativeTerminalOutput()
                        ? null
                        : terminalOutputReplay(view.buffer.output)
                    }
                    fontSize={appearance.terminalFontSize}
                    style={{ flex: 1 }}
                    keyboardFocusRequest={keyboardRequest}
                    captureRequest={captureRequest}
                    onCapture={(text) => {
                      if (text.trim()) setCaptured(text);
                      else Dialog.alert(gt("No terminal output"));
                    }}
                    onInput={input}
                    onPaste={paste}
                    onResize={(size) => {
                      if (connected)
                        void transport
                          .request({ type: "resize", sessionId, ...size })
                          .catch(() => {});
                    }}
                  />
                  {exited ? (
                    <View className="gap-2 p-4">
                      <Help>
                        {session.message ??
                          (session.exitCode !== undefined
                            ? gt("Session ended with code {code}.", { code: session.exitCode })
                            : gt("Session ended."))}
                      </Help>
                      {session.fingerprint ? (
                        <AppText textRole="footnote" selectable>
                          {session.fingerprint}
                        </AppText>
                      ) : null}
                      <Button
                        fullWidth
                        tone="primary"
                        label={gt("Reconnect")}
                        onPress={reconnect}
                      />
                    </View>
                  ) : interactive ? (
                    <ScrollView
                      horizontal
                      keyboardShouldPersistTaps="always"
                      showsHorizontalScrollIndicator={false}
                      style={{ flexGrow: 0 }}
                      contentContainerStyle={{ gap: 6, paddingHorizontal: 8, paddingVertical: 6 }}
                    >
                      <Button
                        size="compact"
                        label={visibleKeyboard ? gt("Hide") : gt("Keyboard")}
                        icon="keyboard"
                        onPress={() => {
                          if (visibleKeyboard) KeyboardController.dismiss();
                          else {
                            setKeyboardRequest((n) => n + 1);
                            surface.current?.focusKeyboard();
                          }
                        }}
                      />
                      <Button
                        size="compact"
                        label={gt("Ctrl")}
                        tone={modifier === "ctrl" ? "primary" : "secondary"}
                        onPress={() => setModifier(modifier === "ctrl" ? null : "ctrl")}
                      />
                      <Button
                        size="compact"
                        label={gt("Alt")}
                        tone={modifier === "meta" ? "primary" : "secondary"}
                        onPress={() => setModifier(modifier === "meta" ? null : "meta")}
                      />
                      {(
                        [
                          [gt("Esc"), "\x1b"],
                          [gt("Tab"), "\t"],
                          ["←", "\x1b[D"],
                          ["↑", "\x1b[A"],
                          ["↓", "\x1b[B"],
                          ["→", "\x1b[C"],
                          ["Ctrl+C", "\x03"],
                        ] as const
                      ).map(([label, data]) => (
                        <Button
                          key={data}
                          size="compact"
                          label={label}
                          onPress={() => input(data)}
                        />
                      ))}
                      <Button
                        size="compact"
                        label={gt("Paste")}
                        onPress={() => void Clipboard.getStringAsync().then(paste).catch(fail)}
                      />
                    </ScrollView>
                  ) : null}
                </>
              )}
            </>
          )}
        </KeyboardAvoidingView>
      </ScreenContent>
      {panel && session && view ? (
        <Sheet
          title={
            panel === "search"
              ? gt("Search terminal")
              : panel === "details"
                ? gt("Connection details")
                : gt("Install public key")
          }
          onClose={() => setPanel(null)}
        >
          {panel === "details" ? (
            <ConnectionInfo session={session} origin={origin} />
          ) : panel === "search" ? (
            <SearchOutput view={view} />
          ) : (
            <SshForm>
              <Help>
                {gt(
                  "Choose a public key to add. For managed hosting, copy the public key from Keys and add it in your provider’s panel.",
                )}
              </Help>
              <View className="overflow-hidden rounded-2xl">
                {catalog?.keys.map((k) => (
                  <ListRow
                    key={k.id}
                    label={k.name}
                    description={k.fingerprint}
                    onPress={() => install(k)}
                  />
                ))}
              </View>
              {!catalog?.keys.length ? (
                <Help>{gt("Generate a key in SSH hosts, then return to this session.")}</Help>
              ) : null}
            </SshForm>
          )}
        </Sheet>
      ) : null}
      {captured && threadId && threadEnvironmentId && session ? (
        <TerminalContextSheet
          text={captured}
          threadId={threadId}
          environmentId={threadEnvironmentId}
          terminalId={sessionId}
          terminalLabel={endpoint(session.host)}
          onClose={() => setCaptured("")}
          onAttach={() => {
            setCaptured("");
            Dialog.alert(gt("Selection added to your chat draft"));
          }}
        />
      ) : null}
    </>
  );
}
