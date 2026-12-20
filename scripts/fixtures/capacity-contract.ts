// ABOUTME: Builds a reviewed public capacity contract from one destination calibration run.
// ABOUTME: Sets provenance only after checking the run's destination readbacks and a named controller-model review.
import { createHash } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { capacityReportHash, validateCapacityContract } from '../../packages/moderation/src/capacityContract';
import type { CapacityMeasurementReport, CapacitySample, PublicCapacityContract } from '../../packages/moderation/src/capacityContract';
import { destinationOutputGuard, quantity } from './capacity-kubernetes';
import { summarizeCapacity } from './strfry-capacity';

export interface ContractChoices {
  pauseHistoryCount: number; warningHistoryCount: number; urgentReserve: number; maxSampleAgeMs: number;
  /** Who reviewed the controller-model assumption (external churn between operator observations fits the reserve) and where. */
  controllerReview: { reviewer: string; reference: string };
}
/** The cache working sets a run's matrix asked for; the run records only the matrix hash. */
export interface CalibrationMatrix { cacheEntryWorkingSet: number; cacheByteWorkingSet: number; [key: string]: unknown }

export type ReviewedCapacityContract = PublicCapacityContract & {
  attestation: {
    rawReportHash: string; observationsHash: string; controllerReview: ContractChoices['controllerReview'];
    /** The cache cases held at least one full room, valid only while one community is mapped. */
    cache: { entryWorkingSet: number; byteWorkingSet: number; communities: 1 };
  };
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key])).join(',')}}`;
  return JSON.stringify(value);
}
function resources(value: any) {
  const side = (s: any) => ({ cpu: quantity(s?.cpu), memory: quantity(s?.memory) });
  return { limits: side(value?.limits), requests: side(value?.requests) };
}
function claim(value: any) {
  const spec = value?.spec ?? {};
  return { storageClassName: spec.storageClassName, volumeMode: spec.volumeMode, accessModes: spec.accessModes, storage: quantity(spec.resources?.requests?.storage) };
}

/**
 * The harness records what it actually ran against in destination-observations.json
 * and always leaves `destinationMatched` false. This re-reads those readbacks and
 * names every way they fail to show the deployed destination; an empty list is
 * what justifies setting the flag.
 */
export function destinationMismatches(report: CapacityMeasurementReport, observations: any): string[] {
  const problems: string[] = [];
  // The harness writes the run's start time and matrix hash beside its readbacks.
  if (observations?.measurement?.startedAt !== report.startedAt || observations?.measurement?.matrixHash !== report.matrixHash) problems.push('readbacks belong to another run');
  const deployment = observations?.relayDeployment;
  if (typeof deployment?.image !== 'string' || !deployment.image.endsWith('@' + report.imageId)) problems.push('deployed relay image is not the measured image');
  const relays: any[] = Array.isArray(observations?.relayObservations) ? observations.relayObservations : [];
  if (!relays.length) problems.push('no relay observations');
  const recorded = (value: ReturnType<typeof resources>) => [value.limits.cpu, value.limits.memory, value.requests.cpu, value.requests.memory].every(Number.isFinite);
  if (!recorded(resources(deployment?.resources)) || relays.some(relay => !recorded(resources(relay?.resources)))) problems.push('relay resources were not recorded');
  for (const relay of relays) {
    if (relay?.image !== deployment?.image) problems.push('a benchmark relay ran another image');
    if (relay?.identity?.sourceSha !== report.sourceSha || relay?.identity?.platform !== report.platform) problems.push('a benchmark relay reported another source or platform');
    if (canonical(resources(relay?.resources)) !== canonical(resources(deployment?.resources))) problems.push('a benchmark relay ran with other resources');
  }
  const benchmark = observations?.relayStorage?.benchmark, destination = observations?.relayStorage?.destination;
  const storageRecorded = (value: ReturnType<typeof claim>) => typeof value.storageClassName === 'string' && typeof value.volumeMode === 'string' && Array.isArray(value.accessModes) && Number.isFinite(value.storage);
  if (!storageRecorded(claim(benchmark)) || !storageRecorded(claim(destination))) problems.push('benchmark storage was not recorded');
  if (!benchmark || !destination || benchmark.name === destination.name || benchmark.spec?.volumeName === destination.spec?.volumeName
    || canonical(claim(benchmark)) !== canonical(claim(destination))) problems.push('benchmark storage does not match the relay claim');
  if (typeof observations?.databaseCluster?.image !== 'string' || !report.resourceEnvelope.database.split(';').includes('image=' + observations.databaseCluster.image)) problems.push('database image differs from the measured envelope');
  const db = observations?.databaseObservation;
  // The controller reaches the primary through its own forward, so PostgreSQL may see loopback.
  const primary = observations?.databaseServerAddress;
  const addressOk = typeof primary === 'string' && primary.length > 0 && typeof db?.serverAddress === 'string' && ['127.0.0.1', '::1', primary].includes(db.serverAddress);
  if (!db || !addressOk || db.superuser !== false || db.createDatabase !== false || db.createRole !== false || db.replication !== false || db.bypassRls !== false
    || db.ownsDatabase !== true || db.roleMemberships !== 0 || db.populatedTables !== 0 || db.schemaPresent !== true) problems.push('benchmark database was not the isolated empty target');
  return [...new Set(problems)];
}

function need(condition: unknown, message: string): asserts condition { if (!condition) throw new Error('Capacity contract refused: ' + message); }

/**
 * The production validator accepts a contract only when the measurement says
 * both its destination and its controller model were verified. The harness
 * never says so itself. This is the reviewed step that does: it requires a
 * clean destination readback and a named controller-model review, changes
 * nothing in the run but those two flags, and keeps the raw run's hash so a
 * reviewer can prove that.
 */
export function buildCapacityContract(raw: CapacityMeasurementReport, observations: unknown, matrix: CalibrationMatrix, choices: ContractChoices): ReviewedCapacityContract {
  need(raw?.certified === false && raw.emulated === false && raw.provenance?.destinationMatched === false && raw.provenance?.controllerModelVerified === false, 'input must be a raw calibration report');
  const mismatches = destinationMismatches(raw, observations);
  need(mismatches.length === 0, mismatches.join('; '));
  const { reviewer, reference } = choices.controllerReview ?? { reviewer: '', reference: '' };
  need(typeof reviewer === 'string' && reviewer.trim().length > 0 && typeof reference === 'string' && /^https:\/\/\S+$/.test(reference), 'a named controller-model review with an https reference is required');
  const { pauseHistoryCount: pause, warningHistoryCount: warning, urgentReserve: reserve } = choices;
  const summary = summarizeCapacity(raw, reserve);
  need(summary.candidatePauseHistoryCount !== null, 'no measured candidate; every case must be measured with a passing envelope');
  const inFlight = summary.measuredInFlight;
  const passing = (s: CapacitySample) => s.expectedAccept && s.accepted && s.okReceived && !s.unsafeEffect && !s.lateDatabaseWrite && s.wallMs < 3000 && s.innerAdmissionMs !== null && s.innerAdmissionMs < 1500;
  const ordinary = raw.cases.filter(entry => !['plugin_failure', 'sql_timeout', 'external_timeout'].includes(entry.id)).flatMap(entry => entry.samples).filter(passing);
  // The summary candidate leaves the history maximum one past the highest passing
  // sample, which the validator refuses as unmeasured. Offer only what it accepts.
  const usable = Math.min(summary.candidatePauseHistoryCount, Math.max(...ordinary.map(s => s.historyCount)) - reserve - inFlight - 1);
  need(Number.isSafeInteger(pause) && pause > 0 && pause <= usable, `pause ${pause} is above the usable maximum ${usable}`);
  const historyCount = pause + reserve + inFlight + 1;
  const within = ordinary.filter(s => s.historyCount <= historyCount);
  need(within.length > 0, 'no passing sample at or below the history maximum');
  need(createHash('sha256').update(JSON.stringify(matrix)).digest('hex') === raw.matrixHash, 'the matrix does not match the run');
  const highestBytes = Math.max(...within.map(s => s.historyBytes));
  // The deployed relay cache holds far more than one room can reach, so the cache
  // cases test a cache holding at least one full room, not eviction.
  need(matrix.cacheEntryWorkingSet >= historyCount, `cache entry working set ${matrix.cacheEntryWorkingSet} is below the history maximum ${historyCount}`);
  need(matrix.cacheByteWorkingSet >= highestBytes, `cache byte working set ${matrix.cacheByteWorkingSet} is below the history byte maximum ${highestBytes}`);
  const highest = (key: 'historyBytes' | 'rekeyCount' | 'streamCount' | 'innerAdmissionMs' | 'wallMs') => Math.max(...within.map(s => s[key] as number));
  const measurement: CapacityMeasurementReport = { ...raw, provenance: { destinationMatched: true, controllerModelVerified: true } };
  const contract: ReviewedCapacityContract = {
    version: 1, sourceSha: raw.sourceSha, harnessSha: raw.harnessSha, imageId: raw.imageId, platform: raw.platform,
    reportHash: capacityReportHash(measurement), resourceEnvelope: raw.resourceEnvelope,
    maxima: { historyCount, historyBytes: highest('historyBytes'), rekeyCount: highest('rekeyCount'), streamCount: highest('streamCount'), inFlight, innerAdmissionMs: highest('innerAdmissionMs') },
    thresholds: { warningHistoryCount: warning, pauseHistoryCount: pause, urgentReserve: reserve },
    deadlines: { sqlMs: 1500, pluginMs: 2000, externalMs: 3000, observedMaxMs: highest('wallMs') },
    maxSampleAgeMs: choices.maxSampleAgeMs, measuredAt: raw.finishedAt, measurement,
    attestation: { rawReportHash: capacityReportHash(raw), observationsHash: createHash('sha256').update(canonical(observations)).digest('hex'), controllerReview: { reviewer, reference },
      cache: { entryWorkingSet: matrix.cacheEntryWorkingSet, byteWorkingSet: matrix.cacheByteWorkingSet, communities: 1 } },
  };
  validateCapacityContract(contract, { sourceSha: raw.sourceSha, platform: raw.platform });
  return contract;
}

const USAGE = 'usage: bun scripts/fixtures/capacity-contract.ts measurement-report.json destination-observations.json matrix.json /private/contract.json --pause=N --warning=N --reserve=N [--max-sample-age-ms=30000] --reviewer=NAME --review=https://...';
const FLAGS = ['pause', 'warning', 'reserve', 'max-sample-age-ms', 'reviewer', 'review'];
export function parseContractArguments(argv: string[]) {
  const pairs = argv.filter(arg => arg.startsWith('--')).map(arg => { const [key, ...value] = arg.slice(2).split('='); return [key, value.join('=')] as const; });
  const positional = argv.filter(arg => !arg.startsWith('--')), flags = Object.fromEntries(pairs);
  // A mistyped or repeated flag must not silently fall back to a default or the last value.
  if (pairs.some(([key]) => !FLAGS.includes(key)) || new Set(pairs.map(([key]) => key)).size !== pairs.length) throw new Error(USAGE);
  const integer = (name: string, fallback?: number, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) => {
    if (flags[name] !== undefined && !/^[0-9]+$/.test(flags[name])) throw new Error(USAGE);
    const value = flags[name] === undefined ? fallback : Number(flags[name]);
    if (!Number.isSafeInteger(value) || value! < minimum || value! > maximum) throw new Error(USAGE);
    return value!;
  };
  if (positional.length !== 4) throw new Error(USAGE);
  const [report, observations, matrix, output] = positional;
  return { report, observations, matrix, output, choices: {
    pauseHistoryCount: integer('pause'), warningHistoryCount: integer('warning', undefined, 0), urgentReserve: integer('reserve'), // The worker observes every 5 s; a minute already tolerates many missed observations.
    maxSampleAgeMs: integer('max-sample-age-ms', 30000, 1, 60000),
    controllerReview: { reviewer: flags.reviewer ?? '', reference: flags.review ?? '' } } };
}
/** The contract embeds the whole run; keep it out of this public checkout, symlinks included. */
export async function contractOutputGuard(output: string, checkout: string): Promise<void> {
  destinationOutputGuard(output, checkout);
  destinationOutputGuard(join(await realpath(dirname(output)), basename(output)), await realpath(checkout));
}

if (import.meta.main) {
  const args = parseContractArguments(process.argv.slice(2));
  await contractOutputGuard(args.output, resolve(import.meta.dir, '../..'));
  const read = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
  const contract = buildCapacityContract(await read(args.report), await read(args.observations), await read(args.matrix), args.choices);
  await writeFile(args.output, JSON.stringify(contract, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`contract ${args.output}: pause ${contract.thresholds.pauseHistoryCount}, maximum history ${contract.maxima.historyCount}, streams ${contract.maxima.streamCount}, rekey events ${contract.maxima.rekeyCount}, report ${contract.reportHash}`);
}
