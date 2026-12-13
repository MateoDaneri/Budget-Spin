"""Operational and security tests for scripts/receipt-sync/sync_receipts.py.

Stdlib only (Python 3.9+ compatible). Uses synthetic fixtures only — zero PII.
Run with: /usr/bin/python3 -m unittest discover -s tests/operational -v
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts" / "receipt-sync" / "sync_receipts.py"

spec = importlib.util.spec_from_file_location("sync_receipts", SCRIPT_PATH)
sync_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync_mod)

BEARER_TOKEN = "test-bearer-" + ("a" * 30)
HMAC_SECRET = "test-hmac-" + ("b" * 32)


def make_itau_pagos_doc(
    service_lines: list[str] | None = None,
    moneda: str = "Pesos",
    txn_number: str = "12345678",
    importe: str = "$ 3.233,90",
    debitado: str = "$ 3.233,90",
    fecha: str = "15/11/2026",
    include_anchors: bool = True,
) -> dict:
    service_lines = service_lines if service_lines is not None else ["EXAMPLE SERVICE"]
    segs: list[dict] = []
    if include_anchors:
        segs.extend([
            {"page": 1, "x": 40.0, "y": 760.0, "w": 30.0, "h": 12.0, "text": "Pago"},
            {"page": 1, "x": 40.0, "y": 740.0, "w": 60.0, "h": 14.0, "text": "Itaúpagos"},
            {"page": 1, "x": 40.0, "y": 700.0, "w": 220.0, "h": 12.0, "text": "El pago ha sido realizado con éxito."},
        ])
    y = 650.0
    segs.append({"page": 1, "x": 40.0, "y": y, "w": 50.0, "h": 10.0, "text": "Servicio"})
    for line in service_lines:
        y -= 14.0
        segs.append({"page": 1, "x": 40.0, "y": y, "w": 120.0, "h": 10.0, "text": line})
    y -= 20.0
    segs.append({"page": 1, "x": 40.0, "y": y, "w": 50.0, "h": 10.0, "text": "Moneda"})
    y -= 14.0
    segs.append({"page": 1, "x": 40.0, "y": y, "w": 50.0, "h": 10.0, "text": moneda})
    y -= 20.0
    segs.append({"page": 1, "x": 40.0, "y": y, "w": 80.0, "h": 10.0, "text": "Cuenta de origen"})
    y -= 14.0
    segs.append({"page": 1, "x": 40.0, "y": y, "w": 80.0, "h": 10.0, "text": "9999999-0"})
    y -= 20.0
    segs.append({"page": 1, "x": 40.0, "y": y, "w": 110.0, "h": 10.0, "text": "Número de transacción"})
    if txn_number:
        y -= 14.0
        segs.append({"page": 1, "x": 40.0, "y": y, "w": 80.0, "h": 10.0, "text": txn_number})

    segs.extend([
        {"page": 1, "x": 320.0, "y": 650.0, "w": 90.0, "h": 10.0, "text": "Importe del pago"},
        {"page": 1, "x": 320.0, "y": 636.0, "w": 70.0, "h": 10.0, "text": importe},
        {"page": 1, "x": 320.0, "y": 600.0, "w": 90.0, "h": 10.0, "text": "Monto debitado"},
        {"page": 1, "x": 320.0, "y": 586.0, "w": 70.0, "h": 10.0, "text": debitado},
        {"page": 1, "x": 320.0, "y": 550.0, "w": 90.0, "h": 10.0, "text": "Fecha de pago"},
        {"page": 1, "x": 320.0, "y": 536.0, "w": 70.0, "h": 10.0, "text": fecha},
        {"page": 1, "x": 320.0, "y": 500.0, "w": 70.0, "h": 10.0, "text": "Referencia"},
        {"page": 1, "x": 320.0, "y": 486.0, "w": 90.0, "h": 10.0, "text": "SECRET-REF-123"},
    ])
    return {"pageWidth": 612.0, "pageHeight": 792.0, "segments": segs}


def make_itau_dgi_doc(
    narrative: str = "Se debitaron $ 14.500,00 de la Caja de Ahorro en pesos No. 1234567",
    id_txn: str = "987654",
    importe: str = "$ 14.500,00",
    fecha_hora: str = "23:45 - 31/12/2026",
    txn_number: str = "55566677",
    include_anchors: bool = True,
) -> dict:
    segs: list[dict] = []
    if include_anchors:
        segs.extend([
            {"page": 1, "x": 40.0, "y": 760.0, "w": 40.0, "h": 12.0, "text": "Pagos"},
            {"page": 1, "x": 40.0, "y": 740.0, "w": 60.0, "h": 14.0, "text": "Pago DGI"},
            {"page": 1, "x": 40.0, "y": 710.0, "w": 240.0, "h": 12.0, "text": "El pago a DGI ha sido realizado con éxito."},
        ])
    segs.extend([
        {"page": 1, "x": 40.0, "y": 680.0, "w": 400.0, "h": 10.0, "text": narrative},
        {"page": 1, "x": 40.0, "y": 640.0, "w": 90.0, "h": 10.0, "text": "Id Transacción:"},
        {"page": 1, "x": 230.0, "y": 640.0, "w": 80.0, "h": 10.0, "text": id_txn},
        {"page": 1, "x": 40.0, "y": 620.0, "w": 90.0, "h": 10.0, "text": "Descripción:"},
        {"page": 1, "x": 230.0, "y": 620.0, "w": 150.0, "h": 10.0, "text": "PRIVATE TAXPAYER NOTE"},
        {"page": 1, "x": 40.0, "y": 600.0, "w": 90.0, "h": 10.0, "text": "Importe:"},
        {"page": 1, "x": 230.0, "y": 600.0, "w": 80.0, "h": 10.0, "text": importe},
        {"page": 1, "x": 40.0, "y": 580.0, "w": 120.0, "h": 10.0, "text": "Fecha y hora del pago:"},
        {"page": 1, "x": 230.0, "y": 580.0, "w": 120.0, "h": 10.0, "text": fecha_hora},
        {"page": 1, "x": 40.0, "y": 560.0, "w": 120.0, "h": 10.0, "text": "Número de transacción:"},
        {"page": 1, "x": 230.0, "y": 560.0, "w": 80.0, "h": 10.0, "text": txn_number},
    ])
    return {"pageWidth": 612.0, "pageHeight": 792.0, "segments": segs}


class ReceiptParsersTest(unittest.TestCase):
    def test_parse_itau_pagos_multiline_and_exact_amounts(self):
        doc = make_itau_pagos_doc(service_lines=["HEALTH PLAN", "FAMILY COVERAGE"])
        parsed, err = sync_mod.parse_receipt_document(doc, HMAC_SECRET.encode())
        self.assertIsNone(err)
        self.assertEqual(parsed["template"], "itau_pagos")
        self.assertEqual(parsed["service"], "HEALTH PLAN FAMILY COVERAGE")
        self.assertEqual(parsed["txnDate"], "2026-11-15")
        self.assertEqual(parsed["amountRaw"], "3233.90")
        self.assertEqual(parsed["currencyCode"], "UYU")
        self.assertEqual(len(parsed["receiptKey"]), 64)
        # Sensitive fields must never appear in parsed output.
        serialized = json.dumps(parsed)
        self.assertNotIn("9999999-0", serialized)
        self.assertNotIn("SECRET-REF-123", serialized)
        self.assertNotIn("12345678", serialized)

    def test_parse_itau_pagos_fail_closed_cases(self):
        cases = [
            (make_itau_pagos_doc(include_anchors=False), "unrecognized_format"),
            (make_itau_pagos_doc(debitado="$ 3.234,00"), "amount_mismatch"),
            (make_itau_pagos_doc(moneda="Dólares"), "currency_mismatch"),
            (make_itau_pagos_doc(importe="$ 0,00", debitado="$ 0,00"), "ambiguous_amount"),
            (make_itau_pagos_doc(txn_number=""), "missing_txn_id"),
            (make_itau_pagos_doc(fecha="30/02/2026"), "missing_date"),
        ]
        for doc, expected_err in cases:
            with self.subTest(expected_err):
                parsed, err = sync_mod.parse_itau_pagos(doc, HMAC_SECRET.encode())
                self.assertIsNone(parsed)
                self.assertEqual(err, expected_err)

    def test_parse_itau_dgi_local_date_no_utc_shift_and_ignores_description(self):
        doc = make_itau_dgi_doc(fecha_hora="23:45 - 31/12/2026")
        parsed, err = sync_mod.parse_receipt_document(doc, HMAC_SECRET.encode())
        self.assertIsNone(err)
        self.assertEqual(parsed["template"], "itau_dgi")
        self.assertEqual(parsed["service"], "Pago DGI")
        self.assertEqual(parsed["txnDate"], "2026-12-31")
        self.assertEqual(parsed["amountRaw"], "14500.00")
        self.assertEqual(parsed["currencyCode"], "UYU")
        serialized = json.dumps(parsed)
        self.assertNotIn("PRIVATE TAXPAYER NOTE", serialized)
        self.assertNotIn("987654", serialized)
        self.assertNotIn("55566677", serialized)

    def test_parse_itau_dgi_fail_closed_cases(self):
        cases = [
            (make_itau_dgi_doc(include_anchors=False), "unrecognized_format"),
            (make_itau_dgi_doc(importe="$ 14.501,00"), "amount_mismatch"),
            (make_itau_dgi_doc(importe="USD 14.500,00"), "currency_mismatch"),
            (make_itau_dgi_doc(fecha_hora="24:10 - 31/12/2026"), "missing_date"),
            (make_itau_dgi_doc(id_txn=""), "missing_txn_id"),
        ]
        for doc, expected_err in cases:
            with self.subTest(expected_err):
                parsed, err = sync_mod.parse_itau_dgi(doc, HMAC_SECRET.encode())
                self.assertIsNone(parsed)
                self.assertEqual(err, expected_err)

    def test_shift_month_across_year_boundaries(self):
        self.assertEqual(sync_mod.shift_month("2026-01", -1), "2025-12")
        self.assertEqual(sync_mod.shift_month("2026-12", 1), "2027-01")

    def test_single_digit_dates_and_dgi_seconds_parsed_strictly(self):
        self.assertEqual(sync_mod.parse_dmy_date("9/12/2026"), "2026-12-09")
        self.assertEqual(sync_mod.parse_dgi_datetime_to_local_date("9:05:12 - 9/12/2026"), "2026-12-09")
        self.assertIsNone(sync_mod.parse_dgi_datetime_to_local_date("9:05:60 - 9/12/2026"))
        self.assertIsNone(sync_mod.parse_dmy_date("31/2/2026"))

    def test_parse_itau_dgi_handles_subpoint_y_jitter_in_narrative(self):
        doc = make_itau_dgi_doc()
        # Split the narrative into two segments with slight vertical jitter (+0.3 pt on right half).
        doc["segments"] = [s for s in doc["segments"] if not s["text"].startswith("Se debitaron")]
        doc["segments"].extend([
            {"page": 1, "x": 36.0, "y": 680.0, "w": 240.0, "h": 10.0, "text": "Se debitaron $ 14.500,00 de la Caja de Ahorro"},
            {"page": 1, "x": 290.0, "y": 680.3, "w": 180.0, "h": 10.0, "text": "en pesos No. 1234567 para realizar el pago a DGI"},
        ])
        parsed, err = sync_mod.parse_itau_dgi(doc, HMAC_SECRET.encode())
        self.assertIsNone(err)
        self.assertEqual(parsed["amountRaw"], "14500.00")
        self.assertEqual(parsed["currencyCode"], "UYU")


class ConfigAndTransportSecurityTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="receipt-sync-sec-"))
        os.chmod(self.tmp, 0o700)
        self.cfg_dir = self.tmp / "cfg"
        self.cfg_dir.mkdir(mode=0o700)
        os.chmod(self.cfg_dir, 0o700)
        self.watch_dir = self.tmp / "watch"
        self.watch_dir.mkdir(mode=0o700)
        self.state_dir = self.tmp / "state"

        self.ca_file = self.cfg_dir / "ca.crt"
        self.ca_file.write_text("dummy-ca")
        self.token_file = self.cfg_dir / "token"
        self.token_file.write_text(f"{BEARER_TOKEN}\n")
        os.chmod(self.token_file, 0o600)
        self.hmac_file = self.cfg_dir / "hmac"
        self.hmac_file.write_text(f"{HMAC_SECRET}\n")
        os.chmod(self.hmac_file, 0o600)

        self.cfg_path = self.cfg_dir / "config.json"
        self.write_config()

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_config(self, overrides: dict | None = None):
        data = {
            "endpoint": "https://budget-spin.ts.local/api/ingest/receipts",
            "expectedHostIp": "100.64.0.10",
            "caCertPath": str(self.ca_file),
            "tokenFile": str(self.token_file),
            "hmacSecretFile": str(self.hmac_file),
            "sinceDate": "2026-01-01",
            "watchDirs": [str(self.watch_dir)],
            "stateDir": str(self.state_dir),
            "services": {
                "EXAMPLE SERVICE": {"billName": "Example Utility", "billMonthOffset": 0},
                "Pago DGI": {"billName": "Tax Authority", "billMonthOffset": -1},
            },
        }
        if overrides:
            data.update(overrides)
        self.cfg_path.write_text(json.dumps(data))
        os.chmod(self.cfg_path, 0o600)

    def test_load_config_accepts_valid_private_config(self):
        cfg = sync_mod.load_config(self.cfg_path)
        self.assertEqual(cfg["bearerToken"], BEARER_TOKEN)
        self.assertEqual(cfg["hmacSecret"], HMAC_SECRET.encode())

    def test_rejects_loose_permissions_symlink_git_icloud_and_reused_secret(self):
        os.chmod(self.cfg_path, 0o644)
        with self.assertRaises(sync_mod.ConfigError):
            sync_mod.load_config(self.cfg_path)
        os.chmod(self.cfg_path, 0o600)

        link_path = self.cfg_dir / "link.json"
        os.symlink(self.cfg_path, link_path)
        with self.assertRaises(sync_mod.ConfigError):
            sync_mod.load_config(link_path)

        # Config inside a Git repo
        git_dir = self.tmp / "repo"
        (git_dir / ".git").mkdir(parents=True)
        with self.assertRaises(sync_mod.ConfigError):
            sync_mod.validate_config_location(git_dir / "config.json")

        # Config inside iCloud Mobile Documents
        icloud_path = self.tmp / "Library" / "Mobile Documents" / "config.json"
        with self.assertRaises(sync_mod.ConfigError):
            sync_mod.validate_config_location(icloud_path)

        # hmacSecret == bearerToken
        self.hmac_file.write_text(f"{BEARER_TOKEN}\n")
        os.chmod(self.hmac_file, 0o600)
        with self.assertRaises(sync_mod.ConfigError):
            sync_mod.load_config(self.cfg_path)

    def test_preflight_rejects_http_public_ip_wrong_expected_ip_and_redirects(self):
        with self.assertRaises(sync_mod.TransportError):
            sync_mod.post_receipt_batch("http://budget-spin.ts.local/api/ingest/receipts", BEARER_TOKEN, str(self.ca_file), "100.64.0.10", {})

        with patch.object(socket, "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))]):
            with self.assertRaises(sync_mod.TransportError):
                sync_mod.resolve_and_verify_tailscale_ip("budget-spin.ts.local", 443, None)

        with patch.object(socket, "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("100.64.0.11", 443))]):
            with self.assertRaises(sync_mod.TransportError):
                sync_mod.resolve_and_verify_tailscale_ip("budget-spin.ts.local", 443, "100.64.0.10")

        # Redirect 302 rejected and HTTPS_PROXY ignored
        class FakeResp:
            status = 302
            def read(self, _n):
                return b""

        class FakeConn:
            def __init__(self, *args, **kwargs):
                pass
            def request(self, *args, **kwargs):
                pass
            def getresponse(self):
                return FakeResp()
            def close(self):
                pass

        with patch.dict(os.environ, {"HTTPS_PROXY": "http://127.0.0.1:9999"}), \
             patch.object(sync_mod, "resolve_and_verify_tailscale_ip", return_value="100.64.0.10"), \
             patch.object(sync_mod, "build_tls_context", return_value=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)), \
             patch.object(sync_mod, "PinnedTailscaleHTTPSConnection", FakeConn):
            with self.assertRaises(sync_mod.TransportError):
                sync_mod.post_receipt_batch("https://budget-spin.ts.local/api/ingest/receipts", BEARER_TOKEN, str(self.ca_file), "100.64.0.10", {"receipts": []})

    def test_pinned_cert_sha256_config_validation_and_unverified_context_guard(self):
        # Neither caCertPath nor pinnedCertSha256 -> ConfigError
        self.write_config({"caCertPath": None, "pinnedCertSha256": None})
        with self.assertRaises(sync_mod.ConfigError):
            sync_mod.load_config(self.cfg_path)

        # Malformed pinnedCertSha256 (short, uppercase, non-hex) -> ConfigError
        for bad_pin in ["abc123", "A" * 64, "g" * 64, 12345]:
            with self.subTest(bad_pin=bad_pin):
                self.write_config({"caCertPath": None, "pinnedCertSha256": bad_pin})
                with self.assertRaises(sync_mod.ConfigError):
                    sync_mod.load_config(self.cfg_path)

        # Valid pinnedCertSha256 alone (without caCertPath) -> accepted
        synthetic_pin = "0" * 64
        self.write_config({"caCertPath": None, "pinnedCertSha256": synthetic_pin})
        cfg = sync_mod.load_config(self.cfg_path)
        self.assertIsNone(cfg["caCertPath"])
        self.assertEqual(cfg["pinnedCertSha256"], synthetic_pin)

        # Non-PEM caCertPath paired with pinnedCertSha256 -> ConfigError
        self.write_config({"caCertPath": str(self.ca_file), "pinnedCertSha256": synthetic_pin})
        with self.assertRaises(sync_mod.ConfigError):
            sync_mod.load_config(self.cfg_path)

        # Defense-in-depth: unverified SSLContext without a pin must be rejected
        unverified_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        unverified_ctx.check_hostname = False
        unverified_ctx.verify_mode = ssl.CERT_NONE
        with self.assertRaises(ssl.SSLCertVerificationError):
            sync_mod.PinnedTailscaleHTTPSConnection(
                hostname="budget-spin.ts.local",
                port=443,
                verified_ip="100.64.0.10",
                context=unverified_ctx,
                pinned_cert_sha256=None,
            )

    @unittest.skipUnless(shutil.which("openssl"), "openssl binary not available")
    def test_pinned_cert_sha256_accepts_match_and_blocks_mismatch_before_sending_token(self):
        # Generate a self-signed leaf cert with CA:TRUE but WITHOUT keyCertSign
        # (matching Traefik's self-signed cert profile that LibreSSL rejects as a CA).
        cert_path = self.cfg_dir / "leaf.crt"
        key_path = self.cfg_dir / "leaf.key"
        cnf_path = self.cfg_dir / "openssl.cnf"
        cnf_path.write_text(
            "[req]\n"
            "distinguished_name = dn\n"
            "x509_extensions = v3_ext\n"
            "prompt = no\n"
            "[dn]\n"
            "CN = *.ts.local\n"
            "[v3_ext]\n"
            "basicConstraints = critical, CA:TRUE\n"
            "keyUsage = critical, digitalSignature, keyEncipherment\n"
            "subjectAltName = DNS:budget-spin.ts.local, IP:127.0.0.1\n"
        )
        gen = subprocess.run(
            [
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-keyout", str(key_path), "-out", str(cert_path),
                "-days", "1", "-config", str(cnf_path),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        self.assertEqual(gen.returncode, 0, gen.stderr)

        der_bytes = ssl.PEM_cert_to_DER_cert(cert_path.read_text())
        expected_pin = hashlib.sha256(der_bytes).hexdigest()
        wrong_pin = ("1" if expected_pin[0] != "1" else "2") + expected_pin[1:]

        # Config cross-check: matching caCertPath + pinnedCertSha256 succeeds; mismatch fails.
        self.write_config({"caCertPath": str(cert_path), "pinnedCertSha256": expected_pin})
        cfg = sync_mod.load_config(self.cfg_path)
        self.assertEqual(cfg["pinnedCertSha256"], expected_pin)

        self.write_config({"caCertPath": str(cert_path), "pinnedCertSha256": wrong_pin})
        with self.assertRaises(sync_mod.ConfigError):
            sync_mod.load_config(self.cfg_path)

        # Start an ephemeral local TLS server on 127.0.0.1 and record any received bytes.
        server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        server_ctx.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))

        def run_one_request(pin_to_use: str) -> tuple[bytes, tuple[int, dict | None] | Exception]:
            received: list[bytes] = []
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind(("127.0.0.1", 0))
            port = srv.getsockname()[1]
            srv.listen(1)
            srv.settimeout(5.0)

            def serve_once():
                try:
                    conn, _ = srv.accept()
                    with conn:
                        conn.settimeout(3.0)
                        try:
                            with server_ctx.wrap_socket(conn, server_side=True) as tls_conn:
                                data = tls_conn.recv(8192)
                                if data:
                                    received.append(data)
                                    body = b'{"ok":true,"inserted":0,"skipped":0,"linked":0,"conflicts":0,"linkWarnings":0}'
                                    resp = (
                                        b"HTTP/1.1 200 OK\r\n"
                                        b"Content-Type: application/json\r\n"
                                        + f"Content-Length: {len(body)}\r\n".encode("ascii")
                                        + b"Connection: close\r\n\r\n"
                                        + body
                                    )
                                    tls_conn.sendall(resp)
                        except (OSError, ssl.SSLError):
                            pass
                finally:
                    srv.close()

            t = threading.Thread(target=serve_once, daemon=True)
            t.start()
            try:
                with patch.object(sync_mod, "resolve_and_verify_tailscale_ip", return_value="127.0.0.1"):
                    res = sync_mod.post_receipt_batch(
                        f"https://budget-spin.ts.local:{port}/api/ingest/receipts",
                        BEARER_TOKEN,
                        str(cert_path),
                        "100.64.0.10",
                        {"receipts": [], "parseFailures": {}},
                        timeout=5.0,
                        pinned_cert_sha256=pin_to_use,
                    )
                return b"".join(received), res
            except Exception as exc:
                return b"".join(received), exc
            finally:
                t.join(timeout=5.0)

        # 1. Matching pin succeeds and delivers Authorization header.
        wire_ok, res_ok = run_one_request(expected_pin)
        self.assertIsInstance(res_ok, tuple)
        self.assertEqual(res_ok[0], 200)
        self.assertTrue(res_ok[1]["ok"])
        self.assertIn(f"Authorization: Bearer {BEARER_TOKEN}".encode("utf-8"), wire_ok)

        # 2. Mismatched pin fails closed BEFORE transmitting any HTTP bytes / Bearer token.
        wire_bad, res_bad = run_one_request(wrong_pin)
        self.assertIsInstance(res_bad, sync_mod.TransportError)
        self.assertEqual(wire_bad, b"")
        self.assertNotIn(BEARER_TOKEN.encode("utf-8"), wire_bad)


class SyncWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="receipt-sync-flow-"))
        os.chmod(self.tmp, 0o700)
        self.cfg_dir = self.tmp / "cfg"
        self.cfg_dir.mkdir(mode=0o700)
        os.chmod(self.cfg_dir, 0o700)
        self.watch_dir = self.tmp / "watch"
        self.watch_dir.mkdir(mode=0o700)
        self.state_dir = self.tmp / "state"

        self.ca_file = self.cfg_dir / "ca.crt"
        self.ca_file.write_text("dummy-ca")
        self.token_file = self.cfg_dir / "token"
        self.token_file.write_text(f"{BEARER_TOKEN}\n")
        os.chmod(self.token_file, 0o600)
        self.hmac_file = self.cfg_dir / "hmac"
        self.hmac_file.write_text(f"{HMAC_SECRET}\n")
        os.chmod(self.hmac_file, 0o600)

        self.cfg_path = self.cfg_dir / "config.json"
        self.cfg_path.write_text(json.dumps({
            "endpoint": "https://budget-spin.ts.local/api/ingest/receipts",
            "expectedHostIp": "100.64.0.10",
            "caCertPath": str(self.ca_file),
            "tokenFile": str(self.token_file),
            "hmacSecretFile": str(self.hmac_file),
            "sinceDate": "2026-01-01",
            "watchDirs": [str(self.watch_dir)],
            "stateDir": str(self.state_dir),
            "services": {
                "EXAMPLE SERVICE": {"billName": "Example Utility", "billMonthOffset": 0},
                "Pago DGI": {"billName": "Tax Authority", "billMonthOffset": -1},
            },
        }))
        os.chmod(self.cfg_path, 0o600)

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_pdf(self, name: str, payload: bytes, age_seconds: float = 10.0) -> Path:
        p = self.watch_dir / name
        p.write_bytes(b"%PDF-1.4\n" + payload)
        old_ts = time.time() - age_seconds
        os.utime(p, (old_ts, old_ts))
        return p

    def test_dry_run_sanitized_no_network_no_state(self):
        self.write_pdf("private-filename-nov.pdf", b"receipt-1")
        post_called = False
        def fake_post(*args, **_kwargs):
            nonlocal post_called
            post_called = True
            return 200, {"ok": True}

        code, summary = sync_mod.run_sync(
            self.cfg_path,
            dry_run=True,
            extractor_fn=lambda _: make_itau_pagos_doc(),
            post_fn=fake_post,
        )
        self.assertEqual(code, 0)
        self.assertFalse(post_called)
        self.assertFalse(self.state_dir.exists())
        dumped = json.dumps(summary)
        self.assertNotIn("private-filename-nov.pdf", dumped)
        self.assertNotIn(str(self.watch_dir), dumped)
        self.assertEqual(summary["receipts"][0]["billMonth"], "2026-11")
        self.assertEqual(len(summary["receipts"][0]["receiptKeyPrefix"]), 8)

    def test_recent_mtime_defers_cleanly_without_advancing_hash(self):
        self.write_pdf("fresh.pdf", b"fresh", age_seconds=0.1)
        code, summary = sync_mod.run_sync(
            self.cfg_path,
            extractor_fn=lambda _: make_itau_pagos_doc(),
            post_fn=lambda *_, **__: (200, {"ok": True}),
        )
        self.assertEqual(code, 0)
        self.assertEqual(summary["status"], "deferred")
        self.assertFalse((self.state_dir / "last-synced.hash").exists())

    def test_icloud_dataless_old_file_skipped_and_recent_edeadlk_recovers_or_defers(self):
        import errno as errno_mod
        from types import SimpleNamespace

        old_pdf = self.write_pdf("old-evicted.pdf", b"old-body", age_seconds=100.0)
        recent_pdf = self.write_pdf("recent-evicted.pdf", b"recent-body", age_seconds=10.0)
        old_real_st = old_pdf.stat()
        recent_real_st = recent_pdf.stat()

        real_fstat = os.fstat
        real_read = os.read
        first_edeadlk = {"raised": False}

        def fake_fstat(fd):
            st = real_fstat(fd)
            if (st.st_dev, st.st_ino) == (old_real_st.st_dev, old_real_st.st_ino):
                return SimpleNamespace(
                    st_mode=st.st_mode, st_dev=st.st_dev, st_ino=st.st_ino,
                    st_size=st.st_size, st_mtime=1704067200.0,  # 2024-01-01
                    st_flags=sync_mod.SF_DATALESS,
                )
            if (st.st_dev, st.st_ino) == (recent_real_st.st_dev, recent_real_st.st_ino):
                return SimpleNamespace(
                    st_mode=st.st_mode, st_dev=st.st_dev, st_ino=st.st_ino,
                    st_size=st.st_size, st_mtime=st.st_mtime,
                    st_flags=sync_mod.SF_DATALESS,
                )
            return st

        def fake_read(fd, n):
            st = real_fstat(fd)
            if (st.st_dev, st.st_ino) == (recent_real_st.st_dev, recent_real_st.st_ino) and not first_edeadlk["raised"]:
                first_edeadlk["raised"] = True
                raise OSError(errno_mod.EDEADLK, "Resource deadlock avoided")
            return real_read(fd, n)

        with patch.object(os, "fstat", side_effect=fake_fstat), patch.object(os, "read", side_effect=fake_read):
            items, defer_reason, dataless_pending = sync_mod.scan_watch_dirs([str(self.watch_dir)], since_date="2026-12-01")

        self.assertIsNone(defer_reason)
        self.assertEqual(dataless_pending, 0)
        self.assertTrue(first_edeadlk["raised"])
        self.assertEqual(len(items), 1)
        self.assertIn("recent-evicted.pdf", items[0][0])
        self.assertEqual(items[0][2], b"%PDF-1.4\nrecent-body")

        # If a recent dataless file still returns EDEADLK, skip it without blocking local PDFs!
        local_pdf = self.write_pdf("local-ok.pdf", b"local-body", age_seconds=10.0)
        local_real_st = local_pdf.stat()

        def dataless_only_edeadlk(fd, n):
            st = real_fstat(fd)
            if (st.st_dev, st.st_ino) == (recent_real_st.st_dev, recent_real_st.st_ino):
                raise OSError(errno_mod.EDEADLK, "Resource deadlock avoided")
            return real_read(fd, n)

        with patch.object(os, "fstat", side_effect=fake_fstat), \
             patch.object(os, "read", side_effect=dataless_only_edeadlk), \
             patch.object(sync_mod, "_request_icloud_download") as dl_mock:
            items2, defer_reason2, dataless_pending2 = sync_mod.scan_watch_dirs(
                [str(self.watch_dir)], since_date="2026-12-01", trigger_downloads=True
            )

        self.assertIsNone(defer_reason2)
        self.assertEqual(dataless_pending2, 1)
        dl_mock.assert_called_once()
        self.assertEqual(len(items2), 1)
        self.assertIn("local-ok.pdf", items2[0][0])
        self.assertEqual(items2[0][2], b"%PDF-1.4\nlocal-body")
        _ = local_real_st

    def test_chunking_over_50_and_clearing_alert_when_broken_pdf_removed(self):
        docs_by_bytes: dict[bytes, dict | None] = {}
        for i in range(55):
            raw = f"pdf-{i}".encode()
            p = self.write_pdf(f"r-{i:03d}.pdf", raw)
            docs_by_bytes[p.read_bytes()] = make_itau_pagos_doc(txn_number=f"TXN-{i:03d}")
        broken = self.write_pdf("broken.pdf", b"broken-body")
        docs_by_bytes[broken.read_bytes()] = None

        sent_batches: list[dict] = []
        seen_pins: list[str | None] = []
        def fake_post(_ep, _tok, _ca, _ip, payload, pinned_cert_sha256=None):
            sent_batches.append(payload)
            seen_pins.append(pinned_cert_sha256)
            return 200, {"ok": True, "inserted": len(payload["receipts"]), "skipped": 0, "linked": len(payload["receipts"]), "conflicts": 0, "linkWarnings": 0}

        code, summary = sync_mod.run_sync(self.cfg_path, extractor_fn=lambda b: docs_by_bytes[b], post_fn=fake_post)
        self.assertEqual(code, 0)
        self.assertEqual(seen_pins, [None, None])
        self.assertEqual(len(sent_batches), 2)
        self.assertEqual(len(sent_batches[0]["receipts"]), 50)
        self.assertEqual(sent_batches[0]["parseFailures"], {})
        self.assertEqual(len(sent_batches[1]["receipts"]), 5)
        self.assertEqual(sent_batches[1]["parseFailures"], {"unreadable_pdf": 1})

        # Second run with no changes hits fast-path (no network call).
        sent_batches.clear()
        code2, summary2 = sync_mod.run_sync(self.cfg_path, extractor_fn=lambda b: docs_by_bytes[b], post_fn=fake_post)
        self.assertEqual(code2, 0)
        self.assertEqual(summary2["status"], "unchanged")
        self.assertEqual(sent_batches, [])

        # Removing broken.pdf triggers a clean empty batch to clear /bills alert.
        broken.unlink()
        code3, summary3 = sync_mod.run_sync(self.cfg_path, extractor_fn=lambda b: docs_by_bytes[b], post_fn=fake_post)
        self.assertEqual(code3, 0)
        self.assertEqual(sent_batches, [{"receipts": [], "parseFailures": {}}])

    def test_http_errors_and_conflicts_do_not_advance_last_synced_hash(self):
        self.write_pdf("one.pdf", b"one")
        for status_code, resp in [(409, {"error": "busy"}), (500, {"error": "fail"}), (200, {"ok": True, "conflicts": 1})]:
            with self.subTest(status_code=status_code, resp=resp):
                code, _ = sync_mod.run_sync(
                    self.cfg_path,
                    extractor_fn=lambda _: make_itau_pagos_doc(),
                    post_fn=lambda *_, **__: (status_code, resp),
                )
                self.assertEqual(code, 1)
                self.assertFalse((self.state_dir / "last-synced.hash").exists())

    def test_run_sync_forwards_pinned_cert_sha256_to_post_fn(self):
        synthetic_pin = "a" * 64
        raw_cfg = json.loads(self.cfg_path.read_text())
        raw_cfg["caCertPath"] = None
        raw_cfg["pinnedCertSha256"] = synthetic_pin
        self.cfg_path.write_text(json.dumps(raw_cfg))
        os.chmod(self.cfg_path, 0o600)
        self.write_pdf("pinned.pdf", b"pinned-body")

        received_pins: list[str | None] = []
        def fake_post(_ep, _tok, _ca, _ip, _payload, pinned_cert_sha256=None):
            received_pins.append(pinned_cert_sha256)
            return 200, {"ok": True, "inserted": 1, "skipped": 0, "linked": 1, "conflicts": 0, "linkWarnings": 0}

        code, summary = sync_mod.run_sync(self.cfg_path, extractor_fn=lambda _: make_itau_pagos_doc(), post_fn=fake_post)
        self.assertEqual(code, 0)
        self.assertEqual(summary["status"], "ok")
        self.assertEqual(received_pins, [synthetic_pin])

    def test_watch_dir_tcc_permission_denied_fails_closed_without_wiping_state(self):
        import errno as errno_mod

        self.write_pdf("ok.pdf", b"ok-body")
        post_calls: list[dict] = []

        def fake_post(_ep, _tok, _ca, _ip, payload, pinned_cert_sha256=None):
            post_calls.append(payload)
            return 200, {"ok": True, "inserted": len(payload["receipts"]), "skipped": 0, "linked": len(payload["receipts"]), "conflicts": 0, "linkWarnings": 0}

        code, _ = sync_mod.run_sync(self.cfg_path, extractor_fn=lambda _: make_itau_pagos_doc(), post_fn=fake_post)
        self.assertEqual(code, 0)
        orig_hash = (self.state_dir / "last-synced.hash").read_text()
        orig_cache = (self.state_dir / "synced-files.json").read_text()
        post_calls.clear()

        # Simulate macOS TCC EPERM on os.listdir(watchDir) when launched from launchd.
        with patch.object(os, "listdir", side_effect=PermissionError(errno_mod.EPERM, "Operation not permitted")):
            with self.assertRaises(sync_mod.WatchDirError) as ctx:
                sync_mod.run_sync(self.cfg_path, extractor_fn=lambda _: make_itau_pagos_doc(), post_fn=fake_post)
            self.assertNotIn(str(self.watch_dir), str(ctx.exception))

        # Must NOT send a fake empty batch or wipe state files!
        self.assertEqual(post_calls, [])
        self.assertEqual((self.state_dir / "last-synced.hash").read_text(), orig_hash)
        self.assertEqual((self.state_dir / "synced-files.json").read_text(), orig_cache)

        # Simulate EPERM during nested os.walk traversal.
        def fake_walk(_top, followlinks=False, onerror=None):
            if onerror is not None:
                onerror(PermissionError(errno_mod.EPERM, "Operation not permitted"))
            return iter([])

        with patch.object(os, "walk", side_effect=fake_walk):
            with self.assertRaises(sync_mod.WatchDirError):
                sync_mod.scan_watch_dirs([str(self.watch_dir)])

        # Simulate missing or symlinked watchDir -> WatchDirError (fail closed).
        with self.assertRaises(sync_mod.WatchDirError):
            sync_mod.scan_watch_dirs([str(self.tmp / "nonexistent-dir")])

        sym_watch = self.tmp / "sym-watch"
        os.symlink(self.watch_dir, sym_watch)
        with self.assertRaises(sync_mod.WatchDirError):
            sync_mod.scan_watch_dirs([str(sym_watch)])

    def test_local_historical_pdf_before_since_date_is_skipped_without_parse_failure(self):
        raw_cfg = json.loads(self.cfg_path.read_text())
        raw_cfg["sinceDate"] = "2026-12-01"
        self.cfg_path.write_text(json.dumps(raw_cfg))
        os.chmod(self.cfg_path, 0o600)

        # Unparseable historical PDF from Nov 10 (21 days before sinceDate) -> skipped cleanly.
        old_broken = self.watch_dir / "historical-nov.pdf"
        old_broken.write_bytes(b"%PDF-1.4\nlegacy-format")
        nov10_ts = 1794342000.0  # 2026-11-10
        os.utime(old_broken, (nov10_ts, nov10_ts))

        # Valid recent PDF from Dec 12 -> imported cleanly with zero parseFailures.
        recent_ok = self.write_pdf("recent-dec.pdf", b"recent-ok", age_seconds=10.0)
        sent_batches: list[dict] = []

        def fake_post(_ep, _tok, _ca, _ip, payload, pinned_cert_sha256=None):
            sent_batches.append(payload)
            return 200, {"ok": True, "inserted": len(payload["receipts"]), "skipped": 0, "linked": len(payload["receipts"]), "conflicts": 0, "linkWarnings": 0}

        code, summary = sync_mod.run_sync(
            self.cfg_path,
            extractor_fn=lambda b: make_itau_pagos_doc(fecha="12/12/2026") if b == recent_ok.read_bytes() else None,
            post_fn=fake_post,
        )
        self.assertEqual(code, 0)
        self.assertEqual(summary["parseFailures"], {})
        self.assertEqual(len(sent_batches), 1)
        self.assertEqual(len(sent_batches[0]["receipts"]), 1)
        self.assertEqual(sent_batches[0]["parseFailures"], {})


class ProviderSecretInstallerAndSwiftE2ETest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node binary not available")
    def test_install_provider_secret_mjs_receipts_atomic_and_validation(self):
        installer_url = (ROOT / "scripts" / "install-provider-secret.mjs").resolve().as_uri()
        with tempfile.TemporaryDirectory(prefix="provider-secret-test-") as td:
            target = Path(td) / "receipt-ingest-token"

            def run_installer(raw: str, replace: bool) -> subprocess.CompletedProcess:
                js = (
                    f"import {{ installProviderSecret }} from {json.dumps(installer_url)};"
                    "const arg = JSON.parse(process.argv[1]);"
                    "await installProviderSecret({ kind: 'receipts', replace: arg.replace, "
                    "rawBytes: Buffer.from(arg.raw, 'utf8'), targets: { receipts: arg.target } });"
                )
                return subprocess.run(
                    ["node", "--input-type=module", "-e", js, json.dumps({"raw": raw, "replace": replace, "target": str(target)})],
                    capture_output=True,
                    text=True,
                    timeout=10,
                )

            ok = run_installer(f"{BEARER_TOKEN}\n", replace=False)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertEqual(target.read_text().strip(), BEARER_TOKEN)
            self.assertEqual([p.name for p in Path(td).iterdir() if p.name.endswith(".tmp")], [])

            # Refuse overwrite without --replace
            dup = run_installer(HMAC_SECRET, replace=False)
            self.assertNotEqual(dup.returncode, 0)
            self.assertEqual(target.read_text().strip(), BEARER_TOKEN)

            # Atomic --replace succeeds
            rep = run_installer(HMAC_SECRET, replace=True)
            self.assertEqual(rep.returncode, 0, rep.stderr)
            self.assertEqual(target.read_text().strip(), HMAC_SECRET)

            # Reject placeholder, short token, and > 512 bytes without leaving .tmp files
            for bad in ["replace-with-a-long-random-token", "short", f"{BEARER_TOKEN}{' ' * 520}"]:
                res = run_installer(bad, replace=True)
                self.assertNotEqual(res.returncode, 0)
            self.assertEqual([p.name for p in Path(td).iterdir() if p.name.endswith(".tmp")], [])

    @unittest.skipUnless(sys.platform == "darwin" and shutil.which("swiftc"), "macOS swiftc required")
    def test_swift_pdfkit_extractor_splits_two_columns_end_to_end(self):
        swift_src = ROOT / "scripts" / "receipt-sync" / "extract_pdf_lines.swift"
        gen_pdf_swift = """
