import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { moveData, threads } from "./dataTransfer.testkit.ts";
import {
  dataJustArrived,
  readReplacedData,
  runPlannedSwap,
  settleArrivedData,
} from "./swapData.ts";

const refused = Effect.fail(
  PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method: "rename" }),
);

/** A planned import on a computer that is in use, and a way to tell which data it runs on. */
const plannedSwap = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { next } = yield* moveData();
  const hasNewData = Effect.gen(function* () {
    const found = yield* threads(next);
    const isNew = found.includes("thread-feature");
    const settings = JSON.parse(yield* next.read("settings.json"));
    assert.deepEqual(
      [
        found.length,
        yield* fs.exists(path.join(next.stateDir, "attachments", "picture.png")),
        yield* fs.exists(path.join(next.stateDir, "attachments", "own.png")),
        settings.providerInstances?.codex_work !== undefined,
      ],
      isNew ? [3, true, false, true] : [1, false, true, false],
      "database and files belong together",
    );
    assert.equal(yield* next.on(dataJustArrived), isNew, "only new data is stopped at the start");
    return isNew;
  });
  /** A start, with some of the file system's functions replaced. */
  const swapWith = (changed: Partial<FileSystem.FileSystem>) =>
    next.on(
      Effect.updateService(runPlannedSwap(), FileSystem.FileSystem, (service) => ({
        ...service,
        ...changed,
      })),
    );
  return { next, hasNewData, swapWith, swap: swapWith({}) };
});

/** The same swap again and again, stopped at one of its changes to the disk. */
const interruptedSwaps = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const planned = yield* plannedSwap();
  const { next, swapWith } = planned;
  const template = path.join(next.home, "template");
  yield* fs.copy(next.stateDir, template);
  const swapUntil = Effect.fnUntraced(function* (
    stopAt: number,
    stop: Effect.Effect<never, PlatformError.PlatformError>,
  ) {
    yield* fs.remove(next.stateDir, { recursive: true });
    yield* fs.copy(template, next.stateDir);
    let changes = 0;
    const counted =
      <Args extends ReadonlyArray<unknown>, A, R>(
        change: (...args: Args) => Effect.Effect<A, PlatformError.PlatformError, R>,
      ) =>
      (...args: Args) =>
        Effect.suspend(() => (changes++ === stopAt ? stop : change(...args)));
    const exit = yield* swapWith({
      rename: counted(fs.rename),
      remove: counted(fs.remove),
      writeFileString: counted(fs.writeFileString),
      makeDirectory: counted(fs.makeDirectory),
      makeTempDirectory: counted(fs.makeTempDirectory),
      open: counted(fs.open),
    }).pipe(Effect.exit);
    return { exit, finished: changes <= stopAt };
  });
  return { ...planned, swapUntil };
});

it.layer(NodeServices.layer)("data swap", (it) => {
  it.effect("finishes after a power loss at any step", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { next, swap, swapUntil, hasNewData } = yield* interruptedSwaps();
      let crashes = 0;
      for (let step = 0; ; step += 1) {
        const { exit, finished } = yield* swapUntil(step, Effect.die("power loss"));
        if (finished) break;
        crashes += 1;
        assert.equal(exit._tag, "Failure", `step ${step}`);
        yield* swap;
        assert.isTrue(yield* hasNewData, `step ${step}`);
        assert.isFalse(yield* fs.exists(next.paths.plan), `step ${step}`);
        assert.isNotNull(yield* next.on(readReplacedData), `step ${step}`);
      }
      assert.isAbove(crashes, 20);
    }),
  );

  it.effect("starts on one whole set of data when any step fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { next, swap, swapUntil, hasNewData } = yield* interruptedSwaps();
      const ends = { swapped: 0, undone: 0, finishedLater: 0 };
      for (let step = 0; ; step += 1) {
        const { exit, finished } = yield* swapUntil(step, refused);
        if (finished) break;
        assert.equal(exit._tag, "Success", `step ${step}`);
        const isNew = yield* hasNewData;
        if (yield* fs.exists(next.paths.plan)) {
          assert.isTrue(isNew, `step ${step}`);
          ends.finishedLater += 1;
          yield* swap;
          assert.isTrue(yield* hasNewData, `step ${step}`);
          assert.isFalse(yield* fs.exists(next.paths.plan), `step ${step}`);
        } else if (isNew) {
          ends.swapped += 1;
        } else {
          ends.undone += 1;
          assert.include(yield* fs.readFileString(next.paths.failure), "was not changed");
          assert.isFalse(yield* fs.exists(next.paths.outgoing), `step ${step}`);
          assert.isFalse(yield* fs.exists(next.paths.incoming), `step ${step}`);
        }
      }
      assert.isAbove(ends.undone, 3);
      assert.isAbove(ends.finishedLater, 0);
    }),
  );

  it.effect("gives an import up on a full disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { next, swapWith, hasNewData } = yield* plannedSwap();
      const reason = yield* swapWith({
        makeTempDirectory: () => refused,
        writeFileString: () => refused,
      });
      assert.include(reason, "was not changed");
      assert.isFalse(yield* hasNewData);
      assert.isFalse(yield* fs.exists(next.paths.plan));
      assert.isFalse(yield* fs.exists(next.paths.incoming), "its space is free again");
    }),
  );

  it.effect("stops arrived work once, also while the replaced data cannot be put away", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { next, swap, swapWith, hasNewData } = yield* plannedSwap();
      const whileHeld = swapWith({
        remove: (target, options) =>
          target === next.paths.previous ? refused : fs.remove(target, options),
      });
      yield* whileHeld;
      assert.isTrue(yield* hasNewData);
      yield* next.on(settleArrivedData);
      yield* whileHeld;
      assert.isFalse(yield* next.on(dataJustArrived), "a later start lets work go on");
      yield* swap;
      assert.isFalse(yield* next.on(dataJustArrived));
      assert.isNotNull(yield* next.on(readReplacedData));
    }),
  );

  it.effect("does not start on half of a swap whose plan cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { next, swap, swapWith, hasNewData } = yield* plannedSwap();
      // The database has moved, and the power goes before anything else does.
      let moves = 0;
      yield* swapWith({
        rename: (from, to) =>
          from.startsWith(next.paths.incoming) && ++moves > 1
            ? Effect.die("power loss")
            : fs.rename(from, to),
      }).pipe(Effect.exit);
      const stopped = yield* Effect.flip(swapWith({ readFileString: () => refused }));
      assert.equal(stopped._tag, "DataSwapError");
      assert.include(stopped.message, next.paths.root);
      yield* swap;
      assert.isTrue(yield* hasNewData);
    }),
  );
});
