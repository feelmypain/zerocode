// @effect-diagnostics nodeBuiltinImport:off -- fixtures name transcript files by URL.
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { symlinksSupported } from "@zerocode/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  resolveTranscriptScannerBinaryPath,
  stopNativeTranscriptScanner,
} from "../../usage/nativeTranscriptScanner.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityChildWork,
  readAntigravityDetachedSubagentStatuses,
  readAntigravityPendingReply,
} from "./AntigravityChildWork.ts";
import { sanitizeAntigravityToolPayload } from "./AntigravityProtocol.ts";
import {
  autoApproved,
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  plannerStep,
  ROOT,
  transcriptLines,
} from "./AntigravityChildWork.testkit.ts";

const read = (
  profileDirectory: string,
  nativeTaskId: string,
  launch: { readonly title: string | null; readonly prompt: string } = {
    title: null,
    prompt: "Readme check",
  },
  siblings: ReadonlyArray<{
    readonly nativeTaskId: string;
    readonly title: string | null;
    readonly prompt: string;
  }> = [],
) =>
  readAntigravityChildWork({
    profileDirectory,
    rootSessionId: ROOT,
    nativeTaskId,
    launch,
    siblings,
  });

function setNativeScannerDisabled(value: string | undefined): string | undefined {
  const prev = process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED;
  if (value === undefined) {
    delete process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED;
  } else {
    process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED = value;
  }
  return prev;
}

