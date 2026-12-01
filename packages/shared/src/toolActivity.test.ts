import { describe, expect, it } from "vite-plus/test";

import {
  classifyToolActivity,
  collectToolFilePaths,
  deriveToolActivityPresentation,
  dynamicToolSurface,
  formatSearchToolLabel,
  mergeToolActivityData,
} from "./toolActivity.ts";

describe("toolActivity", () => {
  it("classifies from kind and toolName without sniffing titles", () => {
    expect(classifyToolActivity({ data: { kind: "read" } })).toBe("read");
    expect(classifyToolActivity({ data: { toolName: "Grep" } })).toBe("search");
    expect(classifyToolActivity({ data: { toolName: "Read" } })).toBe("read");
    for (const toolName of ["github.read_file", "mongodb.find", "mcp__github__read_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("other");
    }
    expect(classifyToolActivity({ title: "Find", data: {} })).toBe("other");
  });

  it("classifies Antigravity native tool names without matching MCP-qualified names", () => {
    for (const toolName of ["view_file", "client_view_file"]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("read");
    }
    for (const toolName of [
      "grep_search",
      "find_by_name",
      "list_dir",
      "search_web",
      "read_url_content",
    ]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("search");
    }
    for (const toolName of [
      "edit_file",
      "write_file",
      "write_to_file",
      "replace_file_content",
      "multi_replace_file_content",
    ]) {
      expect(classifyToolActivity({ data: { toolName } })).toBe("file_change");
    }
    expect(classifyToolActivity({ data: { toolName: "run_command" } })).toBe("command");
    expect(classifyToolActivity({ data: { toolName: "mcp__agy__view_file" } })).toBe("other");
  });

  it("extracts Antigravity PascalCase paths and search parameters", () => {
    expect(collectToolFilePaths({ input: { Path: "/repo/README.md" } })).toEqual([
      "/repo/README.md",
    ]);
    expect(collectToolFilePaths({ input: { AbsolutePath: "/repo/a.ts" } })).toEqual(["/repo/a.ts"]);
    expect(collectToolFilePaths({ input: { TargetFile: "/repo/b.ts" } })).toEqual(["/repo/b.ts"]);
    expect(collectToolFilePaths({ input: { DirectoryPath: "/repo/src" } })).toEqual(["/repo/src"]);
    expect(collectToolFilePaths({ input: { SearchPath: "/repo/apps" } })).toEqual(["/repo/apps"]);

    expect(formatSearchToolLabel({ input: { Query: "needle", SearchPath: "/repo/src" } })).toBe(
      "Searched needle in src",
    );
    expect(
      formatSearchToolLabel({ input: { Pattern: "*.test.ts", SearchDirectory: "/repo/apps/web" } }),
    ).toBe("Searched *.test.ts in web");
    expect(
      formatSearchToolLabel({
        input: { Includes: ["*.ts", "*.tsx"], SearchDirectory: "/repo/src" },
      }),
    ).toBe("Searched files *.ts, *.tsx in src");
    expect(formatSearchToolLabel({ input: { DirectoryPath: "/repo/packages/shared" } })).toBe(
      "Searched in shared",
    );
    expect(formatSearchToolLabel({ input: { Url: "https://example.com/docs" } })).toBe(
      "Searched https://example.com/docs",
    );
    expect(
      deriveToolActivityPresentation({
        data: { toolName: "run_command", input: { CommandLine: "vp test" } },
      }),
    ).toEqual({ summary: "Ran command", detail: "vp test" });
  });

  it("classifies Claude search tools ahead of their broad file-read request kind", () => {
    for (const toolName of ["Glob", "Grep", "LS"]) {
      expect(classifyToolActivity({ requestKind: "file-read", data: { toolName } })).toBe("search");
    }
    expect(classifyToolActivity({ requestKind: "file-read", data: { toolName: "Read" } })).toBe(
      "read",
    );
  });

  it("keeps the previous rawInput when a later update is empty and replaces it otherwise", () => {
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: {}, kind: "read" }),
    ).toEqual({
      rawInput: { path: "src/a.ts" },
      kind: "read",
    });
    expect(
      mergeToolActivityData({ rawInput: { path: "src/a.ts" } }, { rawInput: { startLine: 4 } }),
    ).toEqual({ rawInput: { startLine: 4 } });
  });

  it("recognizes computer-use REPL calls before result metadata exists", () => {
    expect(dynamicToolSurface("cua_repl.js", {})).toBe("computer");
    for (const name of ["node_repl.js", "js"]) {
      expect(dynamicToolSurface(name, { code: "await sky.get_app_state(app);" })).toBe("computer");
      expect(dynamicToolSurface(name, { code: "const sky = await import('@oai/sky');" })).toBe(
        "computer",
      );
      expect(dynamicToolSurface(name, { code: "await fs.readFile(path);" })).toBeUndefined();
    }
    expect(dynamicToolSurface("github.js", { code: "await sky.click(app);" })).toBeUndefined();
  });
});
