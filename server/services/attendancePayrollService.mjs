import { payrollAttendanceBasis, payrollAttendanceChanged } from "./payrollAttendanceBasis.mjs";
import { payrollDisbursement } from "../../shared/payrollDisbursement.js";
import { payrollPositionOn } from "./employeePayrollPosition.mjs";
import { createHash, randomUUID } from "node:crypto";
import { validateBusinessAttachment } from "./businessAttachmentValidationService.mjs";
import {
  calculateAttendanceWorkMinutes,
  LEGACY_REVIEWED_ATTENDANCE_MINUTE_VERSION,
  REVIEWED_ATTENDANCE_MINUTE_VERSION,
} from "./attendanceWorkMinutes.mjs";

// Owner 2026-11-03: the deposit (hire month) and the held month (next month) are paid back at
// the year-end settlement, just before the Spring Festival break, whose date changes every
// year. Settlement year Y holds payroll months Y-01 … Y-12; it can be confirmed from
// (Y+1)-01-01 (Shanghai time), when the office pays it before the break. Anyone who left before
// the settlement day forfeits the deposit. Anything withheld later stays pending as a remainder.
const YEAR_END_SETTLEMENT_OPENS_NEXT_YEAR = "01-01";

export function settlementYearOfPayrollMonth(month) {
  return Number(String(month).slice(0, 4));
}

const payrollRunTransitions = Object.freeze({
  draft: new Set(["reviewed"]),
  reviewed: new Set(["locked"]),
  locked: new Set(["paid"]),
  paid: new Set(),
});

