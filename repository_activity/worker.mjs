import { discordReplyRequest } from "./discord_reply.mjs";
import { projectCatalog, publicForum, routeDiscordReply, routeGitHubComment, routeItem, shouldDeliver } from "./conversation_routes.mjs";

const encoder = new TextEncoder();
const success = () => new Response(null, { status: 204 });
const completedDeliveryLifetime = 7 * 24 * 60 * 60 * 1000;
const maximumPayloadSize = 25 * 1024 * 1024;
const hour = 60 * 60 * 1000;
const bridgePrefix = "conversation:";
function gitHubRetry(response, message) {
  const error = new Error(`${message} returned HTTP ${response.status}`);
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  const retryAfter = response.headers.get("retry-after");
  if (response.status === 429 || (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || retryAfter))) {
    const retrySeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 0;
    const resetDelay = response.headers.get("x-ratelimit-remaining") === "0" && reset > 0
      ? reset * 1000 - Date.now() : 0;
    error.retryDelay = Math.min(2 * hour, Math.max(30000, resetDelay + 5000, retrySeconds * 1000));
    error.message += ` (rate limited, retry in ${Math.ceil(error.retryDelay / 1000)}s)`;
  }
  return error;
}

function conversationCatalog(env) {
  const destinations = JSON.parse(env.CONVERSATION_DESTINATIONS ?? "{}");
  return projectCatalog.map(project => {
    const target = destinations[project.key];
    return { ...project, guild: target?.guild, forums: target?.forums, engineering: target?.engineering, since: target?.since };
  });
}
const privateCooldown = 48 * hour;
const workshop = { repository: 0, name: "Workshop notes" };

const projects = new Map([
  ["kotor-mcp", { icon: "🧰", title: "KotOR MCP", topic: "Modding tools", color: 0x3BAA96 }],
  ["bioware-formats", { icon: "🧩", title: "BioWare Formats", topic: "Game file libraries", color: 0x8066CC }],
  ["modsync.rs", { icon: "📥", title: "ModSync", topic: "Mod installation", color: 0x4789D6 }],
]);

function projectHeading(name) {
  const project = projects.get(name.toLowerCase()) ??
    { icon: "📦", title: name, color: 0x5575B7 };
  const heading = `${project.icon} ${project.title}`;
  const threadName = (project.topic ? `${heading} · ${project.topic}` : heading).slice(0, 100);
  return { heading, threadName, color: project.color };
}

function publicPresentation(name, content, stars) {
  const { heading, threadName, color } = projectHeading(name);
  const link = content.match(/\n\nSee the change · <(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+))>$/);
  if (!link) return { threadName, message: { content } };
  const embed = {
    title: `${heading} · PR #${link[2]} merged`,
    url: link[1],
    description: content.slice(0, link.index),
    color,
  };
  if (Number.isSafeInteger(stars) && stars > 0) {
    embed.footer = { text: `⭐ ${stars.toLocaleString("en-US")} GitHub ${stars === 1 ? "star" : "stars"}` };
  }
  return { threadName, message: { embeds: [embed] } };
}

const workshopClues = {
  "discord-hint-fewer-steps": "Think of a game you’ve put off returning to because setup takes an evening. What would you try first if getting back in took just a few minutes?",
  "discord-hint-mix-and-match": "Some of the best ideas for a mod start with two things that were never meant to go together. We’re exploring what would make those combinations easier to try.",
  "discord-hint-closer-look": "There’s a difference between seeing what a game does and being able to follow how it got there. We’re exploring what that second view could make possible for modders.",
};

const privateActivity = "Behind the scenes, another piece of the workshop is taking shape. We’ll share what it makes possible when there’s something ready to show.";

async function verifiedSignature(secret, signature, body) {
  if (!/^sha256=[0-9a-f]{64}$/.test(signature ?? "")) return false;
  const digest = Uint8Array.from(signature.slice(7).match(/../g), byte => parseInt(byte, 16));
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, digest, body);
}

