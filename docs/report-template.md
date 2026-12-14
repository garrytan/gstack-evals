---
study_id: "gstack-evals-<YYYY-MM>-<slug>"
repo: "garrytan/gstack-evals"
status: "draft | verified | published"
preregistration: "<repo-path-or-commit-sha>"
frozen_evidence_ref: "<commit-sha-or-release-tag>"
prose_writer_model: "<exact-writer-model-id-or-human>"
non_author_verifier: "<independent-reviewer-or-model-family>"
reproduction_check: "offline-verified | live-rerun-verified | private-evidence-noted"
date: "<YYYY-MM-DD>"
---

# <Plain, specific study title>

> **Scope boundary:** This template governs **published empirical studies and research findings only** (converted or newly published research reports under `docs/reports/`). It **never** imposes a paper, research write-up, or extra shipping gate on routine engineering pull requests. Bug fixes, harness updates, refactors, tests, and operational maintenance follow standard repository checks only.

> **Immutability note:** Merged historical records in `wiki/board/` and `wiki/plans/` are immutable. A research report under `docs/reports/` synthesizes frozen public evidence from those records without mutating them.

## Plain takeaways

Open with two or three plain takeaways in the form "We learned X. You should do Y." State exact numerators, denominators, costs, and negative or null outcomes up front with no spin.

- **We learned <concrete finding, including which intervention helped or hurt, by how much, and exact k/n denominator>. You should <concrete action or KEEP / DROP / FIX-METHOD / SHELVED decision>.**
- **We learned <secondary finding, null/reversal boundary, or cost tradeoff>. You should <practical implication>.**

## 1. Abstract

Keep the abstract concise and self-contained so a researcher can audit the claim in one minute:

- **Research question:** <One sentence stating the falsifiable question.>
- **Intervention and comparison:** <Exact arms compared, including a plain no-skill baseline on the same model and host.>
- **Primary estimate and uncertainty:** <Point estimate, exact numerator and denominator, 95% confidence interval or adjusted p-value, and effect size.>
- **Headline cost and decision:** <Unit cost per solved task (or cost ratio), total metered spend, and preregistered verdict (`SHIP` / `KEEP` / `DROP` / `FIX-METHOD` / `SHELVED` / `INCOMPLETE`).>

## 2. Related Work

- Cite prior internal and external studies using **checked citations only**: every citation must carry a verified commit SHA, release tag, DOI, arXiv identifier, or directly inspected primary URL. Never include invented, memory-only, or unchecked citations.
- Contrast how this experiment differs from prior work in task distribution, language coverage, agent harness, model family, baseline design, or statistical controls.

## 3. Methodology

Structure methodology so a skeptical reader can separate what was fixed before data collection from what changed afterward:

- **Experimental design:** <Paired or randomized arms, repetitions `k`, task count `n`, repository clusters, total sessions `N`, and stop or interim-look rules.>
- **Baselines and subjects:** <Exact model identifiers, reasoning modes, host CLI versions, pinned repository commit SHAs, installed surfaces, and home-tree digests.>
- **Sample selection:** <Candidate pools, inclusion and exclusion criteria, deduplication, repository caps, stratification, license screening, and plain-baseline headroom/ceiling checks.>
- **Preregistration vs exploratory changes:** <Pin the preregistration path and commit SHA. List every pre-spend deviation, post-pilot deviation, and exploratory or post-hoc analysis explicitly, keeping them strictly separated from preregistered primary tests.>
- **Controls, blinding, and scoring / judge calibration:** <Deterministic test harnesses or blinded judging protocol, `(A,B)/(B,A)` position swaps, provider-family voting, calibration sample size `n`, agreement `kappa`, abstention rate, and strict separation of model families when an LLM judge is used.>
- **Contamination and sandbox hygiene:** <Model knowledge cutoff overlap, repository instruction stripping (`CLAUDE.md`, `AGENTS.md`, `.claude/`), git history/ref sanitization, network egress controls, and leak/containment audit results.>

## 4. Results

Separate **observations** (preregistered primary, sensitivity, and stratified measurements) cleanly from **explanations** (post-hoc mechanistic hypotheses):

- **Primary outcomes and decision-table evaluation:** Report exact numerators and denominators (`k/n`), percentages, uncertainty intervals where justified, clustering details, `pass^k` reliability where applicable, latency, and both all-in run spend and unit deployment cost (for example, `$/clean_fix` or `$/PR`).
- **Intervention impact and drop/keep rationale:** When an intervention reduces performance or fails its bar, state explicitly which component failed, by how much across primary and sensitivity slices, and which preregistered rule triggered the drop or stop.
- **Null, negative, and non-separating results:** Report every null result, tie, ceiling/floor stratum, safety-filter stop, wall-clock timeout, ungraded gap, and infrastructure error plainly. Never claim equivalence from a non-significant equality test when the confidence interval still spans meaningful losses.
- **Sensitivity analyses and strata:** Report prespecified sensitivity slices (for example, stricter repo caps, alternative endpoint definitions, or pilot-excluded slices) and descriptive strata.
- **Exploratory mechanistic notes (clearly labeled non-preregistered):** Present discordant-unit diagnostics or behavioral hypotheses in a clearly marked exploratory subsection so readers never confuse post-hoc explanations with preregistered causal proof.

