"""Product-neutral Kolto wiring around the shared agent framework."""

from dataclasses import dataclass
from typing import Mapping

from discord_agent_framework import AgentMessage, ModelGateway, ParticipationPolicy


@dataclass(frozen=True)
class KoltoBotIdentity:
    """Brand metadata only. Product behavior belongs to the downstream bot."""

    name: str
    description: str
    avatar_url: str | None = None
    tags: tuple[str, ...] = ()


@dataclass
class KoltoRuntime:
    """Shared runtime policy used by Trask, HK-86, and Pazaak adapters."""

    identity: KoltoBotIdentity
    gateway: ModelGateway
    participation: ParticipationPolicy
    metadata: Mapping[str, str]

    def can_enter(self, message: AgentMessage, *, competing_human_reply: bool = False) -> bool:
        return self.participation.decide(
            message, competing_human_reply=competing_human_reply
        ).should_reply
