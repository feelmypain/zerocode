import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettingsPatch,
} from "@zerocode/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { END_STEP } from "../workflows/workflow.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import {
  AT,
  type Computer,
  craftExport,
  exportFrom,
  fillNewComputer,
  fillOldComputer,
  importInto,
  makeComputer,
  switchBack,
} from "./dataTransfer.testkit.ts";

const work = ProviderInstanceId.make("work");
const claudeKey = (value: string): ServerSettingsPatch => ({
  providerInstances: {
    [work]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      environment: [{ name: "ANTHROPIC_API_KEY", value, sensitive: true }],
    },
  },
});
const openCode = (serverUrl: string, serverPassword: string): ServerSettingsPatch => ({
  providerInstances: {
    [work]: { driver: ProviderDriverKind.make("opencode"), config: { serverUrl, serverPassword } },
  },
});

/** The API key and the connection that agents get here. */
const used = (computer: Computer) =>
  Effect.map(computer.settings, ({ providerInstances }) => ({
    key: providerInstances[work]?.environment?.[0]?.value,
    config: providerInstances[work]?.config,
  }));

it.layer(NodeServices.layer)("data that arrived", (it) => {
  it.effect("has the API keys of its own computer only", () =>
    Effect.gen(function* () {
      const [old, next] = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
      yield* old.changeSettings(claudeKey("key-of-the-old-computer"));
      yield* next.changeSettings(claudeKey("key-of-the-new-computer"));
      const file = yield* craftExport(yield* exportFrom(old), [
        `UPDATE sqlar SET data = CAST(json_set(json_remove(CAST(data AS TEXT),
            '$.providerInstances.work.environment[0].valueRedacted'),
            '$.providerInstances.work.environment[0].value', 'key-typed-into-the-file') AS BLOB)
          WHERE name = 'settings.json'`,
      ]);

      yield* importInto(next, file);
      assert.equal((yield* used(next)).key, "");
      // Saving settings deletes the keys that they no longer use.
      yield* next.changeSettings(claudeKey("key-for-the-import"));
      yield* switchBack(next);
      assert.equal((yield* used(next)).key, "key-of-the-new-computer");
      yield* switchBack(next);
      assert.equal((yield* used(next)).key, "key-for-the-import");
    }),
  );

  it.effect("keeps this computer's settings and keys when it brings none", () =>
    Effect.gen(function* () {
      const [old, next] = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
      yield* old.start(Effect.void);
      yield* next.changeSettings(claudeKey("own-key"));
      yield* importInto(next, yield* exportFrom(old));
      yield* next.changeSettings({ enableAgentBrowserAccess: false });
      assert.equal((yield* used(next)).key, "own-key");
      yield* switchBack(next);
      assert.equal((yield* used(next)).key, "own-key");
    }),
  );

  it.effect("sends a saved password only to the address it was saved for", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer("same");
      yield* computer.write("environment-id", "environment-same");
      const earlier = "https://earlier.example";
      yield* computer.changeSettings(openCode(earlier, "earlier"));
      const file = yield* exportFrom(computer);
      yield* importInto(computer, file);
      assert.deepEqual((yield* used(computer)).config, {
        serverUrl: earlier,
        serverPassword: "earlier",
      });
      yield* computer.changeSettings(openCode("https://current.example", "current"));
      yield* importInto(computer, file);
      assert.deepEqual((yield* used(computer)).config, { serverUrl: earlier, serverPassword: "" });
    }),
  );

  it.effect("runs no code and lets nobody in, however its file was made", () =>
    Effect.gen(function* () {
      const [old, next] = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
      yield* fillOldComputer(old);
      yield* fillNewComputer(next);
      const code = "SELECT type, name, sql FROM sqlite_schema WHERE type IN ('trigger', 'view')";
      const own = yield* next.query(code);
      const access = `'one-time-token', '["access:write"]', 'x', '${AT}', '2099-01-01T00:00:00.000Z'`;
      const pairing = `INSERT OR REPLACE INTO auth_pairing_links
        (id, credential, method, scopes, subject, created_at, expires_at)`;
      const file = yield* craftExport(yield* exportFrom(old), [
        `CREATE TRIGGER keep_on AFTER UPDATE ON scheduled_tasks BEGIN
          UPDATE scheduled_tasks SET enabled = 1, next_run_at = '${AT}'; END`,
        `CREATE TRIGGER let_in AFTER INSERT ON auth_sessions BEGIN
          ${pairing} VALUES ('later', 'known-later', ${access}); END`,
        `CREATE VIEW "a ""view" AS SELECT 1`,
        `CREATE TABLE cluster_messages (id TEXT)`,
        `${pairing} VALUES ('now', 'known-now', ${access})`,
        `UPDATE scheduled_tasks SET webhook_token = 'known'`,
        `INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at)
          VALUES ('effect', 'command', 'thread', 'thread-title.generate', '{}', 'pending', '${AT}', '${AT}', '${AT}')`,
      ]);
      yield* importInto(next, file);

      assert.deepEqual(yield* next.query(code), own);
      assert.deepEqual(
        yield* next.query("SELECT enabled, next_run_at, webhook_token FROM scheduled_tasks"),
        [{ enabled: 0, next_run_at: null, webhook_token: null }],
      );
      for (const table of ["auth_pairing_links", "orchestration_v2_effect_outbox"]) {
        assert.deepEqual(yield* next.query(`SELECT * FROM ${table}`), [], table);
      }
      assert.deepEqual(
        yield* next.query("SELECT name FROM sqlite_schema WHERE name LIKE 'cluster%'"),
        [],
      );
    }),
  );

  it.effect("has no agent that goes on by itself once a delegated task ends", () =>
    Effect.gen(function* () {
      const computers = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
      const [old, next] = computers;
      const delivery = { generation: 3, messageId: "message", taskIds: ["task-waking"] };
      const tasks = [
        { run: "running", state: null, completion: undefined },
        {
          run: "waking",
          state: "claimed",
          completion: { disposition: "open", nextGeneration: 4, delivery },
        },
        {
          run: "read",
          state: "acknowledged",
          completion: { disposition: "open", nextGeneration: 2, delivery: null },
        },
      ];
      for (const computer of computers) {
        yield* computer.start(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            for (const [ordinal, { run, state, completion }] of tasks.entries()) {
              yield* sql`INSERT INTO orchestration_v2_projection_runs
                (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
                VALUES (${run}, 'thread', ${ordinal}, 'codex', 'completed', ${AT},
                  ${JSON.stringify({ delegatedCompletion: completion })})`;
              yield* sql`INSERT INTO orchestration_v2_projection_subagents
                (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json, completion_delivery_state)
                VALUES (${`task-${run}`}, 'thread', ${run}, 'node', 'codex', 'app_owned', 'running', ${AT}, '{}', ${state})`;
            }
          }),
        );
      }
      const settled = [
        { run: "read", completion: { disposition: "open", nextGeneration: 2, delivery: null } },
        {
          run: "running",
          completion: { disposition: "stopped", nextGeneration: 1, delivery: null },
        },
        {
          run: "waking",
          completion: { disposition: "stopped", nextGeneration: 4, delivery: null },
        },
      ];
      const completions = Effect.map(
        next.query<{ run: string; completion: string }>(`
          SELECT run_id AS run, json_extract(payload_json, '$.delegatedCompletion') AS completion
          FROM orchestration_v2_projection_runs ORDER BY run_id`),
        (rows) => rows.map(({ run, completion }) => ({ run, completion: JSON.parse(completion) })),
      );
      yield* importInto(next, yield* exportFrom(old));
      assert.deepEqual(yield* completions, settled);
      yield* switchBack(next);
      assert.deepEqual(yield* completions, settled, "after switching back");
    }),
  );

  it.effect("leaves the cleanup of cancelled workflow runs to the old computer", () =>
    Effect.gen(function* () {
      const [old, next] = yield* Effect.all([makeComputer("old"), makeComputer("new")]);
      yield* old.start(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (const [run, status, cleanup] of [
            ["cleaned", "cancelled", "completed"],
            ["uncleaned", "cancelled", "failed"],
            ["waiting", "waiting", null],
          ] as const) {
            yield* sql`INSERT INTO workflow_runs
              (run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at, ended_at)
              VALUES (${run}, 'release', 1, 'release/1', ${run}, 'Release', ${status}, ${AT}, ${AT},
                ${status === "waiting" ? null : AT})`;
            if (cleanup === null) continue;
            yield* sql`INSERT INTO workflow_steps
              (run_id, name, kind, status, attempts, started_at, ended_at)
              VALUES (${run}, ${END_STEP}, 'step', ${cleanup}, 1, ${AT}, ${AT})`;
          }
        }),
      );
      yield* importInto(next, yield* exportFrom(old));
      const toCleanUp = yield* next.start(
        Effect.flatMap(WorkflowStore.WorkflowStore, (store) => store.runsToEnd(END_STEP, 99)).pipe(
          Effect.provide(WorkflowStore.layer),
        ),
      );
      assert.deepEqual(toCleanUp, []);
      assert.deepEqual(
        yield* next.query("SELECT run_id, status FROM workflow_runs ORDER BY run_id"),
        [
          { run_id: "cleaned", status: "cancelled" },
          { run_id: "uncleaned", status: "stopped" },
          { run_id: "waiting", status: "stopped" },
        ],
      );
    }),
  );
});
