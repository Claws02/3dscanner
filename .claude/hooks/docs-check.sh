#!/usr/bin/env bash
# Stop hook (CLAW repo standard v1). If this branch changed files but did not
# touch docs/STATUS.md and docs/LOG.md, keep Claude working once so it updates
# them. Exit 2 = Claude sees stderr and continues. stop_hook_active stops loops.
input=$(cat)
printf '%s' "$input" | grep -qE '"stop_hook_active"[[:space:]]*:[[:space:]]*true' && exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
git rev-parse --git-dir >/dev/null 2>&1 || exit 0

def=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null)
[ -z "$def" ] && git rev-parse -q --verify origin/main >/dev/null && def=origin/main
base=HEAD
[ -n "$def" ] && base=$(git merge-base HEAD "$def" 2>/dev/null || echo HEAD)

changed=$( { git diff --name-only "$base"; git diff --name-only --cached; git ls-files --others --exclude-standard; } 2>/dev/null | sort -u)
work=$(printf '%s\n' "$changed" | grep -vxE 'docs/(STATUS|LOG)\.md|' )
[ -z "$work" ] && exit 0

missing=""
printf '%s\n' "$changed" | grep -qx 'docs/STATUS.md' || missing="$missing docs/STATUS.md"
printf '%s\n' "$changed" | grep -qx 'docs/LOG.md'    || missing="$missing docs/LOG.md"
[ -z "$missing" ] && exit 0

echo "docs-check: this branch changed files but not:$missing." >&2
echo "Before finishing: add today's entry at the top of docs/LOG.md (what changed, how it was verified, what's left) and refresh docs/STATUS.md (state, in flight, next up). Then commit them with the work." >&2
exit 2