export function createAttendancePayrollService(dependencies = {}) {
  const now = dependencies.now ?? (() => new Date());
  const attendanceProvider = dependencies.attendanceProvider;

  return Object.freeze({
    buildEmployeeAttendance,
    buildOwnAttendance,
    buildOwnPayslip,
    acknowledgeOwnPayslip,
    buildYearEndSettlementPreview,
    confirmYearEndSettlement,
    buildPayrollWorkbench,
    buildPayrollReadiness,
    precheckAttendanceSync,
    syncAttendance,
    reviewAttendanceDay,
    savePayrollPolicyVersion,
    generatePayrollDraft,
    updatePayrollLineAdjustment,
    transitionPayrollRun,
    buildPayrollHistory,
    buildPayrollExport,
    createPayrollExport,
  });

  function buildOwnAttendance({ workspace, authContext, month } = {}) {
    const employeeId = cleanText(
      authContext?.user?.employeeId ?? authContext?.employeeId ?? authContext?.user?.employee_id,
    );
    if (!employeeId) {
      throw businessError(
        403,
        "ATTENDANCE_SELF_EMPLOYEE_ID_REQUIRED",
        "当前登录账号尚未绑定正式员工编号，无法查看本人考勤。",
      );
    }
    return buildEmployeeAttendance({ workspace, employeeId, month, selfView: true });
  }

  // Online payslip (owner decision 2026-10-29): an employee sees only their own
  // line from the latest reviewed / locked / paid revision of the month. Drafts stay hidden.
  function buildOwnPayslip({ workspace, authContext, month } = {}) {
    const employeeId = requireOwnEmployeeId(authContext);
    const employee = findEmployee(workspace, employeeId);
    if (!employee) throw businessError(404, "ATTENDANCE_EMPLOYEE_NOT_FOUND", "员工档案不存在。");
    const safeMonth = normalizeMonth(month, now());
    const official = new Set(["reviewed", "locked", "paid"]);
    const runs = new Map((workspace.payrollRuns ?? []).filter((run) => official.has(run.status)).map((run) => [run.id, run]));
    const ownLines = (workspace.payrollLines ?? [])
      .filter((line) => line.employeeId === employeeId && runs.has(line.payrollRunId))
      .map((line) => ({ line, run: runs.get(line.payrollRunId) }));
    const latestByMonth = new Map();
    for (const item of ownLines) {
      const current = latestByMonth.get(item.run.payrollMonth);
      const confirmedPayout = item.run.status === "paid";
      const currentPaid = current?.run.status === "paid";
      if (!current || (confirmedPayout && !currentPaid)
        || (confirmedPayout === currentPaid && Number(item.run.revision) > Number(current.run.revision))) {
        latestByMonth.set(item.run.payrollMonth, item);
      }
    }
    const selected = latestByMonth.get(safeMonth) ?? null;
    const year = String(settlementYearOfPayrollMonth(safeMonth));
    const yearEndSettlement = [...latestByMonth.entries()]
      .filter(([itemMonth]) => String(settlementYearOfPayrollMonth(itemMonth)) === year)
      .reduce((sum, [, item]) => ({
        insuranceDeposit: round(sum.insuranceDeposit + nonNegativeNumber(item.line.calculation?.withholding?.insuranceDepositWithheld), 2),
        heldWage: round(sum.heldWage + nonNegativeNumber(item.line.calculation?.withholding?.heldWage), 2),
      }), { insuranceDeposit: 0, heldWage: 0 });
    const payslip = selected ? projectPayslip(selected, workspace) : null;
    if (payslip) {
      const acknowledgement = (workspace.payslipAcknowledgements ?? []).find((item) => item.payrollLineId === selected.line.id);
      payslip.acknowledgedAt = cleanText(acknowledgement?.acknowledgedAt);
    }
    return {
      month: safeMonth,
      employee: { employeeId, name: cleanText(employee.name), roleName: cleanText(employee.roleName) },
      payslip,
      availableMonths: [...latestByMonth.keys()].sort().reverse(),
      yearEndSettlement: {
        year,
        ...yearEndSettlement,
        total: round(yearEndSettlement.insuranceDeposit + yearEndSettlement.heldWage, 2),
        ...ownYearEndSettledState(workspace, employeeId, year, yearEndSettlement),
      },
    };
  }

  // Replaces the 工资确认签名 column of the wage book (owner 2026-11-03): the employee confirms
  // exactly the revision they are looking at; a newer revision needs a new confirmation.
  async function acknowledgeOwnPayslip({ workspace, authContext, body = {}, operatorId = "" } = {}) {
    const employeeId = requireOwnEmployeeId(authContext);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cleanText(body.month))) {
      throw businessError(400, "PAYSLIP_MONTH_REQUIRED", "请先选择要确认的工资月份。");
    }
    const view = buildOwnPayslip({ workspace, authContext, month: body.month });
    const slip = view.payslip;
    if (!slip) throw businessError(409, "PAYSLIP_NOT_AVAILABLE", "本月工资还没有复核，暂时不能确认。");
    // The client sends the amount it showed; a mismatch means the screen was stale (e.g. another month).
    if (Number(body.revision) !== slip.revision
      || (body.netWage !== undefined && round(Number(body.netWage), 2) !== slip.netWage)) {
      throw businessError(409, "PAYSLIP_REVISION_CHANGED", "工资条已经更新，请刷新后看清楚再确认。");
    }
    if (slip.acknowledgedAt) return { acknowledgement: { acknowledgedAt: slip.acknowledgedAt }, replayed: true };
    const run = (workspace.payrollRuns ?? []).find((item) => item.payrollMonth === slip.payrollMonth && Number(item.revision) === slip.revision);
    const line = (workspace.payrollLines ?? []).find((item) => item.payrollRunId === run?.id && item.employeeId === employeeId);
    if (!run || !line) throw businessError(409, "PAYSLIP_NOT_AVAILABLE", "本月工资还没有复核，暂时不能确认。");
    return workspace.attendancePayrollRepository.recordPayslipAcknowledgement({
      workspace,
      acknowledgement: {
        id: `PSA-${randomUUID()}`,
        payrollLineId: line.id,
        payrollRunId: run.id,
        employeeId,
        payrollMonth: slip.payrollMonth,
        revision: slip.revision,
        netWage: slip.netWage,
        payableNow: slip.payableNow,
        acknowledgedBy: cleanText(authContext?.user?.userId ?? authContext?.userId) || cleanText(operatorId),
        acknowledgedAt: now().toISOString(),
      },
    });
  }

  // Year-end wage settlement (owner 2026-11-02): pay out the held month and the insurance
  // deposit withheld from paid payroll months of the year; the deposit is forfeited by an
  // employee who left before year end. Release review 2026-11-03: it can only be confirmed
  // from the settlement window, and anything withheld after an earlier settlement (e.g. a held
  // month paid later) stays pending as the remainder instead of being dropped.
  function buildYearEndSettlementPreview({ workspace, year } = {}) {
    // Without a year: in January / February the office is settling last year, otherwise this year.
    const today = shanghaiDate(now());
    const settlementYear = Number.parseInt(cleanText(year) || String(Number(today.slice(0, 4)) - (today.slice(5, 7) <= "02" ? 1 : 0)), 10);
    if (!Number.isInteger(settlementYear) || settlementYear < 2000 || settlementYear > 2100) {
      throw businessError(400, "PAYROLL_YEAR_END_YEAR_INVALID", "请选择正确的结算年份。");
    }
    const yearText = String(settlementYear);
    const paidRuns = new Map((workspace.payrollRuns ?? [])
      .filter((run) => run.status === "paid" && /^\d{4}-\d{2}$/.test(cleanText(run.payrollMonth))
        && settlementYearOfPayrollMonth(cleanText(run.payrollMonth)) === settlementYear)
      .map((run) => [run.id, run]));
    const latestByEmployeeMonth = new Map();
    for (const line of workspace.payrollLines ?? []) {
      const run = paidRuns.get(line.payrollRunId);
      if (!run) continue;
      const key = `${line.employeeId}|${run.payrollMonth}`;
      const current = latestByEmployeeMonth.get(key);
      if (!current || Number(run.revision) > Number(current.run.revision)) latestByEmployeeMonth.set(key, { line, run });
    }
    const totals = new Map();
    for (const { line } of latestByEmployeeMonth.values()) {
      const withholding = line.calculation?.withholding;
      if (!withholding) continue;
      const current = totals.get(line.employeeId) ?? { heldWage: 0, insuranceDeposit: 0 };
      current.heldWage = round(current.heldWage + nonNegativeNumber(withholding.heldWage), 2);
      current.insuranceDeposit = round(current.insuranceDeposit + nonNegativeNumber(withholding.insuranceDepositWithheld), 2);
      totals.set(line.employeeId, current);
    }
    const settled = summarizeYearEndSettlements(workspace, settlementYear);
    const confirmableFrom = `${settlementYear + 1}-${YEAR_END_SETTLEMENT_OPENS_NEXT_YEAR}`;
    const confirmable = today >= confirmableFrom;
    const rows = [...totals.entries()]
      .filter(([, amount]) => amount.heldWage > 0 || amount.insuranceDeposit > 0)
      .map(([employeeId, amount]) => {
        const employee = findEmployee(workspace, employeeId) ?? {};
        const departureDate = employeeDepartureDate(employee);
        // Gone by the settlement day (or by year end, if already past it when previewing early).
        const leftBeforeYearEnd = Boolean(departureDate) && departureDate < (confirmable ? today : `${yearText}-12-31`);
        const done = settled.get(employeeId) ?? { heldWage: 0, insuranceDeposit: 0, payableAmount: 0, count: 0, latest: null };
        const heldWage = Math.max(0, round(amount.heldWage - done.heldWage, 2));
        const insuranceDeposit = Math.max(0, round(amount.insuranceDeposit - done.insuranceDeposit, 2));
        const depositForfeited = leftBeforeYearEnd ? insuranceDeposit : 0;
        const pending = heldWage > 0 || insuranceDeposit > 0;
        return {
          employeeId,
          name: cleanText(employee.name),
          roleName: cleanText(employee.roleName),
          departureDate,
          heldWage,
          insuranceDeposit,
          depositForfeited,
          payableAmount: round(heldWage + insuranceDeposit - depositForfeited, 2),
          note: leftBeforeYearEnd ? "未干到年底结算，保险押金由个人承担" : "",
          settledSeq: done.count,
          alreadySettledAmount: done.payableAmount,
          settledAt: pending ? "" : cleanText(done.latest?.settledAt),
          paymentReference: pending ? "" : cleanText(done.latest?.paymentReference),
        };
      })
      .sort((left, right) => left.employeeId.localeCompare(right.employeeId));
    const pending = rows.filter((row) => !row.settledAt);
    const previewDigest = sha256(JSON.stringify({ year: settlementYear, pending: pending.map(({ employeeId, heldWage, insuranceDeposit, depositForfeited, payableAmount, settledSeq }) => ({ employeeId, heldWage, insuranceDeposit, depositForfeited, payableAmount, settledSeq })) }));
    return {
      year: settlementYear,
      confirmableFrom,
      confirmable,
      rows,
      pendingCount: pending.length,
      pendingTotal: round(pending.reduce((sum, row) => sum + row.payableAmount, 0), 2),
      previewDigest,
    };
  }

  async function confirmYearEndSettlement({ workspace, body = {}, operatorId } = {}) {
    const paymentReference = cleanText(body.paymentReference);
    if (!paymentReference) throw businessError(400, "PAYROLL_PAYMENT_REFERENCE_REQUIRED", "确认年底结算必须填写付款凭证编号。");
    const preview = buildYearEndSettlementPreview({ workspace, year: body.year });
    if (!preview.confirmable) {
      throw businessError(409, "PAYROLL_YEAR_END_NOT_OPEN", `${preview.year} 年的年底结算要到 ${preview.confirmableFrom} 以后（春节放假前发放时）才能确认。`);
    }
    if (cleanText(body.previewDigest) !== preview.previewDigest) {
      throw businessError(409, "PAYROLL_YEAR_END_PREVIEW_CHANGED", "年底结算名单或金额已变化，请刷新后重新核对。");
    }
    const pending = preview.rows.filter((row) => !row.settledAt);
    if (!pending.length) throw businessError(409, "PAYROLL_YEAR_END_NOTHING_PENDING", "今年没有待年底结算的押金或压月工资。");
    const settledAt = now().toISOString();
    return workspace.attendancePayrollRepository.recordYearEndSettlements({
      workspace,
      settlements: pending.map((row) => ({
        id: `PYE-${preview.year}-${randomUUID()}`,
        settlementYear: preview.year,
        employeeId: row.employeeId,
        settlementSeq: row.settledSeq + 1,
        heldWage: row.heldWage,
        insuranceDeposit: row.insuranceDeposit,
        depositForfeited: row.depositForfeited,
        payableAmount: row.payableAmount,
        previewDigest: preview.previewDigest,
        paymentReference,
        settledBy: cleanText(operatorId),
        settledAt,
      })),
    });
  }

  function summarizeYearEndSettlements(workspace, settlementYear) {
    const byEmployee = new Map();
    for (const item of workspace.yearEndSettlements ?? []) {
      if (Number(item.settlementYear) !== Number(settlementYear)) continue;
      const current = byEmployee.get(item.employeeId) ?? { heldWage: 0, insuranceDeposit: 0, payableAmount: 0, count: 0, latest: null };
      current.heldWage = round(current.heldWage + nonNegativeNumber(item.heldWage), 2);
      current.insuranceDeposit = round(current.insuranceDeposit + nonNegativeNumber(item.insuranceDeposit), 2);
      current.payableAmount = round(current.payableAmount + nonNegativeNumber(item.payableAmount), 2);
      current.count = Math.max(current.count + 1, Number(item.settlementSeq) || 0);
      if (!current.latest || cleanText(item.settledAt) > cleanText(current.latest.settledAt)) current.latest = item;
      byEmployee.set(item.employeeId, current);
    }
    return byEmployee;
  }

  // The payslip shows the latest settlement and what is still withheld after it.
  function ownYearEndSettledState(workspace, employeeId, year, totals) {
    const done = summarizeYearEndSettlements(workspace, year).get(employeeId);
    if (!done) return { settledAt: "" };
    const remaining = round(Math.max(0, totals.heldWage - done.heldWage) + Math.max(0, totals.insuranceDeposit - done.insuranceDeposit), 2);
    return { settledAt: cleanText(done.latest?.settledAt), settledAmount: done.payableAmount, remainingAfterSettlement: remaining };
  }

  function buildEmployeeAttendance({ workspace, employeeId, month, selfView = false } = {}) {
    const safeMonth = normalizeMonth(month, now());
    const calculationAsOf = payrollCalculationAsOf(safeMonth, now());
    const employee = findEmployee(workspace, employeeId);
    if (!employee) throw businessError(404, "ATTENDANCE_EMPLOYEE_NOT_FOUND", "员工档案不存在。");
    const days = buildAttendanceDays({ workspace, employee, month: safeMonth });
    const confirmedDays = days.filter((day) => day.status !== "pending_review");
    const totalWorkMinutes = confirmedDays.reduce((sum, day) => sum + day.workMinutes, 0);
    const pendingExceptionCount = days.filter((day) => day.status === "pending_review").length;
    const activePolicy = findMonthPayrollPolicy(workspace, safeMonth);
    const { estimate, issue } = resolveWorkdayPayroll({
      workspace, employee, days: confirmedDays, month: safeMonth, asOf: calculationAsOf,
    });
    return {
      employee: employeeProjection(employee, calculationAsOf),
      month: safeMonth,
      days: selfView ? days.map(day => ({ ...day, review: null })) : days,
      summary: {
        attendanceDayCount: days.length,
        totalWorkMinutes,
        totalWorkHours: round(totalWorkMinutes / 60, 2),
        pendingExceptionCount,
        estimatedExcludedDayCount: days.length - confirmedDays.length,
        attendanceMapped: Boolean(employee.attendanceProvider && employee.attendanceExternalId),
      },
      payrollEstimate: estimate,
      estimateStatus: !activePolicy ? "policy_not_published" : issue ? "rate_unavailable" : confirmedDays.length ? "available" : "attendance_not_available",
      estimateLabel: !activePolicy ? "计薪规则未发布" : issue || (confirmedDays.length ? "截至今日预估" : "本月尚无可计薪考勤"),
      selfView,
      generatedAt: now().toISOString(),
    };
  }

  function buildPayrollWorkbench({ workspace, month } = {}) {
    const workbench = buildPayrollInputs({ workspace, month });
    const formalReadiness = buildPayrollReadiness({ workspace, month: workbench.month });
    return {
      ...workbench,
      formalReadiness,
      summary: { ...workbench.summary, draftReady: formalReadiness.ready },
    };
  }

  function buildPayrollInputs({ workspace, month } = {}) {
    const safeMonth = normalizeMonth(month, now());
    const calculationAsOf = payrollCalculationAsOf(safeMonth, now());
    const activePolicy = findMonthPayrollPolicy(workspace, safeMonth);
    const attendanceImportCoverage = buildVerifiedAttendanceImportCoverage(workspace, safeMonth, now());
    const verifiedAttendanceImports = attendanceImportCoverage.verifiedImports;
    const employees = employeesForPayrollMonth(workspace, safeMonth)
      .map((employee) => {
        const days = buildAttendanceDays({ workspace, employee, month: safeMonth });
        const confirmedDays = days.filter((day) => day.status !== "pending_review");
        const totalWorkMinutes = confirmedDays.reduce((sum, day) => sum + day.workMinutes, 0);
        const pendingExceptionCount = days.filter((day) => day.status === "pending_review").length;
        const { estimate, issue } = resolveWorkdayPayroll({
          workspace, employee, days: confirmedDays, month: safeMonth, asOf: calculationAsOf,
        });
        const blockers = employeePayrollInputBlockers(employee, days, issue);
        if (!activePolicy) blockers.push("计薪规则未发布");
        if (pendingExceptionCount) blockers.push(`${pendingExceptionCount} 天考勤待复核`);
        if (!attendanceImportCoverage.periodClosed) blockers.push("计薪月份尚未结束");
        else if (!attendanceImportCoverage.complete) blockers.push("整月考勤导入未完成");
        return {
          ...employeeProjection(employee, calculationAsOf),
          rateCovered: Boolean(activePolicy && !issue && (estimate || resolvePayrollPositionRate(activePolicy, employee.payrollPositionKey))),
          totalWorkMinutes,
          totalWorkHours: round(totalWorkMinutes / 60, 2),
          attendanceDayCount: days.length,
          pendingExceptionCount,
          estimate,
          blockers,
          readyForDraft: blockers.length === 0,
        };
      });
    const payrollRuns = (workspace?.payrollRuns ?? [])
      .filter((run) => run.payrollMonth === safeMonth)
      .sort((left, right) => Number(right.revision) - Number(left.revision));
    return {
      month: safeMonth,
      policyVersion: activePolicy ? policyProjection(activePolicy) : null,
      employees,
      payrollRuns,
      summary: {
        employeeCount: employees.length,
        latestAttendanceChanged: payrollAttendanceChanged(workspace, payrollRuns[0]),
        readyCount: employees.filter((employee) => employee.readyForDraft).length,
        blockedCount: employees.filter((employee) => !employee.readyForDraft).length,
        verifiedAttendanceImportCount: verifiedAttendanceImports.length,
        payrollPeriodClosed: attendanceImportCoverage.periodClosed,
        attendanceCoverageComplete: attendanceImportCoverage.complete,
        attendanceCoverageGapCount: attendanceImportCoverage.gapCount,
        draftReady:
          employees.length > 0 &&
          employees.every((employee) => employee.readyForDraft) &&
          attendanceImportCoverage.complete,
        pendingAttendanceReviewCount: employees.reduce(
          (sum, employee) => sum + employee.pendingExceptionCount,
          0,
        ),
      },
      sourceStatus: resolveAttendanceSourceStatus(workspace, attendanceProvider),
    };
  }

  function buildPayrollReadiness({ workspace, month } = {}) {
    const workbench = buildPayrollInputs({ workspace, month });
    const employees = employeesForPayrollMonth(workspace, workbench.month);
    const activeEmployees = (workspace?.employees ?? []).filter(isCurrentPayrollEmployee);
    const hasPayrollEmployees = employees.length > 0;
    const activeEmployeeIds = new Set(activeEmployees.map((employee) => cleanText(employee.id)).filter(Boolean));
    const readyAccountEmployeeIds = new Set(
      (workspace?.users ?? [])
        .filter((user) => activeEmployeeIds.has(cleanText(user.employeeId)) && isPayrollSelfAccountReady(user))
        .map((user) => cleanText(user.employeeId)),
    );
    const attendanceImportCoverage = buildVerifiedAttendanceImportCoverage(workspace, workbench.month, now());
    const profileCompleteCount = employees.filter(
      (employee) => isValidDateOnly(employee.birthDate) && isValidDateOnly(employee.hireDate),
    ).length;
    const payrollPositionCompleteCount = employees.filter(
      (employee) => cleanText(employee.payrollPositionKey),
    ).length;
    const policyRateCompleteCount = workbench.employees.filter((employee) => employee.rateCovered).length;
    const attendanceMappedCount = employees.filter(
      (employee) => cleanText(employee.attendanceProvider) && cleanText(employee.attendanceExternalId),
    ).length;
    const repositoryKind = cleanText(workspace?.attendancePayrollRepository?.kind);
    const policyPublished = Boolean(workbench.policyVersion);
    const ratesCoverEmployees = policyRateCompleteCount === employees.length;
    const criteria = [
      readinessCriterion("postgres_repository", "工资考勤使用 PostgreSQL", repositoryKind === "postgres", {
        repositoryKind: repositoryKind || "未配置",
      }, "工资考勤尚未使用 PostgreSQL"),
      readinessCriterion("attendance_source", "真实考勤来源已配置", workbench.sourceStatus.configured, {
        provider: workbench.sourceStatus.provider || "未配置",
        configured: workbench.sourceStatus.configured,
      }, "真实考勤来源未配置"),
      readinessCriterion("employee_profiles", "本月计薪员工出生和入职资料完整", hasPayrollEmployees && profileCompleteCount === employees.length, {
        readyCount: profileCompleteCount,
        totalCount: employees.length,
      }, hasPayrollEmployees ? "本月计薪员工出生或入职资料未补齐" : "本月没有可计薪员工"),
      readinessCriterion("payroll_positions", "本月计薪员工工资岗位映射完整", hasPayrollEmployees && payrollPositionCompleteCount === employees.length, {
        readyCount: payrollPositionCompleteCount,
        totalCount: employees.length,
      }, hasPayrollEmployees ? "本月计薪员工工资岗位尚未映射完整" : "本月没有可计薪员工"),
      readinessCriterion("attendance_mappings", "本月计薪员工考勤身份映射完整", hasPayrollEmployees && attendanceMappedCount === employees.length, {
        readyCount: attendanceMappedCount,
        totalCount: employees.length,
      }, hasPayrollEmployees ? "本月计薪员工考勤身份尚未映射完整" : "本月没有可计薪员工"),
      readinessCriterion("payroll_policy", "本月岗位费率规则已发布", policyPublished && ratesCoverEmployees, {
        versionId: workbench.policyVersion?.id || "",
        published: policyPublished,
        readyCount: policyRateCompleteCount,
        totalCount: employees.length,
      }, policyPublished ? "本月岗位费率未覆盖全部计薪岗位" : "本月计薪规则未发布"),
      readinessCriterion("attendance_import", "本月自然月考勤已整月同步且无未匹配身份", attendanceImportCoverage.complete, {
        verifiedBatchCount: attendanceImportCoverage.verifiedImports.length,
        periodClosed: attendanceImportCoverage.periodClosed,
        coverageGapCount: attendanceImportCoverage.gapCount,
      }, attendanceImportCoverage.periodClosed ? "本月自然月考勤尚未整月同步" : "计薪月份尚未结束，考勤尚未整月同步"),
      readinessCriterion("attendance_reviews", "本月考勤异常已全部复核", workbench.summary.pendingAttendanceReviewCount === 0, {
        pendingCount: workbench.summary.pendingAttendanceReviewCount,
      }, "本月仍有考勤异常待复核"),
      readinessCriterion("payroll_inputs", "本月全部员工计薪输入和任职边界已核对", workbench.summary.draftReady, {
        readyCount: workbench.summary.readyCount,
        totalCount: employees.length,
      }, "本月员工计薪输入或任职边界尚未核对"),
      readinessCriterion("employee_self_accounts", "当前在职员工本人账号已完成启用和改密", activeEmployees.length > 0 && readyAccountEmployeeIds.size === activeEmployees.length, {
        readyCount: readyAccountEmployeeIds.size,
        totalCount: activeEmployees.length,
      }, activeEmployees.length ? "当前在职员工本人账号尚未完成启用和改密" : "当前没有在职员工账号可核对"),
    ];
    const blockingCriteria = criteria.filter((item) => item.status !== "passed");
    return {
      status: blockingCriteria.length ? "blocked" : "ready",
      ready: blockingCriteria.length === 0,
      month: workbench.month,
      summary: {
        passedCount: criteria.length - blockingCriteria.length,
        totalCount: criteria.length,
        blockingCount: blockingCriteria.length,
        employeeCount: employees.length,
      },
      criteria,
      blockingCriteria,
      safeguards: {
        employeeIdentitiesExposed: false,
        attendanceTokenExposed: false,
        connectionStringExposed: false,
        nonMutating: true,
      },
      checkedAt: now().toISOString(),
    };
  }

  async function precheckAttendanceSync({ workspace, body = {} } = {}) {
    const { providerKey, rangeStart, rangeEnd, fetched } = await fetchAttendanceSourceRecords({
      workspace,
      body,
      month: body.month,
    });
    const assessment = assessAttendanceSource({ workspace, providerKey, rangeStart, rangeEnd, fetched });
    const checkedAt = now();
    const coverageConfirmationNeeded = assessment.ready && assessment.summary.newRecordCount === 0
      && assessAttendanceImportCoverage(workspace, { rangeStart, rangeEnd, asOf: checkedAt }).gapCount > 0;
    return {
      status: assessment.ready ? "passed" : "blocked",
      ready: assessment.ready,
      provider: providerKey,
      rangeStart,
      rangeEnd,
      summary: assessment.summary,
      employeeMappingCoverage: {
        mappedCount: assessment.uniquelyMappedEmployeeCount,
        totalCount: assessment.employeeCount,
        complete: assessment.employeeCount > 0 && assessment.uniquelyMappedEmployeeCount === assessment.employeeCount,
      },
      blockingReasons: assessment.blockingReasons,
      importRecommended: assessment.ready && (assessment.summary.newRecordCount > 0 || coverageConfirmationNeeded),
      coverageConfirmationNeeded,
      safeguards: {
        readOnly: true,
        formalDataWritten: false,
        employeeIdentitiesExposed: false,
        externalPersonIdsExposed: false,
        punchIdsExposed: false,
        sourcePayloadExposed: false,
        attendanceTokenExposed: false,
      },
      checkedAt: checkedAt.toISOString(),
    };
  }

  async function syncAttendance({ workspace, body = {}, operatorId } = {}) {
    const { providerKey, rangeStart, rangeEnd, fetched } = await fetchAttendanceSourceRecords({
      workspace,
      body,
    });
    const assessment = assessAttendanceSource({ workspace, providerKey, rangeStart, rangeEnd, fetched });
    if (!assessment.ready) {
      throw businessError(
        409,
        "ATTENDANCE_SYNC_PRECHECK_BLOCKED",
        "正式考勤导入前的服务端来源复核未通过；请先修复预检阻塞项后重试。",
      );
    }
    const importedAt = now().toISOString();
    const punches = [];
    for (const record of fetched) {
      const externalPunchId = cleanText(record?.externalPunchId ?? record?.id);
      const externalEmployeeId = cleanText(record?.externalEmployeeId ?? record?.employeeId);
      const punchedAt = cleanText(record?.punchedAt ?? record?.time);
      const employeeId = assessment.mappings.get(externalEmployeeId)[0].id;
      punches.push({
        id: `ATP-${randomUUID()}`,
        provider: providerKey,
        externalPunchId,
        employeeId,
        externalEmployeeId,
        punchedAt: new Date(punchedAt).toISOString(),
        localWorkDate: normalizeSourceLocalDate(record?.localWorkDate, punchedAt),
        eventType: cleanText(record?.eventType) || "punch",
        sourceHash: sha256(JSON.stringify(record ?? {})),
        rawPayload: record && typeof record === "object" ? record : {},
        createdAt: importedAt,
      });
    }
    const importablePunches = punches.filter((punch) => !assessment.existingKeys.has(punch.externalPunchId));
    const batch = {
      id: `ATB-${randomUUID()}`,
      provider: providerKey,
      rangeStart,
      rangeEnd,
      status: "completed",
      fetchedCount: fetched.length,
      importedCount: importablePunches.length,
      duplicateCount: assessment.summary.alreadyImportedRecordCount,
      unmatchedCount: 0,
      issues: [],
      requestedBy: operatorId,
      createdAt: importedAt,
      completedAt: importedAt,
    };
    return workspace.attendancePayrollRepository.importPunches({
      workspace,
      batch,
      punches: importablePunches,
    });
  }

  async function fetchAttendanceSourceRecords({ workspace, body = {}, month } = {}) {
    const provider = attendanceProvider ?? workspace?.attendanceProvider;
    if (typeof provider?.fetchPunches !== "function") {
      throw businessError(
        503,
        "ATTENDANCE_PROVIDER_NOT_CONFIGURED",
        "真实考勤来源尚未配置，系统不会使用示例打卡数据。",
      );
    }
    const currentTime = now();
    const requestedMonth = cleanText(month);
    const monthRange = requestedMonth && payrollMonthTimestampRange(normalizeMonth(requestedMonth, currentTime));
    const rangeStart = monthRange ? monthRange.rangeStart : normalizeTimestamp(body.rangeStart, "rangeStart");
    const rangeEnd = monthRange
      ? new Date(Math.min(Date.parse(monthRange.rangeEnd), currentTime.getTime())).toISOString()
      : normalizeTimestamp(body.rangeEnd, "rangeEnd");
    if (monthRange && Date.parse(rangeStart) >= currentTime.getTime()) {
      throw businessError(400, "ATTENDANCE_SYNC_FUTURE_RANGE", "所选工资月份还没有开始，不能同步未来考勤。");
    }
    if (Date.parse(rangeEnd) <= Date.parse(rangeStart)) {
      throw businessError(400, "ATTENDANCE_SYNC_RANGE_INVALID", "考勤同步结束时间必须晚于开始时间。");
    }
    if (Date.parse(rangeEnd) > currentTime.getTime()) {
      throw businessError(400, "ATTENDANCE_SYNC_FUTURE_RANGE", "考勤同步不能包含尚未发生的时间；请同步截至当前的记录，月末再补齐整月。");
    }
    const providerKey = cleanText(provider.key ?? body.provider).toLowerCase();
    if (!providerKey) {
      throw businessError(500, "ATTENDANCE_PROVIDER_KEY_REQUIRED", "考勤来源缺少稳定来源标识。");
    }
    const fetched = await provider.fetchPunches({ rangeStart, rangeEnd });
    if (!Array.isArray(fetched)) {
      throw businessError(502, "ATTENDANCE_PROVIDER_RESPONSE_INVALID", "考勤来源返回的数据格式无效。");
    }
    return { providerKey, rangeStart, rangeEnd, fetched };
  }

  async function reviewAttendanceDay({ workspace, employeeId, workDate, body = {}, operatorId } = {}) {
    const employee = findEmployee(workspace, employeeId);
    if (!employee) throw businessError(404, "ATTENDANCE_EMPLOYEE_NOT_FOUND", "员工档案不存在。");
    if (!isValidDateOnly(cleanText(workDate))) {
      throw businessError(400, "ATTENDANCE_WORK_DATE_INVALID", "考勤日期格式无效。");
    }
    const status = cleanText(body.status);
    if (!new Set(["approved", "adjusted", "rejected"]).has(status)) {
      throw businessError(400, "ATTENDANCE_REVIEW_STATUS_INVALID", "考勤复核状态无效。");
    }
    const explanation = cleanText(body.explanation);
    if (!explanation) {
      throw businessError(400, "ATTENDANCE_REVIEW_EXPLANATION_REQUIRED", "考勤复核必须填写说明。");
    }
    const sourcePunches = (workspace.attendancePunches ?? [])
      .filter((punch) => punch.employeeId === employeeId && punch.localWorkDate === workDate)
      .sort((left, right) => Date.parse(left.punchedAt) - Date.parse(right.punchedAt));
    const reviewedPunchIds = sourcePunches.map(punch => punch.id).sort();
    if (!reviewedPunchIds.length || (body.expectedPunchIds !== undefined &&
      (!Array.isArray(body.expectedPunchIds) || JSON.stringify([...body.expectedPunchIds].sort()) !== JSON.stringify(reviewedPunchIds)))) {
      throw businessError(409, "ATTENDANCE_PUNCHES_CHANGED", "打卡记录已变化，请刷新后重新核对。");
    }
    // A newly approved review freezes the server-calculated minute value in
    // the existing review column. Old approvals without that snapshot retain
    // their original pairwise minutes until an explicit human re-review.
    const adjustedWorkMinutes = status === "adjusted"
      ? reviewMinutes(body.adjustedWorkMinutes)
      : status === "approved"
        ? calculateAttendanceWorkMinutes(sourcePunches.map((punch) => punch.punchedAt), {
          excludeLunch: !isSilkScreenEmployee(employee),
        }).workMinutes
        : null;
    if (status === "approved") reviewMinutes(adjustedWorkMinutes);
    const changedAt = now().toISOString();
    const existing = (workspace.attendanceDayReviews ?? []).find(
      (review) => review.employeeId === employeeId && review.workDate === workDate,
    );
    const review = {
      id: existing?.id || `ADR-${randomUUID()}`,
      employeeId,
      workDate,
      status,
      explanation,
      adjustedWorkMinutes,
      reviewedPunchIds,
      evidenceAttachmentIds: Array.isArray(body.evidenceAttachmentIds)
        ? body.evidenceAttachmentIds.map(cleanText).filter(Boolean)
        : [],
      reviewedBy: operatorId,
      reviewedAt: changedAt,
      createdAt: existing?.createdAt || changedAt,
      updatedAt: changedAt,
    };
    return workspace.attendancePayrollRepository.saveDayReview({ workspace, review });
  }

  async function savePayrollPolicyVersion({ workspace, body = {}, operatorId } = {}) {
    const status = cleanText(body.status) || "draft";
    if (!new Set(["draft", "published", "retired"]).has(status)) {
      throw businessError(400, "PAYROLL_POLICY_STATUS_INVALID", "计薪规则状态无效。");
    }
    const effectiveFrom = normalizeIsoDate(body.effectiveFrom, "effectiveFrom");
    const effectiveTo = body.effectiveTo ? normalizeIsoDate(body.effectiveTo, "effectiveTo") : "";
    if (effectiveTo && effectiveTo < effectiveFrom) {
      throw businessError(400, "PAYROLL_POLICY_DATE_RANGE_INVALID", "计薪规则结束日期不能早于开始日期。");
    }
    const versionLabel = cleanText(body.versionLabel);
    if (!versionLabel || versionLabel.length > 120) {
      throw businessError(400, "PAYROLL_POLICY_VERSION_LABEL_INVALID", "计薪规则版本名称必填且不能超过 120 个字符。");
    }
    const policy = validatePayrollPolicy(body.policy);
    const changedAt = now().toISOString();
    const requestedId = cleanText(body.id);
    const existing = requestedId
      ? (workspace?.payrollPolicyVersions ?? []).find((item) => cleanText(item.id) === requestedId)
      : null;
    if (!existing && status === "published") {
      throw businessError(
        409,
        "PAYROLL_POLICY_DRAFT_REQUIRED",
        "正式计薪规则必须先保存草稿，再发布同一版本。",
      );
    }
    if (!existing && status === "retired") {
      throw businessError(409, "PAYROLL_POLICY_RETIRE_TARGET_REQUIRED", "只能停用已存在的计薪规则草稿。");
    }
    if (existing && new Set(["published", "retired"]).has(cleanText(existing.status))) {
      const unchanged =
        cleanText(existing.versionLabel) === versionLabel &&
        cleanText(existing.status) === status &&
        cleanText(existing.effectiveFrom) === effectiveFrom &&
        cleanText(existing.effectiveTo) === effectiveTo &&
        JSON.stringify(existing.policy ?? {}) === JSON.stringify(policy);
      if (unchanged) return { policyVersion: existing, idempotent: true };
      throw businessError(
        409,
        "PAYROLL_POLICY_PUBLISHED_IMMUTABLE",
        "已发布或已停用的计薪规则不可覆盖；请创建新版本。",
      );
    }
    if (
      status === "published" &&
      (workspace?.payrollPolicyVersions ?? []).some((item) =>
        cleanText(item.id) !== requestedId &&
        cleanText(item.status) === "published" &&
        cleanText(item.effectiveFrom) === effectiveFrom,
      )
    ) {
      throw businessError(
        409,
        "PAYROLL_POLICY_EFFECTIVE_DATE_CONFLICT",
        "同一生效日期已有已发布计薪规则；请新建其他生效日期的版本。",
      );
    }
    const policyVersion = {
      id: requestedId || `PPV-${randomUUID()}`,
      versionLabel,
      status,
      effectiveFrom,
      effectiveTo,
      policy,
      integrityDigest: sha256(JSON.stringify({ effectiveFrom, effectiveTo, policy })),
      createdBy: cleanText(existing?.createdBy) || operatorId,
      reviewedBy: status === "published" ? operatorId : "",
      reviewedAt: status === "published" ? changedAt : "",
      publishedAt: status === "published" ? changedAt : "",
      createdAt: cleanText(existing?.createdAt) || changedAt,
      updatedAt: changedAt,
    };
    return workspace.attendancePayrollRepository.savePolicyVersion({ workspace, policyVersion });
  }

  async function generatePayrollDraft({ workspace, body = {}, operatorId } = {}) {
    const month = normalizeMonth(body.month, now());
    const calculationAsOf = payrollCalculationAsOf(month, now());
    const activePolicy = findMonthPayrollPolicy(workspace, month);
    if (!activePolicy) {
      throw businessError(409, "PAYROLL_POLICY_NOT_PUBLISHED", "该月份没有已发布的计薪规则，不能生成工资草稿。");
    }
    const employees = employeesForPayrollMonth(workspace, month);
    if (!employees.length) {
      throw businessError(409, "PAYROLL_EMPLOYEES_REQUIRED", "该月份没有处于任职区间的可计薪员工，不能生成工资草稿。");
    }
    const attendanceImportCoverage = buildVerifiedAttendanceImportCoverage(workspace, month, now());
    if (!attendanceImportCoverage.periodClosed) {
      throw businessError(
        409,
        "PAYROLL_MONTH_NOT_CLOSED",
        "该计薪月份尚未结束；正式工资草稿应在次月核对上月完整考勤后生成。",
      );
    }
    if (!attendanceImportCoverage.verifiedImports.length) {
      throw businessError(
        409,
        "PAYROLL_ATTENDANCE_IMPORT_REQUIRED",
        "本月尚无已完成且零未匹配身份的真实考勤导入，不能生成工资草稿。",
      );
    }
    if (!attendanceImportCoverage.complete) {
      throw businessError(
        409,
        "PAYROLL_ATTENDANCE_COVERAGE_INCOMPLETE",
        "本月真实考勤导入未连续覆盖整个自然月，不能生成工资草稿。",
      );
    }
    const blockers = [];
    const prepared = employees.map((employee) => {
      const days = buildAttendanceDays({ workspace, employee, month });
      const pending = days.filter((day) => day.status === "pending_review");
      const { estimate: calculation, issue } = resolveWorkdayPayroll({
        workspace, employee, days, month, asOf: calculationAsOf,
      });
      for (const message of employeePayrollInputBlockers(employee, days, issue)) {
        blockers.push({ employeeId: employee.id, message });
      }
      if (pending.length) blockers.push({ employeeId: employee.id, message: `${pending.length} 天考勤待复核` });
      return { employee, calculation };
    });
    if (blockers.length) {
      const error = businessError(409, "PAYROLL_DRAFT_BLOCKED", "存在未完成的员工档案或考勤复核，不能生成工资草稿。");
      error.details = { blockers };
      throw error;
    }
    // The same formal gate owns the read projection and every draft write.
    // Client preview/demo flags never relax persistence, source or account requirements.
    const readiness = buildPayrollReadiness({ workspace, month });
    if (!readiness.ready) {
      const error = businessError(409, "PAYROLL_READINESS_BLOCKED", "正式工资条件尚未就绪；请完成工资就绪检查中的阻塞项后再生成草稿。");
      error.details = { readiness };
      throw error;
    }
    const existingRevisions = (workspace.payrollRuns ?? [])
      .filter((run) => run.payrollMonth === month)
      .map((run) => Number(run.revision) || 0);
    const revision = Math.max(0, ...existingRevisions) + 1;
    const changedAt = now().toISOString();
    const payrollRun = {
      id: `PAY-${month.replace("-", "")}-${revision}-${randomUUID().slice(0, 8)}`,
      payrollMonth: month,
      policyVersionId: activePolicy.id,
      status: "draft",
      revision,
      generatedBy: operatorId,
      generatedAt: changedAt,
      reviewedBy: "",
      reviewedAt: "",
      lockedBy: "",
      lockedAt: "",
      paidBy: "",
      paidAt: "",
      paymentReference: "",
      createdAt: changedAt,
      updatedAt: changedAt,
    };
    const basis = payrollAttendanceBasis(workspace, month, employees.map(employee => employee.id));
    const payrollLines = prepared.map(({ employee, calculation }) => {
      return withWithholding({
        id: `PAYL-${randomUUID()}`,
        payrollRunId: payrollRun.id,
        employeeId: employee.id,
        attendanceWorkMinutes: calculation.totalWorkMinutes,
        baseWage: calculation.baseWage,
        positionAllowance: calculation.positionAllowance,
        seniorityAward: calculation.seniorityAward,
        performanceAward: calculation.performanceAward,
        overtimeWage: calculation.overtimeWage,
        leaveDeduction: 0,
        otherDeduction: 0,
        grossWage: calculation.grossWage,
        netWage: calculation.netWage,
        calculation: { ...calculation, attendanceBasis: basis.get(employee.id) },
        createdAt: changedAt,
        updatedAt: changedAt,
      }, { employee, month, policy: activePolicy.policy });
    });
    const expectedAttendance = {
      punches: [...basis.values()].flatMap(entry => entry.punches).sort(),
      reviews: Object.assign({}, ...[...basis.values()].map(entry => entry.reviews)),
    };
    return workspace.attendancePayrollRepository.createPayrollRun({
      workspace,
      expectedAttendance,
      payrollRun,
      payrollLines,
      expectedLatestRevision: revision - 1,
    });
  }

  async function updatePayrollLineAdjustment({ workspace, payrollRunId, employeeId, body = {}, operatorId } = {}) {
    const payrollRun = (workspace.payrollRuns ?? []).find((run) => run.id === payrollRunId);
    if (!payrollRun) throw businessError(404, "PAYROLL_RUN_NOT_FOUND", "工资批次不存在。");
    if (payrollRun.status !== "draft") {
      throw businessError(409, "PAYROLL_LINE_ADJUSTMENT_LOCKED", "只有工资草稿可以调整；复核后必须生成新版本。");
    }
    const employee = findEmployee(workspace, employeeId);
    if (!employee) throw businessError(404, "ATTENDANCE_EMPLOYEE_NOT_FOUND", "员工档案不存在。");
    const current = (workspace.payrollLines ?? []).find(
      (line) => line.payrollRunId === payrollRunId && line.employeeId === employeeId,
    );
    if (!current) throw businessError(404, "PAYROLL_LINE_NOT_FOUND", "工资明细不存在。");
    const reason = cleanText(body.reason);
    if (!reason) throw businessError(400, "PAYROLL_ADJUSTMENT_REASON_REQUIRED", "绩效、请假或扣款调整必须填写依据。");
    if (reason.length > 500) throw businessError(400, "PAYROLL_ADJUSTMENT_REASON_TOO_LONG", "调整依据不能超过 500 个字符。");
    // 综合绩效 may go below zero after a loss deduction agreed with management (owner 2026-11-02).
    const performanceAward = payrollSignedMoney(body.performanceAward, "performanceAward");
    const leaveDeduction = payrollMoney(body.leaveDeduction, "leaveDeduction");
    const otherDeduction = payrollMoney(body.otherDeduction, "otherDeduction");
    const previousValues = adjustmentValues(current);
    // The persisted values alone cannot detect a stale browser that read an older draft.
    if (Object.keys(previousValues).some(key => body.expectedValues?.[key] !== previousValues[key])) {
      throw businessError(409, "PAYROLL_LINE_ADJUSTMENT_CONFLICT", "工资明细已变化，请重新核对三项金额。");
    }
    const newValues = { performanceAward, leaveDeduction, otherDeduction };
    const evidenceAttachmentIds = uniqueTextList(body.evidenceAttachmentIds);
    const amountChanged = Object.keys(newValues).some(
      (key) => round(finiteMoney(previousValues[key]), 2) !== round(finiteMoney(newValues[key]), 2),
    );
    if (amountChanged && evidenceAttachmentIds.length === 0) {
      throw businessError(
        400,
        "PAYROLL_ADJUSTMENT_EVIDENCE_REQUIRED",
        "工资金额发生变化时必须至少上传 1 份调整凭证。",
      );
    }
    if (evidenceAttachmentIds.length > 5) {
      throw businessError(400, "PAYROLL_ADJUSTMENT_EVIDENCE_LIMIT_EXCEEDED", "工资调整凭证最多上传 5 份。");
    }
    for (const attachmentId of evidenceAttachmentIds) {
      const evidence = validateBusinessAttachment({
        workspace,
        attachmentId,
        findAttachment: (source, id) => (source?.attachments ?? []).find(
          (item) => cleanText(item.attachmentId ?? item.id) === id,
        ),
        expectedOwnerType: "payroll_run",
        expectedOwnerId: payrollRunId,
        expectedPurpose: "payroll_adjustment_evidence",
        expectedUploaderId: operatorId,
        allowedFileTypes: ["image", "pdf"],
        allowedMimePrefixes: ["image/"],
        allowedMimeTypes: ["application/pdf"],
        requireContent: true,
        requirePositiveSize: true,
        maxBytes: 50 * 1024 * 1024,
        errorCodePrefix: "PAYROLL_ADJUSTMENT_EVIDENCE",
        label: "工资调整凭证",
      });
      if (!evidence.ok) throw businessError(evidence.statusCode, evidence.errorCode, evidence.message);
      const evidenceEmployeeId = cleanText(evidence.attachment?.metadata?.employeeId);
      if (!evidenceEmployeeId) {
        throw businessError(422, "PAYROLL_ADJUSTMENT_EVIDENCE_EMPLOYEE_REQUIRED", "工资调整凭证必须绑定当前员工编号。");
      }
      if (evidenceEmployeeId !== employeeId) {
        throw businessError(422, "PAYROLL_ADJUSTMENT_EVIDENCE_EMPLOYEE_MISMATCH", "工资调整凭证不属于当前员工。");
      }
    }
    const changedAt = now().toISOString();
    const grossWage = round(
      nonNegativeNumber(current.baseWage) +
      nonNegativeNumber(current.positionAllowance) +
      nonNegativeNumber(current.seniorityAward) +
      performanceAward +
      nonNegativeNumber(current.overtimeWage),
      2,
    );
    const netWage = round(Math.max(0, grossWage - leaveDeduction - otherDeduction), 2);
    const runPolicy = (workspace.payrollPolicyVersions ?? []).find((item) => item.id === payrollRun.policyVersionId)?.policy ?? {};
    const payrollLine = withWithholding({
      ...current,
      ...newValues,
      grossWage,
      netWage,
      calculation: {
        ...(current.calculation ?? {}),
        manualAdjustment: {
          ...newValues,
          reason,
          changedBy: operatorId,
          changedAt,
          evidenceAttachmentIds,
        },
      },
      updatedAt: changedAt,
    }, { employee, month: payrollRun.payrollMonth, policy: runPolicy });
    const adjustment = {
      id: `PAYA-${randomUUID()}`,
      payrollLineId: current.id,
      payrollRunId,
      employeeId,
      ...newValues,
      reason,
      previousValues,
      newValues,
      evidenceAttachmentIds,
      changedBy: operatorId,
      changedAt,
    };
    return workspace.attendancePayrollRepository.savePayrollLineAdjustment({
      workspace,
      payrollLine,
      adjustment,
    });
  }

  async function transitionPayrollRun({ workspace, payrollRunId, action, body = {}, operatorId } = {}) {
    const current = (workspace.payrollRuns ?? []).find((run) => run.id === payrollRunId);
    if (!current) throw businessError(404, "PAYROLL_RUN_NOT_FOUND", "工资批次不存在。");
    const paymentReference = cleanText(body.paymentReference);
    if (action === "payment" && current.status === "paid" && paymentReference &&
      cleanText(current.paymentReference) === paymentReference && cleanText(current.paidBy) === cleanText(operatorId)) {
      return {
        payrollRun: current,
        payrollLines: (workspace.payrollLines ?? []).filter((line) => line.payrollRunId === current.id),
        replayed: true,
      };
    }
    if ((workspace.payrollRuns ?? []).some((run) => run.payrollMonth === current.payrollMonth && run.status === "paid")) {
      throw businessError(409, "PAYROLL_MONTH_ALREADY_PAID", "该月已确认发薪，后续更正或补发须关联原批次另行办理。");
    }
    if ((workspace.payrollRuns ?? []).some(run => run.payrollMonth === current.payrollMonth && Number(run.revision) > Number(current.revision))) {
      throw businessError(409, "PAYROLL_RUN_SUPERSEDED", "该月已有新工资版本，请重新读取并核对最新批次。");
    }
    const targetStatus = { review: "reviewed", lock: "locked", payment: "paid" }[action];
    if (!targetStatus || !payrollRunTransitions[current.status]?.has(targetStatus)) {
      throw businessError(409, "PAYROLL_RUN_TRANSITION_INVALID", "工资批次当前状态不允许执行该操作。");
    }
    if (targetStatus === "paid" && !paymentReference) {
      throw businessError(400, "PAYROLL_PAYMENT_REFERENCE_REQUIRED", "确认发薪必须填写付款凭证编号。");
    }
    const changedAt = now().toISOString();
    const payrollRun = {
      ...current,
      status: targetStatus,
      reviewedBy: targetStatus === "reviewed" ? operatorId : current.reviewedBy,
      reviewedAt: targetStatus === "reviewed" ? changedAt : current.reviewedAt,
      lockedBy: targetStatus === "locked" ? operatorId : current.lockedBy,
      lockedAt: targetStatus === "locked" ? changedAt : current.lockedAt,
      paidBy: targetStatus === "paid" ? operatorId : current.paidBy,
      paidAt: targetStatus === "paid" ? changedAt : current.paidAt,
      paymentReference: targetStatus === "paid" ? paymentReference : current.paymentReference,
      updatedAt: changedAt,
    };
    return workspace.attendancePayrollRepository.transitionPayrollRun({
      workspace,
      payrollRun,
      expectedStatus: current.status,
    });
  }

  function buildPayrollHistory({ workspace, employeeId, limit = 24 } = {}) {
    const employee = findEmployee(workspace, employeeId);
    if (!employee) throw businessError(404, "ATTENDANCE_EMPLOYEE_NOT_FOUND", "员工档案不存在。");
    const safeLimit = Math.min(60, Math.max(1, Number.parseInt(limit, 10) || 24));
    const runs = new Map((workspace.payrollRuns ?? []).map((run) => [run.id, run]));
    const allItems = (workspace.payrollLines ?? [])
      .filter((line) => line.employeeId === employeeId && runs.has(line.payrollRunId))
      .map((line) => ({
        payrollRun: runs.get(line.payrollRunId),
        payrollLine: line,
        adjustments: (workspace.payrollLineAdjustments ?? [])
          .filter((adjustment) => adjustment.payrollLineId === line.id)
          .sort((left, right) => String(right.changedAt).localeCompare(String(left.changedAt))),
      }))
      .sort((left, right) =>
        right.payrollRun.payrollMonth.localeCompare(left.payrollRun.payrollMonth) ||
        Number(right.payrollRun.revision) - Number(left.payrollRun.revision),
      );
    // Deposit and held wage from the latest revision of each confirmed month wait for the year-end settlement.
    const latestByMonth = new Map();
    for (const item of allItems) {
      if (!new Set(["reviewed", "locked", "paid"]).has(item.payrollRun.status)) continue;
      const current = latestByMonth.get(item.payrollRun.payrollMonth);
      if (!current || (item.payrollRun.status === "paid" && current.payrollRun.status !== "paid")) {
        latestByMonth.set(item.payrollRun.payrollMonth, item);
      }
    }
    const yearEndSettlement = [...latestByMonth.values()].reduce((sum, item) => ({
      insuranceDeposit: round(sum.insuranceDeposit + nonNegativeNumber(item.payrollLine.calculation?.withholding?.insuranceDepositWithheld), 2),
      heldWage: round(sum.heldWage + nonNegativeNumber(item.payrollLine.calculation?.withholding?.heldWage), 2),
    }), { insuranceDeposit: 0, heldWage: 0 });
    // What was already paid out at year-end settlements is no longer waiting.
    for (const item of workspace.yearEndSettlements ?? []) {
      if (item.employeeId !== employeeId) continue;
      yearEndSettlement.insuranceDeposit = Math.max(0, round(yearEndSettlement.insuranceDeposit - nonNegativeNumber(item.insuranceDeposit), 2));
      yearEndSettlement.heldWage = Math.max(0, round(yearEndSettlement.heldWage - nonNegativeNumber(item.heldWage), 2));
    }
    return {
      employee: employeeProjection(employee, now()),
      items: allItems.slice(0, safeLimit),
      total: allItems.length,
      yearEndSettlement,
    };
  }

  function buildPayrollExport({ workspace, payrollRunId } = {}) {
    const payrollRun = (workspace.payrollRuns ?? []).find((run) => run.id === payrollRunId);
    if (!payrollRun) throw businessError(404, "PAYROLL_RUN_NOT_FOUND", "工资批次不存在。");
    const employeeMap = new Map((workspace.employees ?? []).map((employee) => [employee.id, employee]));
    const columns = [
      ["employeeId", "员工编号"], ["name", "员工"], ["roleName", "岗位"],
      ["attendanceHours", "确认工时"], ["baseWage", "基础工资"],
      ["positionAllowance", "岗位补贴"], ["seniorityAward", "工龄奖"],
      ["performanceAward", "绩效/奖励"], ["overtimeWage", "加班工资"],
      ["leaveDeduction", "请假/缺勤扣款"], ["otherDeduction", "其他扣款"],
      ["grossWage", "扣款前工资"], ["netWage", "扣暂存前净额"],
      ["insuranceDepositWithheld", "保险押金（年底结算）"], ["heldWage", "压月工资（年底结算）"],
      ["payableNow", "本次应发"], ["paymentStatus", "发放状态"], ["acknowledgedAt", "工资确认（员工手机）"],
    ].map(([key, label]) => ({ key, label }));
    const rows = (workspace.payrollLines ?? [])
      .filter((line) => line.payrollRunId === payrollRunId)
      .sort((left, right) => left.employeeId.localeCompare(right.employeeId))
      .map((line) => {
        const employee = employeeMap.get(line.employeeId) ?? {};
        return {
          employeeId: line.employeeId,
          name: cleanText(employee.name),
          roleName: cleanText(employee.roleName),
          attendanceHours: round(nonNegativeNumber(line.attendanceWorkMinutes) / 60, 2),
          baseWage: nonNegativeNumber(line.baseWage),
          positionAllowance: nonNegativeNumber(line.positionAllowance),
          seniorityAward: nonNegativeNumber(line.seniorityAward),
          performanceAward: finiteMoney(line.performanceAward),
          overtimeWage: nonNegativeNumber(line.overtimeWage),
          leaveDeduction: nonNegativeNumber(line.leaveDeduction),
          otherDeduction: nonNegativeNumber(line.otherDeduction),
          grossWage: nonNegativeNumber(line.grossWage),
          netWage: nonNegativeNumber(line.netWage),
          insuranceDepositWithheld: nonNegativeNumber(line.calculation?.withholding?.insuranceDepositWithheld),
          heldWage: nonNegativeNumber(line.calculation?.withholding?.heldWage),
          payableNow: line.calculation?.withholding
            ? nonNegativeNumber(line.calculation.withholding.payableNow)
            : nonNegativeNumber(line.netWage),
          paymentStatus: payrollDisbursement(line, payrollRun).paymentStatus,
          acknowledgedAt: cleanText((workspace.payslipAcknowledgements ?? [])
            .find((item) => item.payrollLineId === line.id)?.acknowledgedAt).slice(0, 10),
        };
      });
    const digest = sha256(JSON.stringify({ payrollRun, columns, rows }));
    return {
      fileName: `工资表-${payrollRun.payrollMonth}-第${payrollRun.revision}版-${payrollRun.status}.csv`,
      payrollRun,
      columns,
      rows,
      digest,
      generatedAt: now().toISOString(),
    };
  }

  async function createPayrollExport({ workspace, payrollRunId, operatorId } = {}) {
    const payload = buildPayrollExport({ workspace, payrollRunId });
    if (!new Set(["reviewed", "locked", "paid"]).has(payload.payrollRun.status)) {
      throw businessError(
        409,
        "PAYROLL_EXPORT_REVIEW_REQUIRED",
        "工资草稿尚未复核，不能导出正式工资表。",
      );
    }
    const exportEvent = {
      id: `PAYX-${randomUUID()}`,
      payrollRunId: payload.payrollRun.id,
      payrollMonth: payload.payrollRun.payrollMonth,
      revision: payload.payrollRun.revision,
      runStatus: payload.payrollRun.status,
      fileName: payload.fileName,
      contentDigest: payload.digest,
      rowCount: payload.rows.length,
      exportedBy: cleanText(operatorId),
      exportedAt: payload.generatedAt,
    };
    const persisted = await workspace.attendancePayrollRepository.recordPayrollExport({
      workspace,
      exportEvent,
    });
    return { ...payload, exportEvent: persisted.exportEvent };
  }
}

