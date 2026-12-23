// Canonical JSON: keys sorted, undefined members left out. The digests of declarations, alert rules and stored evidence
// are taken over this text. It lives here, with no import of its own, so a small program (the farm watch) can use the
// alert code without loading the campaign validator and its npm dependency.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
