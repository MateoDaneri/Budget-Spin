#!/usr/bin/env python3
"""Minimal Mac client to extract Itaú PDF receipts locally and push metadata to BudgetSpin.

Stdlib-only (Python 3.9+ compatible). Never sends PDF bytes, account numbers,
references, or local file paths to the server.
"""
from __future__ import annotations

import argparse
import datetime
import errno
import fcntl
import hashlib
import hmac
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.parse

PARSER_VERSION = "v1"
MAX_PDF_BYTES = 4 * 1024 * 1024
MAX_CONFIG_BYTES = 64 * 1024
MAX_SECRET_BYTES = 512
MAX_BATCH_SIZE = 50
MTIME_SETTLE_SECONDS = 2.0
EXTRACTOR_TIMEOUT_SECONDS = 15
# macOS APFS FileProvider flag for iCloud Drive files evicted to cloud storage.
SF_DATALESS = 0x40000000
# Receipt PDFs created more than 2 days before sinceDate cannot represent payments
# made on or after sinceDate (2-day cushion covers timezone offsets and clock skew).
SINCE_MTIME_BUFFER_DAYS = 2

CGNAT_NET = ipaddress.IPv4Network("100.64.0.0/10")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{32,256}$")
CERT_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
PEM_CERT_RE = re.compile(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", re.DOTALL)
KNOWN_PLACEHOLDERS = frozenset({"replace-with-a-long-random-token"})
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DMY_RE = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})$")
DGI_DT_RE = re.compile(r"^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*-\s*(\d{1,2})/(\d{1,2})/(\d{4})$")
DGI_SUCCESS_RE = re.compile(r"^El pago a DGI ha sido realizad[oa] con éxito\.$", re.IGNORECASE)
DGI_NARRATIVE_RE = re.compile(
    r"Se debitaron\s+(\$|U\$S|USD|UYU)\s+([0-9.,]+)\s+de la\s+"
    r"(?:Caja de Ahorro|Cuenta Corriente)\s+en\s+(pesos|dólares|dolares)\s+No\.",
    re.IGNORECASE,
)
AMOUNT_PREFIX_RE = re.compile(r"^(\$|U\$S|USD|UYU)\s*([0-9.,]+)$", re.IGNORECASE)
UY_DOT_THOUSANDS_RE = re.compile(r"^\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?$")
UY_PLAIN_RE = re.compile(r"^\d{1,15}(?:,\d{1,2})?$")

ITAU_PAGOS_LEFT_LABELS = frozenset({
    "servicio",
    "moneda",
    "cuenta de origen",
    "número de transacción",
    "numero de transaccion",
})
ITAU_PAGOS_RIGHT_LABELS = frozenset({
    "importe del pago",
    "monto debitado",
    "fecha de pago",
    "referencia",
})
ITAU_PAGOS_ALL_LABELS = ITAU_PAGOS_LEFT_LABELS | ITAU_PAGOS_RIGHT_LABELS


class ConfigError(Exception):
    pass


class TransportError(Exception):
    pass


class WatchDirError(Exception):
    pass


