/** Private synthetic destination measurements. Importing never contacts Kubernetes or SQL. */
import { readFile, readdir } from 'node:fs/promises';
import { join, isAbsolute, relative, resolve } from 'node:path';
import { HEX_ID } from '../../packages/moderation/src/relayPolicy';
import type { CapacityMatrix } from './strfry-capacity';

export interface DestinationConfig {
  context: string; namespace: string; image: string; sourceSha: string; platform: string;
  databaseCluster: { namespace: string; name: string }; relayStorage: { claimName: string; productionClaimName: string }; relayDeployment: { namespace: string; name: string; container: string }; relayRequests: { cpu: number; memoryBytes: number }; databaseSecret: string; databaseSecretKey: string;
  databaseName: string; databaseRole: string; postgresVersion: string;
}
export interface DatabaseObservation {
  database: string; role: string; login: string; loginCanLogin: boolean; serverVersion: string; superuser: boolean; createDatabase: boolean;
  createRole: boolean; replication: boolean; bypassRls: boolean; ownsDatabase: boolean; populatedTables: number; schemaPresent: boolean; roleMemberships: number; serverAddress?: string;
}
type Json = Record<string, any>;
type Resources = Pick<CapacityMatrix, 'cpu' | 'memoryBytes' | 'databaseCpu' | 'databaseMemoryBytes'>;
export type Run = (args: string[], input?: string, retryDelaysMs?: readonly number[]) => Promise<string>;
/**
 * An error whose message is a fixed string authored by this harness, so it can
 * be recorded as a case's reason without leaking anything. Everything else
 * (subprocess, driver, parse and network errors) may carry connection strings
 * or tokens and stays withheld. Without this distinction every Kubernetes-mode
 * failure collapsed into one opaque reason and an operator could not tell a
 * configuration error from a cluster fault.
 */
export class SafeDiagnostic extends Error {
  /** Set when kubectl wait reached its own --timeout, which is an answer rather than a fault. */
  waitDeadline?: boolean;
}
function need(condition: unknown, message: string): asserts condition { if (!condition) throw new SafeDiagnostic(message); }
export function destinationConfig(value: unknown): DestinationConfig {
  const c = value as DestinationConfig;
  need(c && /^[a-zA-Z0-9_.:-]+$/.test(c.context ?? ''), 'Explicit Kubernetes context required');
  need(/^concord-capacity-[a-z0-9-]+$/.test(c.namespace ?? ''), 'Dedicated capacity namespace required');
  need(/^[a-zA-Z0-9./_-]+@sha256:[0-9a-f]{64}$/.test(c.image ?? ''), 'Pinned destination image required');
  need(/^[0-9a-f]{40}$/.test(c.sourceSha ?? '') && c.platform === 'linux/amd64', 'Native source/platform required');
  need(/^concord_capacity_[a-z0-9_]+$/.test(c.databaseName ?? '') && /^concord_capacity_[a-z0-9_]+$/.test(c.databaseRole ?? ''), 'Dedicated benchmark database and role required');
  need(c.postgresVersion === '18.1', 'Explicit PostgreSQL 18.1 destination required');
  need(Number.isFinite(c.relayRequests?.cpu) && c.relayRequests.cpu > 0 && Number.isSafeInteger(c.relayRequests?.memoryBytes) && c.relayRequests.memoryBytes > 0, 'Explicit relay request envelope required');
  for (const v of [c.databaseCluster?.namespace, c.databaseCluster?.name, c.relayDeployment?.namespace, c.relayDeployment?.name, c.relayDeployment?.container, c.relayStorage?.claimName, c.relayStorage?.productionClaimName, c.databaseSecret, c.databaseSecretKey]) need(typeof v === 'string' && /^[a-zA-Z0-9_.-]+$/.test(v), 'Explicit database metadata references required');
  return c;
}
export function destinationOutputGuard(output: string | undefined, checkout: string) {
  need(output && isAbsolute(output), 'Private absolute destination output directory required');
  // `to` lies outside `from`. A bare '..' prefix test would also match a child
  // named '..reports', and testing only '../' once rejected the checkout's
  // parent while accepting every higher ancestor, up to '/' itself.
  const outside = (from: string, to: string) => { const path = relative(resolve(from), resolve(to)); return path === '..' || path.startsWith('..' + '/') || isAbsolute(path); };
  need(outside(checkout, output), 'Destination reports must stay outside the checkout');
  need(outside(output, checkout), 'Destination reports need a dedicated directory, not an ancestor of the checkout');
}
export function benchmarkURLGuard(c: Pick<DestinationConfig, 'databaseRole' | 'databaseName'>, value: string) {
  try {
    const url = new URL(value);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || decodeURIComponent(url.username) !== c.databaseRole || decodeURIComponent(url.pathname.slice(1)) !== c.databaseName || [...url.searchParams.keys()].some(key => key !== 'sslmode')) throw new Error();
  } catch { throw new Error('Dedicated benchmark URL identity or startup parameters are invalid (diagnostics withheld)'); }
}
export const BENCHMARK_IDENTITY_SQL = `SELECT pg_catalog.current_database() AS database,current_user AS role,session_user AS login,pg_catalog.host(pg_catalog.inet_server_addr()) AS "serverAddress",pg_catalog.split_part(pg_catalog.current_setting('server_version'),' ',1) AS "serverVersion",r.rolsuper AS superuser,r.rolcreatedb AS "createDatabase",r.rolcreaterole AS "createRole",r.rolcanlogin AS "loginCanLogin",r.rolreplication AS replication,r.rolbypassrls AS "bypassRls",pg_catalog.pg_get_userbyid(d.datdba)=current_user AS "ownsDatabase",(SELECT count(*)::int FROM pg_catalog.pg_auth_members WHERE member=r.oid) AS "roleMemberships" FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON d.datname=pg_catalog.current_database() WHERE r.rolname=session_user`;
export function benchmarkLoginGuard(c: Pick<DestinationConfig, 'databaseRole'>, o: Pick<DatabaseObservation, 'role' | 'login' | 'loginCanLogin' | 'superuser' | 'createDatabase' | 'createRole' | 'replication' | 'bypassRls' | 'roleMemberships'>) {
  need(o.role === c.databaseRole && o.login === c.databaseRole, 'Both session login and current role must be the dedicated benchmark role');
  need(o.loginCanLogin === true && o.superuser === false && o.createDatabase === false && o.createRole === false && o.replication === false && o.bypassRls === false && o.roleMemberships === 0, 'Benchmark login must be unprivileged and have no memberships');
}
export function benchmarkDatabaseGuard(c: DestinationConfig, o: DatabaseObservation) {
  benchmarkLoginGuard(c, o);
  need(o.database === c.databaseName && o.serverVersion === c.postgresVersion, 'Database identity/version does not match isolated target');
  need(o.ownsDatabase === true && o.populatedTables === 0 && o.schemaPresent === true, 'Benchmark requires an empty migrated dedicated database owned by its role');
}
export function benchmarkNamespaceGuard(c: DestinationConfig, namespace: Json, policies: Json[], pods: Json[], routes: Json[]) {
  need(namespace.metadata?.name === c.namespace && namespace.metadata?.labels?.['divine.video/capacity-benchmark'] === 'true', 'Namespace is not a marked synthetic benchmark');
  need(pods.length === 0 && routes.length === 0, 'Benchmark namespace must have no existing workloads or exposure');
  need(!policies.some(p => p.spec?.ingress?.length > 0), 'Additional ingress allowances defeat benchmark isolation');
  // Kubernetes omits an empty ingress list on readback. With explicit Ingress
  // isolation, an absent list denies all traffic just like ingress: []; it is
  // not the allow-all rule ingress: [{}], rejected above.
  need(policies.some(p => Object.keys(p.spec?.podSelector ?? { invalid: true }).length === 0 && p.spec?.policyTypes?.includes('Ingress') && (p.spec.ingress === undefined || (Array.isArray(p.spec.ingress) && p.spec.ingress.length === 0))), 'Default deny ingress required for isolated benchmark');
}
/**
 * Relay names double as Kubernetes Pod names, which are DNS labels: case ids
 * such as `cache_entries` carry underscores that `benchmarkPod` (and the API
 * server) reject. Without this, 8 of the 14 required cases could never start a
 * Pod and every destination run reported them unsupported.
 */
