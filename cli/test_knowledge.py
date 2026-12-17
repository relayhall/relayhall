import importlib.machinery, importlib.util, sys
from pathlib import Path
def load():
 s=importlib.util.spec_from_loader('knowledge_cli',importlib.machinery.SourceFileLoader('knowledge_cli',str(Path(__file__).parent/'relayhall')))
 m=importlib.util.module_from_spec(s);s.loader.exec_module(m);return m
def test_search_dimensions(monkeypatch,capsys):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append((a,k)) or {'coverage':{},'groups':[]})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','search','needle','--category','relaybrain:note','--kind','docs'])
 cli.main()
 assert calls[0][0][0:2]==('POST','/knowledge-queries')
 assert calls[0][0][2]=={'protocol_version':2,'q':'needle','categories':['relaybrain:note'],'kinds':['docs'],'limitPerSource':8,'timeoutMs':8000}
 assert 'coverage' in capsys.readouterr().out
def test_get_continuation(monkeypatch):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','get','sealed.key','--continuation','page.key'])
 cli.main()
 assert calls[0]==('GET','/knowledge-contents?handle=sealed.key&continuation=page.key')

def test_refusal_audit_reference(monkeypatch,capsys):
 import io,json,pytest,urllib.error
 cli=load()
 audit_ref='ka_'+'a'*32
 monkeypatch.setattr(cli,'get_api_url',lambda:'https://example.invalid/api')
 monkeypatch.setattr(cli,'get_token',lambda:'synthetic')
 def refuse(*args,**kwargs):
  raise urllib.error.HTTPError('https://example.invalid',422,'refused',{},io.BytesIO(json.dumps({'error':'Narrow the authorized source selection to at most 16 sources.','auditRef':audit_ref}).encode()))
 monkeypatch.setattr(cli.urllib.request,'urlopen',refuse)
 with pytest.raises(SystemExit):
  cli.api('POST','/knowledge-queries',{'q':'needle'})
 assert 'Audit reference: '+audit_ref in capsys.readouterr().err


def test_get_source_category_not_declared_prints_code_and_message(monkeypatch, capsys):
 import io, json, pytest, urllib.error
 cli = load()
 monkeypatch.setattr(cli, 'get_api_url', lambda: 'https://example.invalid/api')
 monkeypatch.setattr(cli, 'get_token', lambda: 'synthetic')
 body = {
  'success': False,
  'refused': 'SOURCE_CATEGORY_NOT_DECLARED',
  'protocol_version': 2,
  'status': 'refused',
  'code': 'SOURCE_CATEGORY_NOT_DECLARED',
  'error': 'Source answer category "acme:ghost" is not declared by pinned descriptor version 5.',
  'message': 'Source answer category "acme:ghost" is not declared by pinned descriptor version 5.',
  'auditRef': '22222222-2222-4222-8222-222222222222',
 }
 def refuse(*args, **kwargs):
  raise urllib.error.HTTPError('https://example.invalid', 403, 'Forbidden', {}, io.BytesIO(json.dumps(body).encode()))
 monkeypatch.setattr(cli.urllib.request, 'urlopen', refuse)
 monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'get', 'sealed.key'])
 with pytest.raises(SystemExit) as exc:
  cli.main()
 assert exc.value.code == 1
 err = capsys.readouterr().err
 assert '[SOURCE_CATEGORY_NOT_DECLARED]' in err
 assert 'acme:ghost' in err
 assert 'pinned descriptor version 5' in err

# Card 40e0e542 (owner ruling E127 (5)): the default scope is current knowledge;
# --include-archive is the one explicit opt-in, sent as includeArchive and
# nothing else.
def test_search_include_archive(monkeypatch):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {'coverage':{},'groups':[]})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','search','needle','--include-archive'])
 cli.main()
 assert calls[0][0:2]==('POST','/knowledge-queries')
 assert calls[0][2]=={'protocol_version':2,'q':'needle','includeArchive':True,'limitPerSource':8,'timeoutMs':8000}
def test_search_default_scope_sends_no_flag(monkeypatch):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {'coverage':{},'groups':[]})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','search','needle'])
 cli.main()
 assert 'includeArchive' not in calls[0][2]

# Notes design v1.2 section 6 (D-3): `knowledge neighbours` is one GET of the REST route, and prints the route's answer
# unchanged (the REST = CLI parity: the same request, the same JSON, nothing added, renamed or dropped).
def test_neighbours_is_the_rest_route(monkeypatch,capsys):
 import json
 cli=load();calls=[]
 answer={'success':True,'protocol_version':2,'status':'neighbourhood','sourceId':'s','start':{'handle':'h.k','references':[]},
  'nodes':[{'handle':'n.k','depth':1,'linked':True,'backlinked':False}],'truncated':True,'after':'c.k','auditRef':'a'}
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or answer)
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','neighbours','sealed.key','--depth','2','--after','page.key'])
 cli.main()
 assert calls==[('GET','/knowledge-contents/neighbourhood?handle=sealed.key&depth=2&after=page.key')]
 printed=capsys.readouterr().out
 assert json.dumps(json.loads(printed),sort_keys=True,separators=(',',':'))==json.dumps(answer,sort_keys=True,separators=(',',':'))
def test_neighbours_defaults_to_depth_one(monkeypatch):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','neighbours','sealed.key'])
 cli.main()
 assert calls==[('GET','/knowledge-contents/neighbourhood?handle=sealed.key&depth=1')]

# Knowledge views design v5 section 5 (S2): `knowledge links` is one GET of GET /knowledge-contents/links and prints the
# route's answer unchanged (raw link text and titles stay source-authored JSON strings).
def test_links_is_the_rest_route(monkeypatch,capsys):
 import json
 cli=load();calls=[]
 answer={'success':True,'protocol_version':2,'status':'links','sourceId':'s','start':{'handle':'h.k','title':'Start'},
  'links':[{'handle':'n.k','raw':'roadmap|the <b>plan</b>','title':'Roadmap','contentKind':'docs','category':'kf:shared','compartment':{'id':'c'}}],
  'truncated':True,'after':'c.k','retrieval':{'status':'complete','reasons':[]},'auditRef':'a'}
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or answer)
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','links','sealed.key','--after','page.key'])
 cli.main()
 assert calls==[('GET','/knowledge-contents/links?handle=sealed.key&after=page.key')]
 printed=capsys.readouterr().out
 assert json.dumps(json.loads(printed),sort_keys=True,separators=(',',':'))==json.dumps(answer,sort_keys=True,separators=(',',':'))
def test_links_first_page_sends_no_cursor(monkeypatch):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','links','sealed.key'])
 cli.main()
 assert calls==[('GET','/knowledge-contents/links?handle=sealed.key')]

