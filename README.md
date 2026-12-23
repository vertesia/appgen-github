# Vertesia App Builder for GitHub

This repository contains the public GitHub components used by Vertesia App Builder:

- [`relay/`](relay/) contains the static GitHub callback relay.
- [`actions/publish-version/`](actions/publish-version/) contains the GitHub Action that creates an
  immutable Vertesia app version from a Git commit.

## OAuth callback relay

GitHub redirects OAuth and GitHub App installation callbacks to the static page in [`relay/`](relay/).
The relay verifies the single-use transaction state with the App Builder window and forwards the
callback result to that window using `postMessage`.

The relay is only static HTML, CSS, JavaScript, and an image. It has no backend, makes no network
requests, and contains no client secret, private key, access token, Vertesia credential, or other
sensitive information.

It is published at:

```text
https://vertesia.github.io/appgen-github/relay/
```

## Publish a version from GitHub Actions

This action requests an immutable app version through a GitHub App webhook. It uses GitHub's
built-in workflow token (`github.token`); **no Vertesia API key or user GitHub OAuth token is needed
in CI**. GitHub sends a signed deployment event to Vertesia, which checks the app's recorded
repository name, numeric repository ID and installation, then builds the exact commit. By default it only creates a version. Set `alias` to create or move a deployment alias to the new version,
or set `promote: true` to make it the current version.

This requires a Vertesia deployment with GitHub deployment-webhook support. An older server that
only supports the API-key action cannot process these requests.

```yaml
name: Publish Vertesia app version

on:
  push:
    branches: [main]

permissions:
  contents: read
  deployments: write

# Serialize publishes to the same app/alias so an older build cannot finish last and move it back.
concurrency:
  group: vertesia-customer-portal-staging
  cancel-in-progress: false

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      # Run your repository's checks before this step, or depend on a successful test job.
      - name: Publish app version
        id: publish
        uses: vertesia/appgen-github/actions/publish-version@main
        with:
          app-id: customer-portal
          server-url: https://api.us1.vertesia.io
          commit-sha: ${{ github.sha }}
          alias: staging
          # promote: true  # Optional: also make this the app's current version.

      - name: Show published version
        env:
          VERSION_ID: ${{ steps.publish.outputs.version-id }}
        run: echo "Published $VERSION_ID"
```

The `app-id` identifies the App Builder app already connected to this repository. Vertesia resolves
its account and development project from the stored app; the workflow cannot select another tenant.
Anyone authorized to create deployments in that repository can request a version of its connected
app. Protect your workflow and publishing branches accordingly. This action disables GitHub's
implicit auto-merge and required-context checks: run your required tests before invoking it.
Do not run privileged publishing jobs against untrusted pull-request code.

### Aliases and promotion

`alias: staging` creates the alias if it does not exist, or moves it from its previous version to the
newly built version. Use `alias: prod` for the same behavior on your production alias. Alias names
contain 1–63 lowercase letters, numbers, or inner hyphens. An alias named `prod` is still just an
alias: it does not automatically change the app's promoted/current version. Installations that
follow the alias will resolve the new version; version-pinned installations remain pinned.

Use `promote: true` to update the app's promoted/current version instead. Both inputs can be combined;
the alias moves first, then promotion runs. These are separate operations: if promotion fails after
the alias moved, the alias remains updated and the GitHub job fails. The built version is retained.
The existing Vertesia deployment permission and lifecycle checks apply; CI does not gain staff-only
permission to deploy public or Vertesia-visible apps.

Both steps run only after a successful build. With the default `wait-for-completion: true`, success
means the build **and all requested deployment operations** completed. With waiting disabled, the
result is only `queued`; the deployment still runs on the server. `app-url` remains the immutable
version URL. Deploy the matching server and worker before enabling these inputs.

