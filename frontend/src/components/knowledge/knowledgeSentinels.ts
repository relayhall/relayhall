import { unescapeKnowledgeTitle } from './knowledgeModel';
import { stripLeadingFrontMatterForSnippet } from './markdown/knowledgeFrontMatter';

/**
 * Unwrap backend/source untrusted-data sentinels for HUMAN Web UI rendering only.
 *
 * Security invariant: backend, MCP, and agent tool fencing remains 100% intact.
 * This module only cleans presentation strings rendered inside React text nodes
 * (never via dangerouslySetInnerHTML), handling both complete and truncated/partial
 * sentinels gracefully while leaving HTML/script-shaped content as literal plain text.
 */

const FULL_BEGIN_SENTINEL = /BEGIN_UNTRUSTED_(?:rb|DATA)_[0-9a-fA-F]+[ \t]*(?:\r?\n)?/g;
const FULL_END_SENTINEL = /(?:\r?\n)?[ \t]*END_UNTRUSTED_(?:rb|DATA)_[0-9a-fA-F]+/g;

const TRAILING_TRUNCATED_END_SENTINEL =
  /(?:^|\r?\n|[ \t]+)END_UNTR(?:U(?:S(?:T(?:E(?:D(?:_(?:r(?:b(?:_[0-9a-fA-F]*)?)?|D(?:A(?:T(?:A(?:_[0-9a-fA-F]*)?)?)?)?)?)?)?)?)?)?)?[ \t]*$/;
const TRAILING_TRUNCATED_BEGIN_SENTINEL =
  /(?:^|\r?\n|[ \t]+)BEGIN_UNTR(?:U(?:S(?:T(?:E(?:D(?:_(?:r(?:b(?:_[0-9a-fA-F]*)?)?|D(?:A(?:T(?:A(?:_[0-9a-fA-F]*)?)?)?)?)?)?)?)?)?)?)?[ \t]*$/;

export function unwrapKnowledgeSentinels(raw: string): string {
  if (!raw) return '';
  if (!raw.includes('BEGIN_UNTRUSTED_') && !raw.includes('END_UNTRUST')) {
    return raw;
  }
  let cleaned = raw
    .replace(FULL_BEGIN_SENTINEL, '')
    .replace(FULL_END_SENTINEL, '')
    .replace(TRAILING_TRUNCATED_END_SENTINEL, '')
    .replace(TRAILING_TRUNCATED_BEGIN_SENTINEL, '');
  cleaned = cleaned.replace(/^[ \t]*\r?\n/, '').replace(/\r?\n[ \t]*$/, '').trim();
  return cleaned;
}

export function cleanKnowledgeTitle(raw: string): string {
  return unwrapKnowledgeSentinels(unescapeKnowledgeTitle(unwrapKnowledgeSentinels(raw)));
}

const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
const MOC_BANNER_RE = /_?Machine-maintained navigation\s*\([^)]*\)(?:[^\r\n]*?preserved\._?|[^\r\n]*$)/gi;
const PIPED_WIKILINK_RE = /\[\[[^\]|]+\|([^\]]+)\]\]/g;
const PLAIN_WIKILINK_RE = /\[\[([^\]]+)\]\]/g;
const HEADING_PREFIX_RE = /^[ \t]*#{1,6}[ \t]+/gm;
const LIST_BULLET_RE = /^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm;
const BOLD_STAR_RE = /\*\*([^*\r\n]+)\*\*/g;
const BOLD_UNDER_RE = /__([^_\r\n]+)__/g;
const ITALIC_UNDER_RE = /(^|[\s(])_([^_\r\n]+)_($|[\s).,;:!?])/g;
const ITALIC_STAR_RE = /(^|[\s(])\*([^*\r\n]+)\*($|[\s).,;:!?])/g;
const EDGE_UNDER_START_RE = /(^|\s)_([^\s_])/g;
const EDGE_UNDER_END_RE = /([^\s_])_(\s|$)/g;

/**
 * Clean a Browse/list preview snippet for HUMAN Web UI rendering only.
 * Never used on raw Reader content or backend/MCP payloads; HTML/script-shaped
 * content remains literal plain text for React text-node escaping.
 */
export function cleanKnowledgePreviewSnippet(raw: string): string {
  if (!raw) return '';
  let text = unwrapKnowledgeSentinels(raw);
  text = text
    .replace(HTML_COMMENT_RE, ' ')
    .replace(MOC_BANNER_RE, ' ')
    .replace(PIPED_WIKILINK_RE, '$1')
    .replace(PLAIN_WIKILINK_RE, '$1')
    .replace(HEADING_PREFIX_RE, '')
    .replace(LIST_BULLET_RE, '')
    .replace(BOLD_STAR_RE, '$1')
    .replace(BOLD_UNDER_RE, '$1')
    .replace(/\*\*/g, '')
    .replace(/`+/g, '')
    .replace(ITALIC_UNDER_RE, '$1$2$3')
    .replace(ITALIC_STAR_RE, '$1$2$3')
    .replace(EDGE_UNDER_START_RE, '$1$2')
    .replace(EDGE_UNDER_END_RE, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

const RB_LINK_RE = /\[((?:\\.|[^\]\r\n])+)\]\(rb:link\/[0-9a-f-]{8,64}(?:#[^)\s]+)?\)/gi;

function cleanRbLinkLabel(_match: string, inner: string): string {
  const unescaped = inner.replace(/\\([\\\[\]])/g, '$1');
  const pipe = unescaped.indexOf('|');
  if (pipe >= 0 && unescaped.slice(pipe + 1).trim()) {
    return unescaped.slice(pipe + 1).trim();
  }
  return unescaped.trim();
}

/**
 * Clean a search-result snippet for HUMAN Web UI rendering only:
 * strips sentinels, complete or truncated leading YAML front-matter, HTML
 * comments, rb:link/* & [[...]] wrappers, heading hashes, raw emphasis/backtick
 * markers, and collapses excessive blank lines while leaving HTML payloads literal.
 */
export function cleanKnowledgeSnippet(raw: string): string {
  if (!raw) return '';
  let text = unwrapKnowledgeSentinels(raw);
  text = stripLeadingFrontMatterForSnippet(text);
  if (!text.trim()) return '';
  text = text
    .replace(HTML_COMMENT_RE, ' ')
    .replace(MOC_BANNER_RE, ' ')
    .replace(RB_LINK_RE, cleanRbLinkLabel)
    .replace(PIPED_WIKILINK_RE, '$1')
    .replace(PLAIN_WIKILINK_RE, '$1')
    .replace(HEADING_PREFIX_RE, '')
    .replace(BOLD_STAR_RE, '$1')
    .replace(BOLD_UNDER_RE, '$1')
    .replace(/\*\*/g, '')
    .replace(/`+/g, '')
    .replace(ITALIC_UNDER_RE, '$1$2$3')
    .replace(ITALIC_STAR_RE, '$1$2$3')
    .replace(EDGE_UNDER_START_RE, '$1$2')
    .replace(EDGE_UNDER_END_RE, '$1$2')
    .replace(/[ \t]+/g, ' ')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .replace(/(?:\r?\n){3,}/g, '\n\n')
    .trim();
  return text;
}