# Knowledge views design v5 section 12 (S4): `knowledge notes` is one GET of GET /knowledge-notes with exactly the
# narrowing given, and prints the route's answer unchanged and inert: source-authored titles and snippets stay JSON
# strings, with markup kept as text and every control and non-ASCII character escaped (json.dumps ensure_ascii).
SRC='00000000-0000-4000-8000-00000000a001'
def test_notes_is_the_rest_route(monkeypatch,capsys):
 import json
 cli=load();calls=[]
 answer={'success':True,'protocol_version':2,'status':'list','sourceId':SRC,
  'notes':[{'handle':'n.k','title':'Map <img src=x onerror=alert(1)>\x1b[31m‮','contentKind':'docs','category':'kf:shared','compartment':{'id':'c','label':'Shared\x07'},'snippet':'<script>alert(2)</script>\r\nfake prompt$ '}],
  'truncated':True,'after':'c.k','retrieval':{'status':'partial','reasons':['ingest-stale']},'auditRef':'a'}
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or answer)
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','notes',SRC,'--compartment','44444444-4444-4444-8444-444444444444','--category','kf:shared','--type','moc','--order','path','--after','page.key'])
 cli.main()
 assert calls==[('GET','/knowledge-notes?sourceId='+SRC+'&compartment=44444444-4444-4444-8444-444444444444&category=kf%3Ashared&type=moc&order=path&after=page.key')]
 printed=capsys.readouterr().out
 assert json.loads(printed)==answer
 # Inert: no raw escape, bell, carriage return or bidi override reaches the terminal; the markup is a JSON string.
 assert all(ch not in printed for ch in ('\x1b','\x07','\r','‮'))
 assert printed.isascii()
def test_notes_first_page_sends_only_the_source(monkeypatch):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','notes',SRC])
 cli.main()
 assert calls==[('GET','/knowledge-notes?sourceId='+SRC)]
# Backlinks and graph design v1 section 3.5 (G3): `knowledge backlinks` is one GET of the backlinks route and
# `knowledge edges` one POST of the edges route; both print the route's answer unchanged and inert.
def test_backlinks_is_the_rest_route(monkeypatch,capsys):
 import json
 cli=load();calls=[]
 answer={'success':True,'protocol_version':2,'status':'backlinks','sourceId':SRC,
  'start':{'handle':'s.k','title':'Start','contentKind':'docs','category':'kf:shared','compartment':{'id':'c'}},
  'backlinks':[{'handle':'b.k','title':'Hub <img src=x onerror=alert(1)>\x1b[31m‮','contentKind':'docs','category':'kf:shared','compartment':{'id':'c','label':'Shared\x07'}}],
  'truncated':True,'after':'c.k','retrieval':{'status':'complete','reasons':[]},'auditRef':'a'}
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or answer)
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','backlinks','sealed.key','--after','page.key'])
 cli.main()
 assert calls==[('GET','/knowledge-contents/backlinks?handle=sealed.key&after=page.key')]
 printed=capsys.readouterr().out
 assert json.loads(printed)==answer
 assert all(ch not in printed for ch in ('\x1b','\x07','\r','‮'))
 assert printed.isascii()
def test_backlinks_first_page_sends_no_cursor(monkeypatch):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','backlinks','sealed.key'])
 cli.main()
 assert calls==[('GET','/knowledge-contents/backlinks?handle=sealed.key')]
def test_edges_is_the_rest_route(monkeypatch):
 cli=load();calls=[]
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {'success':True,'edges':[]})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','edges','a.k','b.k','c.k'])
 cli.main()
 assert calls==[('POST','/knowledge-contents/edges',{'handles':['a.k','b.k','c.k']})]
def test_edges_takes_at_most_25_handles(monkeypatch):
 import pytest
 cli=load()
 monkeypatch.setattr(cli,'api',lambda *a,**k:pytest.fail('no request for 26 handles'))
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','edges',*[f'h{i}.k' for i in range(26)]])
 with pytest.raises(SystemExit):
  cli.main()
def test_notes_order_is_title_or_path_only(monkeypatch):
 import pytest
 cli=load()
 monkeypatch.setattr(cli,'api',lambda *a,**k:pytest.fail('no request for a refused order'))
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','notes',SRC,'--order','updated'])
 with pytest.raises(SystemExit):
  cli.main()


# ── DD-6 (card 30ac6780): knowledge upload, verified multi-window download, and status ──

def test_upload_propose_and_commit_flags(monkeypatch, tmp_path, capsys):
    import base64, hashlib, json
    cli = load()
    sample = tmp_path / "handbook.pdf"
    payload = b"%PDF-1.7\nSample document content for DD-6 upload test.\n"
    sample.write_bytes(payload)
    expected_sha = hashlib.sha256(payload).hexdigest()
    calls = []

    def fake_api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        body = data.read() if hasattr(data, "read") else data
        calls.append((method, path, body, headers))
        if method == "PUT" and path == "/knowledge-writes/documents/propose":
            return {
                "success": True,
                "source": "11111111-1111-4111-8111-111111111111",
                "auditRef": "ka_" + "b" * 32,
                "result": {
                    "protocol_version": 1,
                    "status": "proposed",
                    "kind": "document",
                    "action": "create",
                    "proposal_id": "22222222-2222-4222-8222-222222222222",
                    "preview_digest": "c" * 64,
                    "sha256": expected_sha,
                    "byte_length": len(payload),
                    "media_type": "application/pdf",
                    "expected_revision": "absent",
                },
            }
        if method == "POST" and path == "/knowledge-writes/commit":
            return {
                "success": True,
                "source": "11111111-1111-4111-8111-111111111111",
                "auditRef": "ka_" + "d" * 32,
                "result": {
                    "protocol_version": 1,
                    "status": "committed",
                    "kind": "document",
                    "handle": "sealed.doc.handle",
                    "sha256": expected_sha,
                    "digestion_status": "pending",
                },
            }
        raise AssertionError(f"Unexpected call {method} {path}")

    monkeypatch.setattr(cli, "api", fake_api)

    # 1. Propose only (no --commit):
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "relayhall",
            "knowledge",
            "upload",
            str(sample),
            "--target",
            "personal",
            "--attached-to",
            "sealed.parent.note",
            "--source",
            "11111111-1111-4111-8111-111111111111",
            "--task",
            "33333333-3333-4333-8333-333333333333",
            "--nonce",
            "nonce-dd6",
        ],
    )
    cli.main()
    assert len(calls) == 1
    method, path, body, headers = calls[0]
    assert (method, path) == ("PUT", "/knowledge-writes/documents/propose")
    assert body == payload
    assert headers["Content-Type"] == "application/octet-stream"
    assert headers["Content-Length"] == str(len(payload))
    assert headers["X-RH-Document-Sha256"] == expected_sha
    raw_meta = headers["X-RH-Document-Meta"]
    padded = raw_meta + "=" * ((4 - len(raw_meta) % 4) % 4)
    meta = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
    assert meta == {
        "media_type": "application/pdf",
        "original_filename": "handbook.pdf",
        "target": "personal",
        "attached_to": "sealed.parent.note",
        "source": "11111111-1111-4111-8111-111111111111",
        "taskId": "33333333-3333-4333-8333-333333333333",
        "nonce": "nonce-dd6",
    }
    out_propose = json.loads(capsys.readouterr().out)
    assert out_propose["result"]["proposal_id"] == "22222222-2222-4222-8222-222222222222"

    # 2. Upload with --commit:
    calls.clear()
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "relayhall",
            "knowledge",
            "upload",
            str(sample),
            "--commit",
            "--idempotency-key",
            "dd6-upload-commit-key-0001",
        ],
    )
    cli.main()
    assert len(calls) == 2
    assert calls[0][0:2] == ("PUT", "/knowledge-writes/documents/propose")
    assert calls[1][0:2] == ("POST", "/knowledge-writes/commit")
    assert calls[1][2] == {
        "kind": "document",
        "proposalId": "22222222-2222-4222-8222-222222222222",
        "previewDigest": "c" * 64,
        "expectedRevision": "absent",
        "source": "11111111-1111-4111-8111-111111111111",
    }
    assert calls[1][3] == {"Idempotency-Key": "dd6-upload-commit-key-0001"}
    out_commit = json.loads(capsys.readouterr().out)
    assert out_commit["handle"] == "sealed.doc.handle"
    assert out_commit["proposal"]["proposal_id"] == "22222222-2222-4222-8222-222222222222"


