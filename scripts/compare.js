#!/usr/bin/env node
import { deepStrictEqual } from 'node:assert/strict';
import { aggregateReports } from './merge.js';

function testCases(dir) {
  const { suites } = aggregateReports(dir);
  return suites.flatMap((suite) => suite.cases.map(({ classname, name, outcome }) =>
    JSON.stringify([classname, name, outcome]))).sort();
}

const [serialDir, shardedDir] = process.argv.slice(2);
const serial = testCases(serialDir);
if (!serial.length) throw new Error('Serial Maven run produced no test cases');
deepStrictEqual(testCases(shardedDir), serial);
console.log(`All ${serial.length} test case names and outcomes match the serial Maven run.`);
