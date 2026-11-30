#!/usr/bin/env bash
# UserPromptSubmit hook — enforce the project's configured language on EVERY prompt,
# and re-anchor the spec-flow position ONLY when the user is actually invoking the flow.
#
# Why: in long conversations the flow's command docs get summarized out of context
# and the agent forgets where it is (and what language to speak). The language
# directive is session-wide (a user who set `language: vi` expects Vietnamese for
# every reply in the project, not just /sf:* turns) and is one short line, so it
# fires on every prompt. The STATE re-anchor is verbose, so it stays gated to
# flow-referencing prompts (no context pollution).
#
# Standalone: pure bash, no jq/node dependency. Always exits 0 (never blocks a prompt).

CONFIG_FILE=".spec-flow/config.json"
STATE_FILE=".spec-flow/STATE.md"
# not a spec-flow project at all → nothing to do
[ -f "$CONFIG_FILE" ] || [ -f "$STATE_FILE" ] || [ -d ".spec-flow/specs" ] || exit 0

input="$(cat)"   # UserPromptSubmit passes the prompt (JSON) on stdin

# (1) Language — make the SESSION speak the project's configured language, on every
# prompt. Only when set and not English (avoid noise on default-en projects). This is
# the conversation-level directive; the SD's own prose language is driven by the
# sd-author spawn (see ingest.md / resync.md), and the SD STRUCTURE stays English.
if [ -f "$CONFIG_FILE" ]; then
  language="$(grep -m1 '"language"[[:space:]]*:' "$CONFIG_FILE" 2>/dev/null \
    | sed -n 's/.*"language"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  if [ -n "$language" ] && [ "$language" != "en" ]; then
    echo "[spec-flow] Respond to the user in: ${language} (project config.language). Applies to conversational replies and authored docs (SD/CONTEXT prose). ALL code stays English (comments, identifiers, log/error messages, error codes, test names, commit messages); SD section headings, table column headers, and FR/TC/NFR IDs stay canonical English."
  fi
fi

# (2) Re-anchor position from STATE.md — only when the prompt clearly references the flow.
echo "$input" | grep -qiE '/sf:|spec-flow|sf flow|srs|solution design' || exit 0
# Which feature: this session's branch (branching.templates.sd, default feat/{feature}),
# else this worktree's pointer inside .git, else the legacy global mirror. Several
# sessions share one repo; the global mirror alone re-anchored them onto each other.
slug=""
branch="$(git branch --show-current 2>/dev/null)"
if [ -n "$branch" ]; then
  tpl="$(grep -m1 '"sd"[[:space:]]*:' "$CONFIG_FILE" 2>/dev/null | sed -n 's/.*"sd"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  case "$tpl" in *"{feature}"*) ;; *) tpl="feat/{feature}" ;; esac
  pre="${tpl%%\{feature\}*}"; suf="${tpl#*\{feature\}}"
  case "$branch" in
    "$pre"*"$suf") cand="${branch#"$pre"}"; cand="${cand%"$suf"}"
      [ -n "$cand" ] && [ -d ".spec-flow/specs/$cand" ] && slug="$cand" ;;
  esac
fi
if [ -z "$slug" ]; then
  ptr="$(git rev-parse --git-path spec-flow-active 2>/dev/null)"
  if [ -n "$ptr" ] && [ -f "$ptr" ]; then
    cand="$(sed -n 's/.*"feature"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ptr" | head -1)"
    [ -n "$cand" ] && [ -d ".spec-flow/specs/$cand" ] && slug="$cand"
  fi
fi
src="$STATE_FILE"
if [ -n "$slug" ] && [ -f ".spec-flow/specs/$slug/STATE.md" ]; then src=".spec-flow/specs/$slug/STATE.md"; fi
if [ -f "$src" ]; then
  feature="$(grep -m1 '^- Feature:' "$src" 2>/dev/null | sed 's/^- //')"
  progress="$(grep -m1 '^- Progress:' "$src" 2>/dev/null | sed 's/^- //')"
  nextstep="$(awk '/^## Next Step/{f=1;next} f&&/^- /{sub(/^- /,"");print;exit}' "$src" 2>/dev/null)"
  echo "[spec-flow] re-anchor (from ${src}):"
  echo "  ${feature} · ${progress}"
  echo "  NEXT: ${nextstep}"
  echo "  Gates: SD-first · CHECKLIST before build · manual-test before done · regression before ship."
fi
exit 0
if [ -f "$STATE_FILE" ]; then
  feature="$(grep -m1 '^- Feature:' "$STATE_FILE" 2>/dev/null | sed 's/^- //')"
  progress="$(grep -m1 '^- Progress:' "$STATE_FILE" 2>/dev/null | sed 's/^- //')"
  nextstep="$(awk '/^## Next Step/{f=1;next} f&&/^- /{sub(/^- /,"");print;exit}' "$STATE_FILE" 2>/dev/null)"
  echo "[spec-flow] re-anchor (from .spec-flow/STATE.md):"
  echo "  ${feature} · ${progress}"
  echo "  NEXT: ${nextstep}"
  echo "  Gates: SD-first · CHECKLIST before build · manual-test before done · regression before ship."
fi
exit 0