def test_document_status_posts_handle_in_body_never_in_url(monkeypatch, capsys):
    import json
    cli = load()
    calls = []
    status_reply = {
        "success": True,
        "protocol_version": 2,
        "status": "document_status",
        "digestion_state": "done",
        "truncated": False,
        "derivedHandle": "sealed.derived.handle",
    }
    monkeypatch.setattr(cli, "api", lambda *a, **k: calls.append((a, k)) or status_reply)

    # Default --source omitted -> by-handle:
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "status", "sealed.doc.handle"])
    cli.main()
    assert calls[-1][0] == ("POST", "/knowledge-sources/by-handle/documents/status", {"handle": "sealed.doc.handle"})
    assert "sealed.doc.handle" not in calls[-1][0][1]
    assert json.loads(capsys.readouterr().out)["derivedHandle"] == "sealed.derived.handle"

    # Explicit --source:
    src = "11111111-1111-4111-8111-111111111111"
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "status", "sealed.doc.handle", "--source", src])
    cli.main()
    assert calls[-1][0] == ("POST", f"/knowledge-sources/{src}/documents/status", {"handle": "sealed.doc.handle"})
    capsys.readouterr()

    # ATT-B3 resolve by sha256 (default by-hash, strips optional sha256: prefix):
    digest = "c" * 64
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "resolve", f"sha256:{digest}"])
    cli.main()
    assert calls[-1][0] == ("POST", "/knowledge-sources/by-hash/documents/resolve", {"sha256": digest})
    capsys.readouterr()

    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "resolve", digest, "--source", src])
    cli.main()
    assert calls[-1][0] == ("POST", f"/knowledge-sources/{src}/documents/resolve", {"sha256": digest})
    capsys.readouterr()


