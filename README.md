# Loop engineering POC: stuck capture recovery

A self-running agent loop that finds captures stuck in the Track3D upload/processing
pipeline, diagnoses them, fixes what it safely can, escalates the rest to Slack, and
stops on its own. Built to demo the talk *Stop Prompting, Start Looping*.

## Run it

```bash
npm install
npm run loop:offline          # no API key: scripted runbook stands in for the model
ANTHROPIC_API_KEY=... npm run loop   # the real thing: Claude reasons each round
npm test                      # loop, verifier, and guardrail tests
```

The pipeline is simulated (`src/sim/world.ts`) with five deterministic failure modes, so the
demo behaves the same every time:

| Capture | What's actually wrong | Correct loop behaviour |
|---|---|---|
| CAP-101 | Worker timed out, message dead-lettered | Requeue → verified fixed |
| CAP-102 | Phone never resumed background upload (52h offline) | Escalate; server can't fix it |
| CAP-103 | Video container is corrupt | Requeue fails → memory → escalate, never a 3rd retry |
| CAP-104 | Upload is slow but alive | Leave it alone; it finishes |
| CAP-105 | SQS enqueue was lost after upload | Requeue → verified fixed |

## The six pieces, and where they live

| Loop piece | File | Who writes it |
|---|---|---|
| Trigger | `src/loop/runner.ts` (`runLoop`, round loop) | Engineer |
| Spec (goal + stop rules) | `spec/stuck-captures.spec.md` | Engineer |
| Skill (know-how) | `skills/capture-triage/SKILL.md` | Engineer |
| Hands (MCP tools) | `src/mcp/server.ts` | Engineer |
| Brain | `src/loop/agent.ts` + `models/anthropic.ts` | Claude, at runtime |
| Verifier | `src/loop/verifier.ts` | Engineer |
| Memory | `src/loop/memory.ts` → `.loop/memory.json` | The loop |
| Guardrails | `src/loop/gate.ts` | Engineer |

The key design rule: **the spec tells the model the rules; the gate enforces them in code.**
The model is never trusted to respect a budget, a retry limit, or a scope on its own.

## The four hard questions, answered in code

| Question | Answer | Where |
|---|---|---|
| When does it stop? | Queue clear, 5 rounds max, 2 rounds of no progress, 8 turns per round; whatever is left gets escalated | `runner.ts` |
| Who checks the work? | Code re-reads system state; a claim without proof is rejected | `verifier.ts` |
| What does it cost? | 200k tokens per run, 10 actions per round, both hard stops | `agent.ts`, `gate.ts` |
| Does it remember? | Every attempt and verdict is saved; 2 failed requeues block a 3rd | `memory.ts`, `gate.ts` |

## Going to production

Replace `World` with adapters over Mongoose, S3 `HeadObject`, and SQS DLQ reads; keep the MCP
tool names and shapes. Replace `sim_advance_time` with real elapsed time (run the loop on a
schedule: ECS scheduled task, or `/loop` in Claude Code using `.mcp.json` and the skill folder).
Ship logs to SigNoz. Keep the gate, the verifier, and the stop rules exactly as they are.
