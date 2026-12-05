import { assert, it } from "@effect/vitest";

import {
  repositoryNotFoundDetail,
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it("keeps clipped repository error details valid Unicode across surrogate boundaries", () => {
  const straddling = `team/${"a".repeat(250)}🚀`;
  const clipped = transportSafeSourceControlErrorValue(straddling);
  assert.strictEqual(clipped, `team/${"a".repeat(250)}`);
  assert.isTrue(clipped.isWellFormed());

  const detail = repositoryNotFoundDetail(straddling);
  assert.isTrue(detail.isWellFormed());
  assert.strictEqual(
    new TextDecoder().decode(new TextEncoder().encode(detail)),
    `Repository team/${"a".repeat(250)} was not found. Check the owner and name and try again.`,
  );

  const exactFit = `team/${"a".repeat(249)}🚀`;
  assert.strictEqual(transportSafeSourceControlErrorValue(exactFit), exactFit);
  assert.strictEqual(transportSafeSourceControlErrorValue(`${exactFit}x`), exactFit);
});

it.each([
  ["git@github.com:Onicode/onicode.git", "Onicode/onicode"],
  ["git@github.com:/Onicode/onicode.git", "Onicode/onicode"],
  ["github.com:Onicode/onicode.git", "Onicode/onicode"],
  ["github.com:/Onicode/onicode.git", "Onicode/onicode"],
  ["gitlab.com:Onicode/platform/onicode", "Onicode/platform/onicode"],
  ["git@forge.example:Team/My Repo.git", "Team/My Repo"],
  ["hg::user@host:Owner/Repo.git", null],
  ["https://github.com/Onicode/onicode.git", "Onicode/onicode"],
  ["https://github.com/Onicode/onicode.git?view=compact", "Onicode/onicode"],
  ["https://github.com/Onicode/onicode.git#section", "Onicode/onicode"],
  ["https://dev.azure.com/Acme/My Project/_git/My Repo", "Acme/My Project/_git/My Repo"],
  ["git@ssh.dev.azure.com:v3/Acme/My Project/My Repo", "v3/Acme/My Project/My Repo"],
  ["ssh://git@git.example.test/Team Repos/My App.git", "Team Repos/My App"],
  ["https://dev azure.com/Acme/Repo", null],
  ["https://dev.azure.com/Acme/My\tProject/_git/My Repo", null],
  ["https://dev.azure.com/Acme/ /My Repo", null],
  ["C:/repos/onicode", null],
  ["file:///tmp/Onicode/onicode.git", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