def test_download_client_sha_verification_and_mutation_drill(monkeypatch, tmp_path, capsys):
    """DD-6 §9.2 & §16: `download` reassembles 256 KiB windows and verifies total
    length and whole-file sha256 against contentHash BEFORE writing `-o <file>`.
    A mismatch writes nothing and exits non-zero; disabling `_VERIFY_DOWNLOAD_SHA256`
    turns the drill red."""
    import base64, hashlib, pytest
    cli = load()
    win_size = 256 * 1024
    raw = (b"0123456789abcdef" * ((win_size * 2 + 12345) // 16 + 1))[: win_size * 2 + 12345]
    good_sha = hashlib.sha256(raw).hexdigest()

    def make_windows(data_bytes, reported_sha, reported_total=None):
        total = len(data_bytes) if reported_total is None else reported_total
        pages = []
        for idx in range(0, len(data_bytes), win_size):
            chunk = data_bytes[idx : idx + win_size]
            end = idx + len(chunk)
            truncated = end < len(data_bytes)
            pages.append({
                "protocol_version": 2,
                "status": "content",
                "content_base64": base64.b64encode(chunk).decode("ascii"),
                "sha256": reported_sha,
                "offset": idx,
                "byteLength": len(chunk),
                "totalBytes": total,
                "truncated": truncated,
                **({"continuation": f"cursor.{end}"} if truncated else {}),
            })
        return pages

    # 1. Valid multi-window download writes exact bytes:
    good_pages = make_windows(raw, good_sha)
    idx_box = [0]

    def serve_good(method, path, *a, **k):
        page = good_pages[idx_box[0]]
        idx_box[0] += 1
        return page

    monkeypatch.setattr(cli, "api", serve_good)
    out_good = tmp_path / "good.bin"
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", "sealed.h", "-o", str(out_good)])
    cli.main()
    assert out_good.exists()
    assert out_good.read_bytes() == raw
    capsys.readouterr()

    # 2. Corrupted byte in window 2 -> SHA-256 mismatch -> exits 1 and writes NOTHING:
    corrupted = bytearray(raw)
    corrupted[-1] ^= 0xFF
    bad_pages = make_windows(bytes(corrupted), good_sha)
    idx_box[0] = 0

    def serve_bad(method, path, *a, **k):
        page = bad_pages[idx_box[0]]
        idx_box[0] += 1
        return page

    monkeypatch.setattr(cli, "api", serve_bad)
    out_bad = tmp_path / "must_not_exist.bin"
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", "sealed.h", "-o", str(out_bad)])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 1
    assert not out_bad.exists(), "A SHA-256 mismatch must write nothing to -o <file>"
    assert "SHA-256 digest mismatch" in capsys.readouterr().err

    # 3. Total byte length mismatch -> exits 1 and writes NOTHING:
    len_pages = make_windows(raw, good_sha, reported_total=len(raw) + 10)
    len_pages[-1]["truncated"] = False
    idx_box[0] = 0

    def serve_bad_len(method, path, *a, **k):
        page = len_pages[idx_box[0]]
        idx_box[0] += 1
        return page

    monkeypatch.setattr(cli, "api", serve_bad_len)
    out_bad_len = tmp_path / "must_not_exist_len.bin"
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", "sealed.h", "-o", str(out_bad_len)])
    with pytest.raises(SystemExit) as exc_len:
        cli.main()
    assert exc_len.value.code == 1
    assert not out_bad_len.exists()
    capsys.readouterr()

    # 4. Mutation proof: disabling `_VERIFY_DOWNLOAD_SHA256` allows corrupted bytes to land on disk,
    # proving the test above directly measures the client SHA-256 verification gate.
    idx_box[0] = 0
    monkeypatch.setattr(cli, "api", serve_bad)
    monkeypatch.setattr(cli, "_VERIFY_DOWNLOAD_SHA256", False)
    out_mutated = tmp_path / "mutated_gate.bin"
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", "sealed.h", "-o", str(out_mutated)])
    cli.main()
    assert out_mutated.exists(), "Mutation control: with _VERIFY_DOWNLOAD_SHA256=False the file is written"
    capsys.readouterr()


def test_10mib_and_16mib_round_trip_upload_to_verified_multi_window_download(monkeypatch, tmp_path, capsys):
    """DD-6 §9.2 & §16: 10 MiB (40 windows of 256 KiB) and 16 MiB (64 windows of 256 KiB)
    round trip from CLI `upload --commit` over a real streaming HTTP server to verified
    multi-window `download -o <file>`."""
    import base64, hashlib, http.server, json, os, threading, urllib.parse

    cli = load()
    window_bytes = 256 * 1024
    store = {}

    class _StreamingDocDoorHandler(http.server.BaseHTTPRequestHandler):
        def do_PUT(self):
            if self.path != "/knowledge-writes/documents/propose":
                self.send_response(404)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length") or "0")
            declared_sha = self.headers.get("X-RH-Document-Sha256") or ""
            raw_meta = self.headers.get("X-RH-Document-Meta") or ""
            padded = raw_meta + "=" * ((4 - len(raw_meta) % 4) % 4)
            meta = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
            hasher = hashlib.sha256()
            buf = bytearray()
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                buf.extend(chunk)
                hasher.update(chunk)
                remaining -= len(chunk)
            computed = hasher.hexdigest()
            assert len(buf) == length and computed == declared_sha
            prop_id = "44444444-4444-4444-8444-444444444444"
            digest = hashlib.sha256(f"{prop_id}:{computed}".encode("utf-8")).hexdigest()
            store["staged"] = (bytes(buf), computed, meta, digest)
            reply = json.dumps({
                "success": True,
                "source": "11111111-1111-4111-8111-111111111111",
                "result": {
                    "protocol_version": 1,
                    "status": "proposed",
                    "kind": "document",
                    "action": "create",
                    "proposal_id": prop_id,
                    "preview_digest": digest,
                    "sha256": computed,
                    "byte_length": length,
                    "media_type": meta["media_type"],
                    "expected_revision": "absent",
                },
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

        def do_POST(self):
            if self.path != "/knowledge-writes/commit":
                self.send_response(404)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            staged_bytes, computed, _meta, digest = store["staged"]
            assert body["kind"] == "document"
            assert body["previewDigest"] == digest
            handle = f"sealed.handle.{len(staged_bytes)}"
            store[handle] = (staged_bytes, computed)
            reply = json.dumps({
                "success": True,
                "source": "11111111-1111-4111-8111-111111111111",
                "result": {
                    "protocol_version": 1,
                    "status": "committed",
                    "kind": "document",
                    "handle": handle,
                    "sha256": computed,
                    "digestion_status": "pending",
                },
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

        def do_GET(self):
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.path != "/knowledge-contents":
                self.send_response(404)
                self.end_headers()
                return
            qs = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
            handle = qs["handle"]
            offset = int(qs.get("continuation", "0"))
            doc_bytes, doc_sha = store[handle]
            slice_bytes = doc_bytes[offset : offset + window_bytes]
            next_offset = offset + len(slice_bytes)
            truncated = next_offset < len(doc_bytes)
            reply = json.dumps({
                "protocol_version": 2,
                "status": "content",
                "content_base64": base64.b64encode(slice_bytes).decode("ascii"),
                "sha256": doc_sha,
                "offset": offset,
                "byteLength": len(slice_bytes),
                "totalBytes": len(doc_bytes),
                "truncated": truncated,
                **({"continuation": str(next_offset)} if truncated else {}),
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _StreamingDocDoorHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        api_url = f"http://127.0.0.1:{server.server_address[1]}"
        monkeypatch.setattr(cli, "get_api_url", lambda: api_url)
        monkeypatch.setattr(cli, "get_token", lambda: "synthetic-token")

        for label, size_mib, expected_windows in (("10mib", 10, 40), ("16mib", 16, 64)):
            size_bytes = size_mib * 1024 * 1024
            pattern = os.urandom(65536)
            payload = (pattern * (size_bytes // len(pattern)))
            assert len(payload) == size_bytes
            expected_sha = hashlib.sha256(payload).hexdigest()

            src_file = tmp_path / f"{label}.pdf"
            src_file.write_bytes(payload)

            monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(src_file), "--commit"])
            cli.main()
            up_out = json.loads(capsys.readouterr().out)
            handle = up_out["handle"]
            assert handle == f"sealed.handle.{size_bytes}"
            assert up_out["sha256"] == expected_sha

            dst_file = tmp_path / f"{label}.downloaded.pdf"
            monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", handle, "-o", str(dst_file)])
            cli.main()
            dl_out = json.loads(capsys.readouterr().out)
            assert dl_out["windows"] == expected_windows
            assert dl_out["byteLength"] == size_bytes
            assert dl_out["sha256"] == expected_sha
            assert dst_file.read_bytes() == payload
    finally:
        server.shutdown()


# Knowledge views design v5 section 4 (S1): `knowledge open <handle>` prints the full-page reader's dashboard link.
# It makes the one read `knowledge get` makes (so a handle the caller cannot read gets the same refusal and nothing
# more), takes the source id from that answer's provenance, and encodes the link as the dashboard does.
OPEN_SRC='00000000-0000-4000-8000-00000000a001'
def test_open_prints_the_reader_link_from_one_get(monkeypatch,capsys):
 import urllib.parse
 cli=load();calls=[]
 monkeypatch.setattr(cli,'get_dashboard_url',lambda:'https://board.example/dashboard/')
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {'success':True,'status':'content','content':'x','provenance':{'sourceId':OPEN_SRC}})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','open','kh.sealed+/= x'])
 cli.main()
 assert calls==[('GET','/knowledge-contents?handle=kh.sealed%2B%2F%3D+x')]
 out=capsys.readouterr().out
 assert out=='https://board.example/dashboard/knowledge/read?s='+OPEN_SRC+'&h=kh.sealed%2B%2F%3D+x\n'
 query=urllib.parse.parse_qs(urllib.parse.urlsplit(out.strip()).query)
 assert query=={'s':[OPEN_SRC],'h':['kh.sealed+/= x']}

def test_open_refusal_is_the_get_refusal_and_prints_no_link(monkeypatch,capsys):
 import io,json,pytest,urllib.error
 cli=load()
 monkeypatch.setattr(cli,'get_dashboard_url',lambda:'https://board.example/dashboard')
 monkeypatch.setattr(cli,'get_api_url',lambda:'https://example.invalid/api')
 monkeypatch.setattr(cli,'get_token',lambda:'synthetic')
 body={'success':False,'refused':'not_authorized','error':'Not available to you, or no longer exists','code':'FORBIDDEN'}
 seen=[]
 def refuse(request,**kwargs):
  seen.append(request.full_url)
  raise urllib.error.HTTPError(request.full_url,403,'refused',{},io.BytesIO(json.dumps(body).encode()))
 monkeypatch.setattr(cli.urllib.request,'urlopen',refuse)
 outputs=[]
 for verb in ('get','open'):
  monkeypatch.setattr(sys,'argv',['relayhall','knowledge',verb,'kh.unreadable'])
  with pytest.raises(SystemExit) as exit_info:
   cli.main()
  captured=capsys.readouterr()
  outputs.append((exit_info.value.code,captured.out,captured.err))
 assert seen==['https://example.invalid/api/knowledge-contents?handle=kh.unreadable']*2
 assert outputs[0]==outputs[1]
 assert outputs[1][1]==''
 assert 'knowledge/read' not in outputs[1][2]

def test_open_without_a_dashboard_address_refuses_before_any_read(monkeypatch):
 import pytest
 cli=load();calls=[]
 monkeypatch.setattr(cli,'get_dashboard_url',lambda:'')
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or {})
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','open','kh.sealed'])
 with pytest.raises(SystemExit) as exit_info:
  cli.main()
 assert exit_info.value.code==cli.KNOWLEDGE_OPEN_NO_DASHBOARD
 assert calls==[]

def test_open_answer_without_a_source_prints_no_link(monkeypatch,capsys):
 import pytest
 cli=load()
 monkeypatch.setattr(cli,'get_dashboard_url',lambda:'https://board.example/dashboard')
 for answer in ({'success':True,'content':'x'},{'provenance':{'sourceId':''}},{'provenance':'x'},[]):
  monkeypatch.setattr(cli,'api',lambda *a,_answer=answer,**k:_answer)
  monkeypatch.setattr(sys,'argv',['relayhall','knowledge','open','kh.sealed'])
  with pytest.raises(SystemExit) as exit_info:
   cli.main()
  assert exit_info.value.code==cli.KNOWLEDGE_OPEN_NO_SOURCE
  assert capsys.readouterr().out==''

def test_open_link_matches_the_dashboard_encoding():
 cli=load()
 # frontend knowledgeReadPath: URLSearchParams({ s, h }).toString()
 assert cli.knowledge_read_link('https://b.example/dashboard',OPEN_SRC,'kh.a+b/c=d e~')=='https://b.example/dashboard/knowledge/read?s='+OPEN_SRC+'&h=kh.a%2Bb%2Fc%3Dd+e%7E'

# Stable note id design v2 (slice N1): the CLI prints the core's noteId fields exactly as the route returned them.
def test_note_ids_pass_through_unchanged(monkeypatch,capsys):
 import json
 cli=load();calls=[]
 answer={'success':True,'protocol_version':2,'status':'backlinks','sourceId':SRC,
  'start':{'handle':'s.k','noteId':'nid1_'+'S'*22,'title':'Start','contentKind':'docs','category':'kf:shared','compartment':{'id':'c'}},
  'backlinks':[{'handle':'b.k','noteId':'nid1_'+'B'*22,'title':'Hub','contentKind':'docs','category':'kf:shared','compartment':{'id':'c'}}],
  'truncated':True,'after':'c.k','retrieval':{'status':'complete','reasons':[]},'auditRef':'a'}
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or answer)
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','backlinks','sealed.key','--after','page.key'])
 cli.main()
 assert calls==[('GET','/knowledge-contents/backlinks?handle=sealed.key&after=page.key')]
 assert json.loads(capsys.readouterr().out)==answer

# KV-G6b: `relayhall knowledge notes <source_id> --group compartment|category|moc` forwards `group` and prints `clusters[]` unchanged.
def test_notes_group_forwards_group_and_passes_clusters_unchanged(monkeypatch,capsys):
 import json,pytest
 cli=load();calls=[]
 answer={'success':True,'protocol_version':2,'status':'list','sourceId':SRC,
  'clusters':[{'clusterId':'cluster:compartment:11111111-1111-4111-8111-111111111111','kind':'compartment','label':'Shared','category':None,'compartment':'11111111-1111-4111-8111-111111111111'}],
  'truncatedClusters':False,'notes':[],'truncated':False,'retrieval':{'status':'complete','reasons':[]},'auditRef':'a'}
 monkeypatch.setattr(cli,'api',lambda *a,**k:calls.append(a) or answer)
 for grp in ('compartment','category','moc'):
  calls.clear()
  monkeypatch.setattr(sys,'argv',['relayhall','knowledge','notes',SRC,'--group',grp])
  cli.main()
  assert calls==[('GET','/knowledge-notes?sourceId='+SRC+'&group='+grp)]
  assert json.loads(capsys.readouterr().out)==answer
 calls.clear()
 monkeypatch.setattr(sys,'argv',['relayhall','knowledge','notes',SRC,'--group','bogus'])
 with pytest.raises(SystemExit):
  cli.main()
 assert calls==[]


# ── F5 · DD-6 Q2 Option A hardening & N4 negative controls ──

def test_upload_group_and_target_parser_and_handler_parity(monkeypatch, tmp_path, capsys):
    import base64, json, pytest
    cli = load()
    sample = tmp_path / "notes.txt"
    sample.write_bytes(b"hello world\n")
    grp_id = "11111111-1111-4111-8111-111111111111"
    proj_id = "22222222-2222-4222-8222-222222222222"
    comp_id = "33333333-3333-4333-8333-333333333333"
    calls = []

    def fake_api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        if hasattr(data, "read"):
            data.read()
        calls.append((method, path, headers))
        return {"success": True, "result": {"proposal_id": "p1", "preview_digest": "a" * 64}}

    monkeypatch.setattr(cli, "api", fake_api)

    def meta_for(extra_args):
        calls.clear()
        monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(sample), *extra_args])
        cli.main()
        capsys.readouterr()
        assert len(calls) == 1
        raw_meta = calls[0][2]["X-RH-Document-Meta"]
        padded = raw_meta + "=" * ((4 - len(raw_meta) % 4) % 4)
        return json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))

    assert meta_for(["--group", grp_id])["target"] == {"groupId": grp_id}
    assert meta_for(["--target", "default"])["target"] == "default"
    assert meta_for(["--target", "personal"])["target"] == "personal"
    assert meta_for(["--target", "shared"])["target"] == "shared"
    assert meta_for(["--target", "public"])["target"] == "public"
    assert meta_for(["--target", f"project:{proj_id}"])["target"] == {"projectId": proj_id}
    assert meta_for(["--target", f"group:{grp_id}"])["target"] == {"groupId": grp_id}
    assert meta_for(["--target", comp_id])["target"] == {"compartmentId": comp_id}

    calls.clear()
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(sample), "--group", grp_id, "--target", "personal"])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 2
    assert calls == []
    assert "not both" in capsys.readouterr().err

    # Parser help documents --group and all supported --target forms accurately.
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", "--help"])
    with pytest.raises(SystemExit) as help_exc:
        cli.main()
    assert help_exc.value.code == 0
    help_out = capsys.readouterr().out
    assert "--group" in help_out
    assert "default, personal, shared, public, project:<id>, group:<id>, or compartment UUID" in " ".join(help_out.split())