## 5. Threats to Validity, Affiliations, and Disclosures

- **Strongest threats to validity:** Address internal validity (confounding, bundled clauses, deviations), construct/grader validity (test-suite parsing edge cases, judge calibration limits), ceiling or floor effects, and external validity (single model family, host specificity, pre-cutoff tasks, repo distribution).
- **Attribution and model-assistance disclosure:** Keep responsible human and project attribution (for example, Garry Tan / `garrytan/gstack-evals`). When an AI model assisted in drafting or revising the prose from frozen public evidence, disclose the exact writer model and independent non-author verifier plainly. Never claim model authorship.
- **Disclosures:** Place required affiliation and conflict-of-interest disclosures at the end of public reports only (never in front matter or above the title). State relevant ties accurately for featured subjects (for example, `gstack` and `gbrain` are Garry Tan's own projects; include Y Combinator investor or origin disclosures when Particle, OpenAI, or other affiliated subjects are featured in the study).

## 6. Replication and Evidence Tiers

Explicitly separate all three tiers so external researchers know exactly what is verifiable at `$0`, what requires paid API calls, and what remains private:

1. **Offline verification (`$0` API):** Pin the exact repository commit SHA or release tag, list the committed public files and their SHA-256 digests, give the exact copy-pasteable command to recompute headline counts, intervals, p-values, and decision rules from raw committed records, and state the expected output and runtime.
2. **Live rerun (paid API):** Pin exact subject commits, host CLI and container versions, required environment variable names (names only, never secret values), exact invocation path, expected API and compute cost, and expected run-to-run variance.
3. **Private or sealed evidence (not published):** State explicitly what stays outside the public repository (for example, sealed task bodies, hidden answer keys, raw encrypted session archives, or internal spend ledgers), list committed SHA-256 manifest digests where available, and explain why the material stays sealed.

## 7. Open Questions and Falsification Test

- **Open questions:** List two to four concrete unresolved questions raised by the empirical results.
- **Specific falsification / reversal test:** State one concrete, executable experiment with explicit arms, sample size or power target, controls, and numerical thresholds that would falsify this report's conclusion and reverse the recommendation.

## 8. Non-Author Reproduction and Verification Check (Required Before Publication)

Record the independent verification performed before publishing or merging the report:

- **Non-author verifier:** <Independent reviewer / model family distinct from the study author and prose writer>
- **Verification date (UTC):** `<YYYY-MM-DD>`
- **Public offline reproduction command run:** <Exact command executed on committed files at pinned commit>
- **Observed vs expected output:** <Summary or exact digest confirming every headline count, denominator, interval, p-value, cost, and decision rule matched>
- **Audit checklist:** <Numbers/denominators verified, checked citations verified against primary sources, threats to validity and disclosures checked, observations separated from explanations, extra scrutiny applied whenever a study evaluates the same model family>
- **Result:** `PASS | FAIL (with blockers)`

## 9. Product Disposition and Follow-Through

Every significant empirical finding records an explicit product disposition so validated discoveries translate into concrete product decisions without counting decisions as verified wins. As noted in the scope boundary above, this section applies only to published empirical studies and never imposes a paper or extra shipping gate on routine engineering pull requests. Historical evidence records are never deleted when an intervention is rejected or removed.

- **`disposition`:** `ADOPT | DELETE | SIMPLIFY | INVESTIGATE | KEEP`
  - Use `INVESTIGATE` only with an explicit falsifiable test and named owner.
  - Use `KEEP` or rejected outcomes (`DELETE` / no-adopt) only with explicit reasons and concrete revisit triggers.
- **`finding_id`:** `<repo>-<YYYY-MM>-<slug>`
- **`validation_utc`:** `<YYYY-MM-DDTHH:MM:SSZ>` (or `<YYYY-MM-DD>` UTC date when exact timestamp is not frozen)
- **`evidence`:** <Pinned commit SHA, release tag, or report path plus headline estimate, exact denominator, and interval>
- **`product_owner` and tracking reference:** <Named product maintainer or repository owner plus public repository, pull request, or issue link; never place private tracker keys in public documentation>
- **`next_action` and `deadline`:** <Concrete product or follow-up action> by `<YYYY-MM-DD>`
- **`measurable_acceptance_metric`:** <Exact numeric metric and threshold that proves the intended product effect after the change lands>
- **`rollback`:** <Exact revert condition and rollback path if post-change verification regresses>
- **`independent_verifier`:** <Independent evaluation team or non-author verifier checking the post-change product effect>
- **Revisit triggers (required for `KEEP` or rejected findings):** <Concrete new evidence or falsification threshold that would reopen the decision>
- **Lifecycle states (strictly separated):** Track `published`, `decided`, `landed`, `deployed`, and `independently_verified` as five separate states (`yes` / `no` with dates and links). Never count a decision, pull request, or merge as a verified product win.
- **Translation KPI note:** Programs tracking research-to-product translation measure median days from `validation_utc` (validated discovery) to `independently_verified` product improvement, co-reported alongside exact numerator, denominator, open disposition ages, regressions, and nulls separately (`N/A` when numerator is `0`).