function impactNote(body) {
  if (typeof body !== "string") return;
  const section = body.match(/^#{2,3}[ \t]+Discord update[ \t]*\r?\n+([\s\S]+?)(?=\r?\n[ \t]*\r?\n|\r?\n#{1,6} |$)/im)?.[1];
  const note = section?.replace(/\s+/g, " ").trim();
  if (!note || note.length < 45 || note.length > 550 ||
      /https?:|www\.|discord\.gg|[<>@`]|\[[^\]]+\]\(/i.test(note)) return;
  return note.replace(/([\\*_~|])/g, "\\$1");
}

function publicTitle(title) {
  if (typeof title !== "string") return;
  const text = title.replace(/\s+/g, " ").trim();
  if (!text || text.length > 200 || /https?:|www\.|discord\.gg|[<>@`]/i.test(text)) return;
  return text.replace(/([\\*_~|\[\]])/g, "\\$1");
}

function eventUpdate(body, event, org) {
  const repo = body.repository;
  if (event === "issues") {
    const issue = body.issue;
    const label = body.action === "edited"
      ? issue?.labels?.find(label => label.name === "roadmap-announce")?.name
      : body.label?.name;
    if (repo?.owner?.login?.toLowerCase() !== org || repo.private !== false ||
        repo.visibility !== "public" || !Number.isSafeInteger(repo.id) || repo.id < 1 ||
        !/^[\w-][\w.-]{0,99}$/.test(repo.name ?? "") ||
        (body.action !== "labeled" && !(body.action === "edited" && label === "roadmap-announce")) || issue?.state !== "open" || issue.pull_request ||
        !Number.isSafeInteger(issue.number) || issue.number < 1 ||
        (label !== "roadmap-request" && label !== "roadmap-announce")) return;
    const message = label === "roadmap-request"
      ? "A roadmap is requested before implementation begins."
      : "The project roadmap is available.";
    const expectedRevision = Date.parse(issue.updated_at);
    return {
      repository: repo.id,
      name: repo.name,
      key: label === "roadmap-request" ? `roadmap:${repo.id}:${issue.number}:${label}` : undefined,
      content: `${message} <https://github.com/${org}/${repo.name}/issues/${issue.number}>` +
        (label === "roadmap-announce" && Number.isFinite(expectedRevision) ? `\nrevision:${expectedRevision}` : ""),
    };
  }

  const pullRequest = body.pull_request;
  if (repo?.owner?.login?.toLowerCase() !== org || event !== "pull_request" ||
      body.action !== "closed" || pullRequest?.merged !== true) return;

  if (repo.private === true && repo.visibility === "private") {
    const clues = (Array.isArray(pullRequest.labels) ? pullRequest.labels : [])
      .filter(label => Object.hasOwn(workshopClues, label?.name));
    const content = clues.length === 1 ? workshopClues[clues[0].name] : privateActivity;
    return { ...workshop, content };
  }

  if (repo.private !== false || repo.visibility !== "public" ||
      !Number.isSafeInteger(repo.id) || repo.id < 1 || !/^[\w.-]{1,100}$/.test(repo.name ?? "") ||
      /^\.{1,2}$/.test(repo.name) || !Number.isSafeInteger(body.number) || body.number < 1) return;

  const title = publicTitle(pullRequest.title);
  const note = impactNote(pullRequest.body) ?? (title
    ? `A new change landed in ${repo.name}: “${title}”.`
    : `A new change landed in ${repo.name}. Follow the link to see what it makes possible.`);
  return {
    repository: repo.id,
    name: repo.name,
    content: `${note}\n\nSee the change · <https://github.com/${org}/${repo.name}/pull/${body.number}>`,
  };
}

export default {
  async scheduled(_controller, env) {
    if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_ACTIVITY_FORUM) return;
    const response = await env.FEED.getByName("kolto-labs").fetch("https://repository.internal/titles", {
      method: "POST",
    });
    if (!response.ok) throw new Error("Repository thread title reconciliation failed");
  },

  async fetch(request, env, context) {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/discord/interactions") return discordReplyRequest(request, env, context);
    if (request.method === "GET" && path === "/") return new Response("Kolto Labs GitHub relay");
    if (request.method !== "POST" || path !== "/github") return new Response(null, { status: 404 });
    if (!env.GITHUB_WEBHOOK_SECRET) {
      return new Response(null, { status: 503 });
    }
    if (Number(request.headers.get("content-length")) > maximumPayloadSize) {
      return new Response(null, { status: 413 });
    }
    const body = await request.arrayBuffer();
    if (body.byteLength > maximumPayloadSize) return new Response(null, { status: 413 });
    if (!await verifiedSignature(env.GITHUB_WEBHOOK_SECRET, request.headers.get("x-hub-signature-256"), body)) {
      return new Response(null, { status: 401 });
    }
    const event = request.headers.get("x-github-event");
    if (event === "ping") return success();
    const delivery = request.headers.get("x-github-delivery");
    if (!/^[0-9a-f-]{36}$/i.test(delivery ?? "")) return new Response(null, { status: 400 });
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!payload || typeof payload !== "object") return new Response(null, { status: 400 });
    const comment = env.CONVERSATION_DESTINATIONS && env.DISCORD_BOT_TOKEN
      ? routeGitHubComment(conversationCatalog(env), event, payload) : undefined;
    const update = comment ? {
      repository: comment.repository,
      name: comment.slug.split("/")[1],
      content: bridgePrefix + JSON.stringify(comment),
    } : eventUpdate(payload, event, env.GITHUB_ORG);
    if (!update) return success();
    if (!comment && !env.DISCORD_WEBHOOK_URL) return new Response(null, { status: 503 });
    return env.FEED.getByName("kolto-labs").fetch("https://repository.internal/", {
      method: "POST",
      body: JSON.stringify({ ...update, delivery: update.key ?? delivery }),
    });
  },
};

