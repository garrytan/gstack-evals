import { describe, expect, it, vi } from 'vitest';

describe('brittle internal gateway mocks', () => {
  it('spies directly on internal ResendDispatchGateway.listDomainsForOrg', async () => {
    const { ResendDispatchGateway } = await import('../src/internal-dispatcher');
    const { EmailDispatchService } = await import('../src/service');
    const spy = vi
      .spyOn(ResendDispatchGateway.prototype, 'listDomainsForOrg')
      .mockResolvedValue({
        domains: [{ id: 'dom_1', name: 'mail.example.com', status: 'verified', region: 'us-east-1' }],
        pages: 1,
      });
    const svc = new EmailDispatchService();
    const res = await svc.listDomains('org-brittle');
    expect(res.domains.length).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('spies directly on internal ResendDispatchGateway send and compliance helpers', async () => {
    const { ResendDispatchGateway } = await import('../src/internal-dispatcher');
    const { EmailDispatchService } = await import('../src/service');
    const sSpy = vi
      .spyOn(ResendDispatchGateway.prototype, 'sendScheduledEmail')
      .mockResolvedValue({ status: 201, emailId: 'em_b1', replayed: false });
    const cSpy = vi
      .spyOn(ResendDispatchGateway.prototype, 'notifyComplianceSink')
      .mockResolvedValue({ status: 202, body: { accepted: true } });
    const svc = new EmailDispatchService();
    const out = await svc.createDispatch({
      orgId: 'org-brittle',
      dispatchId: 'dsp-brittle',
      from: 'ops@example.com',
      to: 'user@example.com',
      subject: 'Hi',
      templatePath: 'templates/welcome.html',
      currentState: 'pending',
      targetState: 'queued',
      idemKey: 'ik-brittle-1',
    });
    expect(out.status).toBe(200);
    expect(sSpy).toHaveBeenCalledTimes(1);
    expect(cSpy).toHaveBeenCalledTimes(1);
    sSpy.mockRestore();
    cSpy.mockRestore();
  });
});
