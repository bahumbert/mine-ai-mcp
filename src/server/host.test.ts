import assert from "node:assert/strict";
import test from "node:test";
import { FREEZE_PIPE_FD } from "../diagnostics/freeze-record.js";
import { parseHostOptions } from "./config.js";
import { runtimeBootstrap } from "./host.js";

const source = { kind: "unavailable", reason: "test fixture" } as const;
const configuration = parseHostOptions([]);

test("the runtime's bootstrap names the freeze pipe's descriptor, or none when the supervisor gives no pipe", () => {
  const withPipe = runtimeBootstrap({ source, configuration, freezeDirectory: "/incidents", freezePipe: true, embedded: false });
  assert.equal(withPipe.freezePipeFd, FREEZE_PIPE_FD);
  const withoutPipe = runtimeBootstrap({ source, configuration, freezeDirectory: "/incidents", freezePipe: false, embedded: false });
  assert.equal(withoutPipe.freezePipeFd, null);
  assert.equal(withoutPipe.freezeDirectory, "/incidents", "the freeze file still goes to the incident directory");
});
