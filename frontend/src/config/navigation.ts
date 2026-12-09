import { 
  Home, 
  ListTodo,
  FolderKanban,
  Activity,
  BarChart3,
  Wrench,
  GraduationCap,
  Inbox,
  Briefcase,
  ClipboardList,
  Bot,
  BookOpen,
  UsersRound,
  GitFork,
  LucideIcon
} from 'lucide-react';
import { MEMBER_ONLY, type MyLenses } from '../types/lenses';

/**
 * Navigation configuration - Single source of truth for all navigation items.
 * Used by Sidebar and Dashboard HeroCard quick actions.
 */

/**
 * Sidebar menu group identifiers.
 *
 * Card 94e78d19 (slice ADM-S4; design "One Administration area" v3, ratified
 * E988, sections 3.1 and 9): the `administration` group is gone. The
 * administrator pages live in the Administration area, reached by ONE
 * Administration link above Settings at the foot of the rail, which the
 * Sidebar offers by the area's own rule (`adminAreaVisible`).
 */
export type NavGroup = 'main' | 'workspace';

/**
 * Which lens OFFERS an entry (RH-LENSES-d, card 4e159741; design 96f0bd3d
 * s8.4). `member` is every signed-in person; `manager` (LENSES-c c1-B, card
 * b5c83682; design delta C.8) is a holder of a live owner or manager role in a
 * Group, as `GET /principals/me/lenses` decides it. A lens decides only whether
 * the entry is RENDERED: every page behind it keeps its own server ceiling.
 *
 * Slice ADM-S4: the admin lens no longer offers sidebar entries. Its group
 * gave way to the Administration link, whose rule is the board's own answers
 * (design 5.1 rules 3, 4 and 6); the lens API stays and is still read inside
 * Directory and Groups.
 */
export type NavLens = 'member' | 'manager';

export interface NavItem {
  /** Unique identifier for the nav item */
  id: string;
  /** Route path (e.g., '/tasks') */
  path: string;
  /** Display label in sidebar */
  label: string;
  /** Optional alternate label for dashboard quick actions */
  heroLabel?: string;
  /** Lucide icon component */
  icon: LucideIcon;
  /** Whether to show in sidebar navigation */
  showInSidebar: boolean;
  /** Whether to show in dashboard hero quick actions */
  showInHero: boolean;
  /** Sort order (lower = first) */
  order: number;
  /** Sidebar group — 'main' (always visible) or 'workspace' (collapsible) */
  group: NavGroup;
  /** The lens that offers it; absent means `member`. */
  lens?: NavLens;
  /** Permission scope required to render in sidebar (`root` always admits). */
  requiredScope?: string;
}

/** Group metadata for rendering collapsible sections */
export interface NavGroupMeta {
  id: NavGroup;
  label: string;
  icon: LucideIcon;
  /** Whether the group is collapsible */
  collapsible: boolean;
  /** Default collapsed state */
  defaultCollapsed: boolean;
  order: number;
}

export const navGroups: NavGroupMeta[] = [
  { id: 'main', label: 'Main', icon: Home, collapsible: false, defaultCollapsed: false, order: 0 },
  // Vocabulary `b94dd86e` §7 retires the capitalised group label `Workspace`
  // because it collides with the `workspace` Resource kind, and names this
  // line as the only site in the tree. The group id is never rendered, so it
  // keeps its value and the stored collapse state with it — only the label a
  // person reads changes. `More` is a placeholder chosen to be accurate about
  // a group holding Skills, Tools, Personalities, Audit log and Stats (a
  // capability word would be false about the last two); the owner can replace
  // this one string without touching anything else.
  { id: 'workspace', label: 'More', icon: Briefcase, collapsible: true, defaultCollapsed: false, order: 1 },
];

/**
 * All navigation items in the application.
 * Add new pages here and they'll automatically appear in both sidebar and hero.
 */
