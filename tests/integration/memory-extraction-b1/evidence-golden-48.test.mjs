// PR-4 G01-G48 golden set x three-arm (A/B/C) matrix test and report
// invariants. Report stores only closed enums/numbers/hashes/projections.
import { describe, expect, it } from '@jest/globals';
import {
  ARM_IDS,
  CASE_IDS,
  G43_CANARIES,
  GOLDEN_SET_ID,
  MIN_EXECUTED_PER_ARM,
  MIN_TOTAL_EXECUTED,
  RELEASE_MANIFEST_BINDING,
  REPORT_SCHEMA_VERSION,
  canonicalJson,
  computeGoldenSetSha256,
  countCanaryHits,
  runGolden48Matrix,
  sha256Hex,
  validateClosedMetrics,
  validateGoldenReport,
} from './helpers/evidence-three-arm-harness.mjs';

describe('PR-4 G01-G48 three-arm evidence golden matrix', () => {
  it('executes 48 IDs x A/B/C (144 cells / 142 executed / 2 N/A) and emits closed private report', async () => {
    const report = await runGolden48Matrix();
    expect(report.schemaVersion).toBe(REPORT_SCHEMA_VERSION);
    expect(report.goldenSetId).toBe(GOLDEN_SET_ID);
    expect(report.goldenSetSha256).toBe(computeGoldenSetSha256());
    expect(report.releaseManifestBinding).toEqual(RELEASE_MANIFEST_BINDING);
    expect(report.releaseManifestBinding.gate).toBe(false);
    expect(report.releaseManifestBinding.releaseManifestSha256).toBeNull();
    expect(report.privacyScan).toEqual({ canaryHits: 0, fieldsChecked: 4 });
    expect(validateClosedMetrics(report.metricsSnapshot)).toEqual({ ok: true, errors: [] });
    expect(report.caseResults).toHaveLength(144);
    for (const armId of ARM_IDS) {
      const arm = report.arms[armId];
      expect(arm.armId).toBe(armId);
      expect(arm.minExecutedRequired).toBe(MIN_EXECUTED_PER_ARM[armId]);
      expect(arm.minExecutedMet).toBe(true);
      expect(arm.executed).toBeGreaterThanOrEqual(MIN_EXECUTED_PER_ARM[armId]);
      expect(arm.passed).toBe(arm.executed);
      expect(arm.failed).toBe(0);
      const rows = report.caseResults.filter((entry) => entry.arm === armId);
      expect(rows).toHaveLength(48);
      expect(new Set(rows.map((entry) => entry.caseId)).size).toBe(48);
      expect(rows.map((entry) => entry.caseId).sort()).toEqual([...CASE_IDS].sort());
      for (const row of rows) {
        if (row.status === 'not_applicable') {
          expect(row.pass).toBeNull();
          expect(row.reason).toBe('arm_a_gate_false_no_b1_projection');
        } else {
          expect(row.status).toBe('run');
          expect(row.pass).toBe(true);
          expect(canonicalJson(row.expected)).toBe(canonicalJson(row.actual));
        }
      }
    }
    expect(report.arms.A.executed).toBe(46);
    expect(report.arms.A.notApplicable).toBe(2);
    expect(report.arms.B.executed).toBe(48);
    expect(report.arms.C.executed).toBe(48);
    const executed = ARM_IDS.reduce((sum, armId) => sum + report.arms[armId].executed, 0);
    const passed = ARM_IDS.reduce((sum, armId) => sum + report.arms[armId].passed, 0);
    const notApplicable = ARM_IDS.reduce((sum, armId) => sum + report.arms[armId].notApplicable, 0);
    expect(executed).toBe(142);
    expect(executed).toBeGreaterThanOrEqual(MIN_TOTAL_EXECUTED);
    expect(passed).toBe(142);
    expect(notApplicable).toBe(2);
    const naRows = report.caseResults.filter((entry) => entry.status === 'not_applicable');
    expect(naRows.map((row) => `${row.arm}:${row.caseId}`).sort()).toEqual(['A:G30', 'A:G31']);
    const validation = validateGoldenReport(report);
    expect(validation).toEqual({ ok: true, errors: [] });
    const copy = { ...report };
    delete copy.reportSha256;
    expect(report.reportSha256).toBe(sha256Hex(canonicalJson(copy)));
    expect(countCanaryHits(JSON.stringify(report), Object.values(G43_CANARIES))).toBe(0);
    expect(JSON.stringify(report)).not.toMatch(/\/Users\/|\/private\//);
    expect(JSON.stringify(report)).not.toContain('CANARY_');
    expect(JSON.stringify(report)).not.toContain('"raw"');
    expect(JSON.stringify(report)).not.toContain('"norm"');
    expect(JSON.stringify(report)).not.toContain('"quote"');
    expect(JSON.stringify(report)).not.toContain('"message"');
  }, 180000);
});
