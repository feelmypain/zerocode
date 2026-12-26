import { describe, expect, it } from "vite-plus/test";

import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";

const mimeType = (header: string) => fileHeaderMimeType(new TextEncoder().encode(header));

describe("fileHeaderMimeType", () => {
  it.each(["#!/bin/sh", "#!/bin/dash", "#!/bin/ash", "#!/usr/bin/env ksh93", "#!/bin/mksh -e"])(
    "reads %s as a shell script",
    (shebang) => {
      expect(mimeType(`${shebang}\necho hi\n`)).toBe("text/x-shellscript");
    },
  );

  it("does not take an unknown interpreter for a shell", () => {
    expect(mimeType("#!/usr/bin/env dashboard\n")).toBeUndefined();
  });
});
