# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Build provenance from approved sources. Browser input never supplies a revision."""

import re
from datetime import datetime
from urllib.parse import quote

import httpx

from .connectors import (
    RES_ID,
    SHA,
    Unavailable,
    _json,
    _pins,
    _record_pr,
    _run_receipt,
    beta_anchor,
    clean,
    digest,
)


def _resolve_resource(client, config, server, candidate):
    stamp = server.get("resRevision") or ""
    branch = server.get("resBranch")
    if not RES_ID.fullmatch(stamp):
        raise Unavailable("The installed resource pack has no readable revision.")
    if not branch:
        if candidate:
            raise Unavailable("The preview fell back to a released resource pack. Load the linked RES revision.")
        if not re.fullmatch(r"v?\d+\.\d+(?:\.\d+)?", stamp):
            raise Unavailable("The fallback pack has no version. Check the installed resource archive.")
        return stamp
    if not re.fullmatch(r"[a-f0-9]{7,40}", stamp):
        raise Unavailable("The installed pack has no commit stamp.")
    repo = f"/api/v1/repos/{config['owner']}/{config['repositories']['res']}"
    full = stamp if len(stamp) == 40 else _json(client, "FORGEJO", f"{repo}/git/commits/{stamp}")["sha"]
    if not SHA.fullmatch(full) or not full.startswith(stamp):
        raise Unavailable("Could not identify the installed resource revision.")
    if candidate:
        if branch != candidate["branch"] or full != candidate["head"]:
            raise Unavailable("The installed RES revision differs from the linked pull request.")
    else:
        # A paired branch without an attached PR can still change during testing.
        if branch != server["branch"] or branch in (".", ".."):
            raise Unavailable("Link the matching resource pack pull request before testing.")
        current = _json(client, "FORGEJO", f"{repo}/branches/{quote(branch, safe='')}")
        if current["commit"]["id"] != full:
            raise Unavailable("The resource branch changed. Refresh the preview.")
    return full


def _match_server(servers, prs, config):
    beh = prs.get("beh")
    res = prs.get("res")
    if beh:
        if beh["state"] != "open" or not beh["preview"]:
            raise Unavailable("The BEH pull request must be open with the dev-server label.")
        number, expected = beh["number"], beh["head"]
        if res and beh["branch"] != res["branch"]:
            raise Unavailable("Use matching branch names for BEH and RES.")
    else:
        # Dedicated manager previews need an operator-approved baseline, never a made-up BEH PR.
        explicit = (config.get("res_previews") or {}).get(str(res["number"]), {}) if res else {}
        number, expected = explicit.get("server_number"), explicit.get("beh")
        if not isinstance(number, int) or number < 1 or not SHA.fullmatch(expected or ""):
            raise Unavailable("An isolated resource preview with an approved BEH baseline is required.")
    if res and res["state"] != "open" and res["state"] != "merged":
        raise Unavailable("The linked RES pull request was closed without merging.")
    matches = [
        row
        for row in servers
        if row.get("type") == "pr" and row.get("prNumber") == number and row.get("name") == f"PR-{number}"
    ]
    if len(matches) != 1 or matches[0].get("status") != "running":
        raise Unavailable(f"PR-{number} is offline or starting.")
    server = matches[0]
    if beh and server.get("branch") != beh["branch"]:
        raise Unavailable("The preview is serving a different branch.")
    if not server.get("behRevision") or server["behRevision"] != expected:
        raise Unavailable("The installed BEH revision is missing or differs from the approved build.")
    if not server.get("updatedAt") or not datetime.fromisoformat(server["updatedAt"]).tzinfo:
        raise Unavailable("The manager did not return a deployment timestamp.")
    return server


