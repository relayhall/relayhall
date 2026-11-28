#!/usr/bin/env python3
"""Offline host state-digest calculator for the knowledge lifecycle exporter.

Computes the canonical state digest (`sha256:<64 hex>`) pinned by
`acceptedServiceStates` in the root-owned lifecycle exporter configuration,
using only the Python standard library and never opening a network connection.

Inputs:
  --service-id <uuid>       Service UUID (case-insensitive; normalised lower-case)
  --descriptor <file>       Exact descriptor JSON body published for the Service
  --owner-plane <file>      JSON object of expected knowledge owner-plane values
                            (a missing key means null)

Self-test:
  --self-test [--fixture <file>]
"""
from __future__ import annotations

import argparse
from decimal import Decimal
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from typing import Any
from urllib.parse import urlsplit

MAX_JSON_BYTES = 8 * 1024 * 1024
DESCRIPTOR_MAX_BYTES = 262144
DESCRIPTOR_MAX_OPTIONS = 64
DESCRIPTOR_MAX_VALUES = 256
DESCRIPTOR_MAX_PARAMETERS = 32
DESCRIPTOR_MAX_TOOLS = 128
DESCRIPTOR_MAX_REFERENCES = 64
DESCRIPTOR_MAX_HELP_LENGTH = 1024
DESCRIPTOR_MAX_LABEL_LENGTH = 128
DESCRIPTOR_MAX_KNOWLEDGE_CLASSES = 16
DESCRIPTOR_MAX_KNOWLEDGE_COMPARTMENTS = 64
DESCRIPTOR_DOCUMENT_MIN_BYTES = 1_048_576
DESCRIPTOR_DOCUMENT_MAX_BYTES = 16_777_216

KNOWLEDGE_MAX_RELEVANT_GROUPS = 64
KNOWLEDGE_MAX_ALLOWED_NETWORKS = 32
KNOWLEDGE_MAX_ENDPOINT_LENGTH = 2048
KNOWLEDGE_MAX_CREDENTIAL_REF_LENGTH = 200

KEY_PATTERN = re.compile(r"\A[A-Za-z][A-Za-z0-9_-]{0,63}\Z")
PRODUCT_PATTERN = re.compile(r"\A[A-Za-z0-9._-]{1,64}\Z")
CATEGORY_PATTERN = re.compile(r"\A[a-z][a-z0-9-]*:[a-z][a-z0-9._-]*\Z")
UUID_PATTERN = re.compile(
    r"\A[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z"
)
CREDENTIAL_REF_PATTERN = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._:\-/]{0,199}\Z")
DIGEST_PATTERN = re.compile(r"\Asha256:[0-9a-f]{64}\Z")
CONTROL_OR_SPACE_PATTERN = re.compile(r"[\x00-\x20\x7f]")

OPTION_TYPES = (
    "enum",
    "boolean",
    "number",
    "string",
    "secretReference",
    "resourceSelector",
)
KNOWLEDGE_CONTENT_KINDS = ("code", "docs", "data", "mixed")
DESCRIPTOR_DOCUMENT_MEDIA_TYPES = (
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "text/markdown",
    "text/plain",
)
DESCRIPTOR_DOCUMENT_LAYOUTS = ("docling", "text")
DESCRIPTOR_NOTES_FLAGS = ("neighbourhood", "links", "list", "backlinks", "edges")

KNOWLEDGE_OWNER_PLANE_FIELDS = (
    "knowledgeQueryEndpoint",
    "knowledgeGetEndpoint",
    "knowledgeWriteEndpoint",
    "knowledgeCoreCredentialRef",
    "knowledgeClaimsMode",
    "knowledgeSubjectMode",
    "knowledgeRelevantGroups",
    "knowledgeAllowedNetworks",
)
KNOWLEDGE_CLAIMS_MODES = ("asserted", "none")
KNOWLEDGE_SUBJECT_MODES = ("pairwise", "direct")


class DigestInputError(ValueError):
    """Raised when any CLI input fails validation or canonicalisation."""


def fail(message: str) -> Any:
    raise DigestInputError(message)


def utf16_len(value: str) -> int:
    """Return JavaScript UTF-16 code-unit length (`String.prototype.length`)."""
    try:
        return len(value.encode("utf-16-le")) // 2
    except UnicodeEncodeError as exc:
        raise DigestInputError("invalid Unicode string (lone surrogate)") from exc


def ensure_valid_unicode(value: str) -> str:
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise DigestInputError("invalid Unicode string (lone surrogate)") from exc
    return value


def parse_strict_json(text: str, label: str) -> Any:
    """Parse JSON rejecting duplicate object keys, NaN/Infinity, and oversized payloads."""
    ensure_valid_unicode(text)
    if len(text.encode("utf-8")) > MAX_JSON_BYTES:
        fail(f"{label}: JSON exceeds {MAX_JSON_BYTES} bytes")

    def no_duplicate_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for key, val in pairs:
            ensure_valid_unicode(key)
            if key in out:
                fail(f"{label}: duplicate JSON key {key!r}")
            out[key] = val
        return out

    def reject_constant(token: str) -> Any:
        fail(f"{label}: non-JSON numeric constant {token!r}")

    def parse_num(token: str) -> int | float:
        # Match ECMAScript JSON.parse numeric semantics (IEEE-754 binary64).
        fval = float(token)
        if not math.isfinite(fval):
            fail(f"{label}: numeric value overflows IEEE-754 finite range")
        if "." not in token and "e" not in token and "E" not in token:
            ival = int(token)
            if -9007199254740991 <= ival <= 9007199254740991 and float(ival) == fval:
                if ival == 0:
                    return 0
                return ival
        return fval

    try:
        parsed = json.loads(
            text,
            object_pairs_hook=no_duplicate_pairs,
            parse_constant=reject_constant,
            parse_int=parse_num,
            parse_float=parse_num,
        )
    except DigestInputError:
        raise
    except Exception as exc:
        raise DigestInputError(f"{label}: malformed JSON") from exc

    def check_strings(node: Any) -> None:
        if isinstance(node, str):
            ensure_valid_unicode(node)
        elif isinstance(node, list):
            for item in node:
                check_strings(item)
        elif isinstance(node, dict):
            for k, v in node.items():
                ensure_valid_unicode(k)
                check_strings(v)

    check_strings(parsed)
    return parsed


