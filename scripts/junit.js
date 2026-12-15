import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SaxesParser } from 'saxes';

export function* walk(dir, issues) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (!issues) throw error;
    issues.push(`Cannot list files in ${dir}: ${error.message}`);
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path, issues);
    else if (entry.isFile()) yield path;
  }
}

export function* reportFiles(dir, issues) {
  for (const path of walk(dir, issues)) {
    if (/(?:^|[/\\])TEST-[^/\\]*\.xml$/.test(path)) yield path;
  }
}

export function loadDurationsFromJson(path) {
  if (!path) return {};
  try {
    const json = JSON.parse(readFileSync(path, 'utf8'));
    const values = json.durations ?? json;
    if (!values || typeof values !== 'object' || Array.isArray(values)) return {};
    return Object.fromEntries(Object.entries(values).filter(([, time]) => validTime(time)));
  } catch {
    return {};
  }
}

// A broken clock or corrupt cache must not dominate the entire split.
export function validTime(seconds) {
  return Number.isFinite(seconds) && seconds > 0 && seconds <= 86400;
}

export function outerClass(name) {
  return name.split('$', 1)[0];
}

export function emptyCounters() {
  return { tests: 0, failures: 0, errors: 0, skipped: 0 };
}

export function addCounters(total, counts) {
  for (const key of Object.keys(total)) total[key] += counts[key];
}

