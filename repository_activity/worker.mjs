const encoder = new TextEncoder();
const success = () => new Response(null, { status: 204 });
const completedDeliveryLifetime = 7 * 24 * 60 * 60 * 1000;
const maximumPayloadSize = 25 * 1024 * 1024;
const hour = 60 * 60 * 1000;
const privateCooldown = 48 * hour;
const excludedRepository = 1486314273;
const workshop = { repository: 0, name: "Workshop notes" };

const projects = new Map([
  ["kotor-mcp", { icon: "🧰", title: "KotOR MCP", topic: "Modding tools", color: 0x3BAA96 }],
  // This is a shared implementation repository. Keep it visible under the
  // KotOR MCP project instead of creating a separate end-user category.
  ["bioware-formats", { icon: "🧩", title: "KotOR MCP · BioWare Formats", topic: "Game file libraries", color: 0x8066CC }],
  ["modsync.rs", { icon: "📥", title: "ModSync", topic: "Mod installation", color: 0x4789D6 }],
]);

const lanes = new Map([
  ["prs", "PRs"],
  ["bugs", "Bugs"],
  ["discussion", "Discussion"],
]);

function projectHeading(name, lane = "prs") {
  const project = projects.get(name.toLowerCase()) ??
    { icon: "📦", title: name, color: 0x5575B7 };
  const heading = `${project.icon} ${project.title}`;
  const laneName = lanes.get(lane) ?? lanes.get("discussion");
  const threadName = `${heading} · ${laneName}`.slice(0, 100);
  return { heading, threadName, color: project.color };
}

function publicPresentation(name, lane, content) {
  const { threadName, color } = projectHeading(name, lane);
  const link = content.match(/\n\nSee the change · <(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues|discussions)\/(\d+))>$/);
  if (!link) return { threadName, message: { content } };
  const summary = content.slice(0, link.index);
  // A queued update from the previous release can still contain the old wrapper.
  const legacyTitle = summary.match(/^A new change landed in [\w.-]+: “(.+)”\.$/)?.[1];
  const legacyFallback = /^A new change landed in [\w.-]+\. Follow the link to see what it makes possible\.$/;
  const copy = legacyTitle ? cleanPullRequestTitle(legacyTitle) : legacyFallback.test(summary) ? "" : summary;
  const embed = { color };
  if (copy.length > 120) {
    embed.description = `${copy}\n\n[View PR #${link[2]} on GitHub](${link[1]})`;
  } else {
    embed.title = copy || `View PR #${link[2]} on GitHub`;
    embed.url = link[1];
  }
  return { threadName, message: { embeds: [embed] } };
}

function cleanPullRequestTitle(title) {
  const clean = title.replace(/^(?:feat|fix|refactor|perf|docs|test|build|ci|chore|style|revert)(?:\([^()]+\))?!?:\s*/i, "");
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

const workshopClues = {
  "discord-hint-fewer-steps": "Think of a game you’ve put off returning to because setup takes an evening. What would you try first if getting back in took just a few minutes?",
  "discord-hint-mix-and-match": "Some of the best ideas for a mod start with two things that were never meant to go together. We’re exploring what would make those combinations easier to try.",
  "discord-hint-closer-look": "There’s a difference between seeing what a game does and being able to follow how it got there. We’re exploring what that second view could make possible for modders.",
};

const privateActivity = "Behind the scenes, another piece of the workshop is taking shape. We’ll share what it makes possible when there’s something ready to show.";

function retryDelay(response, service, now) {
  const exhausted = service === "GitHub" && response.headers.get("x-ratelimit-remaining") === "0";
  const retryAfter = response.headers.get("retry-after");
  if (response.status !== 429 && !(service === "GitHub" && response.status === 403 &&
      (exhausted || retryAfter !== null))) return hour;

  const wait = retryAfter === null ? 0 : Number(retryAfter) * 1000;
  const dateWait = retryAfter !== null && !Number.isFinite(wait) ? Date.parse(retryAfter) - now : 0;
  const reset = exhausted ? Number(response.headers.get("x-ratelimit-reset")) * 1000 - now : 0;
  const suppliedDelay = Math.max(0, ...[wait, dateWait, reset].filter(Number.isFinite));
  if (!suppliedDelay) return 60000;
  return Math.ceil(Math.max(1000, suppliedDelay) + (service === "GitHub" ? 5000 : 0));
}

class DeliveryError extends Error {
  constructor(message, delay = hour) {
    super(message);
    this.delay = delay;
  }
}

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
  if (repo?.id === excludedRepository) return;
  const pullRequest = body.pull_request;
  if (repo?.owner?.login?.toLowerCase() !== org) return;

  if ((event === "pull_request" && body.action === "closed" && pullRequest?.merged === true) &&
      repo.private === true && repo.visibility === "private") {
    const clues = (Array.isArray(pullRequest.labels) ? pullRequest.labels : [])
      .filter(label => Object.hasOwn(workshopClues, label?.name));
    const content = clues.length === 1 ? workshopClues[clues[0].name] : privateActivity;
    return { ...workshop, content };
  }

  const number = body.number ?? (body.issue?.number ?? body.discussion?.number);
  if (repo.private !== false || repo.visibility !== "public" ||
      !Number.isSafeInteger(repo.id) || repo.id < 1 || !/^[\w.-]{1,100}$/.test(repo.name ?? "") ||
      /^\.{1,2}$/.test(repo.name) || !Number.isSafeInteger(number) || number < 1) return;

  let lane;
  let title;
  let markdown;
  let actionLabel;
  if (event === "pull_request" && ["opened", "reopened"].includes(body.action)) {
    lane = "prs";
    title = publicTitle(pullRequest.title);
    markdown = pullRequest.body;
    actionLabel = body.action === "opened" ? "opened" : "reopened";
  } else if (event === "pull_request" && body.action === "closed" && pullRequest?.merged === true) {
    lane = "prs";
    title = publicTitle(pullRequest.title);
    markdown = pullRequest.body;
    actionLabel = "merged";
  } else if (event === "issues" && ["opened", "reopened", "closed"].includes(body.action)) {
    const issue = body.issue;
    if (!issue || issue.pull_request) return;
    const isBug = Array.isArray(issue.labels) && issue.labels.some(label =>
      /^(bug|defect|regression)$/i.test(label?.name ?? ""));
    lane = isBug ? "bugs" : "discussion";
    title = publicTitle(issue.title);
    markdown = issue.body;
    actionLabel = body.action;
  } else if (event === "discussion" && body.action === "created") {
    const discussion = body.discussion;
    if (!discussion) return;
    lane = "discussion";
    title = publicTitle(discussion.title);
    markdown = discussion.body;
    actionLabel = "opened";
  } else {
    return;
  }
  const note = impactNote(markdown) ?? (title ? `${cleanPullRequestTitle(title)} (${actionLabel})` : "");
  const path = event === "issues" ? "issues" : event === "discussion" ? "discussions" : "pull";
  return {
    repository: repo.id,
    name: repo.name,
    lane,
    content: `${note}\n\nSee the change · <https://github.com/${org}/${repo.name}/${path}/${number}>`,
  };
}

