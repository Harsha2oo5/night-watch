# Night Watch morning report, 2026-12-18

**3 upgrades safe to merge · 2 need review · 2 broken · 1 skipped**

Shift `shift-20261217220000`

## Merge these now

| Package | From → to | Branch | Tests | Why it is safe |
| --- | --- | --- | --- | --- |
| **lodash** (security fix) | 4.17.20 → 4.17.21 | night-watch/lodash-4.17.21 | 12s | Fixes CVE-2021-23337; tests pass |
| @types/node | 20.11.0 → 20.11.5 | night-watch/types-node-20.11.5 | 1m 35s | Types only; tests pass |
| zod | 3.23.7 → 3.23.8 | night-watch/zod-3.23.8 | 41s | Tests pass; patch release, no API change |

## Look at these

| Package | What changed | Risk |
| --- | --- | --- |
| chalk | Now ESM only \| needs a migration | medium |
| express | Breaking: `req.param(name)` was removed; use req.params instead of it… | high |

## Broken

| Package | Failing test or step | Likely cause | Next step |
| --- | --- | --- | --- |
| react-dom | npm install | A package it works with needs a matching version. | Upgrade the peer package in the same change. |
| webpack | build/bundle.test.ts > emits a chunk | The upgrade changed behaviour the tests rely on. | Check the new splitChunks defaults. |

## What the team remembered

- express: tests are flaky in shop (new)
- react-dom needs a peer upgrade of react (used)

## Run stats

- Shift length: 8h 0m
- Jobs: 7 done, 1 skipped
- Resumes: 1
- Model calls: 143
- Flaky tests seen: 1
- Unfinished jobs carried to the next night: 2
