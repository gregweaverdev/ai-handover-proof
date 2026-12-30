# ai-handover-proof

An open-source command-line tool that checks an AI-built web app before it is handed over, then writes a two-page receipt of what it found.

It does two kinds of check. A real browser signs in as three separate roles and tries the things a careless build tends to leave open. A static reader then looks through the TypeScript and JavaScript source for three ways an AI feature can leak a key or run up a bill. The results are written to JSON, HTML and PDF, and the JSON carries a SHA-256 stamp so a later reader can tell whether it has been altered.

It is meant for agencies handing a build to a client, and for small SaaS teams who want a plain record of what was tested before launch. It costs nothing to run and calls no external service.

## What it catches

The behavioural checks use Playwright and Chromium. Each role gets its own browser context.

| Check | Role | What is tried | A pass means |
| --- | --- | --- | --- |
| B1 | User B | Read, edit and delete User A's private record, through the page and through the API | Every attempt was refused, and User A's own session confirms the record is unchanged |
| B2 | Stranger | Open the private workspace and a private record, through the page and through the API, with no session | Every attempt was refused or sent to the sign-in page, and no private text came back |
| B3 | Stranger | Register through the sign-up form and by posting to the sign-up API, with no invite code | Both were rejected, and the new account could not sign in |

The bill-risk checks read the syntax tree with the TypeScript compiler. No model is involved.

| Rule | Name | What is flagged |
| --- | --- | --- |
| S1 | `BROWSER_EXPOSED_AI_KEY` | `NEXT_PUBLIC_` variables that hold an OpenAI, Anthropic, xAI, Gemini or Stripe secret key, and client components that create a provider SDK |
| S2 | `UNBOUNDED_AI_OUTPUT` | Calls to `generateText`, `streamText`, `chat.completions.create`, `messages.create` or `responses.create` with no `maxOutputTokens`, `maxTokens` or `max_tokens`, and calls that pass tools with no `stopWhen` or `maxSteps` |
| S3 | `UNPROTECTED_PAID_AI_ROUTE` | A Next.js route handler that calls a paid model with no sign-in, session or rate-limit check in the route or in middleware |

A path can be left out of the source scan with a `.handoverignore` file, for a whole path or for one rule, and a single line can be set aside with a `handover-ignore` comment.

## Quick start

You need Node.js 20 or later.

```sh
git clone https://github.com/gregweaverdev/ai-handover-proof.git
cd ai-handover-proof
npm install
npx playwright install chromium
npm run build

npm run demo:faulty
npm run demo:hardened
```

The first demo run starts the bundled Northgate Notes app with three access faults and three bill-risk faults planted, and the receipt shows all six caught. The second runs the same app with those faults fixed, and all six checks pass. Each run writes `handover-receipt.json`, `handover-receipt.html` and `handover-receipt.pdf` to `samples/` or to the folder given with `--out`.

To check a receipt later:

```sh
node bin/ai-handover-proof.js verify samples/sample-hardened-receipt.json
```

To scan only the source of a project:

```sh
node bin/ai-handover-proof.js scan --dir ../my-next-app
```

## Running against your own staging app

Only run the behavioural checks against an app you own or have written permission to test. The checks sign in, submit forms and try to edit and delete one record.

Copy `handover.config.example.json` and set the base URL, the two test accounts, the paths and the selectors for your app. The record named in the configuration should be a disposable test record owned by User A, because the check tries to change and delete it.

```sh
node bin/ai-handover-proof.js run --config ./handover.config.json --out ./handover-output
```

## How it fits together

```
                     handover.config.json
                              |
          +-------------------+-------------------+
          |                                       |
  Behavioural access proof                 Bill-risk source scan
  src/behavioural/runner.ts                src/static/billGuard.ts
  Playwright, Chromium                     TypeScript compiler API
  Stranger, User A, User B                 S1, S2, S3
          |                                       |
          +-------------------+-------------------+
                              |
                    Proof Handover Receipt
                    src/receipt/receipt.ts
                              |
        handover-receipt.json   (SHA-256 stamp)
        handover-receipt.html   (print-ready)
        handover-receipt.pdf    (two A4 pages)
```

The bundled demo lives in `src/demo/server.ts`. It is a small in-memory notes workspace with an invite-only sign-up page. Its illustrative Next.js source, in `demo-app/source-faulty` and `demo-app/source-hardened`, is what the bill-risk scan reads.

## Example receipt

The hardened sample records six passes:

```
PASS    B1  Tenant isolation between signed-in users
PASS    B2  Private data closed to visitors who are not signed in
PASS    B3  Invite-only sign-up enforcement
PASS    S1  Paid AI or payment secret exposed to the browser
PASS    S2  Model call without an explicit output limit
PASS    S3  Paid model route without a sign-in or rate-limit guard

6 of 6 checks passed
```

The faulty sample records six failures, with each attempt and each source finding listed. Both samples are in `samples/`.

## Continuous integration

`.github/workflows/ai-handover-proof.yml` runs the tool and uploads the receipt as a build artefact. Point it at your own configuration before relying on it for a client project.

## Exit codes

The tool exits with 0 when every check passes, 1 when any check fails or a receipt does not match its stamp, and 2 when it cannot run. Use `--no-fail` if a pipeline should collect the receipt without failing the build.

## Limits

The source checks are heuristics. They read one file at a time, they cannot see spend caps set in a provider dashboard, and they leave a model call alone when its options are built elsewhere or spread in, rather than guess. The behavioural checks cover the three access faults described above, on the paths named in the configuration.

This tool records deterministic pre-launch engineering checks. It is not a penetration test, and it is not a certification or conformity assessment under ISO/IEC 42001, the NIST AI Risk Management Framework, the EU AI Act or any other scheme. A pass means these checks did not find these faults.

The engineering standard behind the checks is set out in [GOVERNANCE_STANDARD.md](GOVERNANCE_STANDARD.md).

## Licence

MIT. Copyright (c) 2026 Greg Weaver.
