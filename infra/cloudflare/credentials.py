"""Generate private preview credentials once, outside the project and Terraform."""

import json
import os
from pathlib import Path
import re
import secrets
import sys

if len(sys.argv) != 3 or not re.fullmatch(r"https://[a-z0-9][a-z0-9.-]+\.[a-z]+", sys.argv[1]):
    sys.exit("Usage: python3 credentials.py https://beta.pjevo.com NEW_PRIVATE_DIRECTORY")
origin = sys.argv[1]
folder = Path(sys.argv[2]).expanduser().resolve()
if Path(__file__).resolve().parents[2] in [folder, *folder.parents]:
    sys.exit("Choose a directory outside the checkout")
os.umask(0o077)
folder.mkdir(parents=True, exist_ok=False)
token = secrets.token_hex(32)
credentials = {
    "PJEVO_PUBLIC_ORIGIN": origin,
    "PREVIEW_PASSWORD": secrets.token_urlsafe(32),
    "PROCESSORS": json.dumps({"mac": token}),
}
(folder / "mac.token").write_text(token + "\n")
(folder / "secrets.json").write_text(json.dumps(credentials, indent=2) + "\n")
print(f"Saved private Cloudflare credentials and the Mac worker token in {folder}")
