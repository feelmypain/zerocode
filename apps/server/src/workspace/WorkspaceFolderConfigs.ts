import type { ProviderAdapterV2RuntimeWorkspaceFolderConfig } from "@zerocode/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isWithinRoot } from "./KnownWorkspaces.ts";

export type ThreadFolderConfig = ProviderAdapterV2RuntimeWorkspaceFolderConfig;

const MAX_DISCOVERED_SKILLS = 16;
const MAX_DISCOVERED_AGENTS = 16;
const MAX_DIR_ENTRIES = 64;

const INSTRUCTION_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".cursorrules",
  ".github/copilot-instructions.md",
] as const;

const RULE_DIRS = [".agents/rules", ".claude/rules", ".cursor/rules"] as const;

const SKILL_ROOTS = [
  ".agents/skills",
  ".claude/skills",
  ".codex/skills",
  ".cursor/skills",
  ".opencode/skills",
  ".gemini/skills",
  ".grok/skills",
  ".kiro/skills",
  ".fx/skills",
  ".pi/skills",
] as const;

const AGENT_ROOTS = [
  ".claude/agents",
  ".agents/agents",
  ".cursor/agents",
  ".opencode/agents",
  ".codex/agents",
  ".gemini/agents",
] as const;

// Locale-independent codepoint order keeps serialized workspace snapshots deterministic across OSes.
const compareCodePoints = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const isRuleEntryName = (name: string): boolean => {
  if (!name.startsWith(".")) return true;
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".mdc");
};

const isAgentFileName = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower !== "readme.md" && (lower.endsWith(".md") || lower.endsWith(".toml"));
};

/**
 * Shallow, bounded discovery of agent instructions, skills, and subagent definitions in a folder.
 * Symlinks escaping the folder root are ignored; aliases resolving to the same target are deduped.
 */
