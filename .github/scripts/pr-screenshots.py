#!/usr/bin/env python3
"""Turns the screenshot agent's JSON into a section of the pull request description.

The agent browsed a preview built from the pull request, so its JSON and images are untrusted.
Only PNG files it saved, and plain-text captions, get through.

  pr-screenshots.py ready REPO PR SHA
      prints "ready" when trusted preview deployment and E2E publication have finished
  pr-screenshots.py context PR_JSON_FILE DIFF_FILE
      prints the pull request context, truncated to fit the model input budget
  pr-screenshots.py prepare RESULT_JSON SHOTS_DIR BASE_URL OUT_DIR
      writes OUT_DIR/uploads.txt (one file name per line) and OUT_DIR/section.md
  pr-screenshots.py retain BODY_FILE SECTION_FILE SHA
      prints the new section with existing current-commit captures retained
  pr-screenshots.py splice BODY_FILE SECTION_FILE
      prints BODY_FILE with the screenshot section replaced, added, or removed
"""

import json
import re
import sys
import subprocess
from pathlib import Path
from urllib.parse import urlencode

START = "<!-- rakazo-pr-screenshots:start -->"
END = "<!-- rakazo-pr-screenshots:end -->"
MAX_SHOTS = 4
MAX_CAPTION = 200
MAX_BYTES = 5 * 1024 * 1024
FILE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.png$")
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
# Bound how much pull request data a single screenshot assessment sends to the model.
MAX_CONTEXT_JSON = 100_000
MAX_BODY_JSON = 16_000
MAX_FILES = 300


def json_size(text: str) -> int:
    return len(json.dumps(text))


def fit(text: str, budget: int) -> str:
    """The longest start of text whose JSON form fits in budget bytes."""
    if json_size(text) <= budget:
        return text
    low, high = 0, len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if json_size(text[:mid]) <= budget:
            low = mid
        else:
            high = mid - 1
    return text[:low]


def context(pr: dict, diff: str) -> str:
    pr = dict(pr)
    pr["body"] = fit(str(pr.get("body") or ""), MAX_BODY_JSON)
    pr["existing_e2e_screenshots"] = fit(str(pr.get("existing_e2e_screenshots") or ""), 24_000)
    pr["changed_files"] = list(pr.get("changed_files") or [])[:MAX_FILES]
    head = f"<pull_request>\n{json.dumps(pr, indent=2)}\n</pull_request>\n\n<diff>\n"
    tail = "\n</diff>\n"
    return head + fit(diff, MAX_CONTEXT_JSON - json_size(head + tail)) + tail


def obsolete(pr: dict, sha: str) -> bool:
    """Author-editable description content never proves a completed assessment."""
    return pr.get("state") != "open" or pr.get("head", {}).get("sha") != sha