Use the same GitHub concurrency group for workflows publishing to the same app/alias (or the same
app's current version), as in the example. Concurrent builds are otherwise applied in completion
order. Cancelling a GitHub job does not cancel a build already accepted by Vertesia. After a timeout,
check the deployment and alias in Studio before retrying; deployment operations are not automatically
retried after an ambiguous error, and there is no automatic rollback.

### Administrator setup

Configure the GitHub App used by the target Vertesia deployment:

1. Install it on the app's repository.
2. Subscribe to the **Deployment** webhook event. Use
   `https://<your-api-host>/webhooks/github` as the webhook URL, with `application/json` and SSL verification enabled.
3. Set a strong webhook signing secret and store the same value in the target cloud's secret manager.
   Configure its reference as `appgen_github_app.webhook_secret_name` in Terraform, or
   `appgenGithubApp.webhookSecret` in Helm (`APPGEN_GITHUB_APP_WEBHOOK_SECRET` at runtime).
4. Grant the App **Contents: read** for CI checkout, **Metadata: read**, and **Deployments: read/write**
   to report build progress. If the same App supports interactive editing, it also needs Contents: write;
   CI checkout tokens are still restricted to read-only access to the one repository.
5. Deploy the server and worker supporting this integration before switching existing workflows.
6. In App Builder, connect a GitHub account that can access the app's repository. For an existing
   connection, use **Check access** once after upgrading. A successful check records GitHub's numeric
   repository ID; CI publishing is refused until this identity is verified. This is setup only:
   the GitHub workflow still uses `github.token`, not the user's OAuth token.

A GitHub App has one webhook URL. If it serves multiple Vertesia instances, configure the receiving
instance with an explicit list of destination API origins using `appgen_github_app.webhook_targets`
(Terraform) or `appgenGithubApp.webhookTargets` (Helm). Forwarding is disabled by default, does not
follow redirects, and allows one hop. Destination instances using that same App must have the same
webhook signing secret and verify the forwarded delivery themselves. `server-url` selects the
instance; unconfigured destinations are refused. Customer-owned clouds should use their own GitHub
App and secrets, not copies of another deployment's private key or client secret.

### Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `github-token` | No | `github.token` | Repository token with `deployments: write`. Sent only to `api.github.com`. |
| `app-id` | Yes | | Connected App Builder app ID or unique name. |
| `commit-sha` | No | `GITHUB_SHA` | Exact 40- or 64-character hexadecimal commit to build. |
| `server-url` | No | `https://api.us1.vertesia.io` | Target Vertesia API origin; must match the receiving server or an allowed forwarding destination. |
| `alias` | No | Unset | Create or move this alias to the successfully built version. |
| `promote` | No | `false` | Promote the successfully built version as current. |
| `wait-for-completion` | No | `true` | Wait for the build and requested alias/promotion result. |
| `timeout-seconds` | No | `3600` | Maximum wait. |
| `poll-interval-seconds` | No | `5` | Delay between GitHub deployment-status requests. |

### Outputs

| Output | Description |
| --- | --- |
| `deployment-id` | GitHub deployment ID. |
| `status` | `queued` when not waiting, otherwise `completed` after a successful build and requested deployment operations. |
| `version-id` | Created version ID, available after completion. |
| `source-commit` | Exact commit recorded by GitHub. |
| `app-url` | Created version's browser URL, when available. |

### Migration and troubleshooting

Remove `api-key`, `token-server-url` and the `VERTESIA_API_KEY` secret from workflows after migrating
all their consumers. Add `deployments: write`. `deployment-id` replaces the old `workflow-id` and
`run-id` action outputs; the build remains visible in App Builder. Alias assignment and promotion are optional; leave `alias` unset and `promote: false` to retain build-only behavior.

A queued request means GitHub accepted the deployment, not that Vertesia built it. If no status
appears, check the App's recent webhook deliveries, destination allowlist, signing secret, and
server/worker rollout. GitHub does not automatically redeliver failed webhooks: redeliver from the
App settings while the build authorization is active, or rerun the publishing step to request a new
build. Duplicate deliveries of one deployment reuse the same build; they do not create another version.

If a webhook returns `409` with “Check GitHub access in App Builder before publishing from CI”,
complete the access check above, then redeliver the webhook within its authorization window or rerun
the publishing step. A repository deleted and recreated with the same owner/name has a different
numeric ID and does not inherit the original app's CI authorization.

The build authorization lasts one hour, matching the server-side build timeout. An older delivery
cannot restart an expired build. A rerun creates a new deployment and therefore a new build request.

Run the action tests locally with:

```sh
node --test actions/publish-version/publish-version.test.mjs
```
