"""Access inspection and Permission Map CLI verbs; the server owns all decisions and paging."""
import json
import sys
from urllib.parse import urlencode
from relayhall_inert import inert_error

def register(sub):
    command = sub.add_parser('access', help='Inspect your current authority and Permission Map')
    verbs = command.add_subparsers(dest='access_command')
    preview = verbs.add_parser('preview', help='Show bounded live object permissions and their sources')
    preview.add_argument('--resource-type', choices=['task','phase','project','report','skill','personality','service'], default='task')
    preview.add_argument('--limit', type=int, choices=range(1, 51), default=20)
    preview.add_argument('--after', help='Exact UUID nextCursor returned by the previous page')

    search_cmd = verbs.add_parser('search', help='Search non-principal Permission Map seed nodes by name')
    search_cmd.add_argument('q', help='Search substring (2 to 100 characters)')
    search_cmd.add_argument('--kinds', help='Optional comma-separated node kinds')
    search_cmd.add_argument('--limit', type=int, choices=range(1, 25), default=20)
    search_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    cats_cmd = verbs.add_parser('categories', help='List admitted Permission Map categories and counts for a node')
    cats_cmd.add_argument('node', help='Typed seed <kind>:<id>')
    cats_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    map_cmd = verbs.add_parser('map', help='Expand 1-hop active-only Permission Map neighbours')
    map_cmd.add_argument('node', help='Typed seed <kind>:<id>')
    map_cmd.add_argument('--edges', help='Optional comma-separated edge kinds')
    map_cmd.add_argument('--category', help='Load one category (e.g. reports, skills, owns, contains, grants)')
    map_cmd.add_argument('--cursor', help='Pagination cursor')
    map_cmd.add_argument('--limit', type=int, choices=range(1, 101), default=24)
    map_cmd.add_argument('--all', action='store_true', dest='fetch_all', help='Page through all admitted edges in this category')
    map_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    why_cmd = verbs.add_parser('why', help='Explain why a principal can reach an object')
    why_cmd.add_argument('--principal', required=True, help='Principal UUID')
    why_cmd.add_argument('--object', required=True, help='Target object <type>:<uuid>')
    why_cmd.add_argument('--action', help='Optional authorization action')
    why_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    req_cmd = verbs.add_parser('requirements', help='See what it would take for a principal to perform an action on an object')
    req_cmd.add_argument('--principal', required=True, help='Principal UUID, "you", or <kind>:<uuid>')
    req_cmd.add_argument('--object', required=True, help='Target object <type>:<uuid> or tool-area:<area>')
    req_cmd.add_argument('--action', help='Optional authorization action')
    req_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    path_cmd = verbs.add_parser('path', help='Find complete visible paths between two Permission Map elements')
    path_cmd.add_argument('from_node', metavar='from', help='Start element <kind>:<id>')
    path_cmd.add_argument('to_node', metavar='to', help='End element <kind>:<id>')
    path_cmd.add_argument('--mode', choices=['access', 'relation'], default='relation', help='Traversal mode')
    path_cmd.add_argument('--action', help='Optional authorization action for access mode')
    path_cmd.add_argument('--limit', type=int, choices=range(1, 6), default=3, help='Maximum paths to return (1-5)')
    path_cmd.add_argument('--json', action='store_true', help='Print raw JSON')

    sim_cmd = verbs.add_parser('simulate', help='Simulate adding someone to a Group, object/Project, Phase, grant, or tool area')
    sim_cmd.add_argument('--group', help='Group UUID (legacy /access-map/simulate path unless --summary/--type is set)')
    sim_cmd.add_argument('--add', help='Candidate Account UUID (alias for --candidate)')
    sim_cmd.add_argument('--to', help='Target <group:<id>|project:<id>|task:<id>|report:<id>|skill:<id>|blueprint:<id>|phase:<id>|tool-area:<a>>')
    sim_cmd.add_argument('--role', choices=['user', 'manager', 'admin'], help='Role for objectRole / phaseRole simulation')
    sim_cmd.add_argument('--verb', choices=['read', 'write', 'use', 'invoke', 'admin'], help='Verb for grant simulation')
    sim_cmd.add_argument('--resource-type', help='Resource type for grant simulation')
    sim_cmd.add_argument('--resource-id', help='Optional Resource UUID for grant simulation')
    sim_cmd.add_argument('--tier', choices=['use', 'edit'], default='use')
    sim_cmd.add_argument('--candidate', help='Optional Account UUID (omit for blank standard template)')
    sim_cmd.add_argument('--object', help='Optional target <type>:<uuid>')
    sim_cmd.add_argument('--type', dest='item_type', help='Load gained/reachable item list of this type (login session only)')
    sim_cmd.add_argument('--cursor', help='Pagination cursor')
    sim_cmd.add_argument('--limit', type=int, choices=range(1, 101), default=24)
    sim_cmd.add_argument('--all', action='store_true', dest='fetch_all', help='Page through all admitted simulation items')
    sim_cmd.add_argument('--summary', action='store_true', help='Query /access-map/simulate/summary explicitly')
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
    if args.access_command == 'search':
        query = {'q': args.q, 'limit': args.limit}
        if getattr(args, 'kinds', None):
            query['kinds'] = args.kinds
        result = request('GET', '/access-map/search?' + urlencode(query))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result
    if args.access_command == 'categories':
        result = request('GET', '/access-map/categories?' + urlencode({'node': args.node}))
        if getattr(args, 'json', False):
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            cats = result.get('categories', []) if isinstance(result, dict) else []
            for c in cats:
                suffix = '+' if c.get('truncatedCount') else ''
                print(f"{c.get('category')}: {c.get('count')}{suffix} ({c.get('label')})")
        return result
    if args.access_command == 'map':
        category_aliases = {
            'reports': 'report-of',
            'skills': 'skill-attached',
            'grants': 'holds-grant',
            'warrants': 'minted-under',
            'roles': 'object-role',
            'profiles': 'profile-assignee',
            'members': 'member-of',
            'groups': 'member-of',
            'stewards': 'steward-of',
            'tasks': 'contains',
            'phases': 'contains',
            'projects': 'contains',
            'owns': 'owns',
        }
        edges_param = getattr(args, 'edges', None)
        cat_param = getattr(args, 'category', None)
        if edges_param and cat_param:
            raise SystemExit('Specify either --edges or --category, not both')
        if cat_param:
            norm = cat_param.strip().lower()
            edges_param = category_aliases.get(norm, norm)
        query = {'node': args.node, 'limit': args.limit}
        if edges_param:
            query['edges'] = edges_param
        if getattr(args, 'cursor', None):
            query['cursor'] = args.cursor
        if getattr(args, 'fetch_all', False):
            all_edges = []
            seen_edge_ids = set()
            nodes_by_id = {}
            pages = 0
            last_res = None
            cur = query.get('cursor')
            while True:
                q = dict(query)
                if cur:
                    q['cursor'] = cur
                elif 'cursor' in q:
                    del q['cursor']
                res = request('GET', '/access-map/neighbours?' + urlencode(q))
                last_res = res
                pages += 1
                for n in res.get('nodes', []):
                    nid = n.get('id')
                    if nid and nid not in nodes_by_id:
                        nodes_by_id[nid] = n
                for e in res.get('edges', []):
                    eid = e.get('id')
                    if eid and eid not in seen_edge_ids:
                        seen_edge_ids.add(eid)
                        all_edges.append(e)
                if not getattr(args, 'json', False):
                    print(f"Loaded {len(all_edges)} edges (page {pages})...", file=sys.stderr)
                cur = res.get('nextCursor')
                if not cur:
                    break
            combined = {
                'success': True,
                'node': (last_res or {}).get('node'),
                'nodes': list(nodes_by_id.values()),
                'edges': all_edges,
                'nextCursor': None,
                'pages': pages,
                'projection': (last_res or {}).get('projection'),
                'evaluatedAt': (last_res or {}).get('evaluatedAt'),
                'semantics': (last_res or {}).get('semantics'),
            }
            print(json.dumps(combined, ensure_ascii=False, indent=2))
            return combined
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
    if args.access_command == 'requirements':
        query = [('principal', args.principal), ('object', args.object)]
        if getattr(args, 'action', None):
            query.append(('action', args.action))
        result = request('GET', '/access-map/requirements?' + urlencode(query))
        if getattr(args, 'json', False):
            print(json.dumps(result, indent=2))
            return result
        print(result.get('summary') or '')
        for i, opt in enumerate(result.get('options', []), 1):
            print(f"  {i}. {opt.get('label')} [{opt.get('statusLabel')}] (affects {opt.get('affectedCount')} visible item(s))")
            if opt.get('requestChangePath'):
                print(f"     Request change: {opt.get('requestChangePath')}")
        return result
    if args.access_command == 'path':
        query = {'from': args.from_node, 'to': args.to_node, 'mode': getattr(args, 'mode', 'relation')}
        if getattr(args, 'action', None):
            query['action'] = args.action
        if getattr(args, 'limit', None) is not None:
            query['limit'] = args.limit
        result = request('GET', '/access-map/path?' + urlencode(query))
        if getattr(args, 'json', False):
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            paths = result.get('paths', []) if isinstance(result, dict) else []
            if not paths:
                print(result.get('message') or 'No connection you can see')
            else:
                for idx, item in enumerate(paths, start=1):
                    chain = ' -> '.join(n.get('label') or n.get('id', '?') for n in item.get('nodes', []))
                    print(f"Path {idx} of {len(paths)}: {chain}")
        return result
    if args.access_command == 'simulate':
        def _exec_sim(path):
            if callable(request):
                return request('GET', path)
            status, text = request.call('GET', path)
            try:
                parsed = json.loads(text) if text else {}
            except ValueError:
                parsed = {'success': False, 'error': text}
            if status >= 400:
                if isinstance(parsed, dict) and parsed.get('code'):
                    print(
                        f"❌ API error: {inert_error(parsed.get('error') or parsed.get('message') or text)} [{inert_error(parsed.get('code'))}]",
                        file=sys.stderr,
                    )
                elif isinstance(parsed, dict):
                    print(f"❌ API error: {inert_error(parsed.get('error') or parsed.get('message') or text)}", file=sys.stderr)
                else:
                    print(f"❌ API error: {inert_error(text)}", file=sys.stderr)
                sys.exit(1)
            return parsed

        cand = getattr(args, 'add', None) or getattr(args, 'candidate', None)
        to_val = getattr(args, 'to', None)
        item_type = getattr(args, 'item_type', None)
        res_type = getattr(args, 'resource_type', None)
        use_v2 = bool(to_val or item_type or res_type or getattr(args, 'summary', False))

        if not use_v2:
            if not getattr(args, 'group', None):
                raise SystemExit('Specify --to <kind>:<id> (or --group <uuid>)')
            query = {'groupId': args.group, 'tier': args.tier, 'limit': min(args.limit, 24)}
            if cand:
                query['candidateId'] = cand
            if getattr(args, 'object', None):
                query['object'] = args.object
            if getattr(args, 'cursor', None):
                query['cursor'] = args.cursor
            result = _exec_sim('/access-map/simulate?' + urlencode(query))
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return result

        v2q = {}
        if cand:
            v2q['candidateId'] = cand
        if res_type:
            v2q['changeKind'] = 'grant'
            v2q['resourceType'] = res_type
            if getattr(args, 'resource_id', None):
                v2q['resourceId'] = args.resource_id
            if getattr(args, 'verb', None):
                v2q['verb'] = args.verb
            if getattr(args, 'group', None):
                v2q['groupId'] = args.group
                v2q['granteeType'] = 'group'
        elif to_val:
            if ':' not in to_val:
                raise SystemExit('--to must look like group:<id>, project:<id>, phase:<id>, tool-area:<area>, etc.')
            kind, target = to_val.split(':', 1)
            if kind == 'group':
                v2q['changeKind'] = 'membership'
                v2q['groupId'] = target
                v2q['tier'] = args.tier
            elif kind == 'tool-area':
                v2q['changeKind'] = 'toolAudience'
                v2q['area'] = target
            elif kind == 'phase':
                v2q['changeKind'] = 'phaseRole'
                v2q['phaseId'] = target
                if getattr(args, 'role', None):
                    v2q['role'] = args.role
            else:
                v2q['changeKind'] = 'objectRole'
                v2q['object'] = to_val
                if getattr(args, 'role', None):
                    v2q['role'] = args.role
        elif getattr(args, 'group', None):
            v2q['changeKind'] = 'membership'
            v2q['groupId'] = args.group
            v2q['tier'] = args.tier

        if item_type:
            v2q['type'] = item_type
            v2q['limit'] = args.limit
            if getattr(args, 'cursor', None):
                v2q['cursor'] = args.cursor
            if getattr(args, 'fetch_all', False):
                all_items = []
                cur = v2q.get('cursor')
                last = None
                while True:
                    page_q = dict(v2q)
                    if cur:
                        page_q['cursor'] = cur
                    elif 'cursor' in page_q:
                        del page_q['cursor']
                    res = _exec_sim('/access-map/simulate/items?' + urlencode(page_q))
                    last = res
                    all_items.extend(res.get('items', []))
                    cur = res.get('nextCursor')
                    if not cur:
                        break
                combined = {
                    'success': True,
                    'change': (last or {}).get('change'),
                    'mode': (last or {}).get('mode'),
                    'canApply': (last or {}).get('canApply'),
                    'type': item_type,
                    'items': all_items,
                    'nextCursor': None,
                    'semantics': (last or {}).get('semantics'),
                    'evaluatedAt': (last or {}).get('evaluatedAt'),
                }
                print(json.dumps(combined, ensure_ascii=False, indent=2))
                return combined
            result = _exec_sim('/access-map/simulate/items?' + urlencode(v2q))
        else:
            result = _exec_sim('/access-map/simulate/summary?' + urlencode(v2q))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result
    if args.access_command != 'preview':
        raise SystemExit('Use relayhall access preview|categories|search|map|why|path|simulate|targets|show|request')
    query = {'resourceType': args.resource_type, 'limit': args.limit}
    if args.after:
        query['after'] = args.after
    result = request('GET', '/principals/me/effective-access?' + urlencode(query))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result
