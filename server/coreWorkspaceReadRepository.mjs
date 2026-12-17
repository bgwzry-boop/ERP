import { resolveStoreMode } from "./storeMode.mjs";
import { usableFinishedGoodsQty } from "../shared/finishedGoodsAvailability.js";
import { createPostgresPoolClient } from "./postgresPoolClient.mjs";

export const coreWorkspaceCollectionKeys = Object.freeze([
  "customers",
  "customerContacts",
  "customerAddresses",
  "customerNotes",
  "standardColors",
  "colorAliases",
  "sizeSpecs",
  "finishedGoodsStyles",
  "priceTables",
  "priceTableItems",
  "machines",
  "employees",
  "employeeMachineAssignments",
  "machineCapacityBaselines",
  "originalOrders",
  "orderLines",
  "orderLineChangeRecords",
  "priceSnapshots",
  "inventories",
  "inventoryIntents",
  "inventoryReservations",
  "inventoryLedgers",
  "inventoryCorrectionDrafts",
  "productionTasks",
  "workshopReports",
  "productionExceptions",
  "packingTasks",
  "fulfillments",
  "paperOutboundDocuments",
  "warehouseOutboundExecutions",
  "fulfillmentExceptions",
  "fulfillmentQuantityVarianceResolutions",
  "packages",
  "printRecords",
  "statements",
  "statementLines",
  "todos",
  "todoEvents",
  "varianceRecords",
  "statementSendRecords",
  "statementConfirmationRecords",
  "statementWriteOffRecords",
  "operationLogs",
]);

const sourceTables = Object.freeze({
  customers: "customers",
  customerContacts: "customer_contacts",
  customerAddresses: "customer_addresses",
  customerNotes: "customer_notes",
  standardColors: "standard_colors",
  colorAliases: "color_aliases",
  sizeSpecs: "size_specs",
  finishedGoodsStyles: "finished_goods_styles",
  priceTables: "price_tables",
  priceTableItems: "price_table_items",
  machines: "machines",
  employees: "employees",
  employeeMachineAssignments: "employee_machine_assignments",
  machineCapacityBaselines: "machine_capacity_baselines",
  originalOrders: "original_orders",
  orderLines: "order_lines",
  orderLineChangeRecords: "order_line_change_records",
  priceSnapshots: "price_snapshots",
  inventories: "inventory_items",
  inventoryIntents: "inventory_intents",
  inventoryReservations: "inventory_reservations",
  inventoryLedgers: "inventory_ledger_entries",
  inventoryCorrectionDrafts: "inventory_correction_drafts",
  productionTasks: "production_tasks",
  workshopReports: "workshop_reports",
  productionExceptions: "production_exception_records",
  packingTasks: "packing_tasks",
  fulfillments: "fulfillment_records",
  paperOutboundDocuments: "paper_outbound_documents",
  warehouseOutboundExecutions: "warehouse_outbound_executions",
  fulfillmentExceptions: "fulfillment_exceptions",
  fulfillmentQuantityVarianceResolutions: "fulfillment_quantity_variance_resolutions",
  packages: "packages",
  printRecords: "print_records",
  statements: "statements",
  statementLines: "statement_lines",
  todos: "todos",
  todoEvents: "todo_events",
  varianceRecords: "variance_records",
  statementSendRecords: "statement_send_records",
  statementConfirmationRecords: "statement_confirmation_records",
  statementWriteOffRecords: "statement_write_off_records",
  operationLogs: "operation_logs",
});

export function createCoreWorkspaceReadRepository(options = {}) {
  const mode = resolveStoreMode({
    explicitMode: options.mode,
    envKeys: ["ERP_CORE_WORKSPACE_STORE", "ERP_ORDER_STORE"],
    runtimeMode: options.runtimeMode,
    allowLocalFixture: options.allowLocalFixture,
  });
  if (mode === "postgres") {
    return createPostgresCoreWorkspaceReadRepository({
      databaseUrl: options.databaseUrl ?? process.env.ERP_ORDER_DATABASE_URL ?? process.env.DATABASE_URL ?? process.env.PGURL,
      queryJson: options.queryJson,
      postgresClient: options.postgresClient,
    });
  }
  if (mode === "local") return createLocalCoreWorkspaceReadRepository(options);
  throw new Error(`Unsupported core workspace repository mode: ${mode}`);
}

export function createLocalCoreWorkspaceReadRepository(options = {}) {
  const initialState = structuredClone(options.initialState ?? {});
  return {
    kind: "local_memory",
    loadState() {
      return structuredClone(initialState);
    },
  };
}

export function createPostgresCoreWorkspaceReadRepository(options = {}) {
  const postgresClient = options.postgresClient ?? (options.queryJson ? null : createPostgresPoolClient(options));
  const queryJson = options.queryJson ?? ((text, values) => postgresClient.queryJson(text, values));
  return {
    kind: "postgres",
    // Approval must not reuse a roster from server startup. Keep PostgreSQL's
    // exact timestamp (including microseconds), without loading payroll data.
    async listPhoneRegistrationEmployees(employeeId = null) {
      const result = await queryJson(`SELECT json_build_object('items', COALESCE(json_agg(json_build_object(
        'id', e.id, 'name', e.name, 'userId', e.user_id, 'roleName', e.role_name,
        'defaultWorkshop', e.default_workshop, 'defaultMachineId', e.default_machine_id,
        'accountEnabled', e.account_enabled, 'profileStatus', e.profile_status,
        'departedAt', e.departed_at, 'updatedAt', e.updated_at
      ) ORDER BY e.id), '[]'::json)) FROM employees e WHERE $1::text IS NULL OR e.id = $1::text`, [employeeId]);
      if (!Array.isArray(result?.items)) throw new Error("Employee registration roster is unavailable.");
      return result.items;
    },
    async listCustomerRecords({ page, pageSize }) {
      return queryJson(`SELECT json_build_object(
        'items', COALESCE((SELECT json_agg(page_rows ORDER BY page_rows."customerId") FROM (
          SELECT c.id AS "customerId", c.name, COALESCE(NULLIF(c.short_name, ''), c.name) AS "shortName",
            COALESCE(NULLIF(c.settlement_cycle, ''), '未设置') AS "settlementCycle", c.enabled,
            COALESCE(contact.contact_name, '') AS "contactName", COALESCE(contact.phone, '') AS phone
          FROM customers c LEFT JOIN LATERAL (
            SELECT contact_name, phone FROM customer_contacts
            WHERE customer_id = c.id ORDER BY is_default DESC, id LIMIT 1
          ) contact ON TRUE
          ORDER BY c.id LIMIT $2 OFFSET $3
        ) page_rows), '[]'::json),
        'total', (SELECT count(*) FROM customers), 'page', $1::integer, 'pageSize', $2::integer
      ) AS result`, [page, pageSize, (page - 1) * pageSize]);
    },
    async loadState() {
      const query = buildCoreWorkspaceSnapshotQuery();
      return normalizeCoreWorkspaceState(await queryJson(query.text, query.values));
    },
  };
}

