#!/usr/bin/env python3
"""Fetch immutable Windows prerequisites; verify bytes before placing them in the cache."""
import argparse
import hashlib
import os
from pathlib import Path
import urllib.request

FILES = [
    ("git-for-windows/git", "v2.56.0.windows.2", "Git-2.56.0.2-64-bit.exe", 66763664,
     "52188f917b378f00c70ec136bcf090005f30d44fbc4eba0bce759cc6592d60f6"),
    ("sharkdp/fd", "v10.5.0", "fd-v10.5.0-x86_64-pc-windows-msvc.zip", 1535063,
     "a227701b8551c35a9931d9f6da75503cf86d88e182d71fb849a70864c5d57cd7"),
    ("BurntSushi/ripgrep", "15.2.0", "ripgrep-15.2.0-x86_64-pc-windows-msvc.zip", 1789611,
     "71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5"),
]

def matches(path, size, digest):
    if not path.is_file() or path.stat().st_size != size:
        return False
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest() == digest

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    for repo, tag, name, size, digest in FILES:
        target = args.cache / name
        if matches(target, size, digest):
            print("Verified cache: " + name)
            continue
        temp = args.cache / (name + ".download-" + str(os.getpid()))
        try:
            url = "https://github.com/" + repo + "/releases/download/" + tag + "/" + name
            with urllib.request.urlopen(url, timeout=60) as response, temp.open("xb") as output:
                if not response.url.startswith("https://"):
                    raise RuntimeError("Refusing an insecure download redirect")
                total = 0
                while chunk := response.read(1024 * 1024):
                    total += len(chunk)
                    if total > size:
                        raise RuntimeError("Prerequisite exceeds pinned size")
                    output.write(chunk)
            if not matches(temp, size, digest):
                raise RuntimeError("Prerequisite checksum differs: " + name)
            os.replace(temp, target)
            print("Verified download: " + name)
        finally:
            temp.unlink(missing_ok=True)

if __name__ == "__main__":
    main()
