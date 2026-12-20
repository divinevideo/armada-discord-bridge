// ABOUTME: Tests for building a reviewed capacity contract from one destination calibration run.
// ABOUTME: Synthetic reports and readbacks only; these values certify no deployment.
import { expect, test } from 'bun:test';
import { REQUIRED_CAPACITY_CASES, capacityReportHash, validateCapacityContract } from '../../packages/moderation/src/capacityContract';
import type { CapacityMeasurementReport, CapacitySample } from '../../packages/moderation/src/capacityContract';
import { createHash } from 'node:crypto';
import { buildCapacityContract, contractOutputGuard, destinationMismatches, parseContractArguments } from './capacity-contract';

const sourceSha = '1'.repeat(40), harnessSha = '2'.repeat(40), digest = 'sha256:' + '3'.repeat(64);
const image = 'registry.example/relay@' + digest;
const matrix = { version: 1, historyPoints: [0, 1, 16, 48, 64], cacheEntryWorkingSet: 64, cacheByteWorkingSet: 2097152 };
const matrixHash = createHash('sha256').update(JSON.stringify(matrix)).digest('hex');
const database = 'cnpg=postgres-clusters/postgres;image=registry.example/postgresql:18.1-test;cpus=2;memoryBytes=8589934592';

function sample(caseId: CapacitySample['caseId'], historyCount: number, extra: Partial<CapacitySample> = {}): CapacitySample {
  return { caseId, historyCount, historyBytes: historyCount * 1000, rekeyCount: 1, streamCount: 3, inFlight: 1, wallMs: 300 + historyCount, innerAdmissionMs: 100 + historyCount,
    expectedAccept: true, accepted: true, okReceived: true, persisted: true, fanout: true, lateDatabaseWrite: false, unsafeEffect: false, ...extra };
}
function rawReport(): CapacityMeasurementReport {
  return {
    version: 1, sourceSha, harnessSha, imageId: digest, platform: 'linux/amd64', resourceEnvelope: { cpus: 2, memoryBytes: 1073741824, database },
    fixtureHash: '4'.repeat(64), matrixHash, startedAt: 1000, finishedAt: 2000, emulated: false, certified: false,
    provenance: { destinationMatched: false, controllerModelVerified: false },
    cases: REQUIRED_CAPACITY_CASES.map(id => ['plugin_failure', 'sql_timeout', 'external_timeout'].includes(id)
      ? { id, status: 'measured' as const, samples: [sample(id, 1, { expectedAccept: false, accepted: false, persisted: false, fanout: false })] }
      : { id, status: 'measured' as const, samples: [sample(id, 0), sample(id, 16), sample(id, 48, { inFlight: id === 'concurrency' ? 4 : 1 }), sample(id, 60), sample(id, 61, { accepted: false, persisted: false, fanout: false, wallMs: 3100 })] }),
  };
}
function observations() {
  const resources = { limits: { cpu: '2', memory: '1Gi' }, requests: { cpu: '250m', memory: '256Mi' } };
  const claim = (name: string, volumeName: string) => ({ name, spec: { storageClassName: 'standard-rwo', volumeMode: 'Filesystem', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '20Gi' } }, volumeName } });
  return {
    version: 1, certified: false, controllerModelVerified: false, destinationMatched: false,
    relayDeployment: { namespace: 'armada-chat', name: 'concord-relay', container: 'relay', image, resources },
    relayObservations: [{ image, imageID: 'registry.example/relay@' + digest, node: 'node-a', identity: { sourceSha, platform: 'linux/amd64' }, resources: { limits: { cpu: '2', memory: '1073741824' }, requests: { cpu: '250m', memory: '268435456' } } }],
    relayStorage: { benchmark: claim('capacity-data', 'pv-benchmark'), destination: claim('concord-relay', 'pv-production') },
    measurement: { startedAt: 1000, matrixHash },
    databaseServerAddress: '10.0.0.2', databaseCluster: { namespace: 'postgres-clusters', name: 'postgres', image: 'registry.example/postgresql:18.1-test' },
    databaseObservation: { serverAddress: '127.0.0.1', serverVersion: '18.1', superuser: false, createDatabase: false, createRole: false, replication: false, bypassRls: false, ownsDatabase: true, roleMemberships: 0, populatedTables: 0, schemaPresent: true },
  };
}
const choices = { pauseHistoryCount: 40, warningHistoryCount: 30, urgentReserve: 8, maxSampleAgeMs: 30000, controllerReview: { reviewer: 'synthetic-reviewer', reference: 'https://example.invalid/review/1' } };
const identity = { sourceSha, platform: 'linux/amd64' };

