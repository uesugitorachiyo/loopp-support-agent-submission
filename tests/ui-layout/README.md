# Offline UI layout checks

This separate entry renders the production React `App` with synthetic presentation state and a local session stub. It makes no provider, account, payment or messaging request. Real microphone access is disabled here. It is not imported by the production client and is not evidence of speech quality, RAG correctness, billing, persistence or hosted acceptance.

Run from the repository root:

```powershell
npx vite --config tests/ui-layout/vite.config.ts
```

Open `http://127.0.0.1:8820/` in the Codex in-app browser. The listener is loopback-only. Environment loading is off; private files, environment files and Git metadata are denied by the fixture server.

Use the `state` query parameter: `empty`, `normal`, `stress`, `blocked`, `speaking`, `streaming`, `uncertain` or `login`. `normal` and stress-related states intentionally contain twenty repetitive messages for overflow testing. Source-link labels illustrate formatting; this fixture does not implement a policy retrieval service. Calls and confirmations change only local presentation state; they do not verify a real workflow or device.

At1280×883,800×650 and390×844, check that status, capacity, call controls, errors and composer remain in the viewport. Open Review and Details; scroll their contents without moving the page. Escape/Close must return focus. In a narrow layout, the panel temporarily replaces history, while call controls/composer remain. Read old history, send a local test message and verify that the history stays in place until Jump to latest is selected.

In `speaking`, End call is enabled and refund confirmation is disabled. In `blocked`, new AI chat/calls are disabled. In `uncertain`, both effect confirmations are disabled pending reconciliation. These checks inspect UI presentation only; server guards and durable receipts remain covered separately by the native workflow/session tests.