def test_upload_commit_emits_proposal_digest_and_retry_key_to_stderr_before_commit(monkeypatch, tmp_path, capsys):
    import hashlib, json
    cli = load()
    sample = tmp_path / "doc.txt"
    payload = b"retry-key-visibility-check\n"
    sample.write_bytes(payload)
    sha = hashlib.sha256(payload).hexdigest()
    proposal_id = "22222222-2222-4222-8222-222222222222"
    preview_digest = "c" * 64
    stderr_before_commit = []

    def fake_api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        if hasattr(data, "read"):
            data.read()
        if method == "PUT" and path == "/knowledge-writes/documents/propose":
            return {
                "success": True,
                "source": "11111111-1111-4111-8111-111111111111",
                "result": {
                    "protocol_version": 1,
                    "status": "proposed",
                    "kind": "document",
                    "action": "create",
                    "proposal_id": proposal_id,
                    "preview_digest": preview_digest,
                    "sha256": sha,
                    "byte_length": len(payload),
                    "expected_revision": "absent",
                },
            }
        if method == "POST" and path == "/knowledge-writes/commit":
            # Verify stderr was already emitted BEFORE POST /knowledge-writes/commit is invoked.
            captured = capsys.readouterr()
            stderr_before_commit.append((captured.out, captured.err, headers.get("Idempotency-Key")))
            return {
                "success": True,
                "source": "11111111-1111-4111-8111-111111111111",
                "auditRef": "ka_" + "d" * 32,
                "result": {"status": "committed", "kind": "document", "handle": "sealed.doc", "sha256": sha},
            }
        raise AssertionError(f"Unexpected call {method} {path}")

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(sample), "--commit"])
    cli.main()
    final_captured = capsys.readouterr()

    assert len(stderr_before_commit) == 1
    out_before, err_before, sent_key = stderr_before_commit[0]
    assert out_before == ""
    assert sent_key.startswith("doc-commit-")
    assert proposal_id in err_before
    assert preview_digest in err_before
    assert sent_key in err_before
    parsed_stdout = json.loads(final_captured.out)
    assert parsed_stdout["handle"] == "sealed.doc"


