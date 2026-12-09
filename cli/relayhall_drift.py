"""`relayhall drift`: the Affected assignments queue, READ ONLY (Connector option
lifecycle, card e8abb985, design v0.2 sections 5 and 7).

`relayhall drift [list] [--connector ID]` lists the groups (Connector, withdrawn
option address) of open Task roles, Project and Phase defaults and Blueprint
drafts whose saved Connector choice has drifted, with counts per holder kind;
`--group KEY` lists one group's holders a page at a time (`--cursor`,
`--limit`). The server decides what the caller may read: a holder the caller
cannot read is neither listed nor counted, and where the caller cannot read the
Connector the group carries the drift class only. This command prints what it
is given.

`relayhall drift remap` is the bulk remap of one group (design v0.2 section 6):
`--dry-run` previews it (any identity that reads the Connector; nothing is
written) and prints the previewHash; the apply sends that hash back with
`--expect` and an Idempotency-Key and is a login-session act - an rh_
credential is refused before anything is sent. A retry with the same
`--idempotency-key` returns the first answer and writes nothing again.
"""
import argparse
import json
import uuid
from urllib.parse import quote

from relayhall_inert import inert_error

HOLDER_KINDS = (
    ('task', 'Task roles'),
    ('projectDefault', 'Project defaults'),
    ('phaseDefault', 'Phase defaults'),
    ('blueprintDraft', 'Blueprint drafts'),
)
PAGE_MAX = 200
REMAP_ACTIONS = ('replace', 'clear', 'useDefault', 'repin')
REMAP_MAX_ITEMS = 200


def register(sub):
    command = sub.add_parser('drift', help='List the affected assignments: holders whose saved Connector choice has drifted (read only)')
    verbs = command.add_subparsers(dest='drift_command')
    listing = verbs.add_parser('list', help='List the groups, or one group\'s holders (the default verb)')
    for parser, default in ((command, None), (listing, argparse.SUPPRESS)):
        # SUPPRESS on the verb: its own defaults must not overwrite what was given before it.
        extra = {} if default is None else {'default': default}
        parser.add_argument('--connector', help='Only this Connector (UUID or slug)', **extra)
        parser.add_argument('--group', help='A group key this command printed: list that group\'s holders', **extra)
        parser.add_argument('--cursor', help='The next-page cursor this command printed for the same group', **extra)
        parser.add_argument('--limit', type=int, help=f'Holders per page of a group (1-{PAGE_MAX}, default 50)', **extra)
        parser.add_argument('--json', action='store_true', help='Raw JSON envelope', **extra)
    remap = verbs.add_parser('remap', help='Remap one group in bulk: preview with --dry-run, then apply with --expect (a login session)')
    remap.add_argument('--connector', required=True, help='The Connector (UUID or slug)')
    remap.add_argument('--address', required=True, help='The group\'s address, e.g. model=old or pin:1')
    remap.add_argument('--action', required=True, choices=REMAP_ACTIONS, help='replace, clear, useDefault or repin (repin only for pin:N)')
    remap.add_argument('--value', help='replace: the declared choice to set')
    remap.add_argument('--unit', help='replace of a unit: the unit to set')
    remap.add_argument('--carry-input', action='append', dest='carry_inputs', help='replace of a unit: an input key to carry (repeat)')
    remap.add_argument('--project', help='Only holders in this Project (UUID)')
    remap.add_argument('--phase', help='Only holders in this Phase (UUID)')
    remap.add_argument('--kind', action='append', dest='kinds', choices=[k for k, _ in HOLDER_KINDS], help='Only these holder kinds (repeat)')
    remap.add_argument('--status', action='append', dest='statuses', help='Only Tasks in these open statuses (repeat)')
    remap.add_argument('--item', action='append', dest='items', help='Only this item key from the preview (repeat)')
    mode = remap.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run', action='store_true', help='Preview: nothing is written')
    mode.add_argument('--expect', help='Apply: the previewHash the dry run printed')
    remap.add_argument('--idempotency-key', help='Apply: the retry key (default: a new one, printed)')
    remap.add_argument('--json', action='store_true', help='Raw JSON envelope')


