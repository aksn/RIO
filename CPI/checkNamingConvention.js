#!/usr/bin/env node
/**
 * checkNamingConvention.js
 * ---------------------------------------------------------------------------
 * Audits an exported SAP BTP Integration Suite iFlow project (or a folder
 * containing several of them, i.e. an Integration Package) against the
 * Rio Tinto M-ERP "SAP Integration Suite Development Guidelines and Naming
 * Conventions" document (v1.1, 29/01/26).
 *
 * Usage:
 *   node checkNamingConvention.js
 *   -> it will prompt you for the folder path to scan
 *
 * or non-interactively:
 *   node checkNamingConvention.js "C:\path\to\folder"
 *
 * No external dependencies - only Node's built-in modules (fs, path, readline).
 * Works on Windows, Mac, Linux.
 *
 * It looks for:
 *   - <name>.iflw               -> the iFlow definition (BPMN2/XML)
 *   - script/*.groovy|*.js      -> script files
 *   - mapping/*.mmap            -> message mappings
 *   - .project                  -> eclipse project descriptor (holds the iFlow name)
 *
 * and produces a console report + a naming-convention-report.md file written
 * next to the folder you scanned.
 * ---------------------------------------------------------------------------
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');

// ============================================================================
// SECTION 0: small helpers
// ============================================================================

const SEV = { ERROR: 'ERROR', WARN: 'WARNING', INFO: 'INFO' };

function walk(dir, fileList = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, fileList);
    } else {
      fileList.push(full);
    }
  }
  return fileList;
}

function isUpperCamelCase(str) {
  return /^[A-Z][A-Za-z0-9]*$/.test(str);
}
function isLowerCamelCase(str) {
  return /^[a-z][A-Za-z0-9]*$/.test(str);
}
function hasSpaces(str) {
  return /\s/.test(str);
}
function isAllCaps(word) {
  return /^[A-Z0-9]+$/.test(word) && word.length > 1;
}
// common environment / technical suffixes that must NOT appear in generic names
const ENV_TOKENS = ['PRD', 'PROD', 'QAS', 'QA', 'DEV', 'TST', 'TEST', 'UAT', 'SBX', 'CLNT', 'RP1', 'RD1'];

function containsEnvToken(str) {
  const parts = str.split(/[_\-\s]/).filter(Boolean);
  return parts.some(p => ENV_TOKENS.includes(p.toUpperCase()));
}

// Known Rio Tinto Business Unit style prefixes per the doc: must start with RT
// (RT<BU>, RT-<GPO>, or literal RTGlobal / RTCommon)
function isValidBusinessUnitSegment(seg) {
  if (!seg) return false;
  if (seg === 'RTGlobal' || seg === 'RTCommon') return true;
  if (/^RT-[A-Za-z0-9]+$/.test(seg)) return true; // GPO style, e.g. RT-MP
  if (/^RT[A-Za-z0-9]+$/.test(seg)) return true;  // Business unit style, e.g. RTA, RTMP
  return false;
}

// ============================================================================
// SECTION 1: XML helpers for the .iflw (BPMN2) file - regex based, no deps
// ============================================================================

function extractParticipants(xml) {
  const re = /<bpmn2:participant\b[^>]*\bname="([^"]+)"/g;
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

function extractMessageFlows(xml) {
  // capture name + inner extensionElements block so we can pull ComponentType (protocol)
  const re = /<bpmn2:messageFlow\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/bpmn2:messageFlow>/g;
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) {
    const [, name, body] = m;
    const typeMatch = body.match(/<key>ComponentType<\/key>\s*<value>([^<]+)<\/value>/);
    out.push({ name, protocol: typeMatch ? typeMatch[1] : null });
  }
  return out;
}

function extractSteps(xml) {
  // callActivity / serviceTask / scriptTask elements that carry a "name" attribute
  const tagRe = /<bpmn2:(callActivity|serviceTask|scriptTask)\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/bpmn2:\1>/g;
  const out = [];
  let m;
  while ((m = tagRe.exec(xml)) !== null) {
    const [, tag, name, body] = m;
    const typeMatch = body.match(/<key>activityType<\/key>\s*<value>([^<]+)<\/value>/);
    const scriptMatch = body.match(/<key>script<\/key>\s*<value>([^<]+)<\/value>/);
    out.push({
      tag,
      name,
      activityType: typeMatch ? typeMatch[1] : null,
      script: scriptMatch ? scriptMatch[1] : null,
    });
  }
  return out;
}

// ============================================================================
// SECTION 1b: header / exchange-property extraction (definitions + usages)
// ============================================================================

// Generic capture of every callActivity/serviceTask/scriptTask block with its
// full inner XML body (used to look for propertyTable/headerTable content).
function extractCallActivityBlocks(xml) {
  const tagRe = /<bpmn2:(callActivity|serviceTask|scriptTask)\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/bpmn2:\1>/g;
  const out = [];
  let m;
  while ((m = tagRe.exec(xml)) !== null) {
    out.push({ tag: m[1], name: m[2], body: m[3] });
  }
  return out;
}

// Content Modifier steps store their "Set Property"/"Set Header" rows as a
// CSV-ish block inside <key>propertyTable</key>/<key>headerTable</key>:
//   Action,Type,Value,Default,Name
//   Create,constant,someValue,,MyProperty
// Older/simple "Set Property"/"Set Header" steps may instead carry a direct
// <key>propertyName</key>/<key>headerName</key> pair - both are handled here.
function extractPropertyHeaderDefinitions(xml) {
  const activities = extractCallActivityBlocks(xml);
  const defs = [];

  activities.forEach(({ name: stepName, body }) => {
    ['propertyTable', 'headerTable'].forEach(tableKey => {
      const kind = tableKey === 'propertyTable' ? 'property' : 'header';
      const tableMatch = body.match(new RegExp(`<key>${tableKey}</key>\\s*<value>([\\s\\S]*?)</value>`));
      if (!tableMatch) return;
      const rows = tableMatch[1].split(/\r?\n/).map(r => r.trim()).filter(Boolean);
      // first row is the column header ("Action,Type,Value,Default,Name") - skip it
      rows.slice(1).forEach(row => {
        const cols = row.split(',');
        if (cols.length < 5) return;
        const [action, type, value, , propName] = cols;
        if (!propName || !propName.trim()) return;
        defs.push({
          name: propName.trim(),
          kind,
          action: (action || '').trim() || 'Create',
          type: (type || '').trim(),
          value: (value || '').trim(),
          step: stepName,
        });
      });
    });

    const singlePropMatch = body.match(/<key>propertyName<\/key>\s*<value>([^<]+)<\/value>/);
    if (singlePropMatch) {
      defs.push({ name: singlePropMatch[1].trim(), kind: 'property', action: 'Create', type: '', value: '', step: stepName });
    }
    const singleHeaderMatch = body.match(/<key>headerName<\/key>\s*<value>([^<]+)<\/value>/);
    if (singleHeaderMatch) {
      defs.push({ name: singleHeaderMatch[1].trim(), kind: 'header', action: 'Create', type: '', value: '', step: stepName });
    }
  });

  return defs;
}

// Scans the *entire* raw .iflw XML (adapters/channels, routers, mappings,
// content modifiers, etc.) for Camel-simple placeholder references such as
// ${property.MyProp}, ${header.MyHeader}, ${exchangeProperty.MyProp},
// ${in.header.MyHeader}. This is deliberately global (not scoped to one
// step) because adapter address fields, router conditions and other step
// configs all live as plain text inside the same XML.
function extractPlaceholderUsages(xml) {
  const usages = [];
  const re = /\$\{(?:in\.|out\.)?(property|header|exchangeProperty)\.([A-Za-z0-9_.\-]+)\}/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const kind = m[1].toLowerCase().startsWith('header') ? 'header' : 'property';
    usages.push({ name: m[2], kind, context: 'iFlow (adapter/router/step configuration)' });
  }
  return usages;
}

// Scans Groovy script files for exchange/message property & header get/set/
// remove calls, e.g. message.setProperty("X", ...), exchange.getProperty("X"),
// message.setHeader("Y", ...), message.getHeader("Y", ...).
function extractGroovyPropertyHeaderUsage(scriptFiles) {
  const defs = [];
  const usages = [];

  scriptFiles.forEach(fullPath => {
    if (!/\.groovy$/i.test(fullPath)) return; // JS scripts don't typically use this Camel/SAP API
    let content;
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch (e) {
      return;
    }
    const fileName = path.basename(fullPath);
    const step = `Script: ${fileName}`;

    const scan = (re, target, kind, tag) => {
      let m;
      while ((m = re.exec(content)) !== null) {
        target.push(tag === 'def'
          ? { name: m[1], kind, action: 'Create', step }
          : { name: m[1], kind, context: `Groovy script: ${fileName}${tag === 'remove' ? ' (removed)' : ''}` });
      }
    };

    scan(/\.setProperty\(\s*["']([^"']+)["']/g, defs, 'property', 'def');
    scan(/\.setHeader\(\s*["']([^"']+)["']/g, defs, 'header', 'def');
    scan(/\.getProperty\(\s*["']([^"']+)["']/g, usages, 'property', 'use');
    scan(/\.getHeader\(\s*["']([^"']+)["']/g, usages, 'header', 'use');
    scan(/\.removeProperty\(\s*["']([^"']+)["']/g, usages, 'property', 'remove');
    scan(/\.removeHeader\(\s*["']([^"']+)["']/g, usages, 'header', 'remove');
  });

  return { defs, usages };
}

// Cross-references every property/header defined (in the .iflw or in a
// Groovy script) against every place it's referenced (elsewhere in the
// .iflw - adapters, routers, other steps - or read/removed in a script).
function analyzePropertiesAndHeaders(project, xml) {
  const iflwDefs = extractPropertyHeaderDefinitions(xml);
  const { defs: groovyDefs, usages: groovyUsages } = extractGroovyPropertyHeaderUsage(project.scriptFiles);
  const iflwUsages = extractPlaceholderUsages(xml);

  const allDefs = [...iflwDefs, ...groovyDefs];
  const allUsages = [...iflwUsages, ...groovyUsages];

  const keyOf = o => `${o.kind}::${o.name}`;

  const defMap = new Map();
  allDefs.forEach(d => {
    const k = keyOf(d);
    if (!defMap.has(k)) defMap.set(k, { name: d.name, kind: d.kind, definedIn: [] });
    defMap.get(k).definedIn.push(d.step + (d.action ? ` (${d.action})` : ''));
  });

  const usageMap = new Map();
  allUsages.forEach(u => {
    const k = keyOf(u);
    if (!usageMap.has(k)) usageMap.set(k, { name: u.name, kind: u.kind, usedIn: [] });
    usageMap.get(k).usedIn.push(u.context);
  });

  const allKeys = new Set([...defMap.keys(), ...usageMap.keys()]);
  const records = [];
  allKeys.forEach(k => {
    const d = defMap.get(k);
    const u = usageMap.get(k);
    const name = (d || u).name;
    const kind = (d || u).kind;
    const definedIn = d ? [...new Set(d.definedIn)] : [];
    const usedIn = u ? [...new Set(u.usedIn)] : [];
    let status;
    if (definedIn.length && usedIn.length) status = 'used';
    else if (definedIn.length && !usedIn.length) status = 'unused';
    else status = 'undefined-locally'; // referenced but never Create'd/set within this iFlow or its scripts
    records.push({ name, kind, definedIn, usedIn, status });
  });

  records.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind.localeCompare(b.kind)));
  return records;
}

// ============================================================================
// SECTION 2: locate the relevant files inside a project folder
// ============================================================================

function findIflowProjects(rootDir) {
  // An "iFlow project" = a folder that contains a .iflw file somewhere under it.
  const allFiles = walk(rootDir);
  const iflwFiles = allFiles.filter(f => f.toLowerCase().endsWith('.iflw'));

  return iflwFiles.map(iflwPath => {
    // project root = walk up until we find a ".project" file, else use rootDir
    let dir = path.dirname(iflwPath);
    let projectRoot = rootDir;
    let dotProject = null;
    let cursor = dir;
    while (cursor && cursor.length >= rootDir.length) {
      const candidate = path.join(cursor, '.project');
      if (fs.existsSync(candidate)) {
        dotProject = candidate;
        projectRoot = cursor;
        break;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    const allProjectFiles = walk(projectRoot);
    return {
      projectRoot,
      iflwPath,
      dotProject,
      scriptFiles: allProjectFiles.filter(f => /\.(groovy|js)$/i.test(f) && f.includes(`${path.sep}script${path.sep}`)),
      mappingFiles: allProjectFiles.filter(f => f.toLowerCase().endsWith('.mmap')),
      valueMapFiles: allProjectFiles.filter(f => f.toLowerCase().endsWith('.valmap') || f.toLowerCase().endsWith('.vmap')),
      metainfo: allProjectFiles.find(f => path.basename(f) === 'metainfo.prop') || null,
    };
  });
}

// ============================================================================
// SECTION 3: rule checks
// ============================================================================

function checkFolderOrIflowName(name, findings, label) {
  // Expected: IF_<BU|RT-GPO|RTGlobal>_<BusinessObject>_[<Sender>_to_<Receiver>]_[<AdditionalInfo>]
  if (!name.startsWith('IF_')) {
    findings.push({
      severity: SEV.ERROR,
      area: label,
      item: name,
      issue: 'iFlow name must start with the "IF_" prefix (section 4.6.3).',
      suggestion: `IF_${name}`,
    });
    return;
  }

  const rest = name.substring(3); // strip "IF_"
  const segments = rest.split('_');

  // 1) Business unit segment (first segment)
  const buSegment = segments[0];
  if (!isValidBusinessUnitSegment(buSegment)) {
    findings.push({
      severity: SEV.ERROR,
      area: label,
      item: name,
      issue: `Business Unit segment "${buSegment}" is invalid. Must begin with "RT" - e.g. an RT Business Unit code, "RT-<GPO>" for a GPO, or "RTGlobal" (section 4.6.2/4.6.3).`,
      suggestion: `Replace "${buSegment}" with the correct RT-prefixed code, e.g. "RT-MP" if this belongs to the MP GPO.`,
    });
  }

  // 2) look for "_to_"/"_TO_" pattern (sender/receiver)
  const toMatch = name.match(/_([A-Za-z0-9]+)_(to|TO|To)_([A-Za-z0-9]+)_?/);
  if (toMatch) {
    if (toMatch[2] !== 'to') {
      findings.push({
        severity: SEV.WARN,
        area: label,
        item: name,
        issue: `Sender/Receiver separator "${toMatch[2]}" should be lowercase "to" per the documented examples (e.g. "RTS4_to_ANZBank").`,
        suggestion: name.replace(`_${toMatch[2]}_`, '_to_'),
      });
    }
    // check ALL-CAPS sender/receiver names (should be generic CamelCase system names, not shouted)
    [toMatch[1], toMatch[3]].forEach(sys => {
      if (isAllCaps(sys) && sys.length > 3) {
        findings.push({
          severity: SEV.WARN,
          area: label,
          item: name,
          issue: `System name "${sys}" is in ALL CAPS. Section 4.6.5 expects a generic, identifiable application name (existing SAP examples use mixed case, e.g. "ANZBank", "S4HANA") - avoid "shouting" full-caps unless that IS the established name for the system.`,
          suggestion: `Consider a mixed-case form, e.g. "${sys.charAt(0)}${sys.slice(1).toLowerCase()}".`,
        });
      }
    });
  } else {
    findings.push({
      severity: SEV.INFO,
      area: label,
      item: name,
      issue: 'No "<Sender>_to_<Receiver>" segment detected. This is optional per 4.6.3, but if the flow has a clear sender/receiver it should be included for readability.',
      suggestion: null,
    });
  }

  // 3) additional info / ticket reference should use hyphen as sub-divider, not underscore
  //    e.g. INT_00636 should read INT-00636 (readability section 4.6.1)
  const ticketMatch = name.match(/_([A-Za-z]{2,6})_(\d{3,})/);
  if (ticketMatch) {
    findings.push({
      severity: SEV.WARN,
      area: label,
      item: name,
      issue: `"${ticketMatch[1]}_${ticketMatch[2]}" looks like an identifier/ticket reference split with an underscore. Section 4.6.1 states a hyphen ("-") should be used to sub-divide within a Name/Descriptor segment, not an underscore (compare with the doc's own example "INT-00472").`,
      suggestion: name.replace(`${ticketMatch[1]}_${ticketMatch[2]}`, `${ticketMatch[1]}-${ticketMatch[2]}`),
    });
  }

  // 4) overall length check (max 120 per 4.6.3)
  if (name.length > 120) {
    findings.push({
      severity: SEV.ERROR,
      area: label,
      item: name,
      issue: `Name is ${name.length} characters long, exceeding the 120 character maximum defined in 4.6.3.`,
      suggestion: null,
    });
  }

  // 5) spaces not allowed
  if (hasSpaces(name)) {
    findings.push({
      severity: SEV.ERROR,
      area: label,
      item: name,
      issue: 'Name contains spaces - artifact names should not contain spaces.',
      suggestion: name.replace(/\s+/g, ''),
    });
  }
}

function checkParticipants(participants, findings) {
  participants.forEach(p => {
    // skip the collaboration "process" participant which usually equals the iFlow name
    if (!p || p.includes(' ')) {
      if (p && p.includes(' ')) {
        // likely the internal process participant e.g. the iflow's own name segment - still flag spaces
      }
    }
    // Management prefix check: RT_ for RT-managed systems, or no prefix at all for external ones.
    const managementPrefixMatch = p.match(/^([A-Z]+)_(.+)$/);
    if (managementPrefixMatch) {
      const [, prefix, rest] = managementPrefixMatch;
      if (prefix !== 'RT') {
        findings.push({
          severity: SEV.WARN,
          area: 'Participant / System',
          item: p,
          issue: `Management prefix "${prefix}_" is not defined by section 4.6.5. Only "RT_" (Rio Tinto-managed) is a valid prefix; externally-managed systems should have NO prefix at all.`,
          suggestion: `If this system is managed by Rio Tinto, use "RT_${rest}". If it is externally managed (e.g. a partner/vendor system like a bank), drop the prefix entirely, e.g. "${rest}".`,
        });
      }
    }
    // environment-specific token check (e.g. _PRD)
    if (containsEnvToken(p)) {
      findings.push({
        severity: SEV.ERROR,
        area: 'Participant / System',
        item: p,
        issue: 'Contains a technical/environment-specific token (e.g. PRD/QAS/DEV/TST). Section 4.6.5 explicitly says not to use technical or environment names (examples given not to use: "RP1", "ANZPRD", "RTGPCPROD").',
        suggestion: `Remove the environment token, e.g. "${p.replace(/_?(PRD|PROD|QAS|QA|DEV|TST|TEST|UAT|SBX)$/i, '')}".`,
      });
    }
  });
}

function checkChannels(messageFlows, findings) {
  // Expected: <PROTOCOL>_<SND|RCV>_<OperationDefinition>
  messageFlows.forEach(({ name, protocol }) => {
    const pattern = /^[A-Za-z0-9]+_(SND|RCV)_[A-Za-z0-9]+$/;
    if (!pattern.test(name)) {
      findings.push({
        severity: SEV.ERROR,
        area: 'Channel (Adapter)',
        item: name,
        issue: `Channel name does not follow "<Protocol>_<SND|RCV>_<OperationDefinition>" (section 4.6.6).${protocol ? ` Detected protocol: ${protocol}.` : ''}`,
        suggestion: protocol
          ? `e.g. "${protocol.toUpperCase()}_SND_<MeaningfulOperationName>" or "${protocol.toUpperCase()}_RCV_<MeaningfulOperationName>" - drop embedded system names like sender/receiver from the channel name; keep it about the operation.`
          : null,
      });
    }
  });
}

function checkSteps(steps, findings) {
  const seen = {};
  steps.forEach(({ name, activityType, script }) => {
    seen[name] = (seen[name] || 0) + 1;

    if (hasSpaces(name)) {
      findings.push({
        severity: SEV.WARN,
        area: 'iFlow Step',
        item: name,
        issue: 'Step name contains spaces. Section 4.6.13 expects a meaningful step description in camelCase, no spaces.',
        suggestion: `"${name.replace(/\s+/g, '')}"`,
      });
    }
    if (/^Groovy Script \d+$/i.test(name) || /^script\d+$/i.test(name)) {
      findings.push({
        severity: SEV.WARN,
        area: 'iFlow Step',
        item: name,
        issue: 'Generic, non-descriptive step name (auto-generated default). Section 4.6.13 requires a meaningful description of what the step does.',
        suggestion: 'Rename to describe the actual purpose, e.g. "setPayrollHeaders" or "transformPayrollPayload".',
      });
    }
  });

  Object.entries(seen).forEach(([name, count]) => {
    if (count > 1) {
      findings.push({
        severity: SEV.WARN,
        area: 'iFlow Step',
        item: name,
        issue: `Step name "${name}" is used ${count} times within the same iFlow. While the doc only strictly requires uniqueness for tenant-scoped artifacts, duplicate step names inside one flow hurt readability/traceability during monitoring.`,
        suggestion: 'Give each occurrence a distinct, purpose-specific name (e.g. append the business object or step order).',
      });
    }
  });
}

function checkScriptFiles(scriptFiles, steps, findings) {
  const referencedScripts = new Set(steps.filter(s => s.script).map(s => s.script));

  scriptFiles.forEach(fullPath => {
    const fileName = path.basename(fullPath);
    const base = fileName.replace(/\.(groovy|js)$/i, '');
    const ext = fileName.match(/\.(groovy|js)$/i)[1];

    // orphan check: file exists but is not referenced by any step in the iflw
    if (!referencedScripts.has(fileName)) {
      findings.push({
        severity: SEV.WARN,
        area: 'Script file',
        item: fileName,
        issue: 'This script file exists in the /script folder but is not referenced by any step in the .iflw. Likely an orphan file left over from development/migration (see section 4.2 - orphan files should be removed).',
        suggestion: 'Confirm whether it is still needed; if not, delete it before promoting the iFlow.',
      });
    }

    // generic/meaningless names
    if (/^script\d+$/i.test(base)) {
      findings.push({
        severity: SEV.ERROR,
        area: 'Script file',
        item: fileName,
        issue: 'Generic auto-generated script name. Section 4.6.9 requires a meaningful purpose-based name: "log<BusinessObject>_<context>" for logging scripts, or "<TypeOfScript>_<operation|purpose><BusinessObject>" for transformation scripts.',
        suggestion: `Rename to something like "groovy_setPayrollHeader" or "groovy_transformPayrollExtract".`,
      });
      return;
    }

    // ALL CAPS words in the name (e.g. RIO_, prefixes not part of the convention)
    const words = base.split(/[_\-]/).filter(Boolean);
    const capsWords = words.filter(w => isAllCaps(w) && w.length > 1 && ext.toLowerCase() !== 'js');
    if (capsWords.length) {
      findings.push({
        severity: SEV.WARN,
        area: 'Script file',
        item: fileName,
        issue: `Contains ALL-CAPS segment(s) [${capsWords.join(', ')}]. Section 4.6.9 expects lowerCamelCase for logging scripts (e.g. "logPayloadDetails") and "<TypeOfScript>_<purpose><BusinessObject>" for transformation scripts - not underscored ALL-CAPS words.`,
        suggestion: `Consider renaming, e.g. "${toLowerCamel(base)}.${ext}".`,
      });
    }

    // logging script naming
    if (/log/i.test(base) && !/^log[A-Z]/.test(base)) {
      findings.push({
        severity: SEV.WARN,
        area: 'Script file',
        item: fileName,
        issue: 'Looks like a logging script but does not follow the "log<BusinessObject>_<context>" pattern (lowerCamelCase, starting with "log").',
        suggestion: `Rename to something like "log${capitalize(stripLogWord(base))}_afterMapping.${ext}".`,
      });
    }

    // Upper CamelCase top-level names for non-logging transformation scripts (should generally be lowerCamelCase files or Type_purpose pattern)
    if (!/log/i.test(base) && !/^[a-zA-Z]+_[a-z]/.test(base) && isUpperCamelCase(base)) {
      findings.push({
        severity: SEV.INFO,
        area: 'Script file',
        item: fileName,
        issue: 'File uses Upper CamelCase. Section 4.6.9 recommends "<TypeOfScript>_<operation|purpose><BusinessObject>" (e.g. "groovy_setMessageID") for transformation scripts rather than a bare Upper CamelCase file name.',
        suggestion: `Consider "groovy_${base.charAt(0).toLowerCase()}${base.slice(1)}.${ext}".`,
      });
    }
  });

  // near-duplicate / case-clash file names (e.g. RIO_Prudential.groovy vs Rio_Prudential.groovy)
  const byLower = {};
  scriptFiles.forEach(fp => {
    const fn = path.basename(fp);
    const key = fn.toLowerCase();
    byLower[key] = byLower[key] || [];
    byLower[key].push(fn);
  });
  Object.values(byLower).forEach(group => {
    if (group.length > 1) {
      findings.push({
        severity: SEV.ERROR,
        area: 'Script file',
        item: group.join(' / '),
        issue: 'Multiple script files differ only by letter case. This is a naming-consistency risk (some file systems/tools are case-insensitive) and strongly suggests duplicated/leftover logic from copy-paste during development.',
        suggestion: 'Keep only the file actually referenced by the iFlow and delete the other(s).',
      });
    }
  });
}

function checkMappingFiles(mappingFiles, findings) {
  mappingFiles.forEach(fullPath => {
    const fileName = path.basename(fullPath);
    const base = fileName.replace(/\.mmap$/i, '');

    if (!base.startsWith('MM_') && !base.startsWith('XSL_') && !base.startsWith('ID_') && !base.startsWith('OM_')) {
      // .mmap files are message mappings -> should be MM_ prefixed per 4.6.7
      if (!/^(MM|OM|XSL|ID)_/.test(base)) {
        findings.push({
          severity: SEV.ERROR,
          area: 'Mapping',
          item: fileName,
          issue: 'Message Mapping file does not start with the "MM_" prefix required by section 4.6.7.',
          suggestion: `MM_${base}`,
        });
      }
    }

    const toMatch = base.match(/^(MM|OM|XSL|ID)_(.+)_to_(.+)$/);
    if (toMatch) {
      const [, , source, target] = toMatch;
      if (source === target) {
        findings.push({
          severity: SEV.WARN,
          area: 'Mapping',
          item: fileName,
          issue: `Source and target message are identical ("${source}"). Section 4.6.7 says when source and target are the same but a transformation is needed, use the pattern "<MappingType>_<Message>_<Transformation>" instead of "..._to_...".`,
          suggestion: `e.g. "MM_${source}_Enrichment" or "MM_${source}_FieldMapping", describing what the transformation actually does.`,
        });
      }
    } else if (!/^(MM|OM|XSL|ID)_.+_[A-Za-z0-9]+$/.test(base)) {
      findings.push({
        severity: SEV.INFO,
        area: 'Mapping',
        item: fileName,
        issue: 'Mapping name does not clearly follow either "<Type>_<Source>_to_<Target>" or "<Type>_<Message>_<Transformation>" (section 4.6.7).',
        suggestion: null,
      });
    }
  });
}

function checkOrphanMappings(mappingFiles, steps, findings) {
  const referencedMappingNames = new Set(
    steps.filter(s => s.activityType === 'Mapping').map(s => s.name)
  );
  mappingFiles.forEach(fp => {
    const base = path.basename(fp).replace(/\.mmap$/i, '');
    if (!referencedMappingNames.has(base)) {
      findings.push({
        severity: SEV.WARN,
        area: 'Mapping',
        item: path.basename(fp),
        issue: 'Mapping file exists but no step in the .iflw with a matching name/activityType=Mapping was found referencing it. Possible orphan artifact.',
        suggestion: 'Confirm it is still used; remove if not.',
      });
    }
  });
}

// small text helpers
function capitalize(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
function stripLogWord(s) {
  return s
    .split(/[_\-]/)
    .filter(w => !/^log(ging)?$/i.test(w))
    .join('_')
    .replace(/^_+|_+$/g, '');
}
function toLowerCamel(base) {
  return base
    .split(/[_\-]/)
    .filter(Boolean)
    .map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() + w.slice(1).toLowerCase() : capitalize(w.toLowerCase())))
    .join('');
}

// ============================================================================
// SECTION 4: package-level name check (if the scanned folder itself looks
// like an Integration Package rather than a single iFlow export)
// ============================================================================

function checkPackageFolderName(folderName, findings) {
  if (folderName.startsWith('IF_')) return; // it's an iFlow export, already checked above

  // Expected: <BU|RT-GPO|RTGlobal>_<IntegrationScenario>_[<InvolvedSystems>]_[<AdditionalInfo>]
  const segments = folderName.split('_');
  const buSegment = segments[0];
  if (!isValidBusinessUnitSegment(buSegment) && buSegment !== 'RTCommon') {
    findings.push({
      severity: SEV.ERROR,
      area: 'Package folder',
      item: folderName,
      issue: `Business Unit segment "${buSegment}" is invalid for an Integration Package name (section 4.6.2). Must be an RT-prefixed Business Unit code, "RT-<GPO>", "RTGlobal", or "RTCommon" for shared/reusable content.`,
      suggestion: null,
    });
  }
}

// ============================================================================
// SECTION 5: run the audit against one iFlow project
// ============================================================================

function auditProject(project) {
  const findings = [];
  const xml = fs.readFileSync(project.iflwPath, 'utf8');
  const iflwFileName = path.basename(project.iflwPath, '.iflw');
  const projectFolderName = path.basename(project.projectRoot);

  // 1) name checks (folder, .project, .iflw file name) - they should all match
  checkFolderOrIflowName(iflwFileName, findings, '.iflw file name');
  if (projectFolderName !== iflwFileName) {
    findings.push({
      severity: SEV.WARN,
      area: 'Folder name',
      item: projectFolderName,
      issue: `Project folder name ("${projectFolderName}") does not match the .iflw file name ("${iflwFileName}"). They should be identical for traceability.`,
      suggestion: null,
    });
  } else {
    // still run the full check on the folder name too in case it's the only thing scanned
  }

  if (project.dotProject) {
    const dotProjectContent = fs.readFileSync(project.dotProject, 'utf8');
    const nameMatch = dotProjectContent.match(/<name>([^<]+)<\/name>/);
    if (nameMatch && nameMatch[1] !== iflwFileName) {
      findings.push({
        severity: SEV.WARN,
        area: '.project descriptor',
        item: nameMatch[1],
        issue: `<name> in .project ("${nameMatch[1]}") does not match the .iflw file name ("${iflwFileName}").`,
        suggestion: null,
      });
    }
  }

  // 2) participants
  const participants = extractParticipants(xml).filter(p => p !== iflwFileName); // drop the "process" participant (equals iflow name)
  checkParticipants(participants, findings);

  // 3) channels
  const messageFlows = extractMessageFlows(xml);
  checkChannels(messageFlows, findings);

  // 4) steps
  const steps = extractSteps(xml);
  checkSteps(steps, findings);

  // 5) scripts
  checkScriptFiles(project.scriptFiles, steps, findings);

  // 6) mappings
  checkMappingFiles(project.mappingFiles, findings);
  checkOrphanMappings(project.mappingFiles, steps, findings);

  // 7) headers & exchange properties: defined vs. referenced, across the
  //    .iflw (content modifiers, adapters, routers, other steps) AND
  //    inside Groovy scripts.
  const propertyHeaderAudit = analyzePropertiesAndHeaders(project, xml);

  return {
    projectRoot: project.projectRoot,
    iflwFileName,
    findings,
    propertyHeaderAudit,
    stats: {
      participants: participants.length,
      channels: messageFlows.length,
      steps: steps.length,
      scripts: project.scriptFiles.length,
      mappings: project.mappingFiles.length,
      properties: propertyHeaderAudit.filter(p => p.kind === 'property').length,
      headers: propertyHeaderAudit.filter(p => p.kind === 'header').length,
    },
  };
}

// ============================================================================
// SECTION 6: report rendering
// ============================================================================

function severityIcon(sev) {
  return sev === SEV.ERROR ? '\u274c' : sev === SEV.WARN ? '\u26a0\ufe0f' : '\u2139\ufe0f';
}

function renderConsoleReport(rootDir, results) {
  console.log('\n' + '='.repeat(80));
  console.log(`  SAP INTEGRATION SUITE NAMING CONVENTION AUDIT`);
  console.log(`  Scanned: ${rootDir}`);
  console.log('='.repeat(80));

  let totalErrors = 0, totalWarnings = 0, totalInfo = 0;
  let totalUnusedProps = 0, totalUndefinedProps = 0;

  results.forEach(r => {
    console.log(`\n--- iFlow: ${r.iflwFileName} ---`);
    console.log(`    Location: ${r.projectRoot}`);
    console.log(`    Participants: ${r.stats.participants} | Channels: ${r.stats.channels} | Steps: ${r.stats.steps} | Scripts: ${r.stats.scripts} | Mappings: ${r.stats.mappings} | Properties: ${r.stats.properties || 0} | Headers: ${r.stats.headers || 0}`);

    if (r.findings.length === 0) {
      console.log('    \u2705 No naming convention issues found.');
    } else {
      r.findings
        .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === SEV.ERROR ? -1 : b.severity === SEV.ERROR ? 1 : 0))
        .forEach(f => {
          if (f.severity === SEV.ERROR) totalErrors++;
          else if (f.severity === SEV.WARN) totalWarnings++;
          else totalInfo++;

          console.log(`\n    ${severityIcon(f.severity)} [${f.severity}] ${f.area}: "${f.item}"`);
          console.log(`       Issue:      ${f.issue}`);
          if (f.suggestion) console.log(`       Suggestion: ${f.suggestion}`);
        });
    }

    if (r.propertyHeaderAudit && r.propertyHeaderAudit.length) {
      console.log(`\n    --- Headers & Exchange Properties: defined vs. used ---`);
      r.propertyHeaderAudit.forEach(p => {
        const icon = p.status === 'used' ? '\u2705' : p.status === 'unused' ? '\u26a0\ufe0f' : '\u2139\ufe0f';
        if (p.status === 'unused') totalUnusedProps++;
        if (p.status === 'undefined-locally') totalUndefinedProps++;

        console.log(`\n    ${icon} [${p.kind.toUpperCase()}] ${p.name} - ${p.status === 'used' ? 'used' : p.status === 'unused' ? 'DEFINED BUT NOT USED ELSEWHERE (possible orphan)' : 'referenced but no local Create/set found (likely set upstream - by the sender adapter, an inbound header, or a parent flow)'}`);
        console.log(`       Defined in: ${p.definedIn.length ? p.definedIn.join('; ') : '(not defined within this iFlow or its scripts)'}`);
        console.log(`       Used in:    ${p.usedIn.length ? p.usedIn.join('; ') : '(no other usage found)'}`);
      });
    }
  });

  console.log('\n' + '='.repeat(80));
  console.log(`  SUMMARY: ${totalErrors} error(s), ${totalWarnings} warning(s), ${totalInfo} info item(s) across ${results.length} iFlow(s).`);
  console.log(`  Headers/Properties: ${totalUnusedProps} possibly unused, ${totalUndefinedProps} referenced without a local definition.`);
  console.log('='.repeat(80) + '\n');

  return { totalErrors, totalWarnings, totalInfo };
}

function renderMarkdownReport(rootDir, results, summary) {
  let md = `# Naming Convention Audit Report\n\n`;
  md += `**Scanned folder:** \`${rootDir}\`\n\n`;
  md += `**Generated:** ${new Date().toISOString()}\n\n`;
  md += `**Summary:** ${summary.totalErrors} error(s), ${summary.totalWarnings} warning(s), ${summary.totalInfo} info item(s) across ${results.length} iFlow(s).\n\n`;
  md += `---\n\n`;

  results.forEach(r => {
    md += `## iFlow: \`${r.iflwFileName}\`\n\n`;
    md += `Location: \`${r.projectRoot}\`\n\n`;
    md += `Participants: ${r.stats.participants} | Channels: ${r.stats.channels} | Steps: ${r.stats.steps} | Scripts: ${r.stats.scripts} | Mappings: ${r.stats.mappings} | Properties: ${r.stats.properties || 0} | Headers: ${r.stats.headers || 0}\n\n`;

    if (r.findings.length === 0) {
      md += `✅ No naming convention issues found.\n\n`;
    } else {
      md += `| Severity | Area | Item | Issue | Suggestion |\n`;
      md += `|---|---|---|---|---|\n`;
      r.findings.forEach(f => {
        const esc = s => (s || '').toString().replace(/\|/g, '\\|').replace(/\n/g, ' ');
        md += `| ${f.severity} | ${esc(f.area)} | ${esc(f.item)} | ${esc(f.issue)} | ${esc(f.suggestion || '-')} |\n`;
      });
      md += `\n`;
    }

    if (r.propertyHeaderAudit && r.propertyHeaderAudit.length) {
      md += `### Headers & Exchange Properties: defined vs. used\n\n`;
      md += `| Type | Name | Status | Defined In | Used In |\n`;
      md += `|---|---|---|---|---|\n`;
      const esc = s => (s || '').toString().replace(/\|/g, '\\|').replace(/\n/g, ' ');
      const statusLabel = { used: '✅ Used', unused: '⚠️ Possibly unused (orphan)', 'undefined-locally': 'ℹ️ No local definition found' };
      r.propertyHeaderAudit.forEach(p => {
        md += `| ${p.kind} | ${esc(p.name)} | ${statusLabel[p.status]} | ${esc(p.definedIn.join('; ') || '-')} | ${esc(p.usedIn.join('; ') || '-')} |\n`;
      });
      md += `\n`;
    }
  });

  return md;
}

// ============================================================================
// SECTION 7: shared prompt helpers
// ============================================================================

// A single readline interface is reused for the whole program run.
// Recreating a new interface per question is unreliable with piped/non-TTY
// stdin (buffered input can be lost between interfaces), so every prompt in
// this script goes through this one instance.
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });

function ask(question) {
  return new Promise(resolve => {
    rl.question(question, answer => resolve(answer.trim()));
  });
}

function promptForFolder() {
  return ask('Enter the folder path to scan (e.g. C:\\Users\\you\\Downloads\\_namingConvention\\IF_MP_...): ')
    .then(a => a.replace(/^"(.*)"$/, '$1')); // strip wrapping quotes if pasted
}

// Reads multiple lines from stdin until the user enters a line containing
// only END (case-insensitive), so pasted multi-line report text can include
// blank lines without ending the input early. Uses the shared readline
// interface's 'line' event instead of rl.question, so it can capture many
// lines in one go.
function promptMultilineInput(promptText) {
  return new Promise(resolve => {
    console.log(promptText);
    console.log('(Paste the report entries you want applied below. When done, type END on its own line and press Enter.)\n');
    const lines = [];
    function onLine(line) {
      if (line.trim().toUpperCase() === 'END') {
        rl.removeListener('line', onLine);
        resolve(lines.join('\n'));
      } else {
        lines.push(line);
      }
    }
    rl.on('line', onLine);
  });
}

// ============================================================================
// SECTION 8: "changes" mode - parse an edited report and apply it
// ============================================================================

// Parses text shaped like this script's own console/markdown output:
//   [ICON] [SEVERITY] Area: "Item"
//      Issue:      ...
//      Suggestion: NewValue
function parseReportText(text) {
  const lines = text.split(/\r?\n/);
  const headerRe = /\[(ERROR|WARNING|INFO)\]\s*([^:]+):\s*"(.+)"\s*$/;
  const records = [];
  let current = null;

  lines.forEach(line => {
    const headerMatch = line.match(headerRe);
    if (headerMatch) {
      if (current) records.push(current);
      current = { severity: headerMatch[1], area: headerMatch[2].trim(), item: headerMatch[3].trim(), issue: null, suggestion: null };
      return;
    }
    const issueMatch = line.match(/^\s*Issue:\s*(.*)$/);
    if (issueMatch && current) { current.issue = issueMatch[1].trim(); return; }
    const suggMatch = line.match(/^\s*Suggestion:\s*(.*)$/);
    if (suggMatch && current) { current.suggestion = suggMatch[1].trim(); return; }
  });
  if (current) records.push(current);

  return records.filter(r => r.suggestion && r.suggestion !== '-' && r.suggestion.length > 0);
}

// Heuristics to detect a suggestion that is still descriptive prose or has an
// unfilled placeholder, rather than the literal final value to apply.
function isUsableValue(suggestion) {
  if (!suggestion) return false;
  if (/[<>]/.test(suggestion)) return false; // unfilled placeholder like <MeaningfulOperationName>
  if (/\//.test(suggestion) && suggestion.includes(' / ')) return false; // "A / B" style multi-option item
  const proseMarkers = ['consider', 'rename to', 'confirm', 'give each', 'keep only', 'remove the', 'drop the', 'e.g.', 'if it is', 'if this system'];
  const lower = suggestion.toLowerCase();
  if (proseMarkers.some(m => lower.includes(m))) return false;
  if (suggestion.split(/\s+/).length > 6) return false; // full sentence, not a token/filename
  return true;
}

// Groups parsed records by (area + item). If a group has more than one
// distinct suggestion, it's a conflict - the user pasted several partial
// fixes for the same original name and we can't safely combine them.
function groupAndValidate(records) {
  const groups = {};
  records.forEach(r => {
    const key = `${r.area}::${r.item}`;
    groups[key] = groups[key] || [];
    groups[key].push(r);
  });

  const applicable = [];
  const skipped = [];

  Object.values(groups).forEach(group => {
    const { area, item } = group[0];
    const distinctSuggestions = [...new Set(group.map(r => r.suggestion))];

    if (distinctSuggestions.length > 1) {
      skipped.push({
        area, item,
        reason: `Conflicting suggestions pasted for the same item: ${distinctSuggestions.map(s => `"${s}"`).join(' vs ')}. Paste back a single consolidated Suggestion line with the final value you want.`,
      });
      return;
    }

    const suggestion = distinctSuggestions[0];
    if (!isUsableValue(suggestion)) {
      skipped.push({
        area, item,
        reason: `Suggestion still looks like guidance text or has an unfilled placeholder ("${suggestion}"). Edit the Suggestion line to the exact literal value you want, then paste again.`,
      });
      return;
    }
    if (suggestion === item) {
      skipped.push({ area, item, reason: 'Suggestion is identical to the current value - nothing to change.' });
      return;
    }

    applicable.push({ area, item, suggestion });
  });

  return { applicable, skipped };
}

// Reads a file as utf8 text, returns null if it looks binary/unreadable.
function safeReadText(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    // crude binary check: presence of NUL bytes in first 4KB
    const sample = buf.slice(0, 4096);
    if (sample.includes(0)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

// Replaces every literal occurrence of oldStr with newStr across all text
// files under rootDir. Returns list of files touched.
function replaceAcrossProject(rootDir, oldStr, newStr) {
  const touched = [];
  if (!oldStr || oldStr === newStr) return touched;
  const files = walk(rootDir);
  const escaped = oldStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(escaped, 'g');

  files.forEach(f => {
    const content = safeReadText(f);
    if (content === null) return;
    if (content.includes(oldStr)) {
      const updated = content.replace(re, newStr);
      fs.writeFileSync(f, updated, 'utf8');
      touched.push(f);
    }
  });
  return touched;
}

// Finds a file directly under rootDir (recursively) whose basename (with or
// without a given extension) equals `name`.
function findFileByBaseName(rootDir, name, ext) {
  const files = walk(rootDir);
  return files.find(f => {
    const base = path.basename(f);
    if (ext) return base === `${name}${ext}` || base === name;
    return base === name;
  });
}

// Plans + (optionally) executes a single change record against the project.
// action='plan' returns a description without touching disk.
// action='apply' performs the rename(s) and text substitution.
function processChange(record, rootDir, action) {
  const { area, item, suggestion } = record;
  const log = { area, item, suggestion, steps: [], status: 'planned' };

  try {
    if (area === '.iflw file name' || area === 'Folder name' || area === '.project descriptor') {
      const iflwFile = findFileByBaseName(rootDir, item, '.iflw');
      if (!iflwFile) {
        log.status = 'skipped';
        log.steps.push(`Could not locate a .iflw file named "${item}.iflw" under ${rootDir}.`);
        return log;
      }
      const projectDir = path.dirname(path.dirname(path.dirname(path.dirname(iflwFile)))); // .../<project>/src/main/resources/scenarioflows/integrationflow/x.iflw -> project root, best effort
      const newIflwFile = path.join(path.dirname(iflwFile), `${suggestion}.iflw`);

      log.steps.push(`Rename file: ${path.basename(iflwFile)} -> ${path.basename(newIflwFile)}`);
      if (action === 'apply') fs.renameSync(iflwFile, newIflwFile);

      // rename the project root folder itself if it is named after the iFlow
      const iflwProjectRoot = fs.existsSync(path.join(rootDir, item)) ? path.join(rootDir, item) : (path.basename(rootDir) === item ? rootDir : null);
      if (iflwProjectRoot && fs.existsSync(iflwProjectRoot)) {
        const newProjectRoot = path.join(path.dirname(iflwProjectRoot), suggestion);
        log.steps.push(`Rename project folder: ${path.basename(iflwProjectRoot)} -> ${path.basename(newProjectRoot)}`);
        if (action === 'apply') {
          fs.renameSync(iflwProjectRoot, newProjectRoot);
        }
      }

      const targetForTextReplace = action === 'apply' ? (fs.existsSync(path.join(rootDir, suggestion)) ? path.join(rootDir, suggestion) : rootDir) : rootDir;
      log.steps.push(`Replace all remaining occurrences of "${item}" with "${suggestion}" across project files (.project, MANIFEST.MF, metainfo.prop, parameters.prop, and inside the .iflw XML).`);
      if (action === 'apply') {
        const touched = replaceAcrossProject(targetForTextReplace, item, suggestion);
        log.steps.push(`  -> ${touched.length} file(s) updated.`);
      }
    } else if (area === 'Mapping') {
      const oldBase = item.replace(/\.mmap$/i, '');
      const newBase = suggestion.replace(/\.mmap$/i, '');
      const mapFile = findFileByBaseName(rootDir, oldBase, '.mmap');
      if (!mapFile) {
        log.status = 'skipped';
        log.steps.push(`Could not locate mapping file "${oldBase}.mmap" under ${rootDir}.`);
        return log;
      }
      const newMapFile = path.join(path.dirname(mapFile), `${newBase}.mmap`);
      log.steps.push(`Rename file: ${path.basename(mapFile)} -> ${path.basename(newMapFile)}`);
      if (action === 'apply') fs.renameSync(mapFile, newMapFile);

      log.steps.push(`Replace all occurrences of "${oldBase}" with "${newBase}" across project files (updates the mapping step reference inside the .iflw).`);
      log.steps.push(`  \u26a0\ufe0f  This is a literal text substitution. If a step name in the .iflw already contained a different/partial prefix around "${oldBase}", you may end up with a doubled-up prefix there - open the iFlow in Web IDE afterwards and check the Message Mapping step name.`);
      if (action === 'apply') {
        const touched = replaceAcrossProject(rootDir, oldBase, newBase);
        log.steps.push(`  -> ${touched.length} file(s) updated.`);
      }
    } else if (area === 'Script file') {
      const ext = path.extname(item) || '.groovy';
      const oldBase = path.basename(item, ext);
      const newBase = path.extname(suggestion) ? path.basename(suggestion, path.extname(suggestion)) : suggestion;
      const scriptFile = findFileByBaseName(rootDir, oldBase, ext);
      if (!scriptFile) {
        log.status = 'skipped';
        log.steps.push(`Could not locate script file "${item}" under ${rootDir}.`);
        return log;
      }
      const newScriptFile = path.join(path.dirname(scriptFile), `${newBase}${ext}`);
      log.steps.push(`Rename file: ${path.basename(scriptFile)} -> ${path.basename(newScriptFile)}`);
      if (action === 'apply') fs.renameSync(scriptFile, newScriptFile);

      log.steps.push(`Replace all occurrences of "${item}" with "${newBase}${ext}" across project files (updates the step's script reference inside the .iflw).`);
      if (action === 'apply') {
        const touched = replaceAcrossProject(rootDir, item, `${newBase}${ext}`);
        log.steps.push(`  -> ${touched.length} file(s) updated.`);
      }
    } else {
      // Participant / System, Channel (Adapter), iFlow Step, Package folder, etc.
      // These are just attribute values inside the .iflw XML - plain text substitution.
      log.steps.push(`Replace all occurrences of "${item}" with "${suggestion}" across project files.`);
      if (action === 'apply') {
        const touched = replaceAcrossProject(rootDir, item, suggestion);
        log.steps.push(`  -> ${touched.length} file(s) updated.`);
        if (touched.length === 0) {
          log.status = 'skipped';
          log.steps.push(`No file contained the literal text "${item}" - nothing was changed.`);
          return log;
        }
      }
    }
  } catch (e) {
    log.status = 'error';
    log.steps.push(`Error: ${e.message}`);
    return log;
  }

  if (action === 'apply' && log.status === 'planned') log.status = 'applied';
  return log;
}

function renderChangeLog(logs, mode) {
  console.log('\n' + '='.repeat(80));
  console.log(mode === 'plan' ? '  PLANNED CHANGES (dry run - nothing has been written yet)' : '  CHANGES APPLIED');
  console.log('='.repeat(80));
  logs.forEach(l => {
    const icon = l.status === 'applied' ? '\u2705' : l.status === 'skipped' ? '\u23ed\ufe0f' : l.status === 'error' ? '\u274c' : '\ud83d\udcdd';
    console.log(`\n${icon} [${l.status.toUpperCase()}] ${l.area}: "${l.item}" -> "${l.suggestion}"`);
    l.steps.forEach(s => console.log(`    ${s}`));
  });
  console.log('\n' + '='.repeat(80) + '\n');
}

async function runChangesMode(rootDir) {
  const pasted = await promptMultilineInput('Paste the report block(s) you want applied.');
  const records = parseReportText(pasted);

  if (records.length === 0) {
    console.log('\nNo recognizable "[SEVERITY] Area: \\"Item\\"" / "Suggestion:" entries were found in the pasted text. Nothing to do.');
    return;
  }

  const { applicable, skipped } = groupAndValidate(records);

  if (skipped.length) {
    console.log('\n--- Skipped (need your input before these can be applied) ---');
    skipped.forEach(s => {
      console.log(`\n\u23ed\ufe0f  ${s.area}: "${s.item}"`);
      console.log(`    Reason: ${s.reason}`);
    });
  }

  if (applicable.length === 0) {
    console.log('\nNothing left that can be safely auto-applied. Fix the items above and paste again.\n');
    return;
  }

  const plans = applicable.map(r => processChange(r, rootDir, 'plan'));
  renderChangeLog(plans, 'plan');

  const confirm = await ask(`Apply these ${applicable.length} change(s) to files under "${rootDir}"? This will rename files and edit their contents. Type "yes" to proceed: `);
  if (confirm.toLowerCase() !== 'yes') {
    console.log('\nNo changes were made.\n');
    return;
  }

  const applied = applicable.map(r => processChange(r, rootDir, 'apply'));
  renderChangeLog(applied, 'apply');

  const logPath = path.join(rootDir, `changes-applied-${Date.now()}.md`);
  let md = `# Changes Applied\n\n**Folder:** \`${rootDir}\`\n\n**Date:** ${new Date().toISOString()}\n\n`;
  applied.forEach(l => {
    md += `## ${l.area}: \`${l.item}\` -> \`${l.suggestion}\`\n\nStatus: **${l.status}**\n\n`;
    l.steps.forEach(s => { md += `- ${s}\n`; });
    md += `\n`;
  });
  if (skipped.length) {
    md += `## Skipped items\n\n`;
    skipped.forEach(s => { md += `- **${s.area}**: \`${s.item}\` - ${s.reason}\n`; });
  }
  try {
    fs.writeFileSync(logPath, md, 'utf8');
    console.log(`Change log written to: ${logPath}`);
  } catch (e) {
    console.warn(`Could not write change log (${e.message}).`);
  }

  console.log('\nRecommendation: run this script again in "check" mode to confirm the issues are resolved and nothing new was introduced.\n');
}

// ============================================================================
// SECTION 9: "check" mode (original behaviour) + entry point
// ============================================================================

async function runCheckMode(rootDir) {
  const projects = findIflowProjects(rootDir);

  if (projects.length === 0) {
    console.error(`\n\u274c No .iflw file found anywhere under "${rootDir}". Is this a valid exported iFlow/package folder?`);
    process.exit(1);
  }

  const results = projects.map(auditProject);

  // also check the top-level folder itself as a Package name, if it isn't a single iFlow project root
  const packageFindings = [];
  const topFolderName = path.basename(rootDir);
  if (projects.length > 1 || projects[0].projectRoot !== rootDir) {
    checkPackageFolderName(topFolderName, packageFindings);
    if (packageFindings.length) {
      results.unshift({
        projectRoot: rootDir,
        iflwFileName: `(package) ${topFolderName}`,
        findings: packageFindings,
        stats: { participants: '-', channels: '-', steps: '-', scripts: '-', mappings: '-' },
      });
    }
  }

  const summary = renderConsoleReport(rootDir, results);

  const md = renderMarkdownReport(rootDir, results, summary);
  const reportPath = path.join(rootDir, 'naming-convention-report.md');
  try {
    fs.writeFileSync(reportPath, md, 'utf8');
    console.log(`Full report written to: ${reportPath}\n`);
  } catch (e) {
    console.warn(`Could not write report file (${e.message}). Console output above still applies.`);
  }
}

async function main() {
  const argFolder = process.argv[2];

  const modeAnswer = await ask(
    'What would you like to do?\n' +
    '  [1] Run naming convention check (report)\n' +
    '  [2] Apply changes from an edited report (paste the corrected Suggestion lines)\n' +
    'Enter 1 or 2: '
  );
  const mode = modeAnswer.trim() === '2' ? 'changes' : 'check';

  const rootDir = (argFolder || await promptForFolder()).replace(/^"(.*)"$/, '$1');

  if (!rootDir || !fs.existsSync(rootDir)) {
    console.error(`\n\u274c Folder not found: "${rootDir}"`);
    process.exit(1);
  }
  if (!fs.statSync(rootDir).isDirectory()) {
    console.error(`\n\u274c Not a folder: "${rootDir}"`);
    process.exit(1);
  }

  if (mode === 'changes') {
    await runChangesMode(rootDir);
  } else {
    await runCheckMode(rootDir);
  }

  rl.close();
}

main();