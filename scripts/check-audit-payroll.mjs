import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildSaveDayReviewQuery, buildSavePayrollLineAdjustmentQuery, createLocalAttendancePayrollRepository,
  createPostgresAttendancePayrollRepository,
} from "../server/attendancePayrollRepository.mjs";
import { createAttendancePayrollService, validatePayrollPolicy } from "../server/services/attendancePayrollService.mjs";
import { createMasterDataEmployeeAccountCommandService } from "../server/services/masterDataEmployeeAccountCommandService.mjs";
import { payrollPositionPolicyRates } from "../shared/payrollPositionCatalog.js";
import { attendanceLunchFixture, setLunchPunches, lunchTestDate, lunchTestMonth, lunchTestNow } from "./helpers/attendanceLunchFixture.mjs";

// Match the existing service test fixture. All persistence is in memory and the
// SQL below is tested with injected responses, never an operator's database.
const now = () => new Date(lunchTestNow);
const service = createAttendancePayrollService({ now, attendanceProvider: { key: "synthetic", fetchPunches: async () => [] } });
const employeeId = "ERP-1111";
const operatorId = "FINANCE-A";
const month = lunchTestMonth;
const makePolicy = (id, effectiveFrom, wage) => ({
  id, effectiveFrom, status: "published", versionLabel: id,
  policy: validatePayrollPolicy({
    regularMinutesPerDay: 480, overtimeMultiplier: 1, seniorityAwards: [],
    positionRates: payrollPositionPolicyRates().map(rate =>
      rate.payrollPositionKey === "PAY-BAG" ? { ...rate, baseHourlyWage: wage } : rate),
  }),
});
function fixture() {
  const workspace = attendanceLunchFixture({ ...createLocalAttendancePayrollRepository(), kind: "postgres" }, employeeId);
  Object.assign(workspace.employees[0], { payrollPositionKey: "PAY-BAG", hireDate: "2026-03-04" });
  workspace.payrollPolicyVersions = [makePolicy("RATE-1", "2026-01-01", 10)];
  workspace.machines = [];
  workspace.operationLogs = [];
  workspace.runtimeIdentityRepository = { async saveState() { return { saved: true }; } };
  setLunchPunches(workspace, ["08:00", "12:00", "13:00", "17:00"]);
  return workspace;
}
const draft = workspace => service.generatePayrollDraft({ workspace, body: { month }, operatorId });
const view = workspace => service.buildEmployeeAttendance({ workspace, month, employeeId });
const advance = (workspace, payrollRunId, action) => service.transitionPayrollRun({
  workspace, payrollRunId, operatorId, action, body: { paymentReference: "SYNTHETIC" },
});

