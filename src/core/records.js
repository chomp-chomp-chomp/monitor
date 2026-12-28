// Keep the first occurrence of each case number, in input order.
// An optional set of already-known case numbers is copied, not mutated.
export function uniqueCases(records, knownCaseNumbers = []) {
  const seen = new Set(knownCaseNumbers);
  return records.filter((record) => {
    if (seen.has(record.caseNumber)) return false;
    seen.add(record.caseNumber);
    return true;
  });
}
