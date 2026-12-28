'use strict';
/**
 * Mach service name -> launchd label, built from the simulator runtime's own launchd plists.
 * Log lines name Mach services ("failed lookup: name = com.apple.modelmanager"), simslim profiles name
 * launchd labels ("com.apple.modelmanagerd"); this map joins the two. Cached per runtime.
 */
const fs = require('node:fs');
const path = require('node:path');
const { run, STATE_DIR, readJSON, writeJSONAtomic } = require('./util');

function runtimeRoot(runtimeId) {
  const r = run('xcrun', ['simctl', 'list', 'runtimes', '-j']);
  const rt = JSON.parse(r.stdout).runtimes.find(x => x.identifier === runtimeId);
  return rt ? { root: rt.runtimeRoot, build: rt.buildversion } : null;
}

/** Top-level keys of the MachServices dict (nested option dicts are skipped). */
function machServices(plist) {
  const r = run('plutil', ['-extract', 'MachServices', 'xml1', '-o', '-', plist], { timeout: 10000 });
  if (r.code !== 0) return [];
  const out = []; let depth = 0;
  for (const tok of r.stdout.matchAll(/<(\/?)dict>|<key>([^<]+)<\/key>/g)) {
    if (tok[0] === '<dict>') depth++; else if (tok[0] === '</dict>') depth--;
    else if (depth === 1) out.push(tok[2]);
  }
  return out;
}

function label(plist) {
  const r = run('plutil', ['-extract', 'Label', 'raw', '-o', '-', plist], { timeout: 10000 });
  return r.code === 0 ? r.stdout.trim() : null;
}

function machMap(runtimeId = require('./config').loadConfig({ write: false }).runtime) {
  const rt = runtimeRoot(runtimeId); if (!rt) return {};
  const cache = path.join(STATE_DIR, `machmap-${runtimeId.split('.').pop()}-${rt.build}.json`);
  const cached = readJSON(cache, null); if (cached) return cached;
  const map = {};
  for (const dir of ['System/Library/LaunchDaemons', 'System/Library/LaunchAgents', 'Library/LaunchDaemons', 'Library/LaunchAgents']) {
    const d = path.join(rt.root, dir); let files = [];
    try { files = fs.readdirSync(d).filter(f => f.endsWith('.plist')); } catch { continue; }
    for (const f of files) {
      const p = path.join(d, f); const l = label(p); if (!l) continue;
      for (const s of machServices(p)) if (!map[s]) map[s] = l;
    }
  }
  writeJSONAtomic(cache, map);
  return map;
}

/** Resolve a logged service name to a launchd label: exact Mach service, else label-prefix heuristics. */
function labelFor(svc, map, labels) {
  if (map[svc]) return map[svc];
  if (labels.has(svc)) return svc;
  for (const l of labels) if (svc.startsWith(l + '.')) return l;
  return null;
}

module.exports = { machMap, labelFor, runtimeRoot };
