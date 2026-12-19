"""GitHub-hosted production release. Never persist CLI output or release credentials."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent
APP = ROOT / "cloudflare"
STATE = ROOT / "state"
ORIGIN = "https://pjevo.com"
ENV = os.environ


def require(condition, reason):
    if not condition:
        sys.exit(reason)


def run(directory, *cmd):
    # The CLI can echo bindings and Terraform includes provisioner output in errors.
    # Only emit fixed diagnostics and numeric API errors in this public workflow.
    print(directory.name, *cmd[:2], flush=True)
    proc = subprocess.run(cmd, cwd=directory, capture_output=True, text=True)
    if proc.returncode:
        output = proc.stdout + proc.stderr
        codes = re.findall(r'(?i)(?:status code|http status|code|status|HTTP)[": =]+(\d{3,6})\b', output)
        reasons = [s for s in (
            "AccessDenied", "Unauthorized", "Forbidden", "InvalidAccessKeyId", "NoSuchBucket",
            "SignatureDoesNotMatch", "Authentication error", "not authorized", "Invalid argument",
            "Error acquiring the state lock", "Error loading state", "Failed to get existing workspaces",
            "Provider produced inconsistent result", "Failed to upload", "Missing required app secret",
            "Unexpected app secret", "resource already exists", "Worker exceeded", "not found",
            "permission denied", "Inconsistent dependency lock file", "Invalid value",
            "Module not found", "Incompatible", "No changes", "Plan:", "local-exec provisioner error",
        ) if s.lower() in output.lower()]
        sys.exit(f"Failed ({proc.returncode}), API codes {codes[:6]}, diagnostics {reasons}")
    return proc.stdout


def tf(directory, *args):
    return run(directory, "terraform", *args)


def api(path):
    url = "https://api.cloudflare.com/client/v4/" + path
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + ENV["CLOUDFLARE_API_TOKEN"]})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            body = json.load(resp)
    except urllib.error.HTTPError as error:
        sys.exit(f"Cloudflare preflight failed for {path.split('/')[2]} ({error.code})")
    require(body["success"] and body.get("result_info", {}).get("total_pages", 1) <= 1,
            "Incomplete Cloudflare inventory")
    return body["result"]


def backend(directory, migrate=False):
    content = (ROOT / "backend.tf.template").read_text()
    (directory / "backend.generated.tf").write_text(
        content.replace("ACCOUNT", ENV["CLOUDFLARE_ACCOUNT_ID"]).replace("MODULE", directory.name))
    opts = ["-migrate-state", "-force-copy"] if migrate else ["-reconfigure"]
    tf(directory, "init", "-lockfile=readonly", *opts)


def release(directory, plan, *, bootstrap=False):
    tf(directory, "plan", "-lock-timeout=3m", "-out=" + str(plan))
    changes = json.loads(tf(directory, "show", "-json", plan)).get("resource_changes", [])
    for change in changes:
        actions = change["change"]["actions"]
        kind = change["type"]
        print(kind, *actions)
        if change["mode"] == "data" or actions == ["no-op"]:
            continue
        if directory == STATE:
            require(bootstrap and kind == "cloudflare_r2_bucket" and actions == ["create"],
                    "Unexpected change to state storage")
        elif kind == "terraform_data":
            require(change["address"] == "terraform_data.release[0]", "Unexpected release action")
        else:
            require(kind in ("cloudflare_r2_bucket", "cloudflare_r2_bucket_lifecycle",
                             "cloudflare_workers_custom_domain") and actions == ["create"],
                    "Storage or domain drift needs review")
    tf(directory, "apply", "-lock-timeout=3m", plan)
    if bootstrap:
        backend(directory, migrate=True)
    tf(directory, "plan", "-lock-timeout=3m", "-detailed-exitcode")
    print("Remote state converged", directory.name, flush=True)


def deploy(tmp):
    require(ENV.get("GITHUB_ACTIONS") == "true" and ENV.get("GITHUB_REPOSITORY") == "pjevo/pjevo"
            and ENV.get("GITHUB_REF") == "refs/heads/main"
            and ENV.get("GITHUB_EVENT_NAME") in ("push", "workflow_dispatch"), "Production main only")
    for name in ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_ZONE_ID", "CLOUDFLARE_API_TOKEN",
                 "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "PREVIEW_PASSWORD", "PROCESSORS",
                 "GITHUB_SHA", "GITHUB_RUN_ID", "PJEVO_PROVIDER_SERVICES"):
        require(ENV.get(name), "Missing " + name)
    account, zone = ENV["CLOUDFLARE_ACCOUNT_ID"], ENV["CLOUDFLARE_ZONE_ID"]
    require(all(re.fullmatch("[0-9a-f]{32}", value) for value in (account, zone)), "Invalid account or zone")
    require(re.fullmatch("[0-9a-f]{40}", ENV["GITHUB_SHA"]), "Invalid revision")
    payload = {"PJEVO_PUBLIC_ORIGIN": ORIGIN, "PREVIEW_PASSWORD": ENV.pop("PREVIEW_PASSWORD"),
               "PROCESSORS": ENV.pop("PROCESSORS")}
    tokens = ENV.pop("PJEVO_PROVIDER_TOKENS_JSON", "")
    if tokens:
        payload["PJEVO_PROVIDER_TOKENS_JSON"] = tokens
    secrets = tmp / "secrets.json"
    secrets.write_text(json.dumps(payload))
    ENV.update(PJEVO_APP_SECRETS_FILE=str(secrets), PJEVO_PUBLIC_ORIGIN=ORIGIN, TF_IN_AUTOMATION="1",
               TF_INPUT="0", TF_VAR_account_id=account, TF_VAR_zone_id=zone, TF_VAR_activate_domain="true",
               TF_VAR_provider_services=ENV["PJEVO_PROVIDER_SERVICES"],
               TF_VAR_app_release=ENV["GITHUB_SHA"] + "-" + ENV["GITHUB_RUN_ID"])
    run(APP, "node", "verify-release.mjs")
    base = f"accounts/{account}/"
    buckets = {b["name"] for b in api(base + "r2/buckets")["buckets"]}
    def check_private(names):
        for name in names:
            prefix = base + "r2/buckets/" + name + "/domains/"
            require(api(prefix + "managed")["enabled"] is False and not api(prefix + "custom")["domains"],
                    "Unexpected public R2 domain")

    protected = {"pjevo-core-state", "pjevo-services-state", "pjevo-library"}
    check_private(buckets & protected)
    domains = api(base + "workers/domains")
    routes = api(f"zones/{zone}/workers/routes")
    scripts = {s["id"] for s in api(base + "workers/scripts")}
    records = api(f"zones/{zone}/dns_records?name=pjevo.com")
    require(not routes, "Existing zone routes need review")
    for conf in json.loads(ENV["PJEVO_PROVIDER_SERVICES"]).values():
        if conf.get("enabled", True):
            require(not any(d["service"] == conf["worker"] for d in domains), "Service has a public domain")
    live = [d for d in domains if d["hostname"] == "pjevo.com" or d["service"] == "pjevo"]
    require(all(d["hostname"] == "pjevo.com" and d["service"] == "pjevo" for d in live), "Domain conflict")
    if not live:
        require(not any(r["type"] in ("CNAME", "A", "AAAA", "HTTPS") for r in records), "Apex DNS conflict")
    state_buckets = {"pjevo-core-state", "pjevo-services-state"}
    bootstrap = not buckets.intersection(state_buckets)
    if bootstrap:
        require(ENV.get("BOOTSTRAP_STATE") == "true" and "pjevo" not in scripts and not live
                and "pjevo-library" not in buckets, "State bootstrap not permitted")
        tf(STATE, "init", "-lockfile=readonly")
    else:
        require(state_buckets <= buckets, "Incomplete state infrastructure")
        backend(STATE)
    release(STATE, tmp / "state.tfplan", bootstrap=bootstrap)
    backend(APP)
    state = json.loads(tf(APP, "state", "pull") or "{}")
    managed = {}
    for resource in state.get("resources", []):
        for instance in resource["instances"]:
            address = resource["type"] + "." + resource["name"]
            if "index_key" in instance:
                address += f'[{instance["index_key"]}]'
            managed[address] = instance.get("status", "ready")
    for exists, address in [
        ("pjevo-library" in buckets, "cloudflare_r2_bucket.library"),
        ("pjevo" in scripts, "terraform_data.release[0]"),
        (bool(live), "cloudflare_workers_custom_domain.app[0]"),
    ]:
        if not exists and address == "terraform_data.release[0]" and managed.get(address) == "tainted":
            continue
        require(exists == (address in managed), "Resource ownership mismatch for " + address)
    release(APP, tmp / "production.tfplan")
    check_private(protected - buckets)
    visibility = api(base + "workers/scripts/pjevo/subdomain")
    require(visibility["enabled"] is False and visibility["previews_enabled"] is False, "Unexpected public URL")
    run(APP, "node", "verify-live.mjs")
    print("HTTPS, gate, assets, processor isolation, health, catalog configuration and revision verified")


if __name__ == "__main__":
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as work:
        deploy(Path(work))