def identity_text(value: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", value).strip()).lower()


def is_valid_token(value: str) -> bool:
    return bool(TOKEN_RE.match(value)) and value not in KNOWN_PLACEHOLDERS


def is_real_date(iso_date: str) -> bool:
    if not DATE_RE.match(iso_date):
        return False
    try:
        year, month, day = (int(part) for part in iso_date.split("-"))
        datetime.date(year, month, day)
        return True
    except ValueError:
        return False


def shift_month(month: str, offset: int) -> str:
    year = int(month[:4])
    month_num = int(month[5:7])
    total = year * 12 + (month_num - 1) + offset
    new_year = total // 12
    new_month = (total % 12) + 1
    return f"{new_year:04d}-{new_month:02d}"


def normalize_currency_symbol(token: str) -> str | None:
    upper = token.strip().upper()
    if upper in ("$", "UYU"):
        return "UYU"
    if upper in ("U$S", "USD"):
        return "USD"
    return None


def normalize_currency_word(word: str) -> str | None:
    norm = identity_text(word)
    if norm == "pesos":
        return "UYU"
    if norm in ("dólares", "dolares"):
        return "USD"
    return None


def parse_uy_number_to_cents(raw_number: str) -> tuple[int, str] | None:
    """Parse Uruguayan decimal format (e.g. '3.233,90' or '1234') without floats.

    Returns (cents_int, canonical_dot_decimal_str) or None on invalid/zero values.
    """
    text = raw_number.strip()
    if not text:
        return None
    if not (UY_DOT_THOUSANDS_RE.match(text) or UY_PLAIN_RE.match(text)):
        return None
    if "," in text:
        whole_part, frac_part = text.split(",", 1)
    else:
        whole_part, frac_part = text, ""
    whole_digits = whole_part.replace(".", "")
    if not whole_digits.isdigit() or len(whole_digits) > 15:
        return None
    whole_int = int(whole_digits)
    if frac_part:
        if not frac_part.isdigit() or len(frac_part) > 2:
            return None
        frac_padded = frac_part.ljust(2, "0")
        cents = whole_int * 100 + int(frac_padded)
        dot_str = f"{whole_int}.{frac_padded}"
    else:
        cents = whole_int * 100
        dot_str = f"{whole_int}.00"
    if cents <= 0:
        return None
    return cents, dot_str


def parse_uy_amount(raw: str) -> tuple[str, int, str] | None:
    """Parse '<currency> <uy_number>' into (currency_code, cents_int, dot_str)."""
    m = AMOUNT_PREFIX_RE.match(raw.strip())
    if not m:
        return None
    currency = normalize_currency_symbol(m.group(1))
    if not currency:
        return None
    parsed_num = parse_uy_number_to_cents(m.group(2))
    if parsed_num is None:
        return None
    cents, dot_str = parsed_num
    return currency, cents, dot_str


def parse_dmy_date(raw: str) -> str | None:
    m = DMY_RE.match(raw.strip())
    if not m:
        return None
    day, month, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
    try:
        d = datetime.date(year, month, day)
    except ValueError:
        return None
    return d.isoformat()


def parse_dgi_datetime_to_local_date(raw: str) -> str | None:
    m = DGI_DT_RE.match(raw.strip())
    if not m:
        return None
    hour, minute = int(m.group(1)), int(m.group(2))
    second = int(m.group(3)) if m.group(3) is not None else 0
    day, month, year = int(m.group(4)), int(m.group(5)), int(m.group(6))
    if not (0 <= hour <= 23 and 0 <= minute <= 59 and 0 <= second <= 59):
        return None
    try:
        d = datetime.date(year, month, day)
    except ValueError:
        return None
    return d.isoformat()


def compute_receipt_key(hmac_secret: bytes, payload: str) -> str:
    return hmac.new(hmac_secret, payload.encode("utf-8"), hashlib.sha256).hexdigest()


def _valid_doc(doc: object) -> tuple[float, float, list[dict]] | None:
    if not isinstance(doc, dict):
        return None
    pw = doc.get("pageWidth")
    ph = doc.get("pageHeight")
    segs = doc.get("segments")
    if not isinstance(pw, (int, float)) or not isinstance(ph, (int, float)):
        return None
    if pw <= 0 or ph <= 0 or not isinstance(segs, list) or not segs:
        return None
    valid_segs: list[dict] = []
    for seg in segs:
        if not isinstance(seg, dict):
            return None
        if not isinstance(seg.get("text"), str):
            return None
        if not isinstance(seg.get("x"), (int, float)) or not isinstance(seg.get("y"), (int, float)):
            return None
        valid_segs.append(seg)
    return float(pw), float(ph), valid_segs


def _extract_column_fields(col_segments: list[dict], known_labels: frozenset[str], multiline_labels: frozenset[str]) -> dict[str, str]:
    ordered = sorted(col_segments, key=lambda s: (-float(s["y"]), float(s["x"])))
    fields: dict[str, str] = {}
    idx = 0
    while idx < len(ordered):
        text = ordered[idx]["text"].strip()
        norm = identity_text(text.rstrip(":"))
        if norm in known_labels:
            if norm in multiline_labels:
                parts: list[str] = []
                idx += 1
                while idx < len(ordered):
                    nxt = ordered[idx]["text"].strip()
                    nxt_norm = identity_text(nxt.rstrip(":"))
                    if nxt_norm in known_labels or nxt_norm in ITAU_PAGOS_ALL_LABELS:
                        break
                    if nxt:
                        parts.append(nxt)
                    idx += 1
                if parts:
                    fields[norm] = re.sub(r"\s+", " ", " ".join(parts)).strip()
                continue
            else:
                if idx + 1 < len(ordered):
                    nxt = ordered[idx + 1]["text"].strip()
                    nxt_norm = identity_text(nxt.rstrip(":"))
                    if nxt and nxt_norm not in known_labels and nxt_norm not in ITAU_PAGOS_ALL_LABELS:
                        fields[norm] = nxt
                        idx += 2
                        continue
        idx += 1
    return fields


def parse_itau_pagos(doc: dict, hmac_secret: bytes) -> tuple[dict | None, str | None]:
    validated = _valid_doc(doc)
    if validated is None:
        return None, "unrecognized_format"
    page_width, _, segments = validated

    texts = {seg["text"].strip() for seg in segments}
    if not ({"Pago", "Itaúpagos", "El pago ha sido realizado con éxito."} <= texts):
        return None, "unrecognized_format"

    split_x = page_width * 0.47
    left_segs = [s for s in segments if float(s["x"]) < split_x]
    right_segs = [s for s in segments if float(s["x"]) >= split_x]

    left_fields = _extract_column_fields(left_segs, ITAU_PAGOS_LEFT_LABELS, frozenset({"servicio"}))
    right_fields = _extract_column_fields(right_segs, ITAU_PAGOS_RIGHT_LABELS, frozenset())

    service = left_fields.get("servicio", "").strip()
    if not service or len(service) > 80:
        return None, "unrecognized_format"

    txn_number = (
        left_fields.get("número de transacción")
        or left_fields.get("numero de transaccion")
        or ""
    ).strip()
    if not txn_number:
        return None, "missing_txn_id"

    fecha_raw = right_fields.get("fecha de pago", "")
    txn_date = parse_dmy_date(fecha_raw)
    if not txn_date:
        return None, "missing_date"

    moneda_raw = left_fields.get("moneda", "")
    moneda_code = normalize_currency_word(moneda_raw)
    importe_raw = right_fields.get("importe del pago", "")
    debitado_raw = right_fields.get("monto debitado", "")

    if not importe_raw or not debitado_raw:
        return None, "missing_amount"

    parsed_importe = parse_uy_amount(importe_raw)
    parsed_debitado = parse_uy_amount(debitado_raw)
    if parsed_importe is None or parsed_debitado is None:
        return None, "ambiguous_amount"

    imp_cur, imp_cents, imp_dot = parsed_importe
    deb_cur, deb_cents, _ = parsed_debitado
    if not moneda_code or moneda_code != imp_cur or imp_cur != deb_cur:
        return None, "currency_mismatch"
    if imp_cents != deb_cents:
        return None, "amount_mismatch"

    receipt_key = compute_receipt_key(hmac_secret, f"v1|itau_pagos|{txn_number}")
    return {
        "receiptKey": receipt_key,
        "template": "itau_pagos",
        "service": service,
        "txnDate": txn_date,
        "amountRaw": imp_dot,
        "currencyCode": moneda_code,
    }, None


def parse_itau_dgi(doc: dict, hmac_secret: bytes) -> tuple[dict | None, str | None]:
    validated = _valid_doc(doc)
    if validated is None:
        return None, "unrecognized_format"
    page_width, _, segments = validated

    texts = [seg["text"].strip() for seg in segments]
    text_set = set(texts)
    if "Pagos" not in text_set or "Pago DGI" not in text_set:
        return None, "unrecognized_format"
    if not any(DGI_SUCCESS_RE.match(t) for t in texts):
        return None, "unrecognized_format"

    # Reconstruct reading order by grouping segments into horizontal lines (±3 pt)
    # before sorting left-to-right so sub-point y jitter cannot swap line fragments.
    by_y = sorted(segments, key=lambda s: -float(s["y"]))
    grouped_lines: list[tuple[float, list[dict]]] = []
    for seg in by_y:
        sy = float(seg["y"])
        if grouped_lines and abs(grouped_lines[-1][0] - sy) <= 3.0:
            grouped_lines[-1][1].append(seg)
        else:
            grouped_lines.append((sy, [seg]))
    ordered_all: list[dict] = []
    for _, row in grouped_lines:
        row.sort(key=lambda s: float(s["x"]))
        ordered_all.extend(row)
    full_text = " ".join(seg["text"].strip() for seg in ordered_all)
    nar_match = DGI_NARRATIVE_RE.search(full_text)
    if not nar_match:
        return None, "missing_amount"
    nar_cur = normalize_currency_symbol(nar_match.group(1))
    nar_word_cur = normalize_currency_word(nar_match.group(3))
    nar_parsed = parse_uy_number_to_cents(nar_match.group(2))
    if nar_parsed is None:
        return None, "ambiguous_amount"
    if not nar_cur or not nar_word_cur or nar_cur != nar_word_cur:
        return None, "currency_mismatch"
    nar_cents, _ = nar_parsed

    split_x = page_width * 0.34
    label_segs = [s for s in segments if float(s["x"]) < split_x]
    value_segs = [s for s in segments if float(s["x"]) >= split_x]

    kv: dict[str, str] = {}
    for lseg in label_segs:
        ltext = lseg["text"].strip()
        lnorm = identity_text(ltext.rstrip(":"))
        ly = float(lseg["y"])
        # Find value segments on the same row (±3 pt).
        row_vals = sorted(
            [v for v in value_segs if abs(float(v["y"]) - ly) <= 3.0],
            key=lambda v: float(v["x"]),
        )
        if row_vals:
            val_text = " ".join(v["text"].strip() for v in row_vals).strip()
            if val_text and lnorm not in kv:
                kv[lnorm] = val_text

    id_txn = (kv.get("id transacción") or kv.get("id transaccion") or "").strip()
    txn_number = (kv.get("número de transacción") or kv.get("numero de transaccion") or "").strip()
    if not id_txn or not txn_number:
        return None, "missing_txn_id"

    fecha_raw = kv.get("fecha y hora del pago", "")
    txn_date = parse_dgi_datetime_to_local_date(fecha_raw)
    if not txn_date:
        return None, "missing_date"

    importe_raw = kv.get("importe", "")
    if not importe_raw:
        return None, "missing_amount"
    parsed_importe = parse_uy_amount(importe_raw)
    if parsed_importe is None:
        return None, "ambiguous_amount"
    imp_cur, imp_cents, imp_dot = parsed_importe
    if imp_cur != nar_cur:
        return None, "currency_mismatch"
    if imp_cents != nar_cents:
        return None, "amount_mismatch"

    receipt_key = compute_receipt_key(hmac_secret, f"v1|pago_dgi|{id_txn}|{txn_number}")
    return {
        "receiptKey": receipt_key,
        "template": "itau_dgi",
        "service": "Pago DGI",
        "txnDate": txn_date,
        "amountRaw": imp_dot,
        "currencyCode": imp_cur,
    }, None


def parse_receipt_document(doc: dict, hmac_secret: bytes) -> tuple[dict | None, str | None]:
    validated = _valid_doc(doc)
    if validated is None:
        return None, "unrecognized_format"
    _, _, segments = validated
    texts = {seg["text"].strip() for seg in segments}
    if "Itaúpagos" in texts:
        return parse_itau_pagos(doc, hmac_secret)
    if "Pago DGI" in texts:
        return parse_itau_dgi(doc, hmac_secret)
    return None, "unrecognized_format"


def validate_config_location(config_path: Path) -> None:
    """Refuse configs inside iCloud Drive or inside a Git repository."""
    expanded = Path(os.path.expanduser(str(config_path)))
    # Check both lexical path and resolved parent (without following final symlink).
    candidates = [expanded]
    try:
        candidates.append(expanded.parent.resolve() / expanded.name)
    except OSError:
        pass

    for candidate in candidates:
        parts = candidate.parts
        if "Mobile Documents" in parts:
            raise ConfigError("Config path must not live inside iCloud Drive.")
        for parent in candidate.parents:
            if (parent / ".git").exists():
                raise ConfigError("Config path must not live inside a Git repository.")


def read_private_file(path: Path, max_bytes: int, check_parent_dir: bool = False) -> bytes:
    """Open a private owner-only regular file fail-closed without following symlinks."""
    if check_parent_dir:
        parent_st = os.lstat(path.parent)
        if not stat.S_ISDIR(parent_st.st_mode):
            raise ConfigError("Config parent directory is not a regular directory.")
        if parent_st.st_uid != os.getuid():
            raise ConfigError("Config parent directory is not owned by the current user.")
        if (parent_st.st_mode & 0o077) != 0:
            raise ConfigError("Config parent directory must not be group/world accessible.")

    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(str(path), flags)
    except OSError as exc:
        raise ConfigError(f"Could not open private file securely: {exc.strerror}") from exc

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ConfigError("Private file must be a regular file.")
        if st.st_uid != os.getuid():
            raise ConfigError("Private file must be owned by the current user.")
        if (st.st_mode & 0o077) != 0:
            raise ConfigError("Private file must have owner-only permissions (0600).")
        if st.st_size > max_bytes:
            raise ConfigError("Private file exceeds size limit.")
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 8192)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ConfigError("Private file exceeds size limit.")
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)


