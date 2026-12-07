import { assert, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { MemoryToolkit } from "./tools.ts";

const { oni_memory_read: read, oni_memory_save: save } = MemoryToolkit.tools;
const decodeReadResult = Schema.decodeUnknownExit(read.successSchema);
const decodeReadInput = Schema.decodeUnknownExit(read.parametersSchema);
const decodeSaveResult = Schema.decodeUnknownExit(save.successSchema);

it("a note's scope in a memory result is one the memory inputs take back", () => {
  const note = {
    name: "db-tests",
    type: "feedback",
    title: "Real database in tests",
    description: "Tests run against the test database, not mocks",
    writer: "claude",
    body: "",
  };
  const readResult = (scope: string) =>
    decodeReadResult({ notes: [{ ...note, scope }], missing: [] });
  assert.isTrue(Exit.isFailure(readResult("repo:github.com/acme/app")));
  for (const scope of ["project", "global"]) {
    assert.isTrue(Exit.isSuccess(readResult(scope)));
    assert.isTrue(Exit.isSuccess(decodeReadInput({ names: ["db-tests"], scope })));
  }
  const saved = { scope: "repo:github.com/acme/app", name: "db-tests", created: true };
  assert.isTrue(Exit.isFailure(decodeSaveResult(saved)));
});
