import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  DATA_IMPORT_CHUNK_BYTES,
  DATA_IMPORT_IDLE_MINUTES,
  type DataImportState,
  type DataTransferAction,
  DataTransferError,
  type DataTransferStatus,
  EnvironmentId,
} from "@zerocode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as TestClock from "effect/testing/TestClock";
import { mFallback } from "gt-i18n";
import { vi } from "vite-plus/test";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { createDataTransferClient, sendDataImport } from "./dataTransfer.ts";

type Chunk = readonly [start: number, end: number];
type Fault = "request lost" | "answer lost" | number | null;

const MIB = 1024 * 1024;
const FILE = {
  sizeBytes: 2.5 * DATA_IMPORT_CHUNK_BYTES,
  readChunk: async (start: number, end: number): Promise<Chunk> => [start, end],
};
const STARTS = [0, DATA_IMPORT_CHUNK_BYTES, 2 * DATA_IMPORT_CHUNK_BYTES] as const;

/** Takes the file as the server does, behind a connection with these faults, one per request. */
function serve(...faults: ReadonlyArray<Fault>) {
  const upcoming = [...faults];
  const urls: Array<string> = [];
  const chunks: Array<Chunk> = [];
  const server = {
    address: "https://work.example" as string | null,
    received: 0,
    largestBody: Number.POSITIVE_INFINITY,
  };
  const post = async (url: string, chunk: Chunk, _signal: AbortSignal) => {
    urls.push(url);
    chunks.push(chunk);
    const [start, end] = chunk;
    const fault = upcoming.shift() ?? null;
    if (fault === "request lost") throw new TypeError("Failed to fetch");
    if (typeof fault === "number") return { status: fault, json: async () => null };
    if (end - start > server.largestBody) return { status: 413, json: async () => null };
    const accepted = start === server.received;
    if (accepted) server.received = end;
    if (fault === "answer lost") throw new TypeError("Failed to fetch");
    return { status: accepted ? 200 : 409, json: async () => ({ offset: server.received }) };
  };
  const send = sendDataImport({
    ...FILE,
    uploadPath: "/import/token",
    resolveUrl: (path) => server.address && `${server.address}${path}`,
    post,
  });
  return { server, post, send, urls, chunks, starts: () => chunks.map(([start]) => start) };
}

const losses = (count: number) => Array.from({ length: count }, (): Fault => "request lost");
const repeat = (count: number, start: number) => Array.from({ length: count }, () => start);

/** Lets the requests settle, which the test clock does not wait for, at every step of the wait. */
const advance = (seconds: number) =>
  Effect.gen(function* () {
    for (let passed = 0; passed < seconds; passed += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");
    }
  });