def test_knowledge_retire_document_and_note_parity(monkeypatch, capsys):
    import json, pytest
    cli = load()
    calls = []
    monkeypatch.setattr(
        cli,
        "api",
        lambda method, path, data=None, **kw: calls.append((method, path, data)) or {
            "success": True,
            "result": {"proposal_id": "55555555-5555-4555-8555-555555555555", "preview_digest": "e" * 64},
        },
    )

    # Default (document) retire matches relayhall_knowledge_document_retire payload.
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "relayhall",
            "knowledge",
            "retire",
            "sealed.doc.handle",
            "--source",
            "11111111-1111-4111-8111-111111111111",
            "--task",
            "33333333-3333-4333-8333-333333333333",
            "--nonce",
            "retire-nonce-1",
        ],
    )
    cli.main()
    assert calls == [
        (
            "POST",
            "/knowledge-writes/propose",
            {
                "kind": "document",
                "action": "retire",
                "ref": "sealed.doc.handle",
                "source": "11111111-1111-4111-8111-111111111111",
                "taskId": "33333333-3333-4333-8333-333333333333",
                "nonce": "retire-nonce-1",
            },
        )
    ]
    assert json.loads(capsys.readouterr().out)["result"]["proposal_id"] == "55555555-5555-4555-8555-555555555555"

    # Note-only flags are refused when --kind document (or default).
    calls.clear()
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "retire", "sealed.doc.handle", "--title", "NotAllowed"])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 2 and calls == []
    capsys.readouterr()

    # --kind note forwards note retire fields cleanly.
    calls.clear()
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "relayhall",
            "knowledge",
            "retire",
            "sealed.note.handle",
            "--kind",
            "note",
            "--title",
            "Retired Note",
            "--expected-revision",
            "f" * 64,
            "--target",
            "personal",
        ],
    )
    cli.main()
    assert calls == [
        (
            "POST",
            "/knowledge-writes/propose",
            {
                "title": "Retired Note",
                "content": "",
                "revisionOf": "sealed.note.handle",
                "expectedRevision": "f" * 64,
                "retire": True,
                "target": "personal",
            },
        )
    ]
    capsys.readouterr()


def test_n4_upload_over_16mib_refuses_before_network_io(monkeypatch, tmp_path, capsys):
    import pytest
    cli = load()
    oversized = tmp_path / "too_big.bin"
    with open(oversized, "wb") as f:
        f.truncate(16 * 1024 * 1024 + 1)

    calls = []
    monkeypatch.setattr(cli, "api", lambda *a, **k: calls.append((a, k)) or {})
    monkeypatch.setattr(cli.urllib.request, "urlopen", lambda *a, **k: (_ for _ in ()).throw(AssertionError("network I/O forbidden")))

    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(oversized), "--media-type", "application/pdf"])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 2
    assert calls == []
    assert "exceeds the 16777216-byte ceiling" in capsys.readouterr().err


def test_n4_download_mid_stream_hash_total_and_window_limit_rejections(monkeypatch, tmp_path, capsys):
    import base64, hashlib, pytest
    cli = load()
    chunk_a = b"A" * 16
    chunk_b = b"B" * 16
    sha_a = hashlib.sha256(chunk_a + chunk_b).hexdigest()
    sha_other = "0" * 64 if sha_a != "0" * 64 else "1" * 64
    sentinel = b"KEEP-EXISTING-DESTINATION-INTACT"

    # (b) Mid-download sha256 / contentHash change -> exits 1 without overwriting destination file.
    dst_hash = tmp_path / "existing_hash.bin"
    dst_hash.write_bytes(sentinel)
    pages_hash = [
        {
            "protocol_version": 2,
            "status": "content",
            "content_base64": base64.b64encode(chunk_a).decode("ascii"),
            "sha256": sha_a,
            "offset": 0,
            "byteLength": len(chunk_a),
            "totalBytes": len(chunk_a) + len(chunk_b),
            "truncated": True,
            "continuation": "cur-1",
        },
        {
            "protocol_version": 2,
            "status": "content",
            "content_base64": base64.b64encode(chunk_b).decode("ascii"),
            "contentHash": sha_other,
            "offset": len(chunk_a),
            "byteLength": len(chunk_b),
            "totalBytes": len(chunk_a) + len(chunk_b),
            "truncated": False,
        },
    ]
    idx = [0]
    monkeypatch.setattr(cli, "api", lambda *a, **k: pages_hash[idx.__setitem__(0, idx[0] + 1) or idx[0] - 1])
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", "sealed.h", "-o", str(dst_hash)])
    with pytest.raises(SystemExit) as exc_hash:
        cli.main()
    assert exc_hash.value.code == 1
    assert dst_hash.read_bytes() == sentinel
    assert "contentHash changed mid-download" in capsys.readouterr().err

    # (c) Mid-download totalBytes change -> exits 1 without overwriting destination file.
    dst_total = tmp_path / "existing_total.bin"
    dst_total.write_bytes(sentinel)
    pages_total = [
        {
            "protocol_version": 2,
            "status": "content",
            "content_base64": base64.b64encode(chunk_a).decode("ascii"),
            "sha256": sha_a,
            "offset": 0,
            "byteLength": len(chunk_a),
            "totalBytes": 32,
            "truncated": True,
            "continuation": "cur-1",
        },
        {
            "protocol_version": 2,
            "status": "content",
            "content_base64": base64.b64encode(chunk_b).decode("ascii"),
            "sha256": sha_a,
            "offset": len(chunk_a),
            "byteLength": len(chunk_b),
            "totalBytes": 64,
            "truncated": False,
        },
    ]
    idx[0] = 0
    monkeypatch.setattr(cli, "api", lambda *a, **k: pages_total[idx.__setitem__(0, idx[0] + 1) or idx[0] - 1])
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", "sealed.h", "-o", str(dst_total)])
    with pytest.raises(SystemExit) as exc_total:
        cli.main()
    assert exc_total.value.code == 1
    assert dst_total.read_bytes() == sentinel
    assert "totalBytes changed mid-download" in capsys.readouterr().err

    # (d) Exceeding DOCUMENT_DOWNLOAD_MAX_WINDOWS (128) -> exits 1 after 128 windows without overwriting destination file.
    dst_win = tmp_path / "existing_windows.bin"
    dst_win.write_bytes(sentinel)
    win_calls = []

    def serve_many_windows(method, path, *a, **k):
        n = len(win_calls)
        win_calls.append(path)
        return {
            "protocol_version": 2,
            "status": "content",
            "content_base64": base64.b64encode(b"X").decode("ascii"),
            "sha256": sha_a,
            "offset": n,
            "byteLength": 1,
            "totalBytes": 200,
            "truncated": True,
            "continuation": f"cur-{n + 1}",
        }

    monkeypatch.setattr(cli, "api", serve_many_windows)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", "sealed.h", "-o", str(dst_win)])
    with pytest.raises(SystemExit) as exc_win:
        cli.main()
    assert exc_win.value.code == 1
    assert len(win_calls) == cli.DOCUMENT_DOWNLOAD_MAX_WINDOWS == 128
    assert dst_win.read_bytes() == sentinel
    assert "exceeded maximum window count (128)" in capsys.readouterr().err