test('a matching run and a named controller review produce a contract the production validator accepts', () => {
  const raw = rawReport();
  const contract = buildCapacityContract(raw, observations(), matrix, choices);
  expect(validateCapacityContract(contract, identity)).toBe(contract);
  expect(contract.measurement.provenance).toEqual({ destinationMatched: true, controllerModelVerified: true });
  // Only the two provenance flags differ from the raw run, and the raw hash is kept to show it.
  expect(contract.attestation.rawReportHash).toBe(capacityReportHash(raw));
  expect(capacityReportHash({ ...contract.measurement, provenance: raw.provenance })).toBe(capacityReportHash(raw));
  expect(contract.attestation.controllerReview).toEqual(choices.controllerReview);
  expect(contract.attestation.cache).toEqual({ entryWorkingSet: 64, byteWorkingSet: 2097152, communities: 1 });
  expect(raw.provenance.destinationMatched).toBe(false);
  // Bounds come from passing samples at or below the history maximum: pause + reserve + in-flight + 1.
  expect(contract.maxima).toEqual({ historyCount: 53, historyBytes: 48000, rekeyCount: 1, streamCount: 3, inFlight: 4, innerAdmissionMs: 148 });
  expect(contract.deadlines.observedMaxMs).toBe(348);
  expect(contract.thresholds).toEqual({ warningHistoryCount: 30, pauseHistoryCount: 40, urgentReserve: 8 });
  expect(contract.measuredAt).toBe(2000);
});

test('the contract is refused when the run did not measure the deployed destination', () => {
  expect(destinationMismatches(rawReport(), observations())).toEqual([]);
  for (const [change, reason] of [
    [(o: any) => { o.relayDeployment.image = 'registry.example/relay@sha256:' + '9'.repeat(64); }, 'deployed relay image is not the measured image'],
    [(o: any) => { o.relayObservations[0].identity.sourceSha = '8'.repeat(40); }, 'a benchmark relay reported another source or platform'],
    [(o: any) => { o.relayObservations[0].resources.limits.memory = '2Gi'; }, 'a benchmark relay ran with other resources'],
    [(o: any) => { o.relayStorage.benchmark.spec.storageClassName = 'premium-rwo'; }, 'benchmark storage does not match the relay claim'],
    [(o: any) => { o.relayStorage.benchmark.name = 'concord-relay'; }, 'benchmark storage does not match the relay claim'],
    [(o: any) => { o.databaseCluster.image = 'registry.example/postgresql:17.0'; }, 'database image differs from the measured envelope'],
    [(o: any) => { o.databaseObservation.superuser = true; }, 'benchmark database was not the isolated empty target'],
    [(o: any) => { o.databaseObservation.serverAddress = '10.9.9.9'; }, 'benchmark database was not the isolated empty target'],
    [(o: any) => { o.relayObservations = []; }, 'no relay observations'],
  ] as const) {
    const o = observations(); change(o);
    expect(destinationMismatches(rawReport(), o)).toContain(reason);
    expect(() => buildCapacityContract(rawReport(), o, matrix, choices)).toThrow(reason);
  }
});

test('the contract is refused without a named controller review or past the measured envelope', () => {
  for (const review of [{ reviewer: '', reference: 'https://example.invalid/r' }, { reviewer: 'x', reference: '' }, { reviewer: 'x', reference: 'not a link' }]) {
    expect(() => buildCapacityContract(rawReport(), observations(), matrix, { ...choices, controllerReview: review })).toThrow('controller-model review');
  }
  // The summary candidate is min(60, 61 - 1) - 8 - 4 = 48, but the history maximum must not exceed the
  // highest passing sample (60), so the usable pause is 60 - 8 - 4 - 1 = 47.
  expect(validateCapacityContract(buildCapacityContract(rawReport(), observations(), matrix, { ...choices, pauseHistoryCount: 47 }), identity).maxima.historyCount).toBe(60);
  expect(() => buildCapacityContract(rawReport(), observations(), matrix, { ...choices, pauseHistoryCount: 48 })).toThrow('above the usable maximum 47');
  expect(validateCapacityContract(buildCapacityContract(rawReport(), observations(), matrix, { ...choices, pauseHistoryCount: 36 }), identity).thresholds.pauseHistoryCount).toBe(36);
  const incomplete = rawReport(); incomplete.cases[4].status = 'unsupported';
  expect(() => buildCapacityContract(incomplete, observations(), matrix, choices)).toThrow('no measured candidate');
  const already = rawReport(); already.provenance.destinationMatched = true;
  expect(() => buildCapacityContract(already, observations(), matrix, choices)).toThrow('raw calibration report');
});

