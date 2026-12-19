// ABOUTME: Builds a reviewed public capacity contract from one destination calibration run.
// ABOUTME: Sets provenance only after checking the run's destination readbacks and a named controller-model review.
import { readFile, writeFile } from 'node:fs/promises';
import { capacityReportHash, validateCapacityContract } from '../../packages/moderation/src/capacityContract';
import type { CapacityMeasurementReport, CapacitySample, PublicCapacityContract } from '../../packages/moderation/src/capacityContract';
import { quantity } from './capacity-kubernetes';
import { summarizeCapacity } from './strfry-capacity';

export interface ContractChoices {
  pauseHistoryCount: number; warningHistoryCount: number; urgentReserve: number; maxSampleAgeMs: number;
  /** Who reviewed the controller-model assumption (external churn between operator observations fits the reserve) and where. */
  controllerReview: { reviewer: string; reference: string };
}
export type ReviewedCapacityContract = PublicCapacityContract & {
  attestation: { rawReportHash: string; controllerReview: ContractChoices['controllerReview'] };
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
  const deployment = observations?.relayDeployment;
  if (typeof deployment?.image !== 'string' || !deployment.image.endsWith('@' + report.imageId)) problems.push('deployed relay image is not the measured image');
  const relays: any[] = Array.isArray(observations?.relayObservations) ? observations.relayObservations : [];
  if (!relays.length) problems.push('no relay observations');
  for (const relay of relays) {
    if (relay?.image !== deployment?.image) problems.push('a benchmark relay ran another image');
    if (relay?.identity?.sourceSha !== report.sourceSha || relay?.identity?.platform !== report.platform) problems.push('a benchmark relay reported another source or platform');
    if (canonical(resources(relay?.resources)) !== canonical(resources(deployment?.resources))) problems.push('a benchmark relay ran with other resources');
  }
  const benchmark = observations?.relayStorage?.benchmark, destination = observations?.relayStorage?.destination;
  if (!benchmark || !destination || benchmark.name === destination.name || benchmark.spec?.volumeName === destination.spec?.volumeName
    || canonical(claim(benchmark)) !== canonical(claim(destination))) problems.push('benchmark storage does not match the relay claim');
  if (typeof observations?.databaseCluster?.image !== 'string' || !report.resourceEnvelope.database.split(';').includes('image=' + observations.databaseCluster.image)) problems.push('database image differs from the measured envelope');
  const db = observations?.databaseObservation;
  // The controller reaches the primary through its own forward, so PostgreSQL may see loopback.
  const addressOk = ['127.0.0.1', '::1', observations?.databaseServerAddress].includes(db?.serverAddress);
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
export function buildCapacityContract(raw: CapacityMeasurementReport, observations: unknown, choices: ContractChoices): ReviewedCapacityContract {
  need(raw?.certified === false && raw.emulated === false && raw.provenance?.destinationMatched === false && raw.provenance?.controllerModelVerified === false, 'input must be a raw calibration report');
  const mismatches = destinationMismatches(raw, observations);
  need(mismatches.length === 0, mismatches.join('; '));
  const { reviewer, reference } = choices.controllerReview ?? { reviewer: '', reference: '' };
  need(typeof reviewer === 'string' && reviewer.trim().length > 0 && typeof reference === 'string' && /^https:\/\/\S+$/.test(reference), 'a named controller-model review with an https reference is required');
  const { pauseHistoryCount: pause, warningHistoryCount: warning, urgentReserve: reserve } = choices;
  const summary = summarizeCapacity(raw, reserve);
  need(summary.candidatePauseHistoryCount !== null, 'no measured candidate; every case must be measured with a passing envelope');
  need(Number.isSafeInteger(pause) && pause > 0 && pause <= summary.candidatePauseHistoryCount, `pause ${pause} is above the measured candidate ${summary.candidatePauseHistoryCount}`);
  const inFlight = summary.measuredInFlight;
  const historyCount = pause + reserve + inFlight + 1;
  const passing = (s: CapacitySample) => s.expectedAccept && s.accepted && s.okReceived && !s.unsafeEffect && !s.lateDatabaseWrite && s.wallMs < 3000 && s.innerAdmissionMs !== null && s.innerAdmissionMs < 1500;
  const within = raw.cases.filter(entry => !['plugin_failure', 'sql_timeout', 'external_timeout'].includes(entry.id))
    .flatMap(entry => entry.samples).filter(s => passing(s) && s.historyCount <= historyCount);
  need(within.length > 0, 'no passing sample at or below the history maximum');
  const highest = (key: 'historyBytes' | 'rekeyCount' | 'streamCount' | 'innerAdmissionMs' | 'wallMs') => Math.max(...within.map(s => s[key] as number));
  const measurement: CapacityMeasurementReport = { ...raw, provenance: { destinationMatched: true, controllerModelVerified: true } };
  const contract: ReviewedCapacityContract = {
    version: 1, sourceSha: raw.sourceSha, harnessSha: raw.harnessSha, imageId: raw.imageId, platform: raw.platform,
    reportHash: capacityReportHash(measurement), resourceEnvelope: raw.resourceEnvelope,
    maxima: { historyCount, historyBytes: highest('historyBytes'), rekeyCount: highest('rekeyCount'), streamCount: highest('streamCount'), inFlight, innerAdmissionMs: highest('innerAdmissionMs') },
    thresholds: { warningHistoryCount: warning, pauseHistoryCount: pause, urgentReserve: reserve },
    deadlines: { sqlMs: 1500, pluginMs: 2000, externalMs: 3000, observedMaxMs: highest('wallMs') },
    maxSampleAgeMs: choices.maxSampleAgeMs, measuredAt: raw.finishedAt, measurement,
    attestation: { rawReportHash: capacityReportHash(raw), controllerReview: { reviewer, reference } },
  };
  validateCapacityContract(contract, { sourceSha: raw.sourceSha, platform: raw.platform });
  return contract;
}

if (import.meta.main) {
  const [reportPath, observationsPath, outputPath, ...rest] = process.argv.slice(2);
  const options = Object.fromEntries(rest.map(arg => arg.replace(/^--/, '').split('=')).map(([key, ...value]) => [key, value.join('=')]));
  if (!reportPath || !observationsPath || !outputPath) {
    console.error('usage: bun scripts/fixtures/capacity-contract.ts measurement-report.json destination-observations.json contract.json --pause=N --warning=N --reserve=N --max-sample-age-ms=N --reviewer=NAME --review=https://...');
    process.exit(2);
  }
  const contract = buildCapacityContract(JSON.parse(await readFile(reportPath, 'utf8')), JSON.parse(await readFile(observationsPath, 'utf8')), {
    pauseHistoryCount: Number(options.pause), warningHistoryCount: Number(options.warning), urgentReserve: Number(options.reserve),
    maxSampleAgeMs: Number(options['max-sample-age-ms'] ?? 30000), controllerReview: { reviewer: options.reviewer ?? '', reference: options.review ?? '' },
  });
  await writeFile(outputPath, JSON.stringify(contract, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`contract ${outputPath}: pause ${contract.thresholds.pauseHistoryCount}, maximum history ${contract.maxima.historyCount}, report ${contract.reportHash}`);
}
