from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parent
OUT_DIR = ROOT / "dist"
OUT_FILE = OUT_DIR / "zotero-bilingual-reader.xpi"

INCLUDE_DIRS = {"content", "locale"}
INCLUDE_FILES = {"manifest.json", "bootstrap.js", "prefs.js"}

def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUT_FILE, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for fname in sorted(INCLUDE_FILES):
            fpath = ROOT / fname
            if not fpath.is_file():
                raise FileNotFoundError(f"Missing required file: {fpath}")
            zf.write(fpath, arcname=fname)
        for dname in sorted(INCLUDE_DIRS):
            dpath = ROOT / dname
            if not dpath.is_dir():
                raise FileNotFoundError(f"Missing required dir: {dpath}")
            all_paths = sorted(dpath.rglob("*"))
            # Add explicit directory entry for root dir
            zf.mkdir(dname)
            for p in all_paths:
                if "__pycache__" in p.parts:
                    continue
                arc = p.relative_to(ROOT).as_posix()
                if p.is_dir():
                    zf.mkdir(arc)
                elif p.is_file():
                    zf.write(p, arcname=arc)
    print(f"Built {OUT_FILE} ({OUT_FILE.stat().st_size} bytes)")

if __name__ == "__main__":
    main()
