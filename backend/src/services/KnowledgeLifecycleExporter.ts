import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pool } from '../db/connection';
import { pairwiseSubject } from './KnowledgeAssertionSigner';
import { isKnowledgeCapable } from './KnowledgeSourcePolicy';
import { OPAQUE_COMPARTMENT_PATTERN } from './KnowledgeV2';
import { validateDescriptor } from '../utils/serviceDescriptor';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { auditService } from './AuditService';
import { liveStewardCondition } from '../utils/liveStewardCondition';
import { isObjectRoleSharingEnabled } from '../utils/objectRoleCondition';
import { ROLE_ACT_ISSUER_ROLES } from '../utils/administratorSession';
import {
  EXPORTED, LIFECYCLE_REPOSITORY_BYTE_BUDGET, OMITTED, REPOSITORY_EXPORT_AUDIT_ACTION, buildRepositorySection, commitRepositoryStatuses,
  readRepositoryExportRows, type RepositoryExportRows, type RepositorySection,
} from './KnowledgeRepositoryExport';

type Grant = { subject_type: 'user'|'group'; subject_id: string; operation: 'read'|'write'; consent_ref: string };
type Consent = { owner_id: string; reader_id: string; consent_ref: string };
export interface LifecycleExportConfig {
  accountSelection?: 'explicit'|'all-human'; projectSelection?: 'explicit'|'all-projects';
  enabled: boolean; sourceId: string; sourceConfigVersion: string;
  expectedServiceRevision?: string;
  acceptedServiceStates?: string[];
  issuer: string; actorRef: string; accountIds: string[]; projectIds: string[];
  projectGrants: { projectId: string; grants: Grant[] }[]; personalConsents: Consent[];
  keyRef: string; kid: string; outputPath: string; generationPath: string;
}
export interface LifecycleRows {
  source: {
    id:string; slug:string; status:string; retired_at:unknown; descriptor_retired_at?:unknown;
    descriptor_content_hash?:string|null;
    revision:string; knowledge_query_endpoint:string|null;
    knowledge_get_endpoint?:string|null; knowledge_write_endpoint?:string|null;
    knowledge_core_credential_ref?:string|null;
    knowledge_claims_mode:string|null; knowledge_subject_mode:string|null;
    knowledge_relevant_groups:string[]|null; knowledge_allowed_networks?:string[]|null;
    descriptor:any;
  };
  accounts: {id:string;display_name:string|null;handle:string;status:string;kind:string;role?:string|null;parent_principal_id?:string|null}[];
  projects: {id:string;name:string;status:string;owner_principal_id?:string|null}[];
  groups: {id:string}[];
  groupSpaces?: LifecycleGroupSpace[];
  projectGroupStewards?: Array<{ group_id: string; account_id: string }>;
  /** Card fce79f19 (S2 / B6): exact-object Project shares & owning-Group members. */
  derivedProjectGrants?: DerivedProjectKnowledgeGrant[];
  /** Card 549cc51f: the unexpired Account ids on the source's organisation
   * writer list (readLifecycleSharedWriters). Optional: absent = an empty list. */
  sharedWriters?: string[];
  /** Card 502fb19e (E308, change-request design section 7.2): the unexpired
   * rows of the core table knowledge_compartment_grants
   * (readLifecycleCompartmentGrants). When present they are emitted as
   * projects[].grants IN PLACE of the configuration's projectGrants; when
   * absent the configuration is read (the form before the carry-over, and the
   * other side of the carry-over's read-back). */
  compartmentGrants?: CompartmentGrantRow[];
  /** Card 502fb19e (E308, section 7.3): the rows of the core table
   * knowledge_personal_consents, emitted in place of personalConsents when present. */
  personalConsents?: Consent[];
}
/** One row of knowledge_compartment_grants as the snapshot reads it. */
export interface LifecycleGroupSpace { id: string; label: string; active: boolean; grants: Grant[] }
export interface CompartmentGrantRow extends Grant { project_id: string; approval_id: string | null }
/** The group-space rows one snapshot may carry before the export refuses (the payload's own cap). */
export const LIFECYCLE_GROUP_SPACE_CAP=10000;
/** The writer-list rows one snapshot may carry before the export refuses (the payload's own cap). */
export const LIFECYCLE_SHARED_WRITER_CAP=10000;
/** The compartment rows one snapshot may read before the export refuses (validateLifecycleConfig's own bound). */
export const LIFECYCLE_COMPARTMENT_GRANT_CAP=100000;
/** State digest format (`sha256:<64 lowercase hex>`), shared with scripts/lifecycle-state-digest.py. */
export const SERVICE_STATE_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
/** Stored descriptor content_hash format (`<64 lowercase hex>`, ServiceRegistry.ts:1054). */
export const DESCRIPTOR_CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;
/** Maximum accepted states in host configuration (current and, during a change, next; Q7 A). */
export const LIFECYCLE_MAX_ACCEPTED_STATES = 2;

/**
 * The eight knowledge owner-plane fields included in the Service state digest
 * (matching KNOWLEDGE_OWNER_PLANE_FIELDS in ServiceRegistry.ts; kept local here
 * so ServiceRegistry can import KnowledgeLifecycleExporter in S2 without a cycle).
 */
export const LIFECYCLE_STATE_OWNER_PLANE_FIELDS = [
  'knowledgeQueryEndpoint',
  'knowledgeGetEndpoint',
  'knowledgeWriteEndpoint',
  'knowledgeCoreCredentialRef',
  'knowledgeClaimsMode',
  'knowledgeSubjectMode',
  'knowledgeRelevantGroups',
  'knowledgeAllowedNetworks',
] as const;
export type LifecycleOwnerPlaneField = (typeof LIFECYCLE_STATE_OWNER_PLANE_FIELDS)[number];

export interface LifecycleOwnerPlaneState {
  knowledgeQueryEndpoint: string | null;
  knowledgeGetEndpoint: string | null;
  knowledgeWriteEndpoint: string | null;
  knowledgeCoreCredentialRef: string | null;
  knowledgeClaimsMode: 'asserted' | 'none' | null;
  knowledgeSubjectMode: 'pairwise' | 'direct' | null;
  knowledgeRelevantGroups: string[] | null;
  knowledgeAllowedNetworks: string[] | null;
}

/** Closed non-secret refusal categories recorded on LifecyclePinStatus (L3). */
export type LifecycleRefusalReason =
  | 'config_unreadable'
  | 'config_malformed_json'
  | 'config_invalid'
  | 'exporter_disabled'
  | 'signing_key_invalid'
  | 'state_storage_invalid'
  | 'database_unavailable'
  | 'advisory_lock_busy'
  | 'generation_state_invalid'
  | 'service_not_found'
  | 'service_retired'
  | 'descriptor_retired'
  | 'service_not_published'
  | 'service_state_invalid'
  | 'service_state_not_accepted'
  | 'service_revision_mismatch'
  | 'service_identity_mode_invalid'
  | 'service_not_knowledge_capable'
  | 'payload_invalid'
  | 'database_query_failed'
  | 'config_changed_during_tick'
  | 'snapshot_commit_failed';

export class LifecycleExportRefusedError extends Error {
  constructor(
    public readonly refusalReason?: LifecycleRefusalReason,
    public readonly currentServiceState?: string | null,
  ) {
    super('LIFECYCLE_EXPORT_REFUSED');
    this.name = 'LifecycleExportRefusedError';
  }
}

const fail = (reason?: LifecycleRefusalReason, currentServiceState?: string | null): never => {
  throw new LifecycleExportRefusedError(reason, currentServiceState);
};

function extractRefusalReason(error: unknown, fallback: LifecycleRefusalReason): LifecycleRefusalReason {
  if (error instanceof LifecycleExportRefusedError && error.refusalReason) {
    return error.refusalReason;
  }
  return fallback;
}

function extractCurrentServiceState(error: unknown): string | null | undefined {
  if (error instanceof LifecycleExportRefusedError && error.currentServiceState !== undefined) {
    return error.currentServiceState;
  }
  return undefined;
}

const CASE_INSENSITIVE_UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CREDENTIAL_REF_SHAPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\-/]{0,199}$/;
const CONTROL_OR_SPACE_PATTERN = /[\x00-\x20\x7f]/;