export function buildAttendanceDays({ workspace, employee, month } = {}) {
  const reviews = new Map(
    (workspace?.attendanceDayReviews ?? [])
      .filter((review) => review.employeeId === employee.id && review.workDate.startsWith(month))
      .map((review) => [review.workDate, review]),
  );
  const grouped = new Map();
  for (const punch of workspace?.attendancePunches ?? []) {
    if (punch.employeeId !== employee.id || !cleanText(punch.localWorkDate).startsWith(month)) continue;
    if (!grouped.has(punch.localWorkDate)) grouped.set(punch.localWorkDate, []);
    grouped.get(punch.localWorkDate).push(punch);
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([workDate, punches]) => {
      const sorted = [...punches].sort((left, right) => Date.parse(left.punchedAt) - Date.parse(right.punchedAt));
      const expectedPunchCount = isSilkScreenEmployee(employee) ? 2 : 4;
      const minuteEvidence = calculateAttendanceWorkMinutes(sorted.map((punch) => punch.punchedAt), {
        excludeLunch: !isSilkScreenEmployee(employee),
      });
      const rawWorkMinutes = minuteEvidence.rawWorkMinutes;
      const review = reviews.get(workDate);
      const reviewStatus = cleanText(review?.status);
      const hasReviewedMinuteSnapshot = review?.adjustedWorkMinutes !== null &&
        review?.adjustedWorkMinutes !== undefined && Number.isFinite(Number(review.adjustedWorkMinutes));
      const adjusted = reviewStatus === "adjusted" && hasReviewedMinuteSnapshot;
      const approved = reviewStatus === "approved";
      const rejected = reviewStatus === "rejected";
      const workMinutes = rejected
        ? 0
        : adjusted || (approved && hasReviewedMinuteSnapshot)
          ? Math.max(0, Number(review.adjustedWorkMinutes))
          : approved
            ? rawWorkMinutes
            : minuteEvidence.workMinutes;
      const calculationVersion = adjusted || (approved && hasReviewedMinuteSnapshot)
        ? REVIEWED_ATTENDANCE_MINUTE_VERSION
        : approved
          ? LEGACY_REVIEWED_ATTENDANCE_MINUTE_VERSION
          : minuteEvidence.version;
      const newPunches = Boolean(review && sorted.some(punch => Array.isArray(review.reviewedPunchIds)
        ? !review.reviewedPunchIds.includes(punch.id)
        : Date.parse(punch.createdAt) > Date.parse(review.reviewedAt)));
      // Keep the confirmed snapshot for comparison. It no longer clears payroll readiness.
      const invalidMinutes = !Number.isInteger(workMinutes) || workMinutes < 0 || workMinutes > 1440;
      const status = newPunches || invalidMinutes ? "pending_review" : rejected
        ? "rejected"
        : reviewStatus === "approved" || reviewStatus === "adjusted"
          ? "reviewed"
        : sorted.length === expectedPunchCount && sorted.length % 2 === 0
          ? "normal"
          : "pending_review";
      return {
        workDate,
        punches: sorted.map((punch) => ({ id: punch.id, punchedAt: punch.punchedAt })),
        punchTimes: sorted.map((punch) => formatLocalTime(punch.punchedAt)),
        expectedPunchCount,
        actualPunchCount: sorted.length,
        rawWorkMinutes,
        workMinutes,
        minuteCalculation: {
          ...minuteEvidence,
          version: calculationVersion,
          ruleVersion: minuteEvidence.version,
          calculatedWorkMinutes: minuteEvidence.workMinutes,
          workMinutes,
          appliedUnpaidBreakMinutes: !approved && !adjusted && !rejected ? minuteEvidence.unpaidBreakMinutes : 0,
          reviewStatus,
          reviewId: cleanText(review?.id),
          reviewedMinuteSnapshot: adjusted || (approved && hasReviewedMinuteSnapshot),
          legacyReviewedMinutesPreserved: approved && !hasReviewedMinuteSnapshot,
        },
        workHours: round(workMinutes / 60, 2),
        status,
        reviewNeedsUpdate: newPunches,
        statusLabel: newPunches ? "复核后新增打卡" : invalidMinutes ? "工时异常，待复核" : status === "normal"
          ? "正常"
          : status === "reviewed"
            ? "已复核"
            : status === "rejected"
              ? "暂不计薪"
              : "待复核",
        review: review ?? null,
      };
    });
}

