"""Access inspection and Permission Map CLI verbs; the server owns all decisions and paging."""
import json
from urllib.parse import urlencode

def register(sub):
    command = sub.add_parser('access', help='Inspect your current authority and Permission Map')
    verbs = command.add_subparsers(dest='access_command')
    preview = verbs.add_parser('preview', help='Show bounded live object permissions and their sources')
    preview.add_argument('--resource-type', choices=['task','phase','project','report','skill','personality','service'], default='task')
    preview.add_argument('--limit', type=int, choices=range(1, 51), default=20)
    preview.add_argument('--after', help='Exact UUID nextCursor returned by the previous page')

    map_cmd = verbs.add_parser('map', help='Expand 1-hop active-only Permission Map neighbours')
    map_cmd.add_argument('node', help='Typed seed <kind>:<id>')
    map_cmd.add_argument('--edges', help='Optional comma-separated edge kinds')
    map_cmd.add_argument('--cursor', help='Pagination cursor')
    map_cmd.add_argument('--limit', type=int, choices=range(1, 25), default=24)
    map_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    why_cmd = verbs.add_parser('why', help='Explain why a principal can reach an object')
    why_cmd.add_argument('--principal', required=True, help='Principal UUID')
    why_cmd.add_argument('--object', required=True, help='Target object <type>:<uuid>')
    why_cmd.add_argument('--action', help='Optional authorization action')
    why_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    sim_cmd = verbs.add_parser('simulate', help='Simulate joining a Group (requires root login session)')
    sim_cmd.add_argument('--group', required=True, help='Group UUID')
    sim_cmd.add_argument('--tier', choices=['use', 'edit'], default='use')
    sim_cmd.add_argument('--candidate', help='Optional Account UUID (omit for blank standard template)')
    sim_cmd.add_argument('--object', help='Optional target <type>:<uuid>')
    sim_cmd.add_argument('--cursor', help='Pagination cursor')
    sim_cmd.add_argument('--limit', type=int, choices=range(1, 25), default=24)
    sim_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    # E325 section 9.3 (T2 S6): `relayhall access request …`, the session door.
    from relayhall_session import register_access_request
    register_access_request(verbs)
    from relayhall_object_access import register_access_verbs
    register_access_verbs(verbs)

def run(args, request):
    if args.access_command in ('targets', 'show'):
        from relayhall_object_access import run_access_verb
        return run_access_verb(args, request)
    if args.access_command == 'map':
        query = {'node': args.node, 'limit': args.limit}
        if getattr(args, 'edges', None):
            query['edges'] = args.edges
        if getattr(args, 'cursor', None):
            query['cursor'] = args.cursor
        result = request('GET', '/access-map/neighbours?' + urlencode(query))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result
    if args.access_command == 'why':
        query = {'principal': args.principal, 'object': args.object}
        if getattr(args, 'action', None):
            query['action'] = args.action
        result = request('GET', '/access-map/why?' + urlencode(query))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result
    if args.access_command == 'simulate':
        query = {'groupId': args.group, 'tier': args.tier, 'limit': args.limit}
        if getattr(args, 'candidate', None):
            query['candidateId'] = args.candidate
        if getattr(args, 'object', None):
            query['object'] = args.object
        if getattr(args, 'cursor', None):
            query['cursor'] = args.cursor
        result = request('GET', '/access-map/simulate?' + urlencode(query))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result
    if args.access_command != 'preview':
        raise SystemExit('Use relayhall access preview|map|why|simulate|targets|show|request')
    query = {'resourceType': args.resource_type, 'limit': args.limit}
    if args.after:
        query['after'] = args.after
    result = request('GET', '/principals/me/effective-access?' + urlencode(query))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result
