// ABOUTME: Tests for building a reviewed capacity contract from one destination calibration run.
// ABOUTME: Synthetic reports and readbacks only; these values certify no deployment.
import { expect, test } from 'bun:test';
import { REQUIRED_CAPACITY_CASES, capacityReportHash, validateCapacityContract } from '../../packages/moderation/src/capacityContract';
import type { CapacityMeasurementReport, CapacitySample } from '../../packages/moderation/src/capacityContract';
import { buildCapacityContract, destinationMismatches } from './capacity-contract';

const sourceSha = '1'.repeat(40), harnessSha = '2'.repeat(40), digest = 'sha256:' + '3'.repeat(64);
const image = 'registry.example/relay@' + digest;
const database = 'cnpg=postgres-clusters/postgres;image=registry.example/postgresql:18.1-test;cpus=2;memoryBytes=8589934592';

function sample(caseId: CapacitySample['caseId'], historyCount: number, extra: Partial<CapacitySample> = {}): CapacitySample {
  return { caseId, historyCount, historyBytes: historyCount * 1000, rekeyCount: 1, streamCount: 3, inFlight: 1, wallMs: 300 + historyCount, innerAdmissionMs: 100 + historyCount,
    expectedAccept: true, accepted: true, okReceived: true, persisted: true, fanout: true, lateDatabaseWrite: false, unsafeEffect: false, ...extra };
}
function rawReport(): CapacityMeasurementReport {
  return {
    version: 1, sourceSha, harnessSha, imageId: digest, platform: 'linux/amd64', resourceEnvelope: { cpus: 2, memoryBytes: 1073741824, database },
    fixtureHash: '4'.repeat(64), matrixHash: '5'.repeat(64), startedAt: 1000, finishedAt: 2000, emulated: false, certified: false,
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
    databaseServerAddress: '10.0.0.2', databaseCluster: { namespace: 'postgres-clusters', name: 'postgres', image: 'registry.example/postgresql:18.1-test' },
    databaseObservation: { serverAddress: '127.0.0.1', serverVersion: '18.1', superuser: false, createDatabase: false, createRole: false, replication: false, bypassRls: false, ownsDatabase: true, roleMemberships: 0, populatedTables: 0, schemaPresent: true },
  };
}
const choices = { pauseHistoryCount: 40, warningHistoryCount: 30, urgentReserve: 8, maxSampleAgeMs: 30000, controllerReview: { reviewer: 'synthetic-reviewer', reference: 'https://example.invalid/review/1' } };
const identity = { sourceSha, platform: 'linux/amd64' };

test('a matching run and a named controller review produce a contract the production validator accepts', () => {
  const raw = rawReport();
  const contract = buildCapacityContract(raw, observations(), choices);
  expect(validateCapacityContract(contract, identity)).toBe(contract);
  expect(contract.measurement.provenance).toEqual({ destinationMatched: true, controllerModelVerified: true });
  // Only the two provenance flags differ from the raw run, and the raw hash is kept to show it.
  expect(contract.attestation.rawReportHash).toBe(capacityReportHash(raw));
  expect(capacityReportHash({ ...contract.measurement, provenance: raw.provenance })).toBe(capacityReportHash(raw));
  expect(contract.attestation.controllerReview).toEqual(choices.controllerReview);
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
    expect(() => buildCapacityContract(rawReport(), o, choices)).toThrow(reason);
  }
});

test('the contract is refused without a named controller review or past the measured envelope', () => {
  for (const review of [{ reviewer: '', reference: 'https://example.invalid/r' }, { reviewer: 'x', reference: '' }, { reviewer: 'x', reference: 'not a link' }]) {
    expect(() => buildCapacityContract(rawReport(), observations(), { ...choices, controllerReview: review })).toThrow('controller-model review');
  }
  // 61 is the earliest failure; the candidate pause is 61 - 1 - 8 - 4 = 48.
  expect(() => buildCapacityContract(rawReport(), observations(), { ...choices, pauseHistoryCount: 49 })).toThrow('above the measured candidate 48');
  expect(validateCapacityContract(buildCapacityContract(rawReport(), observations(), { ...choices, pauseHistoryCount: 36 }), identity).thresholds.pauseHistoryCount).toBe(36);
  const incomplete = rawReport(); incomplete.cases[4].status = 'unsupported';
  expect(() => buildCapacityContract(incomplete, observations(), choices)).toThrow('no measured candidate');
  const already = rawReport(); already.provenance.destinationMatched = true;
  expect(() => buildCapacityContract(already, observations(), choices)).toThrow('raw calibration report');
});
