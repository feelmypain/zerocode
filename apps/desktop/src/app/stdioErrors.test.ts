// @effect-diagnostics-next-line nodeBuiltinImport:off - The test needs a real file descriptor.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import { assert, it } from "vite-plus/test";

import { handleStdioError } from "./stdioErrors.ts";

const errorWithCode = (code: string, errno?: number) =>
  Object.assign(new Error(code), { code, errno });
const EDQUOT_ERRNO = NodeOS.constants.errno.EDQUOT;
const REVOKED_FD = -1;

const withRegularFile = (use: (fd: number) => void) => {
  const fd = NodeFS.openSync(NodeURL.fileURLToPath(import.meta.url), "r");
  try {
    use(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
};

it.each(["EPIPE", "ENOSPC"])("ignores %s on console output", (code) => {
  assert.doesNotThrow(() => handleStdioError(errorWithCode(code), REVOKED_FD));
});

it("ignores EIO once the launch terminal is gone, but not from a log file", () => {
  assert.doesNotThrow(() => handleStdioError(errorWithCode("EIO"), REVOKED_FD));
  withRegularFile((fd) => {
    assert.throws(() => handleStdioError(errorWithCode("EIO"), fd), "EIO");
  });
});

// Node reports EDQUOT as UNKNOWN because libuv has no name for it.
it.skipIf(EDQUOT_ERRNO === undefined)("ignores EDQUOT on console output", () => {
  assert.doesNotThrow(() =>
    handleStdioError(errorWithCode("UNKNOWN", -(EDQUOT_ERRNO ?? 0)), REVOKED_FD),
  );
});

it("rethrows other console output errors", () => {
  assert.throws(() => handleStdioError(errorWithCode("EACCES"), REVOKED_FD), "EACCES");
  assert.throws(() => handleStdioError(errorWithCode("UNKNOWN", -5), REVOKED_FD), "UNKNOWN");
});
