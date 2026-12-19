/**
 * ClearCall Pre-Production Preflight Audit (`scripts/preflight-check.mjs`)
 *
 * Uses ONLY built-in Node modules (zero external/runtime dependencies) to validate:
 *   1. Manifest & Zero-Egress Audit
 *   2. Rovo Skill & MCP Audit
 *   3. Frontend-to-Backend Contract Audit
 *   4. Custom UI CSP & Bundle Audit
 *
 * Exits with code 1 if any single check fails.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const results = [];

function record(group, label, passed, detail = '') {
  results.push({ group, label, passed: Boolean(passed), detail });
  const icon = passed ? 'PASS' : 'FAIL';
  const suffix = detail ? ` — ${detail}` : '';
  console.log(`[${icon}] ${group} :: ${label}${suffix}`);
}

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function walkFiles(dirPath, extensions = ['.js', '.jsx', '.ts', '.tsx']) {
  const out = [];
  if (!fs.existsSync(dirPath)) {
    return out;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Extract the indented block belonging to a top-level YAML key (e.g. `permissions`, `app`).
 */
function extractTopLevelBlock(yaml, key) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^${key}\\s*:`).test(line));
  if (start === -1) {
    return '';
  }
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
      break;
    }
    block.push(line);
  }
  return block.join('\n');
}

/**
 * Extract an indented child block by key name and exact leading indentation count.
 */
function extractChildBlock(blockText, key, indentSpaces) {
  const lines = blockText.split(/\r?\n/);
  const targetPrefix = ' '.repeat(indentSpaces) + `${key}:`;
  const start = lines.findIndex((line) => line.trimEnd() === targetPrefix || line.startsWith(`${targetPrefix} `));
  if (start === -1) {
    return '';
  }
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      out.push(line);
      continue;
    }
    const leading = line.match(/^ */)[0].length;
    if (leading <= indentSpaces) {
      break;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Extract simple YAML list string values (`- value`).
 */
function extractListItems(blockText) {
  const items = [];
  for (const line of blockText.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+(['"]?)([^'"#]+?)\1\s*$/);
    if (match) {
      items.push(match[2].trim());
    }
  }
  return items;
}

function sameSortedSet(actual, expected) {
  const a = [...new Set(actual)].sort();
  const b = [...new Set(expected)].sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// ---------------------------------------------------------------------------
// 1. Manifest & Zero-Egress Audit
// ---------------------------------------------------------------------------
console.log('\n=== 1. Manifest & Zero-Egress Audit ===');
const manifestPath = path.join(ROOT, 'manifest.yml');
const manifestExists = fs.existsSync(manifestPath);
record('Manifest', 'manifest.yml exists', manifestExists);

let manifest = '';
let actionKeys = [];
let functionHandlers = [];

if (manifestExists) {
  manifest = readText('manifest.yml');
  const permissionsBlock = extractTopLevelBlock(manifest, 'permissions');
  const hasExternalPermission = /^\s*external\s*:/m.test(permissionsBlock);
  record(
    'Manifest',
    'Zero permissions.external entries',
    !hasExternalPermission,
    hasExternalPermission ? 'Found permissions.external in manifest.yml' : 'Zero egress verified'
  );

  const appBlock = extractTopLevelBlock(manifest, 'app');
  const appIdMatch = appBlock.match(/^\s*id\s*:\s*(\S+)\s*$/m);
  const appId = appIdMatch ? appIdMatch[1] : '';
  const validAppId = /^ari:cloud:ecosystem::app\/[0-9a-f-]{36}$/i.test(appId);
  record('Manifest', 'Valid app.id ARI', validAppId, appId || 'missing');

  const runtimeMatch = appBlock.match(/^\s*name\s*:\s*(\S+)\s*$/m);
  const runtimeName = runtimeMatch ? runtimeMatch[1] : '';
  record('Manifest', 'Runtime is nodejs22.x', runtimeName === 'nodejs22.x', runtimeName || 'missing');

  const modulesBlock = extractTopLevelBlock(manifest, 'modules');
  const functionBlock = extractChildBlock(modulesBlock, 'function', 2);
  functionHandlers = [...functionBlock.matchAll(/handler\s*:\s*([A-Za-z0-9_./-]+)/g)].map(
    (m) => m[1]
  );

  record(
    'Manifest',
    'Manifest declares function handlers',
    functionHandlers.length > 0,
    `${functionHandlers.length} handler(s)`
  );

  const missingExports = [];
  const moduleCache = new Map();
  for (const handlerRef of functionHandlers) {
    const dotIdx = handlerRef.lastIndexOf('.');
    if (dotIdx <= 0) {
      missingExports.push(`${handlerRef} (invalid format)`);
      continue;
    }
    const modName = handlerRef.slice(0, dotIdx);
    const exportName = handlerRef.slice(dotIdx + 1);
    const modPath = path.join(ROOT, 'src', `${modName}.js`);
    if (!fs.existsSync(modPath)) {
      missingExports.push(`${handlerRef} (missing ${modPath})`);
      continue;
    }
    if (!moduleCache.has(modPath)) {
      moduleCache.set(modPath, require(modPath));
    }
    const modExports = moduleCache.get(modPath);
    if (typeof modExports[exportName] !== 'function') {
      missingExports.push(`${handlerRef} (export "${exportName}" is ${typeof modExports[exportName]})`);
    }
  }

  record(
    'Manifest',
    'All manifest function handlers exported by src/index.js',
    missingExports.length === 0,
    missingExports.length === 0 ? functionHandlers.join(', ') : missingExports.join('; ')
  );

  // Capture action keys for Audit #2
  const actionBlock = extractChildBlock(modulesBlock, 'action', 2);
  actionKeys = [...actionBlock.matchAll(/^\s{4}-\s+key\s*:\s*([A-Za-z0-9_-]+)\s*$/gm)].map(
    (m) => m[1]
  );
}

// ---------------------------------------------------------------------------
// 2. Rovo Skill & MCP Audit
// ---------------------------------------------------------------------------
console.log('\n=== 2. Rovo Skill & MCP Audit ===');
const skillPath = path.join(ROOT, 'skills', 'renewal-readiness-playbook', 'SKILL.md');
const skillExists = fs.existsSync(skillPath);
record('Rovo', 'skills/renewal-readiness-playbook/SKILL.md exists', skillExists);
record('Rovo', 'Manifest declares 4 action keys', actionKeys.length === 4, actionKeys.join(', '));

if (skillExists) {
  const skillText = readText('skills/renewal-readiness-playbook/SKILL.md');
  const lineCount = skillText.split(/\r?\n/).length;
  record('Rovo', 'SKILL.md line count <= 500', lineCount <= 500, `${lineCount} lines`);

  const fmMatch = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  record('Rovo', 'SKILL.md has valid YAML frontmatter', Boolean(fmMatch));
  if (fmMatch) {
    const fm = fmMatch[1];
    const nameMatch = fm.match(/^name\s*:\s*(.+)\s*$/m);
    const skillName = nameMatch ? nameMatch[1].trim() : '';
    record(
      'Rovo',
      'SKILL.md frontmatter name is renewal-readiness-playbook',
      skillName === 'renewal-readiness-playbook',
      skillName || 'missing'
    );

    const descMatch = fm.match(/^description\s*:\s*(.+)\s*$/m);
    const skillDesc = descMatch ? descMatch[1].trim() : '';
    record(
      'Rovo',
      'SKILL.md frontmatter description >= 50 chars',
      skillDesc.length >= 50,
      `${skillDesc.length} chars`
    );

    const allowedMatch = fm.match(/^allowed-tools\s*:\s*(.+)\s*$/m);
    const allowedTools = allowedMatch
      ? allowedMatch[1].trim().split(/\s+/).filter(Boolean)
      : [];
    record(
      'Rovo',
      'SKILL.md allowed-tools matches all 4 action keys',
      sameSortedSet(allowedTools, actionKeys),
      allowedTools.join(', ')
    );
  }
}

if (manifest) {
  const modulesBlock = extractTopLevelBlock(manifest, 'modules');
  const mcpBlock = extractChildBlock(modulesBlock, 'rovo:mcp', 2);
  const mcpToolsBlock = extractChildBlock(mcpBlock, 'tools', 6);
  const mcpTools = extractListItems(mcpToolsBlock);
  record(
    'Rovo',
    'rovo:mcp tools match exact 4 action keys',
    sameSortedSet(mcpTools, actionKeys),
    mcpTools.join(', ')
  );

  const agentBlock = extractChildBlock(modulesBlock, 'rovo:agent', 2);
  const agentActionsBlock = extractChildBlock(agentBlock, 'actions', 6);
  const agentActions = extractListItems(agentActionsBlock);
  record(
    'Rovo',
    'rovo:agent actions match exact 4 action keys',
    sameSortedSet(agentActions, actionKeys),
    agentActions.join(', ')
  );

  const skillModuleBlock = extractChildBlock(modulesBlock, 'rovo:skill', 2);
  const skillToolsBlock = extractChildBlock(skillModuleBlock, 'tools', 8);
  const skillTools = extractListItems(skillToolsBlock);
  record(
    'Rovo',
    'rovo:skill dependencies.tools match exact 4 action keys',
    sameSortedSet(skillTools, actionKeys),
    skillTools.join(', ')
  );
}

// ---------------------------------------------------------------------------
// 3. Frontend-to-Backend Contract Audit
// ---------------------------------------------------------------------------
console.log('\n=== 3. Frontend-to-Backend Contract Audit ===');
const indexSrc = readText('src/index.js');
const definedResolvers = new Set(
  [...indexSrc.matchAll(/resolver\.define\(\s*['"]([A-Za-z0-9_-]+)['"]/g)].map((m) => m[1])
);
record(
  'Contract',
  'src/index.js defines resolvers',
  definedResolvers.size > 0,
  [...definedResolvers].join(', ')
);

const uiFiles = walkFiles(path.join(ROOT, 'static', 'ui', 'src'));
const invokedResolvers = new Map();
for (const file of uiFiles) {
  const src = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file);
  for (const match of src.matchAll(/\b(?:invoke|invokeResolver)\(\s*['"]([A-Za-z0-9_-]+)['"]/g)) {
    const name = match[1];
    if (!invokedResolvers.has(name)) {
      invokedResolvers.set(name, []);
    }
    invokedResolvers.get(name).push(rel);
  }
}

const missingResolvers = [];
for (const [name, refs] of invokedResolvers.entries()) {
  if (!definedResolvers.has(name)) {
    missingResolvers.push(`${name} (called in ${refs.join(', ')})`);
  }
}

record(
  'Contract',
  'Frontend invokes resolve to defined backend resolvers',
  invokedResolvers.size > 0 && missingResolvers.length === 0,
  missingResolvers.length === 0
    ? [...invokedResolvers.keys()].join(', ')
    : `Missing: ${missingResolvers.join('; ')}`
);

// ---------------------------------------------------------------------------
// 4. Custom UI CSP & Bundle Audit
// ---------------------------------------------------------------------------
console.log('\n=== 4. Custom UI CSP & Bundle Audit ===');
const distDir = path.join(ROOT, 'static', 'ui', 'dist');
const distHtmlPath = path.join(distDir, 'index.html');
const distIconPath = path.join(distDir, 'icon.svg');

record('UI Bundle', 'static/ui/dist/index.html exists', fs.existsSync(distHtmlPath));
record('UI Bundle', 'static/ui/dist/icon.svg exists', fs.existsSync(distIconPath));

if (fs.existsSync(distHtmlPath)) {
  const html = fs.readFileSync(distHtmlPath, 'utf8');

  const hasModuleScript = /<script\b[^>]*\btype\s*=\s*['"]?module['"]?/i.test(html);
  record('UI Bundle', 'ZERO type="module" scripts in dist/index.html', !hasModuleScript);

  const hasCrossorigin = /\bcrossorigin\b/i.test(html);
  record('UI Bundle', 'ZERO crossorigin attributes in dist/index.html', !hasCrossorigin);

  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  const inlineScripts = scriptTags.filter((m) => {
    const attrs = m[1] || '';
    const body = (m[2] || '').trim();
    const hasSrc = /\bsrc\s*=\s*['"][^'"]+['"]/i.test(attrs);
    return !hasSrc || body.length > 0;
  });
  record(
    'UI Bundle',
    'ZERO inline <script> tags in dist/index.html',
    inlineScripts.length === 0,
    `${scriptTags.length} external local script tag(s)`
  );

  const externalHtmlUrls = [
    ...html.matchAll(/(?:src|href)\s*=\s*['"](https?:\/\/[^'"]+)['"]/gi)
  ].map((m) => m[1]);
  record(
    'UI Bundle',
    'ZERO http(s) external asset URLs in dist/index.html',
    externalHtmlUrls.length === 0,
    externalHtmlUrls.join(', ')
  );

  const localRefs = [...html.matchAll(/(?:src|href)\s*=\s*['"](\.\/[^'"]+)['"]/gi)].map(
    (m) => m[1]
  );
  const missingAssets = localRefs.filter(
    (ref) => !fs.existsSync(path.join(distDir, ref.replace(/^\.\//, '')))
  );
  record(
    'UI Bundle',
    'All relative asset references in dist/index.html exist',
    localRefs.length > 0 && missingAssets.length === 0,
    missingAssets.length === 0 ? localRefs.join(', ') : `Missing: ${missingAssets.join(', ')}`
  );
}

const cssAndHtmlFiles = walkFiles(distDir, ['.css', '.html']);
const externalStyleUrls = [];
for (const file of cssAndHtmlFiles) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(/url\(\s*['"]?(https?:\/\/[^'")]+)['"]?\s*\)/gi)) {
    externalStyleUrls.push(`${path.relative(ROOT, file)}: ${m[1]}`);
  }
}
record(
  'UI Bundle',
  'ZERO external http(s) url() assets in dist HTML/CSS',
  externalStyleUrls.length === 0,
  externalStyleUrls.join(', ')
);

const jsAssets = walkFiles(path.join(distDir, 'assets'), ['.js']);
const cdnHits = [];
const cdnPattern = /https?:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com)/gi;
for (const file of jsAssets) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(cdnPattern)) {
    cdnHits.push(`${path.relative(ROOT, file)}: ${m[0]}`);
  }
}
record(
  'UI Bundle',
  'ZERO external CDN links in dist/assets/*.js',
  cdnHits.length === 0,
  cdnHits.join(', ')
);

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
const passedCount = results.filter((r) => r.passed).length;
const failedCount = results.length - passedCount;

console.log('\n========================================');
console.log(`Preflight Summary: ${passedCount}/${results.length} passed, ${failedCount} failed`);
console.log('========================================\n');

if (failedCount > 0) {
  process.exit(1);
}