_JS_ESCAPES = {
    0x08: "\\b",
    0x09: "\\t",
    0x0A: "\\n",
    0x0C: "\\f",
    0x0D: "\\r",
    0x22: '\\"',
    0x5C: "\\\\",
}


def format_js_string(value: str) -> str:
    ensure_valid_unicode(value)
    parts = ['"']
    for ch in value:
        code = ord(ch)
        if code in _JS_ESCAPES:
            parts.append(_JS_ESCAPES[code])
        elif code < 0x20:
            parts.append(f"\\u{code:04x}")
        else:
            parts.append(ch)
    parts.append('"')
    return "".join(parts)


def format_js_number(value: int | float) -> str:
    """Format finite numbers identically to ECMAScript Number::toString (RFC 8785)."""
    fval = float(value)
    if not math.isfinite(fval):
        fail("non-finite number cannot be serialised")
    if fval == 0.0:
        return "0"
    sign = "-" if fval < 0.0 else ""
    dec = Decimal(repr(abs(fval))).normalize()
    sign_tup, digit_tup, exp = dec.as_tuple()
    del sign_tup
    digits = "".join(str(d) for d in digit_tup)
    n = len(digits)
    k = n + int(exp)
    if n <= k <= 21:
        body = digits + ("0" * (k - n))
    elif 0 < k <= 21:
        body = digits[:k] + "." + digits[k:]
    elif -6 < k <= 0:
        body = "0." + ("0" * (-k)) + digits
    else:
        mantissa = digits[0] if n == 1 else (digits[0] + "." + digits[1:])
        exp_val = k - 1
        exp_sign = "+" if exp_val >= 0 else "-"
        body = f"{mantissa}e{exp_sign}{abs(exp_val)}"
    return sign + body


def json_stringify_unsorted(value: Any) -> str:
    """Match JS JSON.stringify preserving insertion key order (for descriptor byte check)."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return format_js_number(value)
    if isinstance(value, str):
        return format_js_string(value)
    if isinstance(value, list):
        return "[" + ",".join(json_stringify_unsorted(item) for item in value) + "]"
    if isinstance(value, dict):
        entries = [
            f"{format_js_string(k)}:{json_stringify_unsorted(v)}"
            for k, v in value.items()
        ]
        return "{" + ",".join(entries) + "}"
    return fail("unsupported JSON value type")


def canonical_json(value: Any) -> str:
    """Key-sorted canonical JSON matching ServiceRegistry.ts:152."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return format_js_number(value)
    if isinstance(value, str):
        return format_js_string(value)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        entries = [
            f"{format_js_string(k)}:{canonical_json(value[k])}"
            for k in sorted(value.keys())
        ]
        return "{" + ",".join(entries) + "}"
    return fail("unsupported JSON value type")


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def is_plain_object(value: Any) -> bool:
    return isinstance(value, dict)


def is_js_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def is_js_integer(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    fval = float(value)
    return math.isfinite(fval) and fval.is_integer()


def reject_unknown_keys(obj: dict[str, Any], allowed: tuple[str, ...] | list[str], field: str) -> None:
    allowed_set = set(allowed)
    for key in obj.keys():
        if key not in allowed_set:
            fail(f"{field}.{key}: unknown field")


def validate_key(value: Any, field: str) -> str:
    if not isinstance(value, str) or not KEY_PATTERN.match(value):
        fail(f"{field}: invalid key")
    return value


def validate_http_url(value: Any, field: str) -> str:
    """Match serviceDescriptor.ts validateHttpUrl (http/https, <= 2048 chars, returns original string)."""
    if not isinstance(value, str) or utf16_len(value) == 0 or utf16_len(value) > 2048:
        fail(f"{field}: expected non-empty http(s) URL of at most 2048 characters")
    if CONTROL_OR_SPACE_PATTERN.search(value):
        fail(f"{field}: URL must not contain whitespace or control characters")
    try:
        parts = urlsplit(value)
        _ = parts.port
    except ValueError as exc:
        raise DigestInputError(f"{field}: invalid URL") from exc
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not value.lower().startswith(f"{scheme}://"):
        fail(f"{field}: URL scheme must be http or https")
    if not parts.hostname:
        fail(f"{field}: URL must name a host")
    return value


def validate_enum_values(raw: Any, field: str) -> list[dict[str, Any]]:
    if not isinstance(raw, list) or len(raw) == 0:
        fail(f"{field}: 'values' must be a non-empty array")
    if len(raw) > DESCRIPTOR_MAX_VALUES:
        fail(f"{field}: 'values' exceeds {DESCRIPTOR_MAX_VALUES}")
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw):
        entry_field = f"{field}[{idx}]"
        if not is_plain_object(entry):
            fail(f"{entry_field}: enum entry must be an object")
        reject_unknown_keys(entry, ("value", "label"), entry_field)
        val = entry.get("value")
        if not isinstance(val, str) or utf16_len(val) == 0 or utf16_len(val) > 256:
            fail(f"{entry_field}.value: invalid enum value")
        if "label" in entry:
            lbl = entry["label"]
            if not isinstance(lbl, str) or utf16_len(lbl) > DESCRIPTOR_MAX_LABEL_LENGTH:
                fail(f"{entry_field}.label: invalid label")
        if val in seen:
            fail(f"{entry_field}.value: duplicate enum value")
        seen.add(val)
        item: dict[str, Any] = {"value": val}
        if "label" in entry:
            item["label"] = entry["label"]
        out.append(item)
    return out


