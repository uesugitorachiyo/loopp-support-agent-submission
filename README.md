# Loopp Dental Booking Agent

A chat and voice assistant for routine adult cleanings at a fictional dental clinic. The patient can ask about membership rules, compare available times, correct a request, select a slot and confirm a booking. The clinic operates on New York time, weekdays 9 AM–noon and 1–5 PM. The calendar and assistant show appointments in the patient’s selected time zone.

## Booking and policy decisions

- Chat and voice share a signed conversation. The hosted voice call limit is five minutes.
- The assistant checks the patient’s eligibility and membership window against versioned clinic policies. Retrieved passages are checked against the active policy and its source hash before use.
- Selecting a time prepares a proposal. Confirmation binds the write to the selected proposal and revision. A confirmation with multiple unselected options prompts for a choice.
- D1 writes the appointment and resource occupancy together. A retry can look up the saved operation. The refreshed calendar reads persisted appointments.
- The widget can be dragged on the calendar. Show calendar and Return to call switch views during a call. Open Conversation activity for average reply times, reported token totals, estimated cost and the services used across the conversation. Open Turn measurements to inspect one request, its redacted prompt trace or available call diagnostics. Voice latency estimates the interval from the last active microphone frame to the first reply audio rendered by the browser.
- The hosted template enforces a daily application allowance of 400,000 neurons. The model bindings and diagnostic settings are in the deployment template.

## Run and verify locally

Use Node.js 24 and the pinned dependencies.

```sh
npm ci
npm run typecheck
npm test
npm run build
node tests/dental-eval-browser.mjs
node tests/dental-eval-browser.mjs --voice
```

The offline browser harness starts an isolated Worker and D1 database with synthetic fixtures. The voice test supplies simulated speech events. For an interactive fixture, run `node tests/dental-eval-browser.mjs --serve --calendar` after building and follow its loopback sign-in instructions.

## Configure a hosted preview

Copy [the configuration template](deploy/preview/wrangler.example.json) to `deploy/preview/wrangler.local.json`. Supply your own Worker name, D1 database and 384-dimensional cosine Vectorize index. Configure the Workers AI binding and provide `TEST_ACCESS_KEY`, `SESSION_SIGNING_KEY`, `SESSION_KEY_ID` and a separate `DEMO_RESET_CODE` in your secret store.

Publish the five [clinic policies](docs/dental/policies/) through the authenticated loopback administration route using `scripts/ingest-dental.mjs`. Build the client and validate the deployment package with `npx wrangler deploy --dry-run --config deploy/preview/wrangler.local.json`. Use synthetic data with the diagnostic settings in this template.
