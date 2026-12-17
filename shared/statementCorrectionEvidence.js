// A correction keeps all earlier communication for audit, but only a later
// send and a reply to that send can attest to the corrected bill.
export function statementSendIsCurrent(statement, send) {
  if (!statement?.correctedAfterSendAt) return true;
  return Date.parse(send?.sentAt) >= Date.parse(statement.correctedAfterSendAt);
}

export function statementReplyIsCurrent(statement, confirmation, sends) {
  if (!statement?.correctedAfterSendAt) return true;
  const send = sends?.find(row => (row.sendRecordId ?? row.id) === confirmation?.sendRecordId);
  return statementSendIsCurrent(statement, send) && Date.parse(confirmation?.confirmedAt) >= Date.parse(send.sentAt);
}
