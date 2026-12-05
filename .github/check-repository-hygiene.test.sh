#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
# Cleanup must never decide the result: a late git process can still be writing objects (seen in CI).
trap 'rm -rf "$scratch" 2>/dev/null || { sleep 1; rm -rf "$scratch" 2>/dev/null; } || true' EXIT
cp "$repo/.gitignore" "$scratch/.gitignore"
mkdir "$scratch/design"
cp "$repo/design/.gitignore" "$scratch/design/.gitignore"
cp "$repo/.github/check-repository-hygiene.sh" "$scratch/check.sh"
cd "$scratch"
git init -q
git config user.name 'Hygiene test'
git config user.email 'hygiene-test@example.invalid'
# No background gc or maintenance in the throwaway repository: they race the cleanup above.
git config gc.auto 0
git config maintenance.auto false
printf '%s\n' '# Product documentation' > README.md
git add .gitignore design/.gitignore check.sh README.md
git commit -qm baseline
base=$(git rev-parse HEAD)
bash check.sh
for path in .agents/skills/test/SKILL.md .superpowers/task-report.md docs/superpowers/specs/test.md reports/private.md docs/docs/developer/frameleaf-plan/backlog.json studio/channel-preservation-test-packet.md CLAUDE.md design/frameleaf-manager/app.js design/frameleaf/template/src/App.jsx design/private-preview/index.html; do
  mkdir -p "$(dirname "$path")"
  printf '%s\n' private > "$path"
  git check-ignore -q "$path"
  git add -f "$path"
  if bash check.sh > /dev/null; then
    printf '%s\n' "FAILED: accepted force-added $path"
    exit 1
  fi
  git reset -q -- "$path"
done
# A deleted private report must still fail the incoming-history check.
git add -f reports/private.md
git commit -qm 'add private report'
git rm -q reports/private.md
git commit -qm 'delete private report'
bash check.sh
if HYGIENE_BASE_SHA="$base" bash check.sh > /dev/null; then
  printf '%s\n' 'FAILED: accepted private report in incoming history'
  exit 1
fi
# The same source tree without the report history must pass.
git reset -q --soft "$base"
git commit --allow-empty -qm 'clean candidate'
HYGIENE_BASE_SHA="$base" bash check.sh
for path in README.md AGENTS.md design/.gitignore design/AGENTS.md design/README.md design/frameleaf/brand-kit/frameleaf-symbol.svg design/frameleaf/derivatives/frameleaf-logo-light.svg docs/docs/guides/setup.md docs/docs/administration/upstream-handoff.md server/test/fixtures/SOURCE.md studio/rights-evidence/license.txt; do
  if git check-ignore -q --no-index "$path"; then
    printf '%s\n' "FAILED: ignored reviewed source $path"
    exit 1
  fi
done
# A report introduced only by a merge commit must also be rejected.
git checkout -qb merge-side
printf '%s\n' side > side.txt
git add side.txt
git commit -qm side
git checkout -q -
printf '%s\n' main > main.txt
git add main.txt
git commit -qm main
git merge -q --no-ff --no-commit merge-side
mkdir -p reports
printf '%s\n' private > reports/merge-report.md
git add -f reports/merge-report.md
git commit -qm 'merge with private report'
git rm -q reports/merge-report.md
git commit -qm 'remove merge report'
if HYGIENE_BASE_SHA="$base" bash check.sh > /dev/null; then
  printf '%s\n' 'FAILED: accepted report introduced only by merge'
  exit 1