def validate_parameter(raw: Any, field: str, allow_nested: bool) -> dict[str, Any]:
    if not is_plain_object(raw):
        fail(f"{field}: entry must be an object")
    if not allow_nested and "parameters" in raw:
        fail(f"{field}.parameters: nested parameters are forbidden")
    allowed = [
        "key",
        "type",
        "label",
        "help",
        "required",
        "default",
        "values",
        "allowedReferences",
    ]
    if allow_nested:
        allowed.append("parameters")
    reject_unknown_keys(raw, allowed, field)

    key = validate_key(raw.get("key"), f"{field}.key")
    opt_type = raw.get("type")
    if not isinstance(opt_type, str) or opt_type not in OPTION_TYPES:
        fail(f"{field}.type: invalid option type")

    if "label" in raw:
        if not isinstance(raw["label"], str) or utf16_len(raw["label"]) > DESCRIPTOR_MAX_LABEL_LENGTH:
            fail(f"{field}.label: invalid label")
    if "help" in raw:
        if not isinstance(raw["help"], str) or utf16_len(raw["help"]) > DESCRIPTOR_MAX_HELP_LENGTH:
            fail(f"{field}.help: invalid help")
    if "required" in raw:
        if not isinstance(raw["required"], bool):
            fail(f"{field}.required: must be boolean")

    out: dict[str, Any] = {"key": key, "type": opt_type}
    if "label" in raw:
        out["label"] = raw["label"]
    if "help" in raw:
        out["help"] = raw["help"]
    if "required" in raw:
        out["required"] = raw["required"]

    if opt_type == "enum":
        out["values"] = validate_enum_values(raw.get("values"), f"{field}.values")
    elif "values" in raw:
        fail(f"{field}.values: only allowed on enum")

    if opt_type == "secretReference":
        if "default" in raw:
            fail(f"{field}.default: secretReference cannot carry a default")
        refs = raw.get("allowedReferences")
        if not isinstance(refs, list) or len(refs) == 0:
            fail(f"{field}.allowedReferences: non-empty array required")
        if len(refs) > DESCRIPTOR_MAX_REFERENCES:
            fail(f"{field}.allowedReferences: exceeds {DESCRIPTOR_MAX_REFERENCES}")
        seen_refs: set[str] = set()
        norm_refs: list[str] = []
        for idx, ref in enumerate(refs):
            if not isinstance(ref, str) or not KEY_PATTERN.match(ref):
                fail(f"{field}.allowedReferences[{idx}]: invalid reference name")
            if ref in seen_refs:
                fail(f"{field}.allowedReferences[{idx}]: duplicate reference name")
            seen_refs.add(ref)
            norm_refs.append(ref)
        out["allowedReferences"] = norm_refs
    elif "allowedReferences" in raw:
        fail(f"{field}.allowedReferences: only allowed on secretReference")

    if "default" in raw and opt_type != "secretReference":
        dval = raw["default"]
        type_ok = (
            (opt_type == "boolean" and isinstance(dval, bool))
            or (opt_type == "number" and is_js_number(dval))
            or (
                opt_type in ("string", "resourceSelector")
                and isinstance(dval, str)
                and utf16_len(dval) <= 4096
            )
            or (opt_type == "enum" and isinstance(dval, str))
        )
        if not type_ok:
            fail(f"{field}.default: default does not match declared type")
        if opt_type == "enum" and not any(v["value"] == dval for v in out.get("values", [])):
            fail(f"{field}.default: default must be a declared enum value")
        out["default"] = dval

    return out


def validate_parameter_list(raw: Any, field: str) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        fail(f"{field}: parameters must be an array")
    if len(raw) > DESCRIPTOR_MAX_PARAMETERS:
        fail(f"{field}: parameters exceeds {DESCRIPTOR_MAX_PARAMETERS}")
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw):
        param = validate_parameter(entry, f"{field}[{idx}]", False)
        if param["key"] in seen:
            fail(f"{field}[{idx}].key: duplicate parameter key")
        seen.add(param["key"])
        out.append(param)
    return out


