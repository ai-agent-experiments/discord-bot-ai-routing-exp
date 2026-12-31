const encoder = new TextEncoder();
const success = () => new Response(null, { status: 204 });
const completedDeliveryLifetime = 7 * 24 * 60 * 60 * 1000;
const maximumPayloadSize = 25 * 1024 * 1024;
const hour = 60 * 60 * 1000;
const privateCooldown = 48 * hour;
const suppressNotifications = 1 << 12; // Discord SUPPRESS_NOTIFICATIONS.
const workshop = { repository: 0, name: "Workshop notes" };

const discordUserAgent = "DiscordBot (https://github.com/kolto-labs, 1.0)";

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

function inferProjectIcon(name, metadata) {
  const repoName = String(name ?? "").toLowerCase();
  const hints = [
    repoName,
    ...(Array.isArray(metadata?.topics) ? metadata.topics : []),
    typeof metadata?.description === "string" ? metadata.description : "",
  ].join(" ");
  if (/(?:decompiled|scripts?)\b/i.test(repoName) || /\bdecompiled\b/i.test(hints)) return "📜";
  if (/(?:comp|jit|nss|ncs)\b/i.test(repoName) || /\b(?:compiler|nwscript|bytecode)\b/i.test(hints)) return "⚙️";
  if (/(?:patcher|installer|mod-?builds?)\b/i.test(repoName) || /\b(?:mod installer|tslpatcher)\b/i.test(hints)) return "🔧";
  if (/(?:edit|studio|gui)\b/i.test(repoName)) return "✏️";
  if (/(?:^|[-_.])(?:bot|cantina|trask|hk-?86)(?:$|[-_.])/i.test(repoName) || /\bdiscord bot\b/i.test(hints)) return "🤖";
  if (/(?:pazaak|sourceport|runtime|desktop|tas)\b/i.test(repoName) || /\b(?:card game|launcher|tas toolkit)\b/i.test(hints)) return "🎮";
  if (/(?:^site$|\.github(?:\.io)?$|holovec|docs|wiki)/i.test(repoName) || /\b(?:website|github pages|reference collection)\b/i.test(hints)) return "🌐";
  return "📦";
}

function compactCount(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return "";
  if (value >= 1000) {
    const scaled = (value / 1000).toFixed(value >= 10000 ? 0 : 1).replace(/\.0$/, "");
    return `${scaled}k`;
  }
  return String(value);
}

function truncateCodePoints(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max <= 1) return chars.slice(0, max).join("");
  return chars.slice(0, max - 1).join("").trimEnd() + "…";
}

