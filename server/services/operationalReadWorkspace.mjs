// A request reads one fresh database snapshot without replacing the process-wide
// workspace. Slow reads must not overwrite a newer command's in-memory result.
const businessCollections = Object.freeze([
  'customers', 'customerContacts', 'customerAddresses', 'customerNotes',
  'originalOrders', 'orderLines', 'orderLineChangeRecords', 'priceSnapshots',
  'inventories', 'inventoryIntents', 'inventoryReservations', 'inventoryLedgers',
  'inventoryCorrectionDrafts', 'productionTasks', 'workshopReports', 'productionExceptions',
  'packingTasks', 'fulfillments', 'paperOutboundDocuments', 'warehouseOutboundExecutions',
  'fulfillmentExceptions', 'fulfillmentQuantityVarianceResolutions', 'packages', 'printRecords',
  'statements', 'statementLines', 'todos', 'todoEvents', 'varianceRecords',
  'statementSendRecords', 'statementConfirmationRecords', 'statementWriteOffRecords', 'operationLogs',
]);

export async function operationalReadWorkspace(workspace, pathname, method = 'GET') {
  const specializedRead = new Set([
    '/api/fulfillments/operator-candidates',
    '/api/statements/export-storage-diagnostics', '/api/statements/export-v1-readiness',
  ]);
  if (specializedRead.has(pathname)) return workspace;
  const isFulfillmentPath = pathname === '/api/fulfillments' || pathname.startsWith('/api/fulfillments/');
  const isDriverTaskPath = pathname === '/api/driver/delivery-tasks' || pathname.startsWith('/api/driver/delivery-tasks/');
  const fulfillmentWrite = method === 'POST' && (isFulfillmentPath || isDriverTaskPath)
    && /\/(?:print|stock-preparation|quantity-variance-resolution|note-correction|paper-handoff|warehouse-execution|cancel|complete|pickup-confirm|dispatch|exception|delivery-exception-resolution|delivery-evidence-review|load-confirm)$/.test(pathname);
  const noteVoid = method === 'POST' && /^\/api\/print-records\/[^/]+\/void$/.test(pathname);
  const holdWrite = method === 'POST' && /^\/api\/inventory\/(?:intents\/[^/]+\/hold|holds\/(?:expire-due|[^/]+\/(?:extend|release)))$/.test(pathname);
  const noteRead = method === 'GET' && pathname === '/api/print-jobs/note.pdf';
  const noteWrite = method === 'POST' && (pathname === '/api/print-jobs/status-poll'
    || /^\/api\/print-jobs\/[^/]+\/(?:browser-printed|dispatch|driver-status|poll-status|status|retry)$/.test(pathname));
  // Dispatch and correction commands work on a request-local snapshot. The
  // next finance command must see their new bills and corrected amounts too.
  const statementWrite = method === 'POST' && /^\/api\/statements\/[^/]+\/(?:preview|mark-sent|send-receipt|customer-confirmation|payments|variance|write-off|exact-payment-settle)$/.test(pathname);
  const operationalRead = method === 'GET' && (pathname === '/api/todos'
    || pathname === '/api/operation-logs'
    || pathname === '/api/inventory/items'
    || pathname === '/api/inventory/intents' || pathname === '/api/inventory/holds'
    || /^\/api\/inventory\/items\/[^/]+$/.test(pathname)
    || isDriverTaskPath
    || pathname === '/api/fulfillments'
    || /^\/api\/fulfillments\/[^/]+$/.test(pathname)
    || pathname === '/api/statements/customers'
    || /^\/api\/statements\/[^/]+$/.test(pathname));
  const repository = workspace.coreWorkspaceReadRepository;
  if (!(operationalRead || holdWrite || statementWrite || fulfillmentWrite || noteRead || noteWrite || noteVoid) || repository?.kind !== 'postgres') return workspace;
  const decisionRepository = workspace.businessDecisionEvidenceRepository;
  const printJobRepository = workspace.printJobRepository;
  const dispatchRepository = workspace.driverDeliveryDispatchRepository;
  const needsDecisions = (statementWrite && /\/(?:variance|write-off)$/.test(pathname)) || fulfillmentWrite && /\/(?:quantity-variance-resolution|note-correction|delivery-exception-resolution)$/.test(pathname);
  const needsDispatches = isDriverTaskPath || (isFulfillmentPath && (method === 'GET' || pathname.endsWith('/dispatch')));
  const paymentRepository = workspace.paymentRecordRepository;
  const [state, decisions, printJobs, dispatches, payments] = await Promise.all([
    repository.loadState(),
    needsDecisions && decisionRepository?.kind === 'postgres' ? decisionRepository.loadState() : null,
    (noteRead || noteWrite) && printJobRepository?.kind === 'postgres' ? printJobRepository.loadState() : null,
    needsDispatches && dispatchRepository?.kind === 'postgres' ? dispatchRepository.loadState() : null,
    statementWrite && paymentRepository?.kind === 'postgres' ? paymentRepository.loadState() : null,
  ]);
  const fresh = { ...workspace, orderLineInstructions: state?.orderLineInstructions ?? {} };
  for (const key of businessCollections) {
    if (!Array.isArray(state?.[key])) throw new Error(`Authoritative operational snapshot is missing ${key}`);
    fresh[key] = state[key];
  }
  if (payments) fresh.paymentRecords = payments.paymentRecords;
  if (decisions) {
    fresh.businessDecisionRecords = decisions.businessDecisionRecords;
    fresh.businessDecisionAuthorizations = decisions.businessDecisionAuthorizations;
  }
  if (printJobs) fresh.printJobs = printJobs.printJobs;
  if (dispatches) fresh.driverDeliveryDispatches = dispatches.driverDeliveryDispatches;
  return fresh;
}
