import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { symlinksSupported } from "@zerocode/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverFolderConfig } from "./WorkspaceFolderConfigs.ts";

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "zerocode-folder-configs-" }),
  );
});

const writeFiles = (root: string, files: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const relative of files) {
      const target = path.join(root, ...relative.split("/"));
      yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
      yield* fileSystem.writeFileString(target, `# ${relative}\n`);
    }
  });

it.layer(NodeServices.layer)("WorkspaceFolderConfigs", (it) => {
  it.effect("returns undefined for empty or missing folders", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* makeTempDir;

      assert.isUndefined(yield* discoverFolderConfig(root));
      assert.isUndefined(yield* discoverFolderConfig(path.join(root, "does-not-exist")));
    }),
  );

  it.effect("discovers instruction files, non-empty rule directories, skills, and agents", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeTempDir;

      yield* writeFiles(root, [
        "AGENTS.md",
        "CLAUDE.md",
        "GEMINI.md",
        ".cursorrules",
        ".github/copilot-instructions.md",
        ".cursor/rules/typescript.mdc",
        ".agents/rules/style.txt",
        ".claude/rules/.gitkeep",
        ".claude/rules/.DS_Store",
        ".agents/skills/SKILL.md",
        ".agents/skills/deploy/SKILL.md",
        ".agents/skills/.hidden/SKILL.md",
        ".agents/skills/not-a-skill/README.md",
        ".claude/skills/review/SKILL.md",
        ".claude/agents/reviewer.md",
        ".claude/agents/README.md",
        ".claude/agents/helper.ts",
        ".claude/agents/.secret.md",
        ".codex/agents/planner.toml",
        ".agents/agents/qa/AGENT.md",
        ".cursor/agents/triage/agent.md",
      ]);
      // A directory named like an instruction file or an empty nested rule directory does not count.
      yield* fileSystem.makeDirectory(path.join(root, ".claude", "rules", "nested"), {
        recursive: true,
      });

      const config = yield* discoverFolderConfig(root);

      assert.deepEqual(config, {
        instructions: [
          "AGENTS.md",
          "CLAUDE.md",
          "GEMINI.md",
          ".cursorrules",
          ".github/copilot-instructions.md",
          ".agents/rules/",
          ".cursor/rules/",
        ],
        skills: [
          ".agents/skills/SKILL.md",
          ".agents/skills/deploy/SKILL.md",
          ".claude/skills/review/SKILL.md",
        ],
        agents: [
          ".claude/agents/reviewer.md",
          ".agents/agents/qa/AGENT.md",
          ".cursor/agents/triage/agent.md",
          ".codex/agents/planner.toml",
        ],
      });
    }),
  );

  it.effect(
    "ignores directories masquerading as instruction files and omits empty categories",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeTempDir;

        yield* fileSystem.makeDirectory(path.join(root, "AGENTS.md"), { recursive: true });
        yield* writeFiles(root, [".claude/rules/.hidden.mdc"]);

        assert.deepEqual(yield* discoverFolderConfig(root), {
          instructions: [".claude/rules/"],
        });
      }),
  );

  it.effect(
    "enforces deterministic codepoint ordering, entry caps, and directory scan bounds",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* makeTempDir;

        // 12 skills in .agents/skills (Zeta sorts before alpha in codepoint order) + 10 in .claude/skills -> cap at 16.
        const agentSkillNames = [
          "Zeta",
          "alpha",
          ...Array.from({ length: 10 }, (_, index) => `s${String(index).padStart(2, "0")}`),
        ];
        const claudeSkillNames = Array.from(
          { length: 10 },
          (_, index) => `c${String(index).padStart(2, "0")}`,
        );
        // 12 agents in .claude/agents + 10 in .codex/agents -> cap at 16.
        const claudeAgentNames = [
          "Zeta.md",
          "alpha.MD",
          ...Array.from({ length: 10 }, (_, index) => `a${String(index).padStart(2, "0")}.md`),
        ];
        const codexAgentNames = Array.from(
          { length: 10 },
          (_, index) => `b${String(index).padStart(2, "0")}.TOML`,
        );

        yield* writeFiles(root, [
          ...agentSkillNames.map((name) => `.agents/skills/${name}/SKILL.md`),
          ...claudeSkillNames.map((name) => `.claude/skills/${name}/SKILL.md`),
          ...claudeAgentNames.map((name) => `.claude/agents/${name}`),
          ...codexAgentNames.map((name) => `.codex/agents/${name}`),
        ]);

        // Verify MAX_DIR_ENTRIES (64) stops inspecting a single noisy root after the first 64 sorted entries.
        const noisyRoot = yield* makeTempDir;
        for (let index = 0; index < 64; index += 1) {
          yield* fileSystem.makeDirectory(
            path.join(noisyRoot, ".agents", "skills", `d${String(index).padStart(2, "0")}`),
            { recursive: true },
          );
        }
        yield* writeFiles(noisyRoot, [
          ".agents/skills/d64/SKILL.md",
          ".claude/skills/kept/SKILL.md",
        ]);

        const capped = yield* discoverFolderConfig(root);
        assert.deepEqual(capped, {
          skills: [
            ".agents/skills/Zeta/SKILL.md",
            ".agents/skills/alpha/SKILL.md",
            ...Array.from(
              { length: 10 },
              (_, index) => `.agents/skills/s${String(index).padStart(2, "0")}/SKILL.md`,
            ),
            ".claude/skills/c00/SKILL.md",
            ".claude/skills/c01/SKILL.md",
            ".claude/skills/c02/SKILL.md",
            ".claude/skills/c03/SKILL.md",
          ],
          agents: [
            ".claude/agents/Zeta.md",
            ".claude/agents/a00.md",
            ".claude/agents/a01.md",
            ".claude/agents/a02.md",
            ".claude/agents/a03.md",
            ".claude/agents/a04.md",
            ".claude/agents/a05.md",
            ".claude/agents/a06.md",
            ".claude/agents/a07.md",
            ".claude/agents/a08.md",
            ".claude/agents/a09.md",
            ".claude/agents/alpha.MD",
            ".codex/agents/b00.TOML",
            ".codex/agents/b01.TOML",
            ".codex/agents/b02.TOML",
            ".codex/agents/b03.TOML",
          ],
        });

        assert.deepEqual(yield* discoverFolderConfig(noisyRoot), {
          skills: [".claude/skills/kept/SKILL.md"],
        });
      }),
  );

  it.effect("deduplicates canonical realPaths and rejects paths resolving outside the root", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* makeTempDir;
      const root = path.join(tmp, "repo");
      const outside = path.join(tmp, "outside");

      yield* writeFiles(root, [
        "AGENTS.md",
        "CLAUDE.md",
        "GEMINI.md",
        ".agents/rules/core.mdc",
        ".claude/rules/alias.mdc",
        ".cursor/rules/escape.mdc",
        ".agents/skills/deploy/SKILL.md",
        ".claude/skills/deploy/SKILL.md",
        ".claude/skills/escape/SKILL.md",
        ".claude/agents/reviewer.md",
        ".agents/agents/reviewer.md",
        ".claude/agents/escape.md",
        ".claude/agents/boxed/AGENT.md",
      ]);
      yield* writeFiles(outside, [
        "secret.md",
        "rules/escape.mdc",
        "skill/SKILL.md",
        "agent.md",
        "AGENT.md",
      ]);

      const aliasMap = new Map<string, string>([
        // Within-root aliases should deduplicate in favor of the higher-priority root.
        [path.join(root, "CLAUDE.md"), path.join(root, "AGENTS.md")],
        [path.join(root, ".claude", "rules"), path.join(root, ".agents", "rules")],
        [
          path.join(root, ".claude", "skills", "deploy"),
          path.join(root, ".agents", "skills", "deploy"),
        ],
        [
          path.join(root, ".agents", "agents", "reviewer.md"),
          path.join(root, ".claude", "agents", "reviewer.md"),
        ],
        // Escaping aliases must never be surfaced.
        [path.join(root, "GEMINI.md"), path.join(outside, "secret.md")],
        [
          path.join(root, ".cursor", "rules", "escape.mdc"),
          path.join(outside, "rules", "escape.mdc"),
        ],
        [path.join(root, ".claude", "skills", "escape"), path.join(outside, "skill")],
        [path.join(root, ".claude", "agents", "escape.md"), path.join(outside, "agent.md")],
        [path.join(root, ".claude", "agents", "boxed", "AGENT.md"), path.join(outside, "AGENT.md")],
      ]);

      const aliasedFs = FileSystem.FileSystem.of({
        ...fileSystem,
        realPath: (target) => {
          const mapped = aliasMap.get(path.resolve(target));
          return mapped === undefined ? fileSystem.realPath(target) : fileSystem.realPath(mapped);
        },
      });

      const config = yield* discoverFolderConfig(root).pipe(
        Effect.provideService(FileSystem.FileSystem, aliasedFs),
      );

      assert.deepEqual(config, {
        instructions: ["AGENTS.md", ".agents/rules/"],
        skills: [".agents/skills/deploy/SKILL.md"],
        agents: [".claude/agents/reviewer.md"],
      });
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "deduplicates real OS symlinks and rejects symlinks escaping the folder root",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* makeTempDir;
        const root = path.join(tmp, "repo");
        const outside = path.join(tmp, "outside");

        yield* writeFiles(root, [
          "AGENTS.md",
          ".agents/skills/deploy/SKILL.md",
          ".claude/agents/reviewer.md",
        ]);
        yield* writeFiles(outside, [
          "secret.md",
          "rules/outside.mdc",
          "skill/SKILL.md",
          "outside-agent.md",
        ]);

        // Within-root symlink aliases: must be listed once using the higher-priority path.
        yield* fileSystem.symlink(path.join(root, "AGENTS.md"), path.join(root, "CLAUDE.md"));
        yield* fileSystem.makeDirectory(path.join(root, ".claude", "skills"), { recursive: true });
        yield* fileSystem.symlink(
          path.join(root, ".agents", "skills", "deploy"),
          path.join(root, ".claude", "skills", "deploy"),
        );

        // Escaping symlinks: must be rejected.
        yield* fileSystem.symlink(path.join(outside, "secret.md"), path.join(root, "GEMINI.md"));
        yield* fileSystem.makeDirectory(path.join(root, ".cursor"), { recursive: true });
        yield* fileSystem.symlink(path.join(outside, "rules"), path.join(root, ".cursor", "rules"));
        yield* fileSystem.symlink(
          path.join(outside, "skill"),
          path.join(root, ".claude", "skills", "evil"),
        );
        yield* fileSystem.symlink(
          path.join(outside, "outside-agent.md"),
          path.join(root, ".claude", "agents", "evil.md"),
        );

        assert.deepEqual(yield* discoverFolderConfig(root), {
          instructions: ["AGENTS.md"],
          skills: [".agents/skills/deploy/SKILL.md"],
          agents: [".claude/agents/reviewer.md"],
        });
      }),
  );
});