def load_config(config_path: Path) -> dict:
    validate_config_location(config_path)
    raw_bytes = read_private_file(config_path, MAX_CONFIG_BYTES, check_parent_dir=True)
    try:
        data = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ConfigError("Config file is not valid JSON.") from exc
    if not isinstance(data, dict):
        raise ConfigError("Config root must be a JSON object.")

    endpoint = data.get("endpoint")
    if not isinstance(endpoint, str) or not endpoint.startswith("https://"):
        raise ConfigError("Config endpoint must be an https:// URL.")
    parsed_url = urllib.parse.urlsplit(endpoint)
    if not parsed_url.hostname or parsed_url.query or parsed_url.fragment:
        raise ConfigError("Config endpoint URL is invalid.")

    expected_host_ip = data.get("expectedHostIp")
    if expected_host_ip is not None:
        if not isinstance(expected_host_ip, str):
            raise ConfigError("expectedHostIp must be an IPv4 string.")
        try:
            ip_obj = ipaddress.IPv4Address(expected_host_ip)
        except ValueError as exc:
            raise ConfigError("expectedHostIp must be a valid IPv4 address.") from exc
        if ip_obj not in CGNAT_NET:
            raise ConfigError("expectedHostIp must be within Tailscale 100.64.0.0/10.")

    ca_cert_path = data.get("caCertPath")
    ca_path: Path | None = None
    if ca_cert_path is not None:
        if not isinstance(ca_cert_path, str) or not ca_cert_path.strip():
            raise ConfigError("caCertPath must be a non-empty string when set.")
        ca_path = Path(os.path.expanduser(ca_cert_path))
        if not ca_path.is_file():
            raise ConfigError("caCertPath does not point to an existing file.")

    pinned_cert_sha256 = data.get("pinnedCertSha256")
    if pinned_cert_sha256 is not None:
        if not isinstance(pinned_cert_sha256, str) or not CERT_SHA256_RE.match(pinned_cert_sha256):
            raise ConfigError("pinnedCertSha256 must be a 64-character lowercase hex SHA-256 digest.")

    if ca_path is None and pinned_cert_sha256 is None:
        raise ConfigError("Either caCertPath or pinnedCertSha256 is required.")

    if ca_path is not None and pinned_cert_sha256 is not None:
        pem_fps = cert_sha256_digests_from_pem_file(ca_path)
        if not any(hmac.compare_digest(fp, pinned_cert_sha256) for fp in pem_fps):
            raise ConfigError("pinnedCertSha256 does not match any certificate in caCertPath.")

    token_file = data.get("tokenFile")
    hmac_file = data.get("hmacSecretFile")
    if not isinstance(token_file, str) or not isinstance(hmac_file, str):
        raise ConfigError("tokenFile and hmacSecretFile are required.")
    token_path = Path(os.path.expanduser(token_file))
    hmac_path = Path(os.path.expanduser(hmac_file))
    validate_config_location(token_path)
    validate_config_location(hmac_path)

    bearer_token = read_private_file(token_path, MAX_SECRET_BYTES).decode("utf-8").strip()
    if not is_valid_token(bearer_token):
        raise ConfigError("Bearer token format is invalid.")

    hmac_secret_str = read_private_file(hmac_path, MAX_SECRET_BYTES).decode("utf-8").strip()
    if len(hmac_secret_str) < 32:
        raise ConfigError("HMAC secret must be at least 32 characters.")
    if hmac_secret_str == bearer_token:
        raise ConfigError("HMAC secret must be distinct from the bearer token.")

    since_date = data.get("sinceDate")
    if not isinstance(since_date, str) or not is_real_date(since_date):
        raise ConfigError("sinceDate must be a valid YYYY-MM-DD date.")

    watch_dirs = data.get("watchDirs")
    if not isinstance(watch_dirs, list) or not watch_dirs or not all(isinstance(d, str) and d.strip() for d in watch_dirs):
        raise ConfigError("watchDirs must be a non-empty list of directory paths.")

    raw_services = data.get("services", {})
    if not isinstance(raw_services, dict):
        raise ConfigError("services must be an object.")
    services: dict[str, dict] = {}
    for svc_key, mapping in raw_services.items():
        if not isinstance(svc_key, str) or not isinstance(mapping, dict):
            raise ConfigError("Invalid service mapping.")
        norm_key = identity_text(svc_key)
        if not norm_key:
            raise ConfigError("Empty service key.")
        has_id = "billId" in mapping and mapping["billId"] is not None
        has_name = "billName" in mapping and mapping["billName"] is not None
        if has_id and has_name:
            raise ConfigError("Service mapping cannot specify both billId and billName.")
        if not has_id and not has_name:
            raise ConfigError("Service mapping must specify billId or billName.")
        offset = mapping.get("billMonthOffset", 0)
        if not isinstance(offset, int) or isinstance(offset, bool) or not (-12 <= offset <= 12):
            raise ConfigError("billMonthOffset must be an integer between -12 and 12.")
        entry: dict = {"billMonthOffset": offset}
        if has_id:
            bid = mapping["billId"]
            if not isinstance(bid, int) or isinstance(bid, bool) or bid <= 0:
                raise ConfigError("billId must be a positive integer.")
            entry["billId"] = bid
        else:
            bname = mapping["billName"]
            if not isinstance(bname, str) or not bname.strip() or len(bname.strip()) > 120:
                raise ConfigError("billName must be a non-empty string up to 120 chars.")
            entry["billName"] = bname.strip()
        services[norm_key] = entry

    extractor_bin = data.get("extractorBin")
    if extractor_bin is not None and (not isinstance(extractor_bin, str) or not extractor_bin.strip()):
        raise ConfigError("extractorBin must be a non-empty string when set.")

    state_dir_raw = data.get("stateDir", "~/.local/state/budgetspin-receipts")
    if not isinstance(state_dir_raw, str) or not state_dir_raw.strip():
        raise ConfigError("stateDir must be a non-empty string.")

    return {
        "endpoint": endpoint,
        "expectedHostIp": expected_host_ip,
        "caCertPath": str(ca_path) if ca_path is not None else None,
        "pinnedCertSha256": pinned_cert_sha256,
        "bearerToken": bearer_token,
        "hmacSecret": hmac_secret_str.encode("utf-8"),
        "sinceDate": since_date,
        "watchDirs": [os.path.expanduser(d) for d in watch_dirs],
        "services": services,
        "extractorBin": os.path.expanduser(extractor_bin) if extractor_bin else None,
        "stateDir": Path(os.path.expanduser(state_dir_raw)),
    }


