#!/usr/bin/env python3
"""Guard: no closed issue may keep unchecked checklist tasks.

Rule (owner, 2026-12-17): a closed issue must not contain open
checkboxes (``- [ ]``). Tasks are ticked only when really done;
otherwise the issue is reopened and the work continues there or in
linked open sub-issues.

Modes:
  event  - inspect the issue from the GitHub Actions event payload;
           reopen + comment if it is closed with open checkboxes.
  audit  - scan every closed issue in the repository (weekly cron /
           manual dispatch) and reopen + comment on violations.

Uses only the Python standard library and the REST API with the
workflow's GITHUB_TOKEN (issues: write). No third-party actions
beyond checkout, no secrets beyond the built-in token.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request

CHECKBOX = re.compile(r"^[ \t]*[-*+][ \t]*\[[ ]\][ \t]*(.*)$", re.MULTILINE)
FENCE = re.compile(r"^(```|~~~).*?^\1[ \t]*$", re.MULTILINE | re.DOTALL)


def open_checkboxes(body: str | None) -> list[str]:
    """Unchecked task texts, ignoring fenced code blocks."""
    if not body:
        return []
    text = FENCE.sub("", body)
    return [m.group(1).strip() for m in CHECKBOX.finditer(text)]


def api(method: str, path: str, payload: dict | None = None) -> object:
    token = os.environ["GH_TOKEN"]
    repo = os.environ["GITHUB_REPOSITORY"]
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}{path}",
        method=method,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read()
    return json.loads(raw) if raw else {}


def reopen(number: int, boxes: list[str]) -> None:
    listed = "\n".join(f"- [ ] {box}" for box in boxes[:50])
    extra = f"\n\n(+{len(boxes) - 50} weitere)" if len(boxes) > 50 else ""
    comment = (
        "**Checklisten-Guard:** Dieses Issue wurde automatisch wieder "
        "geöffnet, weil es geschlossen war, obwohl noch nicht abgehakte "
        "Aufgaben darin stehen. Regel: keine geschlossenen Issues mit "
        "offenen Checkboxen — abhaken erst, wenn wirklich erledigt, "
        "sonst hier oder in verlinkten offenen Teil-Issues weiterarbeiten.\n\n"
        f"Offene Aufgaben ({len(boxes)}):\n{listed}{extra}"
    )
    api("POST", f"/issues/{number}/comments", {"body": comment})
    api("PATCH", f"/issues/{number}", {"state": "open"})


def guard_issue(issue: dict) -> bool:
    if "pull_request" in issue or issue.get("state") != "closed":
        return False
    boxes = open_checkboxes(issue.get("body"))
    if not boxes:
        return False
    print(f"reopening #{issue['number']}: {len(boxes)} open checkbox(es)")
    reopen(issue["number"], boxes)
    return True


def mode_event() -> int:
    with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as fh:
        event = json.load(fh)
    issue = event.get("issue") or {}
    # The payload can be stale on 'edited'; re-read the current state.
    if issue.get("number"):
        issue = api("GET", f"/issues/{issue['number']}")  # type: ignore[assignment]
    guard_issue(issue)  # type: ignore[arg-type]
    return 0


def mode_audit() -> int:
    page, fixed = 1, 0
    while True:
        issues = api("GET", f"/issues?state=closed&per_page=100&page={page}")
        if not issues:
            break
        for issue in issues:  # type: ignore[union-attr]
            fixed += guard_issue(issue)
        page += 1
    print(f"audit done, reopened {fixed} issue(s)")
    return 0


def self_test() -> int:
    assert open_checkboxes("- [ ] a\n- [x] b\n* [ ] c") == ["a", "c"]
    assert open_checkboxes("```\n- [ ] example\n```\n- [ ] real") == ["real"]
    assert open_checkboxes(None) == [] and open_checkboxes("") == []
    assert open_checkboxes("- [X] done") == []
    print("self-test ok")
    return 0


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "event"
    try:
        raise SystemExit(
            {"event": mode_event, "audit": mode_audit,
             "self-test": self_test}[mode]()
        )
    except urllib.error.HTTPError as err:  # surface API errors, fail the job
        print(f"GitHub API error {err.code}: {err.read().decode()[:500]}",
              file=sys.stderr)
        raise SystemExit(1) from err