function sha256HexUtf8(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Key-sorted canonical JSON matching ServiceRegistry.ts:152 and scripts/lifecycle-state-digest.py. */
export function canonicalLifecycleJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalLifecycleJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalLifecycleJson(record[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function validateLifecycleEndpointShape(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return fail('service_state_invalid');
  }
  if (CONTROL_OR_SPACE_PATTERN.test(value) || value.includes('#') || !/^https:\/\//i.test(value)) {
    return fail('service_state_invalid');
  }
  const authority = value.slice(8).split(/[/?]/, 1)[0] ?? '';
  if (!authority || authority.includes('@')) {
    return fail('service_state_invalid');
  }
  const hostPortTail = authority.startsWith('[')
    ? authority.slice(authority.indexOf(']') + 1)
    : (authority.includes(':') ? authority.slice(authority.lastIndexOf(':')) : '');
  if (hostPortTail.startsWith(':')) {
    const portText = hostPortTail.slice(1);
    if (!/^[0-9]{1,5}$/.test(portText)) return fail('service_state_invalid');
    const portNum = Number(portText);
    if (portNum < 1 || portNum > 65535) return fail('service_state_invalid');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return fail('service_state_invalid');
  }
  if (parsed.protocol !== 'https:' || parsed.username.length > 0 || parsed.password.length > 0 || parsed.hostname.length === 0) {
    return fail('service_state_invalid');
  }
  return value;
}

/** Validate and normalise the 8 knowledge owner-plane fields (missing/undefined -> null). */
export function normalizeLifecycleOwnerPlane(raw: unknown): LifecycleOwnerPlaneState {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail('service_state_invalid');
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set<string>(LIFECYCLE_STATE_OWNER_PLANE_FIELDS);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return fail('service_state_invalid');
  }

  const endpointOrNull = (v: unknown): string | null =>
    (v === undefined || v === null) ? null : validateLifecycleEndpointShape(v);

  const queryEndpoint = endpointOrNull(obj.knowledgeQueryEndpoint);
  const getEndpoint = endpointOrNull(obj.knowledgeGetEndpoint);
  const writeEndpoint = endpointOrNull(obj.knowledgeWriteEndpoint);

  let credentialRef: string | null = null;
  if (obj.knowledgeCoreCredentialRef !== undefined && obj.knowledgeCoreCredentialRef !== null) {
    if (typeof obj.knowledgeCoreCredentialRef !== 'string' || !CREDENTIAL_REF_SHAPE_PATTERN.test(obj.knowledgeCoreCredentialRef)) {
      return fail('service_state_invalid');
    }
    credentialRef = obj.knowledgeCoreCredentialRef;
  }

  let claimsMode: 'asserted' | 'none' | null = null;
  if (obj.knowledgeClaimsMode !== undefined && obj.knowledgeClaimsMode !== null) {
    if (obj.knowledgeClaimsMode !== 'asserted' && obj.knowledgeClaimsMode !== 'none') {
      return fail('service_state_invalid');
    }
    claimsMode = obj.knowledgeClaimsMode;
  }

  let subjectMode: 'pairwise' | 'direct' | null = null;
  if (obj.knowledgeSubjectMode !== undefined && obj.knowledgeSubjectMode !== null) {
    if (obj.knowledgeSubjectMode !== 'pairwise' && obj.knowledgeSubjectMode !== 'direct') {
      return fail('service_state_invalid');
    }
    subjectMode = obj.knowledgeSubjectMode;
  }

  let relevantGroups: string[] | null = null;
  if (obj.knowledgeRelevantGroups !== undefined && obj.knowledgeRelevantGroups !== null) {
    if (!Array.isArray(obj.knowledgeRelevantGroups) || obj.knowledgeRelevantGroups.length > 64) {
      return fail('service_state_invalid');
    }
    relevantGroups = [];
    for (const entry of obj.knowledgeRelevantGroups) {
      if (typeof entry !== 'string' || !CASE_INSENSITIVE_UUID_PATTERN.test(entry)) {
        return fail('service_state_invalid');
      }
      const lower = entry.toLowerCase();
      if (!relevantGroups.includes(lower)) relevantGroups.push(lower);
    }
  }

  let allowedNetworks: string[] | null = null;
  if (obj.knowledgeAllowedNetworks !== undefined && obj.knowledgeAllowedNetworks !== null) {
    if (!Array.isArray(obj.knowledgeAllowedNetworks) || obj.knowledgeAllowedNetworks.length > 32) {
      return fail('service_state_invalid');
    }
    allowedNetworks = [];
    for (const entry of obj.knowledgeAllowedNetworks) {
      if (typeof entry !== 'string' || entry.length === 0 || entry.length > 64 || CONTROL_OR_SPACE_PATTERN.test(entry)) {
        return fail('service_state_invalid');
      }
      if (!allowedNetworks.includes(entry)) allowedNetworks.push(entry);
    }
  }

  return {
    knowledgeQueryEndpoint: queryEndpoint,
    knowledgeGetEndpoint: getEndpoint,
    knowledgeWriteEndpoint: writeEndpoint,
    knowledgeCoreCredentialRef: credentialRef,
    knowledgeClaimsMode: claimsMode,
    knowledgeSubjectMode: subjectMode,
    knowledgeRelevantGroups: relevantGroups,
    knowledgeAllowedNetworks: allowedNetworks,
  };
}

/** Normalise a descriptor with validateDescriptor and return its 64-hex sha256 content_hash. */
export function computeDescriptorContentHash(rawDescriptor: unknown): string {
  let normalized;
  try {
    normalized = validateDescriptor(rawDescriptor);
  } catch {
    return fail('service_state_invalid');
  }
  return sha256HexUtf8(canonicalLifecycleJson(normalized));
}

export interface LifecycleStateDigestInput {
  serviceId: unknown;
  descriptorContentHash?: unknown;
  descriptor?: unknown;
  ownerPlane: unknown;
}

export function buildCanonicalLifecycleStateJson(
  input: LifecycleStateDigestInput,
): { descriptorContentHash: string; canonicalStateJson: string } {
  if (typeof input.serviceId !== 'string' || !CASE_INSENSITIVE_UUID_PATTERN.test(input.serviceId)) {
    return fail('service_state_invalid');
  }
  const serviceId = input.serviceId.toLowerCase();
  let descriptorContentHash: string;
  if (input.descriptorContentHash !== undefined) {
    if (typeof input.descriptorContentHash !== 'string' || !DESCRIPTOR_CONTENT_HASH_PATTERN.test(input.descriptorContentHash)) {
      return fail('service_state_invalid');
    }
    descriptorContentHash = input.descriptorContentHash;
    if (input.descriptor !== undefined && input.descriptor !== null) {
      if (computeDescriptorContentHash(input.descriptor) !== descriptorContentHash) {
        return fail('service_state_invalid');
      }
    }
  } else if (input.descriptor !== undefined && input.descriptor !== null) {
    descriptorContentHash = computeDescriptorContentHash(input.descriptor);
  } else {
    return fail('service_state_invalid');
  }
  const ownerPlane = normalizeLifecycleOwnerPlane(input.ownerPlane);
  const canonicalStateJson = canonicalLifecycleJson({
    serviceId,
    descriptorContentHash,
    ownerPlane,
  });
  return { descriptorContentHash, canonicalStateJson };
}

/** Compute `sha256:<64 hex>` over canonical JSON of serviceId, descriptorContentHash and the 8 owner-plane fields. */
export function computeLifecycleStateDigest(input: LifecycleStateDigestInput): string {
  const { canonicalStateJson } = buildCanonicalLifecycleStateJson(input);
  return `sha256:${sha256HexUtf8(canonicalStateJson)}`;
}

export interface LifecycleStateSourceRow {
  id: string;
  descriptor_content_hash?: string | null;
  descriptorContentHash?: string | null;
  descriptor?: unknown;
  knowledge_query_endpoint?: string | null;
  knowledgeQueryEndpoint?: string | null;
  knowledge_get_endpoint?: string | null;
  knowledgeGetEndpoint?: string | null;
  knowledge_write_endpoint?: string | null;
  knowledgeWriteEndpoint?: string | null;
  knowledge_core_credential_ref?: string | null;
  knowledgeCoreCredentialRef?: string | null;
  knowledge_claims_mode?: string | null;
  knowledgeClaimsMode?: string | null;
  knowledge_subject_mode?: string | null;
  knowledgeSubjectMode?: string | null;
  knowledge_relevant_groups?: string[] | null;
  knowledgeRelevantGroups?: string[] | null;
  knowledge_allowed_networks?: string[] | null;
  knowledgeAllowedNetworks?: string[] | null;
}

/** Compute `sha256:<64 hex>` state digest from a PostgreSQL Service row or ServiceRecord. */
export function computeServiceRowStateDigest(source: LifecycleStateSourceRow): string {
  const rec = source as unknown as Record<string, unknown>;
  const pick = (snake: string, camel: string): unknown => {
    if (rec[snake] !== undefined) return rec[snake];
    if (rec[camel] !== undefined) return rec[camel];
    return null;
  };
  const explicitHash = rec.descriptor_content_hash !== undefined
    ? rec.descriptor_content_hash
    : rec.descriptorContentHash;
  return computeLifecycleStateDigest({
    serviceId: source.id,
    ...(explicitHash !== undefined ? { descriptorContentHash: explicitHash } : {}),
    ...(source.descriptor !== undefined ? { descriptor: source.descriptor } : {}),
    ownerPlane: {
      knowledgeQueryEndpoint: pick('knowledge_query_endpoint', 'knowledgeQueryEndpoint'),
      knowledgeGetEndpoint: pick('knowledge_get_endpoint', 'knowledgeGetEndpoint'),
      knowledgeWriteEndpoint: pick('knowledge_write_endpoint', 'knowledgeWriteEndpoint'),
      knowledgeCoreCredentialRef: pick('knowledge_core_credential_ref', 'knowledgeCoreCredentialRef'),
      knowledgeClaimsMode: pick('knowledge_claims_mode', 'knowledgeClaimsMode'),
      knowledgeSubjectMode: pick('knowledge_subject_mode', 'knowledgeSubjectMode'),
      knowledgeRelevantGroups: pick('knowledge_relevant_groups', 'knowledgeRelevantGroups'),
      knowledgeAllowedNetworks: pick('knowledge_allowed_networks', 'knowledgeAllowedNetworks'),
    },
  });
}

function tryComputeServiceRowStateDigest(source: LifecycleStateSourceRow): string | null {
  try {
    return computeServiceRowStateDigest(source);
  } catch {
    return null;
  }
}

/** JSON duplicate keys are rejected before configuration/snapshot shape use. */
export function parseLifecycleJson(text: string): unknown {
  if (Buffer.byteLength(text)>8*1024*1024) return fail();
  let at=0;
  const ws=()=>{while(/\s/.test(text[at]??'')&&at<text.length)at++;};
  const string=():string=>{const start=at++;while(at<text.length){if(text[at]==='\\'){at+=2;continue;}if(text[at++]==='"')return JSON.parse(text.slice(start,at));}return fail();};
  const value=():unknown=>{
    ws();const c=text[at];
    if(c==='"')return string();
    if(c==='{'){at++;const out:Record<string,unknown>={};const seen=new Set<string>();ws();if(text[at]==='}'){at++;return out;}for(;;){ws();if(text[at]!=='"')return fail();const k=string();if(seen.has(k))return fail();seen.add(k);ws();if(text[at++]!==':')return fail();Object.defineProperty(out,k,{value:value(),enumerable:true});ws();const next=text[at++];if(next==='}')return out;if(next!==',')return fail();}}
    if(c==='['){at++;const out:unknown[]=[];ws();if(text[at]===']'){at++;return out;}for(;;){out.push(value());ws();const next=text[at++];if(next===']')return out;if(next!==',')return fail();}}
    const token=/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(at));if(!token)return fail();at+=token[0].length;return JSON.parse(token[0]);
  };
  const out=value();ws();if(at!==text.length)return fail();return out;
}
function privateText(file:string, authority=false):string {
  if(!path.isAbsolute(file))return fail();
  for (let directory=path.dirname(file);;directory=path.dirname(directory)) {
    const ancestor=fs.lstatSync(directory);
    if(!ancestor.isDirectory()||ancestor.isSymbolicLink()||(ancestor.mode&0o022)!==0||!(authority?[0]:[0,process.getuid?.()]).includes(ancestor.uid))return fail();
    if(directory===path.dirname(directory))break;
  }
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||(authority ? ((stat.mode&0o027)!==0 || ((stat.mode&0o040)!==0 && stat.gid!==process.getgid?.())) : (stat.mode&0o077)!==0)||!((authority?[0]:[0,process.getuid?.()]).includes(stat.uid))||stat.size>8*1024*1024)return fail();
  return fs.readFileSync(file,'utf8');
}
function validAcceptedStatesArray(states: unknown): states is string[] {
  return (
    Array.isArray(states)
    && states.length >= 1
    && states.length <= LIFECYCLE_MAX_ACCEPTED_STATES
    && new Set(states).size === states.length
    && states.every((d) => typeof d === 'string' && SERVICE_STATE_DIGEST_PATTERN.test(d))
  );
}
export function validateLifecycleConfig(raw:unknown):LifecycleExportConfig {
  const c=raw as LifecycleExportConfig;
  if(!c||typeof c.enabled!=='boolean'||!OPAQUE_COMPARTMENT_PATTERN.test(c.sourceId)||typeof c.sourceConfigVersion!=='string'||!c.sourceConfigVersion.length||c.sourceConfigVersion.length>256
    ||typeof c.issuer!=='string'||!c.issuer.length||typeof c.actorRef!=='string'||!c.actorRef.length||c.actorRef.length>256
    ||typeof c.kid!=='string'||!c.kid.length||typeof c.keyRef!=='string'||!c.keyRef.startsWith('file:'))return fail('config_invalid');
  const hasRevision = c.expectedServiceRevision !== undefined;
  const hasStates = c.acceptedServiceStates !== undefined;
  if (hasRevision === hasStates) return fail('config_invalid');
  if (hasRevision && (typeof c.expectedServiceRevision !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(c.expectedServiceRevision))) {
    return fail('config_invalid');
  }
  if (hasStates && !validAcceptedStatesArray(c.acceptedServiceStates)) {
    return fail('config_invalid');
  }
  for(const values of [c.accountIds,c.projectIds])if(!Array.isArray(values)||values.length>10000||new Set(values).size!==values.length||!values.every(v=>typeof v==='string'&&OPAQUE_COMPARTMENT_PATTERN.test(v)))return fail('config_invalid');
  if((c.accountSelection!==undefined&&!['explicit','all-human'].includes(c.accountSelection))||(c.projectSelection!==undefined&&!['explicit','all-projects'].includes(c.projectSelection))
    ||(c.accountSelection==='all-human'&&c.accountIds.length!==0)||(c.projectSelection==='all-projects'&&c.projectIds.length!==0))return fail('config_invalid');
  if(!Array.isArray(c.projectGrants)||!Array.isArray(c.personalConsents)||c.personalConsents.length>100000||c.projectGrants.length>10000)return fail('config_invalid');
  if(![c.outputPath,c.generationPath].every(p=>typeof p==='string'&&path.isAbsolute(p))||c.outputPath===c.generationPath)return fail('config_invalid');
  const projects=new Set<string>();let grants=c.personalConsents.length;
  for(const p of c.projectGrants){
    if(!OPAQUE_COMPARTMENT_PATTERN.test(p.projectId)||(c.projectSelection!=='all-projects'&&!c.projectIds.includes(p.projectId))||projects.has(p.projectId)||!Array.isArray(p.grants))return fail('config_invalid');projects.add(p.projectId);grants+=p.grants.length;
    const seen=new Set<string>();
    for(const g of p.grants){if(!['user','group'].includes(g.subject_type)||!['read','write'].includes(g.operation)||!OPAQUE_COMPARTMENT_PATTERN.test(g.subject_id)||typeof g.consent_ref!=='string'||!g.consent_ref.length||g.consent_ref.length>256)return fail('config_invalid');
      if(g.subject_type==='user'&&c.accountSelection!=='all-human'&&!c.accountIds.includes(g.subject_id))return fail('config_invalid');
      const key=g.subject_type+':'+g.subject_id+':'+g.operation;if(seen.has(key))return fail('config_invalid');seen.add(key);}
  }
  const consentPairs=new Set<string>();
  for(const x of c.personalConsents){if(!OPAQUE_COMPARTMENT_PATTERN.test(x.owner_id)||!OPAQUE_COMPARTMENT_PATTERN.test(x.reader_id)||(c.accountSelection!=='all-human'&&(!c.accountIds.includes(x.owner_id)||!c.accountIds.includes(x.reader_id)))||x.owner_id===x.reader_id||typeof x.consent_ref!=='string'||!x.consent_ref.length||x.consent_ref.length>256)return fail('config_invalid');const k=x.owner_id+':'+x.reader_id;if(consentPairs.has(k))return fail('config_invalid');consentPairs.add(k);}
  if(grants>100000||c.accountIds.length+c.projectIds.length>10000)return fail('config_invalid');
  return c;
}
/** The canonical order of a grant list: subject type, subject id, operation. */
function canonicalGrants(grants: Grant[]): Grant[] {
  return grants.map(g=>({subject_type:g.subject_type,subject_id:g.subject_id,operation:g.operation,consent_ref:g.consent_ref}))
    .sort((a,b)=>(a.subject_type+':'+a.subject_id+':'+a.operation).localeCompare(b.subject_type+':'+b.subject_id+':'+b.operation));
}
/** The canonical order of a consent list: owner, then reader. */
function canonicalConsents(consents: Consent[]): Consent[] {
  return consents.map(x=>({owner_id:x.owner_id,reader_id:x.reader_id,consent_ref:x.consent_ref}))
    .sort((a,b)=>(a.owner_id+':'+a.reader_id).localeCompare(b.owner_id+':'+b.reader_id));
}
/** Table rows grouped per Project, in the configuration's {projectId, grants} shape. */
function groupCompartmentGrants(rows: CompartmentGrantRow[]): { projectId: string; grants: Grant[] }[] {
  const byProject=new Map<string, Grant[]>();
  for(const row of rows){const list=byProject.get(row.project_id)??[];list.push(row);byProject.set(row.project_id,list);}
  return [...byProject.entries()].map(([projectId,grants])=>({projectId,grants:canonicalGrants(grants)}));
}
/** Owner provisioning eligibility does not grant A21 visibility, selection, or content access.
 * Normal core admission and the source's current ACL remain mandatory on every read. */
