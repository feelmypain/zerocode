import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { DataTransferStatus } from "@zerocode/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerRestart from "../serverRestart.ts";
import * as DataTransfer from "./DataTransfer.ts";
import { exportData } from "./exportData.ts";
import { transferPaths } from "./exportFormat.ts";
import * as DataTransferHttp from "./http.ts";

const makeHome = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-transfer-" });
  const baseDir = path.join(home, ".zerocode");
  const config = ServerConfig.layerTest(home, baseDir);
  const stateDir = path.join(baseDir, "userdata");
  yield* Effect.void.pipe(
    Effect.provide(
      Sqlite.layerFromPath(path.join(stateDir, "statev2.sqlite")).pipe(Layer.provideMerge(config)),
    ),
  );
  return { config, paths: transferPaths(path, stateDir) };
});

const withService = <A, E, R>(
  config: ReturnType<typeof ServerConfig.layerTest>,
  restart: Effect.Effect<void> | null,
  use: (service: DataTransfer.DataTransfer["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(DataTransfer.DataTransfer, use).pipe(
    Effect.provide(
      DataTransfer.layer.pipe(
        Layer.provide(config),
        Layer.provide(Layer.succeed(ServerRestart.ServerRestart, restart)),
      ),
    ),
  );

const until = (
  service: DataTransfer.DataTransfer["Service"],
  reached: (status: DataTransferStatus) => boolean,
) => service.status.pipe(Stream.filter(reached), Stream.runHead, Effect.map(Option.getOrThrow));
const importIs =
  (status: DataTransferStatus["import"]["status"]) => (current: DataTransferStatus) =>
    current.import.status === status;

const tokenOf = (link: string) => link.slice(link.lastIndexOf("/") + 1);

/** A finished export of an empty home, as the bytes a browser would upload. */
const exportBytes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { config } = yield* makeHome();
  const file = path.join(yield* fs.makeTempDirectoryScoped(), "export");
  yield* exportData(file).pipe(Effect.provide(config));
  return yield* fs.readFile(file);
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("DataTransfer", (it) => {
  it.effect("takes an upload in chunks and waits for a restart by hand", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const bytes = yield* exportBytes;
      const { config, paths } = yield* makeHome();
      yield* withService(config, null, (service) =>
        Effect.gen(function* () {
          const half = Math.ceil(bytes.length / 2);
          const { uploadPath } = yield* service.startImport({ sizeBytes: bytes.length });
          const token = tokenOf(uploadPath);
          const send = (from: number, to: number) =>
            service.receiveChunk(token, from, Stream.make(bytes.slice(from, to)));

          const second = yield* Effect.flip(service.startImport({ sizeBytes: 10 }));
          assert.equal(second.reason, "Another import is still open. Finish or cancel it first.");
          yield* service.runAction({ type: "cancel-import", uploadPath: `${uploadPath}-earlier` });
          assert.isNull(yield* service.receiveChunk("another-token", 0, Stream.empty));

          const dropped = Stream.concat(
            Stream.make(bytes.slice(0, 50)),
            Stream.fail("disconnected"),
          );
          assert.deepEqual(yield* service.receiveChunk(token, 0, dropped), {
            accepted: false,
            offset: 0,
          });
          assert.deepEqual(yield* send(0, half), { accepted: true, offset: half });
          // The client never got that answer and sends the chunk again.
          assert.deepEqual(yield* send(0, half), { accepted: false, offset: half });
          assert.deepEqual(yield* send(half, bytes.length), {
            accepted: true,
            offset: bytes.length,
          });
          assert.deepEqual(yield* send(half, bytes.length), {
            accepted: false,
            offset: bytes.length,
          });

          yield* until(service, importIs("review"));
          assert.isFalse(yield* fs.exists(paths.upload));
          yield* service.runAction({ type: "apply-import", folders: {} });
          yield* until(service, importIs("restart-needed"));
          assert.isTrue(yield* fs.exists(paths.plan));

          yield* service.runAction({ type: "cancel-import", uploadPath });
          yield* until(service, importIs("idle"));
          assert.isFalse(yield* fs.exists(paths.plan));
          assert.isFalse(yield* fs.exists(paths.incoming));
        }),
      );
    }),
  );

  it.effect("restarts a supervised server once the import is ready", () =>
    Effect.gen(function* () {
      const bytes = yield* exportBytes;
      const { config } = yield* makeHome();
      const restarted = yield* Deferred.make<void>();
      yield* withService(
        config,
        Deferred.succeed(restarted, undefined).pipe(Effect.asVoid),
        (service) =>
          Effect.gen(function* () {
            const { uploadPath } = yield* service.startImport({ sizeBytes: bytes.length });
            yield* service.receiveChunk(tokenOf(uploadPath), 0, Stream.make(bytes));
            yield* until(service, importIs("review"));
            const seen = yield* service.status.pipe(
              Stream.map((status) => status.import.status),
              Stream.takeUntil((status) => status === "restarting"),
              Stream.runCollect,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* service.runAction({ type: "apply-import", folders: {} });
            assert.deepEqual(yield* Fiber.join(seen), ["review", "applying", "restarting"]);
            assert.isFalse(yield* Deferred.isDone(restarted), "the client gets its answer first");
            const refused = yield* Effect.flip(service.runAction({ type: "cancel-import" }));
            assert.equal(refused.reason, "ZeroCode is already restarting.");
            yield* TestClock.adjust("500 millis");
            yield* Deferred.await(restarted);
          }),
      );
    }),
  );

  it.effect("refuses a wrong file at its first chunk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { config, paths } = yield* makeHome();
      yield* withService(config, null, (service) =>
        Effect.gen(function* () {
          const { uploadPath } = yield* service.startImport({ sizeBytes: 1_000_000 });
          const picture = new Uint8Array(1000).fill(7);
          const error = yield* Effect.flip(
            service.receiveChunk(tokenOf(uploadPath), 0, Stream.make(picture)),
          );
          assert.equal(error.reason, "This file is not a ZeroCode export.");
          const { import: state } = yield* until(service, importIs("failed"));
          assert.deepEqual(state, { status: "failed", reason: error.reason });
          assert.isFalse(yield* fs.exists(paths.upload));
          assert.isNull(yield* service.receiveChunk(tokenOf(uploadPath), 1000, Stream.empty));
          // The next try needs no cleanup.
          yield* service.startImport({ sizeBytes: 10 });
        }),
      );
    }),
  );

  it.effect("gives up on an upload whose client is gone", () =>
    Effect.gen(function* () {
      const { config } = yield* makeHome();
      yield* withService(config, null, (service) =>
        Effect.gen(function* () {
          yield* service.startImport({ sizeBytes: 100 });
          yield* TestClock.adjust("10 minutes");
          const { import: state } = yield* until(service, importIs("failed"));
          assert.deepEqual(state, {
            status: "failed",
            reason: "The upload stopped. Start the import again.",
          });
        }),
      );
    }),
  );

  it.effect("offers an export under a secret link until it is discarded or a day old", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { config, paths } = yield* makeHome();
      yield* withService(config, null, (service) =>
        Effect.gen(function* () {
          const exported = Effect.gen(function* () {
            const watching = yield* until(
              service,
              ({ export: state }) => state.status === "ready",
            ).pipe(Effect.forkChild({ startImmediately: true }));
            yield* service.runAction({ type: "start-export" });
            const { export: state } = yield* Fiber.join(watching);
            if (state.status !== "ready") throw new Error("not ready");
            const file = yield* service.findExport(tokenOf(state.downloadPath));
            assert.isNotNull(file);
            assert.equal(Number((yield* fs.stat(file?.path ?? "")).size), state.sizeBytes);
            assert.isNull(yield* service.findExport("another-token"));
            return tokenOf(state.downloadPath);
          });
          const first = yield* exported;
          yield* service.runAction({ type: "discard-export" });
          assert.isNull(yield* service.findExport(first));
          assert.isFalse(yield* fs.exists(paths.exports));

          const second = yield* exported;
          assert.notEqual(second, first);
          yield* TestClock.adjust("1 day");
          yield* until(service, ({ export: state }) => state.status === "idle");
          assert.isNull(yield* service.findExport(second));
        }),
      );
    }),
  );

  it.effect("carries downloads and uploads over HTTP", () =>
    Effect.gen(function* () {
      const { config } = yield* makeHome();
      const services = yield* Layer.build(
        HttpRouter.serve(DataTransferHttp.layer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(DataTransfer.layer),
          Layer.provide(Layer.succeed(ServerRestart.ServerRestart, null)),
          Layer.provideMerge(config),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const service = Context.get(services, DataTransfer.DataTransfer);
      const client = Context.get(services, HttpClient.HttpClient);

      yield* service.runAction({ type: "start-export" });
      const { export: ready } = yield* until(
        service,
        ({ export: { status } }) => status === "ready",
      );
      if (ready.status !== "ready") throw new Error("not ready");
      const whole = yield* client.get(ready.downloadPath);
      assert.equal(whole.status, 200);
      assert.include(whole.headers["content-disposition"], ready.fileName);
      const bytes = new Uint8Array(yield* whole.arrayBuffer);
      assert.equal(bytes.length, ready.sizeBytes);
      // A browser resumes a broken download with a range.
      const part = yield* client.get(ready.downloadPath, { headers: { range: "bytes=10-19" } });
      assert.equal(part.status, 206);
      assert.deepEqual(new Uint8Array(yield* part.arrayBuffer), bytes.slice(10, 20));
      assert.equal((yield* client.get(`${ready.downloadPath}x`)).status, 404);

      const send = Effect.fnUntraced(function* (target: string, body: Uint8Array) {
        const response = yield* client.post(target, { body: HttpBody.uint8Array(body) });
        return [response.status, yield* response.text];
      });
      const half = Math.ceil(bytes.length / 2);
      const { uploadPath } = yield* service.startImport({ sizeBytes: bytes.length });
      const first = bytes.slice(0, half);
      assert.deepEqual(yield* send(`${uploadPath}?offset=0`, first), [200, `{"offset":${half}}`]);
      assert.deepEqual(yield* send(`${uploadPath}?offset=0`, first), [409, `{"offset":${half}}`]);
      assert.deepEqual(yield* send(uploadPath, first), [400, "Bad Request"]);
      assert.deepEqual(yield* send(`${uploadPath}x?offset=0`, first), [404, "Not Found"]);
      assert.deepEqual(yield* send(`${uploadPath}?offset=${half}`, bytes.slice(half)), [
        200,
        `{"offset":${bytes.length}}`,
      ]);
      yield* until(service, importIs("review"));
      yield* service.runAction({ type: "cancel-import" });
      assert.deepEqual(yield* send(`${uploadPath}?offset=0`, first), [404, "Not Found"]);

      const wrong = yield* service.startImport({ sizeBytes: 200 });
      assert.deepEqual(yield* send(`${wrong.uploadPath}?offset=0`, new Uint8Array(200)), [
        422,
        "This file is not a ZeroCode export.",
      ]);
    }),
  );

  it.effect("shows why the last swap was given up, until someone has seen it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { config, paths } = yield* makeHome();
      yield* fs.makeDirectory(paths.root, { recursive: true });
      yield* fs.writeFileString(paths.failure, "Your data was not changed.");
      yield* withService(config, null, (service) =>
        Effect.gen(function* () {
          yield* until(service, importIs("failed"));
          const missing = yield* Effect.flip(service.runAction({ type: "restore-previous" }));
          assert.equal(missing.reason, "The earlier data is no longer here.");
          yield* service.runAction({ type: "cancel-import" });
          yield* until(service, importIs("idle"));
          assert.isFalse(yield* fs.exists(paths.failure));
        }),
      );
    }),
  );
});
