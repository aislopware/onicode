import { assert, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { MemoryToolkit } from "./tools.ts";

const {
  oni_memory_read: read,
  oni_memory_save: save,
  oni_memory_update: update,
  oni_memory_delete: remove,
} = MemoryToolkit.tools;
const decodeReadResult = Schema.decodeUnknownExit(read.successSchema);
const decodeReadInput = Schema.decodeUnknownExit(read.parametersSchema);
const decodeSaveResult = Schema.decodeUnknownExit(save.successSchema);
const decodeUpdateInput = Schema.decodeUnknownExit(update.parametersSchema);
const decodeDeleteInput = Schema.decodeUnknownExit(remove.parametersSchema);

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

it("a name copied from the index link (`name.md`) reaches the note as its bare name", () => {
  const names = decodeReadInput({ names: ["checks.md", "ci"] });
  assert.deepStrictEqual(Exit.isSuccess(names) ? names.value.names : undefined, ["checks", "ci"]);
  const updated = decodeUpdateInput({ name: "checks.md" });
  assert.strictEqual(Exit.isSuccess(updated) ? updated.value.name : undefined, "checks");
  const deleted = decodeDeleteInput({ name: "checks.md" });
  assert.strictEqual(Exit.isSuccess(deleted) ? deleted.value.name : undefined, "checks");
  assert.isTrue(Exit.isFailure(decodeReadInput({ names: ["Not A Name.md"] })));
  assert.isTrue(Exit.isFailure(decodeDeleteInput({ name: "a".repeat(65) })));
  // The schema agents read carries the name's shape, not only the decoder.
  const schema = Tool.getJsonSchema(update) as {
    readonly properties: Readonly<Record<string, { readonly pattern?: string }>>;
  };
  assert.isTrue(new RegExp(schema.properties.name?.pattern ?? "").test("checks.md"));
  assert.isFalse(new RegExp(schema.properties.name?.pattern ?? "^$").test("Not A Name"));
});