export function createLifecyclePayload(c:LifecycleExportConfig, rows:LifecycleRows, generation:number, now:number) {
  const s=rows.source;
  if(!c.enabled)return fail('exporter_disabled');
  const hasRevision = c.expectedServiceRevision !== undefined;
  const hasStates = c.acceptedServiceStates !== undefined;
  if (hasRevision === hasStates) return fail('config_invalid');
  if (hasStates && !validAcceptedStatesArray(c.acceptedServiceStates)) return fail('config_invalid');
  if (hasRevision && (typeof c.expectedServiceRevision !== 'string' || !c.expectedServiceRevision.length)) return fail('config_invalid');
  if(!s||s.id!==c.sourceId)return fail('service_not_found');
  if(s.retired_at)return fail('service_retired');
  if(s.descriptor_retired_at)return fail('descriptor_retired');
  if(s.status!=='published')return fail('service_not_published');
  if (hasStates) {
    const stateDigest = computeServiceRowStateDigest(s);
    if (!c.acceptedServiceStates!.includes(stateDigest)) {
      return fail('service_state_not_accepted', stateDigest);
    }
  } else if (s.revision !== c.expectedServiceRevision) {
    return fail('service_revision_mismatch', tryComputeServiceRowStateDigest(s));
  }
  if(s.knowledge_claims_mode!=='asserted'||!['pairwise','direct'].includes(s.knowledge_subject_mode??''))return fail('service_identity_mode_invalid');
  if(!isKnowledgeCapable({slug:s.slug,knowledgeQueryEndpoint:s.knowledge_query_endpoint??null},s.descriptor?.knowledgeSource))return fail('service_not_knowledge_capable');
  if(!Number.isSafeInteger(generation)||generation<=0||!Number.isSafeInteger(now)||now<=0)return fail('payload_invalid');
  const accountIds=new Set(c.accountIds),projectIds=new Set(c.projectIds),relevant=new Set(s.knowledge_relevant_groups??[]);
  const accounts=rows.accounts.filter(a=>(c.accountSelection==='all-human'||accountIds.has(a.id))&&a.kind==='human').map(a=>({id:a.id,assertion_sub:s.knowledge_subject_mode==='direct'?a.id:pairwiseSubject(a.id,s.id),label:a.display_name??a.handle,active:a.status==='active'}));
  const ids=new Set(accounts.filter(a=>a.active).map(a=>a.id));
  const parentlessIds=new Set(rows.accounts.filter(a=>ids.has(a.id)&&!a.parent_principal_id).map(a=>a.id));
  const adminIds=rows.accounts.filter(a=>parentlessIds.has(a.id)&&typeof a.role==='string'&&ROLE_ACT_ISSUER_ROLES.includes(a.role)).map(a=>a.id);
  const stewardsByGroup=new Map<string,string[]>();
  for(const sRow of rows.projectGroupStewards??[]){
    const gid=String(sRow.group_id),aid=String(sRow.account_id);
    if(!parentlessIds.has(aid))continue;
    const list=stewardsByGroup.get(gid)??[];
    if(!list.includes(aid))list.push(aid);
    stewardsByGroup.set(gid,list);
  }
  const groups=rows.groups.filter(g=>relevant.has(g.id)).map(g=>({id:g.id,assertion_grp:g.id,active:true}));
  const groupIds=new Set(groups.map(g=>g.id));
  // Card 502fb19e (E308): the grants come from the core table once it is read,
  // and from the configuration otherwise. ONE filter below serves both (E299
  // F3: only exported, active, human Accounts and relevant Groups are emitted;
  // a row for any other subject is filtered, never shipped).
  if((rows.compartmentGrants?.length??0)>LIFECYCLE_COMPARTMENT_GRANT_CAP)return fail('payload_invalid');
  const grantSource=rows.compartmentGrants?groupCompartmentGrants(rows.compartmentGrants):c.projectGrants;
  const consentSource=rows.personalConsents?canonicalConsents(rows.personalConsents):c.personalConsents;
  const projects=rows.projects.filter(p=>c.projectSelection==='all-projects'||projectIds.has(p.id)).map(p=>{
    const isActiveProject=p.status==='active';
    const explicit=(grantSource.find(x=>x.projectId===p.id)?.grants??[])
      .filter(g=>(g.subject_type==='user'?ids.has(g.subject_id):groupIds.has(g.subject_id))&&(isActiveProject||g.operation==='read'));
    const merged:Grant[]=[...explicit];
    const seen=new Set(merged.map(g=>`${g.subject_type}:${g.subject_id}:${g.operation}`));
    const addImplicit=(subjectId:string,operation:'read'|'write',consentRef:string)=>{
      if(!parentlessIds.has(subjectId)||(!isActiveProject&&operation!=='read'))return;
      const key=`user:${subjectId}:${operation}`;
      if(seen.has(key))return;
      seen.add(key);
      merged.push({subject_type:'user',subject_id:subjectId,operation,consent_ref:consentRef});
    };
    const ops:Array<'read'|'write'>=isActiveProject?['read','write']:['read'];
    for(const adminId of adminIds){
      for(const op of ops)addImplicit(adminId,op,'system:administrator');
    }
    const ownerId=typeof p.owner_principal_id==='string'&&p.owner_principal_id.length>0?p.owner_principal_id:null;
    if(ownerId&&parentlessIds.has(ownerId)){
      for(const op of ops)addImplicit(ownerId,op,'system:project-owner');
    }
    if(ownerId){
      for(const stewardId of stewardsByGroup.get(ownerId)??[]){
        for(const op of ops)addImplicit(stewardId,op,'system:project-group-owner');
      }
    }
    for(const derived of rows.derivedProjectGrants??[]){
      if(derived.project_id===p.id)addImplicit(derived.subject_id,derived.operation,derived.consent_ref);
    }
    return {id:p.id,label:p.name,active:true,grants:canonicalGrants(merged)};
  });
  const groupSpaces=(rows.groupSpaces??[]).map(g=>({
    id:g.id,
    label:g.label,
    active:g.active,
    grants:!g.active
      ? []
      : canonicalGrants(g.grants).filter(gr=>gr.subject_type==='user'&&ids.has(gr.subject_id)),
  }));
  if(accounts.length+groups.length+projects.length+groupSpaces.length>10000||[...accounts,...projects,...groupSpaces].some(x=>typeof x.label!=='string'||x.label.length>256))return fail('payload_invalid');
  // Card 549cc51f (E298, E299 F3): the shared-area writer list. ONLY ids that
  // are also exported, active, human Accounts in THIS payload are emitted, so a
  // listed Account outside the export selection (or disabled since) is simply
  // absent from the element: the source verifies every element it reads, and a
  // snapshot it refuses denies reads as well as writes. Sorted and unique, so
  // equal inputs sign equal bytes. The element is always present: an empty
  // list means nobody writes the shared area.
  const writerRows=rows.sharedWriters??[];
  if(writerRows.length>LIFECYCLE_SHARED_WRITER_CAP)return fail('payload_invalid');
  const sharedWriters=[{scope:'organisation' as const,accounts:[...new Set(writerRows)].filter(id=>ids.has(id)).sort()}];
  for(const list of [accounts,projects,groups,groupSpaces])if(new Set(list.map(x=>x.id)).size!==list.length)return fail('payload_invalid');
  const payload={schema_version:2,iss:c.issuer,aud:s.id,iat:now,exp:now+60,generation,complete:true,source_config_version:c.sourceConfigVersion,accounts,projects,groups,
    group_spaces:groupSpaces,personal_consents:consentSource.filter(x=>ids.has(x.owner_id)&&ids.has(x.reader_id)),shared_writers:sharedWriters,actor_ref:c.actorRef};
  if(Buffer.byteLength(JSON.stringify(payload))>8*1024*1024)return fail('payload_invalid');
  return payload;
}
export type LifecyclePayload = ReturnType<typeof createLifecyclePayload>;
/** A payload with the repository section (repository map design section 4.3, slice RM-1); its keys are absent when nothing is exported. */
export type LifecyclePayloadWithRepositories = LifecyclePayload & RepositorySection['keys'];

