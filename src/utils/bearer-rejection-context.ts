import { createHash } from 'node:crypto';

const maximumJwtLength = 64 * 1024;
const maximumIdentifierLength = 320;
const compactSegment = /^[A-Za-z0-9_-]+$/u;
const didWeb = /^did:web:[A-Za-z0-9.-]+(?:(?:%3[Aa])[0-9]+)?(?::[A-Za-z0-9._-]+)*$/u;
const dnsName = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u;
const thumbprint = /^(?:urn:ietf:params:oauth:jwk-thumbprint:sha-256:)?[A-Za-z0-9_-]{43}$/u;
const joseAlgorithm = /^(?:ES256K?|ES384|ES512|RS(?:256|384|512)|PS(?:256|384|512)|EdDSA|HS(?:256|384|512)|ML-DSA-(?:44|65|87)|none)$/u;

function jsonObject(segment: string): Record<string, unknown> | undefined {
  if (!compactSegment.test(segment)) return undefined;
  const decoded: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  return decoded && typeof decoded === 'object' && !Array.isArray(decoded)
    ? decoded as Record<string, unknown>
    : undefined;
}

function publicAuthority(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > maximumIdentifierLength) return undefined;
  if (didWeb.test(value) || dnsName.test(value)) return value;
  const url = URL.parse(value);
  return url && ['https:', 'http:'].includes(url.protocol) && dnsName.test(url.hostname)
    && !url.username && !url.password && (value === url.origin || value === `${url.origin}/`)
    ? value
    : undefined;
}

function identifierFingerprint(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= maximumIdentifierLength
    ? createHash('sha256').update(value).digest('base64url')
    : undefined;
}

/** Diagnostic projection only. These values never participate in authorization. */
export function readBearerRejectionContext(authorization: string | undefined) {
  if (!authorization || authorization.length > maximumJwtLength) return undefined;
  const scheme = /^Bearer ([^\s]+)$/iu.exec(authorization);
  if (!scheme) return undefined;
  const segments = scheme[1]!.split('.');
  if (segments.length !== 3) return undefined;

  try {
    const header = jsonObject(segments[0]!);
    const claims = jsonObject(segments[1]!);
    if (!header || !claims) return undefined;
    const iss = publicAuthority(claims.iss);
    const audiences = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).slice(0, 8);
    const aud = audiences.flatMap(value => publicAuthority(value) ?? []);
    const audSha256 = audiences.flatMap(value => publicAuthority(value) ? [] : identifierFingerprint(value) ?? []);
    const alg = typeof header.alg === 'string' && joseAlgorithm.test(header.alg) ? header.alg : undefined;
    const kid = typeof header.kid === 'string' && thumbprint.test(header.kid) ? header.kid : undefined;
    return {
      source: 'unverified' as const,
      iss,
      issSha256: iss ? undefined : identifierFingerprint(claims.iss),
      aud: aud.length ? aud : undefined,
      audSha256: audSha256.length ? audSha256 : undefined,
      alg,
      kid,
      kidSha256: kid ? undefined : identifierFingerprint(header.kid),
    };
  } catch {
    return undefined;
  }
}
