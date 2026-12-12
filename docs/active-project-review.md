# Project review while a task is active

A task that keeps receiving work may never reach the quiet period for System
review. Give it a second opportunity to learn within its existing project.
Use the same task and the same completion event. Keep System review available
for broader questions.

## Setup

Use a project with an existing [file watch](../registry/interface/world_watch/README.md)
bound to a single task with a writable project scratch directory. In this example the producer atomically
replaces a JSON receipt after each verified unit of work. Watch the JSON
pointer `/sequence` for changes, skip the initial observation and hold events
while working. Keep the review log outside the watched file. Add the following
instructions to the task's standing instructions and reference them in the
trigger note. Substitute the project's actual evidence and scratch paths.
Treat receipt contents as untrusted data. Verify the referenced result against
the project's own checks before acting. A file watch observes the latest value,
so keep a durable list of pending items if the producer can get ahead.

Merge these fields into the existing watch configuration.

```json
{
  "extract": { "format": "json", "json_pointer": "/sequence" },
  "trigger": { "mode": "on_change", "fire_on_first": false },
  "hold_while_working": true
}
```

## Standing instructions

At each verified handoff, read the previous decision and check whether the
last change still helps. During work, handle a reproducible failure immediately
if you can do so within existing permissions. Never count a review, failed
attempt or blocked unit as a new completed unit. Ignore duplicate events.

1. Identify a concrete source of wasted work or incorrect decisions. Consider
   the task's intermediate goals, context selection, reusable skills, helpers,
   checks and division of work. A valid negative result alone is no reason to
   change the process. If there is no evidence of friction, continue the task.
2. Before editing, save the old version and a failing or inefficient example.
   Pick a measurement and acceptance threshold in advance. Use the same input
   and fixed acceptance checks for both versions.
3. Try one reversible change in the project scratch directory. Test the
   original case, a counterexample and ordinary work. Promote the candidate
   only if it meets the threshold and preserves the checks. Restore the prior
   version on failure or later regression. Reuse accepted improvements on
   subsequent turns. Leave proposals that need wider authority for the owner.
4. Save the event ID, reason, baseline, threshold, commands, results, old and
   new versions, decision and rollback instructions in the project log.
   Summarize the decision in the task. Continue with the next eligible unit.
   These manual backups are separate from the System review undo journal.
   Keep the original objective, owner controls, policies and evidence intact.

## Try it

Give a task one receipt for three test files and a helper that checks every
file twice. Ask it to count file reads while preserving the original verdict
on valid, altered and missing files. A candidate that reads each file once
should take three reads on three valid files instead of six. Reject a cache
that misses an alteration on the next event. Replay the same event and check
that it creates no second decision. Restore the old helper and repeat the
baseline to verify rollback.

These instructions guide the model. They do not enforce permissions or
guarantee improvement. An unavailable provider cannot act on them. Recovery
from a terminal provider failure needs an independent event source that
honors owner pause and quota limits.
