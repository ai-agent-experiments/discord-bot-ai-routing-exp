# Discord agent contract

This document is the shared contract for the reusable Discord agent framework. A
project-specific bot (for example Trask in Cantina) supplies its persona,
retrieval source, tools, and channel policy; the framework supplies Discord
transport, conversations, participation, persistence, routing, and review.

## What the archived direction establishes

The recovered project notes and the current implementation agree on a narrow,
useful participation model:

- A direct mention, reply to the bot, slash command, or managed conversation
  always gets an answer when the gateway is available.
- In ordinary public conversation, the bot listens first and joins only for a
  clear unanswered question, an invitation, or a concrete correction. It must
  not compete with a human who is already answering, echo an acknowledgement,
  or manufacture a reason to speak.
- Ambient output is explicitly allowed to be `[SILENT]`. A silence is a
  successful decision and is not retried as chatter.
- Responses are short and conversational by default. Detail is requested by
  the member or moved into a managed thread. The answer follows the member's
  language and does not expose credentials or private-repository details.
- Every answer is visibly attributed to the bot, and source-backed answers cite
  the source. A weak retrieval result produces a cautious limitation instead
  of an invented answer.
- Public project updates can explain the useful outcome and why it matters.
  Private-repository updates use a deliberately vague, non-sensitive summary.
  They never disclose filenames, secrets, private URLs, member data, or
  implementation details that would identify confidential work.

These are behavioral requirements, not evidence that a particular production
identity is currently online. Live Discord state must be checked separately.

## Activation policy

The reusable framework has four activation levels: `off`, `quiet`, `balanced`,
and `lively`. `quiet` is the default. The minimum policy is:

1. Normalize a message and record it before deciding.
2. Ignore bot-authored messages, excluded channels, private channels the bot
   cannot read, and messages addressed to another person.
3. For an unanswered question or explicit invitation, wait for the configured
   pause. Reset the timer when new messages arrive.
4. Apply a per-room cooldown so the bot cannot dominate a busy channel.
5. Ask the model to return `[SILENT]` when the contribution would interrupt,
   repeat an existing answer, or add no concrete value.
6. Persist the source message, decision, answer, and delivery result so a
   restart cannot duplicate a reply.

Public forum and news threads are public conversations too. Permission checks
are made against the actual thread, so a private thread remains private. This
is important because Discord delivers all thread messages through the same
message event and a type check limited to `TextChannel` silently disables the
feature in forums.

## Harness workflow for ideas and feedback

`ideas-and-feedback` should be configured as an explicit maintenance intake,
not as a general-purpose ambient channel. A member's post creates a reviewed
proposal card and a private agent job. The job may inspect, plan, and produce a
patch proposal, but it cannot deploy, publish, or change credentials without
an authorized review. Follow-up messages stay attached to the same job and
show progress in the thread. A human can edit, approve, dismiss, or cancel the
proposal. This preserves the useful real-time collaboration pattern while
keeping a public suggestion from becoming an unreviewed code execution.

The framework owns that lifecycle. Cantina should only provide Kolto Labs
routing, project classification, Trask knowledge sources, and branded copy.
Pazaak and other game bots should be independent profiles that consume the
same transport and persistence contracts rather than being embedded in the
framework.

## Architecture boundary

The reusable package is responsible for Discord gateway and interaction
handling, room-scoped history, message edit/delete reconciliation, participation
policy, model routing, tool allowlists, durable event telemetry, review cards,
and authenticated operator controls. It must not import KOTOR names, Trask
knowledge, Sith Holocron artwork, or a particular guild/channel ID.

Cantina is the project adapter. It supplies the Kolto Labs guild policy,
Trask's persona and retrieval adapter (including Holovec), approved sources,
private/public announcement redaction, channel mappings, and branded assets.
A future project should be able to provide an equivalent adapter without
forking the Discord event loop or dashboard.

## Evidence and limits

The archived Discord exports are private research material. Search hits and
summaries are evidence of prior intent, not proof of current deployment. The
repository's README and configuration are the current executable contract;
external GitHub repositories named in planning notes must be fetched and
reviewed before claims about their present contents. This keeps recovered
intent, implementation state, and live Discord verification distinct.
