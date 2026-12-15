# Spec: Stuck capture recovery loop

## Goal
Every capture that has not reached `completed` within 8 hours of its last update
ends each round in exactly one of these states:
- **fixed**: verified `completed` after a recovery action
- **waiting**: upload is still making measurable progress
- **escalated**: handed to an engineer on Slack with a complete diagnosis

## Definition of done (per round)
- Every stuck capture listed at the start of the round appears in the round report.
- Every report entry names the root cause in one sentence, backed by tool evidence.

## Allowed actions
- Read anything: capture records, S3 object metadata, dead-letter queue, upload progress.
- `requeue_capture` only when the source file exists in S3 AND the capture is not marked do-not-retry.
- `escalate_capture` when the cause is outside what the loop can fix.

## Forbidden
- Deleting or overwriting any capture, file, or queue message.
- Requeueing the same capture more than 2 times in total.
- Guessing a root cause without evidence from at least one tool call.

## Stop rules
- Queue clear: no open stuck captures remain → stop.
- Budget: at most 10 mutating actions and 8 model turns per round, 5 rounds and 200k model tokens per run.
- No progress: two consecutive rounds with no state change → stop and escalate the remainder.