it.layer(NodeServices.layer)("readAntigravityChildWork", (it) => {
  it.effect("follows an auto-approved call id through its planner step to the record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const [child, ...rest] = yield* read(profile, `${ROOT}:1`);
      expect(rest).toEqual([]);
      expect(child).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      // The launch envelope repeats the prompt shown above, so the steps start with the child's work.
      expect(child?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "view_file",
        "2: child read marker 4242",
        "marker 4242 found",
      ]);
      expect(child?.steps?.[0]?.toolCalls[0]?.input).toBe('{"AbsolutePath":"/project/README.md"}');
    }),
  );

  it.effect("needs proof that the call id belongs to the parent's record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          ...autoApproved(logUri),
          [5, 15, plannerStep(["call-b", "call-c"])],
          [
            6,
            127,
            invokeStep({ callId: "call-b", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            7,
            127,
            invokeStep({ callId: "call-c", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      // Another session's id, a step that is not the planner call, and parallel calls that share one id.
      expect(yield* read(profile, `00000000-0000-4000-8000-000000000000:1`)).toEqual([]);
      expect(yield* read(profile, `${ROOT}:2`)).toEqual([]);
      expect(yield* read(profile, `${ROOT}:5`)).toEqual([]);
    }),
  );

  it.effect("matches a permission-prompt call by its launch text, only when unique", () =>
    Effect.gen(function* () {
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const long = { role: "Long Reader", prompt: `Read this:\n🚀${"x".repeat(7_999)}` };
      // A role's leading byte order mark is part of its text.
      const marked = { role: "\uFEFFMarked", prompt: "Check the mark" };
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            8,
            127,
            invokeStep({ callId: "w", launches: [long], children: [{ id: CHILD, logUri }] }),
          ],
          [
            10,
            127,
            invokeStep({ callId: "v", launches: [marked], children: [{ id: CHILD, logUri }] }),
          ],
          [
            4,
            127,
            invokeStep({ callId: "y", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
          [
            6,
            127,
            invokeStep({ callId: "z", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const matched = yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]));
      expect(matched.map((child) => child.role)).toEqual([LAUNCH.role]);
      // ZeroCode knows a second batch with this text that the agent has not recorded yet.
      const twin = { nativeTaskId: "f00d", ...describeAntigravitySubagentLaunches([LAUNCH]) };
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]), [twin]),
      ).toEqual([]);
      // ZeroCode stores the launch from the bounded tool payload, which keeps only a long prompt's tail.
      const stored = antigravitySubagentLaunches(
        sanitizeAntigravityToolPayload({ Subagents: [{ Role: long.role, Prompt: long.prompt }] }),
      );
      const longMatch = yield* read(profile, opaque, describeAntigravitySubagentLaunches(stored!));
      expect(longMatch.map((child) => child.prompt)).toEqual([long.prompt]);
      const savedLaunch = {
        title: long.role,
        prompt: `[Earlier output truncated]\n\n\uDE80${"x".repeat(7_999)}`,
      };
      expect((yield* read(profile, opaque, savedLaunch)).map((child) => child.prompt)).toEqual([
        long.prompt,
      ]);
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([marked])),
      ).toHaveLength(1);
      expect(yield* read(profile, opaque, { title: "Marked", prompt: marked.prompt })).toEqual([]);
      expect(yield* read(profile, opaque, describeAntigravitySubagentLaunches([other]))).toEqual(
        [],
      );
      expect(yield* read(profile, opaque, { title: null, prompt: "Readme check" })).toEqual([]);
    }),
  );

  it.effect("leaves an auto-approved batch's record out of a launch-text match", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const launch = describeAntigravitySubagentLaunches([LAUNCH]);
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      expect(yield* read(profile, opaque, launch)).toHaveLength(1);
      // An earlier auto-approved batch stored no launch text, but its planner step claims the record.
      const auto = {
        nativeTaskId: `${ROOT}:1`,
        title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
        prompt: "",
      };
      expect(yield* read(profile, opaque, launch, [auto])).toEqual([]);
      // A sibling that cannot be ruled out refuses the match: its planner step is unreadable,
      // or it is a permission batch whose launch text is missing or cut.
      for (const sibling of [
        { ...auto, nativeTaskId: `${ROOT}:99` },
        { nativeTaskId: "0ld", title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE, prompt: "Running" },
        // Its stored launch was cut, so it may be this same launch.
        { nativeTaskId: "cut", title: LAUNCH.role, prompt: "[Earlier output truncated]\n\nmarker" },
        { nativeTaskId: "cut", title: "[Earlier output truncated]\n\nReader", prompt: "x" },
        { nativeTaskId: "cut", title: null, prompt: "[Earlier output truncated]\n\nx" },
      ]) {
        expect(yield* read(profile, opaque, launch, [sibling])).toEqual([]);
      }
      // A cut prompt under different roles is another launch.
      const other = {
        nativeTaskId: "cut",
        title: "Test Runner",
        prompt: "[Earlier output truncated]\n\nx",
      };
      expect(yield* read(profile, opaque, launch, [other])).toHaveLength(1);
    }),
  );

  it.effect("reads no transcript outside the child's own profile path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-outside-" });
      const secret = path.join(outside, "transcript.jsonl");
      yield* fs.writeFileString(secret, JSON.stringify(transcriptLines[3]) + "\n");
      const named = yield* makeProfile({
        steps: () => autoApproved(NodeURL.pathToFileURL(secret).href),
      });
      const [namedChild] = yield* read(named.profile, `${ROOT}:1`);
      expect(namedChild?.role).toBe(LAUNCH.role);
      expect(namedChild?.steps).toBeNull();

      if (symlinksSupported) {
        const linked = yield* makeProfile({ steps: autoApproved });
        yield* fs.remove(linked.transcriptPath);
        yield* fs.symlink(secret, linked.transcriptPath);
        const [linkedChild] = yield* read(linked.profile, `${ROOT}:1`);
        expect(linkedChild?.steps).toBeNull();
      }
    }),
  );

  it.effect("reads only the tail of a large transcript", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: "x".repeat(10_000),
      });
      const { profile } = yield* makeProfile({
        steps: autoApproved,
        transcript: `${Array.from({ length: 40 }, () => filler).join("\n")}\n${JSON.stringify(transcriptLines[3])}\n`,
      });
      const [child] = yield* read(profile, `${ROOT}:1`);
      expect(child?.truncated).toBe(true);
      expect(child?.steps?.length).toBeLessThan(40);
      expect(child?.steps?.at(-1)?.text).toBe("marker 4242 found");
      expect(child?.steps?.[0]?.text?.length).toBeLessThanOrEqual(4_001);

      const lastLine = JSON.stringify(transcriptLines[3]) + "\n";
      const step = { step_index: 2, type: "VIEW_FILE", content: "" };
      const remaining = 256 * 1024 - Buffer.byteLength(JSON.stringify(step) + "\n" + lastLine);
      const firstLine = JSON.stringify({
        ...step,
        content: "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2),
      });
      const aligned = yield* makeProfile({
        steps: autoApproved,
        transcript: `${filler}\n${firstLine}\n${lastLine}`,
      });
      const [alignedChild] = yield* read(aligned.profile, `${ROOT}:1`);
      expect(alignedChild).toMatchObject({
        truncated: true,
        steps: [{ index: 2 }, { index: 3 }],
      });

      const paddedLine = firstLine.padEnd(firstLine.length + Buffer.byteLength(lastLine) + 1);
      const undelimited = yield* makeProfile({
        steps: autoApproved,
        transcript: filler + paddedLine,
      });
      const [undelimitedChild] = yield* read(undelimited.profile, `${ROOT}:1`);
      expect(undelimitedChild).toMatchObject({ truncated: true, steps: [] });
    }),
  );

  it.effect("refuses links between children and sessions inside the same profile", () =>
    Effect.gen(function* () {
      if (!symlinksSupported) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sibling = "b468c0e1d2f34a5b6c7d8e9f0a1b2c3d";
      // The record names this child's literal path, but the child directory links to a sibling.
      const linked = yield* makeProfile({ steps: autoApproved });
      const brain = path.join(linked.profile, "antigravity-acp", "brain");
      yield* fs.rename(path.join(brain, CHILD), path.join(brain, sibling));
      yield* fs.symlink(path.join(brain, sibling), path.join(brain, CHILD));
      const [child] = yield* read(linked.profile, `${ROOT}:1`);
      expect(child?.role).toBe(LAUNCH.role);
      expect(child?.steps).toBeNull();

      // This session's database links to another session's records.
      const other = yield* makeProfile({ steps: autoApproved });
      const conversations = path.join(other.profile, "antigravity-acp", "conversations");
      const peer = path.join(conversations, "00000000-0000-4000-8000-000000000000.db");
      yield* fs.rename(path.join(conversations, `${ROOT}.db`), peer);
      yield* fs.symlink(peer, path.join(conversations, `${ROOT}.db`));
      expect(yield* read(other.profile, `${ROOT}:1`)).toEqual([]);
    }),
  );

  it.effect("declines a launch-text match it cannot prove unique within its scan bounds", () =>
    Effect.gen(function* () {
      const record = (callId: string, logUri: string) =>
        invokeStep({ callId, launches: [LAUNCH], children: [{ id: CHILD, logUri }] });
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const filler = (idx: number, logUri: string) =>
        [
          idx,
          127,
          invokeStep({ callId: `f${idx}`, launches: [other], children: [{ id: CHILD, logUri }] }),
        ] as const;
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const launch = describeAntigravitySubagentLaunches([LAUNCH]);
      const cases = [
        // More records than one open may scan.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          ...Array.from({ length: 200 }, (_, index) => filler(index + 2, logUri)),
        ],
        // An oversized record could hold an identical launch.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          [2, 127, new Uint8Array(1024 * 1024 + 1)] as const,
        ],
        // So could one this reader cannot decode.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          [2, 127, Uint8Array.from([0xff, 0xff])] as const,
        ],
      ];
      for (const steps of cases) {
        const { profile } = yield* makeProfile({ steps });
        expect(yield* read(profile, opaque, launch)).toEqual([]);
      }
    }),
  );

  it.effect("keeps the batch view for a batch over the child limit", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: Array.from({ length: 17 }, () => LAUNCH),
              children: Array.from({ length: 17 }, () => ({ id: CHILD, logUri })),
            }),
          ],
        ],
      });
      expect(yield* read(profile, `${ROOT}:1`)).toEqual([]);
    }),
  );

  it.effect("follows a detached 1.5 launch id through the child's inbox to its transcript", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-detached-" });
      const sibling = "b468c0e1-d2f3-4a5b-6c7d-8e9f0a1b2c3d";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const writeTranscript = (
        conversationId: string,
        lines: ReadonlyArray<Record<string, unknown>>,
      ) => {
        const file = path.join(
          profile,
          "antigravity-acp",
          "brain",
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n"),
            ),
          );
      };

      // Matches real agy 1.5.12 records (no legacy step_type=127 database row).
      yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
        conversationId: CHILD,
        subagentDescriptor: { typeName: "research", role: LAUNCH.role },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            stepIndex: 2,
            toolCall: {
              id: "call_11340266277043349041",
              name: "invoke_subagent",
              argumentsJson: JSON.stringify({
                TypeName: "research",
                Role: LAUNCH.role,
                Prompt: LAUNCH.prompt,
              }),
            },
          },
        },
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "read.json"], { launch: true });
      yield* writeTranscript(CHILD, [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${ROOT} content=${LAUNCH.prompt}\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/project/README.md"' } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: "2: MAGIC_TOKEN=probe-38478-ok",
        },
      ]);

      // A second detached child without argumentsJson falls back to descriptor role + message content.
      yield* writeJson([ROOT, ".system_generated", "subagents", `${sibling}.json`], {
        conversationId: sibling,
        subagentDescriptor: { typeName: "research", role: "Line Counter" },
      });
      yield* writeJson([sibling, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: "Count lines in README.md",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_22340266277043349042", name: "invoke_subagent" },
          },
        },
      });
      // A follow-up send_message must not be treated as a launch.
      yield* writeJson([sibling, ".system_generated", "messages", "followup.json"], {
        sender: ROOT,
        content: "Also check LICENSE",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_followup", name: "send_message" },
          },
        },
      });

      const [first, ...firstRest] = yield* read(profile, "call_11340266277043349041", {
        title: LAUNCH.role,
        prompt: LAUNCH.prompt,
      });
      expect(firstRest).toEqual([]);
      expect(first).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      expect(first?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "read_file",
        "2: MAGIC_TOKEN=probe-38478-ok",
      ]);
      expect(first?.steps?.[0]?.toolCalls[0]?.input).toBe('{"Path":"/project/README.md"}');

      // Missing transcript still returns the proven child with steps: null.
      const [second] = yield* read(profile, "call_22340266277043349042", {
        title: "Line Counter",
        prompt: "Count lines in README.md",
      });
      expect(second).toEqual({
        conversationId: sibling,
        role: "Line Counter",
        prompt: "Count lines in README.md",
        model: null,
        steps: null,
        truncated: false,
      });

      // Unknown id and send_message id return nothing.
      expect(yield* read(profile, "call_unknown")).toEqual([]);
      expect(yield* read(profile, "call_followup")).toEqual([]);

      // Another child claiming the same toolCall id makes ownership ambiguous.
      yield* writeJson([sibling, ".system_generated", "messages", "dup.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_11340266277043349041", name: "invoke_subagent" },
          },
        },
      });
      expect(yield* read(profile, "call_11340266277043349041")).toEqual([]);
    }),
  );

  it.effect("counts a detached child killed before it reported as no longer at work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-killed-" });
      const killed = "0a591388-d9d9-439d-a2a0-90932fd25b39";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const child = (conversationId: string, state: string, callId: string) =>
        Effect.all([
          writeJson([ROOT, ".system_generated", "subagents", `${conversationId}.json`], {
            conversationId,
            subagentDescriptor: { typeName: "research", role: LAUNCH.role },
            state,
          }),
          writeJson([conversationId, ".system_generated", "messages", "launch.json"], {
            sender: ROOT,
            content: LAUNCH.prompt,
            sourceMetadata: {
              tool: { conversationId: ROOT, toolCall: { id: callId, name: "invoke_subagent" } },
            },
          }),
        ]);

      // agy 1.5.13 `manage_subagents(kill)` only rewrites the record's state; nothing reaches the parent's inbox.
      yield* child(CHILD, "SUBAGENT_STATE_ALIVE", "call_alive");
      yield* child(killed, "SUBAGENT_STATE_KILLED", "call_killed");

      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_alive", "call_killed"],
        }),
      ).toEqual(["call_alive"]);
    }),
  );

  it.effect(
    "reads legacy disk-backed swarm worker transcripts and tracks working vs parked or killed members",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-swarm-disk-" });
        const workerOne = "11111111-1111-4000-8000-111111111111";
        const workerTwo = "22222222-2222-4000-8000-222222222222";
        const workerKilled = "33333333-3333-4000-8000-333333333333";
        const writeFile = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const writeWorker = (
          convId: string,
          name: string,
          callId: string,
          args: Record<string, unknown>,
          reply: string,
        ) =>
          Effect.all([
            writeFile(
              [ROOT, ".system_generated", "subagents", `${convId}.json`],
              JSON.stringify({
                conversationId: convId,
                subagentDescriptor: { typeName: "self", role: `Swarm Worker (${name})` },
                state: "SUBAGENT_STATE_ALIVE",
              }),
            ),
            writeFile(
              [convId, ".system_generated", "messages", "launch.json"],
              JSON.stringify({
                sender: ROOT,
                content: `Task for ${name}`,
                sourceMetadata: {
                  tool: {
                    conversationId: ROOT,
                    toolCall: { id: callId, name: "swarm", argumentsJson: JSON.stringify(args) },
                  },
                },
              }),
            ),
            writeFile(
              [convId, ".system_generated", "logs", "transcript.jsonl"],
              `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: reply })}\n`,
            ),
          ]);

        const batchArgs = {
          action: "add",
          name: "shard",
          brief: "Inspect shard",
          tasks: ["First shard", "Second shard"],
        };
        yield* writeWorker(workerOne, "shard-1", "call_batch", batchArgs, "shard-1 finished");
        yield* writeWorker(workerTwo, "shard-2", "call_batch", batchArgs, "shard-2 working");
        yield* writeWorker(
          workerKilled,
          "retired",
          "call_retired",
          { action: "add", name: "retired", brief: "Old task" },
          "stopped",
        );
        yield* writeFile(
          [ROOT, ".system_generated", "swarm", "members.json"],
          JSON.stringify({
            title: "Shard audit",
            members: {
              coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
              "shard-1": { conversation_id: workerOne, role: "worker", wake_mode: "mentions" },
              "shard-2": { conversation_id: workerTwo, role: "worker", wake_mode: "working" },
              retired: {
                conversation_id: workerKilled,
                role: "worker",
                desired_state: "KILLED",
                phase: "KILLED",
                wake_mode: "working",
              },
            },
          }),
        );

        // shard-1 is parked on mentions and retired is killed; only shard-2 keeps call_batch active.
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_batch", "call_retired"],
          }),
        ).toEqual(["call_batch"]);

        const batchChildren = yield* read(profile, "call_batch");
        expect(batchChildren.map((child) => [child.role, child.prompt])).toEqual([
          ["@shard-1", "Inspect shard\n\nFirst shard"],
          ["@shard-2", "Inspect shard\n\nSecond shard"],
        ]);
        expect(batchChildren[0]?.steps?.[0]?.text).toBe("shard-1 finished");

        expect(antigravitySubagentLaunches({ action: "add", name: "w", n: 1e9 })).toHaveLength(64);
      }),
  );

  it.effect("shares one transcript budget across the batch", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: "x".repeat(1_000),
      });
      const transcript = `${Array.from({ length: 300 }, () => filler).join("\n")}\n`;
      const { profile } = yield* makeProfile({
        transcript,
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: Array.from({ length: 16 }, () => LAUNCH),
              children: Array.from({ length: 16 }, () => ({ id: CHILD, logUri })),
            }),
          ],
        ],
      });
      const children = yield* read(profile, `${ROOT}:1`);
      expect(children).toHaveLength(16);
      expect(children.every((child) => child.truncated)).toBe(true);
      expect(JSON.stringify(children).length).toBeLessThan(600 * 1024);
    }),
  );

  it.effect(
    "detects unread high-priority inbox wakes and trailing waking SYSTEM_MESSAGE steps",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({
          prefix: "zerocode-agy-pending-reply-",
        });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(
            profile,
            "antigravity-acp",
            "brain",
            ROOT,
            ".system_generated",
            ...segments,
          );
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const pending = () =>
          readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT });

        // Empty profile or invalid session id fails closed.
        expect(yield* pending()).toBe(false);
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: "../escape" }),
        ).toBe(false);

        // Low-priority unread notices (e.g. cancelled task / server restart) do not wake the agent.
        yield* write(
          ["messages", "low-1.json"],
          JSON.stringify({ id: "low-1", priority: "MESSAGE_PRIORITY_LOW", sender: "system" }),
        );
        expect(yield* pending()).toBe(false);

        // An unread high-priority message indicates a queued wake.
        yield* write(
          ["messages", "high-1.json"],
          JSON.stringify({
            id: "high-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: `${ROOT}/task-1`,
          }),
        );
        expect(yield* pending()).toBe(true);

        // Once marked read in read.json and followed by a completed PLANNER_RESPONSE, nothing is pending.
        yield* write(["messages", "read.json"], JSON.stringify({ "high-1": true }));
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // A trailing waking SYSTEM_MESSAGE (even past a >64 KiB prefix) means the reply is in flight.
        const filler = JSON.stringify({
          step_index: 0,
          type: "GENERIC",
          status: "DONE",
          content: "x".repeat(8_000),
        });
        yield* write(
          ["logs", "transcript.jsonl"],
          `${Array.from({ length: 12 }, () => filler).join("\n")}\n${JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_HIGH task-2 finished",
          })}\n`,
        );
        expect(yield* pending()).toBe(true);

        // A low-priority-only trailing SYSTEM_MESSAGE does not hold the turn open.
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({
            step_index: 3,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_LOW server restart notice",
          })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // Corrupt read.json fails closed rather than treating messages as unread.
        yield* write(["messages", "read.json"], "{not json");
        expect(yield* pending()).toBe(false);

        // Symlinked transcript fails closed.
        if (symlinksSupported) {
          const outside = yield* fs.makeTempDirectoryScoped({
            prefix: "zerocode-agy-pending-outside-",
          });
          const external = path.join(outside, "transcript.jsonl");
          yield* fs.writeFileString(
            external,
            `${JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH" })}\n`,
          );
          const transcriptPath = path.join(
            profile,
            "antigravity-acp",
            "brain",
            ROOT,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          );
          yield* fs.remove(transcriptPath);
          yield* fs.symlink(external, transcriptPath);
          expect(yield* pending()).toBe(false);
        }
      }),
  );

  it.effect(
    "treats detached subagents with a finished reply transcript or waiting swarm phase as idle",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-idle-kids-" });
        const writeFile = (segments: ReadonlyArray<string>, content: string) => {
          const target = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(target, content)));
        };
        const writeDetached = (
          convId: string,
          callId: string,
          state: string | undefined,
          transcriptLine?: Record<string, unknown>,
        ) =>
          Effect.all([
            writeFile(
              [ROOT, ".system_generated", "subagents", `${convId}.json`],
              JSON.stringify({ conversationId: convId, ...(state ? { state } : {}) }),
            ),
            writeFile(
              [convId, ".system_generated", "messages", "launch.json"],
              JSON.stringify({
                sender: ROOT,
                sourceMetadata: {
                  tool: {
                    conversationId: ROOT,
                    toolCall: { id: callId, name: "invoke_subagent" },
                  },
                },
              }),
            ),
            ...(transcriptLine === undefined
              ? []
              : [
                  writeFile(
                    [convId, ".system_generated", "logs", "transcript.jsonl"],
                    `${JSON.stringify(transcriptLine)}\n`,
                  ),
                ]),
          ]);

        const childDone = "11111111-1111-4111-8111-111111111111";
        const childToolCall = "22222222-2222-4222-8222-222222222222";
        const childWoken = "33333333-3333-4333-8333-333333333333";
        const childSwarmWaiting = "44444444-4444-4444-8444-444444444444";
        const childCompletedState = "55555555-5555-4555-8555-555555555555";

        yield* writeDetached(childDone, "call_done", "SUBAGENT_STATE_ALIVE", {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Finished without sending a separate message.",
        });
        yield* writeDetached(childToolCall, "call_tool", "SUBAGENT_STATE_ALIVE", {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: {} }],
        });
        yield* writeDetached(childWoken, "call_woken", "SUBAGENT_STATE_ALIVE", {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Done with round 1.",
        });
        yield* writeFile(
          [childWoken, ".system_generated", "messages", "wake-2.json"],
          JSON.stringify({ id: "wake-2", priority: "MESSAGE_PRIORITY_HIGH", sender: ROOT }),
        );
        yield* writeDetached(childSwarmWaiting, "call_swarm_waiting", "SUBAGENT_STATE_ALIVE");
        yield* writeDetached(childCompletedState, "call_state_done", "SUBAGENT_STATE_COMPLETED");
        yield* writeFile(
          [ROOT, ".system_generated", "swarm", "members.json"],
          JSON.stringify({
            members: {
              waiter: {
                conversation_id: childSwarmWaiting,
                role: "worker",
                phase: "WAITING",
                wake_mode: "working",
              },
            },
          }),
        );

        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: [
              "call_done",
              "call_tool",
              "call_woken",
              "call_swarm_waiting",
              "call_state_done",
            ],
          }),
        ).toEqual(["call_tool", "call_woken"]);
      }),
  );

  it.effect(
    "populates thinking, createdAt, and model in readAntigravityChildWork from transcript lines",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-child-meta-" });
        const file = path.join(
          profile,
          "antigravity-acp",
          "brain",
          CHILD,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        const subagentFile = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "subagents",
          `${CHILD}.json`,
        );
        const msgFile = path.join(
          profile,
          "antigravity-acp",
          "brain",
          CHILD,
          ".system_generated",
          "messages",
          "launch.json",
        );
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.makeDirectory(path.dirname(subagentFile), { recursive: true });
        yield* fs.makeDirectory(path.dirname(msgFile), { recursive: true });
        yield* fs.writeFileString(
          subagentFile,
          JSON.stringify({
            conversationId: CHILD,
            subagentDescriptor: { role: LAUNCH.role },
            state: "SUBAGENT_STATE_COMPLETED",
          }),
        );
        yield* fs.writeFileString(
          msgFile,
          JSON.stringify({
            sender: ROOT,
            content: LAUNCH.prompt,
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_meta", name: "invoke_subagent" },
              },
            },
          }),
        );
        yield* fs.writeFileString(
          file,
          [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: LAUNCH.prompt,
              created_at: "2026-11-29T00:59:59Z",
            },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: `Thought ${"z".repeat(4_100)}`,
              model: "gemini-3-pro",
              created_at: "2026-11-29T01:00:00Z",
              content: "Done.",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );

        const [child] = yield* read(profile, "call_meta");
        expect(child?.model).toBe("gemini-3-pro");
        expect(child?.steps).toHaveLength(1);
        expect(child?.steps?.[0]?.createdAt).toBe("2026-11-29T01:00:00Z");
        expect(child?.steps?.[0]?.thinking?.length).toBe(4_001);
        expect(child?.steps?.[0]?.thinking?.endsWith("…")).toBe(true);
      }),
  );

  it.effect(
    "classifies settled detached subagent outcomes and leaves unseen launches unclassified",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-statuses-" });
        const writeFile = (segments: ReadonlyArray<string>, content: string) => {
          const target = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(target, content)));
        };
        const writeDetached = (
          convId: string,
          callId: string,
          state: string | undefined,
          transcriptLine?: Record<string, unknown>,
        ) =>
          Effect.all([
            writeFile(
              [ROOT, ".system_generated", "subagents", `${convId}.json`],
              JSON.stringify({ conversationId: convId, ...(state ? { state } : {}) }),
            ),
            writeFile(
              [convId, ".system_generated", "messages", "launch.json"],
              JSON.stringify({
                sender: ROOT,
                sourceMetadata: {
                  tool: {
                    conversationId: ROOT,
                    toolCall: { id: callId, name: "invoke_subagent" },
                  },
                },
              }),
            ),
            ...(transcriptLine === undefined
              ? []
              : [
                  writeFile(
                    [convId, ".system_generated", "logs", "transcript.jsonl"],
                    `${JSON.stringify(transcriptLine)}\n`,
                  ),
                ]),
          ]);

        const childRunning = "10000000-0000-4000-8000-000000000001";
        const childReported = "10000000-0000-4000-8000-000000000002";
        const childCompleted = "10000000-0000-4000-8000-000000000003";
        const childFailed = "10000000-0000-4000-8000-000000000004";
        const childKilled = "10000000-0000-4000-8000-000000000005";
        const childSwarmDone = "10000000-0000-4000-8000-000000000006";
        const childSwarmFailed = "10000000-0000-4000-8000-000000000007";
        const childSwarmWaiting = "10000000-0000-4000-8000-000000000008";
        const childTranscriptDone = "10000000-0000-4000-8000-000000000009";

        yield* writeDetached(childRunning, "call_running", "SUBAGENT_STATE_ALIVE");
        yield* writeDetached(childReported, "call_reported", "SUBAGENT_STATE_ALIVE");
        yield* writeFile(
          [ROOT, ".system_generated", "messages", "report.json"],
          JSON.stringify({ sender: childReported }),
        );
        yield* writeDetached(childCompleted, "call_completed", "SUBAGENT_STATE_COMPLETED");
        yield* writeDetached(childFailed, "call_failed", "SUBAGENT_STATE_ALIVE", {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "ERROR",
          content: "Boom",
        });
        yield* writeDetached(childKilled, "call_killed", "SUBAGENT_STATE_KILLED");
        yield* writeDetached(childSwarmDone, "call_swarm_done", "SUBAGENT_STATE_ALIVE");
        yield* writeDetached(childSwarmFailed, "call_swarm_failed", "SUBAGENT_STATE_ALIVE");
        yield* writeDetached(childSwarmWaiting, "call_swarm_waiting", "SUBAGENT_STATE_ALIVE");
        yield* writeDetached(childTranscriptDone, "call_transcript_done", "SUBAGENT_STATE_ALIVE", {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Transcript finished",
        });
        yield* writeFile(
          [ROOT, ".system_generated", "swarm", "members.json"],
          JSON.stringify({
            members: {
              finisher: { conversation_id: childSwarmDone, role: "worker", phase: "DONE" },
              crasher: { conversation_id: childSwarmFailed, role: "worker", phase: "FAILED" },
              waiter: { conversation_id: childSwarmWaiting, role: "worker", phase: "WAITING" },
            },
          }),
        );

        const statuses = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: [
            "call_running",
            "call_reported",
            "call_completed",
            "call_failed",
            "call_killed",
            "call_swarm_done",
            "call_swarm_failed",
            "call_swarm_waiting",
            "call_transcript_done",
            "call_unflushed",
          ],
        });
        expect(statuses.running).toEqual(["call_running"]);
        expect(Object.fromEntries(statuses.settled)).toEqual({
          call_reported: "completed",
          call_completed: "completed",
          call_failed: "failed",
          call_killed: "cancelled",
          call_swarm_done: "completed",
          call_swarm_failed: "failed",
          call_swarm_waiting: "idle",
          call_transcript_done: "completed",
        });
        expect(statuses.settled.has("call_unflushed")).toBe(false);

        // A corrupt parent inbox file must not blind transcript/state settlement checks.
        yield* writeFile([ROOT, ".system_generated", "messages", "corrupt.json"], "{not json");
        const fallback = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_running", "call_failed", "call_killed", "call_transcript_done"],
        });
        expect(fallback.running).toEqual(["call_running"]);
        expect(Object.fromEntries(fallback.settled)).toEqual({
          call_failed: "failed",
          call_killed: "cancelled",
          call_transcript_done: "completed",
        });
      }),
  );

  it.effect(
    "builds detached subagent snapshots with reasoning, paired tool outputs, assistant text, model, and result",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-snapshots-" });
        const writeFile = (segments: ReadonlyArray<string>, content: string) => {
          const target = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(target, content)));
        };
        const childId = "10000000-0000-4000-8000-000000000010";
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${childId}.json`],
          JSON.stringify({ conversationId: childId, state: "SUBAGENT_STATE_ALIVE" }),
        );
        yield* writeFile(
          [childId, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Audit README",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_snap", name: "invoke_subagent" },
              },
            },
          }),
        );

        // While running: 2 tool calls, only 1 GENERIC result written so far.
        yield* writeFile(
          [childId, ".system_generated", "logs", "transcript.jsonl"],
          [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "<SYSTEM_MESSAGE>Audit README</SYSTEM_MESSAGE>",
            },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: "Check README and run lint",
              model: "gemini-3-flash",
              created_at: "2026-11-29T01:00:00Z",
              tool_calls: [
                { name: "read_file", args: { Path: '"/repo/README.md"' } },
                { name: "run_command", args: { CommandLine: '"pnpm lint"' } },
              ],
            },
            {
              step_index: 2,
              type: "GENERIC",
              status: "DONE",
              content: "README contents",
              created_at: "2026-11-29T01:00:01Z",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );

        const midRun = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_snap"],
        });
        expect(midRun.running).toEqual(["call_snap"]);
        expect(midRun.settled.size).toBe(0);
        const midSnap = midRun.snapshots.get("call_snap");
        expect(midSnap).toEqual({
          model: "gemini-3-flash",
          result: null,
          prompt: "Audit README",
          items: [
            {
              kind: "reasoning",
              key: `${childId}:step:1:thinking`,
              text: "Check README and run lint",
              status: "completed",
              createdAt: "2026-11-29T01:00:00Z",
            },
            {
              kind: "tool",
              key: `${childId}:step:1:tool:0`,
              toolName: "read_file",
              title: "Read README.md",
              input: { Path: "/repo/README.md" },
              output: "README contents",
              status: "completed",
              createdAt: "2026-11-29T01:00:01Z",
            },
            {
              kind: "tool",
              key: `${childId}:step:1:tool:1`,
              toolName: "run_command",
              title: "Run pnpm lint",
              input: { CommandLine: "pnpm lint" },
              output: null,
              status: "running",
              createdAt: "2026-11-29T01:00:00Z",
            },
          ],
        });

        // Second tool fails, plus an unpaired GENERIC step (must never become an assistant bubble) and final PLANNER_RESPONSE DONE.
        yield* writeFile(
          [childId, ".system_generated", "logs", "transcript.jsonl"],
          [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "<SYSTEM_MESSAGE>Audit README</SYSTEM_MESSAGE>",
            },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: "Check README and run lint",
              model: "gemini-3-flash",
              created_at: "2026-11-29T01:00:00Z",
              tool_calls: [
                { name: "read_file", args: { Path: '"/repo/README.md"' } },
                { name: "run_command", args: { CommandLine: '"pnpm lint"' } },
              ],
            },
            {
              step_index: 2,
              type: "GENERIC",
              status: "DONE",
              content: "README contents",
              created_at: "2026-11-29T01:00:01Z",
            },
            {
              step_index: 3,
              type: "GENERIC",
              status: "ERROR",
              error: "lint failed",
              created_at: "2026-11-29T01:00:02Z",
            },
            {
              step_index: 4,
              type: "GENERIC",
              status: "DONE",
              content: "stray generic output",
              created_at: "2026-11-29T01:00:03Z",
            },
            {
              step_index: 5,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              model: "gemini-3-pro",
              content: "Audit complete with lint failure.",
              created_at: "2026-11-29T01:00:04Z",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );

        const withoutReport = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_snap"],
        });
        expect(withoutReport.running).toEqual([]);
        expect(withoutReport.settled.get("call_snap")).toBe("completed");
        expect(withoutReport.snapshots.get("call_snap")).toEqual({
          model: "gemini-3-pro",
          result: "Audit complete with lint failure.",
          prompt: "Audit README",
          items: [
            {
              kind: "reasoning",
              key: `${childId}:step:1:thinking`,
              text: "Check README and run lint",
              status: "completed",
              createdAt: "2026-11-29T01:00:00Z",
            },
            {
              kind: "tool",
              key: `${childId}:step:1:tool:0`,
              toolName: "read_file",
              title: "Read README.md",
              input: { Path: "/repo/README.md" },
              output: "README contents",
              status: "completed",
              createdAt: "2026-11-29T01:00:01Z",
            },
            {
              kind: "tool",
              key: `${childId}:step:1:tool:1`,
              toolName: "run_command",
              title: "Run pnpm lint",
              input: { CommandLine: "pnpm lint" },
              output: "lint failed",
              status: "failed",
              createdAt: "2026-11-29T01:00:02Z",
            },
            {
              kind: "assistant",
              key: `${childId}:step:5:assistant`,
              text: "Audit complete with lint failure.",
              status: "completed",
              createdAt: "2026-11-29T01:00:04Z",
            },
          ],
        });

        // Parent inbox report overrides PLANNER_RESPONSE content for result.
        yield* writeFile(
          [ROOT, ".system_generated", "messages", "report.json"],
          JSON.stringify({
            sender: childId,
            content: "Final inbox report: README audited, lint failed.",
          }),
        );
        const withReport = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_snap"],
        });
        expect(withReport.snapshots.get("call_snap")?.result).toBe(
          "Final inbox report: README audited, lint failed.",
        );
      }),
  );

  it.effect(
    "preserves full multi-turn history past 256 KiB, formats tool titles, strips duplicated timestamps, and never turns orphaned GENERIC steps into assistant replies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-large-snap-" });
        const writeFile = (segments: ReadonlyArray<string>, content: string) => {
          const target = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(target, content)));
        };
        const childId = "10000000-0000-4000-8000-000000000020";
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${childId}.json`],
          JSON.stringify({ conversationId: childId, state: "SUBAGENT_STATE_ALIVE" }),
        );
        yield* writeFile(
          [childId, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Refactor large module",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_large", name: "invoke_subagent" },
              },
            },
          }),
        );

        const duplicatedHeader =
          "Created At: 2026-11-29T14:58:46+01:00\nCompleted At: 2026-11-29T14:58:47+01:00\n" +
          "Created At: 2026-11-29T14:58:46+01:00\nCompleted At: 2026-11-29T14:58:47+01:00\n";
        const longCommand =
          "pnpm --filter @zerocode/server test run apps/server/src/provider/acp/AntigravityChildWork.test.ts --reporter=verbose";

        // Exceed 256 KiB across 6 parallel read_file GENERIC results (~360 KiB) before turn 2.
        const lines: Array<Record<string, unknown>> = [
          {
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: `<SYSTEM_MESSAGE>${"p".repeat(5_000)}</SYSTEM_MESSAGE>`,
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-3-pro",
            created_at: "2026-11-29T01:00:00Z",
            tool_calls: Array.from({ length: 6 }, (_, index) => ({
              name: "read_file",
              args: { Path: JSON.stringify(`C:\\repo\\src\\file-${index}.ts`) },
            })),
          },
          ...Array.from({ length: 6 }, (_, index) => ({
            step_index: 2 + index,
            type: "GENERIC",
            status: "DONE",
            created_at: `2026-11-29T01:00:0${index + 1}Z`,
            content: `${duplicatedHeader}Showing lines 1-800 of 800\nfile-${index}:${"a".repeat(60_000)}`,
          })),
          {
            step_index: 8,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-29T01:01:00Z",
            tool_calls: [
              { name: "edit_file", args: { Path: '"/repo/src/index.ts"' } },
              { name: "write_file", args: { Path: '"C:/repo/src/helper.ts"' } },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Unit test execution"' },
              },
              { name: "run_command", args: { CommandLine: JSON.stringify(longCommand) } },
              { name: "send_message", args: { Recipient: '"parent"', Message: '"All set"' } },
              { name: "grep_search", args: { Query: '"needle"' } },
            ],
          },
          {
            step_index: 9,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}Edited index.ts`,
            created_at: "2026-11-29T01:01:01Z",
          },
          {
            step_index: 10,
            type: "GENERIC",
            status: "DONE",
            content:
              "Created At: 2026-11-29T15:01:02+01:00\nCompleted At: 2026-11-29T15:01:02+01:00\nWrote helper.ts",
            created_at: "2026-11-29T01:01:02Z",
          },
          {
            step_index: 11,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}Command exited with code 0.`,
            created_at: "2026-11-29T01:01:03Z",
          },
          {
            step_index: 12,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}All tests passed.`,
            created_at: "2026-11-29T01:01:04Z",
          },
          {
            step_index: 13,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}Message delivered.`,
            created_at: "2026-11-29T01:01:05Z",
          },
          {
            step_index: 14,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}index.ts:1: needle`,
            created_at: "2026-11-29T01:01:06Z",
          },
          {
            step_index: 15,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-3-pro",
            content: "Refactor finished.",
            created_at: "2026-11-29T01:01:07Z",
          },
        ];
        const rawTranscript = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
        expect(Buffer.byteLength(rawTranscript)).toBeGreaterThan(360 * 1024);
        yield* writeFile([childId, ".system_generated", "logs", "transcript.jsonl"], rawTranscript);

        const statuses = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_large"],
        });
        expect(statuses.running).toEqual([]);
        expect(statuses.settled.get("call_large")).toBe("completed");
        const snap = statuses.snapshots.get("call_large");
        expect(snap?.model).toBe("gemini-3-pro");
        expect(snap?.result).toBe("Refactor finished.");

        const tools = snap?.items.filter((item) => item.kind === "tool") ?? [];
        const assistants = snap?.items.filter((item) => item.kind === "assistant") ?? [];
        expect(assistants).toEqual([
          {
            kind: "assistant",
            key: `${childId}:step:15:assistant`,
            text: "Refactor finished.",
            status: "completed",
            createdAt: "2026-11-29T01:01:07Z",
          },
        ]);
        expect(tools.map((tool) => [tool.toolName, tool.title])).toEqual([
          ["read_file", "Read file-0.ts"],
          ["read_file", "Read file-1.ts"],
          ["read_file", "Read file-2.ts"],
          ["read_file", "Read file-3.ts"],
          ["read_file", "Read file-4.ts"],
          ["read_file", "Read file-5.ts"],
          ["edit_file", "Edit index.ts"],
          ["write_file", "Write helper.ts"],
          ["run_command", "Unit test execution"],
          ["run_command", `Run ${longCommand.slice(0, 80)}…`],
          ["send_message", "Send message"],
          ["grep_search", "Search needle"],
        ]);
        expect(typeof tools[0]?.output).toBe("string");
        expect(String(tools[0]?.output).startsWith("Showing lines 1-800 of 800\nfile-0:")).toBe(
          true,
        );
        expect(String(tools[0]?.output)).not.toContain("Created At:");
        expect(String(tools[0]?.output).length).toBe(4_001);
        expect(tools[6]?.output).toBe("Edited index.ts");
        expect(tools[7]?.output).toBe("Wrote helper.ts");
        expect(tools[8]?.output).toBe("Command exited with code 0.");
        expect(tools[11]?.output).toBe("index.ts:1: needle");

        // Even past the 8 MiB scan bound where the tail lands directly on orphaned GENERIC lines,
        // no GENERIC tool output may leak as an assistant bubble.
        const largeChunk = JSON.stringify({
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content: `${duplicatedHeader}${"z".repeat(128 * 1024)}`,
        });
        const overScanTranscript =
          `${Array.from({ length: 70 }, () => largeChunk).join("\n")}\n` +
          `${JSON.stringify({
            step_index: 71,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-3-flash",
            content: "Final reply after 8 MiB.",
            created_at: "2026-11-29T01:02:00Z",
          })}\n`;
        expect(Buffer.byteLength(overScanTranscript)).toBeGreaterThan(8 * 1024 * 1024);
        yield* writeFile(
          [childId, ".system_generated", "logs", "transcript.jsonl"],
          overScanTranscript,
        );

        const overScan = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_large"],
        });
        expect(overScan.snapshots.get("call_large")).toEqual({
          model: "gemini-3-flash",
          result: "Final reply after 8 MiB.",
          prompt: "Refactor large module",
          items: [
            {
              kind: "assistant",
              key: `${childId}:step:71:assistant`,
              text: "Final reply after 8 MiB.",
              status: "completed",
              createdAt: "2026-11-29T01:02:00Z",
            },
          ],
        });
      }),
  );

  it.effect(
    "skips leading orphaned GENERIC steps when readAntigravityChildWork truncates a large transcript",
    () =>
      Effect.gen(function* () {
        const orphanGeneric = (stepIndex: number) =>
          JSON.stringify({
            step_index: stepIndex,
            type: "GENERIC",
            status: "DONE",
            content: `orphan-${stepIndex}:${"x".repeat(16_000)}`,
          });
        const prefix = Array.from({ length: 20 }, (_, index) => orphanGeneric(index + 1)).join(
          "\n",
        );
        const planner = JSON.stringify({
          step_index: 21,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/project/README.md"' } }],
        });
        const pairedGeneric = JSON.stringify({
          step_index: 22,
          type: "GENERIC",
          status: "DONE",
          content: "paired result",
        });

        const { profile } = yield* makeProfile({
          steps: autoApproved,
          transcript: `${prefix}\n${planner}\n${pairedGeneric}\n`,
        });
        const [child] = yield* read(profile, `${ROOT}:1`);
        expect(child?.truncated).toBe(true);
        expect(child?.steps?.map((step) => [step.index, step.type])).toEqual([
          [21, "PLANNER_RESPONSE"],
          [22, "GENERIC"],
        ]);

        const onlyGenerics = yield* makeProfile({
          steps: autoApproved,
          transcript: `${prefix}\n`,
        });
        const [orphansOnly] = yield* read(onlyGenerics.profile, `${ROOT}:1`);
        expect(orphansOnly?.truncated).toBe(true);
        expect(orphansOnly?.steps).toEqual([]);
      }),
  );

  it.effect(
    "matches TypeScript fallback bit-for-bit when scanning detached subagent transcripts with the native Rust scanner",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({
          prefix: "zerocode-agy-native-parity-",
        });
        const writeFile = (segments: ReadonlyArray<string>, content: string) => {
          const target = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(target, content)));
        };
        const writeDetachedMeta = (convId: string, callId: string, state: string) =>
          Effect.all([
            writeFile(
              [ROOT, ".system_generated", "subagents", `${convId}.json`],
              JSON.stringify({ conversationId: convId, state }),
            ),
            writeFile(
              [convId, ".system_generated", "messages", "launch.json"],
              JSON.stringify({
                sender: ROOT,
                content: `Work for ${callId}`,
                sourceMetadata: {
                  tool: {
                    conversationId: ROOT,
                    toolCall: { id: callId, name: "invoke_subagent" },
                  },
                },
              }),
            ),
          ]);

        const childComplex = "20000000-0000-4000-8000-000000000001";
        const childMidRun = "20000000-0000-4000-8000-000000000002";
        const childMissing = "20000000-0000-4000-8000-000000000003";
        const childOverScan = "20000000-0000-4000-8000-000000000004";

        yield* writeDetachedMeta(childComplex, "call_complex", "SUBAGENT_STATE_ALIVE");
        yield* writeDetachedMeta(childMidRun, "call_midrun", "SUBAGENT_STATE_ALIVE");
        yield* writeDetachedMeta(childMissing, "call_missing", "SUBAGENT_STATE_ALIVE");
        yield* writeDetachedMeta(childOverScan, "call_overscan", "SUBAGENT_STATE_ALIVE");

        const duplicatedHeader =
          "Created At: 2026-11-29T14:58:46+01:00\nCompleted At: 2026-11-29T14:58:47+01:00\n" +
          "Created At: 2026-11-29T14:58:46+01:00\r\nCompleted At: 2026-11-29T14:58:47+01:00\r\n";
        const longCommand =
          "pnpm --filter @zerocode/server\ttest\nrun apps/server/src/provider/acp/AntigravityChildWork.test.ts --reporter=verbose";

        const complexLines: Array<string> = [
          JSON.stringify({
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: `<SYSTEM_MESSAGE>${"p".repeat(5_000)}</SYSTEM_MESSAGE>`,
          }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: `Inspecting files ${"é".repeat(4_050)}`,
            model: " gemini-3-flash ",
            created_at: "2026-11-29T01:00:00Z",
            tool_calls: Array.from({ length: 6 }, (_, index) => ({
              name: "read_file",
              args: {
                Path: JSON.stringify(
                  index % 2 === 0 ? `C:\\repo\\src\\mod-${index}.ts` : `/repo/src/mod-${index}.ts`,
                ),
                StartLine: "1",
              },
            })),
          }),
          ...Array.from({ length: 6 }, (_, index) =>
            JSON.stringify({
              step_index: 2 + index,
              type: "GENERIC",
              status: "DONE",
              created_at: `2026-11-29T01:00:0${index + 1}Z`,
              content: `${duplicatedHeader}Showing lines 1-800 of 800\nmod-${index}:${"a".repeat(60_000)}`,
            }),
          ),
          // Unpaired GENERIC and malformed line must be ignored without leaking into assistant replies.
          JSON.stringify({
            step_index: 8,
            type: "GENERIC",
            status: "DONE",
            content: "stray unpaired generic output",
          }),
          "{malformed json line",
          JSON.stringify({
            step_index: 9,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-29T01:01:00Z",
            tool_calls: [
              { name: "edit_file", args: { Path: '"/repo/src/index.ts"' } },
              { name: "write_file", args: { Path: '"C:/repo/src/helper.ts"' } },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm lint"', toolSummary: '"Run lint checks"' },
              },
              { name: "run_command", args: { CommandLine: JSON.stringify(longCommand) } },
              { name: "send_message", args: { Recipient: '"parent"', Message: '"Report ready"' } },
              { name: "grep_search", args: { Query: '"needle"', Raw: "plain-unquoted" } },
            ],
          }),
          JSON.stringify({
            step_index: 10,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}Edited index.ts`,
            created_at: "2026-11-29T01:01:01Z",
          }),
          JSON.stringify({
            step_index: 11,
            type: "GENERIC",
            status: "ERROR",
            error: "write_file failed: permission denied",
            content: "ignored when error is present",
            created_at: "2026-11-29T01:01:02Z",
          }),
          JSON.stringify({
            step_index: 12,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}Lint clean.`,
            created_at: "2026-11-29T01:01:03Z",
          }),
          JSON.stringify({
            step_index: 13,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}Tests green.`,
            created_at: "2026-11-29T01:01:04Z",
          }),
          JSON.stringify({
            step_index: 14,
            type: "GENERIC",
            status: "DONE",
            content: "Delivered.",
            created_at: "2026-11-29T01:01:05Z",
          }),
          JSON.stringify({
            step_index: 15,
            type: "GENERIC",
            status: "DONE",
            content: `${duplicatedHeader}index.ts:42: needle`,
            created_at: "2026-11-29T01:01:06Z",
          }),
          JSON.stringify({
            step_index: 16,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-3-pro",
            content: "Complex multi-turn audit complete.",
            created_at: "2026-11-29T01:01:07Z",
          }),
        ];
        const complexRaw = `${complexLines.join("\n")}\n`;
        expect(Buffer.byteLength(complexRaw)).toBeGreaterThan(360 * 1024);
        yield* writeFile(
          [childComplex, ".system_generated", "logs", "transcript.jsonl"],
          complexRaw,
        );

        yield* writeFile(
          [childMidRun, ".system_generated", "logs", "transcript.jsonl"],
          [
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: "Running two checks",
              model: "gemini-3-flash",
              created_at: "2026-11-29T01:02:00Z",
              tool_calls: [
                { name: "read_file", args: { Path: '"/repo/README.md"' } },
                { name: "run_command", args: { CommandLine: '"pnpm test"' } },
              ],
            },
            {
              step_index: 2,
              type: "GENERIC",
              status: "DONE",
              content: "README ok",
              created_at: "2026-11-29T01:02:01Z",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );

        const largeOrphan = JSON.stringify({
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content: `${duplicatedHeader}${"z".repeat(128 * 1024)}`,
        });
        const overScanRaw =
          `${Array.from({ length: 70 }, () => largeOrphan).join("\n")}\n` +
          `${JSON.stringify({
            step_index: 71,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-3-flash",
            content: "Final reply past 8 MiB.",
            created_at: "2026-11-29T01:03:00Z",
          })}\n`;
        expect(Buffer.byteLength(overScanRaw)).toBeGreaterThan(8 * 1024 * 1024);
        yield* writeFile(
          [childOverScan, ".system_generated", "logs", "transcript.jsonl"],
          overScanRaw,
        );

        const prevDisabled = setNativeScannerDisabled(undefined);
        const query = {
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_complex", "call_midrun", "call_missing", "call_overscan"],
        };
        yield* Effect.ensuring(
          Effect.gen(function* () {
            expect(resolveTranscriptScannerBinaryPath()).not.toBeNull();
            const nativeResult = yield* readAntigravityDetachedSubagentStatuses(query);

            setNativeScannerDisabled("1");
            const tsResult = yield* readAntigravityDetachedSubagentStatuses(query);

            expect(nativeResult).toEqual(tsResult);
            expect(nativeResult.running).toEqual(["call_midrun", "call_missing"]);
            expect(nativeResult.settled.get("call_complex")).toBe("completed");
            expect(nativeResult.settled.get("call_overscan")).toBe("completed");
            expect(nativeResult.snapshots.get("call_complex")?.items).toHaveLength(14);
            expect(nativeResult.snapshots.get("call_overscan")?.items).toHaveLength(1);
          }),
          Effect.sync(() => {
            stopNativeTranscriptScanner();
            setNativeScannerDisabled(prevDisabled);
          }),
        );
      }),
  );

  it.effect(
    "handles tolerant inbox reads, latest-timestamp report selection, and swarm prefix separation",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-tolerant-" });
        const writeFile = (segments: ReadonlyArray<string>, content: string) => {
          const target = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(target, content)));
        };
        const childA = "30000000-0000-4000-8000-000000000001";
        const childA1 = "30000000-0000-4000-8000-000000000002";
        const siblingCorrupt = "30000000-0000-4000-8000-000000000003";

        // Unrelated sibling has corrupt and oversized (>1 MiB) inbox files; must not abort lookup.
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${siblingCorrupt}.json`],
          JSON.stringify({ conversationId: siblingCorrupt, state: "SUBAGENT_STATE_COMPLETED" }),
        );
        yield* writeFile([siblingCorrupt, ".system_generated", "messages", "broken.json"], "{bad");
        yield* writeFile(
          [siblingCorrupt, ".system_generated", "messages", "huge.json"],
          JSON.stringify({ sender: ROOT, content: "x".repeat(1024 * 1024 + 512) }),
        );

        // Swarm workers @a and @a-1 in one batch: @a must not prefix-match @a-1.
        const args = {
          action: "add",
          name: "a",
          brief: "Shared brief",
          tasks: ["Task for @a-1", "Task for @a-2"],
        };
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${childA}.json`],
          JSON.stringify({
            conversationId: childA,
            subagentDescriptor: { role: "Swarm Worker (a)" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* writeFile(
          [childA, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Exact task for @a",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_prefix", name: "swarm", argumentsJson: JSON.stringify(args) },
              },
            },
          }),
        );
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${childA1}.json`],
          JSON.stringify({
            conversationId: childA1,
            subagentDescriptor: { role: "Swarm Worker (a-1)" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* writeFile(
          [childA1, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Fallback for @a-1",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_prefix", name: "swarm", argumentsJson: JSON.stringify(args) },
              },
            },
          }),
        );

        // Parent inbox has a corrupt file, an earlier long report, and a newer short report.
        yield* writeFile([ROOT, ".system_generated", "messages", "corrupt.json"], "{not valid");
        yield* writeFile(
          [ROOT, ".system_generated", "messages", "1-early.json"],
          JSON.stringify({
            sender: childA,
            timestamp: "2026-11-29T01:00:00Z",
            content: "Very long intermediate progress update that should be superseded by latest.",
          }),
        );
        yield* writeFile(
          [ROOT, ".system_generated", "messages", "2-final.json"],
          JSON.stringify({
            sender: childA,
            timestamp: "2026-11-29T01:05:00Z",
            content: "Final short result.",
          }),
        );

        const batch = yield* read(profile, "call_prefix");
        expect(batch.map((c) => [c.role, c.prompt])).toEqual([
          ["@a", "Exact task for @a"],
          ["@a-1", "Shared brief\n\nTask for @a-1"],
        ]);

        const statuses = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_prefix"],
        });
        expect(statuses.snapshots.get("call_prefix")?.result).toBe("Final short result.");
        expect(statuses.snapshots.get("call_prefix")?.title).toBe("@a, @a-1");
      }),
  );

  it.effect(
    "tracks active swarm phases, re-woken reported children, ERROR_MESSAGE/FINISHED outcomes, large wakes, and numeric snapshot ordering",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-status-fixes-" });
        const writeFile = (segments: ReadonlyArray<string>, content: string) => {
          const target = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(target, content)));
        };
        const writeChild = (
          convId: string,
          callId: string,
          options?: {
            readonly role?: string;
            readonly state?: string;
            readonly toolName?: "invoke_subagent" | "swarm";
            readonly content?: string;
            readonly lines?: ReadonlyArray<Record<string, unknown>>;
          },
        ) =>
          Effect.all([
            writeFile(
              [ROOT, ".system_generated", "subagents", `${convId}.json`],
              JSON.stringify({
                conversationId: convId,
                state: options?.state ?? "SUBAGENT_STATE_ALIVE",
                ...(options?.role !== undefined
                  ? { subagentDescriptor: { role: options.role } }
                  : {}),
              }),
            ),
            writeFile(
              [convId, ".system_generated", "messages", "launch.json"],
              JSON.stringify({
                sender: ROOT,
                content: options?.content ?? `Prompt for ${callId}`,
                sourceMetadata: {
                  tool: {
                    conversationId: ROOT,
                    toolCall: { id: callId, name: options?.toolName ?? "invoke_subagent" },
                  },
                },
              }),
            ),
            ...(options?.lines === undefined
              ? []
              : [
                  writeFile(
                    [convId, ".system_generated", "logs", "transcript.jsonl"],
                    options.lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
                  ),
                ]),
          ]);

        // UUID order intentionally reversed vs worker-1 / worker-2 / worker-10.
        const swarmWorkingMentions = "40000000-0000-4000-8000-000000000001";
        const swarmStopped = "40000000-0000-4000-8000-000000000002";
        const rewokenGeneric = "40000000-0000-4000-8000-000000000003";
        const rewokenSystemWake = "40000000-0000-4000-8000-000000000004";
        const errorStepChild = "40000000-0000-4000-8000-000000000005";
        const finishedChild = "40000000-0000-4000-8000-000000000006";
        const multiW10 = "40000000-0000-4000-8000-00000000000a";
        const multiW2 = "40000000-0000-4000-8000-00000000000b";
        const multiW1 = "40000000-0000-4000-8000-00000000000c";

        yield* writeChild(swarmWorkingMentions, "call_swarm_working", {
          role: "Swarm Worker (active)",
          toolName: "swarm",
          lines: [{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Round 1" }],
        });
        yield* writeChild(swarmStopped, "call_swarm_stopped", {
          role: "Swarm Worker (stopped)",
          toolName: "swarm",
        });
        yield* writeChild(rewokenGeneric, "call_rewoken_generic", {
          role: "Auditor",
          lines: [
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              tool_calls: [{ name: "read_file", args: { Path: '"/repo/a.ts"' } }],
            },
            { step_index: 2, type: "GENERIC", status: "DONE", content: "file a" },
          ],
        });
        yield* writeChild(rewokenSystemWake, "call_rewoken_wake", {
          role: "Reviewer",
          lines: [
            { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Round 1 done" },
            {
              step_index: 2,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "[Message] sender=parent priority=MESSAGE_PRIORITY_HIGH Follow up",
            },
          ],
        });
        yield* writeChild(errorStepChild, "call_error_msg", {
          lines: [
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              tool_calls: [{ name: "run_command", args: { CommandLine: '"pnpm test"' } }],
            },
            { step_index: 2, type: "ERROR_MESSAGE", status: "ERROR", error: "Upstream 500" },
          ],
        });
        yield* writeChild(finishedChild, "call_finished", {
          lines: [
            { step_index: 1, type: "PLANNER_RESPONSE", status: " FINISHED ", content: "All done" },
          ],
        });
        yield* writeChild(multiW10, "call_multi", {
          role: "Swarm Worker (shard-10)",
          toolName: "swarm",
          content: "Do shard 10",
          lines: [{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "res-10" }],
        });
        yield* writeChild(multiW2, "call_multi", {
          role: "Swarm Worker (shard-2)",
          toolName: "swarm",
          content: "Do shard 2",
          lines: [{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "res-2" }],
        });
        yield* writeChild(multiW1, "call_multi", {
          role: "Swarm Worker (shard-1)",
          toolName: "swarm",
          content: "Do shard 1",
          lines: [{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "res-1" }],
        });

        // Historical reports in parent inbox must NOT override active swarmMember or active transcript.
        for (const sender of [swarmWorkingMentions, rewokenGeneric, rewokenSystemWake]) {
          yield* writeFile(
            [ROOT, ".system_generated", "messages", `old-${sender}.json`],
            JSON.stringify({ sender, content: "Historical round 1 report" }),
          );
        }

        yield* writeFile(
          [ROOT, ".system_generated", "swarm", "members.json"],
          JSON.stringify({
            members: {
              active: {
                conversation_id: swarmWorkingMentions,
                role: "worker",
                phase: "WORKING",
                wake_mode: "mentions",
              },
              stopped: {
                conversation_id: swarmStopped,
                role: "worker",
                desired_state: "STOPPED",
                phase: "STOPPED",
                wake_mode: "mentions",
              },
            },
          }),
        );

        const statuses = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: [
            "call_swarm_working",
            "call_swarm_stopped",
            "call_rewoken_generic",
            "call_rewoken_wake",
            "call_error_msg",
            "call_finished",
            "call_multi",
          ],
        });
        expect(statuses.running.toSorted()).toEqual([
          "call_rewoken_generic",
          "call_rewoken_wake",
          "call_swarm_working",
        ]);
        expect(Object.fromEntries(statuses.settled)).toEqual({
          call_swarm_stopped: "cancelled",
          call_error_msg: "failed",
          call_finished: "completed",
          call_multi: "completed",
        });

        // Unpaired in-flight tool under a failed outcome is marked "failed", not "completed".
        const errSnap = statuses.snapshots.get("call_error_msg");
        expect(errSnap?.items).toEqual([
          expect.objectContaining({ toolName: "run_command", status: "failed" }),
        ]);

        // Multi-worker swarm snapshot sorted numerically by descriptor (@shard-1, @shard-2, @shard-10).
        const multiSnap = statuses.snapshots.get("call_multi");
        expect(multiSnap?.title).toBe("@shard-1, @shard-2, @shard-10");
        expect(multiSnap?.result).toBe("res-1\n\nres-2\n\nres-10");
        expect(
          multiSnap?.items.map((item) => (item.kind === "assistant" ? item.text : "")),
        ).toEqual(["res-1", "res-2", "res-10"]);

        // Cache reacts immediately when subagent state changes to KILLED without touching transcript.
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${rewokenGeneric}.json`],
          JSON.stringify({
            conversationId: rewokenGeneric,
            state: "SUBAGENT_STATE_KILLED",
            subagentDescriptor: { role: "Auditor" },
          }),
        );
        const afterKill = yield* readAntigravityDetachedSubagentStatuses({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_rewoken_generic"],
        });
        expect(afterKill.running).toEqual([]);
        expect(afterKill.settled.get("call_rewoken_generic")).toBe("cancelled");

        // readAntigravityPendingReply requires positive wake evidence (unprioritized system notice is false)
        // and reads waking lines larger than 256 KiB (up to 2 MiB).
        yield* writeFile(
          [ROOT, ".system_generated", "logs", "transcript.jsonl"],
          `${JSON.stringify({
            step_index: 1,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "Context compacted automatically.",
          })}\n`,
        );
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT }),
        ).toBe(false);

        yield* writeFile(
          [ROOT, ".system_generated", "logs", "transcript.jsonl"],
          `${JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "earlier",
          })}\n${JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: `priority=MESSAGE_PRIORITY_HIGH ${"w".repeat(350 * 1024)}`,
          })}\n`,
        );
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT }),
        ).toBe(true);
      }),
  );

  it.effect(
    "matches native Rust and TS fallback on mid-batch malformed lines, surrogate caps, array args, and expanded tool titles",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-parity-fixes-" });
        const writeFile = (segments: ReadonlyArray<string>, content: string) => {
          const target = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(target), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(target, content)));
        };
        const childId = "50000000-0000-4000-8000-000000000001";
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${childId}.json`],
          JSON.stringify({
            conversationId: childId,
            state: "SUBAGENT_STATE_CANCELLED",
            subagentDescriptor: { role: "Parity Worker" },
          }),
        );
        yield* writeFile(
          [childId, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Run parity checks",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_parity2", name: "invoke_subagent" },
              },
            },
          }),
        );
        const emojiThinking = `${"a".repeat(3_999)}🚀🚀`;
        yield* writeFile(
          [childId, ".system_generated", "logs", "transcript.jsonl"],
          [
            JSON.stringify({
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: emojiThinking,
              tool_calls: [
                { name: "view_file", args: { AbsolutePath: '"/repo/a.ts"' } },
                { name: "replace_file_content", args: { TargetFile: '"/repo/b.ts"' } },
                {
                  name: "find_by_name",
                  args: { Pattern: '"*.rs"', SearchDirectory: '"/repo/src"' },
                },
                { name: "list_dir", args: { DirectoryPath: '"/repo/apps"' } },
                { name: "search_web", args: { query: '"effect schema"' } },
                { name: "read_url_content", args: { Url: '"https://example.com"' } },
                { name: "custom_array", args: [1, 2, 3] },
              ],
            }),
            JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "ok-a" }),
            "{corrupt mid-batch line",
            JSON.stringify({
              step_index: 4,
              type: "GENERIC",
              status: "DONE",
              content: "must not shift onto replace_file_content",
            }),
          ].join("\n") + "\n",
        );

        const prevDisabled = setNativeScannerDisabled(undefined);
        const query = {
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_parity2"],
        };
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const nativeResult = yield* readAntigravityDetachedSubagentStatuses(query);
            setNativeScannerDisabled("1");
            const tsResult = yield* readAntigravityDetachedSubagentStatuses(query);
            expect(nativeResult).toEqual(tsResult);

            const snap = nativeResult.snapshots.get("call_parity2");
            expect(snap?.title).toBe("Parity Worker");
            const thinkingItem = snap?.items.find((i) => i.kind === "reasoning");
            expect(thinkingItem?.kind === "reasoning" && thinkingItem.text).toBe(
              `${"a".repeat(3_999)}…`,
            );
            const tools = snap?.items.filter((i) => i.kind === "tool") ?? [];
            expect(tools.map((t) => [t.title, t.status, t.output])).toEqual([
              ["Read a.ts", "completed", "ok-a"],
              ["Edit b.ts", "failed", null],
              ["Find *.rs in src", "failed", null],
              ["List apps", "failed", null],
              ["Search web: effect schema", "failed", null],
              ["Read https://example.com", "failed", null],
              ["custom_array", "failed", null],
            ]);
            expect(tools[6]?.input).toEqual([1, 2, 3]);
          }),
          Effect.sync(() => {
            stopNativeTranscriptScanner();
            setNativeScannerDisabled(prevDisabled);
          }),
        );
      }),
  );

  it.effect(
    "handles missing steps table, empty logUri, failed sibling spawns, transcriptSteps error/timestamps, and nullable launch schemas",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // Nullable fields on SwarmAddInput and optional/nullable Role on LaunchInput.
        expect(
          antigravitySubagentLaunches({
            action: "add",
            name: null,
            role: null,
            brief: "Inspect",
            n: null,
            tasks: null,
          }),
        ).toEqual([{ role: "Swarm worker", prompt: "Inspect" }]);
        expect(antigravitySubagentLaunches({ Role: null, Prompt: "Check status" })).toEqual([
          { role: "", prompt: "Check status" },
        ]);
        expect(antigravitySubagentLaunches({ Prompt: "No role" })).toEqual([
          { role: "", prompt: "No role" },
        ]);

        // SQLite DB without a `steps` table returns [] instead of failing.
        const emptyDbProfile = yield* fs.makeTempDirectoryScoped({ prefix: "zerocode-agy-empty-" });
        const emptyConv = path.join(emptyDbProfile, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(emptyConv, { recursive: true });
        yield* fs.writeFileString(path.join(emptyConv, `${ROOT}.db`), "");
        expect(yield* read(emptyDbProfile, `${ROOT}:1`)).toEqual([]);

        // Omitted logUri + failed sibling spawn (empty conversationId) + transcriptSteps fixes.
        const other = { role: "Failed Spawn", prompt: "Crash before start" };
        const { profile } = yield* makeProfile({
          steps: () => [
            [
              1,
              127,
              invokeStep({
                callId: "failed-spawn",
                launches: [other],
                children: [{ id: "", logUri: "" }],
              }),
            ],
            [
              2,
              127,
              invokeStep({
                callId: "good-spawn",
                launches: [LAUNCH],
                children: [{ id: CHILD, logUri: "" }],
              }),
            ],
          ],
          transcript:
            [
              {
                step_index: 0,
                type: "SYSTEM_MESSAGE",
                status: "DONE",
                content:
                  "<SYSTEM_MESSAGE>\n[Message] sender=root content=different wrapper\n</SYSTEM_MESSAGE>",
              },
              {
                step_index: 1,
                type: "GENERIC",
                status: "ERROR",
                content: "",
                error:
                  "Created At: 2026-11-29T14:58:46+01:00\nCompleted At: 2026-11-29T14:58:47+01:00\nTool error detail",
              },
            ]
              .map((line) => JSON.stringify(line))
              .join("\n") + "\n",
        });

        const opaque = "35bea692fa95447fbdae6333fec5515f";
        const [matched] = yield* read(
          profile,
          opaque,
          describeAntigravitySubagentLaunches([LAUNCH]),
        );
        expect(matched?.conversationId).toBe(CHILD);
        expect(matched?.steps).toEqual([
          {
            index: 1,
            type: "GENERIC",
            status: "ERROR",
            text: "Tool error detail",
            thinking: null,
            createdAt: null,
            toolCalls: [],
          },
        ]);
      }),
  );
});
