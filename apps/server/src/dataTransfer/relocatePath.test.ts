import { describe, expect, it } from "vite-plus/test";

import type { ExportManifest } from "./exportFormat.ts";
import { folderName, isScratchProjectFolder, makeRelocatePath } from "./relocatePath.ts";

describe("makeRelocatePath", () => {
  const windowsToMac = makeRelocatePath(
    [
      { from: "C:\\Users\\sam", to: "/Users/sam" },
      { from: "C:\\Users\\sam\\code\\app\\", to: "/Users/sam/work/app" },
    ],
    "win32",
    "darwin",
  );

  it.each([
    ["the longest folder wins", "C:\\Users\\sam\\code\\app\\src", "/Users/sam/work/app/src"],
    ["a folder moves with its parent", "C:\\Users\\sam\\code\\lib", "/Users/sam/code/lib"],
    [
      "Windows paths ignore case and slashes",
      "c:/users/SAM/code/App/a b",
      "/Users/sam/work/app/a b",
    ],
    ["a longer name is another folder", "C:\\Users\\samantha\\code", "C:\\Users\\samantha\\code"],
    ["other text stays", "main", "main"],
    ["nothing stays nothing", "", ""],
  ])("%s", (_rule, from, to) => {
    expect(windowsToMac(from)).toBe(to);
  });

  it("gives a path this computer's separators", () => {
    const toWindows = makeRelocatePath([{ from: "/home/sam", to: "D:\\sam" }], "linux", "win32");
    expect(toWindows("/home/sam/code/app")).toBe("D:\\sam\\code\\app");
    // A backslash is part of the name there, not a separator.
    expect(toWindows("/home/sam\\code")).toBe("/home/sam\\code");
    expect(toWindows("/home/SAM/code")).toBe("/home/SAM/code");
  });

  it("never moves a whole disk", () => {
    expect(makeRelocatePath([{ from: "/", to: "/home/sam" }], "linux", "linux")("/srv/app")).toBe(
      "/srv/app",
    );
    expect(makeRelocatePath([{ from: "C:\\", to: "/x" }], "win32", "linux")("C:\\app")).toBe(
      "C:\\app",
    );
  });
});

it("names a folder from another kind of system", () => {
  expect(folderName("C:\\code\\app\\", "win32")).toBe("app");
  expect(folderName("/srv/a\\b", "linux")).toBe("a\\b");
});

it("recognizes the folder of chats without a project", () => {
  const manifest = {
    baseDirectory: "C:\\Users\\sam\\.zerocode",
    platform: "win32",
  } as ExportManifest;
  expect(isScratchProjectFolder("C:\\Users\\sam\\.zerocode\\scratch", manifest)).toBe(true);
  expect(isScratchProjectFolder("C:\\Users\\sam\\.zerocode\\scratch\\one", manifest)).toBe(false);
  expect(isScratchProjectFolder("C:\\Users\\sam\\scratch", manifest)).toBe(false);
});
