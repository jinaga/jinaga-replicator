// The realm named when JINAGA_AUTHENTICATION_REALM is not set. jinaga-server
// has the same default, so its challenges and this replicator's agree.
export const DEFAULT_AUTHENTICATION_REALM = "jinaga";

// Reads JINAGA_AUTHENTICATION_REALM, the realm that every 401's
// WWW-Authenticate challenge names.
//
// The realm is sent as an HTTP quoted-string. A value that would need escaping
// (`"` or `\`), or that a header cannot carry (a control character, or one above
// U+00FF, for which Node throws when the header is set), is refused here, so
// that it stops the replicator at startup rather than breaking the first 401.
// Unset or empty takes the default, because a container that declares the
// variable without a value supplies an empty string.
export function readAuthenticationRealm(
  value: string | undefined = process.env.JINAGA_AUTHENTICATION_REALM
): string {
  if (value === undefined || value === "") {
    return DEFAULT_AUTHENTICATION_REALM;
  }
  if (/["\\]|[^\x20-\x7e\xa0-\xff]/.test(value)) {
    throw new Error(`The environment variable JINAGA_AUTHENTICATION_REALM is set to ${JSON.stringify(value)}, which contains a double quote, a backslash, a control character, or a character that an HTTP header cannot carry. The default is ${JSON.stringify(DEFAULT_AUTHENTICATION_REALM)}.`);
  }
  return value;
}
