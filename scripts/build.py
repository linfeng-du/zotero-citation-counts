"""Build a Zotero XPI and its GitHub Release update manifest."""

from pathlib import Path
import hashlib
import json
import zipfile


ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "src"
OUTPUT = ROOT / "dist"
RUNTIME = (
    "manifest.json",
    "bootstrap.js",
    "main.js",
    "pinyin.js",
    "matching.js",
    "openalex.js",
    "note-store.js",
    "preferences.xhtml",
)


def main():
    manifest = json.loads((SOURCE / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    if not isinstance(version, str) or not version or any(
        character not in "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-"
        for character in version
    ):
        raise ValueError("Invalid plugin version")

    # Use an explicit file list to keep tests and local files out of the XPI.
    files = {name: (SOURCE / name).read_bytes() for name in RUNTIME}
    files["README.md"] = (ROOT / "README.md").read_bytes()
    OUTPUT.mkdir(exist_ok=True)
    target = OUTPUT / f"zotero-citation-counts-{version}.xpi"
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in sorted(files.items()):
            # Fixed archive metadata makes unchanged inputs reproducible.
            entry = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data)

    with zipfile.ZipFile(target) as archive:
        if archive.testzip() is not None:
            raise RuntimeError("Invalid XPI archive")
        for name, data in files.items():
            if archive.read(name) != data:
                raise RuntimeError(f"Archive content differs: {name}")

    zotero = manifest["applications"]["zotero"]
    releases, suffix, extra = zotero["update_url"].rpartition("/latest/download/updates.json")
    if not suffix or extra or not releases.startswith("https://github.com/") or not releases.endswith("/releases"):
        raise ValueError("Expected a GitHub Releases update URL")
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    update = {
        "version": version,
        "update_link": f"{releases}/download/v{version}/{target.name}",
        "update_hash": f"sha256:{digest}",
        "applications": {"zotero": {
            "strict_min_version": zotero["strict_min_version"],
            "strict_max_version": zotero["strict_max_version"],
        }},
    }
    updates = {"addons": {zotero["id"]: {"updates": [update]}}}
    (OUTPUT / "updates.json").write_text(json.dumps(updates, indent=2) + "\n", encoding="utf-8")
    print(f"Built {target.relative_to(ROOT)} and dist/updates.json")
    print(f"SHA256: {digest}")


if __name__ == "__main__":
    main()
