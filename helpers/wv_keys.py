#!/usr/bin/env python3
"""
Widevine license helper for UDL.

Reads a JSON request on stdin:

    {
      "wvd":         "/path/to/device.wvd",          # or:
      "clientId":    "/path/to/client_id.bin",
      "privateKey":  "/path/to/private_key.pem",
      "mpd_url":     "https://dash-enc-c.udemycdn.com/....mpd",
      "license_url": "https://www.udemy.com/media-license-server/validate-auth-token?drm_type=widevine&auth_token=...",
      "cookie":      "a=b; c=d",
      "impersonate": "chrome120"
    }

Writes a JSON result on stdout:

    {"ok": true, "kid": "<32 hex>", "keys": {"<kid>": "<key>"}}

This uses pywidevine (an open-source Widevine client) with a CDM device file
that the user supplies.  It does not contain or generate a CDM.
"""

import json
import re
import sys
import traceback
from uuid import UUID

WIDEVINE_UUID = "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"


def fail(message):
    print(json.dumps({"ok": False, "error": str(message)}))
    sys.exit(1)


def main():
    try:
        spec = json.load(sys.stdin)
    except Exception as e:
        fail(f"bad request: {e}")

    try:
        from curl_cffi import requests as creq
        from pywidevine.cdm import Cdm
        from pywidevine.device import Device
        from pywidevine.pssh import PSSH
    except Exception as e:
        fail(f"missing python dependency: {e}")

    wvd = spec.get("wvd") or ""
    client_id = spec.get("clientId") or spec.get("client_id") or ""
    private_key = spec.get("privateKey") or spec.get("private_key") or ""
    mpd_url = spec.get("mpd_url") or spec.get("mpdUrl") or ""
    license_url = spec.get("license_url") or spec.get("licenseUrl") or ""
    cookie = spec.get("cookie") or ""
    if not (wvd or (client_id and private_key)) or not mpd_url or not license_url:
        fail("wvd (or clientId + privateKey), mpd_url and license_url are required")

    headers = {
        "Accept": "*/*",
        "Origin": "https://www.udemy.com",
        "Referer": "https://www.udemy.com/",
    }
    if cookie:
        headers["Cookie"] = cookie

    session = creq.Session(impersonate=spec.get("impersonate") or "chrome120")
    session.headers.update(headers)

    # 1. The MPD is public and contains the Widevine PSSH.
    try:
        r = session.get(mpd_url, timeout=60)
    except Exception as e:
        fail(f"could not fetch MPD: {e}")
    if r.status_code != 200:
        fail(f"could not fetch MPD: HTTP {r.status_code}")
    mpd = r.text

    kid = ""
    m = re.search(r'default_KID="([^"]+)"', mpd, re.I)
    if m:
        kid = re.sub(r"[^0-9a-fA-F]", "", m.group(1)).lower()

    pssh_b64 = ""
    # Prefer the PSSH inside the Widevine ContentProtection element.
    for block in re.findall(
        r"<ContentProtection[^>]*schemeIdUri=\"urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed\"[^>]*>(.*?)</ContentProtection>",
        mpd,
        re.S | re.I,
    ):
        m = re.search(r"<cenc:pssh[^>]*>\s*([^<\s]+)\s*</cenc:pssh>", block, re.S | re.I)
        if m:
            pssh_b64 = m.group(1).strip()
            break
    if not pssh_b64:
        m = re.search(r"<cenc:pssh[^>]*>\s*([^<\s]+)\s*</cenc:pssh>", mpd, re.S | re.I)
        if m:
            pssh_b64 = m.group(1).strip()

    if pssh_b64:
        pssh = PSSH(pssh_b64)
    elif kid:
        # No PSSH in the manifest: construct one from the default KID.
        pssh = PSSH.new(system_id=UUID(WIDEVINE_UUID), key_ids=[UUID(kid)])
    else:
        fail("no PSSH or default_KID in MPD")

    # 2. Ask the CDM to sign a license challenge.
    try:
        if wvd:
            device = Device.load(wvd)
        else:
            # KeyDive-style output: raw client ID blob + RSA private key.
            from pywidevine.device import DeviceTypes as _DeviceTypes
            with open(client_id, "rb") as f:
                cid = f.read()
            with open(private_key, "rb") as f:
                pem = f.read()
            device = Device(
                type_=_DeviceTypes.ANDROID,
                security_level=3,
                flags=None,
                private_key=pem,
                client_id=cid,
            )
        cdm = Cdm.from_device(device)
        session_id = cdm.open()
        challenge = cdm.get_license_challenge(session_id, pssh)
    except Exception as e:
        fail(f"CDM error: {e}")

    # 3. Send the challenge to Udemy's license server.
    try:
        lr = session.post(
            license_url,
            data=challenge,
            headers={
                "Content-Type": "application/octet-stream",
                "Accept": "*/*",
                "Origin": "https://www.udemy.com",
                "Referer": "https://www.udemy.com/",
            },
            timeout=60,
        )
    except Exception as e:
        fail(f"license request failed: {e}")

    ctype = (lr.headers.get("content-type") or "").lower()
    if lr.status_code != 200:
        body = (lr.text or "")[:300].replace("\n", " ")
        fail(f"license server returned HTTP {lr.status_code}: {body}")

    try:
        cdm.parse_license(session_id, lr.content)
        keys = {}
        for key in cdm.get_keys(session_id, "CONTENT"):
            keys[key.kid.hex] = key.key.hex()
        cdm.close(session_id)
    except Exception as e:
        fail(f"could not parse license: {e}")

    if not keys:
        fail("license returned no content keys")

    if not kid:
        kid = next(iter(keys))

    print(json.dumps({"ok": True, "kid": kid, "keys": keys}))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        fail(traceback.format_exc(limit=3))