describe("sendDataImport", () => {
  const [first, second, third] = STARTS;

  it.effect.each<{ connection: string; faults: Fault[]; starts: number[] }>([
    { connection: "a steady connection", faults: [], starts: [first, second, third] },
    {
      connection: "a lost request",
      faults: ["request lost"],
      starts: [first, first, second, third],
    },
    // The chunk arrived, so its second try is refused with where the next one starts.
    { connection: "a lost answer", faults: ["answer lost"], starts: [first, first, second, third] },
    {
      connection: "tunnels that are busy or lost their server",
      faults: [null, 502, 429, 520],
      starts: [first, ...repeat(4, second), third],
    },
    {
      connection: "two losses of ten minutes",
      faults: [...losses(25), null, ...losses(25)],
      starts: [...repeat(26, first), ...repeat(26, second), third],
    },
  ])("sends the whole file in order over $connection", ({ faults, starts }) =>
    Effect.gen(function* () {
      const { server, send, starts: sent } = serve(...faults);
      const sending = yield* Effect.forkChild(send);
      yield* advance(2 * 60 * DATA_IMPORT_IDLE_MINUTES + 60);
      expect(yield* Fiber.join(sending)).toBe("sent");
      expect(server.received).toBe(FILE.sizeBytes);
      expect(sent()).toEqual(starts);
    }),
  );

  it.effect("waits for a reconnect and follows the server to its new address", () =>
    Effect.gen(function* () {
      const { server, send, urls } = serve();
      server.address = null;
      const sending = yield* Effect.forkChild(send);
      yield* advance(5);
      expect(urls).toEqual([]);
      server.address = "https://tunnel.example";
      yield* advance(10);
      expect(yield* Fiber.join(sending)).toBe("sent");
      expect(urls[0]).toBe("https://tunnel.example/import/token?offset=0");
      expect(server.received).toBe(FILE.sizeBytes);
    }),
  );

  it.effect("gives up only when the server has stopped waiting", () =>
    Effect.gen(function* () {
      const { send } = serve(...losses(100));
      const sending = yield* Effect.forkChild(Effect.flip(send));
      yield* advance(60 * DATA_IMPORT_IDLE_MINUTES);
      expect(sending.pollUnsafe()).toBeUndefined();
      yield* advance(61);
      expect(yield* Fiber.join(sending)).toMatchObject({ serverWaits: false });
    }),
  );

  it.effect("sends smaller chunks through a proxy that takes less at once", () =>
    Effect.gen(function* () {
      const { server, send, chunks } = serve();
      server.largestBody = MIB;
      expect(yield* send).toBe("sent");
      expect(server.received).toBe(FILE.sizeBytes);
      const sizes = chunks.map(([start, end]) => (end - start) / MIB);
      expect(sizes.slice(0, 5)).toEqual([8, 4, 2, 1, 1]);
    }),
  );

  it.effect.each([
    { status: 404, outcome: "gone" },
    { status: 422, outcome: "refused" },
  ])("stops at $status, since the server does not want the rest", ({ status, outcome }) =>
    Effect.gen(function* () {
      const { send, starts } = serve(null, status);
      expect(yield* send).toBe(outcome);
      expect(starts()).toEqual([first, second]);
    }),
  );

  it.effect.each([401, 403, 500])("says that the upload was refused with %i", (status) =>
    Effect.gen(function* () {
      const { send, starts } = serve(null, status);
      const error = yield* Effect.flip(send);
      expect(error.serverWaits).toBe(true);
      expect(error.message).toContain(`HTTP status ${status}`);
      expect(starts()).toEqual([first, second]);
    }),
  );

  it.effect("says that the upload was refused when even a small chunk is too large", () =>
    Effect.gen(function* () {
      const { server, send } = serve();
      server.largestBody = 1024;
      expect((yield* Effect.flip(send)).message).toContain("HTTP status 413");
    }),
  );
});