export default {
  async scheduled(_controller, env) {
    const feed = env.FEED.getByName("kolto-labs");
    const recovery = await feed.fetch("https://repository.internal/drain", { method: "POST" });
    if (!recovery.ok) throw new Error("Repository activity queue recovery failed");
    if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_ACTIVITY_FORUM) return;
    const response = await feed.fetch("https://repository.internal/titles", {
      method: "POST",
    });
    if (!response.ok) throw new Error("Repository thread title reconciliation failed");
  },

  async fetch(request, env) {
    const path = new URL(request.url).pathname;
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
    const update = eventUpdate(payload, event, env.GITHUB_ORG);
    if (!update) return success();
    if (!env.DISCORD_WEBHOOK_URL) return new Response(null, { status: 503 });
    return env.FEED.getByName("kolto-labs").fetch("https://repository.internal/", {
      method: "POST",
      body: JSON.stringify({ delivery, ...update }),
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
    this.forum = env.DISCORD_ACTIVITY_FORUM;
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL)");
    const threadColumns = this.sql.exec("PRAGMA table_info(threads)").toArray();
    if (!threadColumns.length) {
      this.sql.exec("CREATE TABLE threads (repository INTEGER NOT NULL, lane TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(repository, lane))");
    } else if (!threadColumns.some(column => column.name === "lane")) {
      this.storage.transactionSync(() => {
        this.sql.exec("ALTER TABLE threads RENAME TO threads_legacy");
        this.sql.exec("CREATE TABLE threads (repository INTEGER NOT NULL, lane TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(repository, lane))");
        this.sql.exec("INSERT INTO threads SELECT repository, 'prs', id FROM threads_legacy");
        this.sql.exec("DROP TABLE threads_legacy");
      });
    }
    this.sql.exec("CREATE TABLE IF NOT EXISTS cadence (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), sent_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS pending_clue (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), delivery TEXT NOT NULL, content TEXT NOT NULL, ready_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS posted_clues (content TEXT PRIMARY KEY)");
    this.storage.transactionSync(() => {
      const queueColumns = this.sql.exec("PRAGMA table_info(public_queue)").toArray();
      if (!queueColumns.length) {
        this.sql.exec("CREATE TABLE public_queue (delivery TEXT PRIMARY KEY, repository INTEGER NOT NULL, name TEXT NOT NULL, lane TEXT NOT NULL DEFAULT 'prs', content TEXT NOT NULL, first_at INTEGER NOT NULL, ready_at INTEGER NOT NULL)");
      } else if (!queueColumns.some(column => column.name === "lane")) {
        this.sql.exec("ALTER TABLE public_queue ADD COLUMN lane TEXT NOT NULL DEFAULT 'prs'");
      }
      if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'pending_public' AND type = 'table'").toArray().length) {
        this.sql.exec(`INSERT OR IGNORE INTO public_queue (delivery, repository, name, content, first_at, ready_at)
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
    if (request.method === "POST" && new URL(request.url).pathname === "/drain") {
      await this.alarm();
      return success();
    }
    const update = await request.json();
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
      const target = Math.max(Date.now() + 1000, ready);
      const scheduled = await this.storage.getAlarm();
      if (scheduled === null || scheduled <= Date.now() || scheduled > target) {
        await this.storage.setAlarm(target);
      }
    }
  }

  async accept(update) {
    const { delivery, repository, name, lane = "prs", content } = update;
    const now = Date.now();
    if (this.sql.exec("SELECT 1 FROM deliveries WHERE id = ?", delivery).toArray().length) {
      await this.schedule();
      const pending = this.sql.exec("SELECT ready_at FROM public_queue WHERE delivery = ?", delivery).toArray()[0];
      if (pending) {
        return new Response(null, { status: 202, headers: {
          "Retry-After": String(Math.max(1, Math.ceil((pending.ready_at - now) / 1000))),
        } });
      }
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
      this.sql.exec("INSERT OR IGNORE INTO public_queue VALUES (?, ?, ?, ?, ?, ?, ?)",
        delivery, repository, name, lane, content, now, now);
      this.recordDelivery(delivery, now);
    });
    await this.schedule();
    return new Response(null, { status: 202 });
  }

  async publicRepository(update) {
    if (update.repository === excludedRepository) return null;
    const path = update.name ? `repos/${this.org}/${update.name}` : `repositories/${update.repository}`;
    const get = path => fetch(`https://api.github.com/${path}`, {
      headers: { "accept": "application/vnd.github+json", "user-agent": "Kolto Labs activity relay" },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    let response = await get(path);
    if (update.name && [301, 302, 404].includes(response.status)) {
      response = await get(`repositories/${update.repository}`);
    }
    if ([301, 302, 404, 410, 451].includes(response.status)) return null;
    if (!response.ok) {
      throw new DeliveryError(
        `Public visibility check returned HTTP ${response.status}`,
        retryDelay(response, "GitHub", Date.now()),
      );
    }
    const repository = await response.json();
    return repository.id === update.repository && repository.private === false &&
      repository.visibility === "public" && repository.owner?.login?.toLowerCase() === this.org &&
      /^[\w.-]{1,100}$/.test(repository.name ?? update.name ?? "") ? repository : null;
  }

  async reconcileTitles() {
    const result = { renamed: 0, skipped: 0, failed: 0 };
    if (!this.botToken || !/^\d+$/.test(this.forum ?? "")) return result;
    const threads = this.sql.exec("SELECT repository, lane, id FROM threads WHERE repository > 0").toArray();
    for (const { repository, lane, id } of threads) {
      try {
        const project = await this.publicRepository({ repository });
        if (!project?.name || !/^\d+$/.test(id)) {
          result.skipped++;
          continue;
        }
        const title = projectHeading(project.name, lane).threadName;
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
          } else if (!(await this.publish(entry, metadata)).ok) {
            throw new Error("Discord rejected the update");
          }
        } catch (error) {
          console.warn("Retrying queued activity:", error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[redacted]").slice(0, 160) : "unknown");
          const readyAt = Date.now() + (error instanceof DeliveryError ? error.delay : hour);
          if (clue) this.sql.exec("UPDATE pending_clue SET ready_at = ? WHERE singleton = 1", readyAt);
          else this.sql.exec("UPDATE public_queue SET ready_at = ? WHERE delivery = ?", readyAt, entry.delivery);
        }
      }
      await this.schedule();
    });
  }

  async publish({ delivery, repository, name, lane = "prs", content }, metadata) {
    const { threadName, message: payload } = metadata
      ? publicPresentation(name, lane, content)
      : { threadName: name, message: { content } };
    const webhook = new URL(this.webhook);
    if (webhook.origin !== "https://discord.com" ||
        !/^\/api\/webhooks\/\d+\/[\w-]+$/.test(webhook.pathname)) {
      return new Response(null, { status: 503 });
    }
    webhook.search = "";
    webhook.searchParams.set("wait", "true");
    const thread = this.sql.exec("SELECT id FROM threads WHERE repository = ? AND lane = ?", repository, lane).toArray()[0]?.id;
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
        return this.publish({ delivery, repository, name, lane, content }, metadata);
      }
      console.warn(`Discord webhook returned HTTP ${result.status}${code}`);
      if (result.status === 429 && !result.headers.has("retry-after") &&
          typeof failure?.retry_after === "number" && Number.isFinite(failure.retry_after) &&
          failure.retry_after >= 0) {
        throw new DeliveryError("Discord rate limited the update", Math.max(1000, Math.ceil(failure.retry_after * 1000)));
      }
      throw new DeliveryError(
        `Discord webhook returned HTTP ${result.status}${code}`,
        retryDelay(result, "Discord", Date.now()),
      );
    }
    const message = await result.json();
    if (!thread && !/^\d+$/.test(message.channel_id ?? "")) {
      return new Response("Discord thread ID unavailable", { status: 502 });
    }
    this.storage.transactionSync(() => {
      if (!thread) this.sql.exec("INSERT INTO threads VALUES (?, ?, ?)", repository, lane, message.channel_id);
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

export { eventUpdate };