/**
 * THE REPOSITORY SECTION (repository map design, owner ruling E538, section
 * 4.3): added BESIDE the payload `createLifecyclePayload` built and checked,
 * never inside its checks or caps. Every record is built and validated alone
 * (KnowledgeRepositoryExport.ts); a record that fails is omitted with its
 * reason, never the snapshot. A final byte check is the backstop: should the
 * section's own accounting ever disagree with the serialised payload, the
 * section is dropped (every record omitted byte_budget) and the payload is
 * exactly the one without it.
 */
export function withRepositorySection(payload: LifecyclePayload, rows: RepositoryExportRows | undefined):
  { payload: LifecyclePayloadWithRepositories; statuses: Map<string, string> } {
  if (!rows || rows.repositories.length === 0) return { payload, statuses: new Map() };
  const accountIds = new Set(payload.accounts.filter((a) => a.active).map((a) => a.id.toLowerCase()));
  const groupIds = new Set(payload.groups.map((g) => g.id.toLowerCase()));
  const section = buildRepositorySection(rows, { accountIds, groupIds }, { baseBytes: Buffer.byteLength(JSON.stringify(payload)) });
  const full: LifecyclePayloadWithRepositories = { ...payload, ...section.keys };
  if (Buffer.byteLength(JSON.stringify(full)) > LIFECYCLE_REPOSITORY_BYTE_BUDGET && section.keys.repositories) {
    const statuses = new Map(section.statuses);
    for (const [id, status] of statuses) if (status === EXPORTED) statuses.set(id, OMITTED.byteBudget);
    return { payload, statuses };
  }
  return { payload: full, statuses: section.statuses };
}
export function atomicLifecycleWrite(file:string, text:string):void {
  const temporary=file+'.tmp-'+crypto.randomBytes(8).toString('hex');
  let fd:number|undefined;
  try {fd=fs.openSync(temporary,'wx',0o600);fs.writeFileSync(fd,text);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(temporary,file);
    const dir=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
  } finally {if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(temporary))fs.unlinkSync(temporary);}
}
export function signLifecyclePayload(payload:object,key:crypto.KeyObject,kid:string):string {
  if(key.asymmetricKeyType!=='ed25519')return fail('signing_key_invalid');
  const input=Buffer.from(JSON.stringify({alg:'EdDSA',typ:'rb-lifecycle-snapshot+jwt',kid})).toString('base64url')+'.'+Buffer.from(JSON.stringify(payload)).toString('base64url');
  const jwt=input+'.'+crypto.sign(null,Buffer.from(input),key).toString('base64url');
  if(Buffer.byteLength(jwt)>12*1024*1024)return fail('payload_invalid');return jwt;
}
export function nextLifecycleGeneration(state:{generation:number;lastIat:number},now:number):number {
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(state.generation)||state.generation<0||!Number.isSafeInteger(state.lastIat)||state.lastIat<0||now<state.lastIat-10||state.generation>=Number.MAX_SAFE_INTEGER)return fail('generation_state_invalid');
  return state.generation+1;
}
type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
/**
 * Card 549cc51f: the writer-list read, run inside the exporter's own REPEATABLE
 * READ snapshot transaction (and by the live suite, which cannot hold the
 * root-owned configuration this exporter requires). The unexpired Account ids
 * on one source's organisation list, sorted, at most the cap plus one so an
 * over-cap list is refused rather than truncated.
 */
export async function readLifecycleProjectGroupStewards(
  queryable: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  groupIds?: string[],
): Promise<Array<{ group_id: string; account_id: string }>> {
  if (groupIds !== undefined && groupIds.length === 0) return [];
  const stewardResult = await queryable.query(
    `SELECT gm.group_id, gm.account_principal_id AS account_id
       FROM group_members gm
       JOIN principals gp
         ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
       JOIN principals ap
         ON ap.id = gm.account_principal_id
      WHERE ap.kind = 'human'
        AND ap.status = 'active'
        AND ap.parent_principal_id IS NULL${groupIds !== undefined ? '\n        AND gm.group_id::text = ANY($1::text[])' : ''}
        AND ${liveStewardCondition({
          group: 'gm.group_id',
          account: 'gm.account_principal_id',
          roles: "ARRAY['owner', 'manager']::text[]",
        })}
      ORDER BY gm.group_id, gm.account_principal_id`,
    ...(groupIds !== undefined ? [[groupIds]] : []),
  );
  return stewardResult.rows.map((raw) => ({
    group_id: String(raw.group_id),
    account_id: String(raw.account_id),
  }));
}

