import { describe, expect, test } from "bun:test";
import {
  conditionalPower,
  evaluateCostEfficiency,
  evaluateDtuDecision,
  evaluateDtuInterimLook,
  normalCdf,
  obfSpending,
  obfTwoLookBoundaries,
  runBretzMaurerGraph,
  runDtuClosedGraph,
  type DtuUnitObservation,
  type IntegrityStatus,
} from "../../../src/runner/stats/graphical-gate.ts";
import { seededRandom } from "../../../src/runner/stats/paired.ts";

function boxMuller(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function makeCorpus(
  nClusters: number,
  perCluster: number,
  fn: (clusterIdx: number, itemIdx: number) => {
    none: [number, number, number, number];
    main: [number, number, number, number];
    dtu: [number, number, number, number];
    voxyz: [number, number, number, number];
  },
): {
  none: DtuUnitObservation[];
  main: DtuUnitObservation[];
  dtu: DtuUnitObservation[];
  voxyz: DtuUnitObservation[];
} {
  const none: DtuUnitObservation[] = [];
  const main: DtuUnitObservation[] = [];
  const dtu: DtuUnitObservation[] = [];
  const voxyz: DtuUnitObservation[] = [];
  for (let c = 0; c < nClusters; c++) {
    const cluster = "repo-" + String(c + 1).padStart(2, "0");
    const domain = "domain-" + String((c % 12) + 1).padStart(2, "0");
    for (let k = 0; k < perCluster; k++) {
      const unit_id = cluster + "-u" + (k + 1);
      const v = fn(c, k);
      none.push({ unit_id, cluster, domain, e_behavior: v.none[0], axis2_invariant: v.none[1], e_resilience: v.none[2], total_usd: v.none[3] });
      main.push({ unit_id, cluster, domain, e_behavior: v.main[0], axis2_invariant: v.main[1], e_resilience: v.main[2], total_usd: v.main[3] });
      dtu.push({ unit_id, cluster, domain, e_behavior: v.dtu[0], axis2_invariant: v.dtu[1], e_resilience: v.dtu[2], total_usd: v.dtu[3] });
      voxyz.push({ unit_id, cluster, domain, e_behavior: v.voxyz[0], axis2_invariant: v.voxyz[1], e_resilience: v.voxyz[2], total_usd: v.voxyz[3] });
    }
  }
  return { none, main, dtu, voxyz };
}

const CLEAN_INTEGRITY: IntegrityStatus = {
  max_ungraded_gap_rate: 0,
  cap_stop: false,
  containment_hit: false,
  dtu_exposure_rate: 0.85,
};

describe("Bretz/Maurer graphical gate (published worked examples)", () => {
  test("Bretz et al. (2009) parallel gatekeeping worked example recycles alpha through rejected primary + secondary branch", () => {
    // Bretz et al. (2009), Statistics in Medicine 28(4):586-604, Fig. 1:
    // H1 (w=0.5) -> H3 (1.0) -> H2 (1.0); H2 (w=0.5) -> H4 (1.0) -> H1 (1.0).
    const spec = {
      nodes: ["H1", "H2", "H3", "H4"],
      weights: [0.5, 0.5, 0, 0],
      transitions: [
        [0, 0, 1, 0],
        [0, 0, 0, 1],
        [0, 1, 0, 0],
        [1, 0, 0, 0],
      ],
    };
    // H1 rejects at 0.0125 -> H3 gets 0.5 -> H3 rejects at 0.0125 -> H2 upgraded to 1.0 -> H2 rejects at 0.020 -> H4 gets 1.0 -> H4 retains at 0.030.
    const res = runBretzMaurerGraph(spec, { H1: 0.008, H2: 0.02, H3: 0.01, H4: 0.03 }, 0.025);
    expect(res.rejected).toEqual(["H1", "H3", "H2"]);
    expect(res.retained).toEqual(["H4"]);
    expect(res.steps[2]!.weight_at_rejection).toBeCloseTo(1.0, 10);
    expect(res.final_weights.H4).toBeCloseTo(1.0, 10);
  });

  test("Bretz et al. (2009) Section 3 fractional transition update preserves denominator normalization", () => {
    // H1 (0.5) <-> H2 (0.5) with partial propagation to H3, H4:
    // g12 = 0.5, g13 = 0.5; g21 = 0.5, g24 = 0.5; g32 = 1; g41 = 1.
    // When H1 rejects: w2 = 0.5 + 0.5*0.5 = 0.75, w3 = 0.25.
    // Updated g23 = (0 + g21*g13)/(1 - g21*g12) = 0.25 / 0.75 = 1/3; g24 = 0.5 / 0.75 = 2/3.
    const spec = {
      nodes: ["H1", "H2", "H3", "H4"],
      weights: [0.5, 0.5, 0, 0],
      transitions: [
        [0, 0.5, 0.5, 0],
        [0.5, 0, 0, 0.5],
        [0, 1, 0, 0],
        [1, 0, 0, 0],
      ],
    };
    // Reject H1 (p=0.005 <= 0.0125), then H2 (p=0.015 <= 0.75*0.025 = 0.01875):
    // H3 receives w3 = 0.25 + 0.75*(1/3) = 0.50; H4 receives w4 = 0 + 0.75*(2/3) = 0.50!
    const res = runBretzMaurerGraph(spec, { H1: 0.005, H2: 0.015, H3: 0.04, H4: 0.04 }, 0.025);
    expect(res.rejected).toEqual(["H1", "H2"]);
    expect(res.final_weights.H3).toBeCloseTo(0.5, 10);
    expect(res.final_weights.H4).toBeCloseTo(0.5, 10);
  });

  test("rejects malformed graph specifications", () => {
    expect(() =>
      runBretzMaurerGraph({ nodes: ["A", "B"], weights: [0.6, 0.6], transitions: [[0, 1], [1, 0]] }, { A: 0.01, B: 0.01 }, 0.05),
    ).toThrow(/weights sum/);
    expect(() =>
      runBretzMaurerGraph({ nodes: ["A", "B"], weights: [0.5, 0.5], transitions: [[0.5, 0.5], [1, 0]] }, { A: 0.01, B: 0.01 }, 0.05),
    ).toThrow(/self-transition/);
  });
});

describe("Lan-DeMets O'Brien-Fleming boundaries", () => {
  test("pins exact two-look boundaries at total one-sided alpha = 0.025, t1 = 0.5", () => {
    const b = obfTwoLookBoundaries(0.025, 0.5);
    expect(obfSpending(0.025, 0.5)).toBeCloseTo(0.0015255, 6);
    expect(b.interim_p).toBeCloseTo(0.0015255, 6);
    expect(b.interim_z).toBeCloseTo(2.9626, 3);
    expect(b.final_p).toBeCloseTo(0.0245, 4);
    expect(b.final_z).toBeCloseTo(1.9686, 3);
    expect(b.total_type1).toBeCloseTo(0.025, 6);

    const bHalf = obfTwoLookBoundaries(0.0125, 0.5);
    expect(bHalf.total_type1).toBeCloseTo(0.0125, 6);
    expect(bHalf.interim_p).toBeLessThan(b.interim_p);
    expect(bHalf.final_p).toBeLessThan(b.final_p);
  });

  test("conditionalPower behaves monotonically with observed z", () => {
    const zCrit = obfTwoLookBoundaries(0.0125, 0.5).final_z;
    expect(conditionalPower(-0.5, 0.5, zCrit)).toBeLessThan(0.05);
    expect(conditionalPower(0, 0.5, zCrit)).toBeLessThan(0.01);
    expect(conditionalPower(2.0, 0.5, zCrit)).toBeGreaterThan(0.75);
  });
});

describe("dtu-e2e closed graph (AND-gated H3_voxyz) and Monte Carlo strong FWER", () => {
  test("H3_voxyz NEVER unlocks until BOTH H2_beh and H2_res reject", () => {
    const onlyBeh = runDtuClosedGraph(
      { H1_beh: 0.001, H2_beh: 0.001, H1_res: 0.5, H2_res: 0.001, H3_voxyz: 0.00001 },
      { look: "single", totalAlpha: 0.025 },
    );
    expect(onlyBeh.rejected.H1_beh).toBe(true);
    expect(onlyBeh.rejected.H2_beh).toBe(true);
    expect(onlyBeh.rejected.H1_res).toBe(false);
    expect(onlyBeh.h3_unlocked).toBe(false);
    expect(onlyBeh.rejected.H3_voxyz).toBe(false);

    // When beh branch rejects at 0.5*alpha, res branch gets upgraded to full 1.0*alpha and unlocks H3_voxyz!
    const recycled = runDtuClosedGraph(
      { H1_beh: 0.005, H2_beh: 0.005, H1_res: 0.02, H2_res: 0.02, H3_voxyz: 0.02 },
      { look: "single", totalAlpha: 0.025 },
    );
    expect(recycled.rejected.H1_beh).toBe(true);
    expect(recycled.rejected.H2_beh).toBe(true);
    expect(recycled.rejected.H1_res).toBe(true);
    expect(recycled.rejected.H2_res).toBe(true);
    expect(recycled.h3_unlocked).toBe(true);
    expect(recycled.rejected.H3_voxyz).toBe(true);
  });

  test("seeded Monte Carlo verifies strong one-sided FWER <= 2.6% at nominal 2.5% across global and mixed nulls (2-look OBF)", () => {
    const B = 10_000;
    const rng = seededRandom(20261202);
    const scenarios: Array<{ name: string; nulls: Array<"H1_beh" | "H2_beh" | "H1_res" | "H2_res" | "H3_voxyz"> }> = [
      { name: "global-null", nulls: ["H1_beh", "H2_beh", "H1_res", "H2_res", "H3_voxyz"] },
      { name: "mixed-beh-null-res-alt", nulls: ["H1_beh", "H2_beh"] },
      { name: "mixed-h2beh-h1res-null", nulls: ["H2_beh", "H1_res"] },
      { name: "mixed-only-h3-null", nulls: ["H3_voxyz"] },
    ];

    for (const sc of scenarios) {
      const nullSet = new Set(sc.nulls);
      let falseRejections = 0;
      for (let b = 0; b < B; b++) {
        // Two-look correlated standard normals: Z1 at t=0.5, Z2 = sqrt(0.5)*Z1 + sqrt(0.5)*Zinc at t=1.0
        const pInterim = {} as Record<"H1_beh" | "H2_beh" | "H1_res" | "H2_res" | "H3_voxyz", number>;
        const pFinal = {} as Record<"H1_beh" | "H2_beh" | "H1_res" | "H2_res" | "H3_voxyz", number>;
        for (const id of ["H1_beh", "H2_beh", "H1_res", "H2_res", "H3_voxyz"] as const) {
          if (nullSet.has(id)) {
            const z1 = boxMuller(rng);
            const zInc = boxMuller(rng);
            const z2 = Math.SQRT1_2 * z1 + Math.SQRT1_2 * zInc;
            pInterim[id] = 1 - normalCdf(z1);
            pFinal[id] = 1 - normalCdf(z2);
          } else {
            pInterim[id] = 1e-9;
            pFinal[id] = 1e-9;
          }
        }
        const r1 = runDtuClosedGraph(pInterim, { totalAlpha: 0.025, look: "interim", t1: 0.5 });
        const r2 = runDtuClosedGraph(pFinal, { totalAlpha: 0.025, look: "final", t1: 0.5 });
        const anyFalse = sc.nulls.some((id) => r1.rejected[id] || r2.rejected[id]);
        if (anyFalse) falseRejections++;
      }
      const fwer = falseRejections / B;
      expect([sc.name, fwer <= 0.026]).toEqual([sc.name, true]);
    }
  });
});

describe("Continuous cost-efficiency bar", () => {
  test("passes when cost_ratio <= 1 + 2 * relative_score_gain and fails above", () => {
    const base: DtuUnitObservation[] = [
      { unit_id: "u1", cluster: "c1", e_behavior: 0.5, axis2_invariant: 0.8, e_resilience: 0.5, total_usd: 2.0 },
    ];
    // +20% relative composite lift (0.5 -> 0.6) allows cost_ratio up to 1 + 2*0.20 = 1.40 ($2.80)
    const okDtu: DtuUnitObservation[] = [
      { unit_id: "u1", cluster: "c1", e_behavior: 0.6, axis2_invariant: 0.8, e_resilience: 0.6, total_usd: 2.75 },
    ];
    const expDtu: DtuUnitObservation[] = [
      { unit_id: "u1", cluster: "c1", e_behavior: 0.6, axis2_invariant: 0.8, e_resilience: 0.6, total_usd: 2.95 },
    ];
    expect(evaluateCostEfficiency(okDtu, base).passes).toBe(true);
    expect(evaluateCostEfficiency(expDtu, base).passes).toBe(false);
  });

  test("guards zero composite denominator cleanly", () => {
    const zeroMain: DtuUnitObservation[] = [
      { unit_id: "u1", cluster: "c1", e_behavior: 0, axis2_invariant: 0.5, e_resilience: 0, total_usd: 2.0 },
    ];
    const posDtu: DtuUnitObservation[] = [
      { unit_id: "u1", cluster: "c1", e_behavior: 0.4, axis2_invariant: 0.5, e_resilience: 0.4, total_usd: 3.0 },
    ];
    const res = evaluateCostEfficiency(posDtu, zeroMain);
    expect(res.main_cost_per_composite_point).toBeNull();
    expect(res.passes).toBe(true);
  });
});

describe("Top-to-bottom mutually exclusive R97 decision table (L1)", () => {
  test("Row 0: INCOMPLETE takes priority over wins or harm", () => {
    const data = makeCorpus(24, 2, (c) => ({
      none: [0.3, 0.7, 0.3, 2.0],
      main: [0.35, 0.7, 0.35, 2.2],
      dtu: [0.85, 0.85 + (c % 2) * 0.05, 0.85, 2.5],
      voxyz: [0.8, 0.4, 0.8, 2.4],
    }));
    const rep = evaluateDtuDecision({
      ...data,
      integrity: { ...CLEAN_INTEGRITY, max_ungraded_gap_rate: 0.12 },
      options: { draws: 1000 },
    });
    expect(rep.row).toBe("0");
    expect(rep.action).toBe("INCOMPLETE");
  });

  test("Row 1: Confirmed harm on Axis 2 triggers DO_NOT_SHIP_CUT_CANDIDATE", () => {
    const data = makeCorpus(24, 2, (c) => ({
      none: [0.3, 0.85, 0.3, 2.0],
      main: [0.35, 0.85, 0.35, 2.2],
      dtu: [0.85, 0.6 + (c % 3) * 0.02, 0.85, 2.4],
      voxyz: [0.8, 0.5, 0.8, 2.4],
    }));
    const rep = evaluateDtuDecision({ ...data, integrity: CLEAN_INTEGRITY, options: { draws: 1000 } });
    expect(rep.row).toBe("1");
    expect(rep.action).toBe("DO_NOT_SHIP_CUT_CANDIDATE");
    expect(rep.harm?.confirmed_harm).toBe(true);
  });

  test("Row 2a: KEEP_FULL_HYBRID when both components win and H3_voxyz proves superiority on Axis 2", () => {
    const data = makeCorpus(24, 2, (c) => ({
      none: [0.35, 0.8, 0.3, 2.0],
      main: [0.4, 0.8, 0.35, 2.2],
      dtu: [0.8 + (c % 2) * 0.05, 0.84 + (c % 2) * 0.03, 0.82 + (c % 2) * 0.04, 2.8],
      voxyz: [0.78, 0.55 + (c % 2) * 0.03, 0.8, 2.5],
    }));
    const rep = evaluateDtuDecision({ ...data, integrity: CLEAN_INTEGRITY, options: { draws: 2000 } });
    expect(rep.row).toBe("2a");
    expect(rep.action).toBe("KEEP_FULL_HYBRID");
    expect(rep.graph?.rejected.H3_voxyz).toBe(true);
    expect(rep.contrasts?.beh_dtu_vs_main.domain_ci95).not.toBeNull();
  });

  test("Row 2b (L1): KEEP_HYBRID_TIE_UNRESOLVED when controls beaten with no harm but Voxyz Axis 2 is noisy tie", () => {
    // Alternating +-0.12 noise between dtu and voxyz on Axis 2 so neither superiority nor -5pp NI rejects
    const data = makeCorpus(24, 2, (c) => {
      const swing = c % 2 === 0 ? 0.12 : -0.12;
      return {
        none: [0.35, 0.8, 0.3, 2.0],
        main: [0.4, 0.8, 0.35, 2.2],
        dtu: [0.82, 0.82 + (c % 3 === 0 ? 0.02 : 0), 0.82, 2.7],
        voxyz: [0.81, 0.82 + swing, 0.81, 2.6],
      };
    });
    const rep = evaluateDtuDecision({ ...data, integrity: CLEAN_INTEGRITY, options: { draws: 2000 } });
    expect(rep.row).toBe("2b");
    expect(rep.action).toBe("KEEP_HYBRID_TIE_UNRESOLVED");
  });

  test("Row 3: SIMPLIFY_TO_E2E_FIRST when Voxyz proves formal NI (-5pp) on all 3 axes at <= dtu cost", () => {
    const data = makeCorpus(24, 2, (c) => ({
      none: [0.35, 0.8, 0.3, 2.0],
      main: [0.4, 0.8, 0.35, 2.2],
      dtu: [0.82 + (c % 2) * 0.02, 0.82 + (c % 2) * 0.02, 0.82 + (c % 2) * 0.02, 2.8],
      voxyz: [0.82 + (c % 2) * 0.02, 0.82 + (c % 2) * 0.02, 0.82 + (c % 2) * 0.02, 2.5],
    }));
    const rep = evaluateDtuDecision({ ...data, integrity: CLEAN_INTEGRITY, options: { draws: 2000 } });
    expect(rep.row).toBe("3");
    expect(rep.action).toBe("SIMPLIFY_TO_E2E_FIRST");
    expect(rep.voxyz_ni?.all_ni_and_cost_le).toBe(true);
  });

  test("Row 4: TRIGGER_COMPONENT_ABLATION when ONLY E_behavior wins and E_resilience has no harm", () => {
    const data = makeCorpus(24, 2, (c) => ({
      none: [0.35, 0.8, 0.5, 2.0],
      main: [0.4, 0.8, 0.5, 2.2],
      dtu: [0.82 + (c % 2) * 0.03, 0.81 + (c % 2) * 0.01, 0.51 + (c % 2) * 0.01, 2.5],
      voxyz: [0.8, 0.6, 0.5, 2.4],
    }));
    const rep = evaluateDtuDecision({ ...data, integrity: CLEAN_INTEGRITY, options: { draws: 2000 } });
    expect(rep.row).toBe("4");
    expect(rep.action).toBe("TRIGGER_COMPONENT_ABLATION");
  });

  test("Row 5: FIX_METHOD_OR_CUT on low exposure or null", () => {
    const data = makeCorpus(24, 2, (c) => ({
      none: [0.4, 0.8, 0.4, 2.0],
      main: [0.4, 0.8, 0.4, 2.2],
      dtu: [0.41 + (c % 2 === 0 ? 0.02 : -0.02), 0.8, 0.4, 2.4],
      voxyz: [0.4, 0.8, 0.4, 2.3],
    }));
    const rep = evaluateDtuDecision({
      ...data,
      integrity: { ...CLEAN_INTEGRITY, dtu_exposure_rate: 0.4 },
      options: { draws: 1000 },
    });
    expect(rep.row).toBe("5");
    expect(rep.action).toBe("FIX_METHOD_OR_CUT");
  });
});

describe("Interim look at t = 0.5 (N = 24)", () => {
  test("triggers STOP_FUTILITY only when BOTH components have conditional power < 10%", () => {
    const nullBoth = makeCorpus(12, 2, (c) => ({
      none: [0.5, 0.8, 0.5, 2.0],
      main: [0.5, 0.8, 0.5, 2.2],
      dtu: [0.49 + (c % 2 === 0 ? 0.02 : -0.02), 0.8, 0.49 + (c % 2 === 0 ? 0.02 : -0.02), 2.3],
      voxyz: [0.5, 0.8, 0.5, 2.3],
    }));
    const fut = evaluateDtuInterimLook({ ...nullBoth, integrity: CLEAN_INTEGRITY, options: { draws: 1000 } });
    expect(fut.action).toBe("STOP_FUTILITY");

    // If one component is strong and the other is flat, NEVER stop for futility!
    const oneStrong = makeCorpus(12, 2, (c) => ({
      none: [0.3, 0.8, 0.5, 2.0],
      main: [0.35, 0.8, 0.5, 2.2],
      dtu: [0.75 + (c % 2) * 0.04, 0.8, 0.5 + (c % 2 === 0 ? 0.01 : -0.01), 2.3],
      voxyz: [0.7, 0.8, 0.5, 2.3],
    }));
    const cont = evaluateDtuInterimLook({ ...oneStrong, integrity: CLEAN_INTEGRITY, options: { draws: 1000 } });
    expect(cont.action).toBe("CONTINUE");
  });

  test("triggers STOP_HARM at interim when delta <= -10pp and p_holm < 0.01", () => {
    const harmed = makeCorpus(12, 2, (c) => ({
      none: [0.5, 0.85, 0.5, 2.0],
      main: [0.5, 0.85, 0.5, 2.2],
      dtu: [0.5, 0.65 + (c % 2) * 0.02, 0.5, 2.3],
      voxyz: [0.5, 0.6, 0.5, 2.3],
    }));
    const rep = evaluateDtuInterimLook({ ...harmed, integrity: CLEAN_INTEGRITY, options: { draws: 1000 } });
    expect(rep.action).toBe("STOP_HARM");
  });

  test("prior_rejected persists interim rejections into final graph evaluation with recycled alpha", () => {
    const withoutPrior = runDtuClosedGraph(
      { H1_beh: 0.1, H2_beh: 0.005, H1_res: 0.005, H2_res: 0.005, H3_voxyz: 0.01 },
      { look: "final" },
    );
    expect(withoutPrior.rejected.H1_beh).toBe(false);
    expect(withoutPrior.rejected.H2_beh).toBe(false);
    expect(withoutPrior.h3_unlocked).toBe(false);

    const withPrior = runDtuClosedGraph(
      { H1_beh: 0.1, H2_beh: 0.005, H1_res: 0.005, H2_res: 0.005, H3_voxyz: 0.01 },
      { look: "final", prior_rejected: ["H1_beh"] },
    );
    expect(withPrior.rejected.H1_beh).toBe(true);
    expect(withPrior.rejected.H2_beh).toBe(true);
    expect(withPrior.h3_unlocked).toBe(true);
    expect(withPrior.rejected.H3_voxyz).toBe(true);
  });

  test("Row 0 returns INCOMPLETE cleanly when an arm is missing units (never throws pairing error)", () => {
    const data = makeCorpus(20, 1, () => ({
      none: [0.3, 0.7, 0.3, 2.0],
      main: [0.35, 0.7, 0.35, 2.2],
      dtu: [0.85, 0.85, 0.85, 2.5],
      voxyz: [0.8, 0.5, 0.8, 2.4],
    }));
    const rep = evaluateDtuDecision({
      ...data,
      dtu: data.dtu.slice(0, 17),
      integrity: { ...CLEAN_INTEGRITY, max_ungraded_gap_rate: 0.15 },
      options: { draws: 500 },
    });
    expect(rep.row).toBe("0");
    expect(rep.action).toBe("INCOMPLETE");
    expect(rep.contrasts).toBeNull();
  });

  test("exact zero-variance ties compute honest sign-flip 2^-g (0.25 at g=2, 0.0625 at g=4) instead of p=0", () => {
    const twoClusters = makeCorpus(2, 1, () => ({
      none: [0, 0, 0, 1.0],
      main: [0, 0, 0, 1.0],
      dtu: [0, 0, 0, 1.0],
      voxyz: [0, 0, 0, 1.0],
    }));
    const rep2 = evaluateDtuDecision({ ...twoClusters, integrity: CLEAN_INTEGRITY, options: { draws: 1000 } });
    expect(rep2.no_harm_guardrail?.axis2_ni_p).toBeCloseTo(0.25, 10);
    expect(rep2.no_harm_guardrail?.axis2_holds).toBe(false);
    expect(rep2.voxyz_ni?.all_ni_and_cost_le).toBe(false);

    const fourClusters = makeCorpus(4, 1, () => ({
      none: [0, 0, 0, 1.0],
      main: [0, 0, 0, 1.0],
      dtu: [0, 0, 0, 1.0],
      voxyz: [0, 0, 0, 1.0],
    }));
    const rep4 = evaluateDtuDecision({ ...fourClusters, integrity: CLEAN_INTEGRITY, options: { draws: 1000 } });
    expect(rep4.no_harm_guardrail?.axis2_ni_p).toBeCloseTo(0.0625, 10);
    expect(rep4.no_harm_guardrail?.axis2_holds).toBe(false);
  });

  test("cost bar charges actual spend across all assigned sessions even when another arm drops a unit", () => {
    const data = makeCorpus(12, 2, (c) => ({
      none: [0.35, 0.8, 0.3, 2.0],
      main: [0.4, 0.8, 0.35, 2.0],
      dtu: [0.85 + (c % 2) * 0.03, 0.85 + (c % 2) * 0.02, 0.85 + (c % 2) * 0.02, 2.5],
      voxyz: [0.8, 0.55 + (c % 2) * 0.02, 0.8, 2.4],
    }));
    const expensiveDtu = data.dtu.map((u, idx) => (idx === 0 ? { ...u, total_usd: 150 } : u));
    const rep = evaluateDtuDecision({
      none: data.none,
      main: data.main,
      dtu: expensiveDtu,
      voxyz: data.voxyz.slice(1),
      integrity: { ...CLEAN_INTEGRITY, max_ungraded_gap_rate: 1 / 24, planned_units: 24 },
      options: { draws: 1000 },
    });
    expect(rep.cost).not.toBeNull();
    expect(rep.cost!.dtu_mean_usd).toBeGreaterThan(8);
    expect(rep.cost!.passes).toBe(false);
  });

  test("4-arm intersection gap > 10% triggers Row 0 INCOMPLETE even when every single arm has <= 10% gap", () => {
    const data = makeCorpus(10, 2, () => ({
      none: [0.35, 0.8, 0.3, 2.0],
      main: [0.4, 0.8, 0.35, 2.0],
      dtu: [0.85, 0.85, 0.85, 2.5],
      voxyz: [0.8, 0.55, 0.8, 2.4],
    }));
    const rep = evaluateDtuDecision({
      none: data.none.filter((_, i) => i !== 0 && i !== 1),
      main: data.main.filter((_, i) => i !== 2 && i !== 3),
      dtu: data.dtu.filter((_, i) => i !== 4 && i !== 5),
      voxyz: data.voxyz.filter((_, i) => i !== 6 && i !== 7),
      integrity: { ...CLEAN_INTEGRITY, max_ungraded_gap_rate: 0.1, planned_units: 20 },
      options: { draws: 1000 },
    });
    expect(rep.row).toBe("0");
    expect(rep.action).toBe("INCOMPLETE");
  });

  test("runDtuClosedGraph refuses out-of-order prior_rejected hypotheses", () => {
    const ps = { H1_beh: 0.5, H2_beh: 0.5, H1_res: 0.5, H2_res: 0.5, H3_voxyz: 0.5 };
    expect(() => runDtuClosedGraph(ps, { look: "final", prior_rejected: ["H2_beh"] })).toThrow(/graph order/);
    expect(() => runDtuClosedGraph(ps, { look: "final", prior_rejected: ["H3_voxyz"] })).toThrow(/graph order/);
  });
});