import Foundation
import CoreGraphics
import CoreText

let outUrl = URL(fileURLWithPath: CommandLine.arguments[1])
var box = CGRect(x: 0, y: 0, width: 595, height: 842)
guard let ctx = CGContext(outUrl as CFURL, mediaBox: &box, nil) else { exit(1) }
ctx.beginPDFPage(nil)

func draw(_ text: String, x: CGFloat, y: CGFloat, size: CGFloat = 11) {
    let font = CTFontCreateWithName("Helvetica" as CFString, size, nil)
    let key = NSAttributedString.Key(kCTFontAttributeName as String)
    let attr = NSAttributedString(string: text, attributes: [key: font])
    let line = CTLineCreateWithAttributedString(attr)
    ctx.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(line, ctx)
}

draw("Pago", x: 36, y: 672)
draw("Itaúpagos", x: 36, y: 646)
draw("El pago ha sido realizado con éxito.", x: 54, y: 615)
draw("Servicio", x: 38, y: 585);            draw("Referencia", x: 299.5, y: 585)
draw("EXAMPLE SERVICE", x: 38, y: 572);     draw("SECRET-REF-999", x: 299.5, y: 572)
draw("Moneda", x: 38, y: 549);              draw("Importe del pago", x: 299.5, y: 549)
draw("Pesos", x: 38, y: 536);               draw("$ 3.233,90", x: 299.5, y: 536)
draw("Cuenta de origen", x: 38, y: 513);    draw("Monto debitado", x: 299.5, y: 513)
draw("999999-0", x: 38, y: 500);            draw("$ 3.233,90", x: 299.5, y: 500)
draw("Número de transacción", x: 38, y: 477); draw("Fecha de pago", x: 299.5, y: 477)
draw("SYNTH-TXN-42", x: 38, y: 464);        draw("09/12/2026", x: 299.5, y: 464)