export async function readLifecycleGroupSpaces(
  queryable: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
): Promise<LifecycleGroupSpace[]> {
  const groupResult = await queryable.query(
    `SELECT g.id, g.name
       FROM groups g
       JOIN principals gp ON gp.id = g.id
      WHERE gp.kind = 'group' AND gp.status = 'active'
      ORDER BY g.id
      LIMIT $1`,
    [LIFECYCLE_GROUP_SPACE_CAP + 1],
  );
  if (groupResult.rows.length > LIFECYCLE_GROUP_SPACE_CAP) return fail('payload_invalid');

  const memberResult = await queryable.query(
    `SELECT gm.group_id, gm.account_principal_id AS account_id
       FROM group_members gm
       JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
       JOIN principals ap ON ap.id = gm.account_principal_id
      WHERE ap.kind = 'human' AND ap.status = 'active' AND ap.parent_principal_id IS NULL
      ORDER BY gm.group_id, gm.account_principal_id`,
  );

  const stewardRows = await readLifecycleProjectGroupStewards(queryable);

  const writerResult = await queryable.query(
    `SELECT gkw.group_id, gkw.account_id
       FROM group_knowledge_writers gkw
       JOIN group_members gm
         ON gm.group_id = gkw.group_id AND gm.account_principal_id = gkw.account_id
       JOIN principals gp
         ON gp.id = gkw.group_id AND gp.kind = 'group' AND gp.status = 'active'
       JOIN principals ap
         ON ap.id = gkw.account_id
      WHERE ap.kind = 'human'
        AND ap.status = 'active'
        AND ap.parent_principal_id IS NULL
        AND (gkw.expires_at IS NULL OR gkw.expires_at > NOW())
      ORDER BY gkw.group_id, gkw.account_id`,
  );

  const grantsByGroup = new Map<string, Map<string, Grant>>();
  const addGrant = (groupId: string, accountId: string, operation: 'read' | 'write', consentRef: string) => {
    let groupMap = grantsByGroup.get(groupId);
    if (!groupMap) {
      groupMap = new Map<string, Grant>();
      grantsByGroup.set(groupId, groupMap);
    }
    const key = `${accountId}|${operation}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, {
        subject_type: 'user',
        subject_id: accountId,
        operation,
        consent_ref: consentRef,
      });
    }
  };

  for (const raw of memberResult.rows) {
    const gid = String(raw.group_id);
    addGrant(gid, String(raw.account_id), 'read', `group-member:${gid}`);
  }
  for (const raw of stewardRows) {
    const gid = String(raw.group_id);
    addGrant(gid, String(raw.account_id), 'write', `group-steward:${gid}`);
  }
  for (const raw of writerResult.rows) {
    const gid = String(raw.group_id);
    addGrant(gid, String(raw.account_id), 'write', `group-writer:${gid}`);
  }

  return groupResult.rows.map((row) => {
    const gid = String(row.id);
    return {
      id: gid,
      label: String(row.name ?? gid),
      active: true,
      grants: canonicalGrants(Array.from(grantsByGroup.get(gid)?.values() ?? [])),
    };
  });
}

export async function readLifecycleSharedWriters(
  queryable: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  sourceId: string,
): Promise<string[]> {
  const rows = await queryable.query(
    `SELECT DISTINCT account_id FROM (
       SELECT w.account_id
         FROM knowledge_shared_writers w
        WHERE w.source_id = $1
          AND w.scope = 'organisation'
          AND (w.expires_at IS NULL OR w.expires_at > NOW())
       UNION
       SELECT gm.account_principal_id AS account_id
         FROM knowledge_public_group_writers gw
         JOIN principals gp ON gp.id = gw.group_id AND gp.kind = 'group' AND gp.status = 'active'
         JOIN group_members gm ON gm.group_id = gw.group_id
         JOIN principals ap ON ap.id = gm.account_principal_id
        WHERE gw.source_id = $1
          AND gw.scope = 'organisation'
          AND (gw.expires_at IS NULL OR gw.expires_at > NOW())
          AND ap.kind = 'human'
          AND ap.status = 'active'
          AND ap.parent_principal_id IS NULL
     ) expanded
     ORDER BY account_id
     LIMIT $2`,
    [sourceId, LIFECYCLE_SHARED_WRITER_CAP + 1],
  );
  return rows.rows.map((row) => String(row.account_id));
}


export interface DerivedProjectKnowledgeGrant {
  project_id: string;
  subject_type: 'user';
  subject_id: string;
  operation: 'read' | 'write';
  consent_ref: 'system:project-role' | 'system:project-grant' | 'system:project-group-member';
}

/**
 * Card fce79f19 (S2 / B6): expand exact-object Project shares (`object_role_grants`
 * and exact `grants` with verb IN ('read','write','admin') - never 'use'/'invoke'
 * and never typed wildcards) plus non-steward active human members of owning Groups
 * inside the exporter's REPEATABLE READ snapshot.
 */
export async function readLifecycleProjectDerivedAccess(
  queryable: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  projectIds: string[],
): Promise<DerivedProjectKnowledgeGrant[]> {
  if (projectIds.length === 0) return [];
  const out: DerivedProjectKnowledgeGrant[] = [];
  const pushOp = (
    projectId: unknown,
    subjectId: unknown,
    operation: 'read' | 'write',
    consentRef: DerivedProjectKnowledgeGrant['consent_ref'],
  ) => {
    out.push({
      project_id: String(projectId),
      subject_type: 'user',
      subject_id: String(subjectId),
      operation,
      consent_ref: consentRef,
    });
  };

  if (isObjectRoleSharingEnabled()) {
    const roleRows = await queryable.query(
      `SELECT org.object_id::text AS project_id, ap.id::text AS subject_id, org.role, pr.status AS project_status
         FROM object_role_grants org
         JOIN projects pr ON pr.id = org.object_id
         JOIN principals ap ON ap.id = org.subject_id
          AND ap.kind = 'human' AND ap.status = 'active'
          AND ap.parent_principal_id IS NULL AND NOT ap.legacy_identity
        WHERE org.object_type = 'project'
          AND org.object_id = ANY($1::uuid[])
          AND org.subject_type = 'account'
          AND (org.expires_at IS NULL OR org.expires_at > NOW())
       UNION ALL
       SELECT org.object_id::text AS project_id, ap.id::text AS subject_id, org.role, pr.status AS project_status
         FROM object_role_grants org
         JOIN projects pr ON pr.id = org.object_id
         JOIN principals gp ON gp.id = org.subject_id AND gp.kind = 'group' AND gp.status = 'active'
         JOIN group_members gm ON gm.group_id = gp.id
         JOIN principals ap ON ap.id = gm.account_principal_id
          AND ap.kind = 'human' AND ap.status = 'active'
          AND ap.parent_principal_id IS NULL AND NOT ap.legacy_identity
        WHERE org.object_type = 'project'
          AND org.object_id = ANY($1::uuid[])
          AND org.subject_type = 'group'
          AND (org.expires_at IS NULL OR org.expires_at > NOW())`,
      [projectIds],
    );
    for (const r of roleRows.rows) {
      pushOp(r.project_id, r.subject_id, 'read', 'system:project-role');
      if ((r.role === 'admin' || r.role === 'manager') && r.project_status === 'active') {
        pushOp(r.project_id, r.subject_id, 'write', 'system:project-role');
      }
    }
  }

  const grantRows = await queryable.query(
    `SELECT gr.resource_id::text AS project_id, ap.id::text AS subject_id, gr.verb, pr.status AS project_status
       FROM grants gr
       JOIN projects pr ON pr.id = gr.resource_id
       JOIN principals ap ON ap.id = gr.grantee_id
        AND ap.kind = 'human' AND ap.status = 'active'
        AND ap.parent_principal_id IS NULL AND NOT ap.legacy_identity
      WHERE gr.resource_type = 'project'
        AND gr.resource_id IS NOT NULL
        AND gr.resource_id = ANY($1::uuid[])
        AND gr.grantee_type = 'principal'
        AND gr.verb IN ('read', 'write', 'admin')
        AND (gr.expires_at IS NULL OR gr.expires_at > NOW())
     UNION ALL
     SELECT gr.resource_id::text AS project_id, ap.id::text AS subject_id, gr.verb, pr.status AS project_status
       FROM grants gr
       JOIN projects pr ON pr.id = gr.resource_id
       JOIN principals gp ON gp.id = gr.grantee_id AND gp.kind = 'group' AND gp.status = 'active'
       JOIN group_members gm ON gm.group_id = gp.id
       JOIN principals ap ON ap.id = gm.account_principal_id
        AND ap.kind = 'human' AND ap.status = 'active'
        AND ap.parent_principal_id IS NULL AND NOT ap.legacy_identity
      WHERE gr.resource_type = 'project'
        AND gr.resource_id IS NOT NULL
        AND gr.resource_id = ANY($1::uuid[])
        AND gr.grantee_type = 'group'
        AND gr.verb IN ('read', 'write', 'admin')
        AND (gr.expires_at IS NULL OR gr.expires_at > NOW())`,
    [projectIds],
  );
  for (const r of grantRows.rows) {
    pushOp(r.project_id, r.subject_id, 'read', 'system:project-grant');
    if ((r.verb === 'write' || r.verb === 'admin') && r.project_status === 'active') {
      pushOp(r.project_id, r.subject_id, 'write', 'system:project-grant');
    }
  }

  const memberRows = await queryable.query(
    `SELECT pr.id::text AS project_id, ap.id::text AS subject_id
       FROM projects pr
       JOIN principals gp ON gp.id = pr.owner_principal_id AND gp.kind = 'group' AND gp.status = 'active'
       JOIN group_members gm ON gm.group_id = pr.owner_principal_id
       JOIN principals ap ON ap.id = gm.account_principal_id
        AND ap.kind = 'human' AND ap.status = 'active'
        AND ap.parent_principal_id IS NULL AND NOT ap.legacy_identity
      WHERE pr.id = ANY($1::uuid[])
        AND pr.owner_principal_id IS NOT NULL`,
    [projectIds],
  );
  for (const r of memberRows.rows) {
    pushOp(r.project_id, r.subject_id, 'read', 'system:project-group-member');
  }

  return out;
}

// ══════ Card 502fb19e: the core tables (E308; change-request design sections 7.2 and 7.3) ══════

/**
 * The unexpired rows of knowledge_compartment_grants for one source, in a
 * fixed order, at most the cap plus one so an over-cap table is refused rather
 * than truncated. Read inside the exporter's REPEATABLE READ snapshot.
 */
export async function readLifecycleCompartmentGrants(queryable: Queryable, sourceId: string): Promise<CompartmentGrantRow[]> {
  const rows = await queryable.query(
    `SELECT project_id, subject_type, subject_id, operation, consent_ref, approval_id
       FROM knowledge_compartment_grants
      WHERE source_id = $1 AND (expires_at IS NULL OR expires_at > now())
      ORDER BY project_id, subject_type, subject_id, operation LIMIT $2`, [sourceId, LIFECYCLE_COMPARTMENT_GRANT_CAP + 1]);
  return rows.rows.map((row) => ({
    project_id: String(row.project_id), subject_type: row.subject_type, subject_id: String(row.subject_id),
    operation: row.operation, consent_ref: String(row.consent_ref), approval_id: row.approval_id ? String(row.approval_id) : null,
  }));
}

/** The rows of knowledge_personal_consents for one source, in a fixed order. */
export async function readLifecyclePersonalConsents(queryable: Queryable, sourceId: string): Promise<Consent[]> {
  const rows = await queryable.query(
    `SELECT owner_id, reader_id, consent_ref FROM knowledge_personal_consents
      WHERE source_id = $1 ORDER BY owner_id, reader_id LIMIT 100001`, [sourceId]);
  return rows.rows.map((row) => ({ owner_id: String(row.owner_id), reader_id: String(row.reader_id), consent_ref: String(row.consent_ref) }));
}

/** The approval-made writer-list rows of one source: account and approval, unexpired. */
async function readLifecycleSharedWriterApprovals(queryable: Queryable, sourceId: string): Promise<Array<{ accountId: string; approvalId: string }>> {
  const rows = await queryable.query(
    `SELECT account_id, approval_id FROM knowledge_shared_writers
      WHERE source_id = $1 AND scope = 'organisation' AND approval_id IS NOT NULL
        AND (expires_at IS NULL OR expires_at > now())`, [sourceId]);
  return rows.rows.map((row) => ({ accountId: String(row.account_id), approvalId: String(row.approval_id) }));
}

/** The audit name of the carry-over (the family's first audit action, D4 F43). */
export const LIFECYCLE_IMPORT_AUDIT_ACTION = 'knowledge.lifecycle.import';
/** The audit resource the carry-over and its selection record are filed under. */
export const LIFECYCLE_IMPORT_RESOURCE_TYPE = 'knowledge_source';
/** The decide stamp is applied_at; the snapshot that first carries a row adds this
 * many generations of grace before the row is marked stalled (about 5 minutes at 15 s). */
export const LIFECYCLE_STALL_GENERATIONS = 20;

/** Whether this source's configuration rows were carried over into the core tables. */
export async function lifecycleImportRecorded(queryable: Queryable, sourceId: string): Promise<boolean> {
  const rows = await queryable.query(
    `SELECT 1 FROM audit_events WHERE action = $1 AND resource_type = $2 AND resource_id = $3 LIMIT 1`,
    [LIFECYCLE_IMPORT_AUDIT_ACTION, LIFECYCLE_IMPORT_RESOURCE_TYPE, sourceId]);
  return rows.rows.length > 0;
}

/**
 * THE CARRY-OVER (E308; section 7.3 (i)-(ii)). Every projectGrants entry of a
 * configuration `validateLifecycleConfig` admitted becomes one
 * knowledge_compartment_grants row with its consent_ref preserved, no approval
 * and added_by `system`; every personalConsents entry one
 * knowledge_personal_consents row. A Project the board does not hold (the
 * snapshot never emits it either) is skipped, so the read-back compares what
 * both sides emit. Replay-safe (ON CONFLICT DO NOTHING). Runs in the caller's
 * transaction and returns the row counts it found or wrote.
 */
export async function importLifecycleConfig(client: Queryable, c: LifecycleExportConfig): Promise<{ grants: number; consents: number }> {
  let grants = 0;
  for (const project of c.projectGrants) {
    const exists = await client.query('SELECT 1 FROM projects WHERE id::text = $1', [project.projectId]);
    if (exists.rows.length === 0) continue;
    for (const grant of project.grants) {
      await client.query(
        `INSERT INTO knowledge_compartment_grants
           (source_id, project_id, subject_type, subject_id, operation, consent_ref, approval_id, added_by)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, 'system')
         ON CONFLICT (source_id, project_id, subject_type, subject_id, operation) DO NOTHING`,
        [c.sourceId, project.projectId, grant.subject_type, grant.subject_id, grant.operation, grant.consent_ref]);
      grants += 1;
    }
  }
  let consents = 0;
  for (const consent of c.personalConsents) {
    await client.query(
      `INSERT INTO knowledge_personal_consents (source_id, owner_id, reader_id, consent_ref, added_by)
       VALUES ($1, $2, $3, $4, 'system')
       ON CONFLICT (source_id, owner_id, reader_id) DO NOTHING`,
      [c.sourceId, consent.owner_id, consent.reader_id, consent.consent_ref]);
    consents += 1;
  }
  return { grants, consents };
}

/**
 * THE READ-BACK (section 7.3 (iii)): the snapshot emitted from the core tables
 * must equal, byte for byte, the snapshot the configuration would have
 * emitted, element by element (projects[].grants and personal_consents), each
 * side in the canonical order. Anything else refuses LIFECYCLE_EXPORT_REFUSED:
 * the carry-over changed nothing, or nothing is exported. Returns the digest
 * and the row count the import audit records.
 */
export function lifecycleImportReadBack(fromConfig: LifecyclePayload, fromTables: LifecyclePayload): { digest: string; rowCount: number } {
  const canonical = (payload: LifecyclePayload) => JSON.stringify({
    projects: payload.projects.map((p) => ({ id: p.id, grants: canonicalGrants(p.grants as Grant[]) })),
    personal_consents: canonicalConsents(payload.personal_consents),
  });
  const expected = canonical(fromConfig);
  if (canonical(fromTables) !== expected) return fail('payload_invalid');
  return {
    digest: crypto.createHash('sha256').update(expected).digest('hex'),
    rowCount: fromTables.projects.reduce((n, p) => n + p.grants.length, 0) + fromTables.personal_consents.length,
  };
}

/**
 * The live export selection, per source (section 4.2's KNOWLEDGE_NOT_EXPORTED
 * reads it). Recorded by THIS process each time a generation is written, from
 * the configuration it validated, so a change request is refused at filing and
 * at decide when its subject Account or a named Project lies outside what the
 * exporter would carry. A process that exports nothing has no record, and a
 * knowledge change is then refused: nothing it could approve would be exported.
 */
export interface LifecycleSelection {
  sourceId: string;
  accountSelection: 'explicit' | 'all-human';
  projectSelection: 'explicit' | 'all-projects';
  accountIds: ReadonlySet<string>;
  projectIds: ReadonlySet<string>;
  recordedAt: string;
}
const selections = new Map<string, LifecycleSelection>();
export function recordLifecycleSelection(c: LifecycleExportConfig, at: Date = new Date()): LifecycleSelection {
  const selection: LifecycleSelection = {
    sourceId: c.sourceId,
    accountSelection: c.accountSelection ?? 'explicit',
    projectSelection: c.projectSelection ?? 'explicit',
    accountIds: new Set(c.accountIds.map((id) => id.toLowerCase())),
    projectIds: new Set(c.projectIds.map((id) => id.toLowerCase())),
    recordedAt: at.toISOString(),
  };
  selections.set(c.sourceId.toLowerCase(), selection);
  return selection;
}
export function lifecycleSelectionFor(sourceId: string): LifecycleSelection | null {
  return selections.get(String(sourceId).toLowerCase()) ?? null;
}

/**
 * Card 4ab89a3c (PIN S1, owner ruling E901): in-process pin status recorded per
 * source and for the exporter process. Accepted state digests are recorded at
 * configuration validation so the write guard and status readers know what the
 * host accepted even while renewals are refused; lastGoodRenewalAt and
 * lastRefusalReason carry non-secret health and refusal diagnostics (L3).
 */
export interface LifecyclePinStatus {
  sourceId: string;
  pinMode: 'state-digest' | 'revision';
  acceptedServiceStates: readonly string[];
  acceptedStateCount: number;
  expectedServiceRevision: string | null;
  currentServiceState: string | null;
  configValid: boolean;
  validatedAt: string;
  lastGoodRenewalAt: string | null;
  lastRefusalAt: string | null;
  lastRefusalReason: LifecycleRefusalReason | null;
  staleSinceAt: string | null;
}

export interface LifecycleExporterPinStatus {
  configured: boolean;
  lastValidatedSourceId: string | null;
  configValid: boolean;
  validatedAt: string | null;
  lastGoodRenewalAt: string | null;
  lastRefusalAt: string | null;
  lastRefusalReason: LifecycleRefusalReason | null;
}

/**
 * Lifecycle pin race design, slice S2 (Option E #3, §4, owner ruling E901):
 * maximum age of the exporter's in-memory validation snapshot (two 15 s ticks)
 * before writes to a guarded knowledge source fail closed with
 * `503 LIFECYCLE_STATE_UNKNOWN`.
 */
export const LIFECYCLE_PIN_STATUS_MAX_AGE_MS = 30_000;

/**
 * Lifecycle pin race design, slice S3 (Option E #3, §4, Q4 A, owner ruling E901):
 * maximum age (three 15 s ticks, `> 45_000 ms`) since a configured source's last
 * good lifecycle snapshot renewal (or initial monitoring validation before its
 * first renewal) before `staleSinceAt` latches once for that lapse and surfaces
 * one owner action item. Distinct from `LIFECYCLE_PIN_STATUS_MAX_AGE_MS` (30 s).
 */
export const LIFECYCLE_STALE_SNAPSHOT_THRESHOLD_MS = 45_000;

const lifecyclePinStatuses = new Map<string, LifecyclePinStatus>();
const lifecycleMonitoringStartedAt = new Map<string, string>();
let exporterPinState: {
  lastValidatedSourceId: string | null;
  configValid: boolean;
  validatedAt: string | null;
  lastGoodRenewalAt: string | null;
  lastRefusalAt: string | null;
  lastRefusalReason: LifecycleRefusalReason | null;
} = {
  lastValidatedSourceId: null,
  configValid: false,
  validatedAt: null,
  lastGoodRenewalAt: null,
  lastRefusalAt: null,
  lastRefusalReason: null,
};

function isExporterConfigured(): boolean {
  return Boolean(process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG);
}

function computeLatchedStaleSinceAt(
  key: string,
  record: Pick<LifecyclePinStatus, 'staleSinceAt' | 'lastGoodRenewalAt' | 'validatedAt'>,
  at: Date,
): string | null {
  if (!isExporterConfigured()) return null;
  if (record.staleSinceAt !== null) return record.staleSinceAt;
  const anchorIso = record.lastGoodRenewalAt ?? lifecycleMonitoringStartedAt.get(key) ?? record.validatedAt;
  const anchorMs = Date.parse(anchorIso);
  if (!Number.isFinite(anchorMs)) return at.toISOString();
  if (at.getTime() - anchorMs > LIFECYCLE_STALE_SNAPSHOT_THRESHOLD_MS) {
    return at.toISOString();
  }
  return null;
}

function ensureStaleSinceLatched(key: string, record: LifecyclePinStatus, now: Date): LifecyclePinStatus {
  if (!isExporterConfigured()) {
    if (record.staleSinceAt === null) return record;
    return { ...record, staleSinceAt: null };
  }
  if (record.staleSinceAt !== null) return record;
  const latched = computeLatchedStaleSinceAt(key, record, now);
  if (latched === null) return record;
  const updated: LifecyclePinStatus = {
    ...record,
    staleSinceAt: latched,
  };
  lifecyclePinStatuses.set(key, updated);
  return updated;
}

function snapshotPinStatus(record: LifecyclePinStatus): LifecyclePinStatus {
  return {
    ...record,
    acceptedServiceStates: Object.freeze([...record.acceptedServiceStates]),
  };
}

export function recordLifecyclePinValidation(c: LifecycleExportConfig, at: Date = new Date()): LifecyclePinStatus {
  const key = c.sourceId.toLowerCase();
  const nowIso = at.toISOString();
  if (!lifecycleMonitoringStartedAt.has(key)) {
    lifecycleMonitoringStartedAt.set(key, nowIso);
  }
  const previous = lifecyclePinStatuses.get(key);
  const lastGoodRenewalAt = previous?.lastGoodRenewalAt ?? null;
  const staleSinceAt = computeLatchedStaleSinceAt(
    key,
    {
      staleSinceAt: previous?.staleSinceAt ?? null,
      lastGoodRenewalAt,
      validatedAt: nowIso,
    },
    at,
  );
  const states = c.acceptedServiceStates ? Object.freeze([...c.acceptedServiceStates]) : Object.freeze([] as string[]);
  const next: LifecyclePinStatus = {
    sourceId: key,
    pinMode: c.acceptedServiceStates ? 'state-digest' : 'revision',
    acceptedServiceStates: states,
    acceptedStateCount: states.length,
    expectedServiceRevision: c.expectedServiceRevision ?? null,
    currentServiceState: previous?.currentServiceState ?? null,
    configValid: true,
    validatedAt: nowIso,
    lastGoodRenewalAt,
    lastRefusalAt: previous?.lastRefusalAt ?? null,
    lastRefusalReason: previous?.lastRefusalReason ?? null,
    staleSinceAt,
  };
  lifecyclePinStatuses.set(key, next);
  exporterPinState = {
    lastValidatedSourceId: key,
    configValid: true,
    validatedAt: nowIso,
    lastGoodRenewalAt: next.lastGoodRenewalAt,
    lastRefusalAt: next.lastRefusalAt,
    lastRefusalReason: next.lastRefusalReason,
  };
  return snapshotPinStatus(next);
}

export function recordLifecyclePinRenewal(
  sourceId: string,
  details: { currentServiceState?: string | null; at?: Date } = {},
): LifecyclePinStatus | null {
  const key = String(sourceId).toLowerCase();
  const now = details.at ?? new Date();
  const nowIso = now.toISOString();
  const existing = lifecyclePinStatuses.get(key);
  if (!existing) return null;
  lifecycleMonitoringStartedAt.set(key, nowIso);
  const updated: LifecyclePinStatus = {
    ...existing,
    currentServiceState: details.currentServiceState !== undefined ? details.currentServiceState : existing.currentServiceState,
    lastGoodRenewalAt: nowIso,
    lastRefusalAt: null,
    lastRefusalReason: null,
    staleSinceAt: null,
  };
  lifecyclePinStatuses.set(key, updated);
  if (exporterPinState.lastValidatedSourceId === key) {
    exporterPinState = {
      ...exporterPinState,
      lastGoodRenewalAt: nowIso,
      lastRefusalAt: null,
      lastRefusalReason: null,
    };
  }
  return snapshotPinStatus(updated);
}

export function recordLifecyclePinRefusal(
  reason: LifecycleRefusalReason,
  details: { sourceId?: string | null; currentServiceState?: string | null; configValid?: boolean; at?: Date } = {},
): LifecyclePinStatus | null {
  const now = details.at ?? new Date();
  const nowIso = now.toISOString();
  const targetKey = details.sourceId
    ? String(details.sourceId).toLowerCase()
    : exporterPinState.lastValidatedSourceId;
  const configValid = details.configValid ?? exporterPinState.configValid;
  exporterPinState = {
    ...exporterPinState,
    configValid,
    lastRefusalAt: nowIso,
    lastRefusalReason: reason,
  };
  if (!targetKey) return null;
  const existing = lifecyclePinStatuses.get(targetKey);
  if (!existing) return null;
  const staleSinceAt = computeLatchedStaleSinceAt(targetKey, existing, now);
  const updated: LifecyclePinStatus = {
    ...existing,
    configValid,
    currentServiceState: details.currentServiceState !== undefined ? details.currentServiceState : existing.currentServiceState,
    lastRefusalAt: nowIso,
    lastRefusalReason: reason,
    staleSinceAt,
  };
  lifecyclePinStatuses.set(targetKey, updated);
  return snapshotPinStatus(updated);
}

export function lifecyclePinStatusFor(sourceId: string, now: Date = new Date()): LifecyclePinStatus | null {
  const key = String(sourceId).toLowerCase();
  const found = lifecyclePinStatuses.get(key);
  if (!found) return null;
  return snapshotPinStatus(ensureStaleSinceLatched(key, found, now));
}

export function listStaleLifecyclePinStatuses(now: Date = new Date()): LifecyclePinStatus[] {
  if (!isExporterConfigured()) return [];
  const stale: LifecyclePinStatus[] = [];
  for (const [key, record] of lifecyclePinStatuses.entries()) {
    const checked = ensureStaleSinceLatched(key, record, now);
    if (checked.staleSinceAt !== null) {
      stale.push(snapshotPinStatus(checked));
    }
  }
  stale.sort((a, b) => Date.parse(a.staleSinceAt!) - Date.parse(b.staleSinceAt!) || a.sourceId.localeCompare(b.sourceId));
  return stale;
}

export function lifecycleExporterPinStatus(): LifecycleExporterPinStatus {
  return {
    configured: isExporterConfigured(),
    lastValidatedSourceId: exporterPinState.lastValidatedSourceId,
    configValid: exporterPinState.configValid,
    validatedAt: exporterPinState.validatedAt,
    lastGoodRenewalAt: exporterPinState.lastGoodRenewalAt,
    lastRefusalAt: exporterPinState.lastRefusalAt,
    lastRefusalReason: exporterPinState.lastRefusalReason,
  };
}

export function resetLifecyclePinStatusForTests(): void {
  lifecyclePinStatuses.clear();
  lifecycleMonitoringStartedAt.clear();
  exporterPinState = {
    lastValidatedSourceId: null,
    configValid: false,
    validatedAt: null,
    lastGoodRenewalAt: null,
    lastRefusalAt: null,
    lastRefusalReason: null,
  };
}

export type LifecyclePinMode = LifecyclePinStatus['pinMode'];

export interface LifecyclePinStatusView {
  configured: boolean;
  pinMode: LifecyclePinMode | null;
  currentServiceState: string | null;
  acceptedServiceStates: string[];
  acceptedStateCount: number;
  lastGoodRenewalAt: string | null;
  lastRefusalReason: LifecycleRefusalReason | null;
  lastRefusalAt: string | null;
  staleSinceAt: string | null;
}

export function readLifecyclePinStatusView(sourceId: string, now: Date = new Date()): LifecyclePinStatusView {
  const pin = lifecyclePinStatusFor(sourceId, now);
  const configured = pin !== null || lifecycleSelectionFor(sourceId) !== null;
  return {
    configured,
    pinMode: pin ? pin.pinMode : null,
    currentServiceState: pin ? pin.currentServiceState : null,
    acceptedServiceStates: pin ? [...pin.acceptedServiceStates] : [],
    acceptedStateCount: pin ? pin.acceptedStateCount : 0,
    lastGoodRenewalAt: pin ? pin.lastGoodRenewalAt : null,
    lastRefusalReason: pin ? pin.lastRefusalReason : null,
    lastRefusalAt: pin ? pin.lastRefusalAt : null,
    staleSinceAt: pin ? pin.staleSinceAt : null,
  };
}

export interface LifecycleWriteGuardInput {
  serviceId: string;
  isKnowledgeSource: boolean;
  resultingStateDigest: string | null;
  dryRun?: boolean;
  allowDeliberateStop?: boolean;
  now?: Date;
}

export type LifecycleWriteGuardDecision =
  | {
      ok: true;
      guarded: boolean;
      lifecycleStateDigest: string | null;
      lifecycleStateAccepted: boolean | null;
      deliberateStopUsed: boolean;
    }
  | {
      ok: false;
      status: 409 | 503;
      code: 'LIFECYCLE_STATE_NOT_ACCEPTED' | 'LIFECYCLE_STATE_UNKNOWN';
      message: string;
      lifecycleStateDigest: string | null;
    };

function isPinValidationFresh(validatedAt: string | null, now: Date): boolean {
  if (!validatedAt) return false;
  const parsed = Date.parse(validatedAt);
  if (!Number.isFinite(parsed)) return false;
  const ageMs = now.getTime() - parsed;
  return ageMs >= -5_000 && ageMs <= LIFECYCLE_PIN_STATUS_MAX_AGE_MS;
}

/**
 * Evaluate the PIN S2 write refusal guard for descriptor publish and
 * owner-plane updates (Option E #3, Q1 E, Q2 A, Q5 A / E901 §4).
 */
export function evaluateLifecycleWriteGuard(input: LifecycleWriteGuardInput): LifecycleWriteGuardDecision {
  const now = input.now ?? new Date();
  const exporter = lifecycleExporterPinStatus();
  if (!exporter.configured) {
    return {
      ok: true,
      guarded: false,
      lifecycleStateDigest: input.resultingStateDigest,
      lifecycleStateAccepted: null,
      deliberateStopUsed: false,
    };
  }

  const normalizedId = String(input.serviceId).toLowerCase();
  const globalValidAndFresh =
    exporter.configValid &&
    Boolean(exporter.lastValidatedSourceId) &&
    isPinValidationFresh(exporter.validatedAt, now);

  if (!globalValidAndFresh) {
    const targetsGuardedSource =
      input.isKnowledgeSource ||
      exporter.lastValidatedSourceId === normalizedId ||
      lifecyclePinStatuses.has(normalizedId);
    if (!targetsGuardedSource) {
      return {
        ok: true,
        guarded: false,
        lifecycleStateDigest: input.resultingStateDigest,
        lifecycleStateAccepted: null,
        deliberateStopUsed: false,
      };
    }
    if (input.dryRun) {
      return {
        ok: true,
        guarded: true,
        lifecycleStateDigest: input.resultingStateDigest,
        lifecycleStateAccepted: null,
        deliberateStopUsed: false,
      };
    }
    return {
      ok: false,
      status: 503,
      code: 'LIFECYCLE_STATE_UNKNOWN',
      message: 'Lifecycle state unknown, try again in 15 seconds',
      lifecycleStateDigest: input.resultingStateDigest,
    };
  }

  if (exporter.lastValidatedSourceId !== normalizedId) {
    return {
      ok: true,
      guarded: false,
      lifecycleStateDigest: input.resultingStateDigest,
      lifecycleStateAccepted: null,
      deliberateStopUsed: false,
    };
  }

  const pin = lifecyclePinStatuses.get(normalizedId) ?? null;
  if (!pin || !pin.configValid || !isPinValidationFresh(pin.validatedAt, now)) {
    if (input.dryRun) {
      return {
        ok: true,
        guarded: true,
        lifecycleStateDigest: input.resultingStateDigest,
        lifecycleStateAccepted: null,
        deliberateStopUsed: false,
      };
    }
    return {
      ok: false,
      status: 503,
      code: 'LIFECYCLE_STATE_UNKNOWN',
      message: 'Lifecycle state unknown, try again in 15 seconds',
      lifecycleStateDigest: input.resultingStateDigest,
    };
  }

  // Transition invariance (E901 §4 / Q5 A): legacy expectedServiceRevision
  // configs (acceptedServiceStates unset -> pinMode === 'revision') remain
  // completely unaffected and are never blocked under acceptedServiceStates.
  if (pin.pinMode === 'revision') {
    return {
      ok: true,
      guarded: false,
      lifecycleStateDigest: input.resultingStateDigest,
      lifecycleStateAccepted: null,
      deliberateStopUsed: false,
    };
  }

  const accepted =
    input.resultingStateDigest !== null &&
    pin.acceptedServiceStates.includes(input.resultingStateDigest);

  if (input.dryRun) {
    return {
      ok: true,
      guarded: true,
      lifecycleStateDigest: input.resultingStateDigest,
      lifecycleStateAccepted: accepted,
      deliberateStopUsed: false,
    };
  }

  if (accepted) {
    return {
      ok: true,
      guarded: true,
      lifecycleStateDigest: input.resultingStateDigest,
      lifecycleStateAccepted: true,
      deliberateStopUsed: false,
    };
  }

  if (input.allowDeliberateStop === true) {
    return {
      ok: true,
      guarded: true,
      lifecycleStateDigest: input.resultingStateDigest,
      lifecycleStateAccepted: false,
      deliberateStopUsed: true,
    };
  }

  recordLifecyclePinRefusal('service_state_not_accepted', { sourceId: normalizedId, at: now });
  const digestLabel = input.resultingStateDigest ?? 'none (no published descriptor)';
  return {
    ok: false,
    status: 409,
    code: 'LIFECYCLE_STATE_NOT_ACCEPTED',
    message: `Lifecycle state ${digestLabel} is not in acceptedServiceStates; stage ${digestLabel} in the host lifecycle exporter configuration before applying this change`,
    lifecycleStateDigest: input.resultingStateDigest,
  };
}

/**
 * Card 08792425 (two-way registration, the default-store design's choice C7):
 * the PUBLIC half of the lifecycle signing key this process signs a source's
 * snapshot with, recorded per source each time a generation is signed. The
 * return bundle the Services page offers carries it, so the installer can pin
 * it. Only the public JWK is kept: the private key never leaves the exporter's
 * own read, and a process that exports nothing for a source has no record, so
 * the page says so instead of inventing a key.
 */
export interface LifecyclePublicKey { sourceId: string; kid: string; jwk: Record<string, string>; recordedAt: string }
const lifecyclePublicKeys = new Map<string, LifecyclePublicKey>();
export function recordLifecyclePublicKey(sourceId: string, kid: string, key: crypto.KeyObject, at: Date = new Date()): LifecyclePublicKey {
  const exported = crypto.createPublicKey(key).export({ format: 'jwk' }) as Record<string, unknown>;
  const jwk: Record<string, string> = { kty: String(exported.kty), crv: String(exported.crv), x: String(exported.x), kid, alg: 'EdDSA', use: 'sig' };
  const record: LifecyclePublicKey = { sourceId, kid, jwk, recordedAt: at.toISOString() };
  lifecyclePublicKeys.set(sourceId.toLowerCase(), record);
  return record;
}
export function lifecyclePublicKeyFor(sourceId: string): LifecyclePublicKey | null {
  return lifecyclePublicKeys.get(String(sourceId).toLowerCase()) ?? null;
}
/** The subject Accounts and Projects a selection leaves out (empty lists: all inside). */
export function lifecycleSelectionMisses(selection: LifecycleSelection, input: { accountIds: string[]; projectIds: string[] }): { accounts: string[]; projects: string[] } {
  return {
    accounts: selection.accountSelection === 'all-human' ? [] : input.accountIds.filter((id) => !selection.accountIds.has(id.toLowerCase())),
    projects: selection.projectSelection === 'all-projects' ? [] : input.projectIds.filter((id) => !selection.projectIds.has(id.toLowerCase())),
  };
}

/** What one generation will carry, and what its commit must record. */
export interface PreparedLifecycleGeneration {
  payload: LifecyclePayloadWithRepositories;
  /** RM-1: each repository record's export status this generation (`exported` or `omitted:<reason>`). */
  repositoryStatuses?: Map<string, string>;
  /** Set on the generation that carries the configuration over (section 7.3 (iii)). */
  importReadBack: { digest: string; rowCount: number } | null;
  /** The change-request approvals whose core rows this payload carries. */
  carriedApprovalIds: string[];
  /** Card 4ab89a3c: canonical state digest of the Service row read in this snapshot. */
  currentServiceState?: string | null;
}

/**
 * Read one generation's rows and build its payload FROM THE CORE TABLES. On the
 * first generation for a source the configuration's rows are carried over
 * first, in their own committed transaction, and the payload is then checked
 * against the configuration-derived one (the read-back), which refuses unless
 * they are equal. `client` is the exporter's locked connection; nothing here
 * touches a file, so the live suite drives it with a fixture configuration.
 */
export async function prepareLifecycleGeneration(
  client: Queryable, c: LifecycleExportConfig, generation: number, now: number,
): Promise<PreparedLifecycleGeneration> {
  const imported = await lifecycleImportRecorded(client, c.sourceId);
  if (!imported) {
    await client.query('BEGIN');
    try {
      await importLifecycleConfig(client, c);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  let rows: LifecycleRows;
  let writerApprovals: Array<{ accountId: string; approvalId: string }>;
  let repositoryRows: RepositoryExportRows;
  try {
    await client.query("SET LOCAL statement_timeout = '5s'");
    const source=await client.query('SELECT s.*, v.descriptor, v.content_hash AS descriptor_content_hash, v.retired_at AS descriptor_retired_at FROM services s LEFT JOIN service_descriptor_versions v ON v.service_id=s.id AND v.version=s.current_descriptor_version WHERE s.id=$1',[c.sourceId]);
    if(source.rows.length!==1)return fail('service_not_found');
    const accounts=await client.query(c.accountSelection==='all-human'
      ? "SELECT id,display_name,handle,status,kind,role,parent_principal_id FROM principals WHERE kind='human' ORDER BY id LIMIT 10001"
      : 'SELECT id,display_name,handle,status,kind,role,parent_principal_id FROM principals WHERE id=ANY($1::uuid[]) ORDER BY id LIMIT 10001',c.accountSelection==='all-human'?[]:[c.accountIds]);
    const projects=await client.query(c.projectSelection==='all-projects'
      ? 'SELECT id,name,status,owner_principal_id FROM projects ORDER BY id LIMIT 10001'
      : 'SELECT id,name,status,owner_principal_id FROM projects WHERE id=ANY($1::uuid[]) ORDER BY id LIMIT 10001',c.projectSelection==='all-projects'?[]:[c.projectIds]);
    const groups=await client.query('SELECT id FROM groups WHERE id=ANY($1::uuid[]) ORDER BY id LIMIT 10001',[source.rows[0].knowledge_relevant_groups??[]]);
    const groupSpaces=await readLifecycleGroupSpaces(client);
    const ownerIds=[...new Set(projects.rows.map((p)=>p.owner_principal_id?String(p.owner_principal_id):'').filter(Boolean))];
    const projectGroupStewards=await readLifecycleProjectGroupStewards(client,ownerIds);
    const derivedProjectGrants=await readLifecycleProjectDerivedAccess(client,projects.rows.map((p)=>String(p.id)));
    const sharedWriters=await readLifecycleSharedWriters(client,c.sourceId);
    const compartmentGrants=await readLifecycleCompartmentGrants(client,c.sourceId);
    const personalConsents=await readLifecyclePersonalConsents(client,c.sourceId);
    writerApprovals=await readLifecycleSharedWriterApprovals(client,c.sourceId);
    // RM-1: the repository section's rows, in the same consistent snapshot.
    repositoryRows=await readRepositoryExportRows(client,c.sourceId);
    rows={source:source.rows[0],accounts:accounts.rows.map(stringIds),projects:projects.rows.map(stringIds),groups:groups.rows.map(stringIds),
      groupSpaces,projectGroupStewards,derivedProjectGrants,sharedWriters,compartmentGrants,personalConsents};
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  const base=createLifecyclePayload(c,rows,generation,now);
  const currentServiceState = c.acceptedServiceStates
    ? computeServiceRowStateDigest(rows.source)
    : tryComputeServiceRowStateDigest(rows.source);
  const { payload, statuses: repositoryStatuses }=withRepositorySection(base,repositoryRows);
  const importReadBack=imported ? null
    : lifecycleImportReadBack(createLifecyclePayload(c,{...rows,compartmentGrants:undefined,personalConsents:undefined},generation,now),payload);
  // The approvals whose rows this payload CARRIES: a compartment row of an
  // emitted Project whose subject survived the F3 filter, a writer-list row of
  // an emitted writer.
  const carried=new Set<string>();
  const emitted=new Set(payload.projects.flatMap((p)=>p.grants.map((g)=>`${p.id}:${g.subject_type}:${g.subject_id}:${g.operation}`)));
  for(const row of rows.compartmentGrants??[]){
    if(row.approval_id&&emitted.has(`${row.project_id}:${row.subject_type}:${row.subject_id}:${row.operation}`))carried.add(row.approval_id);
  }
  const writers=new Set(payload.shared_writers[0].accounts);
  for(const row of writerApprovals)if(writers.has(row.accountId))carried.add(row.approvalId);
  return {payload,importReadBack,carriedApprovalIds:[...carried].sort(),repositoryStatuses,currentServiceState};
}

function stringIds<T extends { id: unknown }>(row: T): T { return { ...row, id: String(row.id) }; }

/**
 * After the snapshot of `generation` is durably written: record the carry-over
 * (once, as the audit row `knowledge.lifecycle.import {generation, rowCount,
 * digest}` with the selection the configuration carries, section 7.3 (iii) and
 * (v)); stamp every change-request approval carried for the FIRST time with
 * its generation and the ledger row `approval.applied {generation}` (it never
 * touches applied_at, which the decide stamped, section 2.3 (d)); mark a row
 * that no generation carried within LIFECYCLE_STALL_GENERATIONS of its decide
 * `export: stalled` with `approval.export_stalled`; and record the live
 * selection for the request door.
 */
export async function commitLifecycleGeneration(
  queryable: Queryable, c: LifecycleExportConfig, generation: number, prepared: PreparedLifecycleGeneration,
): Promise<{ applied: string[]; stalled: string[] }> {
  if (prepared.importReadBack) {
    await auditService.record({
      action: LIFECYCLE_IMPORT_AUDIT_ACTION, actor: { handle: 'system', authMethod: 'system' },
      resourceType: LIFECYCLE_IMPORT_RESOURCE_TYPE, resourceId: c.sourceId,
      metadata: {
        generation, rowCount: prepared.importReadBack.rowCount, digest: prepared.importReadBack.digest,
        sourceConfigVersion: c.sourceConfigVersion,
        selection: {
          accountSelection: c.accountSelection ?? 'explicit', projectSelection: c.projectSelection ?? 'explicit',
          accountCount: c.accountIds.length, projectCount: c.projectIds.length,
        },
      },
    }, queryable);
  }
  const applied = prepared.carriedApprovalIds.length === 0 ? [] : (await queryable.query(
    `UPDATE approvals SET applied_effect = COALESCE(applied_effect, '{}'::jsonb) || jsonb_build_object('generation', $2::bigint),
            updated_at = NOW()
      WHERE id = ANY($1::uuid[]) AND kind = 'change' AND status = 'approved' AND applied_at IS NOT NULL
        AND NOT (COALESCE(applied_effect, '{}'::jsonb) ? 'generation')
      RETURNING id`, [prepared.carriedApprovalIds, generation])).rows.map((row) => String(row.id));
  for (const approvalId of applied) {
    await queryable.query(
      `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
       VALUES ($1, 'approval.applied', NULL, 'system', $2::jsonb)`,
      [approvalId, JSON.stringify({ kind: 'change', generation, sourceId: c.sourceId })]);
  }
  const stalled = (await queryable.query(
    `UPDATE approvals SET applied_effect = COALESCE(applied_effect, '{}'::jsonb) || '{"export":"stalled"}'::jsonb,
            updated_at = NOW()
      WHERE kind = 'change' AND status = 'approved' AND applied_at IS NOT NULL
        AND target_type IN ('knowledge.compartment', 'knowledge.shared_writer')
        AND applied_effect->>'sourceId' = $1
        AND applied_at < NOW() - make_interval(secs => $2::int * 15)
        AND NOT (COALESCE(applied_effect, '{}'::jsonb) ? 'generation')
        AND NOT (COALESCE(applied_effect, '{}'::jsonb) ? 'export')
      RETURNING id`, [c.sourceId, LIFECYCLE_STALL_GENERATIONS])).rows.map((row) => String(row.id));
  for (const approvalId of stalled) {
    await queryable.query(
      `INSERT INTO approval_events (approval_id, action, actor_principal_id, actor_handle, metadata)
       VALUES ($1, 'approval.export_stalled', NULL, 'system', $2::jsonb)`,
      [approvalId, JSON.stringify({
        kind: 'change', sourceId: c.sourceId, generation,
        reason: "not exported: the subject or a Project left the exporter's selection",
      })]);
  }
  // RM-1 (design section 4.3): each repository record's export status, written
  // when it changed, with one audit row per change, for the status page.
  if (prepared.repositoryStatuses && prepared.repositoryStatuses.size > 0) {
    await commitRepositoryStatuses(queryable, prepared.repositoryStatuses, generation, async (input) => {
      await auditService.record({
        action: REPOSITORY_EXPORT_AUDIT_ACTION, actor: { handle: 'system', authMethod: 'system' },
        resourceType: 'knowledge_repository', resourceId: input.recordId,
        metadata: { exportStatus: input.exportStatus, generation: input.generation, sourceId: c.sourceId },
      }, queryable);
    });
  }
  recordLifecycleSelection(c);
  return { applied, stalled };
}

export async function exportKnowledgeLifecycle(configPath:string):Promise<{generation:number;accounts:number;projects:number;groups:number}> {
  let refusalRecorded = false;
  const recordTickRefusal = (
    reason: LifecycleRefusalReason,
    details: { sourceId?: string | null; currentServiceState?: string | null; configValid?: boolean } = {},
  ): void => {
    refusalRecorded = true;
    recordLifecyclePinRefusal(reason, details);
  };
  // Configuration authority must be root-owned, outside agent-writable workspaces.
  let configText: string;
  try {
    if(fs.lstatSync(configPath).uid!==0)return fail('config_unreadable');
    configText=privateText(configPath,true);
  } catch (error) {
    recordTickRefusal(extractRefusalReason(error, 'config_unreadable'), { configValid: false });
    throw error;
  }
  let parsedConfig: unknown;
  try {
    parsedConfig=parseLifecycleJson(configText);
  } catch (error) {
    recordTickRefusal('config_malformed_json', { configValid: false });
    throw error;
  }
  let c: LifecycleExportConfig;
  try {
    c=validateLifecycleConfig(parsedConfig);
  } catch (error) {
    recordTickRefusal('config_invalid', { configValid: false });
    throw error;
  }
  recordLifecyclePinValidation(c);
  try {
    if(!c.enabled)return fail('exporter_disabled');
    let keyStat: fs.Stats;
    try {
      keyStat=fs.lstatSync(c.keyRef.slice(5));
    } catch (error) {
      recordTickRefusal('signing_key_invalid', { sourceId: c.sourceId, configValid: true });
      throw error;
    }
    if(keyStat.uid!==0)return fail('signing_key_invalid');
    // Validate state ancestry before creating the lock; output shares the protected state directory.
    try {
      privateText(c.generationPath);
    } catch (error) {
      recordTickRefusal('state_storage_invalid', { sourceId: c.sourceId, configValid: true });
      throw error;
    }
    if(path.dirname(c.outputPath)!==path.dirname(c.generationPath))return fail('state_storage_invalid');
    let client;
    try {
      client=await pool.connect();
    } catch (error) {
      recordTickRefusal('database_unavailable', { sourceId: c.sourceId, configValid: true });
      throw error;
    }
    let locked=false;
    let releaseWithError=false;
    try {
      // Database session ownership is released even after SIGKILL/socket loss.
      // Keep it until generation and snapshot fsync complete, not just the read transaction.
      let acquired;
      try {
        acquired=await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',['knowledge-lifecycle:'+c.sourceId]);
      } catch (error) {
        recordTickRefusal('database_query_failed', { sourceId: c.sourceId, configValid: true });
        throw error;
      }
      if(acquired.rows[0]?.acquired!==true)return fail('advisory_lock_busy');
      locked=true;
      let generation: number;
      const now=Math.floor(Date.now()/1000);
      try {
        const state=parseLifecycleJson(privateText(c.generationPath)) as {generation:number;lastIat:number};
        generation=nextLifecycleGeneration(state,now);
      } catch (error) {
        recordTickRefusal(extractRefusalReason(error, 'generation_state_invalid'), { sourceId: c.sourceId, configValid: true });
        throw error;
      }
      // Card 502fb19e (E308): the rows come from the core tables; the first
      // generation carries the configuration's rows over and reads them back.
      let prepared: PreparedLifecycleGeneration;
      try {
        prepared=await prepareLifecycleGeneration(client,c,generation,now);
      } catch (error) {
        recordTickRefusal(extractRefusalReason(error, 'database_query_failed'), {
          sourceId: c.sourceId,
          currentServiceState: extractCurrentServiceState(error),
          configValid: true,
        });
        throw error;
      }
      let rereadConfig: string;
      try {
        rereadConfig=privateText(configPath,true);
      } catch (error) {
        recordTickRefusal('config_changed_during_tick', {
          sourceId: c.sourceId,
          currentServiceState: prepared.currentServiceState ?? null,
          configValid: true,
        });
        throw error;
      }
      if(rereadConfig!==configText)return fail('config_changed_during_tick', prepared.currentServiceState ?? null);
      const payload=prepared.payload;
      let key: crypto.KeyObject;
      try {
        key=crypto.createPrivateKey(privateText(c.keyRef.slice(5),true));
      } catch (error) {
        recordTickRefusal('signing_key_invalid', {
          sourceId: c.sourceId,
          currentServiceState: prepared.currentServiceState ?? null,
          configValid: true,
        });
        throw error;
      }
      if(key.asymmetricKeyType!=='ed25519')return fail('signing_key_invalid', prepared.currentServiceState ?? null);
      recordLifecyclePublicKey(c.sourceId,c.kid,key);
      // Reserve generation durably BEFORE signing; a crash may skip, never reuse.
      try {
        atomicLifecycleWrite(c.generationPath,JSON.stringify({generation,lastIat:now}));
        const token=signLifecyclePayload(payload,key,c.kid);
        atomicLifecycleWrite(c.outputPath,token);
        await commitLifecycleGeneration(client,c,generation,prepared);
      } catch (error) {
        recordTickRefusal(extractRefusalReason(error, 'snapshot_commit_failed'), {
          sourceId: c.sourceId,
          currentServiceState: prepared.currentServiceState ?? null,
          configValid: true,
        });
        throw error;
      }
      recordLifecyclePinRenewal(c.sourceId, { currentServiceState: prepared.currentServiceState ?? null });
      return {generation,accounts:payload.accounts.length,projects:payload.projects.length,groups:payload.groups.length};
    } finally {
      try {
        if(locked) {
          const released=await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released',['knowledge-lifecycle:'+c.sourceId]);
          if(released.rows[0]?.released!==true)releaseWithError=true;
        }
      } catch {releaseWithError=true;}
      client.release(releaseWithError);
    }
  } catch (error) {
    if (!refusalRecorded) {
      recordTickRefusal(extractRefusalReason(error, 'snapshot_commit_failed'), {
        sourceId: c.sourceId,
        currentServiceState: extractCurrentServiceState(error),
        configValid: true,
      });
    }
    throw error;
  }
}

export function startKnowledgeLifecycleExporter(): (()=>void) | undefined {
  const configPath=process.env.RELAYHALL_KNOWLEDGE_LIFECYCLE_CONFIG;
  if(!configPath)return undefined;
  let busy=false;
  const run=()=>{if(busy)return;busy=true;void exportKnowledgeLifecycle(configPath).catch(e=>logCaughtFailure('renew knowledge lifecycle snapshot',e)).finally(()=>{busy=false;});};
  run();const timer=setInterval(run,15000);timer.unref();return()=>clearInterval(timer);
}
