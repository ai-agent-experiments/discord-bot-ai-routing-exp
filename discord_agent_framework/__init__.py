"""Reusable, delivery-neutral contracts for Discord-connected coding agents."""

from .contracts import (
    AgentMessage,
    ConversationStore,
    IdeaJob,
    IdeaJobQueue,
    MessageSink,
    ModelGateway,
    ParticipationDecision,
)
from .ideas import IdeaIntake
from .participation import ParticipationPolicy

__all__ = [
    "AgentMessage",
    "ConversationStore",
    "IdeaIntake",
    "IdeaJob",
    "IdeaJobQueue",
    "MessageSink",
    "ModelGateway",
    "ParticipationDecision",
    "ParticipationPolicy",
]
