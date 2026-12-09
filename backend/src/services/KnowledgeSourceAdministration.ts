/**
 * KnowledgeSourceAdministration.ts — the administrator list of knowledge
 * sources (F14 Knowledge pages, design ratified as E497, slice F14-3a; design
 * sections 3.0 and 3.1).
 *
 * `GET /knowledge-source-administration` is the ONE place the Sources tab
 * learns a source's owner-plane settings and registration state. The page
 * never reads those fields from `GET /services`, and `GET /knowledge-sources`
 * (which the CLI consumes) never carries them.
 *
 * THE SET (section 3.0): every capable, unretired knowledge Service
 * (`listKnowledgeCapableSources`), regardless of the caller's
 * `knowledge-contents:read` selector. That is what lets an administrator who
 * holds no selector still reach a source registered by hand, such as the
 * production RelayBrain, which has no registration row and so does not appear
 * in `GET /knowledge-source-registrations`.
 *
 * REGISTRATION ORIGIN (section 3.1, choice C2): `services` when a registration
 * row exists (registered through Administration > Services), `built-in` for the
 * reserved `board` source, otherwise `by-hand`. It is served here only because
 * it comes from an administrator-only table.
 *
 * NO SECRET VALUE, EVER. Every field below is chosen by name; no stored record
 * is spread into the answer. The channel credential appears as its reference
 * NAME and a boolean `credentialResolves` (whether the reference resolves in
 * this process's environment), never as the value it resolves to. The
 * registration state is the shipped `registrationState`, which carries names
 * and booleans only.
 */
import { pool } from '../db/connection';
import { serviceRegistry, ServiceRegistryError } from './ServiceRegistry';
import { knowledgeSourceService, type KnowledgeSourceSummary } from './KnowledgeSourceService';
import {
  isBuiltInDefaultSlug, registrationRowsFor, registrationState, type RegistrationRow, type RegistrationState,
} from './KnowledgeSourceRegistration';
import { resolveChannelCredential } from './KnowledgeChannelAuth';
import type { KnowledgeClaimsMode, KnowledgeSubjectMode } from './KnowledgeSourcePolicy';
import type { DescriptorKnowledgeClass } from '../utils/serviceDescriptor';

export const ADMINISTRATION_SCHEMA = 'rh.knowledge-source.administration/1';

// The built-in default knowledge connector (card 33c82a99, owner ruling E543):
// its description rides this read as `defaultConnector`, derived on read.
export {
  DEFAULT_KNOWLEDGE_CONNECTOR_SLUG, deriveDefaultKnowledgeConnector, isBuiltInDefaultSlug,
  type DefaultKnowledgeConnectorSetupStep, type DefaultKnowledgeConnectorView,
} from './KnowledgeSourceRegistration';

export type RegistrationOrigin = 'services' | 'by-hand' | 'built-in';

/** The owner-plane settings of an external source: names and booleans, never a secret. */
export interface OwnerPlaneSettings {
  queryEndpoint: string | null;
  getEndpoint: string | null;
  writeEndpoint: string | null;
  /** The credential reference NAME. The value it resolves to is never read into this record. */
  credentialReference: string | null;
  /** Whether the reference resolves in THIS process's environment. */
  credentialResolves: boolean;
  claimsMode: KnowledgeClaimsMode;
  subjectMode: KnowledgeSubjectMode;
  relevantGroups: string[];
  allowedNetworks: string[];
}

export interface AdministrationSource {
  id: string;
  slug: string;
  name: string;
  description: string;
  inProcess: boolean;
  /** true iff the slug is `relaybrain`, the built-in default knowledge connector (E543). */
  builtInDefault: boolean;
  registrationOrigin: RegistrationOrigin;
  protocolVersion: 1 | 2;
  compartmentMode: string | null;
  categories: string[];
  classes: DescriptorKnowledgeClass[];
  compartments: string[];
  /** null for the in-process board source, which has no endpoint and no credential. */
  ownerPlane: OwnerPlaneSettings | null;
  /** The registration state when a registration row exists; null for a source registered by hand. */
  registration: RegistrationState | null;
  /** Who confirmed the fingerprint at registration, by the name people know them by; null without a registration. */
  confirmedByLabel: string | null;
  /** ATT-B5 (§6.1): published document write and digestion flags when the source accepts documents. */
  documents?: KnowledgeSourceSummary['documents'];
}

function originOf(source: KnowledgeSourceSummary, registered: boolean): RegistrationOrigin {
  if (source.inProcess) return 'built-in';
  return registered ? 'services' : 'by-hand';
}

export async function listKnowledgeSourceAdministration(): Promise<AdministrationSource[]> {
  const capable = await knowledgeSourceService.listKnowledgeCapableSources();
  if (capable.length === 0) return [];
  // D1-d: the registration rows WITH the Service row's trust, or a pinned source
  // would read as `default` here (the one shared SELECT, registrationRowsFor).
  const registrationRows = await registrationRowsFor(pool, capable.map((source) => source.id));
  const registrations = new Map<string, RegistrationRow>();
  for (const row of registrationRows) registrations.set(String(row.service_id), row);
  const confirmerIds = [...new Set([...registrations.values()].map((row) => String(row.confirmed_by)))];
  const confirmers = new Map<string, string>();
  if (confirmerIds.length > 0) {
    const people = await pool.query('SELECT id, display_name, handle FROM principals WHERE id = ANY($1::uuid[])', [confirmerIds]);
    for (const row of people.rows) confirmers.set(String(row.id), String(row.display_name || row.handle || ''));
  }

  const out: AdministrationSource[] = [];
  for (const source of capable) {
    let service;
    try {
      service = await serviceRegistry.getByIdOrSlug(source.id);
    } catch (e) {
      // Retired or deleted between the two reads: it is no longer a live source.
      if (e instanceof ServiceRegistryError && e.status === 404) continue;
      throw e;
    }
    const registration = registrations.get(source.id) ?? null;
    out.push({
      id: source.id,
      slug: source.slug,
      name: source.name,
      description: source.description,
      inProcess: source.inProcess,
      builtInDefault: isBuiltInDefaultSlug(source.slug),
      registrationOrigin: originOf(source, registration !== null),
      protocolVersion: source.protocol_version === 2 ? 2 : 1,
      compartmentMode: source.compartment_mode ?? null,
      categories: source.categories ?? [],
      classes: source.classes,
      compartments: source.compartments,
      ownerPlane: source.inProcess ? null : {
        queryEndpoint: service.knowledgeQueryEndpoint,
        getEndpoint: service.knowledgeGetEndpoint,
        writeEndpoint: service.knowledgeWriteEndpoint,
        credentialReference: service.knowledgeCoreCredentialRef,
        credentialResolves: resolveChannelCredential(service.knowledgeCoreCredentialRef) !== null,
        claimsMode: service.knowledgeClaimsMode,
        subjectMode: service.knowledgeSubjectMode,
        relevantGroups: service.knowledgeRelevantGroups,
        allowedNetworks: service.knowledgeAllowedNetworks,
      },
      registration: registration ? registrationState(service, registration) : null,
      confirmedByLabel: registration ? (confirmers.get(String(registration.confirmed_by)) || null) : null,
      ...(source.documents ? { documents: source.documents } : {}),
    });
  }
  return out;
}