def _match_beta_server(servers, prs, beta):
    for role in ("beh", "res"):
        pr = prs.get(role, {})
        if pr.get("state") != "merged" or pr.get("merge_sha") != beta[role]:
            raise Unavailable(f"Link the merged {role.upper()} pull request for the approved BETA revision.")
        if beta.get("follow_main") is True and pr.get("base_branch") != "main":
            raise Unavailable("The installed BETA pull request must have merged into main.")
    server = beta_server(servers)
    if server.get("behRevision") != beta["beh"]:
        raise Unavailable("The installed BETA BEH differs from the approved merge revision.")
    return server


def beta_server(servers):
    matches = [row for row in servers if row.get("type") == "beta" and row.get("name") == "BETA"]
    if len(matches) != 1 or matches[0].get("status") != "running":
        raise Unavailable("BETA is offline or starting.")
    server = matches[0]
    if server.get("branch") != "main" or server.get("resBranch") != "main":
        raise Unavailable("BETA must be serving both packs from main.")
    if not server.get("updatedAt") or not datetime.fromisoformat(server["updatedAt"]).tzinfo:
        raise Unavailable("The manager did not return a BETA deployment timestamp.")
    return server


def installed_beta(client, config, refs, entry, previous):
    """Resolve installed bytes first. A newer PR or main tip is never a deployment."""
    row = beta_server(_json(client, "MANAGER", "/dev-servers")["servers"])
    if not SHA.fullmatch(row.get("behRevision") or ""):
        raise Unavailable("BETA has no complete installed behavior revision yet.")
    stamp = row.get("resRevision") or ""
    if not re.fullmatch(r"[a-f0-9]{7,40}", stamp):
        raise Unavailable("BETA has no complete installed resource revision yet.")
    res_repo = f"/api/v1/repos/{config['owner']}/{config['repositories']['res']}"
    full = stamp if len(stamp) == 40 else _json(client, "FORGEJO", f"{res_repo}/git/commits/{stamp}")["sha"]
    if not SHA.fullmatch(full) or not full.startswith(stamp):
        raise Unavailable("The installed BETA resource stamp is ambiguous.")
    candidate = {**entry, "beh": row["behRevision"], "res": full}
    if previous:
        deployment = datetime.fromisoformat(row["updatedAt"])
        last = datetime.fromisoformat(previous["deployed"])
        if deployment < last or (deployment == last and any(previous[k] != candidate[k] for k in ("beh", "res"))):
            raise Unavailable("Waiting for a consistent BETA deployment timestamp.")
    resolved = []
    for role, number in refs:
        if role in ("beh", "res") and candidate[role] != (previous or entry)[role]:
            repo = f"/api/v1/repos/{config['owner']}/{config['repositories'][role]}"
            pr = _json(client, "FORGEJO", f"{repo}/commits/{candidate[role]}/pull")
            number = pr["number"]
            if (
                type(number) is not int or not 0 < number < 1_000_000_000 or pr.get("merged") is not True
                or pr.get("merge_commit_sha") != candidate[role] or pr["base"]["ref"] != "main"
            ):
                raise Unavailable("The installed BETA commit is not a verified main merge.")
        resolved.append((role, number))
    return candidate, resolved


def _validate_pins(config, prs, pins):
    for role in ("data", "showdown", "sdk"):
        if role not in prs:
            continue
        pin = pins.get(role)
        if role == "showdown" and str(pin).startswith("file:"):
            # For vendored packages a file name alone says nothing about its source revision.
            expected = config.get("archive_integrity", {}).get(prs[role]["head"])
            if expected and expected == pins.get("archive_integrity"):
                continue
        if not pin or pin not in (prs[role]["head"], prs[role].get("merge_sha")):
            raise Unavailable(f"The BEH {role} pin has not been verified against its pull request.")


def _dependencies(config, prs, report):
    """An extra repository can be reviewed without claiming it reached the server."""
    other = set(prs).difference({"data", "showdown", "sdk", "beh", "res"})
    if not other:
        return
    receipt = config.get("installed_dependencies", {}).get(report["server"], {})
    if any(receipt.get(key) != report[key] for key in ("deployed", "beh", "res")):
        raise Unavailable("Verify the additional repositories against this deployment.")
    for role in sorted(other):
        stamp = receipt.get("revisions", {}).get(role)
        if not stamp or stamp not in (prs[role]["head"], prs[role].get("merge_sha")):
            raise Unavailable(f"The installed {role} revision differs from the linked pull request.")


