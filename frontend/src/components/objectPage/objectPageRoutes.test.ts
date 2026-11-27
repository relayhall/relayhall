/**
 * The route-transition key, generalised to every object page (design SK-S1,
 * section 3.1 rule 2 and 9.1): moving between the sections of ONE object keeps
 * the page and its data mounted, and every other address is its own key.
 */
import { describe, expect, test } from 'vitest';
import * as projectRoutes from '../../utils/projectRoutes';
import { OBJECT_PAGE_CONCEALED_STATUSES, OBJECT_PAGE_PREFIXES, routeTransitionKey } from './objectPageRoutes';

const PROJECT_ID = '3b0c7a52-6f0e-4d4e-9a51-0d2f6c1e8a77';
const SKILL_ID = '0f6a3a8e-2b8c-4c43-a3a4-9b1f7d5e2c10';
const OTHER_SKILL_ID = '5d2e9c71-8a4b-4f0e-b6c3-1e7a2d9f4b88';

// The Skill page's addresses (design section 3.1), spelled here because their
// builder arrives with the Skill page itself.
const SKILL_ADDRESSES = (id: string) => [
  `/skills/${id}`,
  `/skills/${id}/versions`,
  `/skills/${id}/versions/3`,
  `/skills/${id}/draft`,
  `/skills/${id}/access`,
];

describe('the object page prefixes', () => {
  test('are exactly the Project and Skill pages (Q-B A)', () => {
    expect([...OBJECT_PAGE_PREFIXES]).toEqual(['projects', 'skills']);
  });

  test('conceal 400, 403 and 404 as not found, and the Project table says the same', () => {
    expect([...OBJECT_PAGE_CONCEALED_STATUSES]).toEqual([400, 403, 404]);
    expect([...projectRoutes.CONCEALED_STATUSES]).toEqual([...OBJECT_PAGE_CONCEALED_STATUSES]);
  });
});

describe('routeTransitionKey', () => {
  test('every section of one Project shares one key', () => {
    const keys = projectRoutes.PROJECT_SECTIONS.map(section => routeTransitionKey(projectRoutes.projectPath(PROJECT_ID, section.key)));
    keys.push(routeTransitionKey(projectRoutes.phasePath(PROJECT_ID, 'ph-1')));
    expect(new Set(keys)).toEqual(new Set([`/projects/${PROJECT_ID}`]));
  });

  test('every section and Version of one Skill shares one key', () => {
    const keys = SKILL_ADDRESSES(SKILL_ID).map(routeTransitionKey);
    expect(new Set(keys)).toEqual(new Set([`/skills/${SKILL_ID}`]));
  });

  test('another Skill, a Project with the same id and the create page are other keys', () => {
    const skill = routeTransitionKey(`/skills/${SKILL_ID}/versions`);
    expect(routeTransitionKey(`/skills/${OTHER_SKILL_ID}/versions`)).not.toBe(skill);
    expect(routeTransitionKey(`/projects/${SKILL_ID}`)).not.toBe(skill);
    expect(routeTransitionKey('/skills/new')).toBe('/skills/new');
    expect(routeTransitionKey('/skills/new')).not.toBe(skill);
  });

  test('an address that is not an object page is its own key', () => {
    expect(routeTransitionKey('/skills')).toBe('/skills');
    expect(routeTransitionKey('/projects')).toBe('/projects');
    expect(routeTransitionKey('/tasks/abc')).toBe('/tasks/abc');
    expect(routeTransitionKey('/reports/abc/x')).toBe('/reports/abc/x');
    expect(routeTransitionKey('/skillsets/abc')).toBe('/skillsets/abc');
  });

  test('the Project route table re-exports the one function, so its importers keep working', () => {
    expect(projectRoutes.routeTransitionKey).toBe(routeTransitionKey);
  });
});
