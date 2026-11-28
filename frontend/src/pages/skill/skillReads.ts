import { useCallback, useEffect, useRef, useState } from 'react';
import type { Skill, SkillVersion } from '../../types/skill';
import { authenticatedFetch } from '../../utils/auth';
import type { SkillContentAnswer } from '../../components/skills/skillPermissions';

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/** `/skills/<encoded id>` on the API, from the id the server returned. */
export const skillApiPath = (skill: Pick<Skill, 'id'>) => `${API_BASE_URL}/skills/${encodeURIComponent(skill.id)}`;

/** `/skills/<encoded id>/versions/<n>` on the API, from the server-returned id and number. */
export const skillVersionApiPath = (skill: Pick<Skill, 'id'>, versionNumber: number) =>
  `${skillApiPath(skill)}/versions/${encodeURIComponent(String(versionNumber))}`;

/** The Skill from a `GET /skills/:id` answer, or null when it holds none. */
export const parseSkill = (data: unknown): Skill | null => {
  const body = data as { success?: boolean; skill?: Skill } | null;
  return body?.success && body.skill ? body.skill : null;
};

/**
 * One Version's content (`GET …/versions/:n/content`), read again whenever
 * the Skill, the number or `refreshKey` changes. A generation counter drops
 * a late answer. `versionNumber` null reads nothing (the answer stays failed
 * with status 0, so no content is ever drawn for it).
 */
export function useSkillContent(skill: Pick<Skill, 'id'>, versionNumber: number | null, refreshKey: number) {
  const [answer, setAnswer] = useState<SkillContentAnswer>({ kind: 'loading' });
  const generation = useRef(0);
  const skillId = skill.id;
  const read = useCallback(async () => {
    const current = ++generation.current;
    if (versionNumber === null) { setAnswer({ kind: 'failed', status: 0, message: '' }); return; }
    setAnswer({ kind: 'loading' });
    try {
      const response = await authenticatedFetch(`${skillVersionApiPath({ id: skillId }, versionNumber)}/content`);
      const data = await response.json().catch(() => null);
      if (current !== generation.current) return;
      if (response.ok && data?.success && data.version) {
        setAnswer({ kind: 'ready', version: data.version as SkillVersion });
      } else {
        setAnswer({ kind: 'failed', status: response.status, message: data?.error || 'The content could not be read.' });
      }
    } catch {
      if (current !== generation.current) return;
      setAnswer({ kind: 'failed', status: 0, message: 'The content could not be read. Check your connection and try again.' });
    }
  }, [skillId, versionNumber]);
  useEffect(() => { void read(); }, [read, refreshKey]);
  return { answer, retry: read };
}
