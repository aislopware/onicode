import { expect, it, vi } from "vite-plus/test";

import { testLocale } from "../../../test/locale";
import { render } from "../../../test/render";
import { I18nProvider } from "~/i18n/I18nProvider";
import { PullRequestBaseBranch } from "./PullRequestBaseBranch";

it("groups the commits-behind count in the app language, not the browser's", async () => {
  // The browser runs en-US, which groups 1,234; German groups 1.234.
  using _locale = await testLocale("de");
  await using screen = await render(
    <I18nProvider>
      <PullRequestBaseBranch
        baseBranch="main"
        freshness={{ behindBy: 1234, methods: [] }}
        stacked={false}
        pending={false}
        onUpdate={() => {}}
      />
    </I18nProvider>,
    { locale: false },
  );
  await vi.waitFor(() =>
    expect(screen.container.querySelector("button")?.getAttribute("aria-label")).toContain("1.234"),
  );
});
