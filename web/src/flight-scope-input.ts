/** Normalize maintained input only; saved historical scope matching stays exact. */
export function sourceFlightScope(input:string):string {
  const value=input.replace(/\s+/g,'').toUpperCase();
  return /^(?:[A-Z][A-Z0-9]|[0-9][A-Z]|[A-Z]{3})$/.test(value)?`${value}*`:value;
}
