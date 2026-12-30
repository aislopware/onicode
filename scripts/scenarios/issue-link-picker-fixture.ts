/// <reference lib="dom" />
import type { Browser } from "@e2e-dev/web";
import type { IssueDetail, IssueRef } from "@onicode/contracts/issue";

export async function stubIssueDetail(browser: Browser) {
  await browser.addInitScript(() => {
    const send = WebSocket.prototype.send;
    const restore = () => {
      if (WebSocket.prototype.send !== send) WebSocket.prototype.send = send;
    };
    window.addEventListener("oni:restore-issue-detail-stub", restore, { once: true });
    WebSocket.prototype.send = function (data) {
      const request: { _tag: string; id: string; tag: string; payload: IssueRef } | null =
        typeof data === "string" ? JSON.parse(data) : null;
      if (
        request?._tag !== "Request" ||
        request.tag !== "issues.detail" ||
        request.payload?.scope !== "example/demo" ||
        request.payload?.key !== "42"
      )
        return send.call(this, data);
      const reply = (exit: unknown) =>
        this.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({ _tag: "Exit", requestId: request.id, exit }),
          }),
        );
      const { projectId, tracker, scope, key } = request.payload;
      const detail: IssueDetail = {
        projectId,
        tracker,
        scope,
        key,
        host: "github.com",
        displayKey: "#42",
        projectTitle: "demo",
        title: "Publish the release notes",
        body: "Check the release notes.",
        url: "https://github.com/example/demo/issues/42",
        author: null,
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        assignees: [],
        labels: [],
        commentCount: 0,
        writable: false,
        capabilities: {
          create: false,
          edit: false,
          comment: false,
          labels: false,
          assignees: false,
          reactions: false,
          templates: false,
          linkedPullRequests: false,
          events: false,
          search: true,
        },
        viewerPermissions: {
          setState: false,
          comment: false,
          edit: false,
          assignees: false,
          labels: false,
        },
        states: [],
        viewer: null,
        comments: [],
        commentsCursor: null,
        events: [],
        linkedPullRequests: [],
      };
      queueMicrotask(() => reply({ _tag: "Success", value: detail }));
    };
  });
  return async () => {
    await browser
      .evaluate(() => {
        window.dispatchEvent(new Event("oni:restore-issue-detail-stub"));
        return null;
      })
      .catch(() => undefined);
  };
}
