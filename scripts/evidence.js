import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { outerClass } from './junit.js';
import { protocolVersion } from './identity.js';

// Display names are not unique, and a template's invocations are not
// discoverable until execution. Use Platform IDs, not XML names, for identity.
export function expectedNodes(tests) {
  const nodes = new Map();
  for (const { classname, nodes: descriptors } of tests) {
    if (!Array.isArray(descriptors) || descriptors.filter((n) => n.parent === '').length !== 1) {
      throw new Error(`Missing JUnit inventory for ${classname}`);
    }
    for (const { id, kind, parent, disabled } of descriptors) {
      if (typeof id !== 'string' || !id || nodes.has(id) || typeof parent !== 'string' ||
          (!parent && kind !== 'container') || !['container', 'generator', 'test'].includes(kind) ||
          typeof disabled !== 'boolean') {
        throw new Error(`Invalid or duplicate JUnit inventory ID: ${id}`);
      }
      nodes.set(id, { kind, parent, disabled, classname });
    }
  }
  for (const [id, node] of nodes) {
    const seen = new Set([id]);
    let parent = node.parent;
    while (parent) {
      const ancestor = nodes.get(parent);
      if (seen.has(parent) || ancestor?.kind !== 'container' || ancestor.classname !== node.classname) {
        throw new Error(`Invalid JUnit parent for ${id}`);
      }
      seen.add(parent);
      parent = ancestor.parent;
    }
  }
  return nodes;
}

function readPlan(file, nodes) {
  const records = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)).trimEnd().split(/\r?\n/);
  if (records.shift() !== `BEGIN\t${protocolVersion}` || records.pop() !== 'END') {
    throw new Error(`Incomplete JUnit listener record or incompatible protocol: ${file}`);
  }
  // A provider can launch many plans in a JVM. Only the engine ID may recur.
  const active = new Set();
  let engine;
  let state = 'new';
  for (const line of records) {
    const [event, id, kind, parent, classname, extra] = line.split('\t');
    if (!id || extra !== undefined || classname === undefined || !['test', 'container', 'generator', 'engine'].includes(kind)) {
      throw new Error('Malformed JUnit listener event');
    }
    if (kind === 'engine') {
      if (parent || classname || nodes.has(id)) throw new Error('Invalid JUnit engine metadata');
      if (event === 'START' && state === 'new') {
        engine = id;
        state = 'running';
      } else if (id === engine && event === 'SUCCESSFUL' && state === 'running') {
        if (active.size) throw new Error(`Incomplete JUnit execution: ${[...active].join(', ')}`);
        state = 'done';
      } else throw new Error(`Unexpected Jupiter engine outcome: ${event}`);
      continue;
    }
    if (state !== 'running' || (parent && !active.has(parent))) {
      throw new Error(`JUnit event outside its parent: ${id}`);
    }
    if (event === 'REGISTER') {
      const source = nodes.get(parent);
      if (source?.kind !== 'generator' || source.classname !== classname || kind === 'container' || nodes.has(id) || id === engine) {
        throw new Error(`Unexpected dynamic registration: ${id}`);
      }
      nodes.set(id, { classname, kind, parent, disabled: false });
      source.registered = true;
      continue;
    }
    const node = nodes.get(id);
    if (!node || node.kind !== kind || node.parent !== parent || node.classname !== classname || node.outcome) {
      throw new Error(`Unexpected or duplicate JUnit ID: ${id} (${classname})`);
    }
    if (event === 'START') {
      if (active.has(id) || node.disabled) throw new Error(`Unexpected JUnit start: ${id}`);
      active.add(id);
    } else if (event === 'SKIPPED') {
      if (!node.disabled || active.has(id)) throw new Error(`Unexplained JUnit skip: ${id}`);
      node.outcome = event;
    } else {
      if (event === 'ABORTED' || !['SUCCESSFUL', 'FAILED'].includes(event) || !active.delete(id)) {
        throw new Error(`Invalid JUnit outcome ${event}: ${id}`);
      }
      if (kind !== 'test' && event === 'FAILED') throw new Error(`Failed JUnit container: ${id}`);
      node.outcome = event;
    }
  }
  if (state !== 'done') throw new Error('Incomplete JUnit listener plan');
}

// Surefire can collapse a disabled container to one skipped case per
// nested class. It must never contribute a successful execution.
export function validateEvidence(dir, tests, suites) {
  const nodes = expectedNodes(tests);
  const folder = join(dir, 'events');
  const files = readdirSync(folder);
  if (!files.length) throw new Error('Missing JUnit listener output');
  for (const file of files) {
    if (!file.endsWith('.tsv')) throw new Error(`Unexpected listener file: ${file}`);
    readPlan(join(folder, file), nodes);
  }
  const counts = new Map(tests.map(({ classname }) => [classname, {
    passed: 0, failed: 0, skipped: 0, extraSkips: 0,
  }]));
  const parents = new Set([...nodes.values()].map((n) => n.parent));
  for (const [id, node] of nodes) {
    if (!node.outcome) {
      let ancestor = nodes.get(node.parent);
      while (ancestor && ancestor.outcome !== 'SKIPPED') ancestor = nodes.get(ancestor.parent);
      if (ancestor) {
        if (!parents.has(id)) {
          ancestor.leaves = (ancestor.leaves ?? 0) + 1;
        }
        continue;
      }
      throw new Error(`Missing JUnit execution: ${id} (${node.classname})`);
    }
  }
  for (const [id, node] of nodes) {
    if (!node.outcome) continue;
    const tally = counts.get(node.classname);
    if (node.kind === 'test') {
      if (node.outcome === 'SUCCESSFUL') tally.passed++;
      else if (node.outcome === 'FAILED') tally.failed++;
      else tally.skipped++;
    } else if (node.outcome === 'SKIPPED') {
      // Providers may collapse skipped descendants, but each disabled
      // container must account for at least one skip and at most its leaves.
      tally.skipped++;
      tally.extraSkips += Math.max(0, (node.leaves ?? 0) - 1);
    } else if (node.kind === 'generator' && !node.registered) {
      throw new Error(`No registered invocations for ${id}`);
    }
  }
  for (const suite of suites) {
    for (const test of suite.cases) {
      const tally = counts.get(outerClass(test.classname));
      if (!tally) throw new Error(`Unassigned XML case: ${test.classname}`);
      if (test.outcome === 'passed') tally.passed--;
      else if (test.outcome === 'skipped') tally.skipped--;
      else tally.failed--;
    }
  }
  for (const [name, tally] of counts) {
    if (tally.passed || tally.failed || tally.skipped > 0 || tally.skipped < -tally.extraSkips) {
      throw new Error(`JUnit listener and XML outcomes disagree for ${name}`);
    }
  }
}