export function calculatePayrollEstimate({ employee, days, policyVersion, asOf, month = "" }) {
  const policy = policyVersion.policy ?? {};
  const regularMinutesPerDay = Number(policy.regularMinutesPerDay);
  const overtimeMultiplier = Number(policy.overtimeMultiplier);
  const positionRate = resolvePayrollPositionRate(policyVersion, employee.payrollPositionKey);
  if (!positionRate) {
    throw businessError(409, "PAYROLL_POSITION_RATE_REQUIRED", "员工工资岗位未在当前计薪规则中配置费率。");
  }
  const totalWorkMinutes = days.reduce((sum, day) => sum + day.workMinutes, 0);
  const regularMinutes = days.reduce(
    (sum, day) => sum + Math.min(day.workMinutes, regularMinutesPerDay),
    0,
  );
  const overtimeMinutes = Math.max(0, totalWorkMinutes - regularMinutes);
  const attendanceDayCount = days.filter((day) => nonNegativeNumber(day.workMinutes) > 0).length;
  const isDaily = positionRate.mode === "daily";
  const hourlyWage = isDaily ? 0 : nonNegativeNumber(positionRate.baseHourlyWage);
  const allowanceHourly = isDaily ? 0 : nonNegativeNumber(positionRate.positionAllowanceHourly);
  const baseWage = isDaily
    ? round(attendanceDayCount * nonNegativeNumber(positionRate.dailyWage), 2)
    : round((totalWorkMinutes / 60) * hourlyWage, 2);
  // No 岗位补贴 before the employee's probation ends (owner decision 2026-11-02).
  const probationEndDate = cleanText(employee.probationEndDate);
  const allowanceMinutes = days
    .filter((day) => !probationEndDate || cleanText(day.workDate) >= probationEndDate)
    .reduce((sum, day) => sum + day.workMinutes, 0);
  const positionAllowance = isDaily ? 0 : round((allowanceMinutes / 60) * allowanceHourly, 2);
  const hiredThisMonth = Boolean(month) && cleanText(employee.hireDate).slice(0, 7) === month;
  const performanceAward = hiredThisMonth ? 0 : nonNegativeNumber(positionRate.monthlyPerformance);
  const overtimeWage = isDaily
    ? 0
    : round((overtimeMinutes / 60) * hourlyWage * Math.max(0, overtimeMultiplier - 1), 2);
  const seniorityYears = completedYears(employee.hireDate, asOf);
  const seniorityAward = resolveSeniorityAward(policy.seniorityAwards, seniorityYears);
  const grossWage = round(baseWage + positionAllowance + overtimeWage + seniorityAward + performanceAward, 2);
  return {
    totalWorkMinutes,
    attendanceDayCount,
    regularMinutes,
    overtimeMinutes,
    payrollPositionKey: positionRate.payrollPositionKey,
    positionName: positionRate.positionName,
    calculationMode: positionRate.mode,
    baseHourlyWage: isDaily ? null : hourlyWage,
    positionAllowanceHourly: isDaily ? null : allowanceHourly,
    dailyWage: isDaily ? nonNegativeNumber(positionRate.dailyWage) : null,
    baseWage,
    positionAllowance,
    overtimeWage,
    seniorityYears,
    seniorityAward,
    performanceAward,
    probationEndDate,
    allowanceWorkMinutes: allowanceMinutes,
    grossWage,
    netWage: grossWage,
    policyVersionId: policyVersion.id,
    policyVersionLabel: policyVersion.versionLabel,
    attendanceMinuteEvidence: days.map((day) => ({
      workDate: day.workDate,
      rawWorkMinutes: day.rawWorkMinutes,
      workMinutes: day.workMinutes,
      calculation: structuredClone(day.minuteCalculation),
    })),
    asOf: asOf.toISOString(),
    provisional: true,
  };
}

