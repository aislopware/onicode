import { sourceControlClients } from "@onicode/client-runtime/source-control-clients";
import { type AssetResource, EnvironmentId } from "@onicode/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { PullRequestMarkdown, PullRequestMarkdownContext } from "./PullRequestMarkdown";
import { pullRequestMarkdownExtensions } from "./pullRequestMarkdown.logic";

const requested = vi.hoisted(() => [] as Array<AssetResource | null>);
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (_environmentId, resource) => {
    requested.push(resource);
    return { _tag: "Loading" };
  },
}));

function setup() {
  requested.length = 0;
}

async function renderBody(
  host: string,
  options: {
    lineBreaks?: boolean;
    repository?: string;
    text?: string;
    borrowedCheckout?: boolean;
  } = {},
) {
  const {
    repository = null,
    text = "first line\nsecond line",
    borrowedCheckout = false,
    ...props
  } = options;
  const context = {
    extensions: pullRequestMarkdownExtensions({
      provider: host,
      url: "https://github.com/enterprise/private/pull/7",
      headSha: "abc123",
      borrowedCheckout,
    }),
    lineBreaks: sourceControlClients.get(host).hardLineBreaks ?? false,
    threadRef: null,
    repository,
    borrowedCheckout,
  };
  return render(
    <PullRequestMarkdownContext value={context}>
      <PullRequestMarkdown
        text={text}
        cwd="/repo"
        environmentId={EnvironmentId.make("local")}
        {...props}
      />
    </PullRequestMarkdownContext>,
  );
}

it.each(["github"])("%s breaks a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(1);
});

it.each(["gitlab"])("%s joins a single newline", async (host) => {
  await using screen = await renderBody(host);
  await expect.element(screen.getByText(/first line/)).toBeInTheDocument();
  expect(screen.container.querySelectorAll("p br")).toHaveLength(0);
});

it.each([false, true])(
  "loads the body's host media in the pull request's repository, not the checkout's (borrowed: %s)",
  async (borrowedCheckout) => {
    setup();
    const image = "https://github.com/user-attachments/assets/7195f963-51a9-4331-be74-3e06be760422";
    const video = "https://github.com/user-attachments/assets/2f8c1a90-1b2c-4d5e-8f90-abcdef123456";
    await using screen = await renderBody("github", {
      repository: "enterprise/private",
      text: `![shot](${image})\n\n${video}\n\n[Entry](src/index.ts)`,
      borrowedCheckout,
    });
    await vi.waitFor(() =>
      expect(requested).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            cwd: "/repo",
            url: expect.stringContaining("7195f963"),
            repository: "enterprise/private",
          }),
          expect.objectContaining({
            cwd: "/repo",
            url: expect.stringContaining("2f8c1a90"),
            repository: "enterprise/private",
          }),
        ]),
      ),
    );
    // A borrowed checkout holds another repository's files, so a path opens on the forge instead.
    await expect.element(screen.getByText("Entry")).toBeInTheDocument();
    const fileLink = screen.container.querySelector('a[href="/repo/src/index.ts"]');
    const forgeLink = screen.container.querySelector(
      'a[href="https://github.com/enterprise/private/blob/abc123/src/index.ts"]',
    );
    expect([fileLink !== null, forgeLink !== null]).toEqual([!borrowedCheckout, borrowedCheckout]);
  },
);

it("decodes a media link label's character references as the host does", async () => {
  await using screen = await renderBody("github", {
    text: "[Fix &amp; demo](https://example.com/shot.png)",
  });
  await expect.element(screen.getByRole("img", { name: "Fix & demo" })).toBeInTheDocument();
});
