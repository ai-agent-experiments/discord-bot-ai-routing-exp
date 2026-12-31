"""Small ports owned by the agent framework.

Adapters for Discord, web UIs, Activities, and coding harnesses implement these
ports. The framework deliberately does not import a Discord SDK or a product
persona.
"""

from dataclasses import dataclass, field
from typing import Any, Mapping, Protocol, Sequence


@dataclass(frozen=True)
class AgentMessage:
    id: str
    author_id: str
    content: str
    channel_id: str
    guild_id: str | None = None
    reply_to_id: str | None = None
    direct_mention: bool = False
    is_bot: bool = False
    public: bool = True
    metadata: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ParticipationDecision:
    should_reply: bool
    reason: str
    wait_for_humans: bool = False


@dataclass(frozen=True)
class IdeaJob:
    source_message_id: str
    author_id: str
    channel_id: str
    title: str
    body: str
    metadata: Mapping[str, Any] = field(default_factory=dict)


class ModelGateway(Protocol):
    async def complete(self, *, conversation_id: str, prompt: str, metadata: Mapping[str, Any]) -> str: ...


class ConversationStore(Protocol):
    async def append(self, *, conversation_id: str, message: AgentMessage) -> None: ...

    async def recent(self, *, conversation_id: str, limit: int = 32) -> Sequence[AgentMessage]: ...


class MessageSink(Protocol):
    async def reply(self, message: AgentMessage, content: str) -> None: ...


class IdeaJobQueue(Protocol):
    async def enqueue(self, job: IdeaJob) -> str: ...