export function validatePayrollPolicy(value) {
  const policy = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const regularMinutesPerDay = Number(policy.regularMinutesPerDay);
  const overtimeMultiplier = Number(policy.overtimeMultiplier);
  if (!Number.isInteger(regularMinutesPerDay) || regularMinutesPerDay <= 0 || regularMinutesPerDay > 1440) {
    throw businessError(400, "PAYROLL_POLICY_REGULAR_MINUTES_INVALID", "计薪规则的标准日工时分钟数无效。");
  }
  if (!Number.isFinite(overtimeMultiplier) || overtimeMultiplier < 1 || overtimeMultiplier > 5) {
    throw businessError(400, "PAYROLL_POLICY_OVERTIME_MULTIPLIER_INVALID", "加班倍率必须在 1 到 5 之间。");
  }
  const sourceAwards = policy.seniorityAwards === undefined ? [] : policy.seniorityAwards;
  if (!Array.isArray(sourceAwards) || sourceAwards.length > 20) {
    throw businessError(400, "PAYROLL_POLICY_SENIORITY_AWARDS_INVALID", "工龄奖必须是最多 20 档的规则列表。");
  }
  const usedYears = new Set();
  const seniorityAwards = sourceAwards.map((item) => {
    const minYears = Number(item?.minYears);
    const monthlyAmount = Number(item?.monthlyAmount);
    if (!Number.isInteger(minYears) || minYears < 0 || minYears > 80) {
      throw businessError(400, "PAYROLL_POLICY_SENIORITY_YEARS_INVALID", "工龄奖起算年限必须是 0 到 80 的整数。");
    }
    if (!Number.isFinite(monthlyAmount) || monthlyAmount < 0 || monthlyAmount > 100000) {
      throw businessError(400, "PAYROLL_POLICY_SENIORITY_AMOUNT_INVALID", "工龄奖月金额必须在 0 到 100000 元之间。");
    }
    if (usedYears.has(minYears)) {
      throw businessError(400, "PAYROLL_POLICY_SENIORITY_TIER_DUPLICATE", "同一个工龄起算年限不能重复配置。");
    }
    usedYears.add(minYears);
    return { minYears, monthlyAmount: round(monthlyAmount, 2) };
  }).sort((left, right) => left.minYears - right.minYears);
  const sourcePositionRates = policy.positionRates;
  if (!Array.isArray(sourcePositionRates) || sourcePositionRates.length < 1 || sourcePositionRates.length > 100) {
    throw businessError(400, "PAYROLL_POLICY_POSITION_RATES_INVALID", "岗位费率必须是 1 到 100 个岗位的规则列表。");
  }
  const usedPositionKeys = new Set();
  const positionRates = sourcePositionRates.map((item) => {
    const payrollPositionKey = cleanText(item?.payrollPositionKey);
    const positionName = cleanText(item?.positionName);
    const mode = cleanText(item?.mode).toLowerCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(payrollPositionKey)) {
      throw businessError(400, "PAYROLL_POLICY_POSITION_KEY_INVALID", "工资岗位键必须是 1 到 64 位大写字母、数字、下划线或连字符。");
    }
    if (usedPositionKeys.has(payrollPositionKey)) {
      throw businessError(400, "PAYROLL_POLICY_POSITION_KEY_DUPLICATE", "同一个工资岗位键不能重复配置。");
    }
    usedPositionKeys.add(payrollPositionKey);
    if (!positionName || positionName.length > 120) {
      throw businessError(400, "PAYROLL_POLICY_POSITION_NAME_INVALID", "工资岗位名称必填且不能超过 120 个字符。");
    }
    if (mode === "hourly") {
      const baseHourlyWage = Number(item?.baseHourlyWage);
      const positionAllowanceHourly = Number(item?.positionAllowanceHourly);
      if (!Number.isFinite(baseHourlyWage) || baseHourlyWage <= 0 || baseHourlyWage > 100000) {
        throw businessError(400, "PAYROLL_POLICY_HOURLY_BASE_INVALID", "时薪岗位的基础时薪必须大于 0 且不超过 100000 元。");
      }
      if (!Number.isFinite(positionAllowanceHourly) || positionAllowanceHourly < 0 || positionAllowanceHourly > 100000) {
        throw businessError(400, "PAYROLL_POLICY_HOURLY_ALLOWANCE_INVALID", "时薪岗位的每小时岗位补贴必须在 0 到 100000 元之间。");
      }
      if (hasPolicyRateValue(item?.dailyWage)) {
        throw businessError(400, "PAYROLL_POLICY_HOURLY_DAILY_WAGE_REJECTED", "时薪岗位不能同时配置日薪。");
      }
      return {
        payrollPositionKey,
        positionName,
        mode,
        baseHourlyWage: round(baseHourlyWage, 2),
        positionAllowanceHourly: round(positionAllowanceHourly, 2),
        ...validateMonthlyPerformance(item),
      };
    }
    if (mode === "daily") {
      const dailyWage = Number(item?.dailyWage);
      if (!Number.isFinite(dailyWage) || dailyWage <= 0 || dailyWage > 1000000) {
        throw businessError(400, "PAYROLL_POLICY_DAILY_WAGE_INVALID", "日薪岗位的日薪必须大于 0 且不超过 1000000 元。");
      }
      if (hasPolicyRateValue(item?.baseHourlyWage) || hasPolicyRateValue(item?.positionAllowanceHourly)) {
        throw businessError(400, "PAYROLL_POLICY_DAILY_HOURLY_FIELDS_REJECTED", "日薪岗位不能同时配置时薪字段。");
      }
      return { payrollPositionKey, positionName, mode, dailyWage: round(dailyWage, 2), ...validateMonthlyPerformance(item) };
    }
    throw businessError(400, "PAYROLL_POLICY_POSITION_MODE_INVALID", "工资岗位计薪方式只能是 hourly 或 daily。");
  }).sort((left, right) => left.payrollPositionKey.localeCompare(right.payrollPositionKey));
  const newHireInsuranceDeposit = policy.newHireInsuranceDeposit === undefined ? 0 : Number(policy.newHireInsuranceDeposit);
  if (!Number.isFinite(newHireInsuranceDeposit) || newHireInsuranceDeposit < 0 || newHireInsuranceDeposit > 100000) {
    throw businessError(400, "PAYROLL_POLICY_INSURANCE_DEPOSIT_INVALID", "新员工保险押金必须在 0 到 100000 元之间。");
  }
  return {
    schemaVersion: "payroll-policy-v2",
    regularMinutesPerDay,
    overtimeMultiplier,
    seniorityAwards,
    positionRates,
    ...(newHireInsuranceDeposit ? { newHireInsuranceDeposit: round(newHireInsuranceDeposit, 2) } : {}),
  };
}

