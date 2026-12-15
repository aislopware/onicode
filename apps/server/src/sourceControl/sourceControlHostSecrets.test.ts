import { assert, it } from "@effect/vitest";

import {
  SOURCE_CONTROL_HOST_SECRET_FIELDS,
  readSecretFieldValues,
  sourceControlHostSecretName,
  writeSecretFieldValues,
} from "./sourceControlHostSecrets.ts";

it("generates stable store entry names with and without a server host", () => {
  const withoutHost = sourceControlHostSecretName({
    kind: "bitbucket",
    field: "accessToken",
    serverHost: null,
  });
  const withHost = sourceControlHostSecretName({
    kind: "github",
    field: "tokens",
    serverHost: "  GHE.Acme.Test ",
  });
  assert.strictEqual(withoutHost, "source-control-Yml0YnVja2V0-YWNjZXNzVG9rZW4");
  assert.strictEqual(withHost, "source-control-Z2l0aHVi-dG9rZW5z-Z2hlLmFjbWUudGVzdA");
});

it("reads and writes scalar and per-host secret field values", () => {
  assert.deepEqual(readSecretFieldValues("token-1"), [[null, "token-1"]]);
  assert.deepEqual(
    readSecretFieldValues({ "GitHub.com": "ghp_1", "ghe.acme.test": "ghp_2", ignored: 42 }),
    [
      ["github.com", "ghp_1"],
      ["ghe.acme.test", "ghp_2"],
    ],
  );
  assert.strictEqual(writeSecretFieldValues("old", [[null, "new"]]), "new");
  assert.deepEqual(
    writeSecretFieldValues({}, [
      ["github.com", "ghp_1"],
      ["ghe.acme.test", "ghp_2"],
    ]),
    { "github.com": "ghp_1", "ghe.acme.test": "ghp_2" },
  );
  assert.isTrue(SOURCE_CONTROL_HOST_SECRET_FIELDS.size > 0);
});
