## Summary of changes

<!-- Summarize what changed, why it is needed, and link any related issue. -->

Jira: https://heroit.atlassian.net/browse/FL-

<!-- Prefix the PR title and commit subjects with the assigned FL-<n> key and target
Frameleaf/frameleaf-app main. Record reproducible verification evidence and any open
acceptance criteria below. -->

<!-- Per AGENTS.md and CONTRIBUTING.md, Smart Commit commands only execute from Git
commit messages, not PR descriptions. Before squash-merging, replace the concatenated
commit summary so earlier Smart Commit lines are not replayed. -->

Jira Smart Commit evidence: <!-- Commit SHA and resulting Jira comment ID/URL, or note if still pending. -->

## Verification and testing

<!-- List the commands and environments used to validate this pull request. -->

- [ ] Unit / contract tests verified
- [ ] Integration / manual checks verified

<details><summary><h2>Visual evidence (if applicable)</h2></summary>

<!-- Attach before/after captures below. -->

</details>

<!-- Document public API changes here when relevant:
## API updates
- Describe endpoint or schema modifications.
-->

## Review checklist

- [ ] Reviewed `CONTRIBUTING.md` and `AGENTS.md` repository rules
- [ ] Completed a thorough self-review of every changed file
- [ ] Updated affected product documentation and translations (English + all 10 locales)
- [ ] Kept the diff tightly scoped with no unrelated modifications
- [ ] Verified any new dependencies are strictly necessary
- [ ] Checked Jira acceptance criteria and noted any remaining follow-ups
- [ ] Confirmed Smart Commit execution in Jira independently of issue-key linking
- [ ] Preserved user media, ownership, privacy, database integrity, and compatibility
- [ ] Added or updated automated tests for changed behavior
- [ ] Matched surrounding module naming, typing, and architectural conventions
- [ ] Routed database, filesystem, and external I/O from `src/services/` through `src/repositories/`
- [ ] Kept `src/repositories/` free of Frameleaf business logic (retained in `src/services/`)