export class ActivityFeed {
  pending = Promise.resolve();

  constructor(state, env) {
    this.storage = state.storage;
    this.webhook = env.DISCORD_WEBHOOK_URL;
    this.org = env.GITHUB_ORG;
    this.botToken = env.DISCORD_BOT_TOKEN;
    this.githubBridgeToken = env.GITHUB_BRIDGE_TOKEN;
    this.forum = env.DISCORD_ACTIVITY_FORUM;
    this.catalog = conversationCatalog(env);
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS threads (repository INTEGER PRIMARY KEY, id TEXT NOT NULL)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS conversation_threads (
      key TEXT PRIMARY KEY, forum TEXT NOT NULL, thread TEXT NOT NULL UNIQUE)`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS discord_replies (key TEXT PRIMARY KEY, url TEXT)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS conversation_comments (
      key TEXT PRIMARY KEY, message TEXT, revision INTEGER NOT NULL, deleted INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS roadmap_messages (
      repository INTEGER NOT NULL, issue INTEGER NOT NULL, channel TEXT NOT NULL,
      message TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(repository, issue))`);
    this.sql.exec("CREATE TABLE IF NOT EXISTS cadence (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), sent_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS pending_clue (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), delivery TEXT NOT NULL, content TEXT NOT NULL, ready_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS posted_clues (content TEXT PRIMARY KEY)");
    this.storage.transactionSync(() => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS public_queue (delivery TEXT PRIMARY KEY, repository INTEGER NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, first_at INTEGER NOT NULL, ready_at INTEGER NOT NULL)");
      if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'pending_public' AND type = 'table'").toArray().length) {
        this.sql.exec(`INSERT OR IGNORE INTO public_queue
          SELECT delivery, repository, name, content, first_at, ready_at FROM pending_public`);
        this.sql.exec("DROP TABLE pending_public");
      }
    });
  }

  async fetch(request) {
    if (request.method === "POST" && new URL(request.url).pathname === "/titles") {
      const result = await this.reconcileTitles();
      return Response.json(result, { status: result.failed ? 502 : 200 });
    }
    const update = await request.json();
    if (request.method === "POST" && new URL(request.url).pathname === "/discord-reply") {
      return this.serialize(() => this.sendDiscordReply(update));
    }
    try {
      return await this.serialize(() => this.accept(update));
    } catch (error) {
      const detail = error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[redacted]").slice(0, 180) : "unknown";
      console.error("Discord delivery exception:", error instanceof Error ? error.name : "unknown", detail);
      return new Response("Discord delivery failed", { status: 502 });
    }
  }

  serialize(action) {
    const current = this.pending.then(action);
    this.pending = current.catch(() => {});
    return current;
  }

  nextPrivatePostTime() {
    const lastPost = this.sql.exec("SELECT sent_at FROM cadence WHERE singleton = 1").toArray()[0]?.sent_at;
    return lastPost === undefined ? 0 : lastPost + privateCooldown;
  }

  async schedule() {
    const { next } = this.sql.exec("SELECT min(ready_at) AS next FROM public_queue").toArray()[0];
    const clue = this.sql.exec("SELECT ready_at FROM pending_clue WHERE singleton = 1").toArray()[0];
    const privateReady = clue ? Math.max(clue.ready_at, this.nextPrivatePostTime()) : Infinity;
    const ready = Math.min(next ?? Infinity, privateReady);
    if (Number.isFinite(ready)) {
      await this.storage.setAlarm(Math.max(Date.now() + 1000, ready));
    }
  }

  async accept(update) {
    const { delivery, repository, name, content } = update;
    const now = Date.now();
    if (this.sql.exec("SELECT 1 FROM deliveries WHERE id = ?", delivery).toArray().length) {
      await this.schedule();
      return success();
    }

    if (repository === workshop.repository) {
      const pending = this.sql.exec("SELECT 1 FROM pending_clue WHERE singleton = 1").toArray().length;
      const alreadyPosted = content !== privateActivity &&
        this.sql.exec("SELECT 1 FROM posted_clues WHERE content = ?", content).toArray().length;
      this.storage.transactionSync(() => {
        if (!pending && !alreadyPosted) {
          const delay = (12 + crypto.getRandomValues(new Uint8Array(1))[0] / 255 * 24) * hour;
          this.sql.exec("INSERT INTO pending_clue VALUES (1, ?, ?, ?)", delivery, content, Math.round(now + delay));
        }
        this.recordDelivery(delivery, now);
      });
      await this.schedule();
      return pending || alreadyPosted ? success() : new Response(null, { status: 202 });
    }

    this.storage.transactionSync(() => {
      const ready = content.startsWith("The project roadmap is available.") ? now + 5000 : now;
      this.sql.exec("INSERT OR IGNORE INTO public_queue VALUES (?, ?, ?, ?, ?, ?)",
        delivery, repository, name, content, now, ready);
      this.recordDelivery(delivery, now);
    });
    await this.schedule();
    return new Response(null, { status: 202 });
  }

  async publicRepository(update) {
    const path = update.name ? `repos/${this.org}/${update.name}` : `repositories/${update.repository}`;
    const response = await fetch(`https://api.github.com/${path}`, {
      headers: { "accept": "application/vnd.github+json", "user-agent": "Kolto Labs activity relay" },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if ([301, 302, 404, 410, 451].includes(response.status)) return null;
    if (!response.ok) throw gitHubRetry(response, "Public visibility check");
    const repository = await response.json();
    return repository.id === update.repository && repository.private === false &&
      repository.visibility === "public" && repository.owner?.login?.toLowerCase() === this.org &&
      /^[\w.-]{1,100}$/.test(repository.name ?? update.name ?? "") ? repository : null;
  }

  async reconcileTitles() {
    const result = { renamed: 0, skipped: 0, failed: 0 };
    if (!this.botToken || !/^\d+$/.test(this.forum ?? "")) return result;
    const threads = this.sql.exec("SELECT repository, id FROM threads WHERE repository > 0").toArray();
    for (const { repository, id } of threads) {
      try {
        const project = await this.publicRepository({ repository });
        if (!project?.name || !/^\d+$/.test(id)) {
          result.skipped++;
          continue;
        }
        const title = projectHeading(project.name).threadName;
        const url = `https://discord.com/api/v10/channels/${id}`;
        const send = options => fetch(url, {
          ...options,
          headers: { authorization: `Bot ${this.botToken}`, "content-type": "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        const response = await send({ method: "GET" });
        if (!response.ok) throw new Error(`Discord read returned HTTP ${response.status}`);
        const thread = await response.json();
        if (thread.id !== id || thread.parent_id !== this.forum || thread.type !== 11 || thread.name === title) {
          result.skipped++;
          continue;
        }
        const updated = await send({ method: "PATCH", body: JSON.stringify({ name: title }) });
        if (!updated.ok) throw new Error(`Discord rename returned HTTP ${updated.status}`);
        result.renamed++;
      } catch {
        result.failed++;
        console.warn("Repository thread title reconciliation failed");
      }
    }
    return result;
  }

  alarm() {
    return this.serialize(async () => {
      const now = Date.now();
      const clue = now >= this.nextPrivatePostTime() &&
        this.sql.exec("SELECT * FROM pending_clue WHERE ready_at <= ?", now).toArray()[0];
      const entry = clue ? { ...workshop, ...clue } : this.sql.exec(
        "SELECT * FROM public_queue WHERE ready_at <= ? ORDER BY first_at, rowid LIMIT 1", now,
      ).toArray()[0];

      if (entry) {
        try {
          const metadata = clue ? null : await this.publicRepository(entry);
          if (!clue && !metadata) {
            this.sql.exec("DELETE FROM public_queue WHERE delivery = ?", entry.delivery);
          } else if (!(await this.publishUpdate(entry, metadata)).ok) {
            throw new Error("Discord rejected the update");
          }
        } catch (error) {
          console.warn("Retrying queued activity:", error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[redacted]").slice(0, 160) : "unknown");
          if (clue) this.sql.exec("UPDATE pending_clue SET ready_at = ? WHERE singleton = 1", now + hour);
          else {
            const retryDelay = error instanceof Error && error.message === "GitHub roadmap revision is behind the event"
              ? 30000 : error?.retryDelay ?? hour;
            this.sql.exec("UPDATE public_queue SET ready_at = ? WHERE delivery = ?", now + retryDelay, entry.delivery);
          }
        }
      }
      await this.schedule();
    });
  }

  async sendDiscordReply(command) {
    const link = this.sql.exec("SELECT * FROM conversation_threads WHERE thread = ?", command.thread?.id ?? "").toArray()[0];
    const match = /^(\d+):(issue|pr):(\d+)$/.exec(link?.key ?? "");
    if (!match || !this.botToken || !this.githubBridgeToken) return new Response(null, { status: 403 });
    const project = this.catalog.find(entry => entry.repository === Number(match[1]));
    if (!project) return new Response(null, { status: 403 });
    const [, , kind, number] = match;
    const repository = await this.publicRepository({ repository: project.repository });
    if (!repository) return new Response(null, { status: 403 });
    const issueUrl = `https://api.github.com/repos/${project.slug}/issues/${number}`;
    const headers = { accept: "application/vnd.github+json", "user-agent": "Kolto Labs conversation relay" };
    const read = options => ({ ...options, redirect: "manual", signal: AbortSignal.timeout(5000) });
    const issueResponse = await fetch(issueUrl, read({ headers }));
    if (!issueResponse.ok) return new Response(null, { status: 403 });
    const issue = await issueResponse.json();
    const route = routeItem(this.catalog, repository, issue, kind);
    if (route?.key !== link.key || route.forum !== link.forum ||
        issue.state !== "open" || !issue.labels?.some(label => label.name === "discord-sync")) {
      return new Response(null, { status: 403 });
    }

    // Check the mapped thread and source message again before crossing the service boundary.
    const discordHeaders = { authorization: `Bot ${this.botToken}` };
    const threadResponse = await fetch(`https://discord.com/api/v10/channels/${link.thread}`, read({ headers: discordHeaders }));
    if (!threadResponse.ok) return new Response(null, { status: 403 });
    const thread = await threadResponse.json();
    const [forumResponse, rolesResponse] = await Promise.all([
      fetch(`https://discord.com/api/v10/channels/${route.forum}`, read({ headers: discordHeaders })),
      fetch(`https://discord.com/api/v10/guilds/${route.guild}/roles`, read({ headers: discordHeaders })),
    ]);
    if (!forumResponse.ok || !rolesResponse.ok ||
        !publicForum(route, await forumResponse.json(), (await rolesResponse.json()).find(role => role.id === route.guild))) {
      return new Response(null, { status: 403 });
    }
    const messageResponse = await fetch(`https://discord.com/api/v10/channels/${link.thread}/messages/${command.id}`,
      read({ headers: discordHeaders }));
    // Discord can redact message content without the privileged intent. The signed
    // interaction remains the source of text, and this read confirms the author and ID.
    if (!messageResponse.ok) return new Response(null, { status: 403 });
    const message = await messageResponse.json();
    if (message.id !== command.id || message.author?.id !== command.user.id || message.webhook_id ||
        message.channel_id !== link.thread) return new Response(null, { status: 403 });
    const reply = routeDiscordReply({ ...route, thread: link.thread }, { ...command, thread });
    if (!reply) return new Response(null, { status: 403 });

    const previous = this.sql.exec("SELECT url FROM discord_replies WHERE key = ?", reply.idempotencyKey).toArray()[0];
    if (previous) return previous.url ? Response.json({ url: previous.url }) : new Response(null, { status: 409 });
    // Record the reservation before posting. An ambiguous response is reconciled by
    // inspecting the marker in GitHub, rather than blindly posting a second comment.
    this.sql.exec("INSERT INTO discord_replies VALUES (?, NULL)", reply.idempotencyKey);
    const response = await fetch(issueUrl + "/comments", read({
      method: "POST", headers: { ...headers, authorization: `Bearer ${this.githubBridgeToken}`,
        "content-type": "application/json" }, body: JSON.stringify({ body: reply.commentBody }),
    }));
    if (!response.ok) {
      if ([401, 403, 404, 422, 429].includes(response.status)) {
        this.sql.exec("DELETE FROM discord_replies WHERE key = ?", reply.idempotencyKey);
      }
      return new Response(null, { status: 502 });
    }
    const posted = await response.json();
    if (typeof posted.html_url !== "string") return new Response(null, { status: 502 });
    this.sql.exec("UPDATE discord_replies SET url = ? WHERE key = ?", posted.html_url, reply.idempotencyKey);
    return Response.json({ url: posted.html_url });
  }

  async publishConversation(entry, repository) {
    const event = JSON.parse(entry.content.slice(bridgePrefix.length));
    const clear = () => {
      this.sql.exec("DELETE FROM public_queue WHERE delivery = ?", entry.delivery);
      return success();
    };
    const record = this.sql.exec("SELECT * FROM conversation_comments WHERE key = ?", event.eventKey).toArray()[0];
    if (!shouldDeliver(record, event) || !this.botToken || event.kind === "discussion") return clear();
    const readGitHub = async suffix => {
      const response = await fetch(`https://api.github.com/repos/${event.slug}/${suffix}`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "Kolto Labs conversation relay" },
        redirect: "manual", signal: AbortSignal.timeout(5000),
      });
      if ([301, 302, 404, 410, 451].includes(response.status)) return;
      if (!response.ok) throw new Error(`GitHub conversation read returned ${response.status}`);
      return response.json();
    };
    const item = await readGitHub(`issues/${event.number}`);
    const route = routeItem(this.catalog, repository, item, event.kind);
    if (!route || route.key !== event.key || route.forum !== event.forum ||
        !item.labels?.some(label => label.name === "discord-sync")) return clear();

    const discord = async (path, method = "GET", payload) => {
      const response = await fetch(`https://discord.com/api/v10/${path}`, {
        method, headers: { authorization: `Bot ${this.botToken}`, "content-type": "application/json" },
        body: payload && JSON.stringify(payload), redirect: "manual", signal: AbortSignal.timeout(10000),
      });
      if (method === "DELETE" && response.status === 404) return;
      if (!response.ok) throw new Error(`Discord conversation API returned ${response.status}`);
      if (response.status !== 204) return response.json();
    };
    const [forum, roles] = await Promise.all([
      discord(`channels/${route.forum}`), discord(`guilds/${route.guild}/roles`),
    ]);
    if (!publicForum(route, forum, roles.find(role => role.id === route.guild))) return clear();
    let link = this.sql.exec("SELECT * FROM conversation_threads WHERE key = ?", event.key).toArray()[0];
    if (link) {
      const thread = await discord(`channels/${link.thread}`);
      if (thread.guild_id !== route.guild || thread.parent_id !== route.forum || thread.type !== 11) return clear();
    }
    if (event.operation === "delete") {
      if (link && record?.message) await discord(`channels/${link.thread}/messages/${record.message}`, "DELETE");
      this.sql.exec("INSERT OR REPLACE INTO conversation_comments VALUES (?, ?, ?, 1)",
        event.eventKey, null, event.revision);
      return clear();
    }

    const prefix = event.surface === "review" ? "pulls" : "issues";
    const comment = await readGitHub(`${prefix}/comments/${event.comment}`);
    const expectedParent = `https://api.github.com/repos/${event.slug}/${prefix}/${event.number}`;
    const actualParent = event.surface === "review" ? comment?.pull_request_url : comment?.issue_url;
    if (!comment || actualParent?.toLowerCase() !== expectedParent.toLowerCase() ||
        comment.id !== event.comment || comment.user?.type !== "User" ||
        comment.performed_via_github_app || typeof comment.body !== "string" ||
        /<!--\s*kolto-relay:/i.test(comment.body) || comment.user.login !== event.author) return clear();
    const revision = Date.parse(comment.updated_at ?? comment.created_at);
    if (!Number.isFinite(revision) || !shouldDeliver(record, { operation: "upsert", revision })) return clear();

    if (!link) {
      const title = publicTitle(item.title) || "GitHub conversation";
      const source = `https://github.com/${route.slug}/${route.kind === "pr" ? "pull" : "issues"}/${route.number}`;
      const thread = await discord(`channels/${route.forum}/threads`, "POST", {
        name: `#${route.number} ${title}`.slice(0, 100),
        message: { content: `GitHub conversation: <${source}>`, allowed_mentions: { parse: [] } },
      });
      if (!/^\d+$/.test(thread?.id ?? "") || thread.parent_id !== route.forum) return clear();
      this.sql.exec("INSERT INTO conversation_threads VALUES (?, ?, ?)", event.key, route.forum, thread.id);
      link = { thread: thread.id };
    }

    const anchor = event.surface === "review" ? "discussion_r" : "issuecomment-";
    const linkType = route.kind === "pr" ? "pull" : "issues";
    const source = `https://github.com/${route.slug}/${linkType}/${route.number}#${anchor}${event.comment}`;
    // Prevent unsolicited embeds, Discord mentions, and markdown spoofing of attribution.
    const quote = comment.body.trim().replace(/@/g, "＠").slice(0, 1600).split("\n").map(line => "> " + line).join("\n").slice(0, 1650);
    const payload = { content: `GitHub reply by **${event.author}** · <${source}>\n${quote}`,
      allowed_mentions: { parse: [] }, flags: 4,
      ...(!record?.message && { nonce: String(event.comment), enforce_nonce: true }) };
    const messages = `channels/${link.thread}/messages`;
    const message = record?.message
      ? await discord(`${messages}/${record.message}`, "PATCH", payload)
      : await discord(messages, "POST", payload);
    if (!/^\d+$/.test(message?.id ?? "")) throw new Error("Missing conversation message receipt");
    this.sql.exec("INSERT OR REPLACE INTO conversation_comments VALUES (?, ?, ?, 0)",
      event.eventKey, message.id, revision);
    return clear();
  }

  async publishUpdate(entry, metadata) {
    if (metadata && entry.content.startsWith(bridgePrefix)) {
      return this.publishConversation(entry, metadata);
    }
    const match = /^The project roadmap is available\. <https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/(\d+)>(?:\nrevision:(\d+))?$/.exec(entry.content);
    if (!metadata || !match) return this.publish(entry, metadata);
    const issueNumber = Number(match[1]);
    const { delivery, repository, name } = entry;
    const clear = () => this.sql.exec("DELETE FROM public_queue WHERE delivery = ?", delivery);
    const slug = `${this.org}/${metadata.name ?? name}`;
    const response = await fetch(`https://api.github.com/repos/${slug}/issues/${issueNumber}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "Kolto Labs activity relay" },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404 || response.status === 410) { clear(); return success(); }
    if (!response.ok) throw gitHubRetry(response, "Roadmap source read");
    const issue = await response.json();
    if (match[2] && !(Date.parse(issue.updated_at) >= Number(match[2]))) {
      throw new Error("GitHub roadmap revision is behind the event");
    }
    if (issue.number !== issueNumber || issue.state !== "open" || issue.pull_request ||
        typeof issue.body !== "string" || !issue.labels?.some(label => label.name === "roadmap-announce")) {
      clear();
      return success();
    }
    const source = `https://github.com/${slug}/issues/${issueNumber}`;
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(issue.body))),
      value => value.toString(16).padStart(2, "0")).join("");
    const previous = this.sql.exec("SELECT * FROM roadmap_messages WHERE repository = ? AND issue = ?",
      repository, issueNumber).toArray()[0];
    if (previous?.digest === digest) { clear(); return success(); }

    const webhook = new URL(this.webhook);
    if (webhook.origin !== "https://discord.com" ||
        !/^\/api\/webhooks\/\d+\/[\w-]+$/.test(webhook.pathname)) return new Response(null, { status: 503 });
    const thread = previous?.channel ??
      this.sql.exec("SELECT id FROM threads WHERE repository = ?", repository).toArray()[0]?.id;
    webhook.search = "";
    webhook.searchParams.set("wait", "true");
    if (thread) webhook.searchParams.set("thread_id", thread);
    if (previous) webhook.pathname += `/messages/${previous.message}`;
    const form = new FormData();
    form.set("payload_json", JSON.stringify({
      content: `**${projectHeading(name).heading} development roadmap**\n` +
        `Complete roadmap attached. Source and current work: <${source}>`,
      allowed_mentions: { parse: [] },
      attachments: [{ id: 0, filename: "modsync-roadmap.md", description: "Complete GitHub roadmap" }],
      ...(!thread && { thread_name: projectHeading(name).threadName }),
    }));
    form.set("files[0]", new Blob([issue.body], { type: "text/markdown" }), "modsync-roadmap.md");
    const result = await fetch(webhook, {
      method: previous ? "PATCH" : "POST", body: form, redirect: "manual", signal: AbortSignal.timeout(15000),
    });
    if (!result.ok) {
      const failure = await result.json().catch(() => null);
      if (previous && [10003, 10008].includes(failure?.code)) {
        this.sql.exec("DELETE FROM roadmap_messages WHERE repository = ? AND issue = ?", repository, issueNumber);
      }
      if (thread && failure?.code === 10003) this.sql.exec("DELETE FROM threads WHERE repository = ?", repository);
      throw new Error(`Roadmap publish returned HTTP ${result.status}${failure?.code ? ` (Discord code ${failure.code})` : ""}`);
    }
    const message = await result.json();
    if (!/^\d+$/.test(message?.id ?? "") || !/^\d+$/.test(message?.channel_id ?? "") ||
        !message.attachments?.some(file => file.filename === "modsync-roadmap.md")) {
      throw new Error("Discord did not confirm the roadmap attachment");
    }
    this.storage.transactionSync(() => {
      if (!thread) this.sql.exec("INSERT OR REPLACE INTO threads VALUES (?, ?)", repository, message.channel_id);
      this.sql.exec("INSERT OR REPLACE INTO roadmap_messages VALUES (?, ?, ?, ?, ?)",
        repository, issueNumber, message.channel_id, message.id, digest);
      clear();
    });
    const receipt = { repository, issue: issueNumber, message: message.id, channel: message.channel_id, digest };
    try {
      if (!previous) webhook.pathname += `/messages/${message.id}`;
      webhook.searchParams.delete("wait");
      webhook.searchParams.set("thread_id", message.channel_id);
      const readback = await fetch(webhook, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      if (!readback.ok) throw new Error("Discord message receipt unavailable");
      const saved = await readback.json();
      const attachment = saved.attachments?.find(file => file.filename === "modsync-roadmap.md");
      const url = new URL(attachment?.url);
      if (saved.id !== message.id || !saved.content?.includes(source) ||
          url.origin !== "https://cdn.discordapp.com" || !url.pathname.startsWith("/attachments/")) {
        throw new Error("Discord message receipt does not match the roadmap");
      }
      const file = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      if (!file.ok || await file.text() !== issue.body) throw new Error("Discord attachment differs from the GitHub source");
      console.info("Verified roadmap attachment", receipt);
    } catch {
      console.warn("Roadmap published without attachment readback", receipt);
    }
    return success();
  }

  async publish({ delivery, repository, name, content }, metadata) {
    const { threadName, message: payload } = metadata
      ? publicPresentation(name, content, metadata.stargazers_count)
      : { threadName: name, message: { content } };
    const webhook = new URL(this.webhook);
    if (webhook.origin !== "https://discord.com" ||
        !/^\/api\/webhooks\/\d+\/[\w-]+$/.test(webhook.pathname)) {
      return new Response(null, { status: 503 });
    }
    webhook.search = "";
    webhook.searchParams.set("wait", "true");
    const thread = this.sql.exec("SELECT id FROM threads WHERE repository = ?", repository).toArray()[0]?.id;
    if (thread) webhook.searchParams.set("thread_id", thread);
    const result = await fetch(webhook, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "DiscordBot (https://github.com/kolto-labs, 1.0)",
      },
      body: JSON.stringify({
        ...payload,
        allowed_mentions: { parse: [] },
        ...(!thread && { thread_name: threadName }),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!result.ok) {
      const failure = await result.json().catch(() => null);
      const code = Number.isSafeInteger(failure?.code) ? ` (Discord code ${failure.code})` : "";
      if (thread && failure?.code === 10003) {
        this.sql.exec("DELETE FROM threads WHERE repository = ?", repository);
      }
      console.warn(`Discord webhook returned HTTP ${result.status}${code}`);
      return new Response(`Discord webhook returned HTTP ${result.status}${code}`, { status: 502 });
    }
    const message = await result.json();
    if (!thread && !/^\d+$/.test(message.channel_id ?? "")) {
      return new Response("Discord thread ID unavailable", { status: 502 });
    }
    this.storage.transactionSync(() => {
      if (!thread) this.sql.exec("INSERT INTO threads VALUES (?, ?)", repository, message.channel_id);
      const now = Date.now();
      this.recordDelivery(delivery, now);
      if (repository === workshop.repository) {
        this.sql.exec("INSERT OR REPLACE INTO cadence VALUES (1, ?)", now);
        if (content !== privateActivity) this.sql.exec("INSERT INTO posted_clues VALUES (?)", content);
        this.sql.exec("DELETE FROM pending_clue WHERE singleton = 1");
      } else {
        this.sql.exec("DELETE FROM public_queue WHERE delivery = ?", delivery);
      }
    });
    return success();
  }

  recordDelivery(delivery, now) {
    this.sql.exec("DELETE FROM deliveries WHERE sent_at < ?", now - completedDeliveryLifetime);
    this.sql.exec("INSERT INTO deliveries (id, sent_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET sent_at = excluded.sent_at", delivery, now);
  }
}
