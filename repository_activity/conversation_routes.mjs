// Route by immutable repository ID. A project label is required when a repo hosts several projects.
const snowflake = value => typeof value === "string" && /^\d{17,20}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const names = item => new Set(Array.isArray(item.labels) ? item.labels.map(label => label?.name) : []);
const writes = new Map([["created", "upsert"], ["edited", "upsert"], ["deleted", "delete"]]);

export const projectCatalog = Object.freeze([
  {
    key: "modsync", type: "project", repository: 1486314273,
    slug: "kolto-labs/ModSync.rs", roadmap: 40,
    // This thread is the public roadmap, not a bug, PR or discussion forum.
    roadmapThread: "1582955693722439882",
  },
  { key: "bioware-formats", type: "infrastructure", repository: 1360813901,
    slug: "kolto-labs/bioware-formats", dependents: ["modsync"] },
]);

export function routeItem(catalog, repository, item, kind) {
  if (repository?.private !== false || repository.visibility !== "public" || !positive(item?.number)) return;
  const candidates = catalog.filter(entry => entry.repository === repository.id &&
    entry.slug.toLowerCase() === repository.full_name?.toLowerCase());
  const labels = names(item);
  const routes = candidates.filter(entry => entry.label ? labels.has(entry.label) : candidates.length === 1);
  if (routes.length !== 1) return;
  const project = routes[0];
  // Roadmaps stay with the existing attachment relay.
  if (kind === "issue" && (item.number === project.roadmap || !labels.has("bug"))) return;
  const forum = kind === "issue" ? "bugs" : kind;
  const destination = project.type === "infrastructure" ? project.engineering : project.forums?.[forum];
  if (!snowflake(destination) || !snowflake(project.guild) || !Number.isFinite(Date.parse(project.since))) return;
  return {
    key: `${repository.id}:${kind}:${item.number}`,
    project: project.key, repository: repository.id, slug: project.slug,
    kind, number: item.number, guild: project.guild, forum: destination, since: project.since,
  };
}

export function routeGitHubComment(catalog, event, payload) {
  const issue = payload.issue;
  const sources = {
    issue_comment: [issue, issue?.pull_request ? "pr" : "issue", "conversation"],
    pull_request_review_comment: [payload.pull_request, "pr", "review"],
    discussion_comment: [payload.discussion, "discussion", "discussion"],
  };
  const source = Object.hasOwn(sources, event) ? sources[event] : undefined;
  const operation = writes.get(payload.action);
  const comment = payload.comment;
  if (!source || !operation || !positive(comment?.id) || comment.user?.type !== "User" ||
      !/^[a-z\d][a-z\d-]{0,38}$/i.test(comment.user.login ?? "") ||
      comment.performed_via_github_app || typeof comment.body !== "string" ||
      /<!--\s*kolto-relay:/i.test(comment.body)) return;
  const [item, kind, surface] = source;
  if (!names(item ?? {}).has("discord-sync")) return;
  const route = routeItem(catalog, payload.repository, item, kind);
  const edited = Date.parse(comment.updated_at ?? comment.created_at);
  if (!route || !Number.isFinite(edited) || !(Date.parse(comment.created_at) >= Date.parse(route.since))) return;
  return { ...route, eventKey: `${route.key}:${surface}:${comment.id}`,
    operation, revision: edited, author: comment.user.login, comment: comment.id, surface };
}

// Use only on explicit, user-authored commands read from Discord's API or Gateway.
// The caller must separately revalidate the forum, thread and GitHub target before a write.
export function routeDiscordReply(mapping, requested) {
  const thread = requested.thread;
  const user = requested.user;
  const text = requested.text?.trim();
  if (!mapping || !thread || thread.type !== 11 || thread.id !== mapping.thread ||
      thread.guild_id !== mapping.guild || thread.parent_id !== mapping.forum ||
      !snowflake(requested.id) || !snowflake(user?.id) ||
      user.bot !== false || requested.webhook || requested.system ||
      !text || text.length > 4000 || /<!--\s*kolto-relay:/i.test(text)) return;
  const name = (user.display_name || user.username || "Discord member")
    .replace(/[\r\n<>@\\\x60]/g, "").trim().slice(0, 80) || "Discord member";
  const body = text.replace(/@/g, "＠");
  const source = `https://discord.com/channels/${mapping.guild}/${thread.id}/${requested.id}`;
  return { ...mapping, idempotencyKey: `discord:${requested.id}`,
    commentBody: `From **${name.replace(/([*_~|\[\]])/g, "\\$1")}** on Discord ([original message](${source})).\n\n${body}\n\n<!-- kolto-relay:discord:${requested.id} -->` };
}

// Used before transport writes, and with the same scoped key for retries.
// Deletes are terminal because source comment IDs are never reused.
export function shouldDeliver(previous, next) {
  if (!previous) return true;
  if (previous.deleted) return false;
  if (next.operation === "delete") return true;
  return next.revision > previous.revision;
}

export function publicForum(route, channel, everyone) {
  if (channel?.type !== 15 || channel.id !== route.forum || channel.guild_id !== route.guild ||
      everyone?.id !== route.guild) return false;
  const view = 1n << 10n;
  const override = channel.permission_overwrites?.find(rule => rule.id === route.guild && rule.type === 0);
  try {
    const mask = (BigInt(everyone.permissions) & ~BigInt(override?.deny ?? "0")) | BigInt(override?.allow ?? "0");
    return (mask & view) === view;
  } catch { return false; }
}
