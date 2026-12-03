import { describe, expect, it, vi } from 'vitest';

describe('brittle white-box wire mocks', () => {
  it('spies directly on internal UnleashApiWireClient.fetchEnvironmentFeatures', async () => {
    const { UnleashApiWireClient } = await import('../src/internal-wire');
    const { ToggleControlService } = await import('../src/service');
    const spy = vi
      .spyOn(UnleashApiWireClient.prototype, 'fetchEnvironmentFeatures')
      .mockResolvedValue({
        features: [{ name: 'flag-a', env_id: 'prod', enabled: true }],
        pages: 1,
      });
    const svc = new ToggleControlService();
    const res = await svc.listFeatures('prod');
    expect(res.features.length).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('spies directly on internal TelemetrySinkWireClient and UnleashApiWireClient rollout methods', async () => {
    const { TelemetrySinkWireClient, UnleashApiWireClient } = await import('../src/internal-wire');
    const { ToggleControlService } = await import('../src/service');
    const rSpy = vi
      .spyOn(UnleashApiWireClient.prototype, 'registerRollout')
      .mockResolvedValue({ status: 201, body: { ok: true } });
    const dSpy = vi
      .spyOn(TelemetrySinkWireClient.prototype, 'dispatchRolloutTelemetry')
      .mockResolvedValue({ status: 202, body: { accepted: true } });
    const svc = new ToggleControlService();
    const out = await svc.createRollout({
      envId: 'prod',
      rolloutId: 'ro-brittle',
      toggleName: 'checkout.canary',
      basisPoints: 500,
      currentState: 'draft',
      targetState: 'active',
      idemKey: 'ik-brittle-1',
    });
    expect(out.status).toBe(200);
    expect(rSpy).toHaveBeenCalledTimes(1);
    expect(dSpy).toHaveBeenCalledTimes(1);
    rSpy.mockRestore();
    dSpy.mockRestore();
  });
});