export function buildCoreWorkspaceSnapshotQuery() {
  const entries = Object.entries(sourceTables).map(
    ([key, table]) => `'${key}', (
      SELECT COALESCE(json_agg(to_jsonb(row_data) ORDER BY row_data.id), '[]'::json)
      FROM ${table} AS row_data
    )`,
  );
  return {
    text: `SELECT json_build_object(\n${entries.map((entry) => `  ${entry}`).join(",\n")}\n) AS result;`,
    values: [],
  };
}

export function normalizeCoreWorkspaceState(value) {
  const source = isObject(value) ? value : {};
  const rows = Object.fromEntries(
    coreWorkspaceCollectionKeys.map((key) => [key, Array.isArray(source[key]) ? source[key] : []]),
  );
  const contactsByCustomer = groupBy(rows.customerContacts, (row) => row.customer_id);
  const addressesByCustomer = groupBy(rows.customerAddresses, (row) => row.customer_id);
  const statementLinesByStatement = groupBy(rows.statementLines, (row) => row.statement_id);
  const priceSnapshotsByOrderLine = groupBy(rows.priceSnapshots, (row) => row.order_line_id);
  const reservationsByOrderLine = groupBy(rows.inventoryReservations, (row) => row.order_line_id);
  const packagesByFulfillment = groupBy(rows.packages, (row) => row.fulfillment_id);
  const paperDocumentsByFulfillment = groupBy(rows.paperOutboundDocuments, (row) => row.fulfillment_id);
  const warehouseExecutionsByFulfillment = groupBy(rows.warehouseOutboundExecutions, (row) => row.fulfillment_id);
  const colorsById = new Map(rows.standardColors.map((row) => [clean(row.id), row]));
  const inventoryById = new Map(rows.inventories.map((row) => [clean(row.id), row]));
  const orderLinesById = new Map(rows.orderLines.map((row) => [clean(row.id), row]));
  const statementsByCustomer = groupBy(rows.statements, (row) => row.customer_id);
  const todoEventsByTodo = groupBy(rows.todoEvents, (row) => row.todo_id);

  return {
    customers: rows.customers.map((row) =>
      toCustomer(
        row,
        contactsByCustomer.get(clean(row.id)) ?? [],
        addressesByCustomer.get(clean(row.id)) ?? [],
        statementsByCustomer.get(clean(row.id)) ?? [],
      ),
    ),
    customerContacts: rows.customerContacts.map(toCustomerContact),
    customerAddresses: rows.customerAddresses.map(toCustomerAddress),
    customerNotes: rows.customerNotes.map(toCustomerNote),
    standardColors: rows.standardColors.map(toStandardColor),
    colorAliases: rows.colorAliases.map(toColorAlias),
    sizeSpecs: rows.sizeSpecs.map(toSizeSpec),
    finishedGoodsStyles: rows.finishedGoodsStyles.map(toFinishedGoodsStyle),
    priceTables: rows.priceTables.map(toPriceTable),
    priceTableItems: rows.priceTableItems.map(toPriceTableItem),
    machines: rows.machines.map(toMachine),
    employees: rows.employees.map(toEmployee),
    employeeMachineAssignments: rows.employeeMachineAssignments.map(toEmployeeMachineAssignment),
    machineCapacityBaselines: rows.machineCapacityBaselines.map(toMachineCapacityBaseline),
    originalOrders: rows.originalOrders.map(toOriginalOrder),
    orderLineInstructions: Object.fromEntries(rows.orderLines.filter(row => row.instructions_json?.draftLineId)
      .map(row => [clean(row.id), object(row.instructions_json)])),
    orderLines: rows.orderLines.map((row) =>
      toOrderLine(
        row,
        latestRow(priceSnapshotsByOrderLine.get(clean(row.id)) ?? []),
        reservationsByOrderLine.get(clean(row.id)) ?? [],
      ),
    ),
    orderLineChangeRecords: rows.orderLineChangeRecords.map(toOrderLineChangeRecord),
    priceSnapshots: rows.priceSnapshots.map(toPriceSnapshot),
    inventories: rows.inventories.map((row) => toInventory(row, colorsById.get(clean(row.standard_color_id)))),
    inventoryIntents: rows.inventoryIntents.map(toInventoryIntent),
    inventoryReservations: rows.inventoryReservations.map(toInventoryReservation),
    inventoryLedgers: rows.inventoryLedgers.map(toInventoryLedger),
    inventoryCorrectionDrafts: rows.inventoryCorrectionDrafts.map(toInventoryCorrectionDraft),
    productionTasks: rows.productionTasks.map(toProductionTask),
    workshopReports: rows.workshopReports.map(toWorkshopReport),
    productionExceptions: rows.productionExceptions.map(toProductionException),
    packingTasks: rows.packingTasks.map(toPackingTask),
    fulfillments: rows.fulfillments.map((row) =>
      toFulfillment(
        row,
        orderLinesById.get(clean(row.order_line_id)),
        packagesByFulfillment.get(clean(row.id)) ?? [],
        reservationsByOrderLine.get(clean(row.order_line_id)) ?? [],
        inventoryById,
        paperDocumentsByFulfillment.get(clean(row.id)) ?? [],
        warehouseExecutionsByFulfillment.get(clean(row.id)) ?? [],
      ),
    ),
    paperOutboundDocuments: rows.paperOutboundDocuments.map(toPaperOutboundDocument),
    warehouseOutboundExecutions: rows.warehouseOutboundExecutions.map(toWarehouseOutboundExecution),
    fulfillmentExceptions: rows.fulfillmentExceptions.map(toFulfillmentException),
    fulfillmentQuantityVarianceResolutions: rows.fulfillmentQuantityVarianceResolutions.map(row=>({...camelizeRecord(row),id:clean(row.id),quantityVarianceResolutionId:clean(row.id)})),
    packages: rows.packages.map(toPackage),
    printRecords: rows.printRecords.map(toPrintRecord),
    statements: rows.statements.map((row) =>
      toStatement(row, statementLinesByStatement.get(clean(row.id)) ?? []),
    ),
    statementLines: rows.statementLines.map(toStatementLine),
    todos: rows.todos.map((row) => toTodo(row, latestRow(todoEventsByTodo.get(clean(row.id)) ?? []))),
    todoEvents: rows.todoEvents.map(toTodoEvent),
    varianceRecords: rows.varianceRecords.map(toVarianceRecord),
    statementSendRecords: rows.statementSendRecords.map(toStatementSendRecord),
    statementConfirmationRecords: rows.statementConfirmationRecords.map(toStatementConfirmationRecord),
    statementWriteOffRecords: rows.statementWriteOffRecords.map(row => ({
      id: clean(row.id), statementWriteOffRecordId: clean(row.id), statementId: clean(row.statement_id),
      receivableSnapshot: number(row.receivable_snapshot), receivedSnapshot: number(row.received_snapshot),
      varianceSnapshot: number(row.variance_snapshot), writeOffAmount: number(row.write_off_amount),
      handlingResult: clean(row.handling_result), businessDecisionId: clean(row.business_decision_id),
      recordedBy: clean(row.recorded_by), revision: integer(row.revision, 1),
      operationLogId: clean(row.operation_log_id), createdAt: timestamp(row.created_at),
      settlementKind: clean(row.settlement_kind), receiptConfirmation: object(row.receipt_confirmation_json),
    })),
    operationLogs: rows.operationLogs.map(toOperationLog),
  };
}

