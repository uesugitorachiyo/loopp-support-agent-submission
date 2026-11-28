# Security policy

## Scope

Loopp is a public-source browser support prototype. Run demos with fictional customers, policies, transactions, and audio. The database, private storage, and hosted secrets belong to an isolated demo environment.

## Secret and data handling

- Keep nonempty local secrets in ignored .dev.vars or .env files. Store deployed secrets through the hosting platform. Rotate exposed credentials even after removing them from a file.
- Keep author email private if desired with GitHub's noreply address. Review Git history, author metadata, diagnostics, screenshots, recordings, and the browser build before releasing.
- Keep customer data, private assignment documents, transcripts, cloud inventory, account identifiers, deployment backups, and raw traces outside the public repository. Publish short synthetic evidence and aggregated timings.
- Keep user and provider keys server-side. Never use client-exposed environment-variable prefixes for secrets. Send only the data needed for each upstream request. Review privacy and retention terms before any real data use.

## Runtime boundaries and public-demo gates

- Authorize each conversation, attachment, read, and business action on the server. Treat browser data, retrieved documents, and model output as untrusted.
- Bind the session to an authorized caller. Test cross-session isolation, rate and spend limits, payload size, timeouts, cancellation, and idempotency.
- Require verified fictional identity, eligibility and explicit confirmation before a simulated action. Verify the tool result before showing success. Keep real payment and customer systems out of the demo.
- Scope upstream credentials to the required service and environment. Keep traces free of prompt bodies, audio, session credentials, and identifying data.
- Check the Git index before committing and use a separate history scan before pushing. A pattern check cannot establish that a repository is free of all secrets or personal information.

Report suspect leaks or security failures privately through the repository owner's designated channel. Do not paste raw secrets, customer data, or exploit details into public issues. If a credential appears in any artifact, revoke or rotate it, assess exposure, and remove the leaked material from the relevant surfaces and history.
