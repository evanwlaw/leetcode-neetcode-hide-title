# Submission Sync

A Chrome and Brave extension (Manifest V3) that saves your accepted NeetCode
and LeetCode submissions to your own GitHub repo, in the same layout NeetCode's GitHub Sync
uses. The repo can be private.

## Install

1. Open `chrome://extensions` or `brave://extensions`.
2. Turn on **Developer mode**.
3. Choose **Load unpacked** and pick this folder's `dist` folder.
4. Reload any NeetCode or LeetCode tab that was already open.

It is separate from the spoiler hider in the parent folder. You can use both.

## Create the GitHub token

1. On GitHub, open **Settings > Developer settings > Personal access tokens >
   Fine-grained tokens** and choose **Generate new token**.
2. Set an expiry date.
3. Under **Repository access**, choose **Only select repositories** and pick
   your solutions repo.
4. Under **Permissions**, set **Contents** to **Read and write**. GitHub adds
   Metadata by itself. Nothing else is needed.
5. Copy the token, open the extension's **Options**, paste it, fill in the
   owner, repo and branch, and choose **Save**.
6. Choose **Test connection**. It checks read and write access. The write check
   sends GitHub one empty, unattached file: no commit, no branch change.

**The token is not encrypted.** It is kept in `chrome.storage.local`, which web
pages and content scripts cannot read, but any person or program with access to
your browser profile can. Limit the token to one repo and give it an expiry
date.

## Use

**Dry run** is on at first. Submissions are collected and the popup lists the
paths and commits they would become, but nothing is written. It needs the token
to read the repo, because the file numbers depend on what is already there.

When the list looks right:

1. Turn off auto-commit in
   [NeetCode's GitHub settings](https://neetcode.io/profile/github). Two writers
   would use the same file numbers, and NeetCode's can replace existing files.
2. Turn off **Dry run** in Options and save. Everything listed is written then.

To drop the list instead, choose **Clear waiting** in the popup.

After each accepted submission, a short message in the corner of the page says
what happened to it. It names the file but not the problem.

**Sync past submissions** reads your history through an open, signed-in tab of
that site, one request at a time. Keep that tab open. You can cancel and resume, even
after a browser restart. It covers problems NeetCode lists as
completed, and it cannot recover history you reset on NeetCode. LeetCode needs
one request, about two seconds, for each accepted submission, so a long history
takes a while. Submissions already written are not fetched again.

## What it writes

| | |
| --- | --- |
| Path | `<topic>/<problem-id>/submission-<N>.<ext>` |
| Commit | `Add: <problem-id> - submission-<N>` |
| Past sync | Up to 25 files per commit, such as `Add: 25 submissions - leetcode bulk sync` |

- `N` is the position in NeetCode's history, counting failed submissions. If
  that number is taken or unknown, the next number after the highest is used.
- LeetCode problems go in NeetCode's folder for the same problem, matched by
  slug: `two-sum` is filed under `two-integer-sum`. A problem NeetCode does not
  have uses its LeetCode slug. LeetCode submissions always take the next number.
- Code that is already in the problem's folder is skipped.
- Existing files are never replaced or deleted, and the branch is never
  force-pushed.

## Troubleshooting

| Message | What to do |
| --- | --- |
| The token has expired / GitHub rejected the token | Create a new token and save it in Options. |
| The token is missing a permission | Set **Contents** to **Read and write** on the token. |
| GitHub can't find this repo with this token | Check the owner and repo names, and that the token covers that repo. GitHub gives the same answer for both. |
| The repo has no branch named … | Fix the branch in Options. |
| GitHub's rate limit was reached | Nothing. It resumes by itself. |
| Open the site in a tab / did not accept the request | Reload a signed-in tab of that site, then choose **Resume**. |
| Not filed: … topic folder is not known yet | Open that problem on NeetCode. |
| A submission did not appear | Reload the tab. Tabs opened before the extension was installed or updated are not watched. |

After fixing a token, permission or repo problem, choose **Retry** in the popup.

## How it works

- `src/page` runs in each site's page and watches the site's own API requests, so
  the code is exactly what was submitted. "Run" uses a different request and is
  ignored. NeetCode's sign-in token is only ever sent back to NeetCode.
- `src/content` checks each message and passes it to the extension.
- `src/background` checks it again, stores it in a queue and writes to GitHub,
  one write at a time. The queue survives a stopped service worker.
- `src/adapters` holds one file per site with its request and response formats.
- `src/core` holds the mapping, numbering, and GitHub client.
- `src/core/problem-table.json` pairs LeetCode slugs with NeetCode's IDs.

These request formats are not a documented API, so a change on either site
can stop the sync until the adapter is updated. A script running in the site's
page could imitate a submission. The worst it can do is add a new file under a
valid problem path: it cannot reach the token, settings or existing files.

There are no analytics, remote code or other servers. The extension can reach
`neetcode.io`, `leetcode.com` and `api.github.com` only.

## Develop

Needs Node 22.18 or later.

```
npm install
npm run typecheck
npm test
npm run build          # writes dist/, which is committed
npm run update-table   # refreshes the problem table from neetcode.io
```

`npm run test:browser` runs the built extension in Chromium against local
stand-ins for both sites. It needs `npm install --no-save playwright` first.