def validate_descriptor(raw: Any) -> dict[str, Any]:
    """Validate and normalise a ServiceDescriptor identically to serviceDescriptor.ts."""
    if not is_plain_object(raw):
        fail("descriptor: must be a JSON object")
    reject_unknown_keys(
        raw,
        (
            "options",
            "tools",
            "discovery",
            "health",
            "telemetry",
            "knowledgeSource",
            "nativeReview",
            "nativeExecution",
        ),
        "descriptor",
    )

    serialized = json_stringify_unsorted(raw)
    if len(serialized.encode("utf-8")) > DESCRIPTOR_MAX_BYTES:
        fail(f"descriptor: exceeds {DESCRIPTOR_MAX_BYTES} bytes")

    options_raw = raw.get("options")
    if not isinstance(options_raw, list):
        fail("descriptor.options: must be an array")
    if len(options_raw) > DESCRIPTOR_MAX_OPTIONS:
        fail(f"descriptor.options: exceeds {DESCRIPTOR_MAX_OPTIONS}")
    seen_options: set[str] = set()
    options: list[dict[str, Any]] = []
    for idx, entry in enumerate(options_raw):
        opt = validate_parameter(entry, f"descriptor.options[{idx}]", True)
        if opt["key"] in seen_options:
            fail(f"descriptor.options[{idx}].key: duplicate option key")
        seen_options.add(opt["key"])
        if "parameters" in entry:
            opt["parameters"] = validate_parameter_list(
                entry["parameters"], f"descriptor.options[{idx}].parameters"
            )
        options.append(opt)

    descriptor: dict[str, Any] = {"options": options}

    if "telemetry" in raw:
        tel = raw["telemetry"]
        if not is_plain_object(tel):
            fail("descriptor.telemetry: must be an object")
        reject_unknown_keys(tel, ("tier", "products"), "descriptor.telemetry")
        tier = tel.get("tier")
        if tier not in ("none", "presence", "full"):
            fail("descriptor.telemetry.tier: invalid tier")
        declared_tel: dict[str, Any] = {"tier": tier}
        if "products" in tel:
            products = tel["products"]
            if not isinstance(products, list) or len(products) > DESCRIPTOR_MAX_TOOLS:
                fail("descriptor.telemetry.products: invalid products array")
            seen_products: set[str] = set()
            norm_products: list[str] = []
            for idx, prod in enumerate(products):
                if not isinstance(prod, str) or not PRODUCT_PATTERN.match(prod):
                    fail(f"descriptor.telemetry.products[{idx}]: invalid product")
                if prod in seen_products:
                    fail(f"descriptor.telemetry.products[{idx}]: duplicate product")
                seen_products.add(prod)
                norm_products.append(prod)
            declared_tel["products"] = norm_products
        descriptor["telemetry"] = declared_tel

    if "tools" in raw:
        tools_raw = raw["tools"]
        if not isinstance(tools_raw, list):
            fail("descriptor.tools: must be an array")
        if len(tools_raw) > DESCRIPTOR_MAX_TOOLS:
            fail(f"descriptor.tools: exceeds {DESCRIPTOR_MAX_TOOLS}")
        seen_tools: set[str] = set()
        tools: list[dict[str, Any]] = []
        for idx, entry in enumerate(tools_raw):
            entry_field = f"descriptor.tools[{idx}]"
            if not is_plain_object(entry):
                fail(f"{entry_field}: must be an object")
            reject_unknown_keys(entry, ("name", "description"), entry_field)
            name = entry.get("name")
            if not isinstance(name, str) or not KEY_PATTERN.match(name):
                fail(f"{entry_field}.name: invalid tool name")
            if "description" in entry:
                desc = entry["description"]
                if not isinstance(desc, str) or utf16_len(desc) > DESCRIPTOR_MAX_HELP_LENGTH:
                    fail(f"{entry_field}.description: invalid description")
            if name in seen_tools:
                fail(f"{entry_field}.name: duplicate tool name")
            seen_tools.add(name)
            tool_item: dict[str, Any] = {"name": name}
            if "description" in entry:
                tool_item["description"] = entry["description"]
            tools.append(tool_item)
        descriptor["tools"] = tools

    for native_key in ("nativeReview", "nativeExecution"):
        if native_key in raw:
            native = raw[native_key]
            if not is_plain_object(native):
                fail(f"descriptor.{native_key}: must be an object")
            reject_unknown_keys(native, ("protocolVersion", "sourceProduct"), f"descriptor.{native_key}")
            pv = native.get("protocolVersion")
            sp = native.get("sourceProduct")
            tel_block = descriptor.get("telemetry")
            tel_products = tel_block.get("products") if isinstance(tel_block, dict) else None
            if (
                isinstance(pv, bool)
                or pv != 1
                or not isinstance(sp, str)
                or not isinstance(tel_products, list)
                or sp not in tel_products
                or tel_block.get("tier") == "none"
            ):
                fail(f"descriptor.{native_key}: protocolVersion 1 and declared telemetry product required")
            descriptor[native_key] = {"protocolVersion": 1, "sourceProduct": sp}

    if "discovery" in raw:
        disc = raw["discovery"]
        if not is_plain_object(disc):
            fail("descriptor.discovery: must be an object")
        reject_unknown_keys(disc, ("optionsEndpoint",), "descriptor.discovery")
        descriptor["discovery"] = {
            "optionsEndpoint": validate_http_url(
                disc.get("optionsEndpoint"), "descriptor.discovery.optionsEndpoint"
            )
        }

    if "knowledgeSource" in raw:
        block = raw["knowledgeSource"]
        if not is_plain_object(block):
            fail("descriptor.knowledgeSource: must be an object")
        reject_unknown_keys(
            block,
            (
                "classes",
                "compartments",
                "protocol_version",
                "compartment_mode",
                "categories",
                "archiveCategories",
                "write",
                "notes",
                "erasure",
            ),
            "descriptor.knowledgeSource",
        )
        classes_raw = block.get("classes")
        if (
            not isinstance(classes_raw, list)
            or len(classes_raw) < 1
            or len(classes_raw) > DESCRIPTOR_MAX_KNOWLEDGE_CLASSES
        ):
            fail("descriptor.knowledgeSource.classes: invalid classes array")
        seen_classes: set[str] = set()
        classes: list[dict[str, Any]] = []
        for idx, entry in enumerate(classes_raw):
            entry_field = f"descriptor.knowledgeSource.classes[{idx}]"
            if not is_plain_object(entry):
                fail(f"{entry_field}: must be an object")
            reject_unknown_keys(entry, ("key", "label", "content"), entry_field)
            ckey = entry.get("key")
            if not isinstance(ckey, str) or not KEY_PATTERN.match(ckey):
                fail(f"{entry_field}.key: invalid key")
            if "label" in entry:
                clbl = entry["label"]
                if not isinstance(clbl, str) or utf16_len(clbl) > DESCRIPTOR_MAX_LABEL_LENGTH:
                    fail(f"{entry_field}.label: invalid label")
            ccontent = entry.get("content")
            if not isinstance(ccontent, str) or ccontent not in KNOWLEDGE_CONTENT_KINDS:
                fail(f"{entry_field}.content: invalid content kind")
            if ckey in seen_classes:
                fail(f"{entry_field}.key: duplicate class key")
            seen_classes.add(ckey)
            cls_item: dict[str, Any] = {"key": ckey}
            if "label" in entry:
                cls_item["label"] = entry["label"]
            cls_item["content"] = ccontent
            classes.append(cls_item)

        pv_raw = block.get("protocol_version")
        v2 = (not isinstance(pv_raw, bool)) and pv_raw == 2
        if "protocol_version" in block and not v2:
            fail("descriptor.knowledgeSource.protocol_version: unsupported protocol_version")

        if v2:
            comp_raw = block.get("compartments")
            cats_raw = block.get("categories")
            if (
                block.get("compartment_mode") != "dynamic-opaque"
                or ("compartments" in block and (not isinstance(comp_raw, list) or len(comp_raw) != 0))
                or not isinstance(cats_raw, list)
                or len(cats_raw) == 0
                or len(cats_raw) > 64
                or not all(
                    isinstance(c, str) and utf16_len(c) <= 128 and bool(CATEGORY_PATTERN.match(c))
                    for c in cats_raw
                )
                or len(set(cats_raw)) != len(cats_raw)
            ):
                fail("descriptor.knowledgeSource: invalid dynamic-opaque knowledgeSource")

            ks_out: dict[str, Any] = {
                "classes": classes,
                "compartments": [],
                "protocol_version": 2,
                "compartment_mode": "dynamic-opaque",
                "categories": list(cats_raw),
            }

            if "archiveCategories" in block:
                arch = block["archiveCategories"]
                if (
                    not isinstance(arch, list)
                    or len(arch) < 1
                    or len(arch) > 64
                    or not all(isinstance(c, str) and c in cats_raw for c in arch)
                    or len(set(arch)) != len(arch)
                ):
                    fail("descriptor.knowledgeSource.archiveCategories: invalid archiveCategories")
                ks_out["archiveCategories"] = list(arch)

            if "write" in block:
                write_raw = block["write"]
                if not is_plain_object(write_raw):
                    fail("descriptor.knowledgeSource.write: must be an object")
                reject_unknown_keys(
                    write_raw,
                    ("protocol_version", "kinds", "door_revision", "document"),
                    "descriptor.knowledgeSource.write",
                )
                wpv = write_raw.get("protocol_version")
                kinds = write_raw.get("kinds")
                is_note_only = isinstance(kinds, list) and kinds == ["note"]
                is_note_and_doc = isinstance(kinds, list) and kinds == ["note", "document"]
                if isinstance(wpv, bool) or wpv != 1 or (not is_note_only and not is_note_and_doc):
                    fail("descriptor.knowledgeSource.write: invalid protocol_version or kinds")
                if "door_revision" in write_raw:
                    drev = write_raw["door_revision"]
                    if isinstance(drev, bool) or drev != 2:
                        fail("descriptor.knowledgeSource.write.door_revision: must be 2 when present")
                write_out: dict[str, Any] = {"protocol_version": 1}
                if is_note_only:
                    if "document" in write_raw:
                        fail("descriptor.knowledgeSource.write.document: requires document kind")
                    write_out["kinds"] = ["note"]
                    if "door_revision" in write_raw:
                        write_out["door_revision"] = 2
                else:
                    doc_raw = write_raw.get("document")
                    if not is_plain_object(doc_raw):
                        fail("descriptor.knowledgeSource.write.document: required for document kind")
                    reject_unknown_keys(
                        doc_raw,
                        ("maxBytes", "mediaTypes", "digestion"),
                        "descriptor.knowledgeSource.write.document",
                    )
                    max_bytes = doc_raw.get("maxBytes")
                    if (
                        not is_js_integer(max_bytes)
                        or int(max_bytes) < DESCRIPTOR_DOCUMENT_MIN_BYTES
                        or int(max_bytes) > DESCRIPTOR_DOCUMENT_MAX_BYTES
                    ):
                        fail("descriptor.knowledgeSource.write.document.maxBytes: out of range")
                    mtypes = doc_raw.get("mediaTypes")
                    if (
                        not isinstance(mtypes, list)
                        or len(mtypes) < 1
                        or len(mtypes) > len(DESCRIPTOR_DOCUMENT_MEDIA_TYPES)
                    ):
                        fail("descriptor.knowledgeSource.write.document.mediaTypes: invalid array")
                    seen_mt: set[str] = set()
                    norm_mt: list[str] = []
                    for idx, mt in enumerate(mtypes):
                        if not isinstance(mt, str) or mt not in DESCRIPTOR_DOCUMENT_MEDIA_TYPES:
                            fail(f"descriptor.knowledgeSource.write.document.mediaTypes[{idx}]: unsupported")
                        if mt in seen_mt:
                            fail(f"descriptor.knowledgeSource.write.document.mediaTypes[{idx}]: duplicate")
                        seen_mt.add(mt)
                        norm_mt.append(mt)
                    dig = doc_raw.get("digestion")
                    if not is_plain_object(dig):
                        fail("descriptor.knowledgeSource.write.document.digestion: must be an object")
                    reject_unknown_keys(
                        dig,
                        ("ocr", "captions", "layout"),
                        "descriptor.knowledgeSource.write.document.digestion",
                    )
                    if not isinstance(dig.get("ocr"), bool) or not isinstance(dig.get("captions"), bool):
                        fail("descriptor.knowledgeSource.write.document.digestion: ocr/captions must be boolean")
                    if dig.get("layout") not in DESCRIPTOR_DOCUMENT_LAYOUTS:
                        fail("descriptor.knowledgeSource.write.document.digestion.layout: invalid layout")
                    write_out["kinds"] = ["note", "document"]
                    if "door_revision" in write_raw:
                        write_out["door_revision"] = 2
                    write_out["document"] = {
                        "maxBytes": int(max_bytes),
                        "mediaTypes": norm_mt,
                        "digestion": {
                            "ocr": dig["ocr"],
                            "captions": dig["captions"],
                            "layout": dig["layout"],
                        },
                    }
                ks_out["write"] = write_out

            if "notes" in block:
                notes_raw = block["notes"]
                if not is_plain_object(notes_raw):
                    fail("descriptor.knowledgeSource.notes: must be an object")
                reject_unknown_keys(
                    notes_raw,
                    ("protocol_version", *DESCRIPTOR_NOTES_FLAGS),
                    "descriptor.knowledgeSource.notes",
                )
                npv = notes_raw.get("protocol_version")
                declared_flags = [flag for flag in DESCRIPTOR_NOTES_FLAGS if flag in notes_raw]
                if (
                    isinstance(npv, bool)
                    or npv != 1
                    or len(declared_flags) == 0
                    or any(notes_raw[flag] is not True for flag in declared_flags)
                ):
                    fail("descriptor.knowledgeSource.notes: invalid notes declaration")
                notes_out: dict[str, Any] = {"protocol_version": 1}
                for flag in declared_flags:
                    notes_out[flag] = True
                ks_out["notes"] = notes_out

            if "erasure" in block:
                erasure_raw = block["erasure"]
                if not is_plain_object(erasure_raw):
                    fail("descriptor.knowledgeSource.erasure: must be an object")
                reject_unknown_keys(
                    erasure_raw,
                    ("protocol_version", "kinds"),
                    "descriptor.knowledgeSource.erasure",
                )
                epv = erasure_raw.get("protocol_version")
                ekinds = erasure_raw.get("kinds")
                erases_notes = isinstance(ekinds, list) and ekinds == ["note"]
                erases_docs = isinstance(ekinds, list) and ekinds == ["note", "document"]
                if isinstance(epv, bool) or epv != 1 or (not erases_notes and not erases_docs):
                    fail("descriptor.knowledgeSource.erasure: invalid erasure declaration")
                ks_out["erasure"] = {
                    "protocol_version": 1,
                    "kinds": ["note", "document"] if erases_docs else ["note"],
                }

            descriptor["knowledgeSource"] = ks_out
        else:
            for v2_only in ("compartment_mode", "categories", "archiveCategories", "write", "notes", "erasure"):
                if v2_only in block:
                    fail(f"descriptor.knowledgeSource.{v2_only}: requires protocol_version 2")
            comps_raw = block.get("compartments")
            if (
                not isinstance(comps_raw, list)
                or len(comps_raw) < 1
                or len(comps_raw) > DESCRIPTOR_MAX_KNOWLEDGE_COMPARTMENTS
            ):
                fail("descriptor.knowledgeSource.compartments: non-empty array of 1..64 required")
            seen_comps: set[str] = set()
            comps: list[str] = []
            for idx, entry in enumerate(comps_raw):
                if not isinstance(entry, str) or not KEY_PATTERN.match(entry):
                    fail(f"descriptor.knowledgeSource.compartments[{idx}]: invalid compartment")
                if entry in seen_comps:
                    fail(f"descriptor.knowledgeSource.compartments[{idx}]: duplicate compartment")
                seen_comps.add(entry)
                comps.append(entry)
            descriptor["knowledgeSource"] = {"classes": classes, "compartments": comps}

    if "health" in raw:
        health = raw["health"]
        if not is_plain_object(health):
            fail("descriptor.health: must be an object")
        reject_unknown_keys(health, ("endpoint",), "descriptor.health")
        descriptor["health"] = {
            "endpoint": validate_http_url(health.get("endpoint"), "descriptor.health.endpoint")
        }

    return descriptor