// Owner decision 2026-11-02: each position has a default monthly 综合绩效.
function validateMonthlyPerformance(item = {}) {
  if (item.monthlyPerformance === undefined || item.monthlyPerformance === null || item.monthlyPerformance === "") return {};
  const monthlyPerformance = Number(item.monthlyPerformance);
  if (!Number.isFinite(monthlyPerformance) || monthlyPerformance < 0 || monthlyPerformance > 100000) {
    throw businessError(400, "PAYROLL_POLICY_PERFORMANCE_INVALID", "岗位默认绩效必须在 0 到 100000 元之间。");
  }
  return { monthlyPerformance: round(monthlyPerformance, 2) };
}

// Owner's 2026 wage book (confirmed 2026-11-02):
// - the hire month pays no default 绩效 and withholds the insurance deposit;
// - the next month's wage is held back entirely;
// - both are paid out at the year-end wage settlement.
export function resolveNewHireWithholding({ employee = {}, month, netWage, policy = {} }) {
  const hireMonth = cleanText(employee.hireDate).slice(0, 7);
  const deposit = nonNegativeNumber(policy.newHireInsuranceDeposit);
  const isHireMonth = Boolean(hireMonth) && hireMonth === month;
  const isHeldMonth = Boolean(hireMonth) && nextPayrollMonth(hireMonth) === month;
  const insuranceDepositWithheld = isHireMonth ? round(Math.min(deposit, nonNegativeNumber(netWage)), 2) : 0;
  const heldWage = isHeldMonth ? round(nonNegativeNumber(netWage), 2) : 0;
  return {
    insuranceDepositWithheld,
    heldWage,
    payableNow: round(Math.max(0, nonNegativeNumber(netWage) - insuranceDepositWithheld - heldWage), 2),
    yearEndSettlement: round(insuranceDepositWithheld + heldWage, 2),
  };
}

function nextPayrollMonth(month) {
  const [year, value] = month.split("-").map(Number);
  if (!year || !value) return "";
  return value === 12 ? `${year + 1}-01` : `${year}-${String(value + 1).padStart(2, "0")}`;
}

function withWithholding(line, { employee, month, policy }) {
  const deposit = line.calculation?.newHireInsuranceDeposit ?? policy.newHireInsuranceDeposit;
  const withholding = resolveNewHireWithholding({
    employee, month, netWage: line.netWage, policy: { ...policy, newHireInsuranceDeposit: deposit },
  });
  return { ...line, calculation: { ...(line.calculation ?? {}), withholding } };
}

