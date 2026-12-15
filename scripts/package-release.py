"""Package reviewed Git index files and the built simulation. No network or deployment."""
from hashlib import sha256
from pathlib import Path
import io
import re
import subprocess
import tarfile
from zipfile import ZipFile, ZIP_DEFLATED, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "release"
WEB = ROOT / "packages/client/dist-demo"
EXCLUDED = {"project.md", "docs/HANDOFF.md", ".gitleaksignore"}


def public_source(path, content):
    if path.endswith(".png"):
        return content
    text = content.decode("utf-8")
    if path == "package.json":
        text = text.replace("github.com/nerueldev/project-espera.git", "github.com/nerueldev/project-espera-portfolio.git")
        text = text.replace("https://github.com/nerueldev/project-espera#readme", "https://nerueldev.github.io/project-espera-portfolio/")
    if path == "packages/server/wrangler.toml":
        text = re.sub(r'^database_id = ".+"', 'database_id = "YOUR_D1_DATABASE_ID"', text, flags=re.M)
        text = re.sub(r'^ESPERA_OWNER_GITHUB_ID = ".+"', 'ESPERA_OWNER_GITHUB_ID = "YOUR_GITHUB_ID"', text, flags=re.M)
    if path == "DEPLOYMENT.md":
        text = re.sub(r"## Hosted demo deployment.*?(?=## Credential lifecycle)", "", text, flags=re.S)
    # Replace actual deployment endpoints, retaining template host examples.
    text = re.sub(r"https://[\w.-]+\.workers\.dev\b", "https://api.example.invalid", text)
    text = re.sub(r"https://[\w.-]+\.pages\.dev\b", "https://web.example.invalid", text)
    if path.endswith(".md"):
        text = re.sub(r"\[([^\]]+)\]\(https://github\.com/[^/]+/[^/]+/actions/runs/\d+\)", r"\1", text)
    return text.encode("utf-8")


def archive(filename, entries):
    stream = io.BytesIO()
    with ZipFile(stream, "w") as output:
        for name, data, mode in entries:
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = mode << 16
            output.writestr(info, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    dest = OUT / filename
    dest.write_bytes(stream.getvalue())
    print(filename, len(output.filelist), "files")
    return dest


def source_files():
    # Read only staged blobs. Do not traverse a working tree containing .env or local databases.
    tree = subprocess.check_output(["git", "write-tree"], cwd=ROOT).strip().decode()
    archive_data = subprocess.check_output(["git", "archive", "--format=tar", tree], cwd=ROOT)
    with tarfile.open(fileobj=io.BytesIO(archive_data)) as source:
        for entry in source:
            path = entry.name
            if entry.isdir() or path in EXCLUDED or (path.startswith("docs/screenshots/") and not path.startswith(
                    ("docs/screenshots/alpha-", "docs/screenshots/beta-"))):
                continue
            if not entry.isfile() or (Path(path).name.startswith(".env") and path != ".env.example"):
                raise ValueError("Review before packaging: " + path)
            data = source.extractfile(entry).read()
            yield path, public_source(path, data), 0o100755 if entry.mode & 0o111 else 0o100644


def web_files():
    for file in sorted(WEB.rglob("*")):
        if file.is_dir():
            continue
        name = file.relative_to(WEB).as_posix()
        if name not in {"index.html", "theme-init.js", "NOTICES.txt", "favicon.svg"} and not re.fullmatch(
                r"assets/[\w.-]+\.(js|woff2|css)", name):
            raise ValueError("Unexpected web artifact: " + name)
        yield name, file.read_bytes(), 0o100644


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    files = [archive("Project-Espera-source.zip", source_files()),
             archive("Project-Espera-web.zip", web_files()), OUT / "Project-Espera.html"]
    if (OUT / "Project-Espera.mp4").exists():
        files.append(OUT / "Project-Espera.mp4")
    (OUT / "SHA256SUMS.txt").write_text(
        "".join(f"{sha256(file.read_bytes()).hexdigest()}  {file.name}\n" for file in files), encoding="utf-8")
