"""Check staged/tracked blobs without printing matched content."""

from pathlib import PurePosixPath
import re
import subprocess
import sys

TEMPLATES = {".env.example", ".dev.vars.example", ".env.dental.example"}
INTERNAL_DOCS = {
    "docs/milestones.md", "docs/specification.md",
    "docs/implementation_plan.md", "docs/requirements_control.md",
}
PRIVATE_DIRS = {
    "private", ".private", ".local-artifacts", "dist", "secrets", "evidence-private", "recordings", "transcripts",
    "exports", "logs", "node_modules", ".wrangler", ".venv",
}
PRIVATE_SUFFIXES = {
    ".pem", ".key", ".pfx", ".p12", ".kdbx", ".db", ".sqlite", ".sqlite3",
    ".zip", ".7z", ".mp4", ".wav", ".mp3", ".webm", ".log",
}
SIGNATURES = (
    ("private key", rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----"),
    ("provider token", rb"\b(?:cfat_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{25,}|github_pat_[A-Za-z0-9_]{25,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}|AIza[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16})\b"),
    ("credential in an environment assignment", rb"(?mi)^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:API_KEY|API_TOKEN|ACCESS_TOKEN|ACCESS_KEY|SIGNING_KEY|CLIENT_SECRET|PASSWORD|PRIVATE_KEY)['\"]?[ \t]*[:=][ \t]*['\"]?[A-Za-z0-9_./+=-]{12,}"),
    ("credential in URL", rb"(?i)https?://[^/\s:@]+:[^/\s@]+@"),
    ("authorization credential", rb"(?i)\b(?:authorization)[\"']?\s*:\s*[\"']?bearer\s+[A-Za-z0-9._~+/=-]{20,}"),
    ("local Windows user path", rb"(?i)\b[A-Z]:[/\\]+Users[/\\]+[^/\\\s]+"),
    ("email address", rb"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"),
)
TEMPLATE_LINE = re.compile(rb"[A-Z][A-Z0-9_]*=")


def git(*args):
    return subprocess.check_output(["git", *args])


def check_entry(path, mode, oid):
    parts = PurePosixPath(path.casefold()).parts
    name = parts[-1]
    if mode not in {"100644", "100755"}:
        return "non-regular Git entry"
    private_label = re.search(r"(?:^|[-_. ])(?:rehearsal|walkthrough[-_ ]checklist|access[-_ ]code|operator[-_ ](?:reset[-_ ])?code)(?:$|[-_. ])", name)
    if path.casefold() in INTERNAL_DOCS or private_label:
        return "internal project record"
    if path not in TEMPLATES and (
        any(part in PRIVATE_DIRS for part in parts[:-1])
        or name.startswith((".env", ".dev.vars", "wrangler.local.", "credentials", "secrets"))
        or name in {".npmrc", ".netrc"}
        or PurePosixPath(name).suffix in PRIVATE_SUFFIXES
        or ".sqlite-" in name or ".db-" in name
    ):
        return "private path"
    data = git("cat-file", "blob", oid)
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return "binary or non-UTF-8 content requires review outside this guard"
    if b"\0" in data:
        return "binary content"
    if path in TEMPLATES and any(
        line.strip() and not line.lstrip().startswith(b"#")
        and not TEMPLATE_LINE.fullmatch(line.strip())
        for line in data.splitlines()
    ):
        return "environment template must have empty values"
    for label, pattern in SIGNATURES:
        if re.search(pattern, data):
            return label
    return None


def check_tree(tree=None, checked=None):
    entries = (git("ls-tree", "-r", "-z", tree) if tree else git("ls-files", "--stage", "-z")).split(b"\0")
    found = False
    for entry in filter(None, entries):
        metadata, raw_path = entry.split(b"\t", 1)
        if tree:
            mode, _, oid = metadata.decode("ascii").split()
            stage = "0"
        else:
            mode, oid, stage = metadata.decode("ascii").split()
        key = (mode, raw_path, oid)
        if checked is not None:
            if key in checked:
                continue
            checked.add(key)
        path = raw_path.decode("utf-8", "backslashreplace")
        finding = "unmerged index entry" if stage != "0" else check_entry(path, mode, oid)
        if finding:
            # A filename can also contain a secret or identifier.
            safe_path = path if re.fullmatch(r"[a-zA-Z0-9_./-]{1,120}", path) and not any(
                re.search(pattern, raw_path) for _, pattern in SIGNATURES
            ) else "[redacted path]"
            print(f"Blocked {safe_path} ({finding})", file=sys.stderr)
            found = True
    return not found


def main():
    if sys.argv[1:] == ["--pre-push"]:
        tips = set()
        for row in sys.stdin:
            _, tip, _, _ = row.split()
            if tip.strip("0"):
                tips.add(tip)
        checked = set()
        for tip in tips:
            for commit in git("rev-list", tip).decode("ascii").splitlines():
                if not check_tree(commit, checked):
                    return 1
        print("Outgoing Git history check passed.")
        return 0
    if sys.argv[1:] or not check_tree():
        return 1
    print("Public Git index check passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
