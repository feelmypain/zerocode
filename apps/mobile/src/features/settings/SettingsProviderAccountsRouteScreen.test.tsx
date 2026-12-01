import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@zerocode/contracts";
import { Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  providers: [] as ReadonlyArray<ServerProvider>,
  authState: {
    phase: "idle" as const,
    flowId: null,
    authorizationUrl: null,
    interaction: null,
    expiresAt: null,
    message: null,
    methods: undefined as
      | undefined
      | ReadonlyArray<{ id: string; name: string; canRemove?: boolean }>,
  },
  start: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  menuActionsByProvider: new Map<
    string,
    ReadonlyArray<{ id: string; title: string; image?: string }>
  >(),
}));

vi.mock("react-native", () => ({
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TextInput: () => null,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: ({ label, onPress }: { label?: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label ?? "Options"}
    </button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    title,
    actions,
    onPressAction,
    children,
  }: {
    title: string;
    actions: ReadonlyArray<{ id: string; title: string; image?: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => {
    mocks.menuActionsByProvider.set(title, actions);
    return (
      <div>
        {children}
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            data-provider={title}
            data-action-id={action.id}
            onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
          >
            {action.title}
          </button>
        ))}
      </div>
    );
  },
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => null,
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./ClaudeAccounts", () => ({
  AddClaudeAccount: () => null,
  ClaudeAccount: () => null,
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: [
      {
        environmentId: EnvironmentId.make("env-1"),
        label: "Local",
        serverConfig: { managedPolicy: undefined } as unknown as ServerConfig,
      },
    ],
  }),
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: () => new Set([EnvironmentId.make("env-1")]),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    providersByEnvironmentAtom: Atom.make(
      new Map([[EnvironmentId.make("env-1"), [] as ReadonlyArray<ServerProvider>]]),
    ),
  },
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === serverEnvironmentMock.removeProviderAuthMethod.permissionAtom("env-1")) {
      return true;
    }
    return new Map([[EnvironmentId.make("env-1"), mocks.providers]]);
  },
}));

const serverEnvironmentMock = vi.hoisted(() => ({
  providerAuthState: () => ({}),
  startProviderAuth: { kind: "start" },
  respondProviderAuth: { kind: "respond" },
  completeProviderAuth: { kind: "complete" },
  cancelProviderAuth: { kind: "cancel" },
  logoutProviderAuth: { kind: "logout" },
  removeProviderAuthMethod: {
    kind: "remove",
    permissionAtom: (_environmentId: string) => "remove-permission-atom",
  },
}));

vi.mock("../../state/server", () => ({ serverEnvironment: serverEnvironmentMock }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: mocks.authState, error: null }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { kind?: string }) =>
    cmd.kind === "start"
      ? mocks.start
      : vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));

import { SettingsProviderAccountsRouteScreen } from "./SettingsProviderAccountsRouteScreen";

function makeAntigravityProvider(
  instanceId: string,
  displayName: string,
  authType: string | undefined,
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("antigravity"),
    displayName,
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: {
      status: "authenticated",
      ...(authType ? { type: authType } : {}),
      canLogout: true,
    },
    setup: { canAuthenticate: true },
    models: [],
  } as unknown as ServerProvider;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.start.mockClear();
  mocks.menuActionsByProvider.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("SettingsProviderAccountsRouteScreen Antigravity account menu parity", () => {
  it("shows Change account for oauth-personal and Reconnect for non-oauth-personal Antigravity auth methods", async () => {
    mocks.providers = [
      makeAntigravityProvider("ag_personal", "Antigravity Personal", "oauth-personal"),
      makeAntigravityProvider("ag_business", "Antigravity Enterprise", "oauth-business"),
      makeAntigravityProvider("ag_key", "Antigravity API Key", "gemini-api-key"),
      makeAntigravityProvider("ag_platform", "Antigravity Platform", "agent-platform"),
    ];

    act(() => {
      root.render(<SettingsProviderAccountsRouteScreen />);
    });

    expect(
      mocks.menuActionsByProvider.get("Antigravity Personal")?.map((action) => action.title),
    ).toEqual(["Change account", "Sign out"]);
    expect(
      mocks.menuActionsByProvider.get("Antigravity Enterprise")?.map((action) => action.title),
    ).toEqual(["Reconnect", "Sign out"]);
    expect(
      mocks.menuActionsByProvider.get("Antigravity API Key")?.map((action) => action.title),
    ).toEqual(["Reconnect", "Sign out"]);
    expect(
      mocks.menuActionsByProvider.get("Antigravity Platform")?.map((action) => action.title),
    ).toEqual(["Reconnect", "Sign out"]);

    const reconnectButton = container.querySelector(
      'button[data-provider="Antigravity API Key"][data-action-id="change"]',
    ) as HTMLButtonElement | null;
    expect(reconnectButton?.textContent).toBe("Reconnect");
    await act(async () => {
      reconnectButton!.click();
    });
    expect(mocks.start).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("env-1"),
      input: { instanceId: ProviderInstanceId.make("ag_key") },
    });
  });
});
