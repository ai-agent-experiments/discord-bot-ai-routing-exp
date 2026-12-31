"""Idea intake for turning public feedback into reviewable coding jobs."""

import re
from dataclasses import dataclass

from .contracts import AgentMessage, IdeaJob, IdeaJobQueue


@dataclass
class IdeaIntake:
    """Create a queued, reviewable job from an ideas-and-feedback message.

    Queue adapters decide whether a job becomes a GitHub issue, a harness
    thread, or a dry-run proposal. This class never executes code by itself.
    """

    channel_ids: frozenset[str]
    queue: IdeaJobQueue

    async def accept(self, message: AgentMessage) -> str | None:
        if message.is_bot or message.channel_id not in self.channel_ids:
            return None
        body = re.sub(r"\s+", " ", message.content).strip()
        if len(body) < 12:
            return None
        title = body.split(".", 1)[0][:120].strip()
        job = IdeaJob(
            source_message_id=message.id,
            author_id=message.author_id,
            channel_id=message.channel_id,
            title=title or "Community idea",
            body=body,
            metadata={"requires_review": True, "source": "discord"},
        )
        return await self.queue.enqueue(job)