{
  const workspace = fixture();
  const first = await draft(workspace);
  assert.equal(first.payrollLines[0].netWage, 420);
  await advance(workspace, first.payrollRun.id, "review");
  await advance(workspace, first.payrollRun.id, "lock");
  const original = structuredClone(workspace.payrollLines[0]);
  const profiles = createMasterDataEmployeeAccountCommandService({
    now, buildOperationLog: (_, fields) => ({ id: "OP-SYNTHETIC", ...fields }),
  });
  const body = { ...workspace.employees[0], payrollPositionKey: "PAY-TECH", reason: "合成调岗" };
  const missing = await profiles.updateEmployeeProfile({ workspace, employeeId, operatorId, body });
  assert.equal(missing.code, "MASTER_DATA_EMPLOYEE_POSITION_DATE_REQUIRED");
  const result = await profiles.updateEmployeeProfile({
    workspace, employeeId, operatorId, body: { ...body, wageEffectiveFrom: "2026-10-01" },
  });
  assert.equal(result.statusCode, 200);
  for (const wageEffectiveFrom of ["", "2026-08-01", "2026-11-01"]) {
    const edit = await profiles.updateEmployeeProfile({
      workspace, employeeId, operatorId, body: { ...body, wageEffectiveFrom },
    });
    assert.equal(edit.code, "MASTER_DATA_EMPLOYEE_POSITION_DATE_LOCKED");
    assert.equal(workspace.employees[0].wageEffectiveFrom, "2026-10-01");
  }
  const unrelatedEdit = await profiles.updateEmployeeProfile({ workspace, employeeId, operatorId, body });
  assert.equal(unrelatedEdit.statusCode, 200);
  assert.equal(workspace.employees[0].wageEffectiveFrom, "2026-10-01");
  assert.equal(view(workspace).payrollEstimate.netWage, 420);
  const second = await draft(workspace);
  assert.equal(second.payrollLines[0].netWage, 420);
  workspace.payrollPolicyVersions.push(makePolicy("RATE-2", lunchTestDate, 12));
  const third = await draft(workspace);
  assert.equal(third.payrollLines[0].netWage, 436);
  assert.equal(third.payrollLines[0].calculation.rateSegments[0].policyVersionId, "RATE-2");
  assert.deepEqual(workspace.payrollLines.find(row => row.id === original.id), original);
  await advance(workspace, third.payrollRun.id, "review");
  await advance(workspace, third.payrollRun.id, "lock");
  await assert.rejects(advance(workspace, first.payrollRun.id, "payment"), { code: "PAYROLL_RUN_SUPERSEDED" });
  await advance(workspace, third.payrollRun.id, "payment");
  assert.equal((await advance(workspace, third.payrollRun.id, "payment")).replayed, true);
  assert.equal(workspace.payrollRuns.filter(run => run.status === "paid").length, 1);
  const paid = structuredClone(workspace.payrollLines.find(row => row.id === third.payrollLines[0].id));
  const after = workspace.attendancePunches;
  setLunchPunches(workspace, ["08:00", "12:00", "13:00", "17:00"], "2026-09-14");
  workspace.attendancePunches.push(...after);
  const combined = (await draft(workspace)).payrollLines[0];
  assert.equal(combined.netWage, 556);
  assert.equal(combined.performanceAward, 300);
  assert.equal(combined.calculation.rateSegments.length, 2);
  assert.deepEqual(workspace.payrollLines.find(row => row.id === paid.id), paid);
  workspace.payrollPolicyVersions.shift();
  await assert.rejects(draft(workspace), { code: "PAYROLL_DRAFT_BLOCKED" });
  workspace.attendancePunches = after;
  assert.equal((await draft(workspace)).payrollLines[0].netWage, 436);
}

{
  const workspace = fixture();
  const { payrollRun } = await draft(workspace);
  const payrollRunId = payrollRun.id;
  const original = { performanceAward: 300, leaveDeduction: 0, otherDeduction: 0 };
  const savedByA = { ...original, leaveDeduction: 100 };
  const savedByB = { ...original, performanceAward: 400 };
  workspace.attachments = ["A", "B"].map(user => ({
    ownerType: "payroll_run", ownerId: payrollRunId, purpose: "payroll_adjustment_evidence",
    uploadedBy: user, status: "uploaded", fileType: "pdf", mimeType: "application/pdf",
    fileSize: 1024, hasContent: true, metadata: { employeeId }, attachmentId: "ATT-" + user,
  }));
  const adjust = (user, expectedValues, values) => service.updatePayrollLineAdjustment({
    workspace, payrollRunId, employeeId, operatorId: user,
    body: { ...values, expectedValues, reason: "合成复核", evidenceAttachmentIds: ["ATT-" + user] },
  });
  await adjust("A", original, savedByA);
  await assert.rejects(adjust("B", original, savedByB), { code: "PAYROLL_LINE_ADJUSTMENT_CONFLICT" });
  await assert.rejects(adjust("B", undefined, savedByB), { code: "PAYROLL_LINE_ADJUSTMENT_CONFLICT" });
  assert.equal(workspace.payrollLineAdjustments.length, 1);
  const merged = await adjust("B", savedByA, { ...savedByB, leaveDeduction: 100 });
  assert.equal(merged.payrollLine.netWage, 420);
  const query = buildSavePayrollLineAdjustmentQuery(merged);
  assert.match(query.text, /AND leave_deduction = /);
  assert.match(query.text, /FOR UPDATE/);
  assert.deepEqual(merged.adjustment.previousValues, savedByA);
}

