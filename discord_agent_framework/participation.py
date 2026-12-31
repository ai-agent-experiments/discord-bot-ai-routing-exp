"""Conservative, surface-neutral participation policy."""

import re
from dataclasses import dataclass
from time import monotonic

from .contracts import AgentMessage, ParticipationDecision


@dataclass
class ParticipationPolicy:
    """Decide whether an agent should enter a conversation.

    Direct mentions and replies are explicit requests. Unaddressed messages
    require a readable public room, a question signal, and no competing human
    answer. Cooldown applies only to unsolicited participation.
    """

    enabled: bool = True
    question_pattern: str = r"\b(?:why|how|what|who|help|explain|suggest|ideas?|thoughts?|can|could|should)\b"
    cooldown_seconds: float = 60.0

    def __post_init__(self) -> None:
        self._question_re = re.compile(self.question_pattern, re.IGNORECASE)
        self._last_unsolicited: dict[str, float] = {}

    def decide(
        self,
        message: AgentMessage,
        *,
        competing_human_reply: bool = False,
        now: float | None = None,
    ) -> ParticipationDecision:
        if not self.enabled:
            return ParticipationDecision(False, "disabled")
        if message.is_bot or not message.content.strip():
            return ParticipationDecision(False, "empty-or-bot")
        explicit = message.direct_mention or message.reply_to_id is not None
        if not message.public and not explicit:
            return ParticipationDecision(False, "private-unaddressed")
        if competing_human_reply and not explicit:
            return ParticipationDecision(False, "human-replied-first")
        if not explicit and not ("?" in message.content or self._question_re.search(message.content)):
            return ParticipationDecision(False, "no-question-signal", wait_for_humans=True)
        current = monotonic() if now is None else now
        last = self._last_unsolicited.get(message.author_id)
        if not explicit and last is not None and current - last < self.cooldown_seconds:
            return ParticipationDecision(False, "cooldown", wait_for_humans=True)
        if not explicit:
            self._last_unsolicited[message.author_id] = current
        return ParticipationDecision(True, "explicit-request" if explicit else "unaddressed-question")