def counts_text(counts):
    counts = counts or {}
    return ', '.join(f'{label} {counts.get(kind, 0)}' for kind, label in HOLDER_KINDS)


def group_line(group):
    classes = ','.join(str(c) for c in group.get('classes') or [])
    block = 'blocks automatic runs' if group.get('blocksAutoRun') else 'notice only'
    if group.get('concealed'):
        return f'{group.get("key")}  (a Connector you cannot read)  {classes}  {block}  {counts_text(group.get("counts"))}'
    retired = f'  withdrawn in v{group.get("retiredInVersion")}' if group.get('retiredInVersion') else ''
    return (f'{group.get("key")}  {group.get("connectorName", "?")}  {group.get("address", "")}  '
            f'"{group.get("legacyLabel", "")}"{retired}  {classes}  {block}  {counts_text(group.get("counts"))}')


def item_line(item):
    holder = item.get('holder') or {}
    parts = [f'{holder.get("kind", "?"):<14} {holder.get("id", "?")}', f'"{holder.get("title", "")}"', f'role {holder.get("role", "?")}']
    parts.append(','.join(str(c) for c in item.get('classes') or []))
    if 'heldValue' in item:
        parts.append(f'held "{item.get("heldValue")}"')
    if item.get('pinnedVersion') is not None:
        parts.append(f'pinned v{item.get("pinnedVersion")}')
    parts.append(str(holder.get('href') or ''))
    return '  '.join(parts)


def remap_body(args):
    """The request body, refused before anything is sent where the server would refuse it."""
    if args.items and len(args.items) > REMAP_MAX_ITEMS:
        raise SystemExit(f'--item names at most {REMAP_MAX_ITEMS} items')
    if args.action == 'replace':
        if (args.value is None) == (args.unit is None):
            raise SystemExit('replace names --value (a choice) or --unit (a unit), not both')
    elif args.value is not None or args.unit is not None or args.carry_inputs:
        raise SystemExit(f'{args.action} takes no --value, --unit or --carry-input')
    if args.carry_inputs and args.unit is None:
        raise SystemExit('--carry-input goes with --unit')
    if args.idempotency_key is not None and args.dry_run:
        raise SystemExit('A dry run takes no --idempotency-key')
    body = {'address': args.address, 'action': args.action}
    if args.value is not None:
        body['target'] = {'value': args.value}
    elif args.unit is not None:
        body['target'] = {'unitRef': args.unit, **({'carryInputs': args.carry_inputs} if args.carry_inputs else {})}
    filters = {}
    if args.project:
        filters['projectId'] = args.project
    if args.phase:
        filters['phaseId'] = args.phase
    if args.kinds:
        filters['holderKinds'] = args.kinds
    if args.statuses:
        filters['statuses'] = args.statuses
    if filters:
        body['filters'] = filters
    if args.items:
        body['items'] = args.items
    return body


def remap_item_line(item):
    holder = item.get('holder') or {}
    parts = [f'{holder.get("kind", "?"):<14} {holder.get("id", "?")}', f'role {holder.get("role", "?")}', str(item.get('eligibility', '?'))]
    if item.get('reason'):
        parts.append(f'reason {item.get("reason")}')

    def said(side):
        if not isinstance(side, dict):
            return '?'
        name = side.get('field', '?') + (f'.{side["key"]}' if side.get('key') else '')
        return f'{name}={side["value"]}' if 'value' in side and side['value'] is not None else name
    if item.get('after') is not None:
        parts.append(f'{said(item.get("before"))} -> {said(item.get("after"))}')
    cleared = item.get('cleared') or []
    if cleared:
        parts.append('clears ' + ','.join(f'{c.get("role", "?")}.{c.get("field", "?")}' + (f'.{c["key"]}' if c.get('key') else '') for c in cleared))
    stale = item.get('staleRequests') or []
    if stale:
        parts.append(f'{len(stale)} pending request(s) go stale')
    return '  '.join(parts)