def test_knowledge_digestion_read_only_and_badges(monkeypatch, capsys):
    import json, pytest
    cli = load()
    calls = []

    def fake_resource_api(method, path, data=None, headers=None):
        calls.append((method, path))
        return 200, json.dumps({
            "success": True,
            "sources": [{
                "id": "11111111-1111-4111-8111-111111111111",
                "name": "RelayBrain",
                "slug": "relaybrain",
                "badges": ["word search only", "not transcribed (off)"],
                "settings": {
                    "embeddings": {"mode": "off", "provider": "local", "providerName": "embeddinggemma-2"},
                    "ocr": {"enabled": True, "languages": ["eng", "pol"]},
                    "transcription": {"enabled": False, "provider": "off"},
                },
            }],
        })

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge-digestion"])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert calls == [("GET", "/knowledge-digestion-settings")]
    assert "word search only" in out
    assert "not transcribed (off)" in out


def test_knowledge_digestion_redacts_secret_ref_value(monkeypatch, capsys):
    import json, pytest
    cli = load()

    def fake_resource_api(method, path, data=None, headers=None):
        return 200, json.dumps({
            "success": True,
            "sources": [
                {
                    "id": "11111111-1111-4111-8111-111111111111",
                    "name": "ExternalEmbed",
                    "slug": "ext",
                    "badges": ["sent to Gemini"],
                    "settings": {
                        "embeddings": {
                            "mode": "text",
                            "provider": "external",
                            "providerName": "gemini-embedding-2",
                            "egressRule": "explicit-allow",
                            "secretRef": "secret-ref:prod/gemini-api-key",
                        },
                        "ocr": {"enabled": True, "languages": ["eng"]},
                        "transcription": {"enabled": False, "provider": "off"},
                    },
                },
                {
                    "id": "22222222-2222-4222-8222-222222222222",
                    "name": "ExternalUnconfigured",
                    "slug": "ext-none",
                    "badges": ["sent to OpenAI"],
                    "settings": {
                        "embeddings": {
                            "mode": "text",
                            "provider": "external",
                            "providerName": "openai",
                            "egressRule": "explicit-allow",
                            "secretRef": None,
                        },
                        "ocr": {"enabled": False, "languages": []},
                        "transcription": {"enabled": False, "provider": "off"},
                    },
                },
            ],
        })

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge-digestion"])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 0
    captured = capsys.readouterr()
    assert "egress=explicit-allow, secret=configured" in captured.out
    assert "egress=explicit-allow, secret=none" in captured.out
    assert "secret-ref:prod/gemini-api-key" not in captured.out
    assert "secret-ref:prod/gemini-api-key" not in captured.err


def test_att_b8_upload_routes_large_media_only_for_audio_video(monkeypatch, tmp_path, capsys):
    import json, pytest
    cli = load()

    big_wav = tmp_path / "meeting.wav"
    with open(big_wav, "wb") as f:
        f.truncate(16 * 1024 * 1024 + 1)
    big_pdf = tmp_path / "manual.pdf"
    with open(big_pdf, "wb") as f:
        f.truncate(16 * 1024 * 1024 + 1)
    too_big_wav = tmp_path / "too_huge.wav"
    with open(too_big_wav, "wb") as f:
        f.truncate(256 * 1024 * 1024 + 1)

    calls = []
    def fake_api(method, path, data=None, timeout=None, headers=None):
        calls.append((method, path, timeout, headers))
        return {"result": {"proposal_id": "p-lm-1"}}
    monkeypatch.setattr(cli, "api", fake_api)

    # 1. >16 MiB PDF still fails locally at 16 MiB
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(big_pdf), "--media-type", "application/pdf"])
    with pytest.raises(SystemExit) as exc_pdf:
        cli.main()
    assert exc_pdf.value.code == 2
    assert calls == []
    assert "16777216-byte ceiling" in capsys.readouterr().err

    # 2. >256 MiB WAV fails locally at 256 MiB
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(too_big_wav), "--media-type", "audio/wav"])
    with pytest.raises(SystemExit) as exc_big:
        cli.main()
    assert exc_big.value.code == 2
    assert calls == []
    assert "268435456-byte ceiling" in capsys.readouterr().err

    # 3. >16 MiB, <=256 MiB WAV routes to /knowledge-writes/media/propose
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(big_wav), "--media-type", "audio/wav"])
    cli.main()
    assert len(calls) == 1
    assert (calls[0][0], calls[0][1], calls[0][2]) == ("PUT", "/knowledge-writes/media/propose", 900)
    assert json.loads(capsys.readouterr().out)["result"]["proposal_id"] == "p-lm-1"


