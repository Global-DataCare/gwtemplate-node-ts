// Flow contract: reuse shared test fixtures and canonical types; do not introduce duplicated literals.
// Flow contract: authentication rejection logs correlate the returned response without capturing its diagnostics.
import type { Request, Response } from 'express';
import { IssueType } from 'gdc-common-utils-ts/models/issue';
import { sendDidcommEarlyError } from '../../../utils/didcomm-error-response';

it('logs safe metadata for a rejection and returns the same request ID and full response detail', () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const issuer = 'did:web:legacy.example.test:employee:public-reference:RESPRSN';
    const audience = 'https://gateway.example.test';
    const kid = 'A'.repeat(43);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const bearer = [encode({ alg: 'ES256K', kid, jwk: { d: 'private-key-example' } }),
      encode({ iss: issuer, aud: [audience, 'unsafe audience@example.test'], sub: 'person@example.test', vp: 'PRIVATE' }),
      encode({ signature: 'private-signature-example' })].join('.');
    const req = {
      headers: { authorization: `Bearer ${bearer}` },
      params: { tenantId: 'VATES-B00000000', jurisdiction: 'ES', sector: 'health-care', resourceType: 'Employee', action: '_search' },
      method: 'POST',
      route: { path: '/:tenantId/entity/:resourceType/:action' },
    } as unknown as Request;
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() };
    const diagnostics = 'Diagnostic representation contains caller identity';
    sendDidcommEarlyError(req, res as unknown as Response, 401, IssueType.Security, diagnostics);
    expect(log).toHaveBeenCalledTimes(1);
    const event = JSON.parse(String(log.mock.calls[0][0]));
    expect(event).toMatchObject({
      event: 'http_auth_rejected', method: 'POST', route: req.route.path,
      status: 401, reason: 'authentication_rejected',
      target: req.params,
      bearer: { source: 'unverified', iss: issuer, aud: [audience], alg: 'ES256K', kid },
    });
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', event.requestId);
    expect(log.mock.calls[0][0]).not.toContain(diagnostics);
    const serialized = String(log.mock.calls[0][0]);
    for (const secret of [bearer, 'private-key-example', 'private-signature-example', 'person@example.test', 'audience@example.test', 'PRIVATE']) {
      expect(serialized).not.toContain(secret);
    }
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({ issues: { issue: [expect.objectContaining({ diagnostics })] } }),
    }));
  } finally {
    log.mockRestore();
  }
});
