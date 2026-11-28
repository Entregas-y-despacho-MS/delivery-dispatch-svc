#!/usr/bin/env node
// Availability report of the rolling 30-day window from the stored samples.
//
//   node scripts/uptime/report.mjs <samples.jsonl ...> [--exclusions file.json] [--interval seconds] [--now ISO] [--csv out.csv]
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseJsonLines, summarize, toCsv } from './lib.mjs';

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        exclusions: { type: 'string' },
        interval: { type: 'string', default: '300' },
        now: { type: 'string' },
        csv: { type: 'string' },
    },
});
if (positionals.length === 0) {
    process.stderr.write('Usage: node scripts/uptime/report.mjs <samples.jsonl ...> [--exclusions file.json] [--interval s] [--now ISO] [--csv out.csv]\n');
    process.exit(1);
}
const intervalSeconds = Number(values.interval);
if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0) {
    process.stderr.write('--interval must be a positive integer\n');
    process.exit(1);
}
const samples = positionals
    .flatMap((file) => parseJsonLines(readFileSync(file, 'utf8')))
    .sort((a, b) => a.at.localeCompare(b.at));
const exclusions = values.exclusions ? JSON.parse(readFileSync(values.exclusions, 'utf8')) : [];
if (values.csv) writeFileSync(values.csv, `﻿${toCsv(samples)}`);
process.stdout.write(`${JSON.stringify(summarize(samples, { now: values.now ?? new Date().toISOString(), intervalSeconds, exclusions }), null, 2)}\n`);
