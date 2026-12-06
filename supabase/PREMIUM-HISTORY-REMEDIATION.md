# Premium content: Git history remediation plan (plan only; NOTHING here has been run)

**This repository is public. The 897 premium files (401.8 MB), plus 42 deleted files, are in public history.** Moving files into a private bucket protects *future* delivery. It does not remove anything already published. No command below has been executed. No history has been rewritten. Doing any of it needs the owner's separate, explicit approval.

## What a rewrite can and cannot do

| Goal | Achievable? |
|---|---|
| Stop `main` serving the files | Yes, by removing them in a normal commit (needs the migration first). This alone leaves them in history. |
| Remove the files from this repository's history | Yes, by a rewrite and force-push of **every** branch and tag. |
| Remove them from GitHub's cached views, old commit URLs and pull-request refs | Only partly: needs GitHub Support to purge cached objects and refs; pull-request refs (`refs/pull/*`) are not removable by the owner. |
| Remove copies already cloned, forked, downloaded or indexed | **No.** Anyone who cloned before has the files permanently. Forks keep their own copy until deleted by their owners. |
| Un-publish the content in the legal sense | **No.** Treat the content as published. |

## Options (choose one; none is run)

1. **Accept the exposure, stop adding to it.** Migrate files to the private bucket, remove public copies in a normal commit, deploy strict mode. History keeps the files. Lowest risk, lowest protection against people who look at history.
2. **Rewrite this repository's history** (`git filter-repo --invert-paths` over the inventory's premium paths, or BFG). Then force-push all branches and tags, delete stale branches, and ask GitHub Support to run a garbage collection and purge cached views and PR refs. Everyone with a clone must re-clone. All open work (PR #59, PR #60, `feature/ccu-premium-content-protection`) must be rebased onto the rewritten history; their commit hashes all change.
3. **Start a new private repository** for the source and publish only public files from a separate public repository. Strongest separation going forward; the old repository must then be deleted or made private (which also removes public forks' network link only in part).

## Preconditions for options 2 and 3

- Migration verified in staging, then production (private bucket holds every premium file; `premium-migrate --verify` clean; real-device test plan done).
- A **full mirror backup** (`git clone --mirror`) stored privately, and the bucket contents checked against it before anything is removed.
- A frozen window: no pushes, no merges while rewriting.
- A list of everything that points at old commit hashes (PRs, deploy settings, Pages source branch, any CI cache).
- The owner decides what to do about forks and known clones (list forks with `gh api repos/:owner/:repo/forks`).

## Sequence (for approval; not executed)

1. Freeze pushes. Mirror-backup. Record `git rev-list --all | wc -l` and the premium path list from `supabase/premium/inventory.csv` and `exposure-history.csv`.
2. In a **fresh clone**, run `git filter-repo --paths-from-file <premium-paths> --invert-paths` (include the 42 deleted paths from `exposure-history.csv`).
3. Verify: no premium path in `git log --all --name-only`; `git count-objects -vH` shrinks; the site builds; public-required files still present.
4. Force-push all branches and tags (`--mirror`) only after written approval. Delete branches and tags that should not survive.
5. Contact GitHub Support: purge cached objects, `refs/pull/*`, and dangling commits for the repository; list forks.
6. Rebase or re-create PRs #59, #60 and the premium branch on the new history.
7. Rotate nothing that was not exposed; confirm no secrets were in the removed paths (the inventory scan found none in premium paths; this should be re-run).
8. Record, for the owner, which copies still exist outside the owner's control.

## What not to claim afterwards

Not "the files are gone from the internet", only "the files are no longer served by this site or listed in this repository's history; copies made earlier may exist."

Evidence class: **Documented but not tested. Requires independent human review and explicit owner approval.**
