import { EnvironmentId } from "@zerocode/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ addToast: vi.fn() }));

vi.mock("../components/ui/toast", () => ({ toastManager: { add: mocks.addToast } }));
vi.mock("../state/session", async () => {
  const [{ some }, { Atom }] = await Promise.all([
    import("effect/Option"),
    import("effect/reactivity"),
  ]);
  const connection = Atom.make(some({ httpBaseUrl: "https://work.example" }));
  return { environmentSession: { preparedConnectionValueAtom: () => connection } };
});
vi.mock("../state/server", async () => {
  const [Effect, { AsyncResult, Atom }] = await Promise.all([
    import("effect/Effect"),
    import("effect/reactivity"),
  ]);
  const status = Atom.make(AsyncResult.initial());
  return {
    serverEnvironment: {
      dataTransfer: () => status,
      startDataImport: { run: () => Effect.succeed({ uploadPath: "/import/token" }) },
      runDataTransferAction: { run: () => Effect.void },
    },
  };
});

import { uploadDataImport } from "./dataTransfer";

const environment = { environmentId: EnvironmentId.make("work"), label: "WORK-PC" };

function setup() {
  vi.stubGlobal("window", new EventTarget());
  mocks.addToast.mockReset();
}

afterEach(() => vi.unstubAllGlobals());

it("sends the file to the environment, and asks before the window closes meanwhile", async () => {
  setup();
  const asksBeforeClosing = () =>
    !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  const requests: Array<readonly [string, string, boolean]> = [];
  vi.stubGlobal("fetch", async (url: string, { body }: { body: ArrayBuffer }) => {
    requests.push([url, new TextDecoder().decode(body), asksBeforeClosing()]);
    return Response.json({ offset: body.byteLength });
  });
  expect(await uploadDataImport(environment, new File(["0123456789"], "export.zst"))).toBe(true);
  expect(requests).toEqual([["https://work.example/import/token?offset=0", "0123456789", true]]);
  expect(asksBeforeClosing()).toBe(false);
  expect(mocks.addToast).not.toHaveBeenCalled();
});

it("says so when the file is no longer there", async () => {
  setup();
  const lost = new File(["0123456789"], "export.zst");
  vi.spyOn(lost, "slice").mockImplementation(() => {
    throw new DOMException("The file was removed.", "NotFoundError");
  });
  expect(await uploadDataImport(environment, lost)).toBe(false);
  expect(mocks.addToast).toHaveBeenCalledOnce();
});
