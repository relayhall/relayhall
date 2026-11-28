"""Text another party wrote, made inert for a terminal: the one copy the CLI script and its modules share.

Every human-mode print of an error or refusal whose text came from the board (or anything else on the wire:
a response field, an exception message built from one, an HTTP reason phrase) goes through `inert_error`.
`--json` prints the board's body unchanged and never passes through here.
"""
import sys
import traceback
import unicodedata

# Control (C0, DEL, C1), format (bidi overrides and isolates, zero-width, BOM, soft hyphen), line and
# paragraph separator, and lone-surrogate characters: what a terminal acts on or hides instead of printing.
DROPPED_CATEGORIES = frozenset(("Cc", "Cf", "Zl", "Zp", "Cs"))

# A newline inside server error text prints as this visible mark, so the text stays on the one line that
# starts with the CLI's own marker and a forged "✅ ..." or "$ relayhall ..." line cannot appear.
LINE_MARK = " ⏎ "


def strip_terminal_controls(value, keep="\n\t"):
    """Every DROPPED_CATEGORIES character removed, nothing cut. An escape sequence loses its escape byte and
    prints as the plain text it was. A newline and a tab are kept unless `keep` says otherwise."""
    text = value if isinstance(value, str) else str(value)
    return "".join(ch for ch in text if ch in keep or unicodedata.category(ch) not in DROPPED_CATEGORIES)


def inert_error(value, redact=None):
    """One line of server-written error text, in this order:
    1. strip every control and format character except newline and tab, so a zero-width or bidi character
       inside a key name cannot shield a secret from the redaction;
    2. `redact` (when given), while newlines and tabs are still whitespace its patterns can span
       ("token=\\nVALUE" is one key and value);
    3. newlines to LINE_MARK and tabs to a space, last, so the text stays on one line.

    Use it for a fragment another party wrote. A message the CLI itself composed (which may be multi-line, such
    as an "add this entry by hand" block) is printed through `strip_terminal_controls` instead, with the
    fragments inside it already passed through here where they were interpolated."""
    text = strip_terminal_controls(value, keep="\n\t")
    if redact:
        text = redact(text)
    return LINE_MARK.join(text.replace("\t", " ").split("\n"))


def inert_excepthook(kind, error, trace):
    """The top-level handler for an uncaught exception: Python's own traceback, whose message may quote a
    response, printed with every control character stripped (its own line breaks kept)."""
    text = "".join(traceback.format_exception(kind, error, trace))
    sys.stderr.write(strip_terminal_controls(text, keep="\n"))
    sys.stderr.flush()

def nfkc_casefold(value):
    """NFKC normalization followed by Unicode casefold (used by kf-bm25-v1 query-term counting)."""
    text = value if isinstance(value, str) else str(value)
    return unicodedata.normalize("NFKC", text).casefold()


def strip_combining_marks(value):
    """NFKD decomposition with combining marks dropped (used by kf-bm25-v1 accent folding)."""
    text = value if isinstance(value, str) else str(value)
    return "".join(ch for ch in unicodedata.normalize("NFKD", text) if not unicodedata.combining(ch))