export function capacityRelayName(label: string, mode: string, sequence: number): string {
  return `${label}-${mode.replaceAll('_', '-')}-${sequence}`;
}
/**
 * Upper bound on a benchmark Pod's life. Pods are bare (restartPolicy Always,
 * 2 CPU / 1 GiB limits) and every cleanup path is a `finally` or a signal
 * handler, so a kill -9, crash or laptop sleep would otherwise leave them
 * consuming that compute in the shared cluster indefinitely.
 *
 * This bounds the cost, not the chore: a Pod past its deadline is stopped and
 * becomes a Failed Pod object that stays until someone deletes it, and
 * benchmarkNamespaceGuard lists pods without a phase filter, so the next run
 * still refuses ("no existing workloads") until that object is deleted by hand.
 *
 * A single case can hold one Pod across every history point and repetition,
 * so this is generous rather than tight.
 */
export const POD_LIFETIME_SECONDS = 6 * 60 * 60;
export function benchmarkPod(c: DestinationConfig, m: Resources, name: string) {
  need(name.length <= 63 && /^capacity-[a-z0-9-]+$/.test(name), 'Invalid owned benchmark Pod name');
  return { apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace: c.namespace, labels: { 'divine.video/capacity-benchmark': 'true' } }, spec: {
    hostNetwork: false, automountServiceAccountToken: false, restartPolicy: 'Always', terminationGracePeriodSeconds: 5, activeDeadlineSeconds: POD_LIFETIME_SECONDS,
    nodeSelector: { 'cloud.google.com/gke-provisioning': 'standard', 'kubernetes.io/arch': 'amd64' },
    // The claim is shared by every benchmark Pod. With the default policy each
    // mount chowns it recursively, so Pod startup grows with earlier runs'
    // data and can exceed the Running wait before a sample even starts.
    securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, fsGroupChangePolicy: 'OnRootMismatch', seccompProfile: { type: 'RuntimeDefault' } },
    initContainers: [{ name: 'prepare-data', image: c.image, command: ['mkdir', '-p', '/storage/' + name],
      securityContext: { runAsNonRoot: true, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
      resources: { requests: { cpu: '10m', memory: '16Mi' }, limits: { cpu: '100m', memory: '64Mi' } },
      volumeMounts: [{ name: 'data', mountPath: '/storage' }],
    }],
    containers: [{ name: 'relay', image: c.image,
      // The operator uploads synthetic fixtures before the listener starts. No Service is created.
      command: ['sh', '-c', 'mkdir -p /data/db; while [ ! -f /capacity/ready ]; do sleep 0.1; done; exec /usr/local/bin/strfry --config=/data/strfry.conf relay'],
      env: [{ name: 'MODERATION_DATABASE_URL', valueFrom: { secretKeyRef: { name: c.databaseSecret, key: c.databaseSecretKey } } }, { name: 'MODERATION_CAPACITY_TIMING', value: '1' }],
      securityContext: { runAsNonRoot: true, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
      resources: { requests: { cpu: String(c.relayRequests.cpu), memory: String(c.relayRequests.memoryBytes) }, limits: { cpu: String(m.cpu), memory: String(m.memoryBytes) } },
      volumeMounts: [{ name: 'data', mountPath: '/data', subPath: name }, { name: 'fixtures', mountPath: '/capacity' }, { name: 'tmp', mountPath: '/tmp' }],
    }], volumes: [{ name: 'data', persistentVolumeClaim: { claimName: c.relayStorage.claimName } }, { name: 'fixtures', emptyDir: {} }, { name: 'tmp', emptyDir: { sizeLimit: '128Mi' } }],
  } };
}
const BINARY_SUFFIX: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };
const DECIMAL_SUFFIX: Record<string, number> = { '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 };
const FRACTION_DIVISOR: Record<string, number> = { n: 1e9, u: 1e6, m: 1e3 };
/**
 * A Kubernetes resource quantity as a number. Preflight compares what the
 * cluster reports against what the matrix declares, and the API server
 * canonicalizes nothing for the caller: the same 1 GiB may read `1Gi`,
 * `1024Mi`, `1073741824` or `1.073741824G`, and the same CPU `2` or `2000m`.
 * Comparing strings, or parsing only Ki/Mi/Gi, refused equivalent and
 * legitimate destinations with a message that named the wrong thing.
 * An absent quantity is NaN so a comparison fails cleanly with its own message.
 */
export function quantity(value: string | number | undefined | null): number {
  if (value === undefined || value === null) return NaN;
  const match = String(value).match(/^([0-9]+(?:\.[0-9]*)?|\.[0-9]+)(Ki|Mi|Gi|Ti|Pi|Ei|n|u|m|k|M|G|T|P|E|[eE][+-]?[0-9]+)?$/);
  need(match, 'Unsupported Kubernetes quantity');
  const amount = Number(match[1]), suffix = match[2] ?? '';
  if (suffix in FRACTION_DIVISOR) return amount / FRACTION_DIVISOR[suffix];
  return amount * (BINARY_SUFFIX[suffix] ?? DECIMAL_SUFFIX[suffix] ?? 10 ** Number(suffix.slice(1)));
}
const cpu = quantity, memory = quantity;
export function verifyRelayReadback(c: DestinationConfig, m: Resources, pod: Json, identity: Json, node: Json) {
  const container = pod.spec?.containers?.find((x: Json) => x.name === 'relay');
  const status = pod.status?.containerStatuses?.find((x: Json) => x.name === 'relay');
  need(container?.image === c.image && status?.imageID?.endsWith(c.image.split('@')[1]), 'Running relay digest mismatch');
  need(cpu(container.resources?.limits?.cpu) === m.cpu && memory(container.resources?.limits?.memory) === m.memoryBytes, 'Actual relay limits differ from matrix');
  need(cpu(container.resources?.requests?.cpu) === c.relayRequests.cpu && memory(container.resources?.requests?.memory) === c.relayRequests.memoryBytes, 'Actual relay requests differ from destination');
  need(identity.sourceSha === c.sourceSha && identity.platform === c.platform, 'Running image source/native platform mismatch');
  need(node.metadata?.labels?.['cloud.google.com/gke-provisioning'] === 'standard' && node.metadata?.labels?.['kubernetes.io/arch'] === 'amd64', 'Actual node is not native standard compute');
}
export async function destinationDatabaseSetup<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    // Guard failures (populated tables, wrong role, missing schema) are the
    // operator's actionable signal and carry fixed text; driver errors do not.
    if (error instanceof SafeDiagnostic) throw error;
    throw new SafeDiagnostic('Isolated destination database validation failed (diagnostics withheld)');
  }
}
export function destinationTimingLog(text: string): string {
  return text.split('\n').flatMap(line => {
    try {
      const value = JSON.parse(line.slice(line.indexOf('{')));
      // Same acceptance as the deployed emitter (admissionTimingLine), so the
      // two sinks cannot disagree about what a timing record is.
      if (value.type !== 'moderation_admission_timing' || !Number.isFinite(value.innerAdmissionMs) || value.innerAdmissionMs < 0) return [];
      if ('eventId' in value && (typeof value.eventId !== 'string' || !HEX_ID.test(value.eventId))) return [];
      // strfryPlugin adds an eventId only for a frame it verified, and an image
      // predating that correlation emits none. Keeping an absent ID absent
      // leaves the sampler only its single-flight fallback, never a guess.
      return [JSON.stringify({ type: value.type, ...('eventId' in value ? { eventId: value.eventId } : {}), innerAdmissionMs: value.innerAdmissionMs })];
    } catch { return []; }
  }).join('\n');
}
/**
 * The environment handed to kubectl, git and docker. The harness's own
 * CAPACITY_* settings (above all CAPACITY_DATABASE_URL, which carries the
 * benchmark password) are for this process only: none of those tools reads
 * them, but all of them, and the exec-credential plugins and helper processes
 * kubectl launches, would otherwise inherit the password where same-user
 * process listings and plugin crash dumps can expose it. Only the harness's
 * own prefix is removed: kubectl's auth plugins legitimately need PATH, HOME,
 * KUBECONFIG, CLOUDSDK_*, GOOGLE_*, proxy settings and more, so an allowlist
 * would break real clusters.
 */
