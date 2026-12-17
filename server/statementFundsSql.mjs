// These CTEs run in the same transaction as the decision, statement update,
// variance entry and audit log. An outstanding credit is spent by CAS, so two
// bills cannot both claim the balance displayed by two stale windows.
export function statementFundsSql(p, statement, record, target) {
  const move = record.fundsMovement;
  if (!move) return { lock: "", ctes: "", guard: "TRUE" };
  const customer = p.text(move.customerId);
  const id = p.text(statement.id);
  const previous = p.number(move.receivedBefore);
  const charge = p.number(statement.receivable);
  const amount = p.number(record.amount);
  const applying = move.kind === "apply_credit";
  const lock = `AND customer_id = ${customer} AND received_amount = ${previous}
    AND receivable_amount = ${charge}
    AND ${applying ? `receivable_amount - received_amount >= ${amount}` : `received_amount - receivable_amount = ${amount}`}`;
  if (applying) {
    const ctes = `spent_credit AS (
      UPDATE variance_records AS v SET funds_movement = jsonb_set(v.funds_movement,
        '{remainingCents}', to_jsonb(${p.number(move.creditAfterCents)})), updated_at = now()
      FROM statements AS source
      WHERE v.id = ${p.text(move.creditId)} AND v.statement_id = source.id
        AND source.id = ${p.text(move.creditStatementId)} AND source.id <> ${id}
        AND source.customer_id = ${customer} AND source.status NOT IN ('已作废','作废','voided')
        AND v.handling_result = 'overpayment_credit' AND v.funds_movement->>'customerId' = ${customer}
        AND (v.funds_movement->>'remainingCents')::numeric = ${p.number(move.creditBeforeCents)}
        AND ${p.number(move.creditBeforeCents)} - ${amount} * 100 = ${p.number(move.creditAfterCents)}
        AND (SELECT ok FROM statement_write_guard) IS NOT NULL
      RETURNING v.id
    ),`;
    return { lock, ctes, guard: "(SELECT count(*) FROM spent_credit) = 1" };
  }
  let ctes = `closed_overpayment_todos AS (
    UPDATE todos SET status = '已处理', handled_by = ${p.text(record.operatorId)}, handled_at = now(),
      handling_result = ${p.text(record.handlingResult)}, updated_at = now()
    WHERE type = '多收待处理' AND ref_type = 'statement' AND ref_id = ${id}
      AND status = '未处理' AND (SELECT ok FROM statement_write_guard) IS NOT NULL
    RETURNING id
  ),`;
  let guard = `EXISTS (SELECT 1 FROM payment_records WHERE id = ${p.text(record.paymentRecordId)}
      AND statement_id = ${id} AND customer_id = ${customer} AND amount = ${previous} AND status IN ('confirmed','recorded'))`;
  if (move.kind === "overpayment_refund") {
    ctes += `locked_refund_image AS MATERIALIZED (
      SELECT a.id FROM attachments a JOIN attachment_links l ON l.attachment_id = a.id
      WHERE a.id = ${p.text(record.attachmentId)} AND l.owner_id = ${id} AND l.owner_type = 'statement'
        AND a.uploaded_by IS NOT NULL AND a.purpose = 'payment_screenshot' AND l.purpose = a.purpose
        AND NOT EXISTS (SELECT 1 FROM payment_records AS paid
          WHERE paid.statement_id = ${id} AND (paid.evidence_attachment_id = a.id OR paid.evidence_attachment_ids ? a.id))
        AND a.status = 'uploaded' AND a.has_content AND a.file_type = 'image' AND a.mime_type LIKE 'image/%'
      FOR SHARE OF a, l
    ),`;
    guard += " AND EXISTS(SELECT 1 FROM locked_refund_image)";
  }
  if (move.kind === "overpayment_offset") {
    if (!target || target.id !== move.targetStatementId || target.id === statement.id) throw new Error("冲抵目标不一致。");
    ctes += `credited_target AS (
      UPDATE statements SET received_amount = received_amount + ${amount},
        variance_amount = receivable_amount - received_amount - ${amount},
        status = ${p.text(target.status)}, revision = revision + 1, updated_at = now()
      WHERE id = ${p.text(target.id)} AND customer_id = ${customer}
        AND revision = ${p.integer(move.targetRevision)} AND status = ${p.text(move.targetStatusBefore)}
        AND status NOT IN ('已核销','已结清','已作废','作废','voided')
        AND received_amount = ${p.number(move.targetReceivedBefore)} AND receivable_amount = ${p.number(target.receivable)}
        AND receivable_amount - received_amount >= ${amount}
        AND (status <> '已确认欠款' OR variance_amount = receivable_amount - received_amount)
        AND (SELECT ok FROM statement_write_guard) IS NOT NULL
      RETURNING id
    ),`;
    guard += " AND (SELECT count(*) FROM credited_target) = 1";
  }
  return { lock, ctes, guard };
}