def commit_marker(sha: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Expected a commit SHA")
    path = Path(__file__).resolve().parents[2] / "packages/testkit/src/screenshot-commit-marker.json"
    return json.loads(path.read_text())["template"].replace("{sha}", sha)


def evidence(pages: list, sha: str) -> str:
    """Only current-commit gallery comments from the trusted publisher are evidence."""
    return "\n\n".join(
        comment["body"][:24_000]
        for page in pages
        for comment in page
        if comment.get("user", {}).get("login") == "github-actions[bot]"
        and "<!-- rakazo-playwright-screenshots -->" in (comment.get("body") or "")
        and commit_marker(sha) in comment["body"]
    )[:24_000]


def api(path: str, *, paginate: bool = False):
    command = ["gh", "api", path]
    if paginate:
        command += ["--paginate", "--slurp"]
    return json.loads(subprocess.run(
        command, check=True, stdout=subprocess.PIPE, text=True, timeout=30,
    ).stdout)


def pull_requests(repo: str, owner: str, branch: str, sha: str) -> list[int]:
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Expected a commit SHA")
    query = urlencode({"state": "open", "head": f"{owner}:{branch}", "per_page": 100})
    pages = api(f"repos/{repo}/pulls?{query}", paginate=True)
    return sorted({
        pr["number"] for page in pages for pr in page
        if pr["state"] == "open" and pr["head"]["sha"] == sha
    })


SOURCE_WORKFLOWS = {
    "preview": ".github/workflows/preview-deploy.yml",
    "e2e": ".github/workflows/publish-playwright-report.yml",
}
MANUAL_WORKFLOW = ".github/workflows/pr-screenshots-manual.yml"


def trusted_artifact(repo: str, name: str, workflows: list[str]) -> bool:
    """Check immutable artifact provenance; never download artifact contents.

    A PR can upload the same name, but cannot change its source run metadata.
    Parent runs may still be active while calling this reusable workflow.
    """
    pages = api(f"repos/{repo}/actions/artifacts?name={name}&per_page=100", paginate=True)
    for page in pages:
        for artifact in page["artifacts"]:
            if artifact["name"] != name or artifact["expired"]:
                continue
            run = api(f"repos/{repo}/actions/runs/{artifact['workflow_run']['id']}")
            if (
                run["event"] == ("workflow_dispatch" if run["path"].split("@", 1)[0] == MANUAL_WORKFLOW else "workflow_run")
                and run["path"].split("@", 1)[0] in workflows
                and run["head_repository"]["full_name"] == repo
            ):
                return True
    return False


def sources_ready(repo: str, pr: str, sha: str) -> bool:
    marker = commit_marker(sha)
    if not re.fullmatch(r"[1-9][0-9]*", pr):
        raise ValueError("Expected a pull request number")
    pages = api(f"repos/{repo}/issues/{pr}/comments?per_page=100", paginate=True)
    deployed = any(
        comment.get("user", {}).get("login") == "github-actions[bot]"
        and (comment.get("body") or "").startswith("<!-- rakazo-preview -->")
        and marker in comment["body"]
        for page in pages for comment in page
    )
    return deployed and trusted_artifact(repo, f"pr-screenshot-e2e-{sha}", [SOURCE_WORKFLOWS["e2e"]])


def assessed(repo: str, pr: str, sha: str) -> bool:
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or not re.fullmatch(r"[1-9][0-9]*", pr):
        raise ValueError("Expected a pull request number and commit SHA")
    return trusted_artifact(repo, f"pr-screenshot-reviewed-{pr}-{sha}", [*SOURCE_WORKFLOWS.values(), MANUAL_WORKFLOW])


def replay_artifact(repo: str, base: str, head: str) -> int | None:
    """A matching name alone does not associate a fork's upload with this PR."""
    if not all(re.fullmatch(r"[a-f0-9]{40}", sha) for sha in (base, head)):
        raise ValueError("Invalid replay revisions")
    name = f"views-{base}-{head}"
    for artifact in api(f"repos/{repo}/actions/artifacts?name={name}")["artifacts"]:
        if artifact["name"] != name or artifact["expired"] or artifact["size_in_bytes"] > 50_000_000:
            continue
        run = api(f"repos/{repo}/actions/runs/{artifact['workflow_run']['id']}")
        if (run["path"] == ".github/workflows/replay-ui.yml" and run["event"] == "pull_request"
                and run["head_sha"] == head):
            return artifact["id"]
    return None


def clean_caption(value: object) -> str:
    text = " ".join(str(value).split())[:MAX_CAPTION]
    # GitHub links bare addresses even when escaped, so a caption with one is dropped.
    if re.search(r"://|www\.|[A-Za-z0-9-]\.[A-Za-z]{2,}(/|\b)", text):
        return ""
    # Plain text only: no links, images, HTML, mentions, or markers.
    return re.sub(r"([\\`*_{}\[\]()<>#!|@~])", r"\\\1", text)


def saved_png(name: object, shots_dir: Path) -> bool:
    if not isinstance(name, str) or not FILE_NAME.fullmatch(name) or ".." in name:
        return False
    path = shots_dir / name
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_BYTES:
        return False
    with path.open("rb") as image:
        return image.read(len(PNG_MAGIC)) == PNG_MAGIC


# (after file, before file or "", caption)
Shot = tuple[str, str, str]


def select(result: object, shots_dir: Path) -> list[Shot]:
    shots = result.get("screenshots") if isinstance(result, dict) else None
    if not isinstance(shots, list):
        return []
    selected: list[Shot] = []
    used: set[str] = set()
    for shot in shots:
        if len(selected) == MAX_SHOTS:
            break
        if not isinstance(shot, dict):
            continue
        name = shot.get("file")
        if name in used or not saved_png(name, shots_dir):
            continue
        before = shot.get("before") or ""
        if before == name or before in used or (before and not saved_png(before, shots_dir)):
            before = ""
        used.update(filter(None, (name, before)))
        selected.append((name, before, clean_caption(shot.get("caption", ""))))
    return selected


def image_block(after_url: str, before_url: str, number: int) -> str:
    if not before_url:
        return f"![Screenshot {number}]({after_url})"
    # "Before N" / "After N" alt text lets review tools pair the two images.
    return "\n".join([
        "| Before | After |",
        "| --- | --- |",
        f"| ![Before {number}]({before_url}) | ![After {number}]({after_url}) |",
    ])


def section(selected: list[Shot], base_url: str) -> str:
    if not selected:
        return ""
    base = base_url.rstrip("/")
    lines = [START, "## Screenshots", ""]
    for number, (name, before, caption) in enumerate(selected, 1):
        if caption:
            lines.append(caption)
            lines.append("")
        lines.append(image_block(f"{base}/{name}", f"{base}/{before}" if before else "", number))
        lines.append("")
    lines.append(END)
    return "\n".join(lines)


IMAGE_BLOCK = re.compile(
    r"!\[[^\n]*\]\((https://[^\s]+)\)"
    r"|\| Before \| After \|\n\| --- \| --- \|\n\| !\[[^\n]*\]\((https://[^\s)]+)\) \| !\[[^\n]*\]\((https://[^\s)]+)\) \|"
)


def renumber(block: str, number: int) -> str:
    return re.sub(r"!\[(Screenshot|Before|After) \d+\]", lambda m: f"![{m[1]} {number}]", block)


def retain_section(body: str, new_section: str, sha: str) -> str:
    """Keep current-commit images the agent may have used to establish coverage."""
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Expected a commit SHA")
    start = body.find(START)
    end = body.find(END, start + len(START)) if start != -1 else -1
    existing = body[start:end + len(END)] if start != -1 and end != -1 else ""
    marker = commit_marker(sha)
    if marker not in existing:
        return new_section
    entries: list[tuple[str, str]] = []
    seen: set[str] = set()
    for text in (existing, new_section):
        caption = ""
        for block in text.replace("\r\n", "\n").split("\n\n"):
            block = block.strip()
            match = IMAGE_BLOCK.fullmatch(block)
            if match:
                url = match[1] or match[3]
                if url not in seen:
                    entries.append((caption, block))
                    seen.add(url)
                caption = ""
            elif block and not any(line in (START, END, "## Screenshots", marker) for line in block.splitlines()):
                caption = block
    if len(entries) > MAX_SHOTS:
        raise ValueError("Retained and new screenshots exceed the publication limit")
    if not entries:
        return ""
    lines = [START, marker, "## Screenshots", ""]
    for number, (caption, image) in enumerate(entries, 1):
        if caption:
            lines.extend([caption, ""])
        lines.extend([renumber(image, number), ""])
    lines.append(END)
    return "\n".join(lines)


def splice(body: str, new_section: str) -> str:
    start = body.find(START)
    end = body.find(END, start + len(START)) if start != -1 else -1
    if not new_section and start == -1:
        return body
    if start != -1 and end != -1:
        if body[start:end + len(END)].replace("\r\n", "\n") == new_section.replace("\r\n", "\n"):
            return body
        before = body[:start].rstrip()
        after = body[end + len(END) :].lstrip()
    else:
        # A start marker without an end would pair with the next section's end later.
        before, after = body.replace(START, "").rstrip(), ""
    parts = [part for part in (before, new_section, after) if part]
    return "\n\n".join(parts).rstrip() + "\n"


def read_markdown(path: str) -> str:
    # Preserve author line endings for no-op comparisons and description updates.
    with Path(path).open(newline="") as file:
        return file.read()


def main(argv: list[str]) -> int:
    if len(argv) == 6 and argv[1] == "pulls":
        print(json.dumps(pull_requests(*argv[2:]), separators=(",", ":")))
        return 0
    if len(argv) == 3 and argv[1] == "marker":
        print(commit_marker(argv[2]))
        return 0
    if len(argv) == 5 and argv[1] == "replay":
        print(replay_artifact(*argv[2:]) or "")
        return 0
    if len(argv) == 5 and argv[1] == "ready":
        if sources_ready(argv[2], argv[3], argv[4]):
            print("ready")
        return 0
    if len(argv) == 2 and argv[1] == "contract":
        contract = json.loads(Path(__file__).with_name("pr-screenshot-contract.json").read_text())
        print("tools=" + ",".join(f"mcp__playwright__{tool}" for tool in contract["tools"]))
        print("schema=" + json.dumps(contract["schema"], separators=(",", ":")))
        return 0
    if len(argv) == 5 and argv[1] == "assessed":
        if assessed(argv[2], argv[3], argv[4]):
            print("complete")
        return 0
    if len(argv) == 4 and argv[1] == "obsolete":
        return 0 if obsolete(json.loads(Path(argv[2]).read_text()), argv[3]) else 1
    if len(argv) == 4 and argv[1] == "evidence":
        sys.stdout.write(evidence(json.loads(Path(argv[2]).read_text()), argv[3]))
        return 0
    if len(argv) == 4 and argv[1] == "context":
        pr = json.loads(Path(argv[2]).read_text(errors="replace"))
        # Only the start of a huge diff can fit, so the rest is never read.
        with open(argv[3], "rb") as file:
            diff = file.read(MAX_CONTEXT_JSON).decode(errors="replace")
        sys.stdout.write(context(pr, diff))
        return 0
    if len(argv) == 6 and argv[1] == "prepare":
        _, _, result_json, shots_dir, base_url, out_dir = argv
        try:
            result = json.loads(result_json)
        except json.JSONDecodeError:
            return 2
        if not isinstance(result, dict) or not isinstance(result.get("screenshots"), list) or type(result.get("complete")) is not bool:
            return 2
        requested = result["screenshots"]
        if len(requested) > MAX_SHOTS or any(
            not isinstance(shot, dict) or not isinstance(shot.get("file"), str) or not isinstance(shot.get("before", ""), str)
            for shot in requested
        ):
            return 2
        selected = select(result, Path(shots_dir))
        wanted = {(shot["file"], shot.get("before", "")) for shot in requested}
        if {(name, before) for name, before, _ in selected} != wanted:
            sys.stderr.write("Every selected screenshot must pass publication validation.\n")
            return 2
        # Skip identical pairs even if the agent selected different filenames.
        directory = Path(shots_dir)
        selected = [(name, before, caption) for name, before, caption in selected
                    if not before or (directory / name).read_bytes() != (directory / before).read_bytes()]
        out = Path(out_dir)
        out.mkdir(parents=True, exist_ok=True)
        uploads = [file for name, before, _ in selected for file in (before, name) if file]
        (out / "uploads.txt").write_text("".join(f"{name}\n" for name in uploads))
        (out / "section.md").write_text(section(selected, base_url))
        (out / "review.md").write_text(section(selected, "."))
        return 0
    if len(argv) == 5 and argv[1] == "retain":
        sys.stdout.write(retain_section(read_markdown(argv[2]), read_markdown(argv[3]).strip(), argv[4]))
        return 0
    if len(argv) == 4 and argv[1] == "splice":
        body = read_markdown(argv[2])
        sys.stdout.write(splice(body, read_markdown(argv[3]).strip()))
        return 0
    sys.stderr.write(__doc__ or "")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