function asciiJson(value) {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, ch =>
    "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}

function projectHeading(name, lane = "prs", metadata = null) {
  const curated = projects.get(String(name ?? "").toLowerCase());
  const project = curated ?? { icon: inferProjectIcon(name, metadata), title: name, color: 0x5575B7 };
  const heading = `${project.icon} ${project.title}`;
  const laneName = lanes.get(lane) ?? lanes.get("discussion");
  const base = `${heading} · ${laneName}`;
  const badges = [];
  const stars = compactCount(metadata?.stargazers_count);
  if (stars) badges.push(`⭐ ${stars}`);
  if (metadata?.archived === true) badges.push("🗄️ Archived");
  const suffix = badges.length ? ` · ${badges.join(" · ")}` : "";
  const suffixLen = Array.from(suffix).length;
  const threadName = suffix && suffixLen < 90
    ? `${truncateCodePoints(base, 100 - suffixLen)}${suffix}`
    : truncateCodePoints(base, 100);
  return { heading, threadName, color: project.color };
}

function publicPullRequestNumber(content) {
  const link = content.match(/\n\nSee the change · <https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)>$/);
  if (!link) return null;
  if (/\((?:opened|reopened|pre-merge validation)\)$/.test(content.slice(0, link.index).trim())) return null;
  const number = Number(link[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function changeIcon(copy) {
  if (/\(pre-merge validation\)$/i.test(copy)) return "✅";
  if (/\b(?:animat\w*|animation clips?)\b/i.test(copy)) return "🎞️";
  if (/\b(?:mesh(?:es)?|collision|walkmesh)\b/i.test(copy)) return "🧱";
  if (/\b(?:textures?|particles?|fog)\b/i.test(copy)) return "🎨";
  if (/\b(?:archives?|ERF|RIM|BIFF|GFF)\b/i.test(copy)) return "🗂️";
  if (/^(?:fix|correct|restore|preserve|prevent|keep)\b/i.test(copy)) return "🛠️";
  if (/^(?:document|explain|clarify|describe)\b/i.test(copy)) return "📝";
  if (/^(?:add|enable|support|introduce|allow)\b/i.test(copy)) return "✨";
  return "🔧";
}

function shortContext(copy) {
  if (/\bAABB\b.*\bcollision\b/i.test(copy)) {
    return "Collision data helps the game tell where a character can move and what blocks the way.";
  }
  if (/\bGFF\b.*\bscalars?\b/i.test(copy)) {
    return "A scalar is a single value, such as a number, inside a game data file.";
  }
  if (/\bencod(?:e|ing)\b.*\banimation clips?\b/i.test(copy)) {
    return "An animation clip stores a sequence of movements for a model.";
  }
  if (/\b(?:ERF and RIM|BIFF V1)\b/i.test(copy)) {
    return "These archive formats bundle game resources together in one file.";
  }
}

function repositoryIntro(org, project) {
  const link = `**GitHub** · <https://github.com/${org}/${project.name}>`;
  const description = typeof project.description === "string"
    ? project.description.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim()
    : "";
  const summary = Array.from(description).slice(0, 360).join("").replace(/([\\*_~|[`<>])/g, "\\$1");
  return { link, content: summary ? `${summary}\n\n${link}` : link };
}

function discordWebhook(value) {
  const url = new URL(value);
  if (url.origin !== "https://discord.com" || !/^\/api\/webhooks\/\d+\/[\w-]+$/.test(url.pathname)) return null;
  url.search = "";
  return url;
}

function publicPresentation(name, lane, content, metadata = null) {
  const { threadName } = projectHeading(name, lane, metadata);
  const link = content.match(/\n\nSee the change · <(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(pull|issues|discussions)\/(\d+))>$/);
  if (!link) return { threadName, message: { content } };
  const kindLabel = link[2] === "issues" ? "Issue" : link[2] === "discussions" ? "Discussion" : "PR";
  const summary = content.slice(0, link.index);
  // A queued update from the previous release can still contain the old wrapper.
  const legacyTitle = summary.match(/^A new change landed in [\w.-]+: “(.+)”\.$/)?.[1];
  const legacyFallback = /^A new change landed in [\w.-]+\. Follow the link to see what it makes possible\.$/;
  const copy = legacyTitle ? cleanPullRequestTitle(legacyTitle) : legacyFallback.test(summary) ? "" : summary;
  const words = copy.length > 240 ? copy.slice(0, 237).replace(/\s+\S*$/, "").trim() + "…" : copy;
  const text = words ? `${changeIcon(words)} ${words}` : `🔎 ${kindLabel} #${link[3]} updated.`;
  const context = copy.length <= 120 ? shortContext(copy) : undefined;
  return { threadName, message: {
    content: [text, context, `[${kindLabel} #${link[3]} on GitHub](<${link[1]}>)`].filter(Boolean).join("\n"),
  } };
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

function githubRateLimited(response) {
  return response.status === 429 || (response.status === 403 &&
    (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")));
}

async function publicRepositoryPage(org, { repository, name }) {
  if (!/^[\w.-]{1,100}$/.test(name ?? "") || /^\.{1,2}$/.test(name)) return null;
  const response = await fetch(`https://github.com/${org}/${name}`, {
    headers: { accept: "text/html", "cache-control": "no-cache", "user-agent": "Kolto Labs activity relay" },
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/html") || !response.body) return null;

  // Only read metadata in GitHub's document head, before any repository content.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let html = "";
  try {
    while (html.length < 65536) {
      const { done, value } = await reader.read();
      if (done) return null;
      html += decoder.decode(value, { stream: true });
      const end = html.indexOf("</head>");
      if (end < 0) continue;
      const head = html.slice(0, end);
      const meta = key => [...head.matchAll(
        new RegExp(`<meta name="octolytics-dimension-repository_${key}" content="([^"]*)"`, "g"),
      )].map(match => match[1]);
      const ids = meta("id");
      const names = meta("nwo");
      const flags = meta("public");
      const [id] = ids;
      const [fullName] = names;
      const [visibility] = flags;
      if (ids.length === 1 && names.length === 1 && flags.length === 1 &&
          id === String(repository) && fullName?.toLowerCase() === `${org}/${name.toLowerCase()}` &&
          visibility === "true") {
        const project = { id: repository, name: fullName.split("/")[1] };
        const encoded = head.match(/<meta property="og:description" content="([^"]*)"/)?.[1];
        const suffix = [
          `Contribute to ${fullName} development by creating an account on GitHub.`,
          ` - ${fullName}`,
        ].find(value => encoded?.endsWith(value));
        if (suffix) {
          const about = encoded.slice(0, -suffix.length).trim();
          const entities = { amp: "&", quot: '"', apos: "'", "#39": "'", lt: "<", gt: ">" };
          project.description = about.replace(/&(amp|quot|apos|#39|lt|gt);/g, (_, entity) => entities[entity]) || null;
        }
        return project;
      }
      return null;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return null;
}

function retryDelay(response, service, now) {
  const exhausted = service === "GitHub" && response.headers.get("x-ratelimit-remaining") === "0";
  const retryAfter = response.headers.get("retry-after");
  if (service === "GitHub" ? !githubRateLimited(response) : response.status !== 429) return hour;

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

function authorSummary(body) {
  if (typeof body !== "string") return;
  const section = body.match(/^#{2,3}[ \t]+(?:Summary|What changed)[ \t]*\r?\n+([\s\S]+?)(?=\r?\n#{1,6} |$)/im)?.[1];
  const line = section?.split(/\r?\n/).map(line => line.trim().replace(/^[-*] +/, ""))
    .find(line => line && !/^(?:[-*] ?\[|[#!]|<!--|[0-9]+\. )/.test(line));
  if (!line || line.length < 24 || line.length > 350 || /https?:|www\.|[<>@`]|\[[^\]]+\]\(/i.test(line)) return;
  return line.replace(/([\\*_~|])/g, "\\$1");
}

function publicTitle(title) {
  if (typeof title !== "string") return;
  const text = title.replace(/\s+/g, " ").trim();
  if (!text || text.length > 200 || /https?:|www\.|discord\.gg|[<>@`]/i.test(text)) return;
  return text.replace(/([\\*_~|\[\]])/g, "\\$1");
}

function eventUpdate(body, event, org) {
  const repo = body.repository;
  const pullRequest = body.pull_request;
  if (repo?.owner?.login?.toLowerCase() !== org) return;

  if (event === "workflow_run") {
    const run = body.workflow_run;
    if (body.action !== "completed" || run?.conclusion !== "success" ||
        repo.private !== false || repo.visibility !== "public" ||
        !Number.isSafeInteger(repo.id) || repo.id < 1 || !/^[\w.-]{1,100}$/.test(repo.name ?? "") ||
        /^\.{1,2}$/.test(repo.name)) return;
    const pr = (Array.isArray(run.pull_requests) ? run.pull_requests : [])
      .find(item => Number.isSafeInteger(item?.number) && item.number > 0);
    if (!pr) return;
    const workflowName = publicTitle(run.name) ?? "CI";
    const sha = /^[0-9a-f]{7,40}$/i.test(run.head_sha ?? "") ? run.head_sha.slice(0, 7) : "";
    const target = sha ? `PR #${pr.number} (${sha})` : `PR #${pr.number}`;
    const note = `${workflowName} passed on ${target} (pre-merge validation)`;
    return {
      repository: repo.id,
      name: repo.name,
      lane: "prs",
      content: `${note}\n\nSee the change · <https://github.com/${org}/${repo.name}/pull/${pr.number}>`,
    };
  }

  if (event === "pull_request" && body.action === "closed" && pullRequest?.merged === true &&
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
  const note = impactNote(markdown) ?? authorSummary(markdown) ??
    (title ? `${cleanPullRequestTitle(title)} (${actionLabel})` : "");
  const path = event === "issues" ? "issues" : event === "discussion" ? "discussions" : "pull";
  return {
    repository: repo.id,
    name: repo.name,
    lane,
    pullNumber: event === "pull_request" && actionLabel === "merged" ? number : null,
    content: `${note}\n\nSee the change · <https://github.com/${org}/${repo.name}/${path}/${number}>`,
  };
}

export default {
  async scheduled(_controller, env) {
    const feed = env.FEED.getByName("kolto-labs");
    const failures = [];
    const recovery = await feed.fetch("https://repository.internal/drain", { method: "POST" });
    if (!recovery.ok) failures.push("Repository activity queue recovery failed");
    const intros = await feed.fetch("https://repository.internal/intros", { method: "POST" });
    if (!intros.ok) failures.push("Repository thread descriptions could not all be updated");
    if (env.DISCORD_BOT_TOKEN && env.DISCORD_ACTIVITY_FORUM) {
      const response = await feed.fetch("https://repository.internal/titles", {
        method: "POST",
      });
      if (!response.ok) failures.push("Repository thread title reconciliation failed");
    }
    if (failures.length) throw new Error(failures.join("; "));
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
    if (event === "ping") {
      return env.DISCORD_BOT_TOKEN && env.DISCORD_ACTIVITY_FORUM && env.FEED
        ? env.FEED.getByName("kolto-labs").fetch("https://repository.internal/status")
        : success();
    }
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
    this.state = state;
    this.storage = state.storage;
    this.webhook = env.DISCORD_WEBHOOK_URL;
    this.org = env.GITHUB_ORG;
    this.botToken = env.DISCORD_BOT_TOKEN;
    this.forum = env.DISCORD_ACTIVITY_FORUM;
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL)");
    this.storage.transactionSync(() => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS public_receipts (delivery TEXT PRIMARY KEY, thread TEXT NOT NULL, message TEXT NOT NULL, repository INTEGER, pull_number INTEGER, has_summary INTEGER NOT NULL DEFAULT 0)");
      const columns = this.sql.exec("PRAGMA table_info(public_receipts)").toArray();
      if (!columns.some(column => column.name === "repository")) {
        this.sql.exec("ALTER TABLE public_receipts ADD COLUMN repository INTEGER");
        this.sql.exec("ALTER TABLE public_receipts ADD COLUMN pull_number INTEGER");
      }
      if (!columns.some(column => column.name === "has_summary")) {
        this.sql.exec("ALTER TABLE public_receipts ADD COLUMN has_summary INTEGER NOT NULL DEFAULT 0");
      }
      this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS public_receipts_pull ON public_receipts (repository, pull_number)");
    });
    const threadColumns = this.sql.exec("PRAGMA table_info(threads)").toArray();
    if (!threadColumns.length) {
      this.sql.exec("CREATE TABLE threads (repository INTEGER NOT NULL, lane TEXT NOT NULL, id TEXT NOT NULL, name TEXT, PRIMARY KEY(repository, lane))");
    } else if (!threadColumns.some(column => column.name === "lane")) {
      this.storage.transactionSync(() => {
        this.sql.exec("ALTER TABLE threads RENAME TO threads_legacy");
        this.sql.exec("CREATE TABLE threads (repository INTEGER NOT NULL, lane TEXT NOT NULL, id TEXT NOT NULL, name TEXT, PRIMARY KEY(repository, lane))");
        this.sql.exec("INSERT INTO threads (repository, lane, id) SELECT repository, 'prs', id FROM threads_legacy");
        this.sql.exec("DROP TABLE threads_legacy");
      });
    } else if (!threadColumns.some(column => column.name === "name")) {
      this.sql.exec("ALTER TABLE threads ADD COLUMN name TEXT");
    }
    this.sql.exec("CREATE TABLE IF NOT EXISTS thread_intros (id TEXT PRIMARY KEY)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS cadence (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), sent_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS pending_clue (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), delivery TEXT NOT NULL, content TEXT NOT NULL, ready_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS posted_clues (content TEXT PRIMARY KEY)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS github_backoff (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), retry_at INTEGER NOT NULL)");
    this.storage.transactionSync(() => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS reconcile_status (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), ran_at INTEGER NOT NULL, renamed INTEGER NOT NULL, matched INTEGER NOT NULL, skipped INTEGER NOT NULL, failed INTEGER NOT NULL, threads_json TEXT NOT NULL, last_error TEXT)");
      const statusColumns = this.sql.exec("PRAGMA table_info(reconcile_status)").toArray();
      if (!statusColumns.some(column => column.name === "last_error")) {
        this.sql.exec("ALTER TABLE reconcile_status ADD COLUMN last_error TEXT");
      }
    });
    this.storage.transactionSync(() => {
      const queueColumns = this.sql.exec("PRAGMA table_info(public_queue)").toArray();
      if (!queueColumns.length) {
        this.sql.exec("CREATE TABLE public_queue (delivery TEXT PRIMARY KEY, repository INTEGER NOT NULL, name TEXT NOT NULL, lane TEXT NOT NULL DEFAULT 'prs', content TEXT NOT NULL, pull_number INTEGER, first_at INTEGER NOT NULL, ready_at INTEGER NOT NULL, last_error TEXT)");
      } else {
        if (!queueColumns.some(column => column.name === "lane")) {
          this.sql.exec("ALTER TABLE public_queue ADD COLUMN lane TEXT NOT NULL DEFAULT 'prs'");
        }
        if (!queueColumns.some(column => column.name === "pull_number")) {
          this.sql.exec("ALTER TABLE public_queue ADD COLUMN pull_number INTEGER");
        }
        if (!queueColumns.some(column => column.name === "last_error")) {
          this.sql.exec("ALTER TABLE public_queue ADD COLUMN last_error TEXT");
        }
      }
      if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'pending_public' AND type = 'table'").toArray().length) {
        this.sql.exec(`INSERT OR IGNORE INTO public_queue (delivery, repository, name, content, first_at, ready_at)
          SELECT delivery, repository, name, content, first_at, ready_at FROM pending_public`);
        this.sql.exec("DROP TABLE pending_public");
      }
    });
  }

  async fetch(request) {
    if (request.method === "GET" && new URL(request.url).pathname === "/status") {
      const row = this.sql.exec(
        "SELECT ran_at, renamed, matched, skipped, failed, threads_json, last_error FROM reconcile_status WHERE singleton = 1",
      ).toArray()[0];
      if (!row) return new Response(null, { status: 204, headers: { "X-Kolto-Title-Reconcile": "pending" } });
      let threads = [];
      try {
        const parsed = JSON.parse(row.threads_json);
        if (Array.isArray(parsed)) threads = parsed;
      } catch {
        threads = [];
      }
      let threadsHeader = asciiJson(threads);
      while (threadsHeader.length > 3000 && threads.length > 0) {
        threads = threads.slice(0, -1);
        threadsHeader = asciiJson(threads);
      }
      return new Response(null, {
        status: 204,
        headers: {
          "X-Kolto-Title-Reconcile": asciiJson({
            at: new Date(row.ran_at).toISOString(),
            renamed: row.renamed,
            matched: row.matched,
            skipped: row.skipped,
            failed: row.failed,
            ...(row.last_error ? { lastError: row.last_error } : {}),
          }),
          "X-Kolto-Title-Reconcile-Threads": threadsHeader,
        },
      });
    }
    if (request.method === "POST" && new URL(request.url).pathname === "/titles") {
      const result = await this.reconcileTitles();
      return Response.json(result, { status: result.failed ? 502 : 200 });
    }
    if (request.method === "POST" && new URL(request.url).pathname === "/drain") {
      await this.alarm();
      return success();
    }
    if (request.method === "POST" && new URL(request.url).pathname === "/intros") {
      return this.serialize(async () => {
        const threads = this.sql.exec("SELECT repository, id FROM threads WHERE repository > 0 AND id NOT IN (SELECT id FROM thread_intros) LIMIT 10").toArray();
        let failed = 0;
        for (const { repository, id } of threads) {
          try {
            await this.backfillIntro(repository, id);
          } catch {
            failed++;
          }
        }
        return Response.json({ failed }, { status: failed ? 502 : 200 });
      });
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
    const now = Date.now();
    // Give old, unclassified retries one early recheck when the same route has since succeeded.
    this.sql.exec(`UPDATE public_queue SET ready_at = ?, last_error = 'Rechecking after a successful project delivery'
      WHERE ready_at > ? AND last_error IS NULL AND EXISTS (
        SELECT 1 FROM public_receipts AS receipt JOIN deliveries ON deliveries.id = receipt.delivery
        WHERE receipt.repository = public_queue.repository AND sent_at > public_queue.first_at
          AND sent_at >= ?
      )`, now, now, now - 10 * 60 * 1000);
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

  publicReceipt({ delivery, repository, content, pullNumber, pull_number }) {
    if (repository === workshop.repository) return;
    const resolvedPull = pullNumber !== undefined ? pullNumber
      : pull_number !== undefined ? pull_number
      : publicPullRequestNumber(content);
    return this.sql.exec(
      "SELECT thread, message, has_summary FROM public_receipts WHERE delivery = ? OR (repository = ? AND pull_number = ?)",
      delivery, repository, resolvedPull,
    ).toArray()[0];
  }

  async accept(update) {
    const { delivery, repository, name, lane = "prs", content } = update;
    const threadId = repository !== workshop.repository &&
      this.sql.exec("SELECT id FROM threads WHERE repository = ? AND lane = ?", repository, lane).toArray()[0]?.id;
    const introPresent = threadId && this.sql.exec("SELECT 1 FROM thread_intros WHERE id = ?", threadId).toArray().length;
    if (threadId && !introPresent && this.state.waitUntil) {
      this.state.waitUntil(this.serialize(() => this.backfillIntro(repository, threadId, name)).catch(() => {
        console.warn("Could not update a public repository thread description");
      }));
    }
    const receipt = this.publicReceipt(update);
    if (receipt) {
      if (!receipt.has_summary && this.state.waitUntil) {
        this.state.waitUntil(this.serialize(() => this.backfillSummary(update, receipt)).catch(() => {
          console.warn("Could not update a public pull request summary");
        }));
      }
      return new Response(null, { status: 204, headers: {
        "X-Kolto-Discord-Thread": receipt.thread,
        "X-Kolto-Discord-Message": receipt.message,
        ...(receipt.has_summary && { "X-Kolto-PR-Summary": "confirmed" }),
        ...(introPresent && threadId === receipt.thread && { "X-Kolto-Thread-Intro": "confirmed" }),
      } });
    }
    const now = Date.now();
    if (this.sql.exec("SELECT 1 FROM deliveries WHERE id = ?", delivery).toArray().length) {
      await this.schedule();
      const pending = this.sql.exec("SELECT ready_at, last_error FROM public_queue WHERE delivery = ?", delivery).toArray()[0];
      if (pending) {
        return new Response(null, { status: 202, headers: {
          "Retry-After": String(Math.max(1, Math.ceil((pending.ready_at - now) / 1000))),
          ...(pending.last_error && { "X-Kolto-Retry-Reason": pending.last_error }),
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
      this.sql.exec("INSERT OR IGNORE INTO public_queue (delivery, repository, name, lane, content, pull_number, first_at, ready_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        delivery, repository, name, lane, content, update.pullNumber ?? null, now, now);
      this.recordDelivery(delivery, now);
    });
    await this.schedule();
    return new Response(null, { status: 202 });
  }

  async publicRepository(update) {
    const now = Date.now();
    const retryAt = this.sql.exec("SELECT retry_at FROM github_backoff WHERE singleton = 1").toArray()[0]?.retry_at;
    if (retryAt > now) {
      const publicPage = await publicRepositoryPage(this.org, update).catch(() => null);
      if (publicPage) return publicPage;
      throw new DeliveryError("GitHub API rate-limit cooldown", retryAt - Date.now());
    }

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
      const checkedAt = Date.now();
      const delay = retryDelay(response, "GitHub", checkedAt);
      if (githubRateLimited(response)) {
        this.sql.exec("INSERT OR REPLACE INTO github_backoff VALUES (1, ?)", checkedAt + delay);
        const publicPage = await publicRepositoryPage(this.org, update).catch(() => null);
        if (publicPage) return publicPage;
      }
      throw new DeliveryError(`Public visibility check returned HTTP ${response.status}`, delay);
    }
    const repository = await response.json();
    return repository.id === update.repository && repository.private === false &&
      repository.visibility === "public" && repository.owner?.login?.toLowerCase() === this.org &&
      /^[\w.-]{1,100}$/.test(repository.name ?? update.name ?? "") ? repository : null;
  }

  async backfillSummary(update, receipt) {
    if (update.repository === workshop.repository ||
        !/^\d+$/.test(receipt.thread) || !/^\d+$/.test(receipt.message)) return;
    const webhook = discordWebhook(this.webhook);
    if (!webhook) return;
    const pr = publicPullRequestNumber(update.content);
    if (!pr) return;
    const link = `https://github.com/${this.org}/${update.name}/pull/${pr}`;
    webhook.pathname += `/messages/${receipt.message}`;
    webhook.searchParams.set("thread_id", receipt.thread);
    const options = { redirect: "manual", signal: AbortSignal.timeout(5000) };
    const response = await fetch(webhook, options);
    if (!response.ok) return;
    const current = await response.json();
    if (current.id !== receipt.message || current.channel_id !== receipt.thread || current.content?.includes(link)) return;
    const [embed] = current.embeds ?? [];
    if (current.embeds?.length !== 1 || (embed.url !== link && !embed.description?.includes(`(${link})`))) return;
    if (!await this.publicRepository(update)) return;

    const summary = publicPresentation(update.name, update.lane ?? "prs", update.content).message.content;
    const content = [current.content, summary].filter(Boolean).join("\n\n");
    if (content.length > 2000) return;
    const changed = await fetch(webhook, {
      ...options,
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, embeds: [], allowed_mentions: { parse: [] } }),
    });
    if (!changed.ok) throw new Error(`Updating the Discord summary returned HTTP ${changed.status}`);
    const confirmed = await changed.json();
    if (confirmed.id === receipt.message && confirmed.channel_id === receipt.thread && confirmed.content === content) {
      this.sql.exec("UPDATE public_receipts SET has_summary = 1 WHERE message = ?", receipt.message);
    }
  }

  async backfillIntro(repository, id, name) {
    if (!/^\d+$/.test(id ?? "") ||
        this.sql.exec("SELECT 1 FROM thread_intros WHERE id = ?", id).toArray().length) return;
    // An old receipt can refer to a thread that has since been replaced.
    if (!this.sql.exec("SELECT 1 FROM threads WHERE repository = ? AND id = ?", repository, id).toArray().length) return;
    const webhook = discordWebhook(this.webhook);
    if (!webhook) return;
    webhook.pathname += `/messages/${id}`;
    webhook.searchParams.set("thread_id", id);
    const options = { redirect: "manual", signal: AbortSignal.timeout(5000) };
    const response = await fetch(webhook, options);
    if (response.status === 404) return;
    if (!response.ok) throw new Error(`Reading the Discord starter returned HTTP ${response.status}`);
    const message = await response.json();
    if (message.id !== id || message.channel_id !== id) return;
    if (!name) {
      const links = [
        ...(message.embeds ?? []).map(embed => embed.url ?? ""),
        ...(message.content ?? "").split(/[\s<>]+/),
      ];
      for (const link of links) {
        const parts = link.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]{1,100})\/pull\/\d+$/i);
        if (parts?.[1].toLowerCase() === this.org) {
          name = parts[2];
          break;
        }
      }
    }
    const project = await this.publicRepository({ repository, name });
    if (!project?.name) return;
    const intro = repositoryIntro(this.org, project);
    const previous = message.content ?? "";
    const linkPrefix = `${intro.link}\n\n`;
    const existingText = previous === intro.link ? "" : previous.startsWith(linkPrefix) ? previous.slice(linkPrefix.length) : previous;
    const canAdd = !previous.includes(intro.link) || previous === intro.link || previous.startsWith(linkPrefix);
    if (canAdd) {
      const content = [intro.content, existingText].filter(Boolean).join("\n\n");
      if (content === previous) {
        if (Object.hasOwn(project, "description")) this.sql.exec("INSERT OR IGNORE INTO thread_intros VALUES (?)", id);
        return;
      }
      if (content.length > 2000) return;
      const edit = await fetch(webhook, {
        ...options,
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      });
      if (!edit.ok) throw new Error(`Updating the Discord starter returned HTTP ${edit.status}`);
      const saved = await edit.json();
      if (saved.id !== id || saved.content !== content) throw new Error("Discord did not confirm the starter description");
    }
    if (Object.hasOwn(project, "description")) {
      this.sql.exec("INSERT OR IGNORE INTO thread_intros VALUES (?)", id);
    }
  }

  async threadRepositoryName(id) {
    if (!this.webhook || !/^\d+$/.test(id ?? "")) return null;
    const webhook = discordWebhook(this.webhook);
    if (!webhook) return null;
    webhook.pathname += `/messages/${id}`;
    webhook.searchParams.set("thread_id", id);
    const response = await fetch(webhook, {
      headers: { "user-agent": discordUserAgent },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (!response?.ok) return null;
    const message = await response.json().catch(() => null);
    if (!message || message.id !== id || message.channel_id !== id) return null;
    const links = [
      ...(message.embeds ?? []).map(embed => embed.url ?? ""),
      ...(message.content ?? "").split(/[\s<>()\[\]]+/),
    ];
    for (const link of links) {
      const parts = link.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]{1,100})(?:\/(?:pull|issues|discussions)\/\d+)?$/i);
      if (parts?.[1].toLowerCase() === this.org && !/^\.{1,2}$/.test(parts[2])) {
        return parts[2];
      }
    }
    return null;
  }

  async reconcileTitles() {
    const result = { renamed: 0, matched: 0, skipped: 0, failed: 0 };
    const observed = [];
    let lastError = null;
    if (!this.botToken || !/^\d+$/.test(this.forum ?? "")) return result;
    const threads = this.sql.exec(
      "SELECT repository, lane, id, name FROM threads WHERE repository > 0",
    ).toArray();
    for (const { repository, lane, id, name } of threads) {
      try {
        if (!/^\d+$/.test(id)) {
          result.skipped++;
          continue;
        }
        const knownName = name || await this.threadRepositoryName(id);
        const project = await this.publicRepository({ repository, name: knownName ?? undefined });
        if (!project?.name) {
          result.skipped++;
          continue;
        }
        if (project.name !== name) {
          this.sql.exec("UPDATE threads SET name = ? WHERE repository = ? AND lane = ?", project.name, repository, lane);
        }
        const title = projectHeading(project.name, lane, project).threadName;
        const hasStats = Object.hasOwn(project, "stargazers_count");
        const url = `https://discord.com/api/v10/channels/${id}`;
        const send = options => fetch(url, {
          ...options,
          headers: {
            authorization: `Bot ${this.botToken}`,
            ...(options.body ? { "content-type": "application/json" } : {}),
            "user-agent": discordUserAgent,
          },
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        const response = await send({ method: "GET" });
        if (response.status === 404) {
          result.skipped++;
          continue;
        }
        if (response.status === 429) {
          lastError = "Discord rate limited thread read";
          console.warn("Discord rate limited repository thread title reconciliation");
          result.failed++;
          break;
        }
        if (!response.ok) {
          const failure = await response.json().catch(() => null);
          const code = Number.isSafeInteger(failure?.code) ? ` (Discord code ${failure.code})` : "";
          throw new Error(`Discord read returned HTTP ${response.status}${code}`);
        }
        const thread = await response.json();
        if (thread.id !== id || thread.parent_id !== this.forum || thread.type !== 11 ||
            thread.thread_metadata?.archived || thread.thread_metadata?.locked) {
          result.skipped++;
          continue;
        }
        if (thread.name === title || (!hasStats && thread.name.startsWith(`${title} · `))) {
          result.matched++;
          observed.push({ id, name: thread.name });
          continue;
        }
        const updated = await send({ method: "PATCH", body: JSON.stringify({ name: title }) });
        if (updated.status === 429) {
          lastError = "Discord rate limited thread rename";
          console.warn("Discord rate limited repository thread rename");
          result.failed++;
          break;
        }
        if (!updated.ok) {
          const failure = await updated.json().catch(() => null);
          const code = Number.isSafeInteger(failure?.code) ? ` (Discord code ${failure.code})` : "";
          throw new Error(`Discord rename returned HTTP ${updated.status}${code}`);
        }
        result.renamed++;
        observed.push({ id, name: title });
        console.log("Renamed public thread:", id, "->", title);
      } catch (error) {
        result.failed++;
        const detail = String(error?.message ?? error ?? "unknown").replace(/https?:\/\/\S+/g, "[redacted]").slice(0, 140);
        lastError = detail;
        console.warn("Repository thread title reconciliation failed:", detail);
      }
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO reconcile_status (singleton, ran_at, renamed, matched, skipped, failed, threads_json, last_error) VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
      Date.now(), result.renamed, result.matched, result.skipped, result.failed, JSON.stringify(observed), lastError,
    );
    console.log("Repository thread title reconciliation:", JSON.stringify(result));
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
          const metadata = clue || this.publicReceipt(entry) ? null : await this.publicRepository(entry);
          if (!clue && !metadata) {
            this.sql.exec("DELETE FROM public_queue WHERE delivery = ?", entry.delivery);
          } else if (!(await this.publish(entry, metadata)).ok) {
            throw new Error("Discord rejected the update");
          }
        } catch (error) {
          console.warn("Retrying queued activity:", error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[redacted]").slice(0, 160) : "unknown");
          const readyAt = Date.now() + (error instanceof DeliveryError ? error.delay : hour);
          if (clue) this.sql.exec("UPDATE pending_clue SET ready_at = ? WHERE singleton = 1", readyAt);
          else this.sql.exec("UPDATE public_queue SET ready_at = ?, last_error = ? WHERE delivery = ?",
            readyAt, error instanceof DeliveryError ? error.message : "Unexpected delivery failure", entry.delivery);
        }
      }
      await this.schedule();
    });
  }

  async publish({ delivery, repository, name, lane = "prs", content, pull_number }, metadata) {
    const { threadName, message: payload } = metadata
      ? publicPresentation(name, lane, content, metadata)
      : { threadName: name, message: { content } };
    const webhook = discordWebhook(this.webhook);
    if (!webhook) return new Response(null, { status: 503 });
    webhook.searchParams.set("wait", "true");
    const thread = this.sql.exec("SELECT id FROM threads WHERE repository = ? AND lane = ?", repository, lane).toArray()[0]?.id;
    if (thread) webhook.searchParams.set("thread_id", thread);
    const intro = !thread && metadata
      ? repositoryIntro(this.org, { ...metadata, name: metadata.name ?? name })
      : null;
    const result = await fetch(webhook, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": discordUserAgent,
      },
      body: JSON.stringify({
        ...payload,
        ...(intro && { content: [intro.content, payload.content].filter(Boolean).join("\n\n") }),
        allowed_mentions: { parse: [] },
        flags: suppressNotifications,
        ...(!thread && { thread_name: threadName }),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!result.ok) {
      const failure = await result.json().catch(() => null);
      const code = Number.isSafeInteger(failure?.code) ? ` (Discord code ${failure.code})` : "";
      if (thread && failure?.code === 10003) {
        this.sql.exec("DELETE FROM threads WHERE repository = ? AND lane = ?", repository, lane);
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
      const repoName = repository === workshop.repository ? null : (metadata?.name ?? name ?? null);
      if (!thread) {
        this.sql.exec("INSERT INTO threads (repository, lane, id, name) VALUES (?, ?, ?, ?)",
          repository, lane, message.channel_id, repoName);
        if (intro && Object.hasOwn(metadata, "description")) {
          this.sql.exec("INSERT OR IGNORE INTO thread_intros VALUES (?)", message.channel_id);
        }
      } else if (repoName) {
        this.sql.exec("UPDATE threads SET name = ? WHERE repository = ? AND lane = ? AND (name IS NULL OR name != ?)",
          repoName, repository, lane, repoName);
      }
      const now = Date.now();
      this.recordDelivery(delivery, now);
      if (repository === workshop.repository) {
        this.sql.exec("INSERT OR REPLACE INTO cadence VALUES (1, ?)", now);
        if (content !== privateActivity) this.sql.exec("INSERT INTO posted_clues VALUES (?)", content);
        this.sql.exec("DELETE FROM pending_clue WHERE singleton = 1");
      } else {
        if (/^\d+$/.test(message.id ?? "")) {
          const resolvedPull = pull_number !== undefined ? pull_number : publicPullRequestNumber(content);
          this.sql.exec("INSERT OR REPLACE INTO public_receipts (delivery, thread, message, repository, pull_number, has_summary) VALUES (?, ?, ?, ?, ?, 1)",
            delivery, message.channel_id ?? thread, message.id, repository, resolvedPull);
        }
        this.sql.exec("DELETE FROM public_queue WHERE delivery = ?", delivery);
      }
    });
    return success();
  }

  recordDelivery(delivery, now) {
    this.sql.exec("DELETE FROM public_receipts WHERE delivery IN (SELECT id FROM deliveries WHERE sent_at < ?)",
      now - completedDeliveryLifetime);
    this.sql.exec("DELETE FROM deliveries WHERE sent_at < ?", now - completedDeliveryLifetime);
    this.sql.exec("INSERT INTO deliveries (id, sent_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET sent_at = excluded.sent_at", delivery, now);
  }
}

export { eventUpdate, publicPresentation, publicPullRequestNumber };
