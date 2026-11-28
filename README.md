# thrive.dive.live-feedback

Public feedback for [thrive. dive. live.](https://thrivedivelive.com). Open an issue
using the feedback template and include enough detail to reproduce the problem.
This repository contains feedback and minimal automation, not application code.

**Issues, comments, and attachments are public.** Never post credentials, personal
information, or confidential data. Redact screenshots and links before posting.
Feedback and follow-up comments are copied inward for maintainer triage. Private
notes and tracker links are never copied back. Public reports or labels cannot
authorize coding, assignment, closure, merging, or deployment.

## Maintainer setup

Configure these Actions settings; never place their values in public files or logs:

| Setting | Kind | Value |
| --- | --- | --- |
| `FEEDBACK_APP_ID` | Variable | GitHub App ID |
| `FEEDBACK_APP_PRIVATE_KEY` | Secret | App private key, PEM format |
| `FEEDBACK_PRIVATE_REPO` | Secret | Target repository name only, under the same owner |

Install the App on the intended private repository with Issues read/write and
Metadata read permissions. Provision the labels `external-feedback` and
`needs-triage` there before importing. Missing labels stop the importer explicitly.
The importer creates issues with those labels only; it never copies public labels
or resets existing private triage decisions.

`Import public feedback` handles opened, edited, and reopened issues and created or
edited issue comments (not pull request comments). Manual dispatch reconciles all
existing reports for setup/recovery. Every event also performs full reconciliation,
so replaced pending events are recovered. A non-cancelling concurrency group
serializes all runs. Do not run another importer against the same target.

Only a trusted default-branch workflow receives App credentials. Public reads use
the built-in token with Issues read permission. The App installation token is
limited to the selected target repository with Issues write permission, the target
must be private, and the token is revoked afterward. PR unit-test CI has no App
credentials. No `pull_request_target` workflow is used.

Private issue/comment markers identify the public source repository, issue number,
and comment ID. Ordinary paginated listings (not the eventual search index) locate
existing imports. Only marked sections are replaced; maintainer notes outside them
and unrelated private comments are preserved. Keep markers intact. Duplicate or
damaged markers stop reconciliation rather than guessing. The importer re-reads
an issue immediately before updating it; GitHub does not offer atomic body merging,
so avoid concurrent manual body edits during a run.

Writes are not automatically retried. If GitHub accepts a write but its response is
lost, dispatch reconciliation again to discover its marker. Partially applied runs
are recoverable. Public deletions are not propagated, existing private titles and
issue states are not changed, and attachments are copied as links, not downloaded.
Report text is quoted as data and never executed. Errors show only fixed operation
names and HTTP status, never private API response bodies or identifiers.

Oversized report/comment text is imported as a Unicode-safe quoted excerpt, clearly
marked with a canonical link to the complete public source. Bodies stay within
65,536 UTF-8 bytes, including metadata and existing notes outside the owned section;
those notes are never truncated. Large source entries therefore do not block later
reports or comments. If private notes leave no room even for metadata and the
excerpt notice, reconciliation fails explicitly rather than removing notes.

Live validation requires a reviewed, merged default-branch workflow and configured
credentials. Unit tests are not evidence of a live import. Private coding needs a
separate owner-applied internal approval; this workflow cannot approve it.

## Local checks

Run `node --test test/import-feedback.test.mjs` (Node.js 22 in CI).
Tests use Node built-ins and an in-memory API,
without App credentials or live imports.