def normalize_service_id(value: Any) -> str:
    if not isinstance(value, str) or not UUID_PATTERN.match(value):
        fail("serviceId: must be a valid UUID")
    return value.lower()


def validate_knowledge_endpoint_shape(value: Any, field: str) -> str:
    if (
        not isinstance(value, str)
        or utf16_len(value) == 0
        or utf16_len(value) > KNOWLEDGE_MAX_ENDPOINT_LENGTH
    ):
        fail(f"{field}: must be an https URL of at most {KNOWLEDGE_MAX_ENDPOINT_LENGTH} characters")
    if CONTROL_OR_SPACE_PATTERN.search(value) or "#" in value:
        fail(f"{field}: URL must not carry whitespace, control characters or a fragment")
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError as exc:
        raise DigestInputError(f"{field}: invalid URL") from exc
    if parts.scheme.lower() != "https" or not value.lower().startswith("https://"):
        fail(f"{field}: must use https")
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        fail(f"{field}: must not carry URL credentials")
    if not parts.hostname:
        fail(f"{field}: must name a host")
    if port is not None and (port < 1 or port > 65535):
        fail(f"{field}: invalid URL port")
    return value


def normalize_owner_plane(raw: Any) -> dict[str, Any]:
    """Validate and normalise the 8 knowledge owner-plane fields (missing key -> null)."""
    if not is_plain_object(raw):
        fail("ownerPlane: must be a JSON object")
    reject_unknown_keys(raw, KNOWLEDGE_OWNER_PLANE_FIELDS, "ownerPlane")

    out: dict[str, Any] = {}
    for endpoint_key in ("knowledgeQueryEndpoint", "knowledgeGetEndpoint", "knowledgeWriteEndpoint"):
        val = raw.get(endpoint_key, None)
        out[endpoint_key] = (
            None if val is None else validate_knowledge_endpoint_shape(val, f"ownerPlane.{endpoint_key}")
        )

    cred_val = raw.get("knowledgeCoreCredentialRef", None)
    if cred_val is None:
        out["knowledgeCoreCredentialRef"] = None
    else:
        if (
            not isinstance(cred_val, str)
            or utf16_len(cred_val) > KNOWLEDGE_MAX_CREDENTIAL_REF_LENGTH
            or not CREDENTIAL_REF_PATTERN.match(cred_val)
        ):
            fail("ownerPlane.knowledgeCoreCredentialRef: invalid credential reference name")
        out["knowledgeCoreCredentialRef"] = cred_val

    claims_val = raw.get("knowledgeClaimsMode", None)
    if claims_val is None:
        out["knowledgeClaimsMode"] = None
    else:
        if not isinstance(claims_val, str) or claims_val not in KNOWLEDGE_CLAIMS_MODES:
            fail("ownerPlane.knowledgeClaimsMode: must be 'asserted' or 'none'")
        out["knowledgeClaimsMode"] = claims_val

    subject_val = raw.get("knowledgeSubjectMode", None)
    if subject_val is None:
        out["knowledgeSubjectMode"] = None
    else:
        if not isinstance(subject_val, str) or subject_val not in KNOWLEDGE_SUBJECT_MODES:
            fail("ownerPlane.knowledgeSubjectMode: must be 'pairwise' or 'direct'")
        out["knowledgeSubjectMode"] = subject_val

    groups_val = raw.get("knowledgeRelevantGroups", None)
    if groups_val is None:
        out["knowledgeRelevantGroups"] = None
    else:
        if not isinstance(groups_val, list) or len(groups_val) > KNOWLEDGE_MAX_RELEVANT_GROUPS:
            fail("ownerPlane.knowledgeRelevantGroups: must be an array of at most 64 group UUIDs")
        norm_groups: list[str] = []
        for idx, entry in enumerate(groups_val):
            if not isinstance(entry, str) or not UUID_PATTERN.match(entry):
                fail(f"ownerPlane.knowledgeRelevantGroups[{idx}]: must be a UUID")
            gid = entry.lower()
            if gid not in norm_groups:
                norm_groups.append(gid)
        out["knowledgeRelevantGroups"] = norm_groups

    nets_val = raw.get("knowledgeAllowedNetworks", None)
    if nets_val is None:
        out["knowledgeAllowedNetworks"] = None
    else:
        if not isinstance(nets_val, list) or len(nets_val) > KNOWLEDGE_MAX_ALLOWED_NETWORKS:
            fail("ownerPlane.knowledgeAllowedNetworks: must be an array of at most 32 CIDRs")
        norm_nets: list[str] = []
        for idx, entry in enumerate(nets_val):
            if (
                not isinstance(entry, str)
                or utf16_len(entry) == 0
                or utf16_len(entry) > 64
                or bool(CONTROL_OR_SPACE_PATTERN.search(entry))
            ):
                fail(f"ownerPlane.knowledgeAllowedNetworks[{idx}]: invalid CIDR/address string")
            if entry not in norm_nets:
                norm_nets.append(entry)
        out["knowledgeAllowedNetworks"] = norm_nets

    return out