def identity(report):
    return digest(
        {
            "prs": [(pr["repo"], pr["number"], pr["head"]) for pr in report["prs"]],
            "server": report["server"],
            "deployed": report["deployed"],
            "beh": report["beh"],
            "res": report["res"],
            "plan": report["plan"],
        }
    )


def observe(config, refs, previous, quick=False, beta=None):
    """Always refresh head/pack information. Return partial evidence on unavailability."""
    data = {"prs": []}
    if not refs:
        return data, "Link a Forgejo pull request on Review or a related module item."
    if len(refs) > 8:
        return data, "Split this review into smaller candidates before testing."
    old = {(item["role"], item["number"]): item for item in previous.get("prs", [])}
    try:
        with httpx.Client(timeout=httpx.Timeout(6, connect=3), follow_redirects=False) as client:
            if beta and beta.get("follow_main") is True:
                data["beta_anchor"] = beta_anchor(config, beta)
                beta, refs = installed_beta(client, config, refs, beta, previous)
            for role, number in refs:
                item = _record_pr(client, config, role, number, old.get((role, number)), quick)
                data["prs"].append(item)
            grouped = {pr["role"]: pr for pr in data["prs"]}
            if len(grouped) != len(refs):
                raise Unavailable("Keep a single current pull request per repository on this review.")
            if not any(role in grouped for role in ("beh", "res")):
                raise Unavailable("Link the BEH or RES pull request that consumes these changes.")
            if not {"beh", "res"}.issubset(config["repositories"]):
                raise Unavailable("Configure both BEH and RES before verifying previews.")
            for pr in data["prs"]:
                if pr["state"] not in ("open", "merged"):
                    raise Unavailable("Replace a closed pull request before testing.")
            servers = _json(client, "MANAGER", "/dev-servers")["servers"]
            if beta is not None:
                row = _match_beta_server(servers, grouped, beta)
            else:
                row = _match_server(servers, grouped, config)
            data.update(
                server=row["name"],
                deployed=row["updatedAt"],
                beh=row["behRevision"],
                installed_res=clean(row.get("resRevision"), 64),
                resource_source="branch" if row.get("resBranch") else "release",
                game_version=clean(row.get("minecraftVersion") or row.get("bdsVersion"), 40),
            )
            resource = grouped.get("res")
            if beta is not None:
                # Manager stamps may be short. Resolve via Forgejo before accepting the exact merged commit.
                resource = {"branch": "main", "head": beta["res"]}
            data["res"] = _resolve_resource(client, config, row, resource)
            pins = previous.get("pins") if previous.get("beh") == data["beh"] else None
            if beta is not None or not pins or not all(key in pins for key in ("data", "showdown", "sdk")):
                pins = _pins(client, config, data["beh"])
            data["pins"] = pins
            if beta is not None and not all(pins.get(role) for role in ("data", "showdown", "sdk")):
                raise Unavailable("Could not verify the BETA BEH dependency pins.")
            _validate_pins(config, grouped, pins)
            _dependencies(config, grouped, data)
            data["join"] = f"Hub → Beta Navigator → {row['name']}"
            if beta is None and quick and all(
                previous.get(key) == data[key] for key in ("deployed", "beh", "res", "server")
            ):
                data["run"] = previous.get("run") or {}
                return data, ""
            try:
                key = "beta" if beta is not None else f"pr-{row['prNumber']}"
                runs = _json(client, "MANAGER", f"/dev-servers/{key}/tests")
                data["run"] = _run_receipt(runs["runs"], row)
            except Unavailable:
                data["run"] = {}
            return data, ""
    except Unavailable as exc:
        return data, str(exc)
    except (KeyError, AttributeError, TypeError, ValueError, OverflowError):
        return data, "The preview metadata is incomplete. Recheck the deployed build."
