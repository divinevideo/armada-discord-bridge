// ABOUTME: Checks the built-in public capacity limits that apply when no measured contract is mounted.
// ABOUTME: Pure tests; no database, relay or contract file is needed.
import { expect, test } from "bun:test";
import { BUILT_IN_CAPACITY_LIMITS, evaluatePublicCapacity, loadPublicCapacity, type PublicCapacitySnapshot } from "./publicCapacity";

const sample = (historyCount: number, extra: Partial<PublicCapacitySnapshot> = {}): PublicCapacitySnapshot => ({
  orgId: "org", communityId: "c".repeat(64), observedAt: Date.now(), historyCount, historyBytes: 3579,
  rekeyCount: 0, streamCount: 3, inFlight: 1, innerAdmissionMs: 200, ...extra,
});

test("with no contract file mounted, public chat runs under the built-in limits", () => {
  const { contract } = loadPublicCapacity({});
  expect(contract).toBe(BUILT_IN_CAPACITY_LIMITS);
  expect(evaluatePublicCapacity(sample(2), contract, Date.now()).state).toBe("normal");
});

test("an unreadable or invalid contract file falls back to the built-in limits", () => {
  expect(loadPublicCapacity({ MODERATION_CAPACITY_CONTRACT_FILE: "/nonexistent/contract.json" }).contract).toBe(BUILT_IN_CAPACITY_LIMITS);
});

test("the built-in limits pause a room below the first measured admission failure", () => {
  const limits = BUILT_IN_CAPACITY_LIMITS;
  // Destination run e first failed admission at 61 history events; the ceiling keeps pause, reserve and in-flight below it.
  expect(limits.thresholds.pauseHistoryCount + limits.thresholds.urgentReserve + limits.maxima.inFlight).toBeLessThan(limits.maxima.historyCount);
  expect(limits.maxima.historyCount).toBeLessThan(61);
  expect(evaluatePublicCapacity(sample(limits.thresholds.warningHistoryCount), limits, Date.now()).state).toBe("warning");
  expect(evaluatePublicCapacity(sample(limits.thresholds.pauseHistoryCount - 1), limits, Date.now()).state).toBe("paused");
  expect(evaluatePublicCapacity(sample(2, { streamCount: limits.maxima.streamCount + 1 }), limits, Date.now()).state).toBe("paused");
  expect(evaluatePublicCapacity(sample(2, { observedAt: Date.now() - limits.maxSampleAgeMs - 1 }), limits, Date.now()).state).toBe("unknown");
});

test("the built-in limits keep a room with 29 public channels open through its one permitted rotation", () => {
  const limits = BUILT_IN_CAPACITY_LIMITS;
  // A room holds 3 + C streams per held root (control, rekey, guestbook, one chat per public channel).
  const streams = (channels: number, roots: number) => (3 + channels) * roots;
  expect(limits.maxima.rekeyCount).toBe(1);
  expect(evaluatePublicCapacity(sample(2, { streamCount: streams(29, 2) }), limits, Date.now()).state).toBe("normal");
  expect(evaluatePublicCapacity(sample(2, { streamCount: streams(30, 2) }), limits, Date.now()).state).toBe("paused");
});
