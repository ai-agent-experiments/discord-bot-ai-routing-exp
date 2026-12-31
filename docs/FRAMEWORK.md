# Discord Agent Framework

`discord_agent_framework` is the reusable core for connecting coding harnesses
to Discord, web UIs, Activities, and future surfaces. It contains ports and
policies, not KOTOR names or Discord SDK objects.

## Responsibilities

- `contracts.py` owns the message, model, conversation, output, and idea-job
  contracts.
- `participation.py` implements quiet participation. Direct mentions and
  replies are explicit requests. Unaddressed messages need a question signal,
  remain public, and yield to a human answer.
- `ideas.py` turns a message in configured ideas-and-feedback channels into a
  reviewable queue job. The queue adapter decides how a harness receives it.

The framework does not execute repository changes automatically. A downstream
adapter must preserve dry-run, review, approval, audit, and rollback controls.

## Downstream shape

`kolto-labs/cantina` is the Kolto adapter. It supplies Discord wiring, personas,
source policy, and commands for Trask, HK-86, and Pazaak. Those products depend
on Cantina and the framework. The framework never imports Cantina or a product.