ctx.endPDFPage()
ctx.closePDF()
"""
        with tempfile.TemporaryDirectory(prefix="swift-pdfkit-e2e-") as td:
            bin_path = Path(td) / "pdf-extract"
            pdf_path = Path(td) / "synthetic-itau-pagos.pdf"
            comp = subprocess.run(["swiftc", "-O", "-o", str(bin_path), str(swift_src)], capture_output=True, text=True, timeout=60)
            self.assertEqual(comp.returncode, 0, comp.stderr)
            gen = subprocess.run(["swift", "-e", gen_pdf_swift, str(pdf_path)], capture_output=True, text=True, timeout=30)
            self.assertEqual(gen.returncode, 0, gen.stderr)

            doc = sync_mod.extract_pdf_doc(pdf_path.read_bytes(), str(bin_path))
            self.assertIsNotNone(doc)
            parsed, err = sync_mod.parse_receipt_document(doc, HMAC_SECRET.encode())
            self.assertIsNone(err)
            self.assertEqual(parsed["template"], "itau_pagos")
            self.assertEqual(parsed["service"], "EXAMPLE SERVICE")
            self.assertEqual(parsed["txnDate"], "2026-12-09")
            self.assertEqual(parsed["amountRaw"], "3233.90")
            self.assertEqual(parsed["currencyCode"], "UYU")
            dumped = json.dumps(parsed)
            self.assertNotIn("SECRET-REF-999", dumped)
            self.assertNotIn("999999-0", dumped)
            self.assertNotIn("SYNTH-TXN-42", dumped)

            # Second synthetic PDF: Pago DGI key-value layout end-to-end.
            gen_dgi_swift = """