def test_knowledge_upload_routes_small_and_large_audio_to_media_and_docs_to_documents(monkeypatch, tmp_path, capsys):
    cli = load()
    small_wav = tmp_path / "clip.wav"
    small_wav.write_bytes(b"RIFF\x00\x00\x00\x00WAVE")
    small_mp3 = tmp_path / "voice.mp3"
    small_mp3.write_bytes(b"ID3\x03\x00")
    small_mp4 = tmp_path / "clip.mp4"
    small_mp4.write_bytes(b"\x00\x00\x00\x18ftypmp42")
    small_pdf = tmp_path / "memo.pdf"
    small_pdf.write_bytes(b"%PDF-1.7\n")
    small_md = tmp_path / "notes.md"
    small_md.write_text("# Meeting notes\n", encoding="utf-8")

    large_wav = tmp_path / "long.wav"
    with open(large_wav, "wb") as f:
        f.truncate(16 * 1024 * 1024 + 512)

    calls = []
    def fake_api(method, path, data=None, timeout=None, headers=None):
        calls.append((method, path, timeout, headers))
        return {"result": {"proposal_id": f"p-{len(calls)}"}}
    monkeypatch.setattr(cli, "api", fake_api)

    for audio_file in (small_wav, small_mp3, small_mp4, large_wav):
        monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(audio_file)])
        cli.main()
        _ = capsys.readouterr()

    for doc_file in (small_pdf, small_md):
        monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "upload", str(doc_file)])
        cli.main()
        _ = capsys.readouterr()

    assert [(c[0], c[1], c[2]) for c in calls] == [
        ("PUT", "/knowledge-writes/media/propose", 900),
        ("PUT", "/knowledge-writes/media/propose", 900),
        ("PUT", "/knowledge-writes/media/propose", 900),
        ("PUT", "/knowledge-writes/media/propose", 900),
        ("PUT", "/knowledge-writes/documents/propose", 300),
        ("PUT", "/knowledge-writes/documents/propose", 300),
    ]


def test_att_b8_download_supports_large_media_windows_above_128(monkeypatch, tmp_path):
    import base64, hashlib
    cli = load()
    total_bytes = 16 * 1024 * 1024 + 1
    win_size = 131_072  # 128 KiB -> 129 windows (>128, <=2048)
    expected_sha = hashlib.sha256(b"A" * total_bytes).hexdigest()
    windows_seen = []

    def serve_media(method, path, *a, **k):
        idx = len(windows_seen)
        windows_seen.append(path)
        offset = idx * win_size
        remaining = total_bytes - offset
        blen = min(win_size, remaining)
        truncated = (offset + blen) < total_bytes
        return {
            "protocol_version": 2,
            "status": "content",
            "content_base64": base64.b64encode(b"A" * blen).decode("ascii"),
            "sha256": expected_sha,
            "offset": offset,
            "byteLength": blen,
            "totalBytes": total_bytes,
            "truncated": truncated,
            **({"continuation": f"cur-{idx + 1}"} if truncated else {}),
        }

    out_path = tmp_path / "media.bin"
    monkeypatch.setattr(cli, "api", serve_media)
    monkeypatch.setattr(sys, "argv", ["relayhall", "knowledge", "download", "sealed.lm", "-o", str(out_path)])
    cli.main()
    assert len(windows_seen) == 129
    assert out_path.stat().st_size == total_bytes


def test_knowledge_search_codemap_opt_in(monkeypatch, capsys):
    cli = load()
    calls = []
    monkeypatch.setattr(cli, 'api', lambda *a, **k: calls.append(a) or {'coverage': {}, 'groups': []})
    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'search', 'auth', '--include-codemap'])
    cli.main()
    assert calls[0][0:2] == ('POST', '/knowledge-queries')
    assert calls[0][2]['sources'] == ['codemap']

    calls.clear()
    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'search', 'auth', '--source', 'codemap'])
    cli.main()
    assert calls[0][2]['sources'] == ['codemap']


def test_knowledge_repos_verbs_and_handoff(monkeypatch, capsys):
    cli = load()
    calls = []
    handoffs = []
    monkeypatch.setattr(cli, 'api', lambda *a, **k: calls.append(a) or {'ok': True})
    monkeypatch.setattr(cli, 'run_handoff_act', lambda args, act, method, path, body, render, **k: handoffs.append((act, path, body)) or {'ok': True})

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'repos', 'list'])
    cli.main()
    assert calls[-1] == ('GET', '/knowledge-repositories')

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'repos', 'get', 'repo-1'])
    cli.main()
    assert calls[-1] == ('GET', '/knowledge-repositories/repo-1')

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'repos', 'rebuild', 'repo-1'])
    cli.main()
    assert handoffs[-1] == ('knowledge.repository.rebuild', '/knowledge-repositories/repo-1/rebuild', {})

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'repos', 'attach', 'repo-1', '--target-type', 'group', '--target-id', 'grp-1'])
    cli.main()
    assert handoffs[-1] == ('knowledge.repository.attach', '/knowledge-repositories/repo-1/attachments', {'targetType': 'group', 'targetId': 'grp-1'})

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'repos', 'unregister', 'repo-1'])
    cli.main()
    assert handoffs[-1] == ('knowledge.repository.unregister', '/knowledge-repositories/repo-1/unregister', {})

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'repos', 'erase', 'repo-1'])
    cli.main()
    assert calls[-1][0:2] == ('POST', '/delegation/access-requests')
    assert calls[-1][2]['targetType'] == 'knowledge.repository_erase'


def test_knowledge_codemap_verbs_and_inert_ascii(monkeypatch, capsys):
    cli = load()
    calls = []
    monkeypatch.setattr(cli, 'api', lambda *a, **k: calls.append(a) or {'truth_basis': 'codemap_locator_only', 'symbol': 'café'})

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'codemap', 'status', 'repo-1'])
    cli.main()
    assert calls[-1] == ('GET', '/code-map/repos/repo-1/status')
    out = capsys.readouterr().out
    assert '\\u00e9' in out

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'codemap', 'search', 'repo-1', '--q', 'Auth', '--limit', '10'])
    cli.main()
    assert calls[-1] == ('GET', '/code-map/repos/repo-1/search?q=Auth&limit=10')

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'codemap', 'neighborhood', 'repo-1', 'n1', '--hops', '2'])
    cli.main()
    assert calls[-1] == ('GET', '/code-map/repos/repo-1/nodes/n1/neighborhood?hops=2')

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'codemap', 'path', 'repo-1', '--from', 'n1', '--to', 'n2', '--max-hops', '4'])
    cli.main()
    assert calls[-1] == ('GET', '/code-map/repos/repo-1/path?from=n1&to=n2&maxHops=4')

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'knowledge', 'codemap', 'file', 'repo-1', '--path', 'src/index.ts'])
    cli.main()
    assert calls[-1] == ('GET', '/code-map/repos/repo-1/file?path=src%2Findex.ts')


def test_admin_forge_verbs(monkeypatch):
    cli = load()
    calls = []
    monkeypatch.setattr(cli, 'api', lambda *a, **k: calls.append(a) or {'ok': True})

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'admin', 'forge', 'hosts'])
    cli.main()
    assert calls[-1] == ('GET', '/knowledge-repositories/forge-hosts')

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'admin', 'forge', 'credentials'])
    cli.main()
    assert calls[-1] == ('GET', '/knowledge-repositories/forge-credentials')

    monkeypatch.setattr(sys, 'argv', ['relayhall', 'admin', 'forge', 'discover', 'cred-1'])
    cli.main()
    assert calls[-1] == ('POST', '/knowledge-repositories/forge-credentials/cred-1/discover', {})