export const navigationItems: NavItem[] = [
  { id: 'knowledge', path: '/knowledge', label: 'Knowledge', icon: BookOpen, showInSidebar: true, showInHero: false, order: 5, group: 'main' },
  // === Main group (always visible, not collapsible) ===
  {
    id: 'dashboard',
    path: '/',
    label: 'Dashboard',
    icon: Home,
    showInSidebar: true,
    showInHero: false,
    order: 0,
    group: 'main',
  },
  // Owner ruling E453: the Action Center, directly under Dashboard. It holds
  // Notifications (Needs your action), the Timeline, Approvals, My requests
  // and Agent sessions, which left the menu for its tab (`/sessions` is an
  // alias of that tab).
  {
    id: 'action-center',
    path: '/action-center',
    label: 'Action Center',
    icon: Inbox,
    showInSidebar: true,
    showInHero: true,
    order: 1,
    group: 'main',
  },
  {
    id: 'tasks',
    path: '/tasks',
    label: 'Tasks',
    heroLabel: 'Tasks',
    icon: ListTodo,
    showInSidebar: true,
    showInHero: true,
    order: 2,
    group: 'main',
  },
  {
    id: 'projects',
    path: '/projects',
    label: 'Projects',
    icon: FolderKanban,
    showInSidebar: true,
    showInHero: true,
    order: 3,
    group: 'main',
  },
  {
    id: 'reports',
    path: '/reports',
    label: 'Reports',
    icon: ClipboardList,
    showInSidebar: true,
    showInHero: true,
    order: 4,
    group: 'main',
  },
  // LENSES-c c1-B (card b5c83682; design delta C.8, v7 s8.4 "My team"): the
  // manager lens's one section - each Group the person live-stewards, its
  // members, its roles and its team grants, and, for an owner, appointing and
  // removing managers with a step-up. Every request it makes keeps its route.
  {
    id: 'team', path: '/team', label: 'My team', icon: UsersRound,
    showInSidebar: true, showInHero: false, order: 6, group: 'main', lens: 'manager',
  },
  {
    id: 'access-map',
    path: '/access-map',
    label: 'Access map',
    icon: GitFork,
    showInSidebar: true,
    showInHero: false,
    order: 12,
    group: 'workspace',
    requiredScope: 'principals:read',
  },
  // === Workspace group (collapsible) ===
  {
    id: 'skills',
    path: '/skills',
    label: 'Skills',
    icon: GraduationCap,
    showInSidebar: true,
    showInHero: true,
    order: 10,
    group: 'workspace',
  },
  {
    id: 'blueprints',
    path: '/blueprints',
    label: 'Blueprints',
    icon: BookOpen,
    showInSidebar: true,
    showInHero: true,
    order: 10,
    group: 'workspace',
  },
  {
    id: 'tools',
    path: '/tools',
    label: 'Tools',
    icon: Wrench,
    showInSidebar: true,
    showInHero: true,
    // Same order as Skills: the stable sort keeps array position, slotting
    // Tools directly after Skills without renumbering later entries.
    order: 10,
    group: 'workspace',
  },
  {
    id: 'personalities',
    path: '/personalities',
    label: 'Personalities',
    heroLabel: 'Personalities',
    icon: Bot,
    showInSidebar: true,
    showInHero: true,
    order: 11,
    group: 'workspace',
  },
  {
    id: 'audit',
    path: '/audit',
    label: 'Audit log',
    icon: Activity,
    showInSidebar: true,
    showInHero: true,
    order: 10,
    group: 'workspace',
  },
  {
    id: 'stats',
    path: '/stats',
    label: 'Stats',
    icon: BarChart3,
    showInSidebar: true,
    showInHero: true,
    order: 10,
    group: 'workspace',
  },
];

/**
 * Who the sidebar's sections are drawn for: the server's lens answer. The
 * default is a member, which is the narrowest navigation there is.
 */
export interface NavAudience {
  lenses: MyLenses;
  scopes?: readonly string[] | null;
}

export const MEMBER_AUDIENCE: NavAudience = {
  lenses: MEMBER_ONLY,
};

/**
 * Is this entry OFFERED to this audience? A `manager` entry needs the manager
 * lens in the server's answer; every other entry is a member's.
 */
export function navItemOffered(item: NavItem, audience: NavAudience = MEMBER_AUDIENCE): boolean {
  if (item.lens === 'manager' && !audience.lenses.lenses.includes('manager')) return false;
  if (item.requiredScope) {
    const scopes = Array.isArray(audience.scopes) ? audience.scopes : [];
    if (!scopes.includes(item.requiredScope) && !scopes.includes('root')) return false;
  }
  return true;
}

/**
 * Get navigation items for sidebar (filtered and sorted)
 */
export const getSidebarNavItems = (audience: NavAudience = MEMBER_AUDIENCE): NavItem[] => {
  return navigationItems
    .filter(item => item.showInSidebar && navItemOffered(item, audience))
    .sort((a, b) => a.order - b.order);
};

/**
 * Get sidebar items grouped by their NavGroup
 */
export const getSidebarGroups = (audience: NavAudience = MEMBER_AUDIENCE): { group: NavGroupMeta; items: NavItem[] }[] => {
  const sidebarItems = getSidebarNavItems(audience);
  return navGroups
    .sort((a, b) => a.order - b.order)
    .map(group => ({
      group,
      items: sidebarItems.filter(item => item.group === group.id),
    }))
    .filter(g => g.items.length > 0);
};

/**
 * Get navigation items for hero quick actions (filtered and sorted)
 */
export const getHeroNavItems = (): NavItem[] => {
  return navigationItems
    .filter(item => item.showInHero && (item.lens ?? 'member') === 'member')
    .sort((a, b) => a.order - b.order);
};

/**
 * Get display label for a nav item (uses heroLabel if available and in hero context)
 */
export const getNavLabel = (item: NavItem, context: 'sidebar' | 'hero' = 'sidebar'): string => {
  if (context === 'hero' && item.heroLabel) {
    return item.heroLabel;
  }
  return item.label;
};