import Foundation
import CoreGraphics
import CoreText

let outUrl = URL(fileURLWithPath: CommandLine.arguments[1])
var box = CGRect(x: 0, y: 0, width: 595, height: 842)
guard let ctx = CGContext(outUrl as CFURL, mediaBox: &box, nil) else { exit(1) }
ctx.beginPDFPage(nil)

func draw(_ text: String, x: CGFloat, y: CGFloat, size: CGFloat = 11) {
    let font = CTFontCreateWithName("Helvetica" as CFString, size, nil)
    let key = NSAttributedString.Key(kCTFontAttributeName as String)
    let attr = NSAttributedString(string: text, attributes: [key: font])
    let line = CTLineCreateWithAttributedString(attr)
    ctx.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(line, ctx)
}

draw("Pagos", x: 36, y: 675)
draw("Pago DGI", x: 36, y: 649)
draw("El pago a DGI ha sido realizada con éxito.", x: 36, y: 619)
draw("Se debitaron $ 27.500,00 de la Caja de Ahorro en pesos No. 0000000 para realizar el pago a DGI", x: 36, y: 593)
draw("Id Transacción:", x: 38, y: 556);        draw("SYNTH-ID-77", x: 212.3, y: 556)
draw("Descripción:", x: 38, y: 543);           draw("PRIVATE TAXPAYER NOTE", x: 212.3, y: 543)
draw("Importe:", x: 38, y: 530);               draw("$ 27.500,00", x: 212.3, y: 530)
draw("Fecha y hora del pago:", x: 38, y: 517); draw("19:52 - 12/12/2026", x: 212.3, y: 517)
draw("Número de transacción:", x: 38, y: 504); draw("SYNTH-NUM-88", x: 212.3, y: 504)

