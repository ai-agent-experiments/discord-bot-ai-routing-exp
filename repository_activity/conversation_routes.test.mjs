import assert from "node:assert/strict";
import test from "node:test";
import { projectCatalog, publicForum, routeDiscordReply, routeGitHubComment, routeItem, shouldDeliver } from "./conversation_routes.mjs";

const guild = "1555565744207696038";
const bugs = "1583000000000000001";
const prs = "1583000000000000002";
const discussion = "1583000000000000003";
const engineering = "1583000000000000004";
const since = "2026-12-17T00:00:00Z";
const catalog = [
  { ...projectCatalog[0], guild, since, forums: { bugs, pr: prs, discussion } },
  { ...projectCatalog[1], guild, since, engineering },
];
const repo = { id: catalog[0].repository, full_name: catalog[0].slug, private: false, visibility: "public" };
const labels = [{ name: "bug" }, { name: "discord-sync" }];
const issue = { number: 50, labels };
const comment = { id: 42, body: "Public reply", user: { type: "User", login: "reporter" },
  created_at: since, updated_at: since };
const payload = { action: "created", repository: repo, issue, comment };

test("routes opted-in GitHub conversations by project and type", () => {
  assert.equal(routeGitHubComment(catalog, "issue_comment", payload).forum, bugs);
  assert.equal(routeGitHubComment(catalog, "issue_comment", { ...payload,
    issue: { ...issue, pull_request: {} } }).forum, prs);
  assert.equal(routeItem(catalog, repo, issue, "discussion").forum, discussion);
  assert.equal(routeItem(catalog, { ...repo, id: catalog[1].repository, full_name: catalog[1].slug },
    issue, "issue").forum, engineering);
  const split = [{ ...catalog[0], label: "desktop" }, { ...catalog[0], key: "cli", label: "cli" }];
  assert.equal(routeItem(split, repo, issue, "issue"), undefined);
  assert.equal(routeItem(split, repo, { ...issue, labels: [...labels, { name: "cli" }] }, "issue").project, "cli");
});

test("skips non-bugs, other repos, private inputs, old comments, and reply echoes", () => {
  for (const candidate of [
    { ...payload, repository: { ...repo, private: true } },
    { ...payload, repository: { ...repo, full_name: "another-org/ModSync.rs" } },
    { ...payload, issue: { ...issue, number: 40 } },
    { ...payload, issue: { ...issue, labels: [{ name: "discord-sync" }] } },
    { ...payload, issue: { ...issue, labels: [{ name: "bug" }] } },
    { ...payload, comment: { ...comment, created_at: "2026-12-16T00:00:00Z" } },
    { ...payload, comment: { ...comment, body: "<!-- kolto-relay:discord:1 -->" } },
    { ...payload, comment: { ...comment, performed_via_github_app: {} } },
  ]) assert.equal(routeGitHubComment(catalog, "issue_comment", candidate), undefined);
  assert.equal(routeGitHubComment(projectCatalog, "issue_comment", payload), undefined);
});

test("normalizes only explicit Discord member replies and rejects stale writes", () => {
  const thread = { id: "1583000000000000005", guild_id: guild, parent_id: bugs, type: 11 };
  const mapping = { ...routeItem(catalog, repo, issue, "issue"), thread: thread.id };
  const request = { id: "1583000000000000006", thread, user: {
    id: "1583000000000000007", bot: false, display_name: "Original Member",
  }, text: "Please check @maintainer" };
  const reply = routeDiscordReply(mapping, request);
  assert.match(reply.commentBody, /Original Member.*discord.com/);
  assert.doesNotMatch(reply.commentBody, /@maintainer/);
  assert.equal(routeDiscordReply(mapping, { ...request, thread: { ...thread, parent_id: prs } }), undefined);
  assert.equal(routeDiscordReply(mapping, { ...request, user: { ...request.user, bot: true } }), undefined);
  assert.equal(routeDiscordReply(mapping, { ...request, webhook: true }), undefined);
  assert.equal(shouldDeliver({ revision: 12 }, { revision: 12, operation: "upsert" }), false);
  assert.equal(shouldDeliver({ revision: 12 }, { revision: 13, operation: "upsert" }), true);
  assert.equal(shouldDeliver({ revision: 12 }, { revision: 12, operation: "delete" }), true);
  assert.equal(shouldDeliver({ revision: 12, deleted: 1 }, { revision: 13, operation: "upsert" }), false);
});

test("blocks configured forums that ordinary server members cannot see", () => {
  const route = { forum: bugs, guild };
  const channel = { type: 15, id: bugs, guild_id: guild };
  const everyone = { id: guild, permissions: "1024" };
  assert.equal(publicForum(route, channel, everyone), true);
  assert.equal(publicForum(route, channel, { id: guild, permissions: "0" }), false);
  assert.equal(publicForum(route, { ...channel, permission_overwrites: [
    { id: guild, type: 0, allow: "0", deny: "1024" },
  ] }, everyone), false);
  assert.equal(publicForum(route, { ...channel, guild_id: "elsewhere" }, everyone), false);
});