{
  const workspace = fixture();
  const last = workspace.attendancePunches.pop();
  const ids = workspace.attendancePunches.map(punch => punch.id);
  const review = body => service.reviewAttendanceDay({
    workspace, employeeId, workDate: lunchTestDate, operatorId, body: { explanation: "合成核对", ...body },
  });
  for (const adjustedWorkMinutes of [4800, 1441, -1, 0.5, null, ""]) {
    await assert.rejects(review({ status: "adjusted", adjustedWorkMinutes }), { code: "ATTENDANCE_REVIEW_MINUTES_INVALID" });
  }
  assert.equal(workspace.attendanceDayReviews.length, 0);
  const first = await review({ status: "approved", expectedPunchIds: ids });
  const old = (await draft(workspace)).payrollLines[0];
  assert.equal(old.attendanceWorkMinutes, 240);
  const sql = buildSaveDayReviewQuery(first.review);
  assert.match(sql.text, /reviewed_punch_ids_json/);
  assert.match(sql.text, /prior_reviews_json/);
  workspace.attendancePunches.push(last);
  const changed = view(workspace);
  assert.equal(changed.days[0].status, "pending_review");
  assert.equal(changed.days[0].statusLabel, "复核后新增打卡");
  assert.equal(changed.days[0].workMinutes, 240);
  assert.equal(changed.days[0].minuteCalculation.calculatedWorkMinutes, 480);
  assert.equal(changed.summary.totalWorkMinutes, 0);
  assert.equal(changed.payrollEstimate, null);
  assert.equal(service.buildPayrollWorkbench({ workspace, month }).summary.latestAttendanceChanged, true);
  await assert.rejects(advance(workspace, old.payrollRunId, "review"), { code: "PAYROLL_ATTENDANCE_CHANGED" });
  await assert.rejects(draft(workspace), { code: "PAYROLL_DRAFT_BLOCKED" });
  await assert.rejects(review({ status: "approved", expectedPunchIds: ids }), { code: "ATTENDANCE_PUNCHES_CHANGED" });
  const second = await review({ status: "approved", expectedPunchIds: [...ids, last.id] });
  assert.equal(second.review.priorReviews[0].adjustedWorkMinutes, 240);
  await assert.rejects(advance(workspace, old.payrollRunId, "review"), { code: "PAYROLL_ATTENDANCE_CHANGED" });
  const fresh = await draft(workspace);
  assert.equal(fresh.payrollLines[0].attendanceWorkMinutes, 480);
  assert.equal(service.buildPayrollWorkbench({ workspace, month }).summary.latestAttendanceChanged, false);
  await advance(workspace, fresh.payrollRun.id, "review");
  assert.equal(workspace.payrollLines.find(row => row.id === old.id).attendanceWorkMinutes, 240);
  await review({ status: "adjusted", adjustedWorkMinutes: 1440 });
  await assert.rejects(advance(workspace, fresh.payrollRun.id, "lock"), { code: "PAYROLL_ATTENDANCE_CHANGED" });
  const replacement = await draft(workspace);
  await advance(workspace, replacement.payrollRun.id, "review");
  await advance(workspace, replacement.payrollRun.id, "lock");
  await review({ status: "adjusted", adjustedWorkMinutes: 0 });
  await assert.rejects(advance(workspace, replacement.payrollRun.id, "payment"), { code: "PAYROLL_ATTENDANCE_CHANGED" });
  assert.equal(workspace.payrollRuns.find(run => run.id === replacement.payrollRun.id).status, "locked");
  assert.equal(workspace.payrollLines.find(row => row.payrollRunId === replacement.payrollRun.id).attendanceWorkMinutes, 1440);
  assert.equal(view(workspace).days[0].review.priorReviews.at(-1).adjustedWorkMinutes, 1440);
}

{
  const migration = readFileSync(new URL("../db/migrations/0072_payroll_review_guards.sql", import.meta.url), "utf8");
  assert.match(migration, /pg_advisory_xact_lock[\s\S]*revision > NEW.revision/);
  assert.match(migration, /BETWEEN 0 AND 1440/);
  const repository = createPostgresAttendancePayrollRepository({
    transactionJson: async () => { throw Object.assign(new Error("superseded"), { code: "23514", constraint: "payroll_current_revision" }); },
  });
  await assert.rejects(repository.transitionPayrollRun({
    workspace: {}, payrollRun: { id: "SYNTHETIC", payrollMonth: month, status: "paid", revision: 1 },
    expectedStatus: "locked",
  }), { code: "PAYROLL_RUN_SUPERSEDED" });
}

console.log("Payroll H1–H5 passed with synthetic service fixtures and SQL contract checks.");