test('the cache cases must have held at least one full room, from the matrix the run actually used', () => {
  expect(() => buildCapacityContract(rawReport(), observations(), { ...matrix, cacheEntryWorkingSet: 65 }, choices)).toThrow('matrix does not match the run');
  const small = { ...matrix, cacheEntryWorkingSet: 52 }, report = rawReport();
  report.matrixHash = createHash('sha256').update(JSON.stringify(small)).digest('hex');
  const smallObservations = observations() as any; smallObservations.measurement.matrixHash = report.matrixHash;
  expect(() => buildCapacityContract(report, smallObservations, small, choices)).toThrow('cache entry working set 52 is below the history maximum 53');
  const thin = { ...matrix, cacheByteWorkingSet: 47999 }, byteReport = rawReport();
  byteReport.matrixHash = createHash('sha256').update(JSON.stringify(thin)).digest('hex');
  const thinObservations = observations() as any; thinObservations.measurement.matrixHash = byteReport.matrixHash;
  expect(() => buildCapacityContract(byteReport, thinObservations, thin, choices)).toThrow('cache byte working set 47999 is below the history byte maximum 48000');
  // A low pause is the operator's choice; the replay no longer imposes a floor.
  expect(validateCapacityContract(buildCapacityContract(rawReport(), observations(), matrix, { ...choices, pauseHistoryCount: 17, warningHistoryCount: 10 }), identity).thresholds.pauseHistoryCount).toBe(17);
});

test('readbacks missing on both sides are a mismatch, not a match', () => {
  const o = observations() as any; delete o.relayDeployment.resources; delete o.relayObservations[0].resources;
  expect(destinationMismatches(rawReport(), o)).toContain('relay resources were not recorded');
  const p = observations() as any; delete p.databaseServerAddress; delete p.databaseObservation.serverAddress;
  expect(destinationMismatches(rawReport(), p)).toContain('benchmark database was not the isolated empty target');
});

test('the contract is written only to an absolute path outside the checkout, from complete arguments', async () => {
  await expect(contractOutputGuard('contract.json', '/work/repo')).rejects.toThrow('absolute');
  await expect(contractOutputGuard('/work/repo/contract.json', '/work/repo')).rejects.toThrow('outside the checkout');
  const argv = ['report.json', 'observations.json', 'matrix.json', '/private/contract.json', '--pause=40', '--warning=30', '--reserve=8', '--reviewer=Synthetic Reviewer', '--review=https://example.invalid/r'];
  expect(parseContractArguments(argv)).toEqual({ report: 'report.json', observations: 'observations.json', matrix: 'matrix.json', output: '/private/contract.json',
    choices: { pauseHistoryCount: 40, warningHistoryCount: 30, urgentReserve: 8, maxSampleAgeMs: 30000, controllerReview: { reviewer: 'Synthetic Reviewer', reference: 'https://example.invalid/r' } } });
  expect(() => parseContractArguments(argv.filter(arg => !arg.startsWith('--reserve')))).toThrow('usage');
  expect(() => parseContractArguments(argv.slice(1))).toThrow('usage');
});

