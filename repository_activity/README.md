# Kolto Labs repository activity

The Cloudflare Worker verifies signed GitHub organization webhook deliveries. It routes public pull requests, issues, and discussions into a small set of Discord forum posts instead of creating a new post for every event. Each user-facing project has three lanes, named `PRs`, `Bugs`, and `Discussion`. A repository reuses the lane post for follow-ups, so a busy project does not flood the server.

The feed queues one public update per eligible event. Opened, reopened, and merged pull requests go to `PRs`, along with passing public PR `workflow_run` validations (marked `(pre-merge validation)` with a `✅` icon). Issues carrying `bug`, `defect`, or `regression` go to `Bugs`. Other issues and newly created GitHub Discussions go to `Discussion`. `ModSync.rs` is included alongside the other public Kolto Labs repositories. Updates for the same repository and lane are posted as replies in the existing thread. Before publishing a queued public update, the relay verifies that the repository is still publicly accessible and belongs to Kolto Labs. During a GitHub API cooldown, it can use the public GitHub repository page when the repository ID, full name, and public flag match. The first post includes the repository's GitHub About description when available and a link to the repository. The relay fills in missing introductions on the opening messages it owns, preserving the first update and later replies. Each public update puts a concise summary in the message text, followed by a direct GitHub link. The relay uses a maintainer's Discord update paragraph, then a usable line from the Summary or What changed section, then the public title and event state. It suppresses desktop and mobile push notifications, disables mentions, and adds a short explanation for common technical terms when useful. The project name, icon, lane, and relevant metadata (such as GitHub stars) live in the thread title. Shared implementation repositories can be mapped under their end-user project (`bioware-formats` is tracked under KotOR MCP). Releases, unrelated issue events, failed or non-PR workflow runs, private workflow runs, and events with inconsistent repository visibility are ignored.

## Private work

Private merges use a shared **Workshop notes** post after a randomized 12–36 hour delay, with at least 48 hours between private updates. The default text describes general progress. Maintainers may optionally use one of the labels below to choose a prewritten public clue that better fits the work.

- `discord-hint-fewer-steps`
- `discord-hint-mix-and-match`
- `discord-hint-closer-look`

The relay publishes each reviewed clue once and queues one private update at a time. It never puts private PR titles, text, author information, URLs, branches, or repository identity into a Discord post. GitHub sends the signed raw event to Cloudflare so the Worker can filter it before passing a post to the feed.

## Deployment

1. Run `node --test worker.test.mjs` and `wrangler deploy`.
2. Use the GitHub organization-owner account. For GitHub CLI OAuth, `gh auth refresh -h github.com -s admin:org_hook` adds the organization webhook scope if it is missing. An installation or fine-grained token needs organization **Webhooks: write**.
3. Generate a random signing secret. Store it as the Worker’s `GITHUB_WEBHOOK_SECRET` and use the same value in the organization webhook’s secret field. Configure JSON, TLS verification, and the `pull_request`, `issues`, `discussion`, and `workflow_run` events at the Worker's `/github` endpoint. Stage the hook inactive while Discord delivery is unconfigured.
4. Create an incoming webhook for the Kolto Labs repository-activity forum. Store its URL as the Worker’s `DISCORD_WEBHOOK_URL`. Keep both secrets out of logs and source.
5. Verify a GitHub ping returns 204, enable the organization hook, and verify delivery to Discord. A GitHub ping checks signing and routing without producing a Discord message. Confirm a post separately and check GitHub's delivery record.

The Worker returns HTTP 202 when it durably queues an eligible merge. For rate limits, the alarm uses the retry time from GitHub or Discord. Other transient errors retry after an hour. GitHub supports manual redelivery for ingestion failures. The Worker keeps delivery IDs and public repository/PR pairs for deduplication, and forum post IDs for reuse. A signed redelivery for a posted public PR returns its Discord thread and message IDs. A public PR that is still queued returns HTTP 202 with the time until its next attempt.

## Automated title updates

The Worker reconciles existing repository threads every 15 minutes. Set
`DISCORD_ACTIVITY_FORUM` to the destination forum ID and install a dedicated
bot with View Channel, Send Messages in Threads and Manage Threads scoped to
that forum. Set its credential with `wrangler secret put DISCORD_BOT_TOKEN`.
The existing webhook continues to post announcements. The bot handles title
changes, preserving the thread ID and replies.

The reconciliation checks current repository visibility and verifies each
thread's ID, type, parent forum, and active (non-archived/unlocked) state
before changing a title. Dynamic titles pick an intuitive emoji for each
project and include compact GitHub star counts (`⭐ N`) and archived status
only when present, staying within Discord's 100-character limit. Private notes
and threads outside the configured forum are skipped. An
unavailable bot credential leaves posting available while title reconciliation
is disabled.
