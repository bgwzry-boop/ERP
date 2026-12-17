import { readStoredSeedSession } from "./officeAuthService.js";
import { readOfficeApiJson, requestOfficeApi } from "./officeApiClientCore.js";

const reviewsPath = "/master-data/personnel/registration-reviews";

function assertCurrentReviewer(authState) {
  const session = authState?.session;
  if (session?.sessionType !== "runtime" || !session.accessToken ||
      session.accessToken !== readStoredSeedSession()?.accessToken ||
      !authState.permissions?.actionPermissions?.includes("master_data.employee_account.review")) {
    throw new Error("审核账号已改变，请重新登录。");
  }
}

export async function listPhoneRegistrations(authState, page, signal) {
  assertCurrentReviewer(authState);
  const response = await requestOfficeApi(`${reviewsPath}?status=pending_assignment&includeAssignmentOptions=1&page=${page}&pageSize=30`, {
    authState, signal,
  });
  const result = await readOfficeApiJson(response);
  assertCurrentReviewer(authState);
  if (!response.ok || !Array.isArray(result?.items) || !Array.isArray(result.assignmentOptions?.employees) ||
      !Array.isArray(result.assignmentOptions?.roles) || result.page !== page) {
    throw new Error(response.status === 403 ? "当前账号没有审核权限。" : "未能取得待审核名单，请刷新重试。");
  }
  return result;
}

export async function assignPhoneRegistration(authState, applicant, employee, roleKeys) {
  assertCurrentReviewer(authState);
  const response = await requestOfficeApi(`${reviewsPath}/${encodeURIComponent(applicant.userId)}/assign`, {
    method: "POST", authState,
    body: {
      employeeId: employee.employeeId,
      expectedEmployeeUpdatedAt: employee.updatedAt,
      expectedIdentityRevision: employee.identityRevision,
      roleKey: roleKeys[0],
      roleKeys,
      confirmed: true,
    },
  });
  assertCurrentReviewer(authState);
  const result = await readOfficeApiJson(response);
  if (!response.ok && response.status < 500) {
    return { error: result?.message || "未能通过审核，请刷新名单后核对。" };
  }
  const review = result?.registrationReview;
  if (!response.ok || result?.assigned !== true || review?.registrationStatus !== "active" ||
      review.userId !== applicant.userId || review.employeeId !== employee.employeeId ||
      review.roles?.length !== roleKeys.length || !roleKeys.every((key) => review.roles.includes(key))) {
    throw new Error("尚未核实审核结果，请刷新名单后核对。");
  }
  return { assigned: true };
}