export function childEnvironment(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith('CAPACITY_')));
}
const KUBECTL_VERBS = ['get', 'exec', 'logs', 'create', 'delete', 'wait', 'top', 'port-forward'];
// Raw stderr can echo a connection URL or Secret, so a failure is reported only
// as one of these fixed categories. Earlier entries win.
const KUBECTL_FAILURES: [RegExp, string][] = [
  [/command terminated with exit code (\d+)/, 'exit code $1'],
  [/container not found|is not running|ContainerCreating/i, 'container unavailable'],
  [/\(NotFound\)|not found/, 'NotFound'],
  [/\(Forbidden\)|forbidden/i, 'Forbidden'],
  [/Unauthorized/, 'Unauthorized'],
  [/TooManyRequests|rate limit/i, 'TooManyRequests'],
  [/ServiceUnavailable|503 Service/, 'ServiceUnavailable'],
  [/InternalError|500 Internal/, 'InternalError'],
  [/timed out|timeout|deadline exceeded/i, 'timeout'],
  [/connection refused/i, 'connection refused'],
  [/\bEOF\b|connection reset|broken pipe/i, 'connection lost'],
];
export function kubectlFailure(args: string[], stderr: string): string {
  const verb = args.find(arg => KUBECTL_VERBS.includes(arg)) ?? 'command';
  const match = KUBECTL_FAILURES.map(([pattern, label]) => [stderr.match(pattern), label] as const).find(([found]) => found);
  const category = match ? match[1].replace('$1', match[0]![1] ?? '') : 'unclassified';
  return `Capacity Kubernetes command failed: ${verb} (${category}; diagnostics withheld)`;
}
// Commands that can run again without a second effect: reads, and execs that
// only check identity or replace an uploaded fixture atomically. The one exec
// with an effect, the restart signal, opts out with an empty retry list.
const REPEATABLE_VERBS = ['get', 'logs', 'wait', 'exec'];
// Faults of the API path (Connect Gateway disconnects, token refresh, throttling),
// not results of the command itself.
const TRANSIENT_FAILURES = ['connection lost', 'connection refused', 'timeout', 'ServiceUnavailable', 'InternalError', 'TooManyRequests', 'Unauthorized', 'unclassified'];
export async function capacityCommand(args: string[], input?: string, retryDelaysMs: readonly number[] = [2000, 5000]): Promise<string> {
  const verb = args.find(arg => KUBECTL_VERBS.includes(arg));
  for (let attempt = 0; ; attempt++) {
    try { return await capacityCommandOnce(args, input); }
    catch (error) {
      const category = error instanceof SafeDiagnostic ? error.message.match(/\(([^;]+);/)?.[1] : undefined;
      // A wait that reaches its own --timeout has answered: the condition did not hold.
      // A gateway timeout during the wait has not, and is retried like any other.
      const answered = verb === 'wait' && error instanceof SafeDiagnostic && error.waitDeadline === true;
      if (attempt >= retryDelaysMs.length || !verb || !REPEATABLE_VERBS.includes(verb) || !category || !TRANSIENT_FAILURES.includes(category) || answered) throw error;
      await Bun.sleep(retryDelaysMs[attempt]);
    }
  }
}
async function capacityCommandOnce(args: string[], input?: string): Promise<string> {
  let result: [string, number, string];
  try {
    const child = Bun.spawn(args, { stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe', env: childEnvironment() });
    result = await Promise.all([new Response(child.stdout).text(), child.exited, new Response(child.stderr).text()]);
  } catch { throw new SafeDiagnostic(kubectlFailure(args, '').replace('(unclassified;', '(spawn failed;')); }
  const [out, code, stderr] = result;
  if (code !== 0) {
    const failure = new SafeDiagnostic(kubectlFailure(args, stderr));
    failure.waitDeadline = /timed out waiting for the condition/.test(stderr);
    throw failure;
  }
  return out.trim();
}

export interface Forward {
  url: string; stop(): void;
  /** False once the kubectl process has exited. Optional so test doubles need not model it. */
  alive?(): boolean;
  /** Settles when the kubectl process has exited and released its local port. */
  exited?: Promise<unknown>;
}
async function discard(reader: { read(): Promise<{ done: boolean }> }) {
  try { while (!(await reader.read()).done); } catch { /* the process is gone */ }
}
export async function forward(args: string[], remotePort = 7777, localPort?: number): Promise<Forward> {
  const child = Bun.spawn([...args.slice(0, -1).map(arg => arg.startsWith('--request-timeout=') ? '--request-timeout=0' : arg), 'port-forward', args.at(-1)!, '--address=127.0.0.1', `${localPort ?? ''}:${remotePort}`], { stdout: 'pipe', stderr: 'pipe', env: childEnvironment() });
  let exited = false; void child.exited.then(() => { exited = true; });
  // kubectl writes "Handling connection for N" to stdout and connection errors
  // to stderr for as long as the forward lives. Nothing read either pipe after
  // the ready line, so a small pipe buffer (about 16 KB on macOS) eventually
  // blocked kubectl and silently stalled the forward.
  void discard(child.stderr.getReader());
  const reader = child.stdout.getReader(); let text = '', ready = false;
  try {
    const started = Date.now();
    while (Date.now() - started < 30000) {
      const result = await Promise.race([reader.read(), Bun.sleep(30000).then(() => ({ done: true, value: undefined }))]);
      if (result.done) break;
      text += new TextDecoder().decode(result.value);
      const port = text.match(new RegExp(`Forwarding from 127\\.0\\.0\\.1:(\\d+) -> ${remotePort}`));
      if (port) { ready = true; void discard(reader); return { url: `ws://127.0.0.1:${port[1]}`, stop: () => child.kill(), alive: () => !exited, exited: child.exited }; }
    }
    throw new SafeDiagnostic('Private benchmark port-forward did not become ready');
  } catch (e) { child.kill(); throw e; }
  finally { if (!ready) reader.releaseLock(); }
}

const relayRestarts = (pod: Json) => pod?.status?.containerStatuses?.[0]?.restartCount ?? 0;
const postgresRestarts = (pod: Json) => pod?.status?.containerStatuses?.find((x: Json) => x.name === 'postgres')?.restartCount ?? 0;
export class KubernetesCapacity {
  readonly config: DestinationConfig;
  readonly evidence: Json = { version: 1, certified: false, controllerModelVerified: false, destinationMatched: false, relayObservations: [] };
  private databasePrimary?: { name: string; uid: string; address: string; restarts: number };
  private databaseForward?: Forward;
  private databaseForwardArgs?: string[];
  private databaseForwardStarted = 0;
  private databaseRefresh?: Promise<void>;
  private closed = false;
  private pods = new Map<string, { uid: string; forward?: Forward; forwardStarted?: number; restarts?: number }>();
  constructor(c: unknown, private matrix: CapacityMatrix, private execute: Run = capacityCommand, private portForward: (args: string[], remotePort?: number, localPort?: number) => Promise<Forward> = forward) { this.config = destinationConfig(c); }
  private args() { return ['kubectl', `--context=${this.config.context}`, '--request-timeout=30s', '-n', this.config.namespace]; }
  private async json(args: string[]) { return JSON.parse(await this.execute([...this.args(), ...args, '-o', 'json'])); }
  async prepare() {
    const c = this.config;
    const target = JSON.parse(await this.execute(['kubectl', `--context=${c.context}`, '--request-timeout=30s', '-n', c.relayDeployment.namespace, 'get', 'deployment', c.relayDeployment.name, '-o', 'json']));
    const relay = target.spec?.template?.spec?.containers?.find((x: Json) => x.name === c.relayDeployment.container);
    need(relay?.image === c.image && cpu(relay.resources?.limits?.cpu) === this.matrix.cpu && memory(relay.resources?.limits?.memory) === this.matrix.memoryBytes && cpu(relay.resources?.requests?.cpu) === c.relayRequests.cpu && memory(relay.resources?.requests?.memory) === c.relayRequests.memoryBytes, 'Selected relay deployment does not match benchmark image/resources');
    this.evidence.relayDeployment = { ...c.relayDeployment, image: relay.image, resources: relay.resources };
    const storage = await this.json(['get', 'pvc', c.relayStorage.claimName]);
    const sourceStorage = JSON.parse(await this.execute(['kubectl', `--context=${c.context}`, '--request-timeout=30s', '-n', c.relayDeployment.namespace, 'get', 'pvc', c.relayStorage.productionClaimName, '-o', 'json']));
    need(storage.metadata?.labels?.['divine.video/capacity-benchmark'] === 'true' && storage.status?.phase === 'Bound' && sourceStorage.status?.phase === 'Bound' && storage.spec?.volumeName && storage.spec.volumeName !== sourceStorage.spec?.volumeName, 'Separate bound benchmark storage required');
    for (const field of ['storageClassName', 'volumeMode', 'accessModes']) need(JSON.stringify(storage.spec[field]) === JSON.stringify(sourceStorage.spec[field]), 'Benchmark storage class/mode differs from destination');
    need(quantity(storage.spec.resources?.requests?.storage) === quantity(sourceStorage.spec?.resources?.requests?.storage), 'Benchmark storage size differs from destination');
    this.evidence.relayStorage = { benchmark: { name: c.relayStorage.claimName, spec: storage.spec }, destination: { name: c.relayStorage.productionClaimName, spec: sourceStorage.spec } };
    const namespace = await this.json(['get', 'namespace', c.namespace]);
    const policies = await this.json(['get', 'networkpolicies']);
    const pods = await this.json(['get', 'pods']);
    const exposed = await this.json(['get', 'services,ingresses,httproutes']);
    benchmarkNamespaceGuard(c, namespace, policies.items, pods.items, exposed.items);
    const cluster = JSON.parse(await this.execute(['kubectl', `--context=${c.context}`, '--request-timeout=30s', '-n', c.databaseCluster.namespace, 'get', 'cluster', c.databaseCluster.name, '-o', 'json']));
    need(cluster.spec?.imageName?.includes('postgresql:18.1-') && cpu(cluster.spec?.resources?.limits?.cpu) === this.matrix.databaseCpu && memory(cluster.spec?.resources?.limits?.memory) === this.matrix.databaseMemoryBytes, 'Actual CNPG version/resources differ from matrix');
    need(typeof cluster.status?.currentPrimary === 'string', 'CNPG primary identity unavailable');
    const primary = JSON.parse(await this.execute(['kubectl', `--context=${c.context}`, '--request-timeout=30s', '-n', c.databaseCluster.namespace, 'get', 'pod', cluster.status.currentPrimary, '-o', 'json']));
    const database = primary.spec?.containers?.find((x: Json) => x.name === 'postgres');
    need(primary.status?.podIP && database?.image === cluster.spec.imageName && cpu(database.resources?.limits?.cpu) === this.matrix.databaseCpu && memory(database.resources?.limits?.memory) === this.matrix.databaseMemoryBytes, 'Running CNPG primary does not match expected destination envelope');
    need(typeof primary.metadata?.uid === 'string', 'CNPG primary UID unavailable');
    this.databasePrimary = { name: cluster.status.currentPrimary, uid: primary.metadata.uid, address: primary.status.podIP, restarts: postgresRestarts(primary) };
    this.evidence.databaseServerAddress = primary.status.podIP;
    this.evidence.databasePrimaryImageID = primary.status?.containerStatuses?.find((x: Json) => x.name === 'postgres')?.imageID;
    this.evidence.context = c.context; this.evidence.namespace = c.namespace; this.evidence.databaseCluster = { ...c.databaseCluster, image: cluster.spec.imageName, resources: cluster.spec.resources };
    return `cnpg=${c.databaseCluster.namespace}/${c.databaseCluster.name};image=${cluster.spec.imageName};cpus=${this.matrix.databaseCpu};memoryBytes=${this.matrix.databaseMemoryBytes}`;
  }
  controllerDatabaseURL(credentials: string): Promise<string> {
    return this.acquire(() => this.openControllerDatabaseURL(credentials));
  }
  private async openControllerDatabaseURL(credentials: string): Promise<string> {
    benchmarkURLGuard(this.config, credentials);
    need(this.databasePrimary && !this.databaseForward, 'Verified CNPG primary transport required');
    const anchor = this.databasePrimary;
    const args = ['kubectl', `--context=${this.config.context}`, '--request-timeout=30s', '-n', this.config.databaseCluster.namespace];
    const check = () => this.checkDatabasePrimary(args);
    await check();
    const f = await this.portForward([...args, 'pod/' + anchor.name], 5432);
    try {
      await check();
      const endpoint = new URL(f.url);
      need(endpoint.hostname === '127.0.0.1' && /^\d+$/.test(endpoint.port), 'Database forward is not a private loopback endpoint');
      const url = new URL(credentials);
      // A caller supplies credentials, never the destination. Only the owned
      // API-authenticated forward to the verified Pod/UID becomes a SQL endpoint.
      url.hostname = '127.0.0.1'; url.port = endpoint.port;
      this.databaseForward = f; this.databaseForwardArgs = args; this.databaseForwardStarted = Date.now();
      this.evidence.controllerTransport = { context: this.config.context, namespace: this.config.databaseCluster.namespace, pod: anchor.name, uid: anchor.uid, address: anchor.address, localHost: '127.0.0.1', remotePort: 5432 };
      return url.toString();
    } catch (error) { f.stop(); throw error; }
  }
  private async checkDatabasePrimary(args: string[]) {
    const anchor = this.databasePrimary!;
    const pod = JSON.parse(await this.execute([...args, 'get', 'pod', anchor.name, '-o', 'json']));
    // A restarted postgres container keeps its Pod UID and address but lost every session.
    need(pod.metadata?.uid === anchor.uid && pod.status?.podIP === anchor.address && postgresRestarts(pod) === anchor.restarts, 'CNPG primary changed during transport binding');
  }
  /**
   * Replace the database forward between samples. The forward runs through the
   * Kubernetes API (Connect Gateway for production), which ends long-lived
   * streams after roughly half an hour; a run takes hours. A dead forward is
   * replaced at once. An aged one is replaced only when no other sample is
   * using it, because replacing it drops every open SQL session. The
   * replacement binds the same local port, so the controller's pooled clients
   * reconnect to the same URL, and it must reach the same verified primary.
   */
  refreshDatabaseTransport(options: { idle: boolean; maxAgeMs?: number }): Promise<void> {
    if (this.databaseRefresh) return this.databaseRefresh;
    const current = this.databaseForward, args = this.databaseForwardArgs;
    if (!current || !args) return Promise.resolve();
    const dead = current.alive?.() === false, aged = Date.now() - this.databaseForwardStarted >= (options.maxAgeMs ?? 15 * 60_000);
    if (!dead && !(aged && options.idle)) return Promise.resolve();
    const run = this.acquire(async () => {
      const port = Number(new URL(current.url).port);
      await this.checkDatabasePrimary(args);
      // Keep the stopped forward until a replacement is verified, so a failed
      // replacement still fails assertTransportAlive and the next refresh retries.
      const f = await this.rebind(current, local => this.portForward([...args, 'pod/' + this.databasePrimary!.name], 5432, local));
      try {
        need(new URL(f.url).port === String(port), 'Database forward moved to another local port');
        await this.checkDatabasePrimary(args);
      } catch (error) { f.stop(); throw error; }
      this.databaseForward = f; this.databaseForwardStarted = Date.now();
    });
    this.databaseRefresh = run.finally(() => { this.databaseRefresh = undefined; });
    return this.databaseRefresh;
  }
  /**
   * Fail fast, with a readable reason, when a long-lived forward has died. The
   * single database forward lives for the whole run (hours) and nothing else
   * supervised it, so a dropped connection surfaced as an opaque, withheld SQL
   * error on every later sample.
   */
  assertTransportAlive() {
    need(this.databaseForward?.alive?.() !== false, 'Private benchmark database transport exited');
    for (const record of this.pods.values()) need(record.forward?.alive?.() !== false, 'Private benchmark relay transport exited');
  }
  assertControllerAddress(address: unknown) {
    need(this.databaseForward && this.databasePrimary, 'Controller connection has no owned primary transport');
    // Port-forward dials inside the Pod network namespace; PostgreSQL may see
    // loopback rather than PodIP. The owned forward, not this address, binds it.
    need(address === '127.0.0.1' || address === '::1' || address === this.databasePrimary.address, 'Controller server address is inconsistent with its owned primary transport');
  }
  private acquisitions = new Set<Promise<unknown>>();
  private finishing?: Promise<void>;
  private acquire<T>(run: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new SafeDiagnostic('Capacity backend already finished'));
    const pending = Promise.resolve().then(() => {
      need(!this.closed, 'Capacity backend already finished');
      return run();
    }).then(value => {
      need(!this.closed, 'Capacity backend already finished');
      return value;
    });
    this.acquisitions.add(pending);
    void pending.then(() => this.acquisitions.delete(pending), () => this.acquisitions.delete(pending));
    return pending;
  }
  finish(): Promise<void> {
    if (this.finishing) return this.finishing;
    this.closed = true;
    // A late create/forward still owns resources. Wait for every acquisition
    // before sweeping: compensation after finish resolves is too late for the
    // interrupt handler, which exits the process as soon as finish settles.
    // Not instant: acquisition and removal each include API requests and waits
    // with their own timeouts. A second signal still takes the default action.
    return this.finishing = (async () => {
      await Promise.allSettled([...this.acquisitions]);
      await Promise.allSettled([...this.creations]);
      try { await this.close(); } finally { this.databaseForward?.stop(); this.databaseForward = undefined; }
    })();
  }
  private async owned(name: string) {
    const record = this.pods.get(name); need(record, 'Pod was not created by this measurement');
    const pod = await this.json(['get', 'pod', name]); need(pod.metadata.uid === record.uid, 'Benchmark Pod ownership changed'); return pod;
  }
  private async upload(name: string, path: string, data: string, executable = false) {
    need(/^\/(capacity\/[a-zA-Z0-9_.-]+|data\/strfry.conf)$/.test(path), 'Invalid fixture destination');
    await this.owned(name);
    await this.execute([...this.args(), 'exec', '-i', name, '-c', 'relay', '--', 'sh', '-c', `cat > ${path}.new && chmod ${executable ? '755' : '644'} ${path}.new && mv ${path}.new ${path}`], data);
  }
  async updateFixtures(directory: string) {
    const data = await readFile(join(directory, 'calibration.json'), 'utf8');
    for (const name of this.pods.keys()) await this.upload(name, '/capacity/calibration.json', data);
  }
  private creations = new Set<Promise<void>>();
  /**
   * Create the Pod and register it, in one tracked step. If shutdown began
   * while `create` was in flight, finish() swept a map that did not yet hold
   * this Pod; the only place left that can remove it is here. The `closed`
   * check and the map insert run in one synchronous step, so the Pod is either
   * in the sweep's snapshot or removed here. (A Ctrl-C also signals the
   * `kubectl create` child; if it dies after the server accepted the request
   * the UID is never learned and the Pod cannot be tracked. The Pod deadline is
   * the backstop for that residual case.)
   */
  private async createPod(name: string, manifest: Json) {
    // create, never apply/adopt an existing Pod; cleanup is restricted to its returned UID.
    const created = JSON.parse(await this.execute([...this.args(), 'create', '-f', '-', '-o', 'json'], JSON.stringify(manifest)));
    need(created.metadata?.uid, 'Created benchmark Pod has no UID');
    this.pods.set(name, { uid: created.metadata.uid });
    // Compensate a creation that completed after shutdown began, without
    // proceeding to fixture upload or opening a relay. finish() awaits this
    // acquisition and retries the UID-conditioned sweep if compensation fails.
    if (this.closed) {
      try { await this.remove(name); } catch { throw new SafeDiagnostic('A Pod created during shutdown could not be removed; inspect the dedicated namespace'); }
      throw new SafeDiagnostic('Capacity backend already finished');
    }
  }
  start(name: string, config: string, directory: string, contract?: string, communities: [string, string][] = []) {
    return this.acquire(() => this.startOnce(name, config, directory, contract, communities));
  }
  private async startOnce(name: string, config: string, directory: string, contract?: string, communities: [string, string][] = []) {
    need(!this.closed, 'Capacity backend already finished');
    const manifest = benchmarkPod(this.config, this.matrix, name);
    if (contract) (manifest.spec.containers[0].env as Json[]).push({ name: 'MODERATION_COMMUNITY_ORGS', value: JSON.stringify(Object.fromEntries(communities)) });
    const creation = this.createPod(name, manifest);
    this.creations.add(creation);
    try { await creation; } finally { this.creations.delete(creation); }
    await this.execute([...this.args(), 'wait', '--for=jsonpath={.status.phase}=Running', `pod/${name}`, '--timeout=180s']);
    const pod = await this.owned(name);
    this.pods.get(name)!.restarts = relayRestarts(pod);
    const identity = JSON.parse(await this.execute([...this.args(), 'exec', name, '-c', 'relay', '--', 'bun', '-e', "console.log(JSON.stringify({sourceSha:process.env.MODERATION_SOURCE_SHA,platform:process.platform+'/'+(process.arch==='x64'?'amd64':process.arch)}))"]));
    const node = await this.json(['get', 'node', pod.spec.nodeName]);
    verifyRelayReadback(this.config, this.matrix, pod, identity, node);
    this.evidence.relayObservations.push({ image: manifest.spec.containers[0].image, imageID: pod.status.containerStatuses[0].imageID, node: pod.spec.nodeName, identity, resources: pod.spec.containers[0].resources });
    // Prove the mounted dedicated credential names the same isolated DB/role/version
    // before opening the relay; never print the URL or query errors.
    const remoteDb = JSON.parse(await this.execute([...this.args(), 'exec', name, '-c', 'relay', '--', 'bun', '-e', `import postgres from '/opt/divine/node_modules/postgres/src/index.js';${benchmarkURLGuard.toString()};let s;try{benchmarkURLGuard(${JSON.stringify({ databaseRole: this.config.databaseRole, databaseName: this.config.databaseName })},process.env.MODERATION_DATABASE_URL);s=postgres(process.env.MODERATION_DATABASE_URL,{max:1,onnotice:()=>{},connection:{options:''}});const [r]=await s.unsafe(${JSON.stringify(BENCHMARK_IDENTITY_SQL)});console.log(JSON.stringify(r));}catch{process.exitCode=1;}finally{await s?.end({timeout:1});}`]));
    benchmarkLoginGuard(this.config, remoteDb);
    need(remoteDb.database === this.config.databaseName && remoteDb.serverVersion === this.config.postgresVersion && remoteDb.serverAddress === this.evidence.databaseServerAddress, 'Pod benchmark credential does not match verified isolated database');
    await this.upload(name, '/data/strfry.conf', (await readFile(config, 'utf8')).replace(contract ? '/usr/local/bin/relay-policy' : '__no_replace__', '/capacity/entrypoint.sh'));
    for (const file of await readdir(directory)) if (['launcher.ts', 'plugin.sh', 'plugin_failure.sh', 'external_timeout.sh', 'calibration.json'].includes(file)) await this.upload(name, '/capacity/' + file, await readFile(join(directory, file), 'utf8'), file.endsWith('.sh'));
    if (contract) {
      await this.upload(name, '/capacity/contract.json', await readFile(contract, 'utf8'));
      // The real launcher reads its file path at startup. The private wrapper
      // sets only this path, never source identity or an admission bypass.
      await this.upload(name, '/capacity/entrypoint.sh', '#!/bin/sh\nexport MODERATION_CAPACITY_CONTRACT_FILE=/capacity/contract.json\nexec /usr/local/bin/relay-policy\n', true);
    }
    await this.upload(name, '/capacity/ready', 'ready\n');
    const f = await this.portForward([...this.args(), 'pod/' + name]); this.trackRelayForward(name, f);
    return f.url;
  }
  async logs(name: string) { await this.owned(name); return destinationTimingLog(await this.execute([...this.args(), 'logs', name, '-c', 'relay'])); }
  restart(name: string, attempts = 180, intervalMs = 1000) {
    return this.acquire(() => this.restartOnce(name, attempts, intervalMs));
  }
  private async restartOnce(name: string, attempts: number, intervalMs: number) {
    this.pods.get(name)?.forward?.stop();
    const before = await this.owned(name), count = before.status?.containerStatuses?.[0]?.restartCount ?? 0;
    // Never retried: killing PID 1 can end the exec stream with an error, and a
    // repeat would kill the relay that just restarted.
    await this.execute([...this.args(), 'exec', name, '-c', 'relay', '--', 'sh', '-c', 'kill -TERM 1'], undefined, []).catch(() => {});
    for (let n = 0; n < attempts; n++) { const pod = await this.owned(name); if ((pod.status?.containerStatuses?.[0]?.restartCount ?? 0) > count && pod.status?.containerStatuses?.[0]?.state?.running) { this.pods.get(name)!.restarts = relayRestarts(pod); const f = await this.portForward([...this.args(), 'pod/' + name]); this.trackRelayForward(name, f); return f.url; } await Bun.sleep(intervalMs); }
    throw new SafeDiagnostic('Benchmark container did not restart with retained data');
  }
  /**
   * Stop a forward and bind its local port again. kubectl keeps listening
   * until it exits, so an immediate rebind fails with "address already in
   * use": wait for the exit, then retry a refused bind briefly.
   */
  private async rebind(current: Forward, open: (port: number) => Promise<Forward>): Promise<Forward> {
    const port = Number(new URL(current.url).port);
    current.stop();
    await Promise.race([current.exited?.catch(() => {}), Bun.sleep(10_000)]);
    for (let attempt = 1; ; attempt++) {
      try { return await open(port); }
      catch (error) {
        if (attempt >= 3 || !(error instanceof SafeDiagnostic) || error.message !== 'Private benchmark port-forward did not become ready') throw error;
        await Bun.sleep(1000);
      }
    }
  }
  private trackRelayForward(name: string, f: Forward) { const record = this.pods.get(name)!; record.forward = f; record.forwardStarted = Date.now(); }
  /**
   * Replace a relay forward that has exited or is old enough that the
   * Kubernetes API (Connect Gateway for production) is about to end it; the
   * gateway cuts these streams after about 30 minutes, and most cases reuse
   * one relay for longer. The caller must hold no open sample on it: the
   * replacement drops its WebSockets. The new forward binds the same local
   * port and must reach the same owned Pod UID. Resolves with the URL to
   * reconnect to, or undefined when the forward was left alone.
   */
  refreshRelayTransport(name: string, maxAgeMs = 15 * 60_000): Promise<string | undefined> {
    return this.acquire(async () => {
      const record = this.pods.get(name); need(record, 'Pod was not created by this measurement');
      const current = record.forward;
      if (!current) return undefined;
      const dead = current.alive?.() === false, aged = Date.now() - (record.forwardStarted ?? 0) >= maxAgeMs;
      if (!dead && !aged) return undefined;
      const port = new URL(current.url).port;
      // A crashed relay restarts in place with the same UID (restartPolicy Always) and
      // an empty cache. Measuring on would report a cold relay as warm.
      need(relayRestarts(await this.owned(name)) === (record.restarts ?? 0), 'Benchmark relay restarted outside the restart case');
      // The stopped forward stays recorded until a verified replacement exists,
      // so a failed replacement still fails assertTransportAlive.
      const f = await this.rebind(current, local => this.portForward([...this.args(), 'pod/' + name], undefined, local));
      try {
        need(new URL(f.url).port === port, 'Relay forward moved to another local port');
        await this.owned(name);
      } catch (error) { f.stop(); throw error; }
      this.trackRelayForward(name, f);
      return f.url;
    });
  }
  private removals = new Map<string, Promise<void>>();
  /**
   * Concurrent callers share one removal. An interrupt's sweep and the
   * measurement loop's own per-case close can both reach the same Pod; the
   * second delete would find it gone and report "could not be removed" for a
   * Pod that was in fact removed.
   */
  remove(name: string): Promise<void> {
    let removal = this.removals.get(name);
    if (!removal) { removal = this.removeOnce(name).finally(() => this.removals.delete(name)); this.removals.set(name, removal); }
    return removal;
  }
  private async removeOnce(name: string) {
    // Local transport ownership is independent of API reachability and the
    // current remote UID. A failed ownership read must still release the
    // recorded forward without authorizing deletion of a replacement Pod.
    this.pods.get(name)?.forward?.stop();
    const pod = await this.owned(name);
    // Retain PVC files for reviewed cleanup. kubectl exec targets a name,
    // not a UID: even after owned() a replacement could receive a destructive
    // command before the UID-conditioned API delete rejects that replacement.
    // UID precondition prevents a replacement resource from being removed by cleanup.
    await this.execute([...this.args(), 'delete', '--raw', `/api/v1/namespaces/${this.config.namespace}/pods/${name}`, '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: pod.metadata.uid } }));
    await this.execute([...this.args(), 'wait', '--for=delete', `pod/${name}`, '--timeout=90s']);
    this.pods.delete(name);
  }
  async close() {
    let failures = 0;
    for (const name of [...this.pods.keys()]) try { await this.remove(name); } catch { failures++; }
    need(failures === 0, 'Some owned benchmark Pods could not be removed; inspect the dedicated namespace');
  }
}