function hasPolicyRateValue(value) {
  return value !== undefined && value !== null && cleanText(value) !== "";
}

function resolvePayrollPositionRate(policyVersion, payrollPositionKey) {
  const key = cleanText(payrollPositionKey);
  if (!key) return null;
  const rates = policyVersion?.policy?.positionRates;
  if (!Array.isArray(rates)) return null;
  return rates.find((rate) => cleanText(rate?.payrollPositionKey) === key) ?? null;
}

function buildAttendanceMappingIndex(workspace, providerKey, rangeStart, rangeEnd) {
  const index = new Map();
  for (const employee of employeesForAttendanceRange(workspace, rangeStart, rangeEnd)) {
    if (cleanText(employee.attendanceProvider).toLowerCase() !== providerKey.toLowerCase()) continue;
    const externalId = cleanText(employee.attendanceExternalId);
    if (!externalId) continue;
    if (!index.has(externalId)) index.set(externalId, []);
    index.get(externalId).push(employee);
  }
  return index;
}

function assessAttendanceSource({ workspace, providerKey, rangeStart, rangeEnd, fetched = [] }) {
  const mappings = buildAttendanceMappingIndex(workspace, providerKey, rangeStart, rangeEnd);
  const existingKeys = new Set(
    (workspace?.attendancePunches ?? [])
      .filter((punch) => cleanText(punch.provider).toLowerCase() === providerKey)
      .map((punch) => cleanText(punch.externalPunchId))
      .filter(Boolean),
  );
  const employees = employeesForAttendanceRange(workspace, rangeStart, rangeEnd);
  const uniquelyMappedEmployeeCount = employees.filter((employee) => {
    if (cleanText(employee.attendanceProvider).toLowerCase() !== providerKey) return false;
    const externalId = cleanText(employee.attendanceExternalId);
    return externalId && (mappings.get(externalId) ?? []).length === 1;
  }).length;
  const seenExternalPunchIds = new Set();
  let validRecordCount = 0;
  let invalidRecordCount = 0;
  let outOfRangeRecordCount = 0;
  let duplicateSourceRecordCount = 0;
  let matchedRecordCount = 0;
  let unmatchedRecordCount = 0;
  let ambiguousMappingRecordCount = 0;
  let outOfEmploymentRecordCount = 0;
  let alreadyImportedRecordCount = 0;
  let newRecordCount = 0;
  for (const record of fetched) {
    const externalPunchId = cleanText(record?.externalPunchId ?? record?.id);
    const externalEmployeeId = cleanText(record?.externalEmployeeId ?? record?.employeeId);
    const punchedAt = cleanText(record?.punchedAt ?? record?.time);
    const sourceLocalWorkDate = cleanText(record?.localWorkDate);
    if (
      !externalPunchId ||
      !externalEmployeeId ||
      !isValidTimestamp(punchedAt) ||
      (sourceLocalWorkDate && !isValidDateOnly(sourceLocalWorkDate))
    ) {
      invalidRecordCount += 1;
      continue;
    }
    if (!timestampInsideHalfOpenRange(punchedAt, rangeStart, rangeEnd)) {
      outOfRangeRecordCount += 1;
      continue;
    }
    validRecordCount += 1;
    if (seenExternalPunchIds.has(externalPunchId)) {
      duplicateSourceRecordCount += 1;
      continue;
    }
    seenExternalPunchIds.add(externalPunchId);
    const mapping = mappings.get(externalEmployeeId) ?? [];
    const localWorkDate = sourceLocalWorkDate || normalizeSourceLocalDate("", punchedAt);
    if (mapping.length === 1 && employeeEmployedOnDate(mapping[0], localWorkDate)) matchedRecordCount += 1;
    else if (mapping.length === 1) outOfEmploymentRecordCount += 1;
    else if (mapping.length > 1) ambiguousMappingRecordCount += 1;
    else unmatchedRecordCount += 1;
    if (existingKeys.has(externalPunchId)) alreadyImportedRecordCount += 1;
    else newRecordCount += 1;
  }
  const blockingReasons = [];
  if (!fetched.length) blockingReasons.push(precheckBlocker("SOURCE_EMPTY", "所选时间范围没有返回打卡记录。", 1));
  if (invalidRecordCount) blockingReasons.push(precheckBlocker("INVALID_SOURCE_RECORDS", "考勤来源存在字段不完整或时间无效的记录。", invalidRecordCount));
  if (outOfRangeRecordCount) blockingReasons.push(precheckBlocker("OUT_OF_RANGE_SOURCE_RECORDS", "考勤来源返回了所选时间范围以外的记录。", outOfRangeRecordCount));
  if (duplicateSourceRecordCount) blockingReasons.push(precheckBlocker("DUPLICATE_SOURCE_RECORDS", "考勤来源在同一批次返回了重复打卡编号。", duplicateSourceRecordCount));
  if (unmatchedRecordCount) blockingReasons.push(precheckBlocker("UNMATCHED_EMPLOYEE_MAPPINGS", "考勤记录存在未绑定正式员工编号的人员。", unmatchedRecordCount));
  if (ambiguousMappingRecordCount) blockingReasons.push(precheckBlocker("AMBIGUOUS_EMPLOYEE_MAPPINGS", "考勤记录命中了重复人员映射。", ambiguousMappingRecordCount));
  if (outOfEmploymentRecordCount) blockingReasons.push(precheckBlocker("OUT_OF_EMPLOYMENT_RECORDS", "考勤记录落在员工入职前或离职后的日期。", outOfEmploymentRecordCount));
  const missingDepartureBoundaryCount = employees.filter(
    (employee) => isDeparted(employee) && !employeeDepartureDate(employee),
  ).length;
  if (missingDepartureBoundaryCount) {
    blockingReasons.push(precheckBlocker(
      "EMPLOYEE_DEPARTURE_BOUNDARY_MISSING",
      "本次同步范围包含离职员工，但其离职时间尚未形成正式持久化边界。",
      missingDepartureBoundaryCount,
    ));
  }
  if (uniquelyMappedEmployeeCount !== employees.length) {
    blockingReasons.push(precheckBlocker(
      "EMPLOYEE_MAPPING_COVERAGE_INCOMPLETE",
      "本次同步期间任职员工的正式考勤身份映射尚未全部完成。",
      employees.length - uniquelyMappedEmployeeCount,
    ));
  }
  return {
    ready: blockingReasons.length === 0,
    mappings,
    existingKeys,
    employeeCount: employees.length,
    uniquelyMappedEmployeeCount,
    blockingReasons,
    summary: {
      fetchedCount: fetched.length,
      validRecordCount,
      invalidRecordCount,
      outOfRangeRecordCount,
      duplicateSourceRecordCount,
      matchedRecordCount,
      unmatchedRecordCount,
      ambiguousMappingRecordCount,
      outOfEmploymentRecordCount,
      alreadyImportedRecordCount,
      newRecordCount,
    },
  };
}

function timestampInsideHalfOpenRange(value, rangeStart, rangeEnd) {
  const timestamp = Date.parse(value);
  return timestamp >= Date.parse(rangeStart) && timestamp < Date.parse(rangeEnd);
}

// The batch has one reference policy for display. Only the effective policy on each
// workday can supply that day's rate, even when the first version begins mid-month.
function findMonthPayrollPolicy(workspace, month) {
  const { startDate, endDate } = payrollMonthDateBounds(month);
  return findActivePayrollPolicy(workspace, startDate) ??
    (workspace.payrollPolicyVersions ?? []).filter((item) => item.status === "published"
      && item.effectiveFrom >= startDate && item.effectiveFrom <= endDate)
      .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))[0] ?? null;
}

function resolveWorkdayPayroll({ workspace, employee, days, month, asOf }) {
  const groups = new Map();
  for (const day of days) {
    const policyVersion = findActivePayrollPolicy(workspace, day.workDate);
    const key = payrollPositionOn(employee, day.workDate);
    if (!policyVersion || !resolvePayrollPositionRate(policyVersion, key)) {
      return { estimate: null, issue: day.workDate + " 缺少当日有效的工资岗位或费率" };
    }
    const id = JSON.stringify([policyVersion.id, key]);
    if (!groups.has(id)) groups.set(id, { policyVersion, key, workdays: [] });
    groups.get(id).workdays.push(day);
  }
  if (!groups.size) return { estimate: null, issue: "" };
  const parts = [...groups.values()].map(({ policyVersion, key, workdays }) => {
    const part = calculatePayrollEstimate({
      employee: { ...employee, payrollPositionKey: key }, days: workdays, policyVersion, month, asOf,
    });
    return {
      ...part,
      workDates: workdays.map(day => day.workDate),
      newHireInsuranceDeposit: nonNegativeNumber(policyVersion.policy.newHireInsuranceDeposit),
    };
  });
  // No unapproved proration, double monthly awards or guessed defaults for a transfer.
  const first = parts[0];
  if (parts.some(part => part.performanceAward !== first.performanceAward
    || part.seniorityAward !== first.seniorityAward
    || (employee.hireDate?.slice(0, 7) === month && part.newHireInsuranceDeposit !== first.newHireInsuranceDeposit))) {
    return { estimate: null, issue: "当月不同计薪区间的月度绩效、工龄奖或押金标准不同，须先核对月度规则" };
  }
  const estimate = { ...first };
  estimate.rateSegments = parts.map(part => ({
    policyVersionId: part.policyVersionId, policyVersionLabel: part.policyVersionLabel, workDates: part.workDates,
    payrollPositionKey: part.payrollPositionKey, positionName: part.positionName, calculationMode: part.calculationMode,
    baseHourlyWage: part.baseHourlyWage, positionAllowanceHourly: part.positionAllowanceHourly, dailyWage: part.dailyWage,
    totalWorkMinutes: part.totalWorkMinutes, baseWage: part.baseWage, positionAllowance: part.positionAllowance,
    overtimeWage: part.overtimeWage,
  }));
  delete estimate.workDates;
  if (parts.length > 1) {
    for (const field of ["totalWorkMinutes", "attendanceDayCount", "regularMinutes", "overtimeMinutes",
      "allowanceWorkMinutes", "baseWage", "positionAllowance", "overtimeWage"]) {
      estimate[field] = round(parts.reduce((sum, part) => sum + part[field], 0), 2);
    }
    estimate.attendanceMinuteEvidence = parts.flatMap(part => part.attendanceMinuteEvidence);
    estimate.grossWage = round(estimate.baseWage + estimate.positionAllowance + estimate.overtimeWage
      + first.performanceAward + first.seniorityAward, 2);
    estimate.netWage = estimate.grossWage;
  }
  return { estimate, issue: "" };
}

function findActivePayrollPolicy(workspace, effectiveDate) {
  return (workspace?.payrollPolicyVersions ?? [])
    .filter((policy) =>
      policy.status === "published" &&
      policy.effectiveFrom <= effectiveDate &&
      (!policy.effectiveTo || policy.effectiveTo >= effectiveDate),
    )
    .sort((left, right) => right.effectiveFrom.localeCompare(left.effectiveFrom))[0] ?? null;
}

function findEmployee(workspace, employeeId) {
  return (workspace?.employees ?? []).find((employee) => cleanText(employee.id) === cleanText(employeeId));
}

function employeeProjection(employee = {}, asOf = new Date()) {
  return {
    employeeId: cleanText(employee.id),
    name: cleanText(employee.name),
    roleName: cleanText(employee.roleName),
    workshop: cleanText(employee.defaultWorkshop),
    machineId: cleanText(employee.defaultMachineId),
    payrollPositionKey: cleanText(employee.payrollPositionKey),
    hireDate: cleanText(employee.hireDate),
    seniorityYears: completedYears(employee.hireDate, asOf),
    probationEndDate: cleanText(employee.probationEndDate),
    profileStatus: cleanText(employee.profileStatus),
    departedAt: cleanText(employee.departedAt),
    departureEffectiveDate: employeeDepartureDate(employee),
    departureDate: employeeDepartureDate(employee),
    attendanceMapped: Boolean(employee.attendanceProvider && employee.attendanceExternalId),
  };
}

function policyProjection(policy = {}) {
  const rates = Array.isArray(policy.policy?.positionRates) ? policy.policy.positionRates : [];
  return {
    id: policy.id,
    versionLabel: policy.versionLabel,
    effectiveFrom: policy.effectiveFrom,
    effectiveTo: policy.effectiveTo,
    integrityDigest: policy.integrityDigest,
    positionRateKeys: rates.map((rate) => cleanText(rate?.payrollPositionKey)).filter(Boolean),
  };
}

function resolveAttendanceSourceStatus(workspace, provider) {
  const effective = provider ?? workspace?.attendanceProvider;
  return {
    configured: typeof effective?.fetchPunches === "function",
    provider: cleanText(effective?.key),
    label: typeof effective?.fetchPunches === "function" ? "真实考勤来源已配置" : "真实考勤来源未配置",
  };
}