def compute_descriptor_content_hash(raw_descriptor: Any) -> str:
    normalized = validate_descriptor(raw_descriptor)
    return sha256_hex(canonical_json(normalized))


def build_canonical_state_json(service_id: Any, raw_descriptor: Any, raw_owner_plane: Any) -> tuple[str, str]:
    norm_service_id = normalize_service_id(service_id)
    descriptor_hash = compute_descriptor_content_hash(raw_descriptor)
    norm_owner_plane = normalize_owner_plane(raw_owner_plane)
    state_obj = {
        "serviceId": norm_service_id,
        "descriptorContentHash": descriptor_hash,
        "ownerPlane": norm_owner_plane,
    }
    return descriptor_hash, canonical_json(state_obj)


def compute_state_digest(service_id: Any, raw_descriptor: Any, raw_owner_plane: Any) -> str:
    _, canonical_state = build_canonical_state_json(service_id, raw_descriptor, raw_owner_plane)
    return f"sha256:{sha256_hex(canonical_state)}"


def read_utf8_file(path_str: str, label: str) -> str:
    path = Path(path_str)
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise DigestInputError(f"{label}: cannot read file") from exc
    if len(data) > MAX_JSON_BYTES:
        fail(f"{label}: file exceeds {MAX_JSON_BYTES} bytes")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DigestInputError(f"{label}: file is not valid UTF-8") from exc