import { cachePressureReached } from './strfry-capacity';
import destinationMatrix from './capacity-matrix-destination.json';
test('calibration sums one relay\'s cache; a replay shows admission up to whichever contract bound binds first', () => {
  const points = [{ count: 1, bytes: 17000 }, { count: 16, bytes: 270000 }, { count: 48, bytes: 810000 }];
  // Calibration keeps one relay per case, so the accepted points are what its cache held.
  expect(cachePressureReached('entries', points, destinationMatrix as any, undefined)).toBe(true);
  expect(cachePressureReached('bytes', points, destinationMatrix as any, undefined)).toBe(false);
  expect(cachePressureReached('bytes', [...points, { count: 60, bytes: 1100000 }], destinationMatrix as any, undefined)).toBe(true);
  // A replay starts a fresh relay at every point, so no sum was ever held. Its case is measured
  // once bracketing has converged on the contract's boundary, whether the history count or the
  // byte maximum refused first: admission up to it, refusal one past it.
  const replay = (previousPass: number | undefined, bracketFailure: number | undefined) => ({ previousPass, bracketFailure });
  expect(cachePressureReached('bytes', points, destinationMatrix as any, replay(38, 39))).toBe(true);
  expect(cachePressureReached('bytes', points, destinationMatrix as any, replay(36, 39))).toBe(false);
  expect(cachePressureReached('entries', points, destinationMatrix as any, replay(38, undefined))).toBe(false);
  expect(cachePressureReached('entries', points, destinationMatrix as any, replay(undefined, 1))).toBe(false);
});

test('readbacks from another run are refused', () => {
  const o = observations() as any; o.measurement = { startedAt: 999, matrixHash };
  expect(destinationMismatches(rawReport(), o)).toContain('readbacks belong to another run');
  const p = observations() as any; delete p.measurement;
  expect(destinationMismatches(rawReport(), p)).toContain('readbacks belong to another run');
});

test('arguments are complete, known and positive, and the output stays out of the checkout through symlinks', async () => {
  const base = ['report.json', 'observations.json', 'matrix.json', '/private/contract.json', '--pause=40', '--warning=30', '--reserve=8', '--reviewer=R', '--review=https://example.invalid/r'];
  expect(() => parseContractArguments([...base, '--max-sample-age=60000'])).toThrow('usage');
  expect(() => parseContractArguments(base.map(arg => arg === '--reserve=8' ? '--reserve=0' : arg))).toThrow('usage');
  expect(() => parseContractArguments(base.map(arg => arg === '--pause=40' ? '--pause=0' : arg))).toThrow('usage');
  const { mkdtemp, mkdir, symlink, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'contract-guard-'));
  try {
    const checkout = join(root, 'repo'), link = join(root, 'link');
    await mkdir(checkout); await symlink(checkout, link);
    await expect(contractOutputGuard(join(link, 'contract.json'), checkout)).rejects.toThrow('outside the checkout');
    await expect(contractOutputGuard(join(root, 'contract.json'), checkout)).resolves.toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('flags are decimal, given once, and keep the observation age short', () => {
  const base = ['report.json', 'observations.json', 'matrix.json', '/private/contract.json', '--pause=40', '--warning=30', '--reserve=8', '--reviewer=R', '--review=https://example.invalid/r'];
  expect(() => parseContractArguments([...base, '--pause=60'])).toThrow('usage');
  expect(() => parseContractArguments(base.map(arg => arg === '--pause=40' ? '--pause=0x28' : arg))).toThrow('usage');
  expect(() => parseContractArguments(base.map(arg => arg === '--warning=30' ? '--warning=' : arg))).toThrow('usage');
  expect(() => parseContractArguments([...base, '--max-sample-age-ms=300000'])).toThrow('usage');
  expect(parseContractArguments([...base, '--max-sample-age-ms=60000']).choices.maxSampleAgeMs).toBe(60000);
});

test('the attestation names the exact readbacks it relied on', () => {
  const o = observations();
  const contract = buildCapacityContract(rawReport(), o, matrix, choices);
  expect(contract.attestation.observationsHash).toMatch(/^[0-9a-f]{64}$/);
  const changed = observations() as any; changed.relayObservations[0].node = 'node-b';
  expect(buildCapacityContract(rawReport(), changed, matrix, choices).attestation.observationsHash).not.toBe(contract.attestation.observationsHash);
});

test('storage readbacks missing on both sides are a mismatch, not a match', () => {
  const o = observations() as any;
  delete o.relayStorage.benchmark.spec.storageClassName; delete o.relayStorage.destination.spec.storageClassName;
  delete o.relayStorage.benchmark.spec.resources; delete o.relayStorage.destination.spec.resources;
  expect(destinationMismatches(rawReport(), o)).toContain('benchmark storage was not recorded');
});