describe("createDataTransferClient", () => {
  const environmentId = EnvironmentId.make("work");
  const uploadPath = "/import/token";
  const cancelOwn: DataTransferAction = { type: "cancel-import", uploadPath };
  const cutOff = new DataTransferError({ reason: "The connection closed." });
  type Answer<A> = Effect.Effect<A, DataTransferError | EnvironmentRpcUnavailableError>;

  function setup(...faults: ReadonlyArray<Fault>) {
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    const statusOf = (importing: DataImportState) =>
      AsyncResult.success<DataTransferStatus>({
        export: { status: "idle" },
        import: importing,
        previous: null,
      });
    const status = Atom.make(statusOf({ status: "idle" })).pipe(Atom.keepAlive);
    const connection = Atom.make(Option.some({ httpBaseUrl: "https://work.example" }));
    const { server, post, chunks } = serve(...faults);
    const holds = new Set<symbol>();
    const mocks = {
      post: vi.fn(post),
      start: vi.fn((): Answer<{ readonly uploadPath: string }> => Effect.succeed({ uploadPath })),
      action: vi.fn((_action: DataTransferAction): Answer<void> => Effect.void),
    };
    const client = createDataTransferClient({
      registry,
      server: {
        dataTransfer: () => status,
        startDataImport: { label: "start", run: () => mocks.start() },
        runDataTransferAction: { label: "act", run: (_, { input }) => mocks.action(input) },
      },
      connectionAtom: () => connection,
      post: mocks.post,
      holdApp: () => {
        const hold = Symbol("hold");
        holds.add(hold);
        return () => holds.delete(hold);
      },
      resolve: mFallback,
    });
    return {
      ...client,
      ...mocks,
      chunks,
      server,
      publish: (importing: DataImportState) => registry.set(status, statusOf(importing)),
      /** What the app shows, and whether it is kept open and awake. */
      app: () => ({ phase: registry.get(client.uploadAtom(environmentId)), held: holds.size > 0 }),
      actions: () => mocks.action.mock.calls.map(([action]) => action),
    };
  }

  /** Starts an upload whose first request gets no answer. */
  async function setupSending() {
    const transfer = setup();
    transfer.post.mockImplementationOnce(() => new Promise(() => {}));
    const upload = transfer.uploadImport(environmentId, FILE);
    await vi.advanceTimersByTimeAsync(0);
    expect(transfer.app()).toEqual({ phase: "sending", held: true });
    return { ...transfer, upload, signal: transfer.post.mock.calls[0]![2] };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the file, and lets the app go afterwards", async () => {
    const { uploadImport, server, app, actions } = setup();
    expect(await uploadImport(environmentId, FILE)).toBeNull();
    expect(server.received).toBe(FILE.sizeBytes);
    expect(app()).toEqual({ phase: null, held: false });
    expect(actions()).toEqual([]);
  });

  it.each<{
    problem: string;
    faults?: Fault[];
    file?: Partial<typeof FILE>;
    status?: DataImportState;
    failure: string | null;
    actions?: DataTransferAction[];
  }>([
    { problem: "an empty file", file: { sizeBytes: 0 }, failure: "The file is empty." },
    {
      problem: "a file that cannot be read",
      file: { readChunk: () => Promise.reject(new Error("The file was removed.")) },
      failure: "The file could not be read.",
      actions: [cancelOwn],
    },
    {
      problem: "a proxy that refuses the file",
      faults: [403],
      failure: "refused with HTTP status 403",
      actions: [cancelOwn],
    },
    { problem: "a server that restarted", faults: [404], failure: "The upload was interrupted" },
    {
      problem: "a server that waited too long and says so",
      faults: [404],
      status: { status: "failed", reason: "The upload stopped." },
      failure: null,
    },
    { problem: "a file that the server refuses", faults: [422], failure: null },
  ])("tells what the server's status cannot: $problem", async (example) => {
    const { uploadImport, publish, app, actions } = setup(...(example.faults ?? []));
    if (example.status) publish(example.status);
    const failure = await uploadImport(environmentId, { ...FILE, ...example.file });
    if (example.failure === null) expect(failure).toBeNull();
    else expect(failure).toContain(example.failure);
    expect(actions()).toEqual(example.actions ?? []);
    expect(app()).toEqual({ phase: null, held: false });
  });

  it("says why the server does not start an import, and can cancel the one that is open", async () => {
    const { uploadImport, cancelImport, start, app, actions } = setup();
    start.mockReturnValue(Effect.fail(new DataTransferError({ reason: "One is open already." })));
    expect(await uploadImport(environmentId, FILE)).toBe("One is open already.");
    expect(await cancelImport(environmentId)).toBeNull();
    expect(actions()).toEqual([{ type: "cancel-import" }]);
    expect(app().phase).toBeNull();
  });

  it("stops at once when cancelled offline, and tells the server after a reconnect", async () => {
    const { upload, signal, cancelImport, action, app, actions } = await setupSending();
    action.mockReturnValueOnce(
      Effect.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "Not connected." })),
    );
    const cancelled = cancelImport(environmentId);
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(true);
    expect(app()).toEqual({ phase: "cancelling", held: false });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.all([cancelled, upload])).toEqual([null, null]);
    expect(actions()).toEqual([cancelOwn, cancelOwn]);
    expect(app().phase).toBeNull();
  });

  it("cancels an upload that the server is still starting", async () => {
    const { uploadImport, cancelImport, start, chunks, actions } = setup();
    const started = Deferred.makeUnsafe<{ readonly uploadPath: string }>();
    start.mockReturnValue(Deferred.await(started));
    const upload = uploadImport(environmentId, FILE);
    const cancelled = cancelImport(environmentId);
    await vi.advanceTimersByTimeAsync(0);
    expect(actions()).toEqual([]);
    Deferred.doneUnsafe(started, Effect.succeed({ uploadPath }));
    expect(await Promise.all([cancelled, upload])).toEqual([null, null]);
    expect(actions()).toEqual([cancelOwn]);
    expect(chunks).toEqual([]);
  });

  it("says why the server does not cancel an upload", async () => {
    const { upload, cancelImport, action } = await setupSending();
    action.mockReturnValue(Effect.fail(new DataTransferError({ reason: "Already applying." })));
    expect(await cancelImport(environmentId)).toBe("Already applying.");
    expect(await upload).toBeNull();
  });

  it.each([
    { status: "applying", failure: null },
    { status: "restarting", failure: null },
    { status: "restart-needed", failure: null },
    { status: "idle", failure: cutOff.message },
  ] as const)("a cut-off answer means $failure while the server is $status", async (example) => {
    const { switchData, action, publish } = setup();
    action.mockImplementation(() => {
      publish({ status: example.status });
      return Effect.fail(cutOff);
    });
    const switched = await switchData(environmentId, { type: "apply-import", folders: {} });
    expect(switched).toBe(example.failure);
  });
});