fi
# Merging the base branch in does not count what the base already holds as incoming...
git checkout -qb base-with-report "$base"
printf '%s\n' private > CLAUDE.md
git add -f CLAUDE.md
git commit -qm 'base tracks a private file'
base_report=$(git rev-parse HEAD)
git checkout -qb feature "$base"
printf '%s\n' feature > feature.txt
git add feature.txt
git commit -qm feature
git merge -q --no-ff --no-edit base-with-report
git rm -q --cached CLAUDE.md
git commit -qm 'keep CLAUDE.md untracked'
HYGIENE_BASE_SHA="$base_report" bash check.sh
# ...but a private file added by that merge commit itself is still rejected.
git reset -q --hard HEAD~2
git merge -q --no-ff --no-commit base-with-report
git rm -q --cached CLAUDE.md
printf '%s\n' private > reports-evil.md
mkdir -p reports && mv reports-evil.md reports/evil.md
git add -f reports/evil.md
git commit -qm 'merge base and add report'
git rm -q reports/evil.md
git commit -qm 'remove report'
if HYGIENE_BASE_SHA="$base_report" bash check.sh > /dev/null; then
  printf '%s\n' 'FAILED: accepted report added by a base merge'
  exit 1
fi
# Narrowing or removing a private ignore rule in the same change must not let a report through.
git checkout -qb narrowed "$base"
sed -i 's#^reports/$#reports/x/#' .gitignore
git check-ignore -q reports/private.md && { printf '%s\n' 'FAILED: narrowed rule still ignores'; exit 1; }
mkdir -p reports
printf '%s\n' private > reports/private.md
git add .gitignore reports/private.md
git commit -qm 'narrow the private rules'
if HYGIENE_BASE_SHA="$base" bash check.sh > /dev/null; then
  printf '%s\n' 'FAILED: accepted a narrowed private ignore rule'
  exit 1
fi
git checkout -qb removed "$base"
sed -i '/^CLAUDE\.md$/d' .gitignore
git add .gitignore
git commit -qm 'drop a private rule'
if HYGIENE_BASE_SHA="$base" bash check.sh > /dev/null; then
  printf '%s\n' 'FAILED: accepted a removed private ignore rule'
  exit 1
fi
# Adding a rule, or reordering the block, is fine.
git checkout -qb widened "$base"
printf '%s\n' 'scratch/' >> .gitignore
git add .gitignore
git commit -qm 'add a private rule'
HYGIENE_BASE_SHA="$base" bash check.sh
# Git applies the last matching pattern: a kept rule plus a later `!` exception un-ignores the report.
# A counter, not $RANDOM: two cases drawing the same number failed the checkout (FL-1871 CI).
case_number=0
for case in '!reports/ reports/private.md' '!CLAUDE.md CLAUDE.md' '!*-report.md status-report.md'; do
  exception=${case% *}
  path=${case#* }
  case_number=$((case_number + 1))
  git checkout -qb "excepted-$case_number" "$base"
  printf '%s\n' '' '# Local exception' "$exception" >> .gitignore
  mkdir -p "$(dirname "$path")"
  printf '%s\n' private > "$path"
  git check-ignore -q "$path" && { printf '%s\n' "FAILED: $exception does not un-ignore $path"; exit 1; }
  git add .gitignore "$path"
  git commit -qm 'add an ignore exception after the private rules'
  if HYGIENE_BASE_SHA="$base" bash check.sh > /dev/null; then
    printf '%s\n' "FAILED: accepted the ignore exception $exception"
    exit 1
  fi
done
# The same exception inside the private block, and an override that keeps every base rule text intact.
git checkout -qb excepted-inside "$base"
sed -i 's#^reports/$#reports/\n!reports/#' .gitignore
git add .gitignore
git commit -qm 'add an exception inside the private rules'
if HYGIENE_BASE_SHA="$base" bash check.sh > /dev/null; then
  printf '%s\n' 'FAILED: accepted an exception inside the private block'
  exit 1
fi
# Rules after the private block (reviewed guides, Studio output, Vitest) are not private rules: removing
# one is allowed, and the existing reviewed exceptions stay accepted.
git checkout -qb unrelated "$base"
sed -i '/^\.vitest\/$/d; /^\/server\/resources\/studio\/$/d' .gitignore
git add .gitignore
git commit -qm 'drop unrelated ignore rules'
HYGIENE_BASE_SHA="$base" bash check.sh
git checkout -q -
printf '%s\n' 'PASS: normal source, force-add rejection, deleted-report history, merge history, base merges, private-rule narrowing and ignore exceptions'
