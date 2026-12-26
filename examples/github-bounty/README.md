# GitHub issue bounties

Label an issue `bounty` and this workflow comments a link on it. The link opens SeaLCove's Post page with the issue filled in: whoever opens it sets the amount, reads the draft and posts it with their own wallet.

## Install

1. Copy [`sealcove-bounty.yml`](sealcove-bounty.yml) to `.github/workflows/sealcove-bounty.yml` on your default branch.
2. Create a label named `bounty`.
3. Label an issue.

The repository must be public, because the Post page reads the issue from GitHub without a token. A public issue stays public: sealing hides only what the requester adds to the draft.

## What it can do

- It uses the run's own `GITHUB_TOKEN` with one permission, `issues: write`. It needs no wallet key and no secret of yours, and it sends nothing to SeaLCove.
- The issue's title and body never reach the script; only the repository name and issue number do, through environment variables.
- It comments once per issue. Removing and re-adding the label does not repeat the comment.

## Without the workflow

Open `https://sealcove.xyz/app/#/post?github=owner/repo/123`, or paste the issue link into **Import from a GitHub issue** on the Post page. Pull requests are refused.