function isPayrollSelfAccountReady(user = {}) {
  const enabled = user.enabled !== false && (user.loginEnabled === true || user.accountEnabled === true);
  const passwordStatus = cleanText(user.passwordStatus).toLowerCase();
  return enabled && passwordStatus === "active" && user.mustChangePassword !== true;
}

function readinessCriterion(key, passedLabel, passed, evidence = {}, pendingLabel = passedLabel) {
  return {
    key,
    label: passed ? passedLabel : pendingLabel,
    status: passed ? "passed" : "pending",
    blocking: !passed,
    evidence,
  };
}

function precheckBlocker(code, message, count) {
  return {
    code,
    message,
    count: Math.max(0, Math.trunc(Number(count) || 0)),
  };
}

function resolveSeniorityAward(tiers = [], years) {
  return round(
    (Array.isArray(tiers) ? tiers : [])
      .filter((tier) => Number(tier.minYears) <= years)
      .sort((left, right) => Number(right.minYears) - Number(left.minYears))[0]?.monthlyAmount ?? 0,
    2,
  );
}

function completedYears(value, now) {
  const text = cleanText(value);
  if (!text) return 0;
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date > now) return 0;
  let years = now.getUTCFullYear() - date.getUTCFullYear();
  if (
    now.getUTCMonth() < date.getUTCMonth() ||
    (now.getUTCMonth() === date.getUTCMonth() && now.getUTCDate() < date.getUTCDate())
  ) years -= 1;
  return Math.max(0, years);
}

function isSilkScreenEmployee(employee = {}) {
  return `${cleanText(employee.roleName)} ${cleanText(employee.defaultWorkshop)}`.includes("丝印");
}

function isDeparted(employee = {}) {
  return ["departed", "left", "retired", "inactive_employee"].includes(
    cleanText(employee.profileStatus).toLowerCase(),
  );
}

function isCurrentPayrollEmployee(employee = {}) {
  return !isDeparted(employee) && cleanText(employee.profileStatus).toLowerCase() !== "merged_duplicate";
}

function employeesForPayrollMonth(workspace = {}, month) {
  const { startDate, endDate } = payrollMonthDateBounds(month);
  return (workspace?.employees ?? []).filter(
    (employee) => employeeEmploymentOverlaps(employee, startDate, endDate),
  );
}

function employeesForAttendanceRange(workspace = {}, rangeStart, rangeEnd) {
  const startDate = normalizeSourceLocalDate("", rangeStart);
  const endInstant = new Date(Math.max(Date.parse(rangeStart), Date.parse(rangeEnd) - 1)).toISOString();
  const endDate = normalizeSourceLocalDate("", endInstant);
  return (workspace?.employees ?? []).filter(
    (employee) => employeeEmploymentOverlaps(employee, startDate, endDate),
  );
}

function employeeEmploymentOverlaps(employee = {}, startDate, endDate) {
  if (cleanText(employee.profileStatus).toLowerCase() === "merged_duplicate") return false;
  const hireDate = cleanText(employee.hireDate);
  if (isValidDateOnly(hireDate) && hireDate > endDate) return false;
  const departureDate = employeeDepartureDate(employee);
  if (isDeparted(employee) && departureDate && departureDate < startDate) return false;
  return true;
}

function employeeEmployedOnDate(employee = {}, workDate) {
  if (!isValidDateOnly(workDate)) return false;
  if (cleanText(employee.profileStatus).toLowerCase() === "merged_duplicate") return false;
  const hireDate = cleanText(employee.hireDate);
  if (isValidDateOnly(hireDate) && workDate < hireDate) return false;
  const departureDate = employeeDepartureDate(employee);
  if (isDeparted(employee) && departureDate && workDate > departureDate) return false;
  return true;
}

function employeeDepartureDate(employee = {}) {
  const departureEffectiveDate = cleanText(
    employee.departureEffectiveDate ?? employee.departure_effective_date,
  );
  if (isValidDateOnly(departureEffectiveDate)) return departureEffectiveDate;
  const departedAt = cleanText(employee.departedAt ?? employee.departed_at);
  if (isValidDateOnly(departedAt)) return departedAt;
  if (!isValidTimestamp(departedAt)) return "";
  return normalizeSourceLocalDate("", departedAt);
}

function employeePayrollInputBlockers(employee = {}, days = [], issue = "") {
  const blockers = [];
  const hireDate = cleanText(employee.hireDate);
  const departureDate = employeeDepartureDate(employee);
  if (!cleanText(employee.attendanceProvider) || !cleanText(employee.attendanceExternalId)) {
    blockers.push("考勤身份未绑定");
  }
  if (!hireDate) blockers.push("入职日期未维护");
  if (isDeparted(employee) && !departureDate) blockers.push("离职时间未维护");
  if (!cleanText(employee.payrollPositionKey)) blockers.push("工资岗位未维护");
  else if (issue) blockers.push(issue);
  if (!days.length) blockers.push("本月无已关联打卡");
  if (hireDate && days.some((day) => day.workDate < hireDate)) blockers.push("存在入职日期前的打卡");
  if (departureDate && days.some((day) => day.workDate > departureDate)) blockers.push("存在离职日期后的打卡");
  return blockers;
}

function payrollMonthDateBounds(month) {
  const [year, monthNumber] = String(month).split("-").map(Number);
  const startDate = `${year}-${String(monthNumber).padStart(2, "0")}-01`;
  const endDate = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  return { startDate, endDate };
}

function requireOwnEmployeeId(authContext) {
  const employeeId = cleanText(
    authContext?.user?.employeeId ?? authContext?.employeeId ?? authContext?.user?.employee_id,
  );
  if (!employeeId) {
    throw businessError(403, "PAYSLIP_SELF_EMPLOYEE_ID_REQUIRED", "当前登录账号尚未绑定正式员工编号，无法查看本人工资条。");
  }
  return employeeId;
}

function projectPayslip({ line, run }, workspace) {
  const withholding = line.calculation?.withholding ?? null;
  const adjustment = line.calculation?.manualAdjustment ?? null;
  const netWage = round(Number(line.netWage) || 0, 2);
  return {
    payrollMonth: run.payrollMonth,
    revision: Number(run.revision) || 1,
    status: run.status,
    statusLabel: payrollDisbursement(line, run).paymentStatus,
    paidAt: run.status === "paid" ? cleanText(run.paidAt) : "",
    calculationMode: cleanText(line.calculation?.calculationMode),
    attendanceHours: round((Number(line.attendanceWorkMinutes) || 0) / 60, 2),
    attendanceDayCount: Number(line.calculation?.attendanceDayCount) || 0,
    items: [
      ["基础工资", line.baseWage],
      ["岗位补贴", line.positionAllowance],
      ["加班工资", line.overtimeWage],
      ["工龄奖", line.seniorityAward],
      ["综合绩效", line.performanceAward],
      ["请假/缺勤扣款", -Math.abs(Number(line.leaveDeduction) || 0)],
      ["其他扣款", -Math.abs(Number(line.otherDeduction) || 0)],
    ].map(([label, amount]) => ({ label, amount: round(Number(amount) || 0, 2) }))
      .filter((item) => item.amount !== 0 || ["基础工资", "综合绩效"].includes(item.label)),
    grossWage: round(Number(line.grossWage) || 0, 2),
    netWage,
    insuranceDepositWithheld: round(nonNegativeNumber(withholding?.insuranceDepositWithheld), 2),
    heldWage: round(nonNegativeNumber(withholding?.heldWage), 2),
    payableNow: withholding ? round(nonNegativeNumber(withholding.payableNow), 2) : netWage,
    // Only the reason is shown; evidence files stay with the office.
    adjustmentReason: adjustment ? cleanText(adjustment.reason) : "",
  };
}

function payrollMoney(value, fieldName) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100000000) {
    throw businessError(400, "PAYROLL_ADJUSTMENT_AMOUNT_INVALID", `${fieldName} 必须是 0 到 100000000 之间的金额。`);
  }
  return round(number, 2);
}

function payrollSignedMoney(value, fieldName) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < -100000 || number > 100000000) {
    throw businessError(400, "PAYROLL_ADJUSTMENT_AMOUNT_INVALID", `${fieldName} 必须是 -100000 到 100000000 之间的金额。`);
  }
  return round(number, 2);
}

function finiteMoney(value) {
  const number = Number(value);
  return Number.isFinite(number) ? round(number, 2) : 0;
}

function adjustmentValues(line = {}) {
  return {
    performanceAward: finiteMoney(line.performanceAward),
    leaveDeduction: nonNegativeNumber(line.leaveDeduction),
    otherDeduction: nonNegativeNumber(line.otherDeduction),
  };
}

function normalizeMonth(value, fallbackDate) {
  const text = cleanText(value);
  if (!text) return fallbackDate.toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) {
    throw businessError(400, "PAYROLL_MONTH_INVALID", "工资考勤月份格式无效。");
  }
  return text;
}

function payrollMonthTimestampRange(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  return {
    rangeStart: new Date(`${year}-${String(monthNumber).padStart(2, "0")}-01T00:00:00+08:00`).toISOString(),
    rangeEnd: new Date(
      `${monthNumber === 12 ? year + 1 : year}-${String(monthNumber === 12 ? 1 : monthNumber + 1).padStart(2, "0")}-01T00:00:00+08:00`,
    ).toISOString(),
  };
}

function payrollCalculationAsOf(month, currentDate) {
  const periodEndExclusive = Date.parse(payrollMonthTimestampRange(month).rangeEnd);
  const monthEnd = new Date(periodEndExclusive - 1);
  return currentDate.getTime() < monthEnd.getTime() ? new Date(currentDate) : monthEnd;
}

function buildVerifiedAttendanceImportCoverage(workspace, month, asOf) {
  const { rangeStart, rangeEnd } = payrollMonthTimestampRange(month);
  const coverage = assessAttendanceImportCoverage(workspace, { rangeStart, rangeEnd, asOf });
  const periodClosed = asOf.getTime() >= Date.parse(rangeEnd);
  return { ...coverage, periodClosed, complete: periodClosed && coverage.gapCount === 0 };
}

function assessAttendanceImportCoverage(workspace, { rangeStart, rangeEnd, asOf }) {
  const verifiedImports = (workspace?.attendanceImportBatches ?? []).filter(batch =>
    cleanText(batch.status) === "completed" &&
    nonNegativeNumber(batch.fetchedCount) > 0 &&
    nonNegativeNumber(batch.unmatchedCount) === 0 &&
    timestampRangesOverlap(batch.rangeStart, batch.rangeEnd, rangeStart, rangeEnd),
  );
  const start = Date.parse(rangeStart);
  const end = Date.parse(rangeEnd);
  const intervals = verifiedImports
    .map(batch => ({
      start: Math.max(start, Date.parse(batch.rangeStart)),
      end: Math.min(end, Date.parse(batch.rangeEnd), Date.parse(batch.completedAt), asOf.getTime()),
    }))
    .filter(interval => Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.end > interval.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  let cursor = start;
  let gapCount = 0;
  for (const interval of intervals) {
    if (interval.start > cursor) gapCount += 1;
    if (interval.end > cursor) cursor = interval.end;
  }
  if (cursor < end) gapCount += 1;
  return { verifiedImports, gapCount };
}

function timestampRangesOverlap(leftStart, leftEnd, rightStart, rightEnd) {
  if (![leftStart, leftEnd, rightStart, rightEnd].every(isValidTimestamp)) return false;
  return Date.parse(leftStart) < Date.parse(rightEnd) && Date.parse(leftEnd) > Date.parse(rightStart);
}

function normalizeIsoDate(value, fieldName) {
  const text = cleanText(value);
  const date = new Date(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw businessError(400, "PAYROLL_POLICY_DATE_INVALID", `${fieldName} 不是有效日期。`);
  }
  return text;
}

function normalizeTimestamp(value, fieldName) {
  const text = cleanText(value);
  if (!isValidTimestamp(text)) {
    throw businessError(400, "ATTENDANCE_SYNC_TIMESTAMP_INVALID", `${fieldName} 不是有效时间。`);
  }
  return new Date(text).toISOString();
}

function normalizeSourceLocalDate(value, punchedAt) {
  const text = cleanText(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(punchedAt));
}

function shanghaiDate(value) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
}

function formatLocalTime(value) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

function reviewMinutes(value) {
  if (!Number.isInteger(value) || value < 0 || value > 1440) {
    throw businessError(400, "ATTENDANCE_REVIEW_MINUTES_INVALID", "单日确认工时必须在 0 到 1,440 分钟之间，且为整数。");
  }
  return value;
}

function nonNegativeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function isValidTimestamp(value) {
  return Boolean(value) && Number.isFinite(Date.parse(value));
}

function isValidDateOnly(value) {
  const text = cleanText(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const parsed = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(Number(value || 0) * factor) / factor;
}

function cleanText(value) {
  return String(value ?? "").trim();
}

function uniqueTextList(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(cleanText).filter(Boolean))];
}

function businessError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}
