import { EnvironmentId, type ServerConfig } from "@zerocode/contracts";
import type { Atom } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  const entries = new Map(["work", "laptop"].map((id) => [id, { enabled: true }]));
  return { environmentCatalog: { catalogValueAtom: Atom.make({ isReady: true, entries }) } };
});
vi.mock("./session", async () => {
  const { Atom } = await import("effect/reactivity");
  const configAtom = Atom.family(() => Atom.make(null).pipe(Atom.keepAlive));
  return { environmentSession: { initialConfigValueAtom: configAtom } };
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { startReplacedDataReloads } from "./replacedData";
import { environmentSession } from "./session";

/** Null while the environment is offline. */
function connect(id: string, config: { readonly dataReplacedAt?: string } | null) {
  appAtomRegistry.set(
    environmentSession.initialConfigValueAtom(
      EnvironmentId.make(id),
    ) as Atom.Writable<ServerConfig | null>,
    config && ({ environment: config } as ServerConfig),
  );
}

afterEach(() => vi.unstubAllGlobals());

const earlier = { dataReplacedAt: "2026-12-21T10:00:00.000Z" };
const later = { dataReplacedAt: "2026-12-22T10:00:00.000Z" };

it.each([
  { change: "its first import", before: {}, after: later, reloads: 1 },
  { change: "another import", before: earlier, after: later, reloads: 1 },
  { change: "a plain restart", before: earlier, after: earlier, reloads: 0 },
  { change: "deleting the replaced data", before: earlier, after: {}, reloads: 0 },
])("reloads $reloads times when an environment is back after $change", (example) => {
  const reload = vi.fn();
  vi.stubGlobal("window", { location: { reload } });
  connect("work", null);
  connect("laptop", null);
  const stop = startReplacedDataReloads();
  connect("work", example.before);
  connect("laptop", later);
  connect("work", null);
  expect(reload).not.toHaveBeenCalled();
  connect("work", example.after);
  expect(reload).toHaveBeenCalledTimes(example.reloads);
  stop();
});
