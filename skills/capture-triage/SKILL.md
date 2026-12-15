---
name: capture-triage
description: How Track3D engineers diagnose a capture stuck in the upload/processing pipeline. Use whenever a capture has not completed within 8 hours.
---

# Capture triage runbook

A capture moves: mobile upload → S3 → SQS message → processing worker → `completed`.
A stuck capture broke at one of those hops. Find the hop, then act.

## Diagnose in this order
1. `get_capture` — read status, hours since update, requeue count.
2. `get_upload_progress` — if bytes moved since the last check, the upload is alive.
   It is slow, not stuck. Report `waiting`. Do not touch it.
3. `check_s3_object` — is the source file in S3?
   - Missing and the device has been offline over 24h → the mobile client never
     resumed the background upload. Nothing server-side can fix this. Escalate and
     ask the site team to reopen the app on that device.
4. `check_dlq` — is there a dead-lettered message for this capture?
   - File in S3 + message in DLQ → the worker failed. Requeue once.
   - File in S3 + no message anywhere + status `uploaded` → the enqueue was lost.
     Requeue.

## Repeated failures
If a capture already failed verification after a requeue, read the DLQ error reason.
`corrupt` or `invalid` reasons mean requeueing will never help: escalate with the
reason so a human can ask for a re-capture.

## Writing an escalation
One line of cause, then the evidence: status, S3 result, DLQ reason, device last seen.
An engineer should be able to act without opening any dashboard.
