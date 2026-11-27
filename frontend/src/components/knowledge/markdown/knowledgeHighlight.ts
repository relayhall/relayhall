/**
 * CODE HIGHLIGHTING FOR THE KNOWLEDGE READER (card d1063d31, design v5 §6).
 *
 * highlight.js core plus a fixed set of languages, loaded LAZILY: the reader
 * imports this module only when a note has a fenced block in a named language,
 * so the dashboard's main chunk never carries it. Output is spans with
 * `hljs-*` classes only; it runs inside the renderer, before the sanitiser.
 * No language is auto-detected: an unknown or unnamed fence stays plain text.
 */
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import type { KnowledgeHighlighter } from './knowledgeMarkdown';

const LANGUAGES = {
  bash, c, cpp, csharp, css, diff, dockerfile, go, ini, java, javascript, json, kotlin, markdown,
  plaintext, powershell, python, rust, shell, sql, typescript, xml, yaml,
};
for (const [name, language] of Object.entries(LANGUAGES)) hljs.registerLanguage(name, language);
hljs.configure({ ignoreUnescapedHTML: true });

export const KNOWLEDGE_LANGUAGES: readonly string[] = Object.keys(LANGUAGES);

export const knowledgeHighlighter: KnowledgeHighlighter = {
  has: (language) => Boolean(hljs.getLanguage(language)),
  highlight: (language, source) => hljs.highlight(source, { language, ignoreIllegals: true }).value,
};