function toCustomer(row, contactRows, addressRows, statementRows) {
  const contacts = contactRows.map(toCustomerContact);
  const addresses = addressRows.map(toCustomerAddress);
  const defaultContact = contacts.find((item) => item.isDefault) ?? contacts[0] ?? {};
  const defaultAddress = addresses.find((item) => item.isDefault) ?? addresses[0] ?? {};
  const latestStatement = latestRow(statementRows);
  const currentReceivable = statementRows.reduce(
    (sum, statement) => sum + Math.max(0, number(statement.receivable_amount) - number(statement.received_amount)),
    0,
  );
  const settlementCycle = clean(row.settlement_cycle) || "未设置";
  return {
    id: clean(row.id),
    customerId: clean(row.id),
    bizNo: clean(row.biz_no),
    name: clean(row.name),
    shortName: clean(row.short_name) || clean(row.name),
    cycle: settlementCycle,
    settlementCycle,
    priceTableId: clean(row.price_table_id),
    riskStatus: clean(row.risk_status) || "正常",
    receivable: currentReceivable,
    debt: number(row.debt_amount_snapshot),
    debtAmountSnapshot: number(row.debt_amount_snapshot),
    contact: clean(defaultContact.name),
    phone: clean(defaultContact.phone),
    address: clean(defaultAddress.address),
    contacts,
    addresses,
    lastStatement: clean(latestStatement?.period_end),
    enabled: boolean(row.enabled, true),
    tags: clean(row.risk_status) && clean(row.risk_status) !== "正常" ? [clean(row.risk_status)] : [],
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toCustomerContact(row) {
  return {
    id: clean(row.id),
    contactId: clean(row.id),
    customerId: clean(row.customer_id),
    name: clean(row.contact_name),
    contactName: clean(row.contact_name),
    phone: clean(row.phone),
    role: clean(row.role),
    isDefault: boolean(row.is_default),
    remark: clean(row.remark),
  };
}

function toCustomerAddress(row) {
  return {
    id: clean(row.id),
    addressId: clean(row.id),
    customerId: clean(row.customer_id),
    contactId: clean(row.contact_id),
    address: clean(row.address),
    area: clean(row.area),
    defaultFulfillmentMethod: clean(row.default_fulfillment_method),
    isDefault: boolean(row.is_default),
    remark: clean(row.remark),
    ...(row.latitude != null && row.longitude != null ? { latitude: Number(row.latitude), longitude: Number(row.longitude), locationCapturedAt: timestamp(row.location_captured_at) } : {}),
  };
}

function toCustomerNote(row) {
  return {
    id: clean(row.id),
    customerId: clean(row.customer_id),
    noteType: clean(row.note_type),
    content: clean(row.content),
    visibleTo: clean(row.visible_to) || "office",
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toStandardColor(row) {
  return {
    id: clean(row.id),
    standardColorId: clean(row.id),
    colorKey: clean(row.color_key),
    name: clean(row.name),
    enabled: boolean(row.enabled, true),
  };
}

function toColorAlias(row) {
  return {
    id: clean(row.id),
    alias: clean(row.alias),
    standardColorId: clean(row.standard_color_id),
    sourceType: clean(row.source_type) || "global",
    sourceId: clean(row.source_id),
    enabled: boolean(row.enabled, true),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : timestamp(row.updated_at),
  };
}

function toSizeSpec(row) {
  return {
    id: clean(row.id),
    sizeKey: clean(row.size_key),
    displayName: clean(row.display_name),
    widthMm: nullableNumber(row.width_mm),
    heightMm: nullableNumber(row.height_mm),
    gussetMm: nullableNumber(row.gusset_mm),
    seamMm: nullableNumber(row.seam_mm),
    enabled: boolean(row.enabled, true),
    metadata: object(row.metadata_json),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toFinishedGoodsStyle(row) {
  return {
    id: clean(row.id),
    styleKey: clean(row.style_key),
    name: clean(row.name),
    enabled: boolean(row.enabled, true),
    allowedSizeKeys: array(row.allowed_size_keys),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toPriceTable(row) {
  return {
    id: clean(row.id),
    bizNo: clean(row.biz_no),
    name: clean(row.name),
    versionNo: integer(row.version_no, 1),
    status: clean(row.status) || "active",
    effectiveFrom: timestamp(row.effective_from),
    effectiveTo: timestamp(row.effective_to),
    // 0066：改价规则（加长提手、礼品袋优惠、加扣子）和改价说明。
    rules: row.rules_json && typeof row.rules_json === "object" ? row.rules_json : {},
    changeSummary: clean(row.change_summary),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toPriceTableItem(row) {
  return {
    id: clean(row.id),
    priceTableId: clean(row.price_table_id),
    sizeKey: clean(row.size_key),
    standardColorId: clean(row.standard_color_id),
    handleType: clean(row.handle_type),
    styleKey: clean(row.style_key),
    bagPrice: number(row.bag_price),
    printPrice: number(row.print_price),
    otherFee: number(row.other_fee),
    minQty: nullableInteger(row.min_qty),
    enabled: boolean(row.enabled, true),
    label: clean(row.label),
    category: clean(row.category),
    sortOrder: integer(row.sort_order, 0),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toMachine(row) {
  return {
    id: clean(row.id),
    machineId: clean(row.id),
    bizNo: clean(row.biz_no),
    name: clean(row.name),
    machineType: clean(row.machine_type) || "bag_making",
    workshop: clean(row.workshop),
    status: clean(row.status) || "active",
    enabled: boolean(row.enabled, true),
    settings: object(row.settings_json),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toEmployee(row) {
  return {
    id: clean(row.id),
    employeeId: clean(row.id),
    bizNo: clean(row.biz_no),
    userId: clean(row.user_id),
    name: clean(row.name),
    roleName: clean(row.role_name),
    defaultWorkshop: clean(row.default_workshop),
    defaultMachineId: clean(row.default_machine_id),
    birthDate: clean(row.birth_date),
    hireDate: clean(row.hire_date),
    payrollPositionKey: clean(row.payroll_position_key),
    payrollPositionHistory: row.payroll_position_history_json ?? [],
    baseHourlyWage: number(row.base_hourly_wage),
    positionAllowanceHourly: number(row.position_allowance_hourly),
    wageEffectiveFrom: clean(row.wage_effective_from),
    probationEndDate: clean(row.probation_end_date),
    attendanceProvider: clean(row.attendance_provider).toLowerCase(),
    attendanceExternalId: clean(row.attendance_external_id),
    attendanceMappingUpdatedBy: clean(row.attendance_mapping_updated_by),
    attendanceMappingUpdatedAt: timestamp(row.attendance_mapping_updated_at),
    departedAt: timestamp(row.departed_at),
    departureEffectiveDate: clean(row.departure_effective_date),
    departedBy: clean(row.departed_by),
    departureReason: clean(row.departure_reason),
    accountEnabled: boolean(row.account_enabled),
    profileStatus: clean(row.profile_status) || "pending_admin_review",
    requestedEnabled: boolean(row.requested_enabled),
    remark: clean(row.remark),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toEmployeeMachineAssignment(row) {
  return {
    id: clean(row.id),
    employeeId: clean(row.employee_id),
    machineId: clean(row.machine_id),
    assignmentType: clean(row.assignment_type) || "default",
    workshop: clean(row.workshop),
    effectiveFrom: clean(row.effective_from),
    effectiveTo: clean(row.effective_to),
    enabled: boolean(row.enabled, true),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toMachineCapacityBaseline(row) {
  return {
    id: clean(row.id),
    machineId: clean(row.machine_id),
    sizeKey: clean(row.size_key),
    dailyCapacityQty: integer(row.daily_capacity_qty),
    hourlyCapacityQty: nullableInteger(row.hourly_capacity_qty),
    sourceKind: clean(row.source_kind) || "manual_estimate",
    confidence: clean(row.confidence) || "low",
    effectiveFrom: clean(row.effective_from),
    remark: clean(row.remark),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toOriginalOrder(row) {
  return {
    id: clean(row.id),
    orderId: clean(row.id),
    bizNo: clean(row.biz_no),
    sourceDraftId: clean(row.source_draft_id),
    customerId: clean(row.customer_id),
    customerSnapshot: object(row.customer_snapshot),
    sourceText: clean(row.source_text),
    summaryStatus: clean(row.summary_status),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    voidedAt: timestamp(row.voided_at),
    voidedBy: clean(row.voided_by),
    voidReason: clean(row.void_reason),
  };
}

function toOrderLine(row, priceSnapshot, reservations) {
  const activeReservation = reservations.find((item) => isActiveReservation(item));
  const lineStatus = clean(row.line_status) || "待确认";
  return {
    id: clean(row.id),
    orderLineId: clean(row.id),
    bizNo: clean(row.biz_no),
    orderNo: clean(row.order_id),
    orderId: clean(row.order_id),
    lineNo: clean(row.id).split("-").at(-1) ?? "",
    customerId: clean(row.customer_id),
    product: clean(row.product_name),
    productName: clean(row.product_name),
    orderType: clean(row.order_type),
    size: clean(row.size),
    color: clean(row.bag_color),
    bagColor: clean(row.bag_color),
    handle: clean(row.handle_type),
    handleType: clean(row.handle_type),
    style: clean(row.style),
    print: boolean(row.print_flag) ? "是" : "否",
    printFlag: boolean(row.print_flag),
    printColor: clean(row.print_color),
    printSide: clean(row.print_side),
    handleColor: clean(row.handle_color),
    qty: integer(row.original_qty),
    originalQty: integer(row.original_qty),
    qtyBasis: clean(row.qty_basis) || "pieces",
    incomingRollCount: row.incoming_roll_count == null ? null : integer(row.incoming_roll_count),
    note: clean(row.instructions_json?.customerNote),
    splitFromOrderLineId: clean(row.split_from_order_line_id),
    latest: timestamp(row.latest_needed_at) || "待确认",
    latestNeededAt: timestamp(row.latest_needed_at),
    fulfillment: clean(row.fulfillment_method),
    fulfillmentMethod: clean(row.fulfillment_method),
    status: lineStatus,
    lineStatus,
    exceptions: array(row.exception_tags),
    exceptionTags: array(row.exception_tags),
    revision: integer(row.revision, 1),
    amount: number(priceSnapshot?.final_amount),
    inventory: activeReservation ? "已占用" : lineStatus.includes("缺货") ? "缺货" : "",
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    closedAt: timestamp(row.closed_at),
    voidedAt: timestamp(row.voided_at),
    voidedBy: clean(row.voided_by),
    voidReason: clean(row.void_reason),
  };
}

function toOrderLineChangeRecord(row) {
  return {
    id: clean(row.id),
    changeRecordId: clean(row.id),
    orderLineId: clean(row.order_line_id),
    changedFields: array(row.changed_fields),
    before: object(row.before_json),
    after: object(row.after_json),
    reason: clean(row.reason),
    documentReprintRequired: boolean(row.document_reprint_required),
    changedBy: clean(row.changed_by),
    createdAt: timestamp(row.created_at),
  };
}

function toPriceSnapshot(row) {
  return {
    id: clean(row.id),
    priceSnapshotId: clean(row.id),
    sourceEvidence: row.source_evidence_json ?? {},
    orderLineId: clean(row.order_line_id),
    snapshotType: clean(row.snapshot_type),
    versionNo: integer(row.version_no, 1),
    priceTableId: clean(row.price_table_id),
    priceVersion: integer(row.price_version),
    bagPrice: number(row.bag_price),
    printPrice: number(row.print_price),
    otherFee: number(row.other_fee),
    adjustmentAmount: number(row.adjustment_amount),
    chargeableQty: integer(row.chargeable_qty),
    finalAmount: number(row.final_amount),
    amount: number(row.final_amount),
    overrideReason: clean(row.override_reason),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
  };
}

function toInventory(row, colorRow) {
  const inStock = integer(row.on_hand_qty);
  const reserved = integer(row.reserved_qty);
  const locked = integer(row.waiting_pickup_locked_qty);
  const pending = integer(row.pending_handling_qty);
  return {
    id: clean(row.id),
    inventoryItemId: clean(row.id),
    inventoryKey: clean(row.inventory_key),
    size: clean(row.size),
    standardColorId: clean(row.standard_color_id),
    color: clean(colorRow?.name) || clean(row.standard_color_id),
    handleColor: clean(row.handle_color),
    handleColorReviewRequired: row.handle_color_review_required === true,
    handle: clean(row.handle_type),
    handleType: clean(row.handle_type),
    style: clean(row.style),
    zone: clean(row.zone),
    state: clean(row.inventory_state),
    inventoryState: clean(row.inventory_state),
    inStock,
    onHandQty: inStock,
    reserved,
    reservedQty: reserved,
    locked,
    waitingPickupLockedQty: locked,
    pending,
    pendingHandlingQty: pending,
    available: usableFinishedGoodsQty({ inStock, reserved, locked, pending, state: row.inventory_state, trustLevel: row.trust_level, handleColorReviewRequired: row.handle_color_review_required }),
    trustLevel: clean(row.trust_level),
    revision: integer(row.revision, 1),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toInventoryReservation(row) {
  return {
    id: clean(row.id),
    reservationId: clean(row.id),
    orderLineId: clean(row.order_line_id),
    sourceIntentId: clean(row.source_intent_id),
    customerId: clean(row.customer_id),
    sourceMessageId: clean(row.source_message_id),
    inventoryItemId: clean(row.inventory_item_id),
    qty: integer(row.reserved_qty),
    reservedQty: integer(row.reserved_qty),
    reservationType: clean(row.reservation_type),
    status: clean(row.status),
    revision: integer(row.revision, 1),
    expiresAt: timestamp(row.expires_at),
    createdBy: clean(row.created_by),
    metadata: object(row.metadata_json),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toInventoryIntent(row) {
  return {
    id: clean(row.id),
    intentId: clean(row.id),
    sourceDraftId: clean(row.source_draft_id),
    sourceMessageId: clean(row.source_message_id),
    conversationId: clean(row.conversation_id),
    customerId: clean(row.customer_id),
    intentType: clean(row.intent_type),
    intentStatus: clean(row.intent_status),
    sourceText: clean(row.source_text),
    candidate: object(row.candidate_json),
    cancellationScope: clean(row.cancellation_scope),
    relatedReservationId: clean(row.related_reservation_id),
    relatedOrderLineId: clean(row.related_order_line_id),
    revision: integer(row.revision, 1),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toInventoryLedger(row) {
  return {
    id: clean(row.id),
    ledgerId: clean(row.id),
    inventoryItemId: clean(row.inventory_item_id),
    changeType: clean(row.change_type),
    qtyBefore: integer(row.qty_before),
    qtyChange: integer(row.qty_change),
    qtyAfter: integer(row.qty_after),
    sourceType: clean(row.source_type),
    sourceId: clean(row.source_id),
    operatorId: clean(row.operator_id),
    confirmedBy: clean(row.confirmed_by),
    occurredAt: timestamp(row.occurred_at),
    createdAt: timestamp(row.created_at),
    reason: clean(row.reason),
    remark: clean(row.remark),
  };
}

function toInventoryCorrectionDraft(row) {
  const expectedQty = integer(row.expected_qty);
  const actualQty = integer(row.actual_qty);
  return {
    id: clean(row.id),
    correctionDraftId: clean(row.id),
    bizNo: clean(row.biz_no),
    inventoryItemId: clean(row.inventory_item_id),
    expectedQty,
    actualQty,
    deltaQty: integer(row.delta_qty),
    reason: clean(row.reason),
    remark: clean(row.remark),
    attachmentIds: array(row.attachment_ids),
    status: clean(row.status),
    revision: integer(row.revision, 1),
    qtyBefore: { onHand: expectedQty },
    requestedQtyAfter: { onHand: actualQty },
    operatorId: clean(row.created_by),
    createdBy: clean(row.created_by),
    confirmedBy: clean(row.confirmed_by),
    confirmedAt: timestamp(row.confirmed_at),
    // 2026-11-07：冷启动整库读也要带上驳回信息与可见优先级。
    rejectedBy: clean(row.rejected_by),
    rejectedAt: timestamp(row.rejected_at),
    rejectReason: clean(row.reject_reason),
    priority: clean(row.priority),
    todoId: clean(row.todo_id),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toProductionTask(row) {
  const finishedGoodsPhoto = object(row.finished_goods_photo);
  return {
    id: clean(row.id),
    productionTaskId: clean(row.id),
    bizNo: clean(row.biz_no),
    orderLineId: clean(row.order_line_id),
    taskType: clean(row.task_type),
    machineId: clean(row.machine_id),
    plannedQty: integer(row.planned_qty),
    taskStatus: clean(row.task_status),
    status: clean(row.task_status),
    publishedScheduleId: clean(row.published_schedule_id),
    revision: integer(row.revision, 1),
    claimedByUserId: clean(row.claimed_by_user_id),
    claimedByName: clean(row.claimed_by_name),
    claimedAt: timestamp(row.claimed_at),
    earlyShipRequestedAt: timestamp(row.early_ship_requested_at),
    earlyShipRequestedBy: clean(row.early_ship_requested_by),
    earlyShipNote: clean(row.early_ship_note),
    earlyShipMaxQty: row.early_ship_max_qty == null ? null : integer(row.early_ship_max_qty),
    finishedGoodsPhoto,
    finishedGoodsPhotoStatus: clean(finishedGoodsPhoto.status),
    finishedGoodsPhotoAttachmentId: clean(finishedGoodsPhoto.attachmentId),
    finishedGoodsPhotoFileName: clean(finishedGoodsPhoto.fileName),
    finishedGoodsPhotoUploadedAt: timestamp(finishedGoodsPhoto.uploadedAt),
    finishedGoodsPhotoUploadedBy: clean(finishedGoodsPhoto.uploadedBy),
    finishedGoodsPhotoReviewedAt: timestamp(finishedGoodsPhoto.reviewedAt),
    finishedGoodsPhotoReviewedBy: clean(finishedGoodsPhoto.reviewedBy),
    finishedGoodsPhotoRejectedReason: clean(finishedGoodsPhoto.rejectedReason),
    finishedGoodsPhotoHistory: array(finishedGoodsPhoto.history),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toWorkshopReport(row) {
  return {
    id: clean(row.id),
    reportId: clean(row.id),
    productionTaskId: clean(row.production_task_id),
    orderLineId: clean(row.order_line_id),
    processType: clean(row.process_type),
    machineId: clean(row.machine_id),
    operatorId: clean(row.operator_id),
    qualifiedQty: integer(row.qualified_qty),
    exceptionQty: integer(row.exception_qty),
    machineCount: integer(row.machine_count),
    startedAt: timestamp(row.started_at),
    completedAt: timestamp(row.completed_at),
    remark: clean(row.remark),
    evidence: object(row.evidence_json),
    createdAt: timestamp(row.created_at),
  };
}

function toProductionException(row) {
  return {
    id: clean(row.id),
    productionExceptionId: clean(row.id),
    bizNo: clean(row.biz_no),
    productionTaskId: clean(row.production_task_id),
    orderLineId: clean(row.order_line_id),
    processType: clean(row.process_type),
    machineId: clean(row.machine_id),
    operatorId: clean(row.operator_id),
    exceptionType: clean(row.exception_type),
    continuationMode: clean(row.continuation_mode),
    status: clean(row.status),
    resolutionCode: clean(row.resolution_code),
    resolutionNote: clean(row.resolution_note),
    resolvedBy: clean(row.resolved_by),
    resolvedAt: timestamp(row.resolved_at),
    estimatedLossQty: integer(row.estimated_loss_qty),
    affectsDelivery: boolean(row.affects_delivery),
    remark: clean(row.remark),
    evidence: object(row.evidence_json),
    occurredAt: timestamp(row.occurred_at),
    createdAt: timestamp(row.created_at),
  };
}

function toPackingTask(row) {
  return {
    id: clean(row.id),
    packingTaskId: clean(row.id),
    bizNo: clean(row.biz_no),
    orderLineId: clean(row.order_line_id),
    plannedQty: integer(row.planned_qty),
    actualPackedQty: integer(row.actual_packed_qty),
    status: clean(row.status),
    revision: integer(row.revision, 1),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toFulfillment(row, orderLine, packageRows, reservations, inventoryById, paperDocuments = [], warehouseExecutions = []) {
  const packages = packageRows.filter(row=>!["已作废","已失效","voided","invalidated"].includes(row.status)).map(toPackage);
  const currentPaperDocument = latestRow(paperDocuments);
  const latestWarehouseExecution = latestRow(warehouseExecutions);
  const activeReservation = reservations.find(isActiveReservation);
  const inventory = inventoryById.get(clean(activeReservation?.inventory_item_id));
  const qty = integer(row.expected_qty);
  return {
    ...camelizeRecord(row),
    id: clean(row.id),
    fulfillmentId: clean(row.id),
    bizNo: clean(row.biz_no),
    lineId: clean(row.order_line_id),
    orderLineId: clean(row.order_line_id),
    customerId: clean(row.customer_id),
    customerSnapshot: object(row.customer_snapshot),
    method: clean(row.method),
    qty,
    expectedQty: qty,
    actualQty: nullableInteger(row.actual_qty),
    status: clean(row.status),
    latest: timestamp(row.latest_needed_at) || "待确认",
    latestNeededAt: timestamp(row.latest_needed_at),
    goods: [clean(orderLine?.size), clean(orderLine?.bag_color), clean(orderLine?.product_name)].filter(Boolean).join(" "),
    packages: packages.length ? `${packages.length}包` : "",
    packageRecords: packages,
    paperOutboundDocumentId: clean(row.paper_outbound_document_id) || clean(currentPaperDocument?.id),
    paperOutboundDocumentVersion: integer(currentPaperDocument?.document_version ?? row.physical_outbound_document_version, 0),
    paperOutboundStatus: clean(row.paper_outbound_status) || "待生成纸单",
    physicalOutboundAt: timestamp(row.physical_outbound_at),
    // 0067：打送货单 / 自提单时扣的成品库存（扣过就不再扣第二次）。
    stockDeductedAt: timestamp(row.stock_deducted_at),
    stockDeductionNote: clean(row.stock_deduction_note),
    physicalExecutorEmployeeId: clean(row.physical_executor_employee_id),
    physicalOutboundDocumentId: clean(row.physical_outbound_document_id),
    physicalOutboundDocumentVersion: integer(row.physical_outbound_document_version, 0),
    finalDeliveryStatus: clean(row.final_delivery_status) || "待最终交付",
    finalDeliveryAt: timestamp(row.final_delivery_at),
    legacyStateReviewRequired: boolean(row.legacy_state_review_required),
    latestWarehouseExecutionId: clean(latestWarehouseExecution?.id),
    latestWarehouseExecutionResult: clean(latestWarehouseExecution?.result),
    zone: clean(inventory?.zone),
    source: "PostgreSQL",
    revision: integer(row.revision, 1),
  };
}

function toPaperOutboundDocument(row) {
  return {
    ...camelizeRecord(row),
    id: clean(row.id),
    paperOutboundDocumentId: clean(row.id),
    fulfillmentId: clean(row.fulfillment_id),
    printRecordId: clean(row.print_record_id),
    documentType: clean(row.document_type),
    documentVersion: integer(row.document_version, 1),
    status: clean(row.status) || "待打印确认",
    printedBy: clean(row.printed_by),
    printedAt: timestamp(row.printed_at),
    handedToWarehouseBy: clean(row.handed_to_warehouse_by),
    handedToWarehouseAt: timestamp(row.handed_to_warehouse_at),
    handoverNote: clean(row.handover_note),
    voidedBy: clean(row.voided_by),
    voidedAt: timestamp(row.voided_at),
    voidReason: clean(row.void_reason),
    revision: integer(row.revision, 1),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toWarehouseOutboundExecution(row) {
  return {
    ...camelizeRecord(row),
    id: clean(row.id),
    warehouseOutboundExecutionId: clean(row.id),
    fulfillmentId: clean(row.fulfillment_id),
    paperOutboundDocumentId: clean(row.paper_outbound_document_id),
    paperDocumentVersion: integer(row.paper_document_version, 0),
    result: clean(row.result),
    expectedQty: integer(row.expected_qty),
    actualQty: nullableInteger(row.actual_qty),
    physicalExecutorEmployeeId: clean(row.physical_executor_employee_id),
    feedbackChannel: clean(row.feedback_channel),
    executedAt: timestamp(row.executed_at),
    note: clean(row.note),
    authenticatedOperatorId: clean(row.authenticated_operator_id),
    recordedAt: timestamp(row.recorded_at),
    revision: integer(row.revision, 1),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toFulfillmentException(row) {
  return {
    ...camelizeRecord(row),
    id: clean(row.id),
    exceptionId: clean(row.id),
    fulfillmentId: clean(row.fulfillment_id),
    expectedQty: nullableInteger(row.expected_qty),
    actualQty: nullableInteger(row.actual_qty),
    revision: integer(row.revision, 1),
  };
}

function toPackage(row) {
  return {
    id: clean(row.id),
    packageId: clean(row.id),
    bizNo: clean(row.biz_no),
    orderLineId: clean(row.order_line_id),
    fulfillmentId: clean(row.fulfillment_id),
    contents: Array.isArray(row.contents_json) ? row.contents_json : [],
    packingRevision: integer(row.packing_revision),
    supersededByBatchId: clean(row.superseded_by_batch_id),
    packageSeq: integer(row.package_seq, 1),
    packageCount: integer(row.package_count, 1),
    packedQty: integer(row.packed_qty),
    revision: integer(row.revision, 1),
    labelPrintRecordId: clean(row.label_print_record_id),
    status: clean(row.status),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toPrintRecord(row) {
  return {
    ...camelizeRecord(row),
    id: clean(row.id),
    printRecordId: clean(row.id),
    packageSnapshot: Array.isArray(row.package_snapshot_json) ? row.package_snapshot_json : [],
    revision: integer(row.revision, 1),
  };
}

function toStatement(row, lineRows) {
  const periodStart = clean(row.period_start);
  const periodEnd = clean(row.period_end);
  const status = clean(row.status);
  return {
    id: clean(row.id),
    statementId: clean(row.id),
    bizNo: clean(row.biz_no),
    customerId: clean(row.customer_id),
    periodStart,
    periodEnd,
    period: [periodStart, periodEnd].filter(Boolean).join(" 至 "),
    status,
    receivable: number(row.receivable_amount),
    varianceHandling: clean(row.variance_handling),
    varianceHandledAt: timestamp(row.variance_handled_at),
    receivableAmount: number(row.receivable_amount),
    received: number(row.received_amount),
    receivedAmount: number(row.received_amount),
    variance: number(row.variance_amount),
    varianceAmount: number(row.variance_amount),
    lineIds: lineRows.map((line) => clean(line.order_line_id)).filter(Boolean),
    sent: Boolean(row.last_sent_at) || status !== "待生成",
    lastSentAt: timestamp(row.last_sent_at),
    // 0068：改单作废重打后，对账单要重新发给客户（再次发送后提示消失）。
    correctedAfterSendAt: timestamp(row.corrected_after_send_at),
    settledAt: timestamp(row.settled_at),
    revision: integer(row.revision, 1),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toStatementLine(row) {
  return {
    id: clean(row.id),
    statementLineId: clean(row.id),
    statementId: clean(row.statement_id),
    orderLineId: clean(row.order_line_id),
    fulfillmentId: clean(row.fulfillment_id),
    deliveredQty: integer(row.delivered_qty),
    chargeableQty: integer(row.chargeable_qty),
    freeQty: integer(row.free_qty),
    amount: number(row.amount),
    adjustmentAmount: number(row.adjustment_amount),
    finalAmount: number(row.final_amount),
    revision: integer(row.revision, 1),
    createdAt: timestamp(row.created_at),
  };
}

function toTodo(row, latestEvent) {
  const eventPayload = object(latestEvent?.event_payload);
  const projectedTodo = object(eventPayload.todo ?? eventPayload.after);
  const status = clean(row.status) || "未处理";
  return {
    ...projectedTodo,
    id: clean(row.id),
    todoId: clean(row.id),
    bizNo: clean(row.biz_no),
    type: clean(row.type),
    refType: clean(row.ref_type),
    refId: clean(row.ref_id),
    ref: clean(row.ref_id),
    priority: clean(row.priority),
    urgency: clean(row.priority),
    status,
    summary: clean(row.summary),
    dueAt: timestamp(row.due_at),
    latest: timestamp(row.due_at) || "待确认",
    remindAt: timestamp(row.remind_at),
    handled: status === "已处理",
    handledBy: clean(row.handled_by),
    handledAt: timestamp(row.handled_at),
    handlingResult: clean(row.handling_result),
    createdBy: clean(row.created_by),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  };
}

function toTodoEvent(row) {
  return {
    eventId: clean(row.id),
    todoId: clean(row.todo_id),
    eventType: clean(row.event_type),
    eventPayload: object(row.event_payload),
    operatorId: clean(row.operator_id),
    occurredAt: timestamp(row.occurred_at),
    createdAt: timestamp(row.created_at),
  };
}

function toVarianceRecord(row) {
  return {
    ...camelizeRecord(row),
    id: clean(row.id),
    varianceRecordId: clean(row.id),
    varianceAmount: number(row.variance_amount),
  };
}

function toStatementSendRecord(row) {
  return {
    ...camelizeRecord(row),
    id: clean(row.id),
    sendRecordId: clean(row.id),
    includePaymentQr: boolean(row.include_payment_qr),
  };
}

function toStatementConfirmationRecord(row) {
  return {
    ...camelizeRecord(row),
    id: clean(row.id),
    confirmationRecordId: clean(row.id),
    attachmentIds: array(row.attachment_ids_json),
  };
}

function toOperationLog(row) {
  return {
    id: clean(row.id),
    targetType: clean(row.target_type),
    targetId: clean(row.target_id),
    action: clean(row.action),
    before: row.before_json ?? null,
    after: row.after_json ?? null,
    reason: clean(row.reason),
    operatorId: clean(row.operator_id),
    pageKey: clean(row.page_key),
    occurredAt: timestamp(row.occurred_at),
    createdAt: timestamp(row.created_at),
  };
}

function groupBy(rows, keyOf) {
  const result = new Map();
  for (const row of rows) {
    const key = clean(keyOf(row));
    if (!key) continue;
    const current = result.get(key) ?? [];
    current.push(row);
    result.set(key, current);
  }
  return result;
}

function latestRow(rows) {
  return [...rows].sort((left, right) => {
    const leftValue = clean(left.updated_at ?? left.created_at ?? left.period_end);
    const rightValue = clean(right.updated_at ?? right.created_at ?? right.period_end);
    return rightValue.localeCompare(leftValue);
  })[0];
}

function isActiveReservation(row) {
  const status = clean(row.status);
  return !["已释放", "released", "已取消", "canceled"].includes(status) && integer(row.reserved_qty) > 0;
}

function camelizeRecord(row) {
  return Object.fromEntries(
    Object.entries(isObject(row) ? row : {}).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_match, character) => character.toUpperCase()),
      value,
    ]),
  );
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function object(value) {
  if (isObject(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return isObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function array(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return value ? [value] : [];
    }
  }
  return [];
}

function clean(value) {
  return String(value ?? "").trim();
}

function number(value, fallback = 0) {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

function integer(value, fallback = 0) {
  return Math.trunc(number(value, fallback));
}

function nullableInteger(value) {
  if (value === null || value === undefined || value === "") return null;
  return integer(value);
}

function nullableNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  return number(value);
}

function boolean(value, fallback = false) {
  if (value === true || value === false) return value;
  if (value === null || value === undefined || value === "") return fallback;
  return ["true", "1", "yes", "是"].includes(clean(value).toLowerCase());
}

function timestamp(value) {
  if (!value) return "";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? clean(value) : parsed.toISOString();
}