export const discoverFolderConfig = Effect.fn("WorkspaceFolderConfigs.discover")(function* (
  folderPath: string,
): Effect.fn.Return<ThreadFolderConfig | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const resolvedFolder = path.resolve(folderPath);
  const folderRealPath = yield* fileSystem
    .realPath(resolvedFolder)
    .pipe(Effect.orElseSucceed(() => resolvedFolder));

  const statOrNull = (target: string) =>
    fileSystem.stat(target).pipe(Effect.orElseSucceed(() => null));

  const folderInfo = yield* statOrNull(folderRealPath);
  if (folderInfo === null || folderInfo.type !== "Directory") return undefined;

  const joinRelative = (relativePosix: string) =>
    path.join(folderRealPath, ...relativePosix.split("/"));

  // Untraced: per-entry probes and category walkers inside WorkspaceFolderConfigs.discover's span.
  const resolveWithinRoot = Effect.fnUntraced(function* (candidatePath: string) {
    const candidateRealPath = yield* fileSystem
      .realPath(candidatePath)
      .pipe(Effect.orElseSucceed(() => null));
    if (candidateRealPath === null || !isWithinRoot(path, candidateRealPath, folderRealPath)) {
      return null;
    }
    const info = yield* statOrNull(candidateRealPath);
    if (info === null) return null;
    return { realPath: candidateRealPath, info };
  });

  const resolveWithinRootOfType = (candidatePath: string, type: FileSystem.File.Type) =>
    resolveWithinRoot(candidatePath).pipe(
      Effect.map((entry) => (entry !== null && entry.info.type === type ? entry.realPath : null)),
    );

  const readSortedDirectory = (directoryPath: string) =>
    fileSystem.readDirectory(directoryPath).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map((entries) => entries.toSorted(compareCodePoints)),
    );

  const hasRuleFile = Effect.fnUntraced(function* (directoryRealPath: string) {
    const entries = (yield* readSortedDirectory(directoryRealPath))
      .filter(isRuleEntryName)
      .slice(0, MAX_DIR_ENTRIES);
    for (const entry of entries) {
      const fileRealPath = yield* resolveWithinRootOfType(
        path.join(directoryRealPath, entry),
        "File",
      );
      if (fileRealPath !== null) return true;
    }
    return false;
  });

  const discoverInstructions = Effect.fnUntraced(function* () {
    const instructions: Array<string> = [];
    const seenRealPaths = new Set<string>();

    for (const instructionFile of INSTRUCTION_FILES) {
      const fileRealPath = yield* resolveWithinRootOfType(joinRelative(instructionFile), "File");
      if (fileRealPath === null || seenRealPaths.has(fileRealPath)) continue;
      seenRealPaths.add(fileRealPath);
      instructions.push(instructionFile);
    }

    for (const ruleDir of RULE_DIRS) {
      const dirRealPath = yield* resolveWithinRootOfType(joinRelative(ruleDir), "Directory");
      if (dirRealPath === null || seenRealPaths.has(dirRealPath)) continue;
      if (!(yield* hasRuleFile(dirRealPath))) continue;
      seenRealPaths.add(dirRealPath);
      instructions.push(`${ruleDir}/`);
    }

    return instructions;
  });

  const discoverSkills = Effect.fnUntraced(function* () {
    const skills: Array<string> = [];
    const seenRoots = new Set<string>();
    const seenFiles = new Set<string>();

    for (const skillRoot of SKILL_ROOTS) {
      if (skills.length >= MAX_DISCOVERED_SKILLS) break;
      const rootRealPath = yield* resolveWithinRootOfType(joinRelative(skillRoot), "Directory");
      if (rootRealPath === null || seenRoots.has(rootRealPath)) continue;
      seenRoots.add(rootRealPath);

      const directSkillRealPath = yield* resolveWithinRootOfType(
        path.join(rootRealPath, "SKILL.md"),
        "File",
      );
      if (directSkillRealPath !== null && !seenFiles.has(directSkillRealPath)) {
        seenFiles.add(directSkillRealPath);
        skills.push(`${skillRoot}/SKILL.md`);
        if (skills.length >= MAX_DISCOVERED_SKILLS) break;
      }

      const entries = (yield* readSortedDirectory(rootRealPath))
        .filter((entry) => !entry.startsWith("."))
        .slice(0, MAX_DIR_ENTRIES);

      for (const entry of entries) {
        if (skills.length >= MAX_DISCOVERED_SKILLS) break;
        const childDirRealPath = yield* resolveWithinRootOfType(
          path.join(rootRealPath, entry),
          "Directory",
        );
        if (childDirRealPath === null) continue;
        const skillFileRealPath = yield* resolveWithinRootOfType(
          path.join(childDirRealPath, "SKILL.md"),
          "File",
        );
        if (skillFileRealPath === null || seenFiles.has(skillFileRealPath)) continue;
        seenFiles.add(skillFileRealPath);
        skills.push(`${skillRoot}/${entry}/SKILL.md`);
      }
    }

    return skills;
  });

  const discoverAgents = Effect.fnUntraced(function* () {
    const agents: Array<string> = [];
    const seenRoots = new Set<string>();
    const seenFiles = new Set<string>();

    for (const agentRoot of AGENT_ROOTS) {
      if (agents.length >= MAX_DISCOVERED_AGENTS) break;
      const rootRealPath = yield* resolveWithinRootOfType(joinRelative(agentRoot), "Directory");
      if (rootRealPath === null || seenRoots.has(rootRealPath)) continue;
      seenRoots.add(rootRealPath);

      const entries = (yield* readSortedDirectory(rootRealPath))
        .filter((entry) => !entry.startsWith("."))
        .slice(0, MAX_DIR_ENTRIES);

      for (const entry of entries) {
        if (agents.length >= MAX_DISCOVERED_AGENTS) break;
        const resolvedEntry = yield* resolveWithinRoot(path.join(rootRealPath, entry));
        if (resolvedEntry === null) continue;

        if (resolvedEntry.info.type === "File") {
          if (!isAgentFileName(entry) || seenFiles.has(resolvedEntry.realPath)) continue;
          seenFiles.add(resolvedEntry.realPath);
          agents.push(`${agentRoot}/${entry}`);
          continue;
        }

        if (resolvedEntry.info.type === "Directory") {
          const childNames = yield* readSortedDirectory(resolvedEntry.realPath);
          // Read the directory listing so case-insensitive filesystems preserve on-disk casing.
          const agentFileName =
            childNames.find((name) => name === "AGENT.md") ??
            childNames.find((name) => name === "agent.md");
          if (agentFileName === undefined) continue;
          const agentFileRealPath = yield* resolveWithinRootOfType(
            path.join(resolvedEntry.realPath, agentFileName),
            "File",
          );
          if (agentFileRealPath === null || seenFiles.has(agentFileRealPath)) continue;
          seenFiles.add(agentFileRealPath);
          agents.push(`${agentRoot}/${entry}/${agentFileName}`);
        }
      }
    }

    return agents;
  });

  const [instructions, skills, agents] = yield* Effect.all(
    [discoverInstructions(), discoverSkills(), discoverAgents()],
    { concurrency: "unbounded" },
  );

  if (instructions.length === 0 && skills.length === 0 && agents.length === 0) {
    return undefined;
  }

  return {
    ...(instructions.length > 0 ? { instructions } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(agents.length > 0 ? { agents } : {}),
  };
});