def resolve_and_verify_tailscale_ip(hostname: str, port: int, expected_ip: str | None) -> str:
    """Resolve IPv4 addresses and verify all fall inside 100.64.0.0/10 (and expected_ip if set)."""
    try:
        infos = socket.getaddrinfo(hostname, port, socket.AF_INET, socket.SOCK_STREAM)
    except OSError as exc:
        raise TransportError(f"DNS resolution failed: {exc}") from exc
    if not infos:
        raise TransportError("DNS resolution returned no IPv4 addresses.")

    ips = sorted({info[4][0] for info in infos})
    for ip_str in ips:
        try:
            ip_obj = ipaddress.IPv4Address(ip_str)
        except ValueError as exc:
            raise TransportError("Resolved address is not a valid IPv4 address.") from exc
        if ip_obj not in CGNAT_NET:
            raise TransportError("Resolved IP is outside Tailscale 100.64.0.0/10.")
        if expected_ip is not None and ip_str != expected_ip:
            raise TransportError("Resolved IP does not match expectedHostIp.")
    return ips[0]


class PinnedTailscaleHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection that connects directly to a pre-verified IPv4 literal while
    verifying TLS SNI and either CA+hostname or exact peer leaf DER SHA-256 pin
    before any HTTP bytes (including Authorization headers) are transmitted.
    Ignores HTTP_PROXY/HTTPS_PROXY environment variables by design.
    """

    def __init__(
        self,
        hostname: str,
        port: int,
        verified_ip: str,
        context: ssl.SSLContext,
        timeout: float = 30.0,
        pinned_cert_sha256: str | None = None,
    ) -> None:
        if pinned_cert_sha256 is not None:
            if not CERT_SHA256_RE.match(pinned_cert_sha256):
                raise ValueError("pinned_cert_sha256 must be a 64-character lowercase hex SHA-256 digest.")
        elif context.verify_mode != ssl.CERT_REQUIRED or not context.check_hostname:
            raise ssl.SSLCertVerificationError(
                "TLS verification requires CERT_REQUIRED with check_hostname or pinned_cert_sha256."
            )
        super().__init__(hostname, port=port, timeout=timeout, context=context)
        self._verified_ip = verified_ip
        self._tls_hostname = hostname
        self._pinned_cert_sha256 = pinned_cert_sha256

    def connect(self) -> None:
        raw_sock = socket.create_connection((self._verified_ip, self.port), self.timeout)
        tls_sock = None
        try:
            tls_sock = self._context.wrap_socket(raw_sock, server_hostname=self._tls_hostname)
            if self._pinned_cert_sha256 is not None:
                peer_der = tls_sock.getpeercert(binary_form=True)
                if not peer_der:
                    raise ssl.SSLCertVerificationError("Peer presented no TLS certificate.")
                actual_sha256 = hashlib.sha256(peer_der).hexdigest()
                if not hmac.compare_digest(actual_sha256, self._pinned_cert_sha256):
                    raise ssl.SSLCertVerificationError(
                        "Peer TLS certificate SHA-256 does not match pinnedCertSha256."
                    )
            self.sock = tls_sock
        except Exception:
            if tls_sock is not None:
                try:
                    tls_sock.close()
                except OSError:
                    pass
            else:
                try:
                    raw_sock.close()
                except OSError:
                    pass
            raise


def cert_sha256_digests_from_pem_file(pem_path: Path) -> list[str]:
    try:
        with open(pem_path, "rb") as fh:
            raw = fh.read(MAX_CONFIG_BYTES + 1)
    except OSError as exc:
        raise ConfigError(f"Could not read caCertPath: {exc.strerror}") from exc
    if len(raw) > MAX_CONFIG_BYTES:
        raise ConfigError("caCertPath exceeds size limit.")
    try:
        pem_text = raw.decode("ascii")
    except UnicodeDecodeError as exc:
        raise ConfigError("caCertPath is not a valid ASCII PEM file.") from exc
    blocks = PEM_CERT_RE.findall(pem_text)
    if not blocks:
        raise ConfigError("caCertPath does not contain a valid PEM certificate.")
    digests: list[str] = []
    for block in blocks:
        try:
            der = ssl.PEM_cert_to_DER_cert(block)
        except ValueError as exc:
            raise ConfigError("caCertPath contains a malformed PEM certificate.") from exc
        digests.append(hashlib.sha256(der).hexdigest())
    return digests


def build_tls_context(
    ca_cert_path: str | None,
    pinned_cert_sha256: str | None = None,
) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    if pinned_cert_sha256 is not None:
        if not CERT_SHA256_RE.match(pinned_cert_sha256):
            raise TransportError("pinnedCertSha256 must be a 64-character lowercase hex SHA-256 digest.")
        # Leaf DER SHA-256 pinning is enforced inside PinnedTailscaleHTTPSConnection.connect()
        # immediately after the TLS handshake and before any HTTP bytes are sent.
        # Disabling hostname check before verify_mode is required by Python's ssl module.
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        return ctx
    if not ca_cert_path:
        raise TransportError("caCertPath or pinnedCertSha256 is required for TLS verification.")
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.check_hostname = True
    ctx.load_verify_locations(cafile=ca_cert_path)
    return ctx


def post_receipt_batch(
    endpoint: str,
    bearer_token: str,
    ca_cert_path: str | None,
    expected_host_ip: str | None,
    payload: dict,
    timeout: float = 30.0,
    pinned_cert_sha256: str | None = None,
) -> tuple[int, dict | None]:
    parsed = urllib.parse.urlsplit(endpoint)
    if parsed.scheme != "https" or not parsed.hostname:
        raise TransportError("Endpoint must use https://.")
    port = parsed.port or 443
    path = parsed.path or "/"
    verified_ip = resolve_and_verify_tailscale_ip(parsed.hostname, port, expected_host_ip)
    ctx = build_tls_context(ca_cert_path, pinned_cert_sha256=pinned_cert_sha256)
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

    conn = PinnedTailscaleHTTPSConnection(
        hostname=parsed.hostname,
        port=port,
        verified_ip=verified_ip,
        context=ctx,
        timeout=timeout,
        pinned_cert_sha256=pinned_cert_sha256,
    )
    try:
        conn.request(
            "POST",
            path,
            body=body,
            headers={
                "Host": parsed.netloc,
                "Content-Type": "application/json",
                "Authorization": f"Bearer {bearer_token}",
                "Connection": "close",
            },
        )
        resp = conn.getresponse()
        raw_resp = resp.read(65536)
        status = resp.status
    except (OSError, ssl.SSLError, http.client.HTTPException) as exc:
        raise TransportError(f"HTTPS request failed: {exc}") from exc
    finally:
        conn.close()

    if 300 <= status < 400:
        raise TransportError(f"Redirects are not allowed (HTTP {status}).")

    parsed_resp: dict | None = None
    if raw_resp:
        try:
            decoded = json.loads(raw_resp.decode("utf-8"))
            if isinstance(decoded, dict):
                parsed_resp = decoded
        except (UnicodeDecodeError, json.JSONDecodeError):
            parsed_resp = None
    return status, parsed_resp


def ensure_private_state_dir(state_dir: Path) -> None:
    if not state_dir.exists():
        state_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        os.chmod(state_dir, 0o700)
    st = os.lstat(state_dir)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or (st.st_mode & 0o077) != 0:
        raise ConfigError("State directory must be an owner-only directory (0700).")


def acquire_lock(state_dir: Path) -> int | None:
    lock_path = state_dir / "sync.lock"
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(lock_path), flags, 0o600)
    os.fchmod(fd, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


def atomic_write_private(path: Path, content: bytes) -> None:
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, content)
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(tmp_name, path)
    finally:
        if fd >= 0:
            os.close(fd)
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def _since_cutoff_ts(since_date: str | None) -> float | None:
    if not since_date or not is_real_date(since_date):
        return None
    year, month, day = (int(part) for part in since_date.split("-"))
    dt = datetime.datetime(year, month, day, tzinfo=datetime.timezone.utc)
    cutoff = dt - datetime.timedelta(days=SINCE_MTIME_BUFFER_DAYS)
    return cutoff.timestamp()


def _read_bounded_fd(fd: int, max_bytes: int) -> tuple[bytes | None, bool]:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            return None, True
        chunks.append(chunk)
    return b"".join(chunks), False


def _read_verified_regular_pdf(
    fd: int,
    fpath: Path,
    st: os.stat_result,
    is_dataless: bool,
) -> tuple[bytes | None, bool, str | None, bool]:
    """Read a verified regular PDF file safely, handling macOS iCloud dataless files.

    Returns (data_or_none, oversized, defer_reason, fd_was_closed).
    Initial open uses O_NONBLOCK to avoid blocking on planted FIFOs; once fstat proves
    S_ISREG, O_NONBLOCK is cleared. On macOS FileProvider EDEADLK, closes the initial
    non-blocking fd first, then re-opens blocking and verifies identical (st_dev, st_ino).
    """
    nonblock = getattr(os, "O_NONBLOCK", 0)
    if nonblock:
        try:
            cur_flags = fcntl.fcntl(fd, fcntl.F_GETFL)
            if cur_flags & nonblock:
                fcntl.fcntl(fd, fcntl.F_SETFL, cur_flags & ~nonblock)
        except OSError:
            pass

    try:
        data, oversized = _read_bounded_fd(fd, MAX_PDF_BYTES)
        return data, oversized, None, False
    except OSError as exc:
        if exc.errno not in (errno.EDEADLK, errno.EAGAIN):
            return None, False, f"read_errno_{exc.errno}_dataless_{int(is_dataless)}", False

    # Close initial O_NONBLOCK fd before re-opening blocking so FileProvider vnode
    # materialization cannot contend with the non-blocking descriptor.
    os.close(fd)
    blocking_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd2: int | None = None
    try:
        fd2 = os.open(str(fpath), blocking_flags)
        st2 = os.fstat(fd2)
        if not stat.S_ISREG(st2.st_mode) or (st2.st_dev, st2.st_ino) != (st.st_dev, st.st_ino):
            return None, False, "inode_changed", True
        data, oversized = _read_bounded_fd(fd2, MAX_PDF_BYTES)
        return data, oversized, None, True
    except OSError as exc:
        return None, False, f"materialize_errno_{exc.errno}_dataless_{int(is_dataless)}", True
    finally:
        if fd2 is not None:
            os.close(fd2)


def _request_icloud_download(fpath: Path) -> None:
    """Best-effort async download trigger for recent macOS iCloud dataless files."""
    if sys.platform != "darwin" or not os.path.isfile("/usr/bin/brctl"):
        return
    try:
        subprocess.run(
            ["/usr/bin/brctl", "download", str(fpath)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def scan_watch_dirs(
    watch_dirs: list[str],
    now_ts: float | None = None,
    since_date: str | None = None,
    trigger_downloads: bool = False,
) -> tuple[list[tuple[str, str, bytes]], str | None, int]:
    """Scan watchDirs for PDFs without following symlinks.

    Returns ([(rel_key, file_sha256, pdf_bytes), ...], defer_reason_or_none, dataless_pending).
    - Historical PDFs (local or evicted macOS iCloud dataless) whose mtime is earlier
      than (since_date - 2 days) are skipped silently without triggering downloads or
      parseFailures alerts.
    - Recent dataless files that cannot be materialized synchronously (EDEADLK) are
      counted in dataless_pending (with optional best-effort `brctl download`) instead
      of blocking already-downloaded local PDFs.
    """
    current_ts = time.time() if now_ts is None else now_ts
    cutoff_ts = _since_cutoff_ts(since_date)
    items: list[tuple[str, str, bytes]] = []
    seen_real_keys: set[str] = set()
    dataless_pending = 0

    for idx, watch_dir in enumerate(watch_dirs):
        base = Path(watch_dir)
        try:
            base_st = os.lstat(base)
        except OSError as exc:
            if exc.errno in (errno.EPERM, errno.EACCES):
                raise WatchDirError(
                    f"Permission denied accessing watchDir[{idx}] (check macOS Privacy & Security / TCC)."
                ) from exc
            raise WatchDirError(
                f"watchDir[{idx}] is missing or inaccessible (errno {exc.errno})."
            ) from exc
        if stat.S_ISLNK(base_st.st_mode) or not stat.S_ISDIR(base_st.st_mode):
            raise WatchDirError(f"watchDir[{idx}] must be a real directory (not a symlink).")
        try:
            os.listdir(base)
        except OSError as exc:
            if exc.errno in (errno.EPERM, errno.EACCES):
                raise WatchDirError(
                    f"Permission denied listing watchDir[{idx}] (check macOS Privacy & Security / TCC)."
                ) from exc
            raise WatchDirError(f"Failed to list watchDir[{idx}] (errno {exc.errno}).") from exc

        def _on_walk_error(walk_exc: OSError, _idx: int = idx) -> None:
            if walk_exc.errno in (errno.EPERM, errno.EACCES):
                raise WatchDirError(
                    f"Permission denied traversing watchDir[{_idx}] (check macOS Privacy & Security / TCC)."
                ) from walk_exc
            raise WatchDirError(f"Failed traversing watchDir[{_idx}] (errno {walk_exc.errno}).") from walk_exc

        for root, dirs, files in os.walk(base, followlinks=False, onerror=_on_walk_error):
            # Prune hidden dirs and symlinked subdirs.
            dirs[:] = sorted(
                d for d in dirs
                if not d.startswith(".") and not (Path(root) / d).is_symlink()
            )
            for fname in sorted(files):
                if fname.startswith(".") or fname.lower().endswith(".icloud"):
                    continue
                if not fname.lower().endswith(".pdf"):
                    continue
                fpath = Path(root) / fname
                flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
                try:
                    fd = os.open(str(fpath), flags)
                except OSError as exc:
                    if exc.errno in (errno.EPERM, errno.EACCES):
                        raise WatchDirError(
                            f"Permission denied opening PDF in watchDir[{idx}] (check macOS Privacy & Security / TCC)."
                        ) from exc
                    continue
                fd_closed = False
                try:
                    st = os.fstat(fd)
                    if not stat.S_ISREG(st.st_mode):
                        continue
                    is_dataless = bool(getattr(st, "st_flags", 0) & SF_DATALESS)
                    if cutoff_ts is not None and st.st_mtime < cutoff_ts:
                        continue
                    if current_ts - st.st_mtime < MTIME_SETTLE_SECONDS:
                        return [], "recent_mtime", dataless_pending
                    if st.st_size == 0 or st.st_size > MAX_PDF_BYTES:
                        # Record as unreadable marker (empty bytes) so parseFailures captures it.
                        rel = f"{idx}:{fpath.relative_to(base).as_posix()}"
                        if rel not in seen_real_keys:
                            seen_real_keys.add(rel)
                            items.append((rel, f"oversized:{st.st_size}:{int(st.st_mtime)}", b""))
                        continue
                    data, oversized, defer_reason, fd_closed = _read_verified_regular_pdf(fd, fpath, st, is_dataless)
                    if defer_reason is not None:
                        if is_dataless:
                            dataless_pending += 1
                            if trigger_downloads:
                                _request_icloud_download(fpath)
                            continue
                        return [], defer_reason, dataless_pending
                    rel = f"{idx}:{fpath.relative_to(base).as_posix()}"
                    if rel in seen_real_keys:
                        continue
                    seen_real_keys.add(rel)
                    if oversized or data is None:
                        items.append((rel, f"oversized:{st.st_size}:{int(st.st_mtime)}", b""))
                    else:
                        sha = hashlib.sha256(data).hexdigest()
                        items.append((rel, sha, data))
                finally:
                    if not fd_closed:
                        os.close(fd)
    items.sort(key=lambda entry: entry[0])
    return items, None, dataless_pending


def compute_mapping_hash(config: dict) -> str:
    canonical = json.dumps(
        {
            "parser": PARSER_VERSION,
            "sinceDate": config["sinceDate"],
            "services": config["services"],
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def compute_snapshot_hash(mapping_hash: str, scanned_items: list[tuple[str, str, bytes]]) -> str:
    h = hashlib.sha256()
    h.update(mapping_hash.encode("utf-8"))
    for rel, sha, _ in scanned_items:
        h.update(b"\n")
        h.update(rel.encode("utf-8"))
        h.update(b"=")
        h.update(sha.encode("utf-8"))
    return h.hexdigest()


def extract_pdf_doc(pdf_bytes: bytes, extractor_bin: str | None) -> dict | None:
    if not pdf_bytes or len(pdf_bytes) > MAX_PDF_BYTES or not pdf_bytes.startswith(b"%PDF-"):
        return None
    if extractor_bin:
        cmd = [extractor_bin]
    else:
        swift_script = Path(__file__).resolve().parent / "extract_pdf_lines.swift"
        cmd = ["swift", str(swift_script)]
    env = {"PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"}
    try:
        proc = subprocess.run(
            cmd,
            input=pdf_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            timeout=EXTRACTOR_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    try:
        doc = json.loads(proc.stdout.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return doc if isinstance(doc, dict) else None


def apply_service_mapping(receipt: dict, services: dict[str, dict]) -> dict:
    item = dict(receipt)
    mapping = services.get(identity_text(item["service"]))
    if mapping:
        bill_month = shift_month(item["txnDate"][:7], mapping["billMonthOffset"])
        item["billMonth"] = bill_month
        if "billId" in mapping:
            item["billId"] = mapping["billId"]
        elif "billName" in mapping:
            item["billName"] = mapping["billName"]
    return item


def run_sync(
    config_path: Path,
    dry_run: bool = False,
    force: bool = False,
    extractor_fn=None,
    post_fn=None,
    now_ts: float | None = None,
) -> tuple[int, dict]:
    config = load_config(config_path)
    state_dir: Path = config["stateDir"]

    lock_fd: int | None = None
    if not dry_run:
        ensure_private_state_dir(state_dir)
        lock_fd = acquire_lock(state_dir)
        if lock_fd is None:
            return 0, {"status": "locked"}

    try:
        scanned, defer_reason, dataless_pending = scan_watch_dirs(
            config["watchDirs"],
            now_ts=now_ts,
            since_date=config["sinceDate"],
            trigger_downloads=not dry_run,
        )
        if defer_reason is not None:
            return 0, {"status": "deferred", "reason": defer_reason}

        mapping_hash = compute_mapping_hash(config)
        snapshot_hash = compute_snapshot_hash(mapping_hash, scanned)

        last_hash_path = state_dir / "last-synced.hash"
        cache_path = state_dir / "synced-files.json"

        last_hash = ""
        if last_hash_path.exists():
            try:
                last_hash = read_private_file(last_hash_path, 256).decode("utf-8").strip()
            except ConfigError:
                last_hash = ""

        if not dry_run and not force and dataless_pending == 0 and snapshot_hash == last_hash:
            return 0, {"status": "unchanged"}

        cache: dict[str, str] = {}
        if cache_path.exists():
            try:
                loaded_cache = json.loads(read_private_file(cache_path, 2 * 1024 * 1024).decode("utf-8"))
                if isinstance(loaded_cache, dict):
                    cache = {str(k): str(v) for k, v in loaded_cache.items()}
            except (ConfigError, UnicodeDecodeError, json.JSONDecodeError):
                cache = {}

        extract = extractor_fn or (lambda data: extract_pdf_doc(data, config["extractorBin"]))
        post = post_fn or post_receipt_batch

        pending_entries: list[tuple[str, dict]] = []
        skipped_old_shas: list[str] = []
        parse_failures: dict[str, int] = {}

        for _, file_sha, pdf_bytes in scanned:
            if not force and cache.get(file_sha) == mapping_hash:
                continue
            if not pdf_bytes:
                parse_failures["unreadable_pdf"] = parse_failures.get("unreadable_pdf", 0) + 1
                continue
            doc = extract(pdf_bytes)
            if doc is None:
                parse_failures["unreadable_pdf"] = parse_failures.get("unreadable_pdf", 0) + 1
                continue
            parsed, err_code = parse_receipt_document(doc, config["hmacSecret"])
            if err_code is not None or parsed is None:
                code = err_code or "unrecognized_format"
                parse_failures[code] = parse_failures.get(code, 0) + 1
                continue
            if parsed["txnDate"] < config["sinceDate"]:
                skipped_old_shas.append(file_sha)
                continue
            mapped = apply_service_mapping(parsed, config["services"])
            pending_entries.append((file_sha, mapped))

        if dry_run:
            sanitized_items = [
                {
                    "service": item["service"],
                    "txnDate": item["txnDate"],
                    "billMonth": item.get("billMonth"),
                    "amountRaw": item["amountRaw"],
                    "currencyCode": item["currencyCode"],
                    "receiptKeyPrefix": item["receiptKey"][:8],
                }
                for _, item in pending_entries
            ]
            summary = {
                "status": "dry_run",
                "scanned": len(scanned),
                "pending": len(pending_entries),
                "skippedOld": len(skipped_old_shas),
                "skippedDataless": dataless_pending,
                "parseFailures": parse_failures,
                "receipts": sanitized_items,
            }
            return 0, summary

        # If only dataless iCloud files are still waiting to download and there are no
        # local pending receipts or parse failures to send, avoid spamming empty POSTs.
        if dataless_pending > 0 and not pending_entries and not parse_failures:
            for file_sha in skipped_old_shas:
                cache[file_sha] = mapping_hash
            active_shas = {sha for _, sha, _ in scanned}
            cache = {k: v for k, v in cache.items() if k in active_shas}
            atomic_write_private(cache_path, json.dumps(cache, sort_keys=True).encode("utf-8"))
            return 0, {"status": "dataless_pending", "skippedDataless": dataless_pending}

        # Split into chunks of <= MAX_BATCH_SIZE. Send parseFailures on final chunk.
        # Even when pending_entries is empty, send one batch if snapshot changed so
        # the server clears any prior /bills alert when broken PDFs are removed.
        chunks: list[list[tuple[str, dict]]] = [
            pending_entries[i : i + MAX_BATCH_SIZE]
            for i in range(0, len(pending_entries), MAX_BATCH_SIZE)
        ] or [[]]

        total_inserted = 0
        total_skipped = 0
        total_linked = 0
        total_link_warnings = 0

        for idx, chunk in enumerate(chunks):
            is_last = idx == len(chunks) - 1
            batch_payload: dict = {
                "receipts": [item for _, item in chunk],
                "parseFailures": parse_failures if is_last else {},
            }
            status_code, resp = post(
                config["endpoint"],
                config["bearerToken"],
                config["caCertPath"],
                config["expectedHostIp"],
                batch_payload,
                pinned_cert_sha256=config["pinnedCertSha256"],
            )
            if status_code != 200 or not isinstance(resp, dict) or not resp.get("ok"):
                return 1, {"status": "http_error", "httpStatus": status_code}
            if int(resp.get("conflicts", 0)) > 0:
                return 1, {"status": "conflict", "conflicts": int(resp["conflicts"])}
            total_inserted += int(resp.get("inserted", 0))
            total_skipped += int(resp.get("skipped", 0))
            total_linked += int(resp.get("linked", 0))
            total_link_warnings += int(resp.get("linkWarnings", 0))
            for file_sha, _ in chunk:
                cache[file_sha] = mapping_hash
            # Persist accepted chunk progress incrementally so later chunk failures
            # do not re-send earlier accepted batches; last-synced.hash still advances
            # only once every chunk succeeds.
            atomic_write_private(cache_path, json.dumps(cache, sort_keys=True).encode("utf-8"))

        for file_sha in skipped_old_shas:
            cache[file_sha] = mapping_hash

        # Prune cache entries for files no longer present in watchDirs.
        active_shas = {sha for _, sha, _ in scanned}
        cache = {k: v for k, v in cache.items() if k in active_shas}

        atomic_write_private(cache_path, json.dumps(cache, sort_keys=True).encode("utf-8"))
        # Only advance last-synced.hash when no recent dataless iCloud files are pending.
        if dataless_pending == 0:
            atomic_write_private(last_hash_path, f"{snapshot_hash}\n".encode("utf-8"))

        return 0, {
            "status": "ok",
            "batches": len(chunks),
            "inserted": total_inserted,
            "skipped": total_skipped,
            "linked": total_linked,
            "linkWarnings": total_link_warnings,
            "skippedDataless": dataless_pending,
            "parseFailures": parse_failures,
        }
    finally:
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            finally:
                os.close(lock_fd)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sync Itaú PDF receipts to BudgetSpin.")
    parser.add_argument(
        "--config",
        default="~/.config/budgetspin-receipts/config.json",
        help="Path to private config.json (0600, outside Git and iCloud).",
    )
    parser.add_argument("--dry-run", action="store_true", help="Parse locally and print sanitized summary without network or state writes.")
    parser.add_argument("--force", action="store_true", help="Ignore last-synced.hash and local cache.")
    args = parser.parse_args(argv)

    try:
        code, summary = run_sync(Path(os.path.expanduser(args.config)), dry_run=args.dry_run, force=args.force)
    except (ConfigError, TransportError, WatchDirError) as exc:
        print(json.dumps({"status": "error", "error": str(exc)}), file=sys.stderr)
        return 1

    print(json.dumps(summary, ensure_ascii=False))
    return code


if __name__ == "__main__":
    sys.exit(main())