def print_remap(result, as_json):
    if as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return
    counts = result.get('counts') or {}
    head = 'Remap preview' if result.get('dryRun') else f'Remap applied (batch {result.get("batchId")})'
    print(f'{head}: {result.get("address")} {result.get("action")} at v{result.get("currentVersion")}; '
          f'{counts.get("actionable", 0)} to write, {counts.get("alreadyAtTarget", 0)} already there, {counts.get("ineligible", 0)} not eligible.')
    for item in result.get('items') or []:
        print('  ' + remap_item_line(item))
    print(f'previewHash {result.get("previewHash")}')


def run_remap(args, request, transport_for):
    body = remap_body(args)
    route = f'/services/{quote(args.connector, safe="")}/drift/remap'
    if args.dry_run:
        result = request('POST', route + '?dryRun=true', body)
        if not isinstance(result, dict) or result.get('success') is False:
            raise SystemExit('The remap could not be previewed.')
        print_remap(result, getattr(args, 'json', False))
        return result
    if transport_for is None:
        raise SystemExit('Applying a remap needs a login session: run `relayhall login --account <handle>`.')
    # A login-session act: an rh_ credential is refused here, before anything is sent.
    transport = transport_for(True)
    key = args.idempotency_key or f'remap-{uuid.uuid4()}'
    status, text = transport.call('POST', route, {**body, 'expectedPreviewHash': args.expect}, extra_headers={'Idempotency-Key': key})
    try:
        result = json.loads(text) if text else {}
    except ValueError:
        result = {}
    if status != 200 or not isinstance(result, dict):
        code = result.get('code') if isinstance(result, dict) else None
        message = result.get('message') if isinstance(result, dict) else None
        hint = ''
        if code == 'REMAP_PREVIEW_STALE':
            hint = ' Nothing was written; preview again with --dry-run.'
        # Server-written text is printed inert (card 4d822b40): no control characters, one line.
        said = ' '.join(inert_error(str(v)) for v in (code, message) if v)
        raise SystemExit(f'The remap was refused: HTTP {int(status)} {said}.{hint}')
    print_remap(result, getattr(args, 'json', False))
    if not getattr(args, 'json', False):
        print(f'Idempotency-Key {key} (a retry with it returns this answer and writes nothing again)')
    return result


def run(args, request, transport_for=None):
    if getattr(args, 'drift_command', None) == 'remap':
        return run_remap(args, request, transport_for)
    if getattr(args, 'drift_command', None) not in (None, 'list'):
        raise SystemExit('Use relayhall drift [list] or relayhall drift remap')
    group = getattr(args, 'group', None)
    cursor = getattr(args, 'cursor', None)
    limit = getattr(args, 'limit', None)
    if limit is not None and not 1 <= limit <= PAGE_MAX:
        raise SystemExit(f'--limit must be from 1 to {PAGE_MAX}')
    if group is None and (cursor is not None or limit is not None):
        raise SystemExit('--cursor and --limit page the holders of one group: give --group as well')
    connector = getattr(args, 'connector', None)
    route = f'/services/{quote(connector, safe="")}/drift' if connector else '/drift'
    params = []
    if group is not None:
        params.append('group=' + quote(group, safe=''))
    if cursor is not None:
        params.append('cursor=' + quote(cursor, safe=''))
    if limit is not None:
        params.append(f'limit={limit}')
    if params:
        route += '?' + '&'.join(params)
    result = request('GET', route)
    if not isinstance(result, dict) or result.get('success') is False:
        raise SystemExit('The affected assignments could not be read.')
    if getattr(args, 'json', False):
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result
    if group is not None:
        print('Group ' + group_line(result.get('group') or {}))
        items = result.get('items') or []
        if not items:
            print('No holders on this page.')
        for item in items:
            print('  ' + item_line(item))
        if result.get('hasMore'):
            print(f'More: relayhall drift --group {group} --cursor {result.get("nextCursor")}')
        return result
    groups = result.get('groups') or []
    holders = (result.get('counts') or {}).get('holders') or {}
    if not groups:
        print('No affected assignments you can read.')
        return result
    print(f'Affected assignments: {len(groups)} group(s); {counts_text(holders)}.')
    for g in groups:
        print('  ' + group_line(g))
    if result.get('capped'):
        print('The scan was capped: some open Tasks were not judged.')
    return result
