# Efficiency Router Extension

Installed at `C:\Users\PIUYI\.omp\agent\extensions\efficiency-router.ts`.

Commands:
- `/effort auto`: choose a thinking level only. Short questions may use low effort; explicit implementation/refactor prompts use high effort. Auto mode never installs a fast-mode watchdog and never aborts a response.
- `/effort fast`: low effort with up to 3 searches, repeated-call checks, and loop guidance. It does not abort the response.
- `/effort deep`: high effort and unlimited search, without the fast-mode checks.
- `/effort continue`: resubmit the last prompt at high effort without current-turn fast limits.

Every mode receives work rules about scope, asking on blocking ambiguity, separating evidence from assumptions, concise comments, and stopping after acceptance criteria. When fast mode detects repeated self-reconsideration or visible thinking exceeds 120 seconds, it injects one hidden internal steering message that asks the model to stop investigating and reply with verified facts, the unresolved contradiction, the reason for looping, and one question for the user. The model must not call another tool and must wait for the user's answer. The same summary-and-question request is sent after two consecutive blocked tool calls. Fast mode never calls `abort()`.

The watchdog only meters providers that emit `thinking_delta`; hidden reasoning cannot be observed by the extension. Package/environment setup commands are blocked in every mode unless the user asked for setup. Comment enforcement blocks code-comment lines over 180 characters and supplies concise-comment guidance to writes/edits.
