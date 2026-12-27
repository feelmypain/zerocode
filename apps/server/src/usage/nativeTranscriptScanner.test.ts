// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";

import {
  nativeListTranscriptFiles,
  nativeScanAntigravityBatch,
  resolveTranscriptScannerBinaryPath,
  setNativeTranscriptScannerSpawnerForTest,
  stopNativeTranscriptScanner,
} from "./nativeTranscriptScanner.ts";
import { TEST_FORMATS } from "./usageTestFormats.ts";
import { listTranscriptFiles, readTranscriptRecordsBatch } from "./usageTranscriptReader.ts";

let dir: string;
let savedDisabledEnv: string | undefined;

beforeEach(async () => {
  savedDisabledEnv = process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED;
  delete process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED;
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zerocode-native-scanner-"));
});

afterEach(async () => {
  stopNativeTranscriptScanner();
  if (savedDisabledEnv === undefined) {
    delete process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED;
  } else {
    process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED = savedDisabledEnv;
  }
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

async function withFallback<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED;
  process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED = "1";
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED;
    else process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED = prev;
  }
}

describe("nativeTranscriptScanner", () => {
  it("resolves the compiled Rust scanner binary and respects the disable switch", () => {
    const resolved = resolveTranscriptScannerBinaryPath();
    expect(resolved).not.toBeNull();
    expect(resolved).toMatch(/zerocode-transcript-scanner(\.exe)?$/);

    process.env.ZEROCODE_TRANSCRIPT_SCANNER_DISABLED = "1";
    expect(resolveTranscriptScannerBinaryPath()).toBeNull();
  });

  it("answers again after it stopped for being idle", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await nativeListTranscriptFiles(dir, 0)).not.toBeNull();
      vi.advanceTimersByTime(30_000);
      expect(await nativeListTranscriptFiles(dir, 0)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches JS listTranscriptFiles across nested dirs, extensions, fileName filter, and mtime", async () => {
    const subA = NodePath.join(dir, "proj-a");
    const subB = NodePath.join(dir, "proj-b", "nested");
    await NodeFSP.mkdir(subA, { recursive: true });
    await NodeFSP.mkdir(subB, { recursive: true });

    const f1 = NodePath.join(subA, "old.jsonl");
    const f2 = NodePath.join(subA, "recent.jsonl");
    const f3 = NodePath.join(subB, "archive.jsonl.zst");
    const f4 = NodePath.join(subB, "events.jsonl");
    const ignored = NodePath.join(subB, "notes.txt");
    await NodeFSP.writeFile(f1, "{}\n");
    await NodeFSP.writeFile(f2, "{}\n");
    await NodeFSP.writeFile(f3, NodeZlib.zstdCompressSync(Buffer.from("{}\n")));
    await NodeFSP.writeFile(f4, "{}\n");
    await NodeFSP.writeFile(ignored, "ignore");

    const oldSec = Date.parse("2020-01-01T00:00:00Z") / 1000;
    await NodeFSP.utimes(f1, oldSec, oldSec);

    const cutoffMs = Date.parse("2025-01-01T00:00:00Z");
    const nativeAll = await listTranscriptFiles(dir, cutoffMs);
    const jsAll = await withFallback(() => listTranscriptFiles(dir, cutoffMs));

    expect(nativeAll.failedPaths).toBe(jsAll.failedPaths);
    expect(nativeAll.walked).toEqual(jsAll.walked);
    expect(nativeAll.files.map((f) => ({ path: f.path, size: f.size }))).toEqual(
      jsAll.files.map((f) => ({ path: f.path, size: f.size })),
    );
    for (let i = 0; i < nativeAll.files.length; i += 1) {
      expect(Math.abs(nativeAll.files[i]!.mtimeMs - jsAll.files[i]!.mtimeMs)).toBeLessThan(1);
    }

    const nativeFiltered = await listTranscriptFiles(dir, cutoffMs, { fileName: "events.jsonl" });
    const jsFiltered = await withFallback(() =>
      listTranscriptFiles(dir, cutoffMs, { fileName: "events.jsonl" }),
    );
    expect(nativeFiltered.walked).toEqual(jsFiltered.walked);
    expect(nativeFiltered.files.map((f) => f.path)).toEqual(jsFiltered.files.map((f) => f.path));
  });

  it("matches JS readTranscriptRecordsBatch across plain, zstd, corrupt, resume, CRLF, and streaming lines", async () => {
    const timestamp = "2026-08-01T10:00:00Z";
    const claude1 = JSON.stringify({
      type: "assistant",
      timestamp,
      sessionId: "s1",
      requestId: "r1",
      costUSD: 0.12,
      ignoredHeavy: "payload ".repeat(2_000),
      message: {
        id: "m1",
        model: "claude-fable-5",
        usage: { input_tokens: 100, output_tokens: 40 },
      },
    });
    const claude2 = JSON.stringify({
      type: "assistant",
      timestamp,
      sessionId: "s1",
      requestId: "r2",
      message: {
        id: "m2",
        model: "claude-fable-5",
        usage: { input_tokens: 50, output_tokens: 15 },
      },
    });
    const escapedAndOverflow =
      '{"type":"assistant","timestamp":"2026-08-01T10:00:01Z","sessionId":"s1","requestId":"r3","costUSD":1e400,"message":{"id":"m3","model":"claude-fable-5","\\u0075sage":{"input_tokens":1,"output_tokens":9},"usage":{"input_tokens":10,"output_tokens":20}}}';

    const plainPath = NodePath.join(dir, "plain.jsonl");
    const zstPath = NodePath.join(dir, "archive.jsonl.zst");
    const corruptPath = NodePath.join(dir, "corrupt.jsonl.zst");
    const missingPath = NodePath.join(dir, "missing.jsonl");

    await NodeFSP.writeFile(
      plainPath,
      `${claude1}\r\n{"type":"user","content":"no usage here"}\r\n{malformed\r\n${escapedAndOverflow}\n${claude2}`,
    );
    await NodeFSP.writeFile(
      zstPath,
      NodeZlib.zstdCompressSync(Buffer.from(`${claude1}\n${claude2}\n`)),
    );
    await NodeFSP.writeFile(corruptPath, "not a zstd frame");

    const batchReq = [
      { filePath: plainPath },
      { filePath: zstPath },
      { filePath: corruptPath },
      { filePath: missingPath },
    ];

    const nativeBatch = await readTranscriptRecordsBatch(batchReq, TEST_FORMATS.claude, {
      streamingThresholdBytes: 4096,
    });
    const jsBatch = await withFallback(() =>
      readTranscriptRecordsBatch(batchReq, TEST_FORMATS.claude, {
        streamingThresholdBytes: 4096,
      }),
    );

    expect(nativeBatch).toEqual(jsBatch);
    expect(nativeBatch[0]?.records).toHaveLength(2);
    expect(nativeBatch[0]?.tailRecords).toHaveLength(1);
    expect(nativeBatch[1]?.records).toHaveLength(2);
    expect(nativeBatch[2]).toBeNull();
    expect(nativeBatch[3]).toBeNull();

    // Verify clean restart after explicit shutdown + incremental resume parity.
    stopNativeTranscriptScanner();
    await NodeFSP.appendFile(plainPath, `\n${claude1}\n`);
    const resumeReq = [{ filePath: plainPath, resumeFrom: nativeBatch[0]!.position }];
    const [nativeResumed] = await readTranscriptRecordsBatch(resumeReq, TEST_FORMATS.claude);
    const [jsResumed] = await withFallback(() =>
      readTranscriptRecordsBatch(resumeReq, TEST_FORMATS.claude),
    );
    expect(nativeResumed).toEqual(jsResumed);
    expect(nativeResumed?.resumed).toBe(true);
    expect(nativeResumed?.records).toHaveLength(2);
  });

  it("scans Antigravity detached subagent transcripts via nativeScanAntigravityBatch and returns null when disabled", async () => {
    const childOnePath = NodePath.join(dir, "child-1.jsonl");
    const childTwoPath = NodePath.join(dir, "child-2.jsonl");
    const missingPath = NodePath.join(dir, "missing-child.jsonl");

    await NodeFSP.writeFile(
      childOnePath,
      [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: "<SYSTEM_MESSAGE>Audit module</SYSTEM_MESSAGE>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: "Read the file first",
          model: "gemini-3-flash",
          created_at: "2026-11-29T01:00:00Z",
          tool_calls: [
            { name: "read_file", args: { Path: '"C:\\\\repo\\\\src\\\\index.ts"' } },
            {
              name: "run_command",
              args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
            },
          ],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content:
            "Created At: 2026-11-29T14:58:46+01:00\nCompleted At: 2026-11-29T14:58:47+01:00\nexport const ok = true;",
          created_at: "2026-11-29T01:00:01Z",
        },
        {
          step_index: 3,
          type: "GENERIC",
          status: "ERROR",
          error: "test failed",
          created_at: "2026-11-29T01:00:02Z",
        },
        {
          step_index: 4,
          type: "GENERIC",
          status: "DONE",
          content: "unpaired stray generic",
        },
        {
          step_index: 5,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-3-pro",
          content: "Finished audit.",
          created_at: "2026-11-29T01:00:03Z",
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );

    await NodeFSP.writeFile(
      childTwoPath,
      `${JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "priority=MESSAGE_PRIORITY_HIGH wake",
      })}\n`,
    );

    const results = await nativeScanAntigravityBatch([
      { childId: "c-1", path: childOnePath, maxScanBytes: 8 * 1024 * 1024, stepTextCap: 4_000 },
      { childId: "c-2", path: childTwoPath },
      { childId: "c-missing", path: missingPath },
    ]);

    expect(results).not.toBeNull();
    expect(results).toHaveLength(3);
    expect(results?.[0]).toEqual({
      ok: true,
      truncated: false,
      model: "gemini-3-pro",
      lastStep: {
        stepIndex: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        hasToolCalls: false,
        content: null,
      },
      lastPlannerContent: "Finished audit.",
      items: [
        {
          kind: "reasoning",
          key: "c-1:step:1:thinking",
          text: "Read the file first",
          rawStatus: "DONE",
          hasError: false,
          createdAt: "2026-11-29T01:00:00Z",
        },
        {
          kind: "tool",
          key: "c-1:step:1:tool:0",
          toolName: "read_file",
          title: "Read index.ts",
          input: { Path: "C:\\repo\\src\\index.ts" },
          output: "export const ok = true;",
          stepStatus: "DONE",
          genStatus: "DONE",
          hasError: false,
          hasGen: true,
          createdAt: "2026-11-29T01:00:01Z",
        },
        {
          kind: "tool",
          key: "c-1:step:1:tool:1",
          toolName: "run_command",
          title: "Run tests",
          input: { CommandLine: "pnpm test", toolSummary: "Run tests" },
          output: "test failed",
          stepStatus: "DONE",
          genStatus: "ERROR",
          hasError: true,
          hasGen: true,
          createdAt: "2026-11-29T01:00:02Z",
        },
        {
          kind: "assistant",
          key: "c-1:step:5:assistant",
          text: "Finished audit.",
          rawStatus: "DONE",
          hasError: false,
          createdAt: "2026-11-29T01:00:03Z",
        },
      ],
    });
    expect(results?.[1]).toEqual({
      ok: true,
      truncated: false,
      model: null,
      lastStep: {
        stepIndex: 0,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        hasToolCalls: false,
        content: "priority=MESSAGE_PRIORITY_HIGH wake",
      },
      lastPlannerContent: null,
      items: [],
    });
    expect(results?.[2]?.ok).toBe(false);

    expect(await nativeScanAntigravityBatch([])).toEqual([]);

    const disabledResult = await withFallback(() =>
      nativeScanAntigravityBatch([{ childId: "c-1", path: childOnePath }]),
    );
    expect(disabledResult).toBeNull();
  });

  it("keeps concurrent usage scans alive when an older binary rejects scanAntigravityBatch with id 0", async () => {
    let spawnCount = 0;
    const legacyScannerScript = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.type === "shutdown") {
          process.stdout.write(JSON.stringify({ id: msg.id, ok: true }) + "\\n");
          process.exit(0);
        }
        if (msg.type === "scanAntigravityBatch") {
          process.stdout.write(JSON.stringify({
            id: 0,
            ok: false,
            error: "invalid command: unknown variant \`scanAntigravityBatch\`, expected one of \`list\`, \`scanBatch\`, \`shutdown\`"
          }) + "\\n");
          return;
        }
        if (msg.type === "list") {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({
              id: msg.id,
              ok: true,
              result: { files: [], walked: [msg.root], failedPaths: 0 }
            }) + "\\n");
          }, 50);
        }
      });
    `;

    setNativeTranscriptScannerSpawnerForTest(() => {
      spawnCount += 1;
      return NodeChildProcess.spawn(process.execPath, ["-e", legacyScannerScript], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    });

    try {
      const [listed, agy] = await Promise.all([
        nativeListTranscriptFiles(dir, 0),
        nativeScanAntigravityBatch([{ childId: "c-1", path: NodePath.join(dir, "c-1.jsonl") }]),
      ]);
      expect(agy).toBeNull();
      expect(listed).toEqual({ files: [], walked: [dir], failedPaths: 0 });
      expect(spawnCount).toBe(1);

      // Worker remained alive and AGY scanning is now cached as unsupported without re-spawning.
      const secondAgy = await nativeScanAntigravityBatch([
        { childId: "c-2", path: NodePath.join(dir, "c-2.jsonl") },
      ]);
      const secondList = await nativeListTranscriptFiles(dir, 0);
      expect(secondAgy).toBeNull();
      expect(secondList).toEqual({ files: [], walked: [dir], failedPaths: 0 });
      expect(spawnCount).toBe(1);
    } finally {
      setNativeTranscriptScannerSpawnerForTest(undefined);
    }
  });
});
