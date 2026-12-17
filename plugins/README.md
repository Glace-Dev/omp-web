# Efficiency Router Extension

Installed at `C:\Users\PIUYI\.omp\agent\extensions\efficiency-router.ts`.

Commands:
- `/effort auto`: route short, clear questions to low effort and explicit implementation/refactor tasks to high effort.
- `/effort fast`: low effort, up to 3 searches, repeated-call checks, plus stricter visible-thinking limits.
- `/effort deep`: high effort, unlimited search, and wider per-response thinking limits for long tasks.
- `/effort continue`: resubmit the last prompt at high effort without current-turn fast limits.

Every mode receives work rules about scope, asking on blocking ambiguity, separating evidence from assumptions, concise comments, and stopping after acceptance criteria. All modes have a visible-thinking watchdog: fast uses 2,500 characters / 3 reversal markers / 2 minutes; other modes use 12,000 characters / 6 markers / 8 minutes per assistant response. It only meters providers that emit `thinking_delta`. Package/environment setup commands are blocked unless the user asked for setup. Comment enforcement blocks code-comment lines over 180 characters and supplies concise-comment guidance to writes/edits.
