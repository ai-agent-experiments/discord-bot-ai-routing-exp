"""Unit tests for discord_agent_framework and public channel eligibility."""

import unittest
from types import SimpleNamespace

from discord_agent_framework import AgentMessage, IdeaIntake, IdeaJob, ParticipationPolicy
from together_ai.bot import publicly_readable


class _MemoryQueue:
    def __init__(self) -> None:
        self.jobs: list[IdeaJob] = []

    async def enqueue(self, job: IdeaJob) -> str:
        self.jobs.append(job)
        return f"job-{len(self.jobs)}"


class ParticipationPolicyTests(unittest.TestCase):
    def test_first_unsolicited_question_at_zero_now_is_not_cooldown(self) -> None:
        policy = ParticipationPolicy(cooldown_seconds=60.0)
        msg = AgentMessage(id="1", author_id="u1", content="Is this working?", channel_id="c1")
        decision = policy.decide(msg, now=0.0)
        self.assertTrue(decision.should_reply)
        self.assertEqual(decision.reason, "unaddressed-question")

        second = policy.decide(msg, now=10.0)
        self.assertFalse(second.should_reply)
        self.assertEqual(second.reason, "cooldown")

        after = policy.decide(msg, now=60.0)
        self.assertTrue(after.should_reply)

    def test_explicit_mention_bypasses_cooldown_and_private_room(self) -> None:
        policy = ParticipationPolicy(cooldown_seconds=60.0)
        unsolicited = AgentMessage(id="1", author_id="u1", content="How does this work?", channel_id="c1")
        self.assertTrue(policy.decide(unsolicited, now=100.0).should_reply)

        mention = AgentMessage(
            id="2",
            author_id="u1",
            content="ping",
            channel_id="c1",
            direct_mention=True,
            public=False,
        )
        decision = policy.decide(mention, now=105.0)
        self.assertTrue(decision.should_reply)
        self.assertEqual(decision.reason, "explicit-request")

    def test_competing_human_reply_suppresses_unaddressed_message(self) -> None:
        policy = ParticipationPolicy()
        msg = AgentMessage(id="1", author_id="u1", content="How do I build this?", channel_id="c1")
        decision = policy.decide(msg, competing_human_reply=True, now=100.0)
        self.assertFalse(decision.should_reply)
        self.assertEqual(decision.reason, "human-replied-first")

    def test_non_question_statement_waits_for_humans(self) -> None:
        policy = ParticipationPolicy()
        msg = AgentMessage(id="1", author_id="u1", content="Just pushed a commit to main.", channel_id="c1")
        decision = policy.decide(msg, now=100.0)
        self.assertFalse(decision.should_reply)
        self.assertTrue(decision.wait_for_humans)
        self.assertEqual(decision.reason, "no-question-signal")


class IdeaIntakeTests(unittest.IsolatedAsyncioTestCase):
    async def test_accepts_public_idea_in_configured_channel(self) -> None:
        queue = _MemoryQueue()
        intake = IdeaIntake(channel_ids=frozenset({"ideas"}), queue=queue)

        ignored_channel = await intake.accept(
            AgentMessage(id="1", author_id="u1", content="Add a /status command for workers.", channel_id="general")
        )
        self.assertIsNone(ignored_channel)

        short_msg = await intake.accept(
            AgentMessage(id="2", author_id="u1", content="too short", channel_id="ideas")
        )
        self.assertIsNone(short_msg)

        job_id = await intake.accept(
            AgentMessage(
                id="3",
                author_id="u1",
                content="  Add a dry-run preview mode. Show diffs before applying.  ",
                channel_id="ideas",
            )
        )
        self.assertEqual(job_id, "job-1")
        self.assertEqual(len(queue.jobs), 1)
        self.assertEqual(queue.jobs[0].title, "Add a dry-run preview mode")
        self.assertEqual(queue.jobs[0].metadata["requires_review"], True)


class PubliclyReadableTests(unittest.TestCase):
    def test_handles_threads_and_missing_guild(self) -> None:
        guild = SimpleNamespace(default_role=object())
        readable_thread = SimpleNamespace(permissions_for=lambda _role: SimpleNamespace(view_channel=True))
        private_thread = SimpleNamespace(permissions_for=lambda _role: SimpleNamespace(view_channel=False))

        self.assertTrue(publicly_readable(readable_thread, guild))
        self.assertFalse(publicly_readable(private_thread, guild))
        self.assertFalse(publicly_readable(readable_thread, None))
        self.assertFalse(publicly_readable(None, guild))


if __name__ == "__main__":
    unittest.main()