function countCases(suite) {
  const counts = emptyCounters();
  for (const test of suite.cases) {
    counts.tests++;
    if (test.outcome !== 'passed') counts[test.outcome]++;
  }
  // Surefire/Failsafe can write tests="0" on an outer class containing
  // nested cases. Positive counters may never hide missing cases or failures.
  for (const key of Object.keys(counts)) {
    if (suite.attributes[key] === undefined) continue;
    const value = Number(suite.attributes[key]);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${key} in ${suite.name}`);
    if (suite.cases.length && value > counts[key]) {
      throw new Error(`Inconsistent ${key} in ${suite.name}: declared ${value}, found ${counts[key]}`);
    }
    if (!suite.cases.length) counts[key] = value;
  }
  if (counts.failures + counts.errors + counts.skipped > counts.tests) {
    throw new Error(`Impossible test counts in ${suite.name}`);
  }
  return counts;
}

function exceptionMessage(text) {
  const message = text.split(/^[ \t]*(?:at \S+\(|Caused by:|Suppressed:|\.\.\. \d+ more)/m, 1)[0].trim();
  return message.length > 1000 ? message.slice(0, 1000) + '…' : message;
}

// Surefire usually puts the message in an attribute and the stack in the
// element body. Some reporters put both in the body, including CDATA.
function failureDetails(test, { message, type, body }) {
  const text = body.trim() || message?.trim() || '';
  const exception = type?.trim() || /^((?:[\w$]+\.)*[\w$]*(?:Exception|Error|Throwable))(?=:|$)/m.exec(text)?.[1];
  if (exception) test.type = exception.slice(0, 256);
  let reason = exceptionMessage(message?.trim() || text);
  if (exception && reason.startsWith(exception + ':')) reason = reason.slice(exception.length + 1).trim();
  if (reason && reason !== exception) test.message = reason;

  // Keep the deepest reported cause and the first frame in the test class.
  const causes = text.split(/^[ \t]*Caused by:[ \t]*/m);
  if (causes.length > 1) test.cause = exceptionMessage(causes.at(-1));
  const frames = body.matchAll(/^[ \t]*at (?:[^\s/]+\/)?([^\s(]+)\.[^.(\s]+\(([^():\r\n]+:\d+)\)/gm);
  for (const [, classname, location] of frames) {
    if (outerClass(classname) === outerClass(test.classname)) {
      test.location = location;
      break;
    }
  }
}

// Keep suite and case metadata and the discovery classpath. A Maven report
// can contain megabytes of log output, JVM properties and failure traces.
export function parseReport(xml) {
  const suites = [];
  const stack = [];
  let suite;
  let test;
  let failure;
  let testClasspath;
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new Error('DOCTYPE is not supported in JUnit reports'); });
  parser.on('opentag', ({ name, attributes }) => {
    const parent = stack.at(-1);
    stack.push(name);
    if (!parent && name !== 'testsuite' && name !== 'testsuites') {
      throw new Error('Expected a JUnit testsuite or testsuites root');
    }
    if (name === 'testsuite') {
      if ((parent && parent !== 'testsuites') || !attributes.name?.trim()) {
        throw new Error('Invalid JUnit testsuite');
      }
      suite = { name: attributes.name, time: Number(attributes.time), attributes, cases: [] };
      suites.push(suite);
    } else if (name === 'property' && parent === 'properties' && attributes.name === 'surefire.test.class.path') {
      testClasspath = attributes.value;
    } else if (name === 'testcase') {
      if (parent !== 'testsuite' || attributes.name === undefined || (!attributes.name && !attributes.classname)) {
        throw new Error('Invalid JUnit testcase');
      }
      test = {
        classname: attributes.classname ?? suite.name,
        name: attributes.name,
        outcome: 'passed',
      };
      suite.cases.push(test);
    } else if (['flakyFailure', 'flakyError', 'rerunFailure', 'rerunError'].includes(name)) {
      throw new Error(`Flaky or retried test (${name}): ${test?.classname}#${test?.name}`);
    } else if (['failure', 'error', 'skipped'].includes(name)) {
      if (parent !== 'testcase' || test.outcome !== 'passed') throw new Error(`Invalid ${name} element`);
      test.outcome = name === 'skipped' ? name : name + 's';
      if (name !== 'skipped') failure = { type: attributes.type, message: attributes.message, body: '' };
    }
  });
  function captureFailure(text) {
    if (failure) failure.body += text.slice(0, 16384 - failure.body.length);
  }
  parser.on('text', captureFailure);
  parser.on('cdata', captureFailure);
  parser.on('closetag', () => {
    const tag = stack.pop();
    if (tag === 'failure' || tag === 'error') {
      failureDetails(test, failure);
      failure = undefined;
    }
    if (tag !== 'testcase') return;
    // Surefire can emit one unnamed skip per disabled nested container.
    // Its outcome is only known after processing the testcase's children.
    const nestedSkip = test.name === '' && test.outcome === 'skipped' && /^[^$\s]+\$\S+$/.test(test.classname);
    if (!test.classname.trim() || (!test.name.trim() && !nestedSkip)) {
      throw new Error(`Invalid JUnit testcase in ${suite.name}`);
    }
  });
  parser.write(xml).close();
  if (!suites.length) throw new Error('No JUnit testsuites found');

  const durations = Object.create(null);
  const counters = emptyCounters();
  for (const entry of suites) {
    const owner = outerClass(entry.name);
    if (validTime(entry.time)) durations[owner] = (durations[owner] ?? 0) + entry.time;
    addCounters(counters, countCases(entry));
  }
  return { suites, durations, counters, testClasspath };
}

export function collectReports(reportsDir) {
  const issues = [];
  const durations = Object.create(null);
  const counters = emptyCounters();
  const suites = [];
  let files = 0;
  if (existsSync(reportsDir)) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (const path of reportFiles(reportsDir, issues)) {
      try {
        const parsed = parseReport(decoder.decode(readFileSync(path)));
        addCounters(counters, parsed.counters);
        for (const [name, time] of Object.entries(parsed.durations)) {
          durations[name] = (durations[name] ?? 0) + time;
        }
        for (const suite of parsed.suites) suites.push({ ...suite, path });
        files++;
      } catch (error) {
        issues.push(`Unreadable JUnit report ${path}: ${error.message}`);
      }
    }
  }
  return { durations, counters, files, suites, issues };
}

export function aggregateReports(reportsDir) {
  const { issues, ...result } = collectReports(reportsDir);
  if (issues.length) throw new Error(issues.join('\n'));
  return result;
}
