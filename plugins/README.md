# Efficiency Router Extension

Installed at `C:\Users\PIUYI\.omp\agent\extensions\efficiency-router.ts`.

Commands:
- `/effort auto`: route short, clear questions to low effort and explicit implementation/refactor tasks to high effort.
- `/effort fast`: low effort, up to 3 searches, repeated-call checks, plus stricter visible-thinking limits.
- `/effort deep`: high effort and unlimited search; the fast-mode thinking watchdog is disabled.
- `/effort continue`: resubmit the last prompt at high effort without current-turn fast limits.

Every mode receives work rules about scope, asking on blocking ambiguity, separating evidence from assumptions, concise comments, and stopping after acceptance criteria. Only fast mode has a visible-thinking watchdog: 2,500 characters / 3 reversal markers / 2 minutes per assistant response. Auto-routed long tasks and deep mode are never aborted by these limits. The watchdog only meters providers that emit `thinking_delta`; an abort reason remains in the extension status bar until the next prompt. Package/environment setup commands are blocked in every mode unless the user asked for setup; outside fast mode a block does not abort the response. Only fast mode aborts after two consecutive blocked tool calls. Comment enforcement blocks code-comment lines over 180 characters and supplies concise-comment guidance to writes/edits.
