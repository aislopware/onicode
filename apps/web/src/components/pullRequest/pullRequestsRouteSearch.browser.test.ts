import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { Route as PullRequestsRoute } from "../../routes/_chat.pull-requests";

function matchedSearch(url: string) {
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  const pullRequests = createRoute({
    getParentRoute: () => chat,
    path: "pull-requests",
    validateSearch: PullRequestsRoute.options.validateSearch,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([pullRequests])]),
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  // useSearch reads matched-route search, which can differ from URL search.
  return router.matchRoutes(router.latestLocation).at(-1)?.search as
    | Record<string, unknown>
    | undefined;
}

describe("pull requests route search", () => {
  it("drops a q the URL parser turned into a number", () => {
    expect(matchedSearch("/pull-requests?q=4089")?.q).toBeUndefined();
    expect(matchedSearch("/pull-requests?q=true")?.q).toBeUndefined();
  });

  it("keeps a q that is text, including quoted digits", () => {
    expect(matchedSearch("/pull-requests?q=fix")?.q).toBe("fix");
    expect(matchedSearch("/pull-requests?q=%224089%22")?.q).toBe("4089");
  });

  it("drops an author or labels the URL parser turned into a number", () => {
    expect(matchedSearch("/pull-requests?author=4089")?.author).toBeUndefined();
    expect(matchedSearch("/pull-requests?labels=4089")?.labels).toBeUndefined();
  });

  it("drops a repository, host or selectedHost the URL parser turned into a non-string", () => {
    expect(matchedSearch("/pull-requests?repository=123")?.repository).toBeUndefined();
    expect(matchedSearch("/pull-requests?repository=null")?.repository).toBeUndefined();
    expect(matchedSearch("/pull-requests?repository=a%2Fb&host=8080&selectedHost=1")).toMatchObject(
      {
        repository: "a/b",
        host: undefined,
        selectedHost: undefined,
      },
    );
  });

  it("keeps the selected repository and host whole, however long", () => {
    const repository = `group/${"subgroup/".repeat(30)}project`;
    const host = `${"a".repeat(220)}.example`;
    const search = matchedSearch(
      `/pull-requests?repository=${encodeURIComponent(repository)}&selectedHost=${host}&number=7`,
    );
    expect(search).toMatchObject({ repository, selectedHost: host, number: 7 });
  });

  it("truncates long text filters without leaving a lone surrogate", () => {
    const boundary = `${"a".repeat(199)}🐛`;
    const encoded = encodeURIComponent(boundary);
    const search = matchedSearch(
      `/pull-requests?q=${encoded}&labels=${encoded}&host=${encoded}&author=${encoded}`,
    );
    const expected = "a".repeat(199);
    expect(search).toMatchObject({
      q: expected,
      labels: [expected],
      host: expected,
      author: expected,
    });
  });
});