def default_fixture_path() -> Path:
    return (
        Path(__file__).resolve().parent.parent
        / "docs"
        / "contracts"
        / "knowledge-v2"
        / "lifecycle-state-digest-v1.json"
    )


def run_self_test(fixture_path: Path) -> int:
    fixture_text = read_utf8_file(str(fixture_path), "fixture")
    fixture = parse_strict_json(fixture_text, "fixture")
    if fixture.get("contract") != "lifecycle-state-digest-v1":
        fail("fixture contract mismatch")
    if tuple(fixture.get("ownerPlaneFields", ())) != KNOWLEDGE_OWNER_PLANE_FIELDS:
        fail("fixture ownerPlaneFields mismatch")

    valid_cases = fixture.get("valid", [])
    if not isinstance(valid_cases, list) or len(valid_cases) == 0:
        fail("fixture must contain non-empty valid cases")

    by_name: dict[str, dict[str, Any]] = {}
    for case in valid_cases:
        name = case["name"]
        by_name[name] = case
        desc_hash, canonical_state = build_canonical_state_json(
            case["serviceId"], case["descriptor"], case["ownerPlane"]
        )
        digest = f"sha256:{sha256_hex(canonical_state)}"
        if desc_hash != case["expectedDescriptorContentHash"]:
            fail(f"valid case {name!r}: descriptor hash {desc_hash} != {case['expectedDescriptorContentHash']}")
        if canonical_state != case["expectedCanonicalStateJson"]:
            fail(f"valid case {name!r}: canonical JSON mismatch")
        if digest != case["expectedDigest"] or not DIGEST_PATTERN.match(digest):
            fail(f"valid case {name!r}: digest {digest} != {case['expectedDigest']}")

    # End-to-end CLI subprocess verification on the first valid case.
    first = valid_cases[0]
    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp = Path(tmp_dir)
        desc_file = tmp / "descriptor.json"
        owner_file = tmp / "owner-plane.json"
        desc_file.write_text(json.dumps(first["descriptor"]), encoding="utf-8")
        owner_file.write_text(json.dumps(first["ownerPlane"]), encoding="utf-8")
        proc = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).resolve()),
                "--service-id",
                first["serviceId"],
                "--descriptor",
                str(desc_file),
                "--owner-plane",
                str(owner_file),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0 or proc.stdout != first["expectedDigest"] + "\n" or proc.stderr != "":
            fail(f"CLI subprocess check failed: rc={proc.returncode} out={proc.stdout!r} err={proc.stderr!r}")

        # Duplicate key in file must fail closed via CLI subprocess.
        dup_owner = tmp / "dup-owner.json"
        dup_owner.write_text(
            '{"knowledgeClaimsMode":"asserted","knowledgeClaimsMode":"none"}', encoding="utf-8"
        )
        bad_proc = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).resolve()),
                "--service-id",
                first["serviceId"],
                "--descriptor",
                str(desc_file),
                "--owner-plane",
                str(dup_owner),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if bad_proc.returncode == 0:
            fail("CLI subprocess accepted duplicate JSON keys")

    for sens in fixture.get("sensitivity", []):
        base = by_name[sens["base"]]
        service_id = sens.get("serviceId", base["serviceId"])
        descriptor = sens.get("descriptor", base["descriptor"])
        if "ownerPlanePatch" in sens:
            owner_plane = dict(base["ownerPlane"])
            for k, v in sens["ownerPlanePatch"].items():
                owner_plane[k] = v
        else:
            owner_plane = sens.get("ownerPlane", base["ownerPlane"])
        digest = compute_state_digest(service_id, descriptor, owner_plane)
        if digest == base["expectedDigest"]:
            fail(f"sensitivity case {sens['name']!r}: digest did not change from base")
        if digest != sens["expectedDigest"]:
            fail(f"sensitivity case {sens['name']!r}: {digest} != {sens['expectedDigest']}")

    invalid_cases = fixture.get("invalid", [])
    if not isinstance(invalid_cases, list) or len(invalid_cases) == 0:
        fail("fixture must contain non-empty invalid cases")
    for inv in invalid_cases:
        iname = inv["name"]
        accepted = False
        try:
            if "rawDescriptorJson" in inv:
                raw_desc = parse_strict_json(inv["rawDescriptorJson"], "descriptor")
            else:
                raw_desc = inv["descriptor"]
            if "rawOwnerPlaneJson" in inv:
                raw_owner = parse_strict_json(inv["rawOwnerPlaneJson"], "ownerPlane")
            else:
                raw_owner = inv["ownerPlane"]
            _ = compute_state_digest(inv["serviceId"], raw_desc, raw_owner)
            accepted = True
        except DigestInputError:
            accepted = False
        if accepted:
            fail(f"invalid case {iname!r}: unexpectedly accepted")

    print(
        f"lifecycle_state_digest_self_test=pass "
        f"(valid={len(valid_cases)}, sensitivity={len(fixture.get('sensitivity', []))}, invalid={len(invalid_cases)})"
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Compute the canonical sha256 state digest for a knowledge Service.",
    )
    parser.add_argument("--service-id", dest="service_id", help="Service UUID")
    parser.add_argument("--descriptor", dest="descriptor", help="Path to descriptor JSON file")
    parser.add_argument("--owner-plane", dest="owner_plane", help="Path to owner-plane JSON file")
    parser.add_argument(
        "--self-test",
        dest="self_test",
        action="store_true",
        help="Verify against the shared contract fixture",
    )
    parser.add_argument("--fixture", dest="fixture", help="Optional fixture path for --self-test")
    args = parser.parse_args(argv)

    try:
        if args.self_test:
            if args.service_id or args.descriptor or args.owner_plane:
                fail("--self-test cannot be combined with --service-id/--descriptor/--owner-plane")
            fixture_path = Path(args.fixture) if args.fixture else default_fixture_path()
            return run_self_test(fixture_path)

        if not args.service_id or not args.descriptor or not args.owner_plane:
            fail("--service-id, --descriptor and --owner-plane are all required")

        descriptor_text = read_utf8_file(args.descriptor, "descriptor")
        owner_plane_text = read_utf8_file(args.owner_plane, "owner-plane")
        raw_descriptor = parse_strict_json(descriptor_text, "descriptor")
        raw_owner_plane = parse_strict_json(owner_plane_text, "owner-plane")
        digest = compute_state_digest(args.service_id, raw_descriptor, raw_owner_plane)
    except DigestInputError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    sys.stdout.write(digest + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