ctx.endPDFPage()
ctx.closePDF()
"""
            dgi_pdf = Path(td) / "synthetic-pago-dgi.pdf"
            gen2 = subprocess.run(["swift", "-e", gen_dgi_swift, str(dgi_pdf)], capture_output=True, text=True, timeout=30)
            self.assertEqual(gen2.returncode, 0, gen2.stderr)
            doc2 = sync_mod.extract_pdf_doc(dgi_pdf.read_bytes(), str(bin_path))
            self.assertIsNotNone(doc2)
            parsed2, err2 = sync_mod.parse_receipt_document(doc2, HMAC_SECRET.encode())
            self.assertIsNone(err2)
            self.assertEqual(parsed2["template"], "itau_dgi")
            self.assertEqual(parsed2["service"], "Pago DGI")
            self.assertEqual(parsed2["txnDate"], "2026-12-12")
            self.assertEqual(parsed2["amountRaw"], "27500.00")
            self.assertEqual(parsed2["currencyCode"], "UYU")
            dumped2 = json.dumps(parsed2)
            self.assertNotIn("PRIVATE TAXPAYER NOTE", dumped2)
            self.assertNotIn("SYNTH-ID-77", dumped2)
            self.assertNotIn("SYNTH-NUM-88", dumped2)
            self.assertNotIn("0000000", dumped2)


if __name__ == "__main__":
    unittest.main()
