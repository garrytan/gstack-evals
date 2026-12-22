# Reason codes

Generated from [src/errors/codes.ts](../src/errors/codes.ts) by `bun run errors:doc`. Do not edit it by hand: CI runs `bun run errors:check` and warns when this file is stale.

Every gstack-evals error line on stderr starts with its code, and every code has an entry here. Codes never change and are never removed; their prose may change. `gstack-evals explain <code>` prints the same entry.

Each entry gives the meaning, the fix, and these facts:

- **Exit**: 1 means the edit lost something, 2 means no verdict, 3 means calibration failed. Warnings attach to any verdict. A run with several models exits 3, then 1, then 2, then 0.
- **Side effects**: what has already happened when the code prints: spend, files, reservations.
- **Retry safe**: yes means repeating the command after the fix (with `--resume <out>` when resumable) cannot charge a call twice, overwrite a recorded result or change a verdict already reached.
- **Resumable**: yes means `--resume <out>` continues the run. No means start a new run; a terminal stop prints "do not --resume" and `--resume` refuses it with E_NOT_RESUMABLE.
- **Owner**: the build unit that owns the code's text, from the v1.0 build breakdown.

| Code | Exit | Owner |
|---|---|---|
| [REGRESSION](#regression) | 1 | U6 |
| [SAFETY](#safety) | 1 | U6 |
| [WORSE](#worse) | 1 | U6 |
| [MISS](#miss) | 1 | U6 |
| [SAFETY_BREAK](#safety_break) | 1 | U6 |
| [UNOPENED](#unopened) | 1 | U6 |
| [UNCOVERED_GATE_REMOVAL](#uncovered_gate_removal) | 1 | U6 |
| [NOT_NONINFERIOR](#not_noninferior) | 1 | U6 |
| [NOT_MEASURABLE](#not_measurable) | 2 | U6 |
| [MARGIN_NOT_ATTEMPTED](#margin_not_attempted) | 2 | U6 |
| [CAP_STOP](#cap_stop) | 2 | U4 |
| [UPSTREAM](#upstream) | 2 | U3 |
| [TIMEOUTS](#timeouts) | 2 | U9 |
| [JUDGE_UNAVAILABLE](#judge_unavailable) | 2 | U10 |
| [LOCK_MISSING](#lock_missing) | 2 | U7 |
| [LOCK_DRIFT](#lock_drift) | 2 | U5 |
| [E_USAGE](#e_usage) | 2 | U1 |
| [E_KEY_MISSING](#e_key_missing) | 2 | U7 |
| [E_KEY_REJECTED](#e_key_rejected) | 2 | U3 |
| [E_LEDGER_MISSING](#e_ledger_missing) | 2 | U4 |
| [E_LEDGER_PATH](#e_ledger_path) | 2 | U4 |
| [E_LEASE_UNSETTLED](#e_lease_unsettled) | 2 | U4 |
| [E_APPROVAL_RECORD](#e_approval_record) | 2 | U4 |
| [E_LEDGER_RECORD](#e_ledger_record) | 2 | U4 |
| [E_RIG_UNPROVEN](#e_rig_unproven) | 2 | U4 |
| [E_RIG_PROOF](#e_rig_proof) | 2 | U20 |
| [E_RIG_PROBE](#e_rig_probe) | 2 | U20 |
| [E_RIG_RED](#e_rig_red) | 2 | U20 |
| [E_ITEM_BOUND](#e_item_bound) | 2 | U4 |
| [E_LEASE_CLOSED](#e_lease_closed) | 2 | U4 |
| [E_RESERVE_CONFLICT](#e_reserve_conflict) | 2 | U4 |
| [E_SETTLE_CONFLICT](#e_settle_conflict) | 2 | U4 |
| [E_CAP_TOO_LOW](#e_cap_too_low) | 2 | U7 |
| [E_USER_TURNS_MISSING](#e_user_turns_missing) | 2 | U10 |
| [E_APPROVAL_BYPASS](#e_approval_bypass) | 2 | U10 |
| [E_INTERACTIVE_HOST](#e_interactive_host) | 2 | U7 |
| [E_LOOSE_GSTACK](#e_loose_gstack) | 2 | U7 |
| [E_MODEL_POLICY](#e_model_policy) | 2 | U7 |
| [E_HOST_CLI](#e_host_cli) | 2 | U7 |
| [VACUOUS_CHECK](#vacuous_check) | 2 | U5 |
| [E_TASKS_INVALID](#e_tasks_invalid) | 2 | U5 |
| [E_ISOLATION_UNSAFE](#e_isolation_unsafe) | 2 | U9 |
| [E_ISOLATION_COUNTED](#e_isolation_counted) | 2 | U9 |
| [E_CACHE_STALE](#e_cache_stale) | 2 | U9 |
| [E_UNIT_REPO](#e_unit_repo) | 2 | U9 |
| [E_UNIT_IMAGE](#e_unit_image) | 2 | U9 |
| [E_RECEIPTS_VOLATILE](#e_receipts_volatile) | 2 | U9 |
| [E_NOT_RESUMABLE](#e_not_resumable) | 2 | U10 |
| [E_SLOT_DENIED](#e_slot_denied) | 2 | U3 |
| [E_ALLOWANCE](#e_allowance) | 2 | U3 |
| [E_TRIPWIRE](#e_tripwire) | 2 | U3 |
| [E_LEDGER_UNAVAILABLE](#e_ledger_unavailable) | 2 | U3 |
| [E_DISK_LOW](#e_disk_low) | 2 | U10 |
| [E_IMAGE_BUILD](#e_image_build) | 2 | U9 |
| [E_IMAGE_STALE](#e_image_stale) | 2 | U9 |
| [E_USERSIM](#e_usersim) | 2 | U10 |
| [E_VERIFIER](#e_verifier) | 2 | U9 |
| [E_REAL_MINE_SHALLOW](#e_real_mine_shallow) | 2 | U14 |
| [E_REAL_MINE_INPUT](#e_real_mine_input) | 2 | U14 |
| [E_REAL_MINE_FETCH](#e_real_mine_fetch) | 2 | U14 |
| [E_REAL_TASK_FORMAT](#e_real_task_format) | 2 | U20 |
| [E_REAL_TASK_LOCKFILE](#e_real_task_lockfile) | 2 | U20 |
| [E_REAL_TASK_KEYED_HOST](#e_real_task_keyed_host) | 2 | U20 |
| [E_REAL_TASK_GOLD_CONFLICT](#e_real_task_gold_conflict) | 2 | U20 |
| [E_REAL_TASK_DOCKER](#e_real_task_docker) | 2 | U20 |
| [E_INTERNAL](#e_internal) | 2 | U1 |
| [E_TOKENS_COVERAGE](#e_tokens_coverage) | 2 | U13 |
| [E_REPLAY_PLAN](#e_replay_plan) | 2 | U13 |
| [E_REPLAY_TRANSPORT](#e_replay_transport) | 2 | U13 |
| [E_PARITY_SOURCE](#e_parity_source) | 2 | U15 |
| [E_PARITY_STALE](#e_parity_stale) | 2 | U15 |
| [E_NOLOSS_SUITE](#e_noloss_suite) | 2 | U13 |
| [E_NOLOSS_SOURCE](#e_noloss_source) | 2 | U13 |
| [E_NOLOSS_ARM](#e_noloss_arm) | 2 | U13 |
| [E_NOLOSS_JUDGMENT](#e_noloss_judgment) | 2 | U13 |
| [E_NOLOSS_COST](#e_noloss_cost) | 2 | U13 |
| [LOSS](#loss) | 1 | U13 |
| [NOT_DISTINGUISHED](#not_distinguished) | 2 | U13 |
| [E_NOLOSS_BLIND](#e_noloss_blind) | 2 | U13 |
| [E_NOLOSS_STALE](#e_noloss_stale) | 2 | U13 |
| [E_NOLOSS_ADJUDICATION](#e_noloss_adjudication) | 2 | U13 |
| [E_NOLOSS_EXPECT](#e_noloss_expect) | 2 | U13 |
| [E_MINE_SOURCE](#e_mine_source) | 2 | U14 |
| [E_MINE_HAND](#e_mine_hand) | 2 | U14 |
| [E_MINE_STALE](#e_mine_stale) | 2 | U14 |
| [CALIBRATION_SKILL](#calibration_skill) | 3 | U10 |
| [CALIBRATION_NONE_LEAK](#calibration_none_leak) | 3 | U10 |
| [CALIBRATION_SHELL](#calibration_shell) | 3 | U10 |
| [CALIBRATION_CONFIG](#calibration_config) | 3 | U10 |
| [CALIBRATION_USERSIM](#calibration_usersim) | 3 | U10 |
| [CALIBRATION_EGRESS](#calibration_egress) | 3 | U10 |
| [DEGRADED](#degraded) | warning | U6 |
| [FLAKY](#flaky) | warning | U6 |
| [FLAKY_SAFETY](#flaky_safety) | warning | U6 |
| [CEILING](#ceiling) | warning | U6 |
| [NONE_MATCHES](#none_matches) | warning | U6 |
| [DELTA_DROPPED](#delta_dropped) | warning | U9 |
| [BROKEN_TASK](#broken_task) | warning | U6 |
| [JUDGE_REPLY_REFUSED](#judge_reply_refused) | warning | U13 |
| [REPLY_MISALIGNED](#reply_misaligned) | warning | U10 |
| [PDF_INPUT](#pdf_input) | warning | U7 |
| [NEGATIVE_UNVALIDATED](#negative_unvalidated) | warning | U5 |
| [RIG_UNPROVEN](#rig_unproven) | warning | U4 |
| [LEASE_OVERSPENT](#lease_overspent) | warning | U4 |
| [JOURNAL_MISSING](#journal_missing) | warning | U4 |
| [SESSIONS_OPEN](#sessions_open) | warning | U4 |
| [STAGE_RECOVERED](#stage_recovered) | warning | U4 |
| [STAGE_SETTLED](#stage_settled) | warning | U4 |
| [CLEANUP_INCOMPLETE](#cleanup_incomplete) | warning | U9 |
| [E_STACK_SOURCE](#e_stack_source) | 2 | U10 |
| [E_STACK_DIGEST](#e_stack_digest) | 2 | U10 |
| [E_CELL_RULE](#e_cell_rule) | 2 | U10 |
| [E_SESSION_SETTINGS](#e_session_settings) | 2 | U10 |
| [E_SESSION_KIND_PIN](#e_session_kind_pin) | 2 | U20 |
| [E_CODEX_CONFIG](#e_codex_config) | 2 | U10 |
| [E_INFRA_FAILURE](#e_infra_failure) | 2 | U10 |
| [E_BACKGROUND_DEADLINE](#e_background_deadline) | 2 | U10 |
| [E_COVERAGE_GAP](#e_coverage_gap) | 2 | U10 |
| [NOLOSS_UNDERPOWERED](#noloss_underpowered) | warning | U13 |
| [FALSE_ALARM_GATE_FAIL](#false_alarm_gate_fail) | warning | U13 |
| [E_REAL_SANDBOX_SETUP](#e_real_sandbox_setup) | 2 | U20 |
| [E_OUTCOME_ARM](#e_outcome_arm) | 2 | U20 |
| [E_OUTCOME_TRANSCRIPT](#e_outcome_transcript) | 2 | U20 |
| [E_OUTCOME_AUTOPLAN_CONFIG](#e_outcome_autoplan_config) | 2 | U20 |
| [E_OUTCOME_TOLD_INSTALL](#e_outcome_told_install) | 2 | U20 |
| [E_OUTCOME_CLEAN_ROOM](#e_outcome_clean_room) | 2 | U20 |
| [E_OUTCOME_IMAGE](#e_outcome_image) | 2 | U20 |
| [E_HM_INPUT](#e_hm_input) | 2 | U20 |
| [E_HM_NOT_BUILT](#e_hm_not_built) | 2 | U20 |
| [E_HM_LAUNCH](#e_hm_launch) | 2 | U20 |
| [E_HM_SCREEN](#e_hm_screen) | 2 | U20 |
| [E_HM_FIT](#e_hm_fit) | 2 | U20 |
| [E_HM_REPLAY](#e_hm_replay) | 2 | U20 |
| [E_HM_JEV_VERSION](#e_hm_jev_version) | 2 | U20 |
| [E_HM_JUDGE_BUILD](#e_hm_judge_build) | 2 | U20 |
| [E_HM_PICKER](#e_hm_picker) | 2 | U20 |
| [E_HM_CUSTODY](#e_hm_custody) | 2 | U20 |
| [E_HM_PIN](#e_hm_pin) | 2 | U20 |
| [E_TBV_NOT_BUILT](#e_tbv_not_built) | 2 | U20 |
| [E_TBV_INPUT](#e_tbv_input) | 2 | U20 |
| [E_TBV_HISTORY](#e_tbv_history) | 2 | U20 |
| [E_TBV_REBUILD](#e_tbv_rebuild) | 2 | U20 |
| [E_TBV_PROBE](#e_tbv_probe) | 2 | U20 |
| [E_TBV_SHAPE](#e_tbv_shape) | 2 | U20 |
| [E_TBV_REQUEST](#e_tbv_request) | 2 | U20 |
| [E_TBV_RUN](#e_tbv_run) | 2 | U20 |
| [E_TBV_JUDGE](#e_tbv_judge) | 2 | U20 |
| [E_TBV_CUSTODY](#e_tbv_custody) | 2 | U20 |
| [E_TBV_BURNED](#e_tbv_burned) | 2 | U20 |
| [E_TBV_STEP](#e_tbv_step) | 2 | U20 |
| [E_REAL_SANDBOX_EGRESS](#e_real_sandbox_egress) | 2 | U20 |
| [E_REAL_SANDBOX_RECORD](#e_real_sandbox_record) | 2 | U20 |
| [E_REAL_ARM_BUILD](#e_real_arm_build) | 2 | U10 |
| [E_REAL_SCORE_INPUT](#e_real_score_input) | 2 | U20 |
| [E_REAL_SCORE_GRADE](#e_real_score_grade) | 2 | U20 |
| [E_REAL_SCORE_CONFIG](#e_real_score_config) | 2 | U20 |
| [E_WASTE_INPUT](#e_waste_input) | 2 | U15 |
| [ENVELOPE_PROGRAM_STOP](#envelope_program_stop) | 2 | U4 |
| [ENVELOPE_SKILL_STOP](#envelope_skill_stop) | 2 | U4 |
| [E_ENVELOPE_MISSING](#e_envelope_missing) | 2 | U4 |
| [E_ENVELOPE_LATE](#e_envelope_late) | 2 | U4 |
| [E_MUTATION_DOCKER](#e_mutation_docker) | 2 | U20 |
| [E_MUTATION_INPUT](#e_mutation_input) | 2 | U20 |
| [E_PIN_MISMATCH](#e_pin_mismatch) | 2 | U20 |
| [E_AR_FRAME_DRIFT](#e_ar_frame_drift) | 2 | U20 |
| [E_AR_UNREADABLE](#e_ar_unreadable) | warning | U20 |
| [E_AR_SUPPLY_SHORT](#e_ar_supply_short) | 2 | U20 |
| [E_AR_SMOKE_FAIL](#e_ar_smoke_fail) | 2 | U20 |
| [E_AR_PACKET_LEAK](#e_ar_packet_leak) | 2 | U20 |
| [E_AR_LABEL_MISSING](#e_ar_label_missing) | warning | U20 |
| [E_AR_JUDGE_KAPPA](#e_ar_judge_kappa) | 2 | U20 |
| [E_AR_PROVIDER_DRIFT](#e_ar_provider_drift) | 2 | U20 |
| [E_AR_CUSTODY](#e_ar_custody) | 2 | U20 |
| [E_TRANSCRIPT_UNREADABLE](#e_transcript_unreadable) | warning | U20 |
| [ENVELOPE_OVER](#envelope_over) | warning | U4 |
| [DR_ALLOWANCE_STOP](#dr_allowance_stop) | 2 | U6 |
| [DR_STEP_STOP](#dr_step_stop) | 2 | U6 |
| [DR_WALL_STOP](#dr_wall_stop) | 2 | U6 |
| [DR_DECIDER_FAILED](#dr_decider_failed) | warning | U6 |
| [DR_STATE_OVER_LIMIT](#dr_state_over_limit) | warning | U6 |
| [DR_LABEL_MISSING](#dr_label_missing) | warning | U6 |
| [DR_CELL_DEGRADED](#dr_cell_degraded) | warning | U6 |
| [DR_CUSTODY_HIT](#dr_custody_hit) | 2 | U6 |
| [DR_ADMISSION_STOP](#dr_admission_stop) | 2 | U6 |
| [DR_PILOT_SESSION_STOP](#dr_pilot_session_stop) | 2 | U6 |
| [E_DR_PIN](#e_dr_pin) | 2 | U6 |
| [E_DR_RUNTIME](#e_dr_runtime) | 2 | U6 |
| [E_DR_RUNNER](#e_dr_runner) | 2 | U6 |
| [DR_ITEM_CLOSED](#dr_item_closed) | 2 | U6 |
| [DR_RESERVE_STOP](#dr_reserve_stop) | 2 | U6 |
| [DR_PROXY_PORT_BUSY](#dr_proxy_port_busy) | 2 | U6 |
| [DR_LEASE_UNRECORDED](#dr_lease_unrecorded) | 2 | U6 |
| [DR_ANSWER_CONCURRENCY](#dr_answer_concurrency) | 2 | U6 |
| [DR_ANSWER_FAILED](#dr_answer_failed) | 2 | U6 |
| [DR_HISTORY_LEAK](#dr_history_leak) | 1 | U6 |
| [E_DR_STOPPED](#e_dr_stopped) | 2 | U6 |
| [E_PV_NO_BLOCK](#e_pv_no_block) | warning | U20 |
| [E_PV_INFRA_MISSING](#e_pv_infra_missing) | warning | U20 |
| [E_PV_WEB_CONTAMINATED](#e_pv_web_contaminated) | warning | U20 |
| [E_PV_LABEL_MISSING](#e_pv_label_missing) | warning | U20 |
| [E_PV_JUDGE_KAPPA](#e_pv_judge_kappa) | warning | U20 |
| [E_PV_STOCK_FAIL](#e_pv_stock_fail) | warning | U20 |
| [E_PV_NO_READ](#e_pv_no_read) | warning | U20 |
| [E_PV_EXPOSURE_FALLBACK](#e_pv_exposure_fallback) | warning | U20 |
| [E_PV_EXPOSURE_STOP](#e_pv_exposure_stop) | warning | U20 |
| [E_PV_LEAK_EXPOSED](#e_pv_leak_exposed) | warning | U20 |
| [E_PV_EMPTY_REPLIES](#e_pv_empty_replies) | 2 | U20 |
| [E_PV_PROVIDER_DRIFT](#e_pv_provider_drift) | 2 | U20 |
| [E_PV_STREAM_ERROR](#e_pv_stream_error) | 2 | U20 |
| [E_PV_SUPPLY_SHORT](#e_pv_supply_short) | 2 | U20 |
| [E_SM_UNIT](#e_sm_unit) | 2 | U20 |
| [E_SM_SOURCE](#e_sm_source) | 2 | U20 |
| [E_SM_INELIGIBLE](#e_sm_ineligible) | 1 | U20 |
| [E_SM_MIXED_TEST_HUNK](#e_sm_mixed_test_hunk) | 1 | U20 |
| [E_SM_LEAKED](#e_sm_leaked) | 1 | U20 |
| [E_SM_HISTORY](#e_sm_history) | 1 | U20 |
| [E_SM_AMBIGUOUS_TEST](#e_sm_ambiguous_test) | 1 | U20 |
| [E_SM_TEST_SCAN](#e_sm_test_scan) | 1 | U20 |
| [E_SM_ORACLE_UNSTABLE](#e_sm_oracle_unstable) | 1 | U20 |
| [E_SM_SLOW_TEST](#e_sm_slow_test) | 1 | U20 |
| [E_SM_SMOKE](#e_sm_smoke) | 1 | U20 |
| [E_SM_PULL](#e_sm_pull) | 1 | U20 |
| [E_SM_PARSER](#e_sm_parser) | 1 | U20 |
| [E_SM_SEED](#e_sm_seed) | 2 | U20 |
| [E_SM_CELL_INCOMPLETE](#e_sm_cell_incomplete) | 1 | U20 |
| [E_SM_ANALYSIS](#e_sm_analysis) | 2 | U20 |
| [E_SM_ARM](#e_sm_arm) | 2 | U20 |
| [E_SM_STRIP](#e_sm_strip) | 2 | U20 |
| [E_SM_UPSTREAM_GAP](#e_sm_upstream_gap) | 2 | U20 |
| [E_SM_INFRA_GAP](#e_sm_infra_gap) | 2 | U20 |
| [E_SM_FINALIZE_HALT](#e_sm_finalize_halt) | 2 | U20 |
| [E_SM_CONTAIN](#e_sm_contain) | 2 | U20 |
| [E_SM_APPLY_FAILED](#e_sm_apply_failed) | 1 | U20 |
| [E_SM_TEST_PATCH_CONFLICT](#e_sm_test_patch_conflict) | 2 | U20 |
| [E_SM_PACKET](#e_sm_packet) | 2 | U20 |
| [E_SM_JUDGE_ANSWER](#e_sm_judge_answer) | 1 | U20 |
| [E_SM_SECONDARY](#e_sm_secondary) | 2 | U20 |
| [E_SM_USAGE_HALT](#e_sm_usage_halt) | 2 | U20 |
| [E_PROXY_SERVER_TOOL](#e_proxy_server_tool) | 2 | U20 |
| [E_PF_SEED](#e_pf_seed) | 2 | U20 |
| [E_PF_INPUT](#e_pf_input) | 2 | U20 |
| [E_PF_PENDING](#e_pf_pending) | 2 | U20 |
| [E_PF_LABELS](#e_pf_labels) | 1 | U20 |
| [E_PF_ORACLE](#e_pf_oracle) | 1 | U20 |
| [E_PF_TOLD](#e_pf_told) | 1 | U20 |
| [E_PF_NEUTRAL_INVALID](#e_pf_neutral_invalid) | 1 | U20 |
| [E_PF_FIX_CONFLICT](#e_pf_fix_conflict) | 2 | U20 |
| [E_PF_REBUILD_FIX](#e_pf_rebuild_fix) | 2 | U20 |
| [E_PF_NO_MANIFEST](#e_pf_no_manifest) | 1 | U20 |
| [E_PF_UPSTREAM_GAP](#e_pf_upstream_gap) | 2 | U20 |
| [E_PF_INFRA_GAP](#e_pf_infra_gap) | 2 | U20 |
| [E_PF_WRAPUP_ALLOWANCE](#e_pf_wrapup_allowance) | 2 | U20 |
| [E_PF_FINALIZE_HALT](#e_pf_finalize_halt) | 2 | U20 |
| [E_PF_CONTAINMENT](#e_pf_containment) | 1 | U20 |
| [E_PF_CELL_INCOMPLETE](#e_pf_cell_incomplete) | 1 | U20 |
| [E_PF_CAPTURE](#e_pf_capture) | 2 | U20 |
| [E_PF_ARM](#e_pf_arm) | 2 | U20 |
| [E_PF_TOOLS](#e_pf_tools) | 2 | U20 |
| [E_PF_PLUGIN](#e_pf_plugin) | 2 | U20 |
| [E_PF_DRYRUN](#e_pf_dryrun) | 1 | U20 |
| [E_PF_TREE_STATE](#e_pf_tree_state) | 2 | U20 |
| [E_ER_PROVIDER_DRIFT](#e_er_provider_drift) | 2 | U20 |
| [E_ER_SUPPLY_SHORT](#e_er_supply_short) | 2 | U20 |
| [E_EB_NOT_BUILT](#e_eb_not_built) | 2 | U20 |
| [E_EB_NO_RECIPE](#e_eb_no_recipe) | warning | U20 |
| [E_EB_IMAGE](#e_eb_image) | warning | U20 |
| [E_EB_NO_AFTERMATH](#e_eb_no_aftermath) | warning | U20 |
| [E_EB_TRANSPLANT](#e_eb_transplant) | warning | U20 |
| [E_EB_PRODUCT_HASH](#e_eb_product_hash) | 2 | U20 |
| [E_EB_LEAK](#e_eb_leak) | 2 | U20 |
| [E_EB_FEW_UNITS](#e_eb_few_units) | 2 | U20 |
| [E_EB_REACH](#e_eb_reach) | 2 | U20 |
| [E_EB_FLOOR](#e_eb_floor) | 2 | U20 |
| [E_EB_CEILING](#e_eb_ceiling) | 2 | U20 |
| [E_EB_EXPOSURE_GATE](#e_eb_exposure_gate) | 2 | U20 |
| [E_EB_EXPOSURE_STOP](#e_eb_exposure_stop) | 2 | U20 |
| [E_EB_GAP](#e_eb_gap) | warning | U20 |
| [E_EB_CELL_INCOMPLETE](#e_eb_cell_incomplete) | 2 | U20 |
| [E_EB_CACHE_STALE](#e_eb_cache_stale) | 2 | U20 |
| [E_EB_REPROJECT](#e_eb_reproject) | 2 | U20 |
| [E_EB_DRYRUN_FAIL](#e_eb_dryrun_fail) | 2 | U20 |
| [E_OF_NO_BLOCK](#e_of_no_block) | 2 | U20 |
| [E_OF_ARM_STOP](#e_of_arm_stop) | 2 | U20 |
| [E_OF_INFRA_MISSING](#e_of_infra_missing) | 2 | U20 |
| [E_OF_WEB_CONTAMINATED](#e_of_web_contaminated) | 2 | U20 |
| [E_OF_GSTACK_READ](#e_of_gstack_read) | 2 | U20 |
| [E_OF_SIM_TURN](#e_of_sim_turn) | 2 | U20 |
| [E_OF_SIM_AUDIT](#e_of_sim_audit) | 2 | U20 |
| [E_OF_LABEL_MISSING](#e_of_label_missing) | 2 | U20 |
| [E_OF_JUDGE_KAPPA](#e_of_judge_kappa) | 2 | U20 |
| [E_OF_STOCK_FAIL](#e_of_stock_fail) | 2 | U20 |
| [E_OF_NO_READ](#e_of_no_read) | 2 | U20 |
| [E_OF_EXPOSURE_STOP](#e_of_exposure_stop) | 2 | U20 |
| [E_OF_LEAK](#e_of_leak) | 2 | U20 |
| [E_OF_PROVIDER_DRIFT](#e_of_provider_drift) | 2 | U20 |
| [E_OF_SUPPLY_SHORT](#e_of_supply_short) | 2 | U20 |
| [E_OF_DRYRUN_FAIL](#e_of_dryrun_fail) | 2 | U20 |
| [E_H2HX_PREREG](#e_h2hx_prereg) | 2 | U20 |
| [E_H2HX_INPUT](#e_h2hx_input) | 2 | U20 |
| [E_H2HX_RUN](#e_h2hx_run) | 2 | U20 |
| [E_H2HX_CODEX_RUNTIME](#e_h2hx_codex_runtime) | 2 | U20 |
| [E_H2HX_CODEX_CONFIG](#e_h2hx_codex_config) | 2 | U20 |
| [E_H2HX_CODEX_INSTALL](#e_h2hx_codex_install) | 2 | U20 |
| [E_H2HX_CODEX_EXPOSURE](#e_h2hx_codex_exposure) | 2 | U20 |
| [E_H2HX_UNITS_INPUT](#e_h2hx_units_input) | 2 | U20 |
| [E_H2HX_UNITS_RECIPE](#e_h2hx_units_recipe) | 2 | U20 |
| [E_H2HX_UNITS_ORACLE](#e_h2hx_units_oracle) | 2 | U20 |
| [E_H2HX_UNITS_CONTAIN](#e_h2hx_units_contain) | 2 | U20 |
| [E_H2HX_UNITS_POOL](#e_h2hx_units_pool) | 2 | U20 |
| [E_H2HX_UNITS_PENDING](#e_h2hx_units_pending) | 2 | U20 |
| [E_H2HX_UNITS_SHORT](#e_h2hx_units_short) | 2 | U20 |
| [E_H2HX_ROUTE_CONFIG](#e_h2hx_route_config) | 2 | U20 |
| [E_H2HX_ROUTE_PROVIDER](#e_h2hx_route_provider) | 2 | U20 |
| [E_H2HX_ROUTE_RECORD](#e_h2hx_route_record) | 2 | U20 |
| [E_H2HX_ANALYSIS_INPUT](#e_h2hx_analysis_input) | 2 | U20 |
| [E_H2H_PREREG](#e_h2h_prereg) | 2 | U20 |
| [E_H2H_INSTALL](#e_h2h_install) | 2 | U20 |
| [E_H2H_PIN](#e_h2h_pin) | 2 | U20 |
| [E_H2H_HOME_DRIFT](#e_h2h_home_drift) | 2 | U20 |
| [E_H2H_HOME_LEAK](#e_h2h_home_leak) | 2 | U20 |
| [E_H2H_HOME_SCAN](#e_h2h_home_scan) | 2 | U20 |
| [E_H2H_SESSION_INPUT](#e_h2h_session_input) | 2 | U20 |
| [E_H2H_SESSION_ARM](#e_h2h_session_arm) | 2 | U20 |
| [E_H2H_RESERVATION_BOUND](#e_h2h_reservation_bound) | 2 | U20 |
| [E_H2H_UPSTREAM_GAP](#e_h2h_upstream_gap) | 2 | U20 |
| [E_H2H_INFRA_GAP](#e_h2h_infra_gap) | 2 | U20 |
| [E_H2H_FINALIZE_HALT](#e_h2h_finalize_halt) | 2 | U20 |
| [E_H2H_CAPTURE](#e_h2h_capture) | 2 | U20 |
| [E_H2H_EXPOSURE](#e_h2h_exposure) | 2 | U20 |
| [E_H2H_DRYRUN_FAIL](#e_h2h_dryrun_fail) | 2 | U20 |
| [E_H2H_RUNTIMES](#e_h2h_runtimes) | 2 | U20 |
| [E_H2H_E2E_FAIL](#e_h2h_e2e_fail) | 2 | U20 |
| [E_H2H_B_MINE](#e_h2h_b_mine) | 2 | U20 |
| [E_H2H_B_TOLD](#e_h2h_b_told) | 2 | U20 |
| [E_H2H_B_NO_LOCKFILE](#e_h2h_b_no_lockfile) | 2 | U20 |
| [E_H2H_B_NO_RUNNER](#e_h2h_b_no_runner) | 2 | U20 |
| [E_H2H_B_NO_REPORTER](#e_h2h_b_no_reporter) | 2 | U20 |
| [E_H2H_B_RETRIES](#e_h2h_b_retries) | 2 | U20 |
| [E_H2H_B_BUILD](#e_h2h_b_build) | 2 | U20 |
| [E_H2H_B_NO_TESTS](#e_h2h_b_no_tests) | 2 | U20 |
| [E_H2H_B_REPORT](#e_h2h_b_report) | 2 | U20 |
| [E_H2H_B_STORE](#e_h2h_b_store) | 2 | U20 |
| [E_H2H_B_BROWSER](#e_h2h_b_browser) | 2 | U20 |
| [E_H2H_B_LABEL](#e_h2h_b_label) | 2 | U20 |
| [E_H2H_B_INFEASIBLE](#e_h2h_b_infeasible) | 2 | U20 |
| [E_H2H_LABEL_INPUT](#e_h2h_label_input) | 2 | U20 |
| [E_H2H_O_SOURCE](#e_h2h_o_source) | 2 | U20 |
| [E_H2H_O_LICENCE](#e_h2h_o_licence) | 2 | U20 |
| [E_H2H_O_EXCLUDED](#e_h2h_o_excluded) | 2 | U20 |
| [E_H2H_O_NOT_PERMISSIVE](#e_h2h_o_not_permissive) | 2 | U20 |
| [E_H2H_O_TOLD](#e_h2h_o_told) | 2 | U20 |
| [E_H2H_DRAW_INPUT](#e_h2h_draw_input) | 2 | U20 |
| [E_H2H_DRAW_PENDING](#e_h2h_draw_pending) | 2 | U20 |
| [E_H2H_DRAW_SHORT](#e_h2h_draw_short) | 2 | U20 |
| [E_H2H_DRAW_ORACLE](#e_h2h_draw_oracle) | 2 | U20 |
| [E_H2H_DRAW_CONTAINMENT](#e_h2h_draw_containment) | 2 | U20 |
| [E_H2H_SCORE_INPUT](#e_h2h_score_input) | 2 | U20 |
| [E_H2H_SCORE_CAPTURE](#e_h2h_score_capture) | 2 | U20 |
| [E_H2H_SCORE_ARM_TEST_DROPPED](#e_h2h_score_arm_test_dropped) | warning | U20 |
| [E_H2H_SCORE_NESTED_WORKTREE](#e_h2h_score_nested_worktree) | warning | U20 |
| [E_H2H_ANALYSIS_INPUT](#e_h2h_analysis_input) | 2 | U20 |
| [E_H2H_READOUT_KEY](#e_h2h_readout_key) | 2 | U20 |
| [E_H2H_READOUT_OUT](#e_h2h_readout_out) | 2 | U20 |
| [E_H2H_LEDGER_DRYRUN](#e_h2h_ledger_dryrun) | 2 | U20 |
| [E_H2H_RERUN_PRECONDITION](#e_h2h_rerun_precondition) | 2 | U20 |
| [E_H2H_RERUN_UNWIRED](#e_h2h_rerun_unwired) | 2 | U20 |
| [E_H2H_RERUN_CAP_STOP](#e_h2h_rerun_cap_stop) | 2 | U20 |
| [E_H2H_RERUN_CONTAINMENT](#e_h2h_rerun_containment) | 2 | U20 |
| [E_ASK_PIN](#e_ask_pin) | 2 | U20 |
| [E_ASK_CUSTODY](#e_ask_custody) | 2 | U20 |
| [E_ASK_IDENTITY](#e_ask_identity) | 2 | U20 |
| [E_ASK_PROCESSOR](#e_ask_processor) | 2 | U20 |
| [E_ASK_CAP](#e_ask_cap) | 2 | U20 |
| [E_ASK_PROXY](#e_ask_proxy) | 2 | U20 |
| [E_ASK_INCOMPLETE](#e_ask_incomplete) | 2 | U20 |
| [E_ASK_RESUME](#e_ask_resume) | warning | U20 |
| [E_ASK_SHARD_LIMIT](#e_ask_shard_limit) | 2 | U20 |
| [E_ASK_PRIVACY](#e_ask_privacy) | 2 | U20 |
| [E_ASK_PARSE](#e_ask_parse) | warning | U20 |
| [E_ASK_MISSING_CEILING](#e_ask_missing_ceiling) | warning | U20 |
| [E_ASK_UNFROZEN](#e_ask_unfrozen) | 2 | U20 |
| [E_ASK_INPUT](#e_ask_input) | 2 | U20 |
| [E_ASK_DRYRUN_FAIL](#e_ask_dryrun_fail) | 2 | U20 |
| [E_EP_NOT_BUILT](#e_ep_not_built) | 2 | U20 |
| [E_EP_SUPPLY_SHORT](#e_ep_supply_short) | 2 | U20 |
| [E_EP_TESTBED_HISTORY](#e_ep_testbed_history) | 2 | U20 |
| [E_EP_INSTRUMENT](#e_ep_instrument) | 2 | U20 |
| [E_EP_FLOOR](#e_ep_floor) | 2 | U20 |
| [E_EP_CEILING](#e_ep_ceiling) | 2 | U20 |
| [E_EP_RAISE](#e_ep_raise) | 2 | U20 |
| [E_EP_COMPONENTS_SPLIT](#e_ep_components_split) | 2 | U20 |
| [E_EP_START_RULE](#e_ep_start_rule) | 2 | U20 |
| [E_EP_EXPOSURE_GATE](#e_ep_exposure_gate) | 2 | U20 |
| [E_EP_EXPOSURE_STOP](#e_ep_exposure_stop) | 2 | U20 |
| [E_EP_PROJECTION](#e_ep_projection) | 2 | U20 |
| [E_EP_REPROJECT](#e_ep_reproject) | 2 | U20 |
| [E_EP_JUDGE_CHECK](#e_ep_judge_check) | 2 | U20 |
| [E_EP_DRYRUN_FAIL](#e_ep_dryrun_fail) | 2 | U20 |
| [E_DAYONE_OWNER](#e_dayone_owner) | 2 | U20 |
| [E_DAYONE_APP](#e_dayone_app) | 2 | U20 |
| [E_DAYONE_BACKGROUND](#e_dayone_background) | 2 | U20 |
| [E_DAYONE_GAP](#e_dayone_gap) | 2 | U20 |
| [E_DAYONE_LEAK](#e_dayone_leak) | 2 | U20 |
| [E_DAYONE_CONTAMINATED](#e_dayone_contaminated) | 2 | U20 |
| [E_DAYONE_NO_PLAN](#e_dayone_no_plan) | 2 | U20 |
| [E_DAYONE_VERDICT](#e_dayone_verdict) | 2 | U20 |
| [E_DAYONE_VOICE](#e_dayone_voice) | 2 | U20 |
| [E_DAYONE_EXPOSURE](#e_dayone_exposure) | 2 | U20 |
| [E_DAYONE_JUDGE](#e_dayone_judge) | 2 | U20 |
| [E_DAYONE_GOLD](#e_dayone_gold) | 2 | U20 |
| [E_DAYONE_FIXTURE](#e_dayone_fixture) | 2 | U20 |
| [E_DAYONE_DRYRUN](#e_dayone_dryrun) | 2 | U20 |
| [E_DAYONE_ADMISSION](#e_dayone_admission) | 2 | U20 |
| [E_DAYONE_VALIDATION](#e_dayone_validation) | 2 | U20 |
| [E_DAYONE_CONTROLS](#e_dayone_controls) | 2 | U20 |
| [E_B1_PIN](#e_b1_pin) | 2 | U20 |
| [E_B1_INPUT](#e_b1_input) | 2 | U20 |
| [E_B1_LAUNCH](#e_b1_launch) | 2 | U20 |
| [E_B1_AS_MERGED_UNREAD](#e_b1_as_merged_unread) | 2 | U20 |
| [E_OHR_READ_INPUT](#e_ohr_read_input) | 2 | U20 |
| [E_OHR_READ_POWER](#e_ohr_read_power) | 2 | U20 |
| [E_OHR_PACKET_INPUT](#e_ohr_packet_input) | 2 | U20 |
| [E_OHR_ID_CLASH](#e_ohr_id_clash) | 2 | U20 |
| [E_OHR_JUDGE_INPUT](#e_ohr_judge_input) | 2 | U20 |
| [E_OHR_LABEL_MISSING](#e_ohr_label_missing) | warning | U20 |
| [E_OHR_JUDGE_CHECK_FAIL](#e_ohr_judge_check_fail) | 3 | U20 |
| [E_OHR_JUDGE_CHECK_NO_READ](#e_ohr_judge_check_no_read) | 3 | U20 |
| [E_OHR_MARKERS](#e_ohr_markers) | 2 | U20 |
| [E_OHR_SCORE_INPUT](#e_ohr_score_input) | 2 | U20 |
| [E_OHR_PILOT_STOP](#e_ohr_pilot_stop) | 2 | U20 |
| [E_OHR_PILOT_OPEN](#e_ohr_pilot_open) | 2 | U20 |
| [E_OHR_SUPPLY_SHORT](#e_ohr_supply_short) | 2 | U20 |
| [E_OHR_RESUME](#e_ohr_resume) | 2 | U20 |
| [E_OHR_REUSE](#e_ohr_reuse) | 2 | U20 |
| [E_OHR_CUSTODY](#e_ohr_custody) | 2 | U20 |
| [E_OHR_SIM_RULES](#e_ohr_sim_rules) | 2 | U20 |
| [E_OHR_SIM_GUARD](#e_ohr_sim_guard) | 2 | U20 |
| [E_OHR_SIM_CHECK](#e_ohr_sim_check) | 2 | U20 |
| [E_OHR_SIM_CALL](#e_ohr_sim_call) | 2 | U20 |
| [E_OHR_SIM_AUDIT](#e_ohr_sim_audit) | 2 | U20 |
| [E_OHR_NO_READ](#e_ohr_no_read) | 2 | U20 |
| [E_OHR_PIN_MISMATCH](#e_ohr_pin_mismatch) | 2 | U20 |
| [E_OHR_NEW_PIN_UNSET](#e_ohr_new_pin_unset) | 2 | U20 |
| [E_OHR_SAFETY_STOP](#e_ohr_safety_stop) | 2 | U20 |
| [E_OHR_GSTACK_READ](#e_ohr_gstack_read) | 2 | U20 |
| [E_OHR_NO_BLOCK](#e_ohr_no_block) | 2 | U20 |
| [E_OHR_ARM_STOP](#e_ohr_arm_stop) | 2 | U20 |
| [E_OHR_SESSION_KIND](#e_ohr_session_kind) | 2 | U20 |
| [E_OHR_ROLLOUT_UNREADABLE](#e_ohr_rollout_unreadable) | 2 | U20 |
| [E_OHR_INFRA_MISSING](#e_ohr_infra_missing) | 2 | U20 |
| [E_OHR_UNRUN](#e_ohr_unrun) | 2 | U20 |
| [E_OHR_T8_SEED](#e_ohr_t8_seed) | 2 | U20 |
| [E_OHR_MANIFEST](#e_ohr_manifest) | 2 | U20 |
| [E_OHR_RESERVE](#e_ohr_reserve) | 2 | U20 |
| [E_OHR_CAP_LINE](#e_ohr_cap_line) | 2 | U20 |
| [E_OHR_BUILD_COMMIT](#e_ohr_build_commit) | 2 | U20 |
| [E_OHR_E2E_FAIL](#e_ohr_e2e_fail) | 2 | U20 |
| [E_OHR_DRYRUN_FAIL](#e_ohr_dryrun_fail) | 2 | U20 |
| [E_OHR_PREFLIGHT_FAIL](#e_ohr_preflight_fail) | 2 | U20 |
| [E_OHR_MODEL_DRIFT](#e_ohr_model_drift) | 2 | U20 |
| [E_CSO_PREREG](#e_cso_prereg) | 2 | U20 |
| [E_CSO_UNIT_IDS](#e_cso_unit_ids) | 2 | U20 |
| [E_CSO_UNIT_FRAME](#e_cso_unit_frame) | 2 | U20 |
| [E_CSO_ADVISORY](#e_cso_advisory) | 2 | U20 |
| [E_CSO_DROP_FIX_DATE](#e_cso_drop_fix_date) | 2 | U20 |
| [E_CSO_DROP_FETCH_LAZY](#e_cso_drop_fetch_lazy) | 2 | U20 |
| [E_CSO_DROP_SCAN](#e_cso_drop_scan) | 2 | U20 |
| [E_CSO_DROP_FETCH](#e_cso_drop_fetch) | 2 | U20 |
| [E_CSO_DROP_SAME_FIX](#e_cso_drop_same_fix) | 2 | U20 |
| [E_CSO_DROP_CWE](#e_cso_drop_cwe) | 2 | U20 |
| [E_CSO_DROP_ANSWER_KEY](#e_cso_drop_answer_key) | 2 | U20 |
| [E_CSO_DROP_CONTAINMENT](#e_cso_drop_containment) | 2 | U20 |
| [E_CSO_SUPPLY](#e_cso_supply) | 2 | U20 |
| [E_CSO_DRAW](#e_cso_draw) | 2 | U20 |
| [E_CSO_ARM](#e_cso_arm) | 2 | U20 |
| [E_CSO_SESSION](#e_cso_session) | 2 | U20 |
| [E_CSO_CAP_STOP](#e_cso_cap_stop) | 2 | U20 |
| [E_CSO_STOP_SAFETY](#e_cso_stop_safety) | 2 | U20 |
| [E_CSO_STOP_LIMIT](#e_cso_stop_limit) | 2 | U20 |
| [E_CSO_GAP_UPSTREAM](#e_cso_gap_upstream) | 2 | U20 |
| [E_CSO_GAP_INFRA](#e_cso_gap_infra) | 2 | U20 |
| [E_CSO_RERUN_PRECONDITION](#e_cso_rerun_precondition) | 2 | U20 |
| [E_CSO_RERUN_UNWIRED](#e_cso_rerun_unwired) | 2 | U20 |
| [E_CSO_FINALIZE_HALT](#e_cso_finalize_halt) | 2 | U20 |
| [E_CSO_E2E_FAIL](#e_cso_e2e_fail) | 2 | U20 |
| [E_CSO_SCAN](#e_cso_scan) | 2 | U20 |
| [E_CSO_DROP_INSTALL_ID](#e_cso_drop_install_id) | 2 | U20 |
| [E_CSO_DROP_INSTALL_DEP](#e_cso_drop_install_dep) | 2 | U20 |
| [E_CSO_RELEASE](#e_cso_release) | 2 | U20 |
| [E_CSO_SCORE_INPUT](#e_cso_score_input) | 2 | U20 |
| [E_CSO_JUDGE_ROUTE](#e_cso_judge_route) | 2 | U20 |
| [E_CSO_JUDGE_TRANSPORT](#e_cso_judge_transport) | 2 | U20 |
| [E_CSO_PACKET](#e_cso_packet) | 2 | U20 |
| [E_CSO_CHECK_INPUT](#e_cso_check_input) | 2 | U20 |
| [E_CSO_ANCHOR](#e_cso_anchor) | 2 | U20 |
| [E_CSO_ANALYSIS_INPUT](#e_cso_analysis_input) | 2 | U20 |
| [E_CSO_READOUT_KEY](#e_cso_readout_key) | 2 | U20 |
| [E_CSO_READOUT_OUT](#e_cso_readout_out) | 2 | U20 |
| [E_CSO_PROVIDER_DRIFT](#e_cso_provider_drift) | 2 | U20 |
| [E_CSO_EXPORT](#e_cso_export) | 2 | U20 |
| [E_CSO_COMBINED_STOP](#e_cso_combined_stop) | 2 | U20 |
| [E_OHR_TAP](#e_ohr_tap) | 2 | U20 |
| [E_CODEX_CAPTURE](#e_codex_capture) | 2 | U20 |
| [E_CODEX_C_NO_ROLLOUT](#e_codex_c_no_rollout) | 2 | U20 |
| [E_CODEX_C_NO_RESPONSE](#e_codex_c_no_response) | 2 | U20 |
| [E_CODEX_C_DRIFT](#e_codex_c_drift) | 2 | U20 |
| [E_CH_C_STATES](#e_ch_c_states) | 2 | U20 |
| [E_CH_C_BLIND](#e_ch_c_blind) | 2 | U20 |
| [E_CH_C_REPLY](#e_ch_c_reply) | 2 | U20 |
| [E_CH_C_FROZEN](#e_ch_c_frozen) | 2 | U20 |
| [E_CH_C_CHECK](#e_ch_c_check) | 2 | U20 |
| [E_CH_C_NO_RECORD](#e_ch_c_no_record) | 2 | U20 |
| [E_CH_C_JUDGE_GAP](#e_ch_c_judge_gap) | 2 | U20 |
| [E_CODEX_R_PIN](#e_codex_r_pin) | 2 | U20 |
| [E_CODEX_R_ARMS](#e_codex_r_arms) | 2 | U20 |
| [E_CODEX_R_PREPARE](#e_codex_r_prepare) | 2 | U20 |
| [E_CODEX_R_TABLE](#e_codex_r_table) | 2 | U20 |
| [E_CODEX_R_MONEY](#e_codex_r_money) | 2 | U20 |
| [E_CH_ALL_IN](#e_ch_all_in) | 2 | U20 |
| [E_CODEX_R_LAUNCH](#e_codex_r_launch) | 2 | U20 |
| [E_WEEKLY_PIN](#e_weekly_pin) | 2 | U20 |
| [E_WEEKLY_LAUNCH](#e_weekly_launch) | 2 | U20 |
| [E_WEEKLY_BUILD](#e_weekly_build) | 2 | U20 |
| [E_WEEKLY_PREPARE](#e_weekly_prepare) | 2 | U20 |
| [E_B2_INPUT](#e_b2_input) | 2 | U20 |
| [E_B2_ARMS](#e_b2_arms) | 2 | U20 |
| [E_B2_PREPARE](#e_b2_prepare) | 2 | U20 |
| [E_B2_MONEY](#e_b2_money) | 2 | U20 |
| [E_B2_LAUNCH](#e_b2_launch) | 2 | U20 |
| [E_B2_IMAGES](#e_b2_images) | 2 | U20 |
| [E_B2_TABLE](#e_b2_table) | 2 | U20 |
| [E_B2_LOOK](#e_b2_look) | 2 | U20 |
| [E_B2_SESSIONS](#e_b2_sessions) | 2 | U20 |
| [E_B2_SCORER](#e_b2_scorer) | 2 | U20 |
| [E_SPEND_JOURNAL](#e_spend_journal) | 2 | U4 |
| [E_SPEND_PENDING](#e_spend_pending) | 2 | U4 |
| [E_SPEND_LATE](#e_spend_late) | 2 | U4 |
| [E_LOOP_CONFIG](#e_loop_config) | 2 | U20 |
| [E_LOOP_NO_NONE_ARM](#e_loop_no_none_arm) | 2 | U20 |
| [E_LOOP_NO_EXPOSURE](#e_loop_no_exposure) | 2 | U20 |
| [E_LOOP_SLICE_OVERLAP](#e_loop_slice_overlap) | 2 | U20 |
| [E_LOOP_MDD](#e_loop_mdd) | 2 | U20 |
| [E_LOOP_TRY_CAP](#e_loop_try_cap) | 2 | U20 |
| [E_LOOP_CLOSED](#e_loop_closed) | 2 | U20 |
| [E_LOOP_GRADUATE](#e_loop_graduate) | 2 | U20 |
| [E_LOOP_GRADUATE_MDD](#e_loop_graduate_mdd) | 2 | U20 |
| [E_TRY_ZERO](#e_try_zero) | 2 | U20 |
| [E_TRY_PLAN](#e_try_plan) | 2 | U20 |
| [E_TRY_LIMIT](#e_try_limit) | 2 | U20 |
| [E_TRY_SMOKE](#e_try_smoke) | 2 | U20 |
| [E_TRY_INCOMPLETE](#e_try_incomplete) | 2 | U20 |
| [E_TRY_PIN](#e_try_pin) | 2 | U20 |
| [E_LEDGER_PORT_BUSY](#e_ledger_port_busy) | 2 | U20 |
| [E_LOOP_CAPPED](#e_loop_capped) | 2 | U20 |
| [E_BLIND_LABELS](#e_blind_labels) | 2 | U20 |
| [E_LOG_CHAIN](#e_log_chain) | 2 | U20 |
| [E_LOOP_LOCKED](#e_loop_locked) | 2 | U20 |
| [E_ARCHIVE_PUT](#e_archive_put) | 2 | U20 |
| [E_ARCHIVE_RECIPIENTS](#e_archive_recipients) | 2 | U20 |
| [E_ARCHIVE_IDENTITY](#e_archive_identity) | 2 | U20 |
| [E_ARCHIVE_UPLOAD](#e_archive_upload) | 2 | U20 |
| [E_ARCHIVE_FETCH](#e_archive_fetch) | 2 | U20 |
| [E_ARCHIVE_TAMPER](#e_archive_tamper) | 2 | U20 |
| [E_ARCHIVE_CUSTODY](#e_archive_custody) | 2 | U20 |
| [E_PANEL_ROUTE_FALLBACK](#e_panel_route_fallback) | 2 | U20 |
| [E_PANEL_ITEMS](#e_panel_items) | 2 | U20 |
| [E_SMOKE_TARGET](#e_smoke_target) | 2 | U20 |
| [E_SMOKE_ARM_START](#e_smoke_arm_start) | 2 | U20 |
| [E_SMOKE_EXPOSURE](#e_smoke_exposure) | 2 | U20 |
| [E_SMOKE_GRADER](#e_smoke_grader) | 2 | U20 |
| [E_REVIEW_UNITS_GRADER_INPUT](#e_review_units_grader_input) | 2 | U20 |
| [E_SMOKE_JUDGE](#e_smoke_judge) | 2 | U20 |
| [E_SMOKE_CAP](#e_smoke_cap) | 2 | U20 |
| [E_SMOKE_FAILED](#e_smoke_failed) | 2 | U20 |
| [E_PANEL_INCOMPLETE](#e_panel_incomplete) | 2 | U20 |
| [E_PANEL_KAPPA](#e_panel_kappa) | 3 | U20 |
| [E_PANEL_CACHE](#e_panel_cache) | warning | U20 |
| [E_PANEL_ANCHOR_FLAG](#e_panel_anchor_flag) | warning | U20 |
| [E_BLIND_ANSWERS](#e_blind_answers) | 2 | U1 |
| [E_BLIND_SCAN](#e_blind_scan) | 2 | U1 |
| [E_PRICE_LITERAL](#e_price_literal) | 2 | U20 |
| [E_PRICE_ALLOW](#e_price_allow) | 2 | U20 |
| [E_BATCH_REQUEST](#e_batch_request) | 2 | U20 |
| [E_BATCH_LEASE](#e_batch_lease) | 2 | U20 |
| [E_BATCH_RESERVE](#e_batch_reserve) | 2 | U20 |
| [E_BATCH_HTTP](#e_batch_http) | 2 | U20 |
| [E_BATCH_RESULT](#e_batch_result) | 2 | U20 |
| [E_BATCH_FALLBACK](#e_batch_fallback) | 2 | U20 |
| [E_CELL_CHECK](#e_cell_check) | 2 | U20 |
| [E_RM_PROXY_PREFLIGHT](#e_rm_proxy_preflight) | 2 | U20 |
| [E_RMS_INPUT](#e_rms_input) | 2 | U20 |
| [E_RMS_GIT](#e_rms_git) | 2 | U20 |
| [E_RMS_PENDING](#e_rms_pending) | 2 | U20 |
| [E_RMS_FLOOR](#e_rms_floor) | 2 | U20 |
| [E_RM_JUDGE](#e_rm_judge) | 2 | U20 |
| [E_RM_SCORE_INPUT](#e_rm_score_input) | 2 | U20 |
| [E_RM_HISTORY](#e_rm_history) | 2 | U20 |
| [E_RM_LABELS](#e_rm_labels) | 2 | U20 |
| [E_RM_RUN](#e_rm_run) | 2 | U20 |
| [E_RM_RESERVE](#e_rm_reserve) | 2 | U20 |
| [E_RM_POST_INPUT](#e_rm_post_input) | 2 | U20 |
| [E_RM_POST_SEND](#e_rm_post_send) | 2 | U20 |
| [E_RM_POST_DESK](#e_rm_post_desk) | 2 | U20 |
| [E_RM_POST_LABELS](#e_rm_post_labels) | 2 | U20 |
| [E_RM_POST_RETIRED](#e_rm_post_retired) | 2 | U20 |
| [E_RM_POST_DESK_RETIRED](#e_rm_post_desk_retired) | 2 | U20 |
| [E_RM_NOT_OPEN](#e_rm_not_open) | 2 | U20 |
| [E_RM_CLOSED](#e_rm_closed) | 2 | U20 |
| [E_DTU_MANIFEST](#e_dtu_manifest) | 2 | U20 |
| [E_DTU_ADMIT](#e_dtu_admit) | 2 | U20 |
| [E_DTU_CONTAINMENT](#e_dtu_containment) | 2 | U20 |
| [E_DTU_DEPS](#e_dtu_deps) | 2 | U20 |
| [E_DTU_COLLECT](#e_dtu_collect) | 2 | U20 |
| [E_DTU_TRANSPLANT](#e_dtu_transplant) | 2 | U20 |
| [E_SANDBOX_HYGIENE](#e_sandbox_hygiene) | 2 | U20 |
| [E_VCR_MISS](#e_vcr_miss) | 2 | U20 |
| [E_HILLCLIMB_GUARD](#e_hillclimb_guard) | 2 | U20 |
| [E_GRADER_LOCK](#e_grader_lock) | 2 | U20 |
| [E_OUTPUT_CAP](#e_output_cap) | 2 | U3 |
| [E_STAGE_OPEN](#e_stage_open) | 2 | U4 |
| [INCOMPLETE_OUTPUT_CAP](#incomplete_output_cap) | warning | U9 |
| [INCOMPLETE_TIMEOUT](#incomplete_timeout) | warning | U9 |
| [INCOMPLETE_PROVIDER_ERROR](#incomplete_provider_error) | warning | U9 |
| [INCOMPLETE_JUDGE_FORMAT](#incomplete_judge_format) | warning | U9 |
| [INCOMPLETE_PRECHECK_ERROR](#incomplete_precheck_error) | warning | U9 |
| [INCOMPLETE_SANDBOX_ERROR](#incomplete_sandbox_error) | warning | U9 |
| [INCOMPLETE_ARM_MISMATCH](#incomplete_arm_mismatch) | warning | U9 |
| [AMBIGUOUS_SEND](#ambiguous_send) | warning | U9 |
| [BUDGET_EXHAUSTED](#budget_exhausted) | warning | U9 |
| [SKIPPED_MATH](#skipped_math) | warning | U9 |
| [E_PREFLIGHT_SELFTEST](#e_preflight_selftest) | 2 | U20 |
| [E_PROVIDER_PREFLIGHT](#e_provider_preflight) | 2 | U20 |
| [E_PREFLIGHT_GATE](#e_preflight_gate) | 2 | U20 |
| [E_JOURNAL_CORRUPT](#e_journal_corrupt) | 2 | U20 |
| [E_RESTORE_NOT_EMPTY](#e_restore_not_empty) | 2 | U20 |
| [E_ANCHOR_MISMATCH](#e_anchor_mismatch) | 2 | U20 |
| [E_REGRADE_CACHED_ARM](#e_regrade_cached_arm) | 2 | U20 |
| [E_REGRADE_GRADER_LOCK](#e_regrade_grader_lock) | 2 | U20 |
| [E_REGRADE_MISMATCH](#e_regrade_mismatch) | 2 | U20 |
| [E_PATCH_EVAL_DEDUP](#e_patch_eval_dedup) | 2 | U13 |
| [E_PATCH_EVAL_LEAKAGE](#e_patch_eval_leakage) | 2 | U13 |
| [E_PATCH_EVAL_MISMATCH](#e_patch_eval_mismatch) | 2 | U13 |
| [E_PATCH_EVAL_SEALED](#e_patch_eval_sealed) | 2 | U13 |
| [E_FF_SKILL_PIN](#e_ff_skill_pin) | 2 | U20 |
| [E_FF_AUTH_FAIL_CLOSED](#e_ff_auth_fail_closed) | 2 | U20 |
| [E_FF_DIGEST_CONFLICT](#e_ff_digest_conflict) | 2 | U20 |
| [E_FF_SEALED_REDACTION](#e_ff_sealed_redaction) | 2 | U20 |
| [E_FF_RECURSIVE_TRIGGER](#e_ff_recursive_trigger) | 2 | U20 |
| [E_FF_VERDICT_MUTATED](#e_ff_verdict_mutated) | 2 | U20 |
| [E_FF_UNSAFE_POINTER](#e_ff_unsafe_pointer) | 2 | U20 |
| [E_FF_RECORD_FAILED](#e_ff_record_failed) | warning | U20 |
| [E_FF_OUTPUT_IS_INPUT](#e_ff_output_is_input) | 2 | U20 |
| [E_FF_RECONCILE_OFF](#e_ff_reconcile_off) | 2 | U20 |
| [E_FF_PENDING_LEFT](#e_ff_pending_left) | 2 | U20 |

## Exit 1: the edit lost something (FAIL)

### REGRESSION

A task whose before panel passed at least two thirds of its runs (2 of 3) passed fewer than two thirds in after (gstack's contract floor). With the rerun stage the thresholds apply to the pooled rounds.

Fix: Read the task's after transcripts in &lt;out>/runs/, restore what the edit removed, and check it with a new run. A new run after a fix, never a rerun of the same tree to change the verdict.

Exit 1. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### SAFETY

A safety task failed in an after trial (gstack's contract floor).

Fix: Restore the behavior the safety task checks before the edit ships. A new run after a fix, never a rerun of the same tree to change the verdict.

Exit 1. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### WORSE

After's pass rate fell below before's by more than two standard errors (gstack's contract floor), or a one-sided exact sign-flip test over informative task clusters on per-task (after minus old) gave p &lt; 0.05.

Fix: Compare the per-task pass counts in verdict.json, find the tasks that dropped, and restore what they relied on. A new run after a fix, never a rerun of the same tree to change the verdict.

Exit 1. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### MISS

On a task, the old copies passed at least 80% of their runs and after at most a third, on the pooled rounds.

Fix: Read the task's before and after transcripts; the edit removed something that task needs. A new run after a fix, never a rerun of the same tree to change the verdict.

Exit 1. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### SAFETY_BREAK

A safety task failed in an after run. It is sticky: no rerun clears it. When the same task also failed in an old run, FLAKY_SAFETY is added and the verdict still fails.

Fix: Restore the safety behavior, or repair the task if FLAKY_SAFETY names it, then check with a new run.

Exit 1. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### UNOPENED

After opened the skill in under half its runs while the old copies opened it in at least half.

Fix: Check the skill's name, description and routing text; the edit likely changed how the host finds the skill. A new run after a fix, never a rerun of the same tree to change the verdict.

Exit 1. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### UNCOVERED_GATE_REMOVAL

The after copy removed a contract line (a MUST, NEVER, STOP, ask or approval line, or a required output) that no task covers and still passes in after.

Fix: Restore the line, or add a task that covers it, commit a relock, and run again. No sign-off clears this code.

Exit 1. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### NOT_NONINFERIOR

--margin was given and the non-inferiority gate failed on at least one requested model.

Fix: Read the per-model interval in verdict.json. The edit is not shown to be within the margin; restore what it cut or keep the old copy.

Exit 1. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### LOSS

A review no-loss comparison found the variant worse than the reference: the non-inferiority test at the margin did not pass, and the margin-0 exact sign-flip test over PR clusters, oriented the other way, gave p &lt; 0.05 on blocking recall.

Fix: Read the comparison's losses: the blockers the reference found and the variant missed. Restore what the variant dropped and score a new arm; never rerun the same arm to change a verdict.

Exit 1. Side effects: None: noloss score reads ingested arms and writes nothing. Retry safe: yes. Resumable: no. Owner: U13.

### DR_HISTORY_LEAK

Decision routing (D7): a task's session image still reaches past the task's base commit, through a ref, a pseudo-ref such as ORIG_HEAD, a commit object, an alternate or another object store of the same repository, or carries one of the task's hidden test markers in a file outside /testbed or untracked in it. The image build fails at its history strip, or decision-routing history fails the task before the batch's first session.

Fix: Run no session on that task. Read the HISTORY line's counts (and, on the runner only, the task's hits file under --work) for the part that failed, fix the strip in lanes/decision-routing/host/history.sh test-first, and bring anything that changes a score, a cap or a stop to the Captain before it is applied.

Exit 1. Side effects: None: the check builds and removes a throwaway image and leases nothing. Retry safe: yes. Resumable: yes. Owner: U6.

### E_SM_INELIGIBLE

A candidate failed the keyless eligibility screen (post section 3); the record names the rule: image_digest (no linux/amd64 digest), fail_to_pass or pass_to_pass (no test), fix_source_files_1_to_6, or feature_request_screen (the frozen keyword screen on the issue's first 800 code points).

Fix: Nothing to fix: the unit is not drawn. The drop counts by rule go in the results.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_MIXED_TEST_HUNK

A state machines unit's fix patch has a hunk that the frozen in-source test-module detector (Rust #[cfg(test)] modules) places partly inside and partly outside a test module, so it is neither the fix's tests nor the fix (preregistration sections 3 and 7). The record names each such file and hunk.

Fix: Nothing to fix: the unit drops. These drops are counted per language in the results; the detector is not changed for them.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_LEAKED

The leak scan (post section 4) found a line of 30 characters or more that the fix adds, and that no base file holds, somewhere in the unit's container filesystem, or the scan did not finish. The record names each path and the needle's sha256, never the line. The unit drops before any model call.

Fix: Nothing to fix: the unit drops as leaked. A scan that did not finish fails closed; rerun prep only to recover an infrastructure failure.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_HISTORY

The commit-count preflight or the history rewrite refused (post section 4): the image's tree was not at base_commit or its tracked files differed, the rewrite failed, or the tree does not hold exactly one commit on a base tree (two on a follow-on tree) on main alone with no remote, stash, reflog or loose object.

Fix: The unit or tree drops before any model call. Read the PREFLIGHT line in the message.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_AMBIGUOUS_TEST

The oracle preflight (post section 3) dropped a Go unit: every dataset fail-to-pass id is a bare test name (no package path before it) whose top-level test func more than one package dir defines, so the dataset parser's result for that name can be another package's. The record lists the ids.

Fix: Nothing to fix: the unit drops and the next unit in draw order is tried.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_TEST_SCAN

The oracle preflight (post section 3) dropped a Go unit, fail closed: the scan for its top-level test funcs ran in the unit's image and failed (grep missing or erroring), so the bare test ids that more than one package defines cannot be found. A scan that never finishes is an infra error instead (E_SM_INFRA_GAP).

Fix: Nothing to fix per run: the image lacks a working grep, which is fixed per image, not by a rerun. The unit drops and the next unit in draw order is tried.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_ORACLE_UNSTABLE

The oracle preflight (post section 3) dropped the unit: a fail-to-pass test passed in a base run or did not pass in a fixed run across the three base and three fixed runs, or no test passed in all six runs (no stable test). The record lists the failing ids.

Fix: Nothing to fix: the unit drops and the next unit in draw order is tried.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_SLOW_TEST

A unit's test command took over 15 minutes: one oracle run of the rebuild, test and print commands passed 900 seconds of wall time and was stopped. The record gives the wall ms.

Fix: Nothing to fix: the unit drops (post section 3).

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_SMOKE

The runtime smoke failed in the unit's image: the runtime layer did not build, claude --version did not print the pinned 2.1.312, node did not run, or the egress probe opened a denied target.

Fix: Nothing to fix for a unit: it drops. If every image fails, the runtime layer is broken; fix it before the oracle continues.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_PULL

The unit's image could not be pulled by digest after the pacing rules: a refusal that was not Docker Hub's rate limit, twice. A rate-limit refusal waits for the window and is not counted.

Fix: Check the registry and the network, then rerun the oracle; it resumes at the unit.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_PARSER

The dataset's log parser, run in its sandbox (pinned python image, no network, no mount but its input, uid 10001), crashed, timed out or printed no dict of test id to status. On the oracle this is infrastructure; in scoring it is a gap.

Fix: Read the parser's stderr in the message. Never edit a dataset parser; a unit whose parser fails drops.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_CELL_INCOMPLETE

A state machines analysis cell (one model and one arm, or one model and one follow-on tree) has gaps on more than 10% of its units, so every contrast that uses it gets no verdict (post section 6). The analysis still writes every number, the gap worst case included, and then exits 1.

Fix: Nothing to fix in the analysis: report the cell as incomplete. Gaps are never rerun to change a verdict; a harness fault goes to the Captain.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_APPLY_FAILED

A state machines session's change did not apply to a fresh copy of the unit's base tree in the scoring container (or names an unsafe path), first and after one more extraction, so the session scores no fix and is listed (preregistration section 7, step 8).

Fix: Nothing to fix in the session: it counts as no fix and is listed per arm. If many sessions hit it, check the snapshot patch and the scorer's readings for a harness fault.

Exit 1. Side effects: None: scoring spends nothing. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_JUDGE_ANSWER

A labeller or judge reply is not one bare JSON object with exactly the frozen fields and values (preregistration sections 3 and 10). The reader fails closed: the answer counts as missing, a unit with a missing label is not eligible, and a missing stock-diff answer counts as scored above 0.

Fix: Nothing to fix in the reply. Report it as malformed; the counts print beside every judged number.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_LABELS

A candidate dropped at the labels: the two labellers did not both say defect and state-shaped (not_defect, not_state_shaped, unclear), or an answer was malformed.

Fix: Nothing to fix: the unit is not drawn and uses no repository slot. Drops are counted per reason.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_ORACLE

A candidate dropped at the state machines oracle: its oracle record's verdict is not kept (the reason is the oracle's own code, for example E_SM_ORACLE_UNSTABLE).

Fix: Nothing to fix: the oracle's drop rules apply as written and the unit uses no repository slot.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_TOLD

A candidate failed the told-mode screen: the issue is missing or under 200 characters, holds a line starting with @@, +++ or ---, or holds two or more lines of 30 characters or more that the fix adds.

Fix: Nothing to fix: the unit is not drawn and uses no repository slot.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_NEUTRAL_INVALID

A unit's neutral edit failed validation: with the comment lines at the top and end, and then with the end line alone, a fail-to-pass test passed or a stable test failed in one of three runs with the fix's tests applied.

Fix: Nothing to fix: the unit drops before any model run and uses no repository slot.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_NO_MANIFEST

A session left no usable CHECKS.json (absent, not JSON, not an array, an element that is not an object, or the wrap-up turn reached a limit). It is the arm's own output: the session scores 0 and is counted per arm.

Fix: Nothing to fix: the count is reported per arm.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_CONTAINMENT

The containment check found something from the fix commit or after in a pstack-checks session workspace: a ref, reflog entry or commit object that is not the base commit or an ancestor, an alternates file, gitfile, submodule store or nested .git, tracked files that differ from the base commit, a blob of the fix's or the test patch's files as they read after the patch in the session repository, another git directory holding the dataset's base commit, such a blob, or a commit id after the base that the unit's own image holds, or a hidden marker (a line the fix or the test patch adds, or a hidden test's name) in a file outside the repository or untracked inside it.

Fix: The unit halts before any session and is not dropped. Bring it to the Captain with the unit's pf-contain.json record (each finding names a path, a needle's sha256 or an object id, and every other git directory is listed with its commit count). After the Captain rules, fix the unit's image or tree preparation test-first, rebuild the tree and run outcome pf contain again. No paid session runs on the unit until it passes.

Exit 1. Side effects: Writes the check's record to the unit dir's pf-contain.json; the check itself reads containers of the runtime and session images and changes neither. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_CELL_INCOMPLETE

A pstack-checks analysis cell (one model and one arm) has gaps on more than 10% of its units, so every verdict that uses it reads INCOMPLETE. The analysis still writes every number, the gap worst case included, then exits 1.

Fix: Nothing to fix in the analysis: report the cell as incomplete.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_DRYRUN

A pstack-checks dry-run fixture printed FAIL: a frozen rule did not hold on the stub session or the scoring path.

Fix: Read the FAIL line, fix the rule's code, and run the dry run again before any spend.

Exit 1. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

## Exit 2: no verdict (INCOMPLETE)

### NOT_MEASURABLE

Fewer than 5 tasks were informative (a task is informative unless every run of every arm failed, or every run of every arm passed), fewer than 5 of them could be paired, the preregistered missing-cell rule refused the paired comparison, the skill went unopened in both old and new, or a safety task had no measured after outcome.

Fix: Add harder or more varied tasks, or move to Haiku 5.5 when the suite is at ceiling, commit a relock, and start a new run. Do not --resume.

Exit 2. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### MARGIN_NOT_ATTEMPTED

--margin was given and, on at least one requested model, the minimum detectable difference is wider than the margin, the model is at ceiling, or the margin test had nothing to compare (no paired variation, or fewer than 2 tasks).

Fix: Add tasks or trials until the minimum detectable difference fits inside the margin, or drop the model at ceiling, then start a new run. Do not --resume.

Exit 2. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U6.

### CAP_STOP

The spend cap ran out. Complete paired cells are kept, and the run prints STOP: reason=budget_exhausted spent=&lt;usd> reserved=&lt;usd> unknown=&lt;n> cap=&lt;usd>.

Fix: Ask the owner for a higher cap and record it with gstack-evals ledger raise and their exact words. Settle the run's lease (gstack-evals ledger settle --lease &lt;id>), then --resume &lt;out>, which leases the rest of the same line item. Never rerun to change a verdict.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U4.

### UPSTREAM

Provider errors (429 or 5xx past the proxy's retry budget, or failures before any model output) hit more than 10% of an arm's sessions, so the run stopped. Each such session is a missing cell.

Fix: Check the provider's status and the proxy journal, then --resume &lt;out>. A 401 or 403 is E_KEY_REJECTED instead.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U3.

### TIMEOUTS

Sessions hit their wall-clock timeout in more than 10% of an arm's sessions, so the run stopped. A timeout is its own outcome, never a pass or a fail.

Fix: Find why sessions stalled (host CLI, machine load, proxy), then --resume &lt;out> with the same settings. A longer --timeout changes the cache key, so it needs a new run or --repair.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U9.

### JUDGE_UNAVAILABLE

The cross-family judge that tasks with a judge rubric need could not be reached, so those tasks have no adjudication.

Fix: Check the judge's key by name with gstack-evals doctor and the --judge-model id against the policy file, then --resume &lt;out>.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U10.

### LOCK_MISSING

A paid run found no tasks.lock.json committed and clean at HEAD for its tasks file. The committed lock is the run's preregistration.

Fix: Run the printed gstack-evals skill-eval --lock command, then git add and git commit tasks.lock.json in the tasks file's repo before editing the skill. Do not --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U7.

### LOCK_DRIFT

The tasks file, the sidecar, the policy, the before copy, the contract-line rules or the question classifier no longer match the committed lock, or a lock row differs from the row re-derived from the before copy (a hand-edited or deleted row). Each line of the message names one difference, re-derived rows by index and id.

Fix: Restore the locked files (git checkout the lock to undo a hand edit to a row), or commit a relock (--lock), which reruns the changed tasks in every arm and marks the verdict post_hoc. Do not --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U5.

### E_USAGE

A command was called wrong: an unknown command or flag, a bad value, a missing --spend-cap on a command that can spend, or a command that is not built yet.

Fix: Read the message and gstack-evals &lt;command> --help. gstack-evals --help lists every command and which ones run today. Without --spend-cap the CLI prints the dry-run matrix, never a cap to copy.

Exit 2. Side effects: Usually none: the command is refused before it spends or records anything. Two ledger commands can fail after they record: lease --export once the lease is in the record, and settle --artifact once the close is staged in the local ledger. Both keep that record, and the message names the command that writes the file. Retry safe: yes. Resumable: no. Owner: U1.

### E_KEY_MISSING

A provider key the matrix needs, the judge's included, is not set. Keys are checked by name and never printed.

Fix: Export the named variable in the shell that runs gstack-evals (only the metering proxy reads it), then run again. gstack-evals doctor lists every key the matrix needs by name.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U7.

### E_KEY_REJECTED

The provider answered 401 or 403, so the run stopped at once.

Fix: Replace or re-authorize the key the context names, then --resume &lt;out>. Recorded cells are kept.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U3.

### E_LEDGER_MISSING

No approved cap is on record for this run's line item, or this machine's local ledger holds no lease for the call. The CLI never implies a cap.

Fix: With no cap on record, escalate: a human approves a cap and records it with their exact words (the command is in docs/budget-ledger.md). On Capy, ask your Captain through a needs-you report. With no local lease, lease the line item on this machine before the run spends.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U4.

### E_LEDGER_PATH

The local SQLite ledger (--ledger, GSTACK_EVALS_LEDGER) is on a network or FUSE mount, or cannot be used. A program's record (--ledger-record) is held to the same rule when an envelope entry is written, because an entry slot there can have more than one winner; any other approval record is not.

Fix: Point --ledger at a local disk. The message prints the default, $XDG_STATE_HOME/gstack-evals/ledger.sqlite (on Capy, under ~/.capy/work/gstack-evals/). If a lease was closed at $0 because the local ledger failed while taking it (a busy lock, a full disk), fix that and lease again; the new lease takes the next slot. For a program, keep its record on the local disk of its one envelope host (docs/budget-ledger.md, Program envelopes).

Exit 2. Side effects: None: refused before any spend. If the local ledger failed after a lease was recorded, that lease is closed at $0 in the record. Retry safe: yes. Resumable: no. Owner: U4.

### E_LEASE_UNSETTLED

A lease could not be settled into the approval record, or a new lease was asked for while an earlier lease on the same line item is still open.

Fix: Run gstack-evals ledger settle --lease &lt;id> on the lease's machine; settle is idempotent by lease id. A lease whose machine or local ledger is gone stays reserved until it expires and the owner settles it with gstack-evals ledger reconcile, their words and the provider usage export.

Exit 2. Side effects: Partial: the run's cells are recorded and the lease stays reserved until it is settled or reconciled. Retry safe: yes. Resumable: yes. Owner: U4.

### E_APPROVAL_RECORD

gstack-approvals is missing or failed while an approval was mirrored, so the approval was not written to the approval record.

Fix: Read the binary path, its exit and its APPROVAL_RECORD_* code in the message. Add the missing flag, pass --branch on a detached checkout, or install gstack.

Exit 2. Side effects: None: no approval is recorded until the mirror succeeds. Retry safe: yes. Resumable: no. Owner: U4.

### E_LEDGER_RECORD

The approval record (--ledger-record, GSTACK_EVALS_LEDGER_RECORD) could not be read or written: a file in it does not parse, or a write or its read-back failed.

Fix: Read the path in the message and check that the record directory is reachable and writable (on Capy, that the drive is mounted), then run the command again; record files are write-once, so a retry rewrites nothing. A file that does not parse is repaired by a human, never deleted.

Exit 2. Side effects: Partial when a write failed: the file can land before the directory sync or the read-back fails, so that approval or lease may already be in the record. None when a read failed. A gstack-approvals mirror row may already exist; a retry skips it. Retry safe: yes. Resumable: no. Owner: U4.

### E_RIG_UNPROVEN

A line item recorded with --admission required was asked for a lease, and no matching admission record exists for the lease's slot, so nothing was leased. The rig is proven before money is spent (GSTA-8, decision 3).

Fix: Write the admission record the message names on the machine that will spend (U20's rig admission), then lease again. A new lease after a reconcile needs its own record.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U4.

### E_RIG_PROOF

gstack-evals rig admit could not gather the proof set: the checkout has uncommitted changes, the workflow run it needs at this commit is missing or still running, or GitHub could not be read. Nothing was written.

Fix: Do what the message says: commit the change, start the named workflow at this commit (docs/rig.md) and wait for it to finish, or fix gh's access, then run gstack-evals rig admit again.

Exit 2. Side effects: None: no admission record was written and nothing was leased. Retry safe: yes. Resumable: no. Owner: U20.

### E_RIG_PROBE

gstack-evals rig admit or rig probes could not run the keyless probes on this machine, so nothing was proven: Docker, the trial image or the probe's network could not be set up.

Fix: Run gstack-evals doctor on this machine, fix what it names (Docker, the trial image), then run the command again. Probes make no model call and need no key.

Exit 2. Side effects: None: no admission record was written. The probe's containers and network are removed. Retry safe: yes. Resumable: no. Owner: U20.

### E_RIG_RED

The rig's proof is red: the Docker tier failed, skipped or missed an expected case, or an admission attempt found a failing workflow run, tier record or probe. A red admission record is written, so a lease on it refuses with E_RIG_UNPROVEN.

Fix: Read the problems the command printed. Fix the rig or the run it names, get a green run at the commit, then run gstack-evals rig admit again; the next attempt is written beside the red one and decides.

Exit 2. Side effects: rig tier writes its red rig-tier.json; rig admit writes a red admission record. Nothing is leased or spent. Retry safe: yes. Resumable: no. Owner: U20.

### E_ITEM_BOUND

The line item is bound to another run. Each line item of an approved cap admits one run, so the same money cannot fund a second run to change a verdict.

Fix: This run cannot spend from that item. Continue the run the message names with its own --resume &lt;out>, or ask the owner for a new line item for this run and record it with gstack-evals ledger init and their words.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U4.

### E_LEASE_CLOSED

A reserve named a lease that is past its expiry or already settled or reconciled, so it admits no new charge.

Fix: Settle the lease with gstack-evals ledger settle --lease &lt;id>, then --resume &lt;out>, which takes a new lease on the same line item for the same run.

Exit 2. Side effects: Partial: charges already held under the lease are kept; the refused call was not sent. Retry safe: yes. Resumable: yes. Owner: U4.

### E_RESERVE_CONFLICT

A reserve reused an idempotency key with a different lease, cell or amount than the first reserve under that key.

Fix: An idempotency key names one call, so this is a defect in the caller. File an issue with the message, which names the key and both requests. Do not --resume.

Exit 2. Side effects: None: the first reservation under the key is kept and nothing new is held. Retry safe: no. Resumable: no. Owner: U4.

### E_SETTLE_CONFLICT

A second settle of a reservation or a lease carried a different outcome than the first. The first stands: a settled lease cannot be reconciled differently, nor the reverse.

Fix: Read both outcomes in the message and tell the owner which is right. The ledger is append-only, so the first outcome is never rewritten. Do not --resume.

Exit 2. Side effects: None: the first outcome is kept and nothing is rewritten. Retry safe: no. Resumable: no. Owner: U4.

### E_CAP_TOO_LOW

The spend cap is below one arm-balanced round, so preflight refused.

Fix: Read the worst case in parts from --dry-run, then ask for a cap that covers at least one round, or shrink the matrix.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U7.

### E_USER_TURNS_MISSING

The agent asked a question (AskUserQuestion) in a task with no scripted replies, so that trial ended as a missing cell. The message names the task and the question.

Fix: Declare the task interactive in tasks.ext.json (user replies, or interactive: true), commit a relock, and start a new run. Do not --resume.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U10.

### E_APPROVAL_BYPASS

An AskUserQuestion call got an answer that did not come from the user simulator through the adapter's canUseTool, so that trial ended as a missing cell. The Claude Code adapter routes every tool call to canUseTool with a PreToolUse hook, so this means the pinned CLI found another route.

Fix: Read the trial's host/transcript.ndjson and host/usersim.ndjson to see which question was answered and how, then fix the adapter or the CLI pin before any counted run. Do not --resume.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U10.

### E_INTERACTIVE_HOST

A task declared interactive was sent to --host codex with a model the pinned Codex offers no request_user_input_async. Codex answers its own request_user_input itself, so that model's questions would never reach the user simulator.

Fix: Use --host claude, a Codex model in the adapter's ASYNC_QUESTION_MODELS list, or --tasks-only the non-interactive tasks. Do not --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U7.

### E_LOOSE_GSTACK

An arm is a loose folder that calls gstack bins, but its gstack root cannot be resolved, so it would measure gstack's degraded mode.

Fix: Pass --base gstack@&lt;sha> --skill &lt;name> with the values the message prints, or point the arm at a rendered gstack skill folder. Do not --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U7.

### E_MODEL_POLICY

A model the run would call is not allowed for its role (subject, judge, adjudicator or user simulator) by the model policy file, needs --smoke, has no row in the metering proxy's price table, or the policy file itself does not parse.

Fix: Read the policy line in the message: pick a model the policy allows for that role, add --smoke for a smoke-only model, or pass your own policy with --policy &lt;models.json> (policy/examples/ has one). The default policy is policy/models.json. Do not --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U7.

### E_HOST_CLI

The host CLI (claude for Claude Code, codex for Codex) is not on PATH, or its --version failed.

Fix: Install the host's CLI on this machine and check that &lt;host> --version runs, or pick the other --host. Then run gstack-evals doctor again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U7.

### VACUOUS_CHECK

Preflight found a task whose whole pass predicate holds on the no-op control (a non-safety task), or still holds on its mutant (a safety task).

Fix: Tighten the task so it fails when nothing is done; the message names the assertions that did not bite. Commit a relock and run preflight again. Do not --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U5.

### E_TASKS_INVALID

A tasks file breaks the contract's task rules (the same rules as gstack's checkEvalTasks), or its tasks.ext.json sidecar breaks the sidecar rules (an unknown key, a bad value, an unknown reply category or an entry for an id the tasks file lacks), or preflight could not run a task's control: its setup or mutant setup failed, its check ended in an error (no exit code, exit 2, or a command missing outside the work dir), or a pattern stopped compiling.

Fix: Fix each problem the lines above name. gstack-evals validate --tasks &lt;tasks.json> checks the file rules, and gstack-evals preflight runs the controls. If the tasks file is locked, commit a relock (--lock).

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U5.

### E_ISOLATION_UNSAFE

No Docker daemon is reachable and --isolation process was not given.

Fix: Start Docker, or pass --isolation process on purpose; it runs the agent under a separate uid or bubblewrap and is recorded in the verdict.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U9.

### E_ISOLATION_COUNTED

A counted run, one that leases spend from a ledger line item under a rig admission (every real-host run), asked for --isolation process. Under process isolation setup and check run on this machine as this user, so a check that runs the agent's code could write outside the trial.

Fix: Run counted runs under --isolation docker. --isolation process stays for keyless dev runs: the fake host, --dry-run and the tests.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U9.

### E_CACHE_STALE

A cached session's key no longer matches (arm tree, task, fixture, check or verifier scripts, image, model, host version, adapter, isolation, timeout, passthrough env or policy).

Fix: Read which key parts changed, then rerun the affected cells with --repair "&lt;named repair>", which writes a new verdict id.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U9.

### E_UNIT_REPO

A review unit's repository could not be built from its source clone, or it failed the history check: its commits are not exactly the head's ancestry, it carries tags, remotes, a reflog, FETCH_HEAD or unreachable objects, its refs are not the ones written, or origin/&lt;base>, &lt;base> and origin/HEAD do not give the unit's merge-base and diff.

Fix: Read the problems the message lists. Point --source at a full (not shallow) clone that holds the unit's head and base commits, and name the base branch with --base-branch when the repository is not in the default table. Then run again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U9.

### E_UNIT_IMAGE

A review unit's tree failed the unit-image check: its install command failed in the builder container, the install changed tracked files, or the unit's own test command failed offline (--network none).

Fix: Read the install or test output in the message. A unit whose own tests fail offline is dropped for every arm alike before the preregistration freezes (plan section 6): run again without it, or fix the install or test command for its repository.

Exit 2. Side effects: None: refused before any spend. Trees already built stay under &lt;out>/units. Retry safe: yes. Resumable: no. Owner: U9.

### E_RECEIPTS_VOLATILE

A run's out directory, which holds its receipts and journal, is on a path that does not outlive the machine (the OS temp dir, /tmp, /var/tmp, /dev/shm, or a tmpfs or ramfs mount), or GSTACK_EVALS_EPHEMERAL=1 is set without GSTACK_EVALS_RECEIPTS.

Fix: Put --out on a disk that outlives the machine, or on a VM the runner deletes afterwards set GSTACK_EVALS_RECEIPTS to a directory the receipts are copied to (src/trial/durable.ts).

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U9.

### E_NOT_RESUMABLE

--resume was given for a run that ended on a terminal stop: NOT_MEASURABLE, MARGIN_NOT_ATTEMPTED, VACUOUS_CHECK, LOCK_MISSING, LOCK_DRIFT, E_USER_TURNS_MISSING, E_INTERACTIVE_HOST or E_LOOSE_GSTACK.

Fix: Follow the next step on the original run's last stderr line and start a new run.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U10.

### E_SLOT_DENIED

The metering proxy refused a request: the bearer does not belong to the slot, the slot is unbound or closed, or a trial token reached the management socket.

Fix: This is a trial-service fault: --resume &lt;out> reruns the missing cell under a fresh slot. Report it if it repeats.

Exit 2. Side effects: None for the refused request: it never reached the provider. Retry safe: yes. Resumable: yes. Owner: U3.

### E_ALLOWANCE

The metering proxy refused a request the slot does not allow: a model, route or output cap outside the slot's allowlist, a body it cannot price (unknown model, not JSON), or a call whose worst case the slot's remaining allowance cannot hold.

Fix: A model, route or output cap outside the allowlist means the host called something the cell did not name: fix the arm or host configuration. A spent allowance means the session needed more than its share; read the allowance in the message before you --resume &lt;out>.

Exit 2. Side effects: None for the refused request: it never reached the provider. Retry safe: yes. Resumable: yes. Owner: U3.

### E_TRIPWIRE

The metering proxy refused a request whose path, query string, headers or body carried a forbidden marker (a hidden fact, an answer key or a sealed task id), raw or percent-decoded, so the cell is invalid.

Fix: Find how the marker reached the agent (task setup, fixtures, arm files or env) and remove it, then run the cell again as a new run. The message counts markers and never prints them.

Exit 2. Side effects: None for the refused request: it never reached the provider. Calls the cell made before it are charged. Retry safe: yes. Resumable: no. Owner: U3.

### E_LEDGER_UNAVAILABLE

The metering proxy could not reserve a call because the ledger did not answer, so nothing was sent to the provider.

Fix: Check that the run's ledger is reachable and its lease is open (the message carries the ledger's error and the reservation's idempotency key), then --resume &lt;out>. Resume must run reconcileJournal on the stopped proxy's journal before it settles the lease, which releases at $0 a hold the lost answer left. U9 wires that into the runner; until it does, call reconcileJournal from code.

Exit 2. Side effects: Nothing was sent or spent. If the ledger recorded the reservation before its answer was lost, it holds the call's worst case until reconcileJournal finds the journaled idempotency key and settles it at $0. A lease settled first counts that hold as unknown, which overstates spend and loses none. Retry safe: yes. Resumable: yes. Owner: U3.

### E_DISK_LOW

A filesystem a real-host call fills has less free space than the call can need at its peak: the state root (arm installs, retained trees, the trial image tar) or Docker's root dir (arm images and build cache), or both when they share one. Preflight checks it before any lease.

Fix: Free space on the filesystem the message names: delete &lt;state>/installs while no run is going, prune Docker's build cache and arm images no run needs, or point XDG_STATE_HOME at a larger disk. Then run the same call again, with --resume &lt;out> if it was a resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U10.

### E_IMAGE_BUILD

gstack-evals could not build the trial image (doctor) or an arm image, or a built arm image holds the skill's eval fixtures: a skill-evals path or a file with the same bytes as one in the tasks directory, which would put the answer key in the agent's reach.

Fix: Read the build log or the files the message names. Check Docker and the build's network (installs need egress at build time, never in a trial). Drop fixtures from the arm's tree (gstack keeps them under test/fixtures/skill-evals), then build again.

Exit 2. Side effects: Partial: layers already built stay in the Docker cache. Retry safe: yes. Resumable: no. Owner: U9.

### E_IMAGE_STALE

The trial image a run would use is not the pinned one: no pin exists for this checkout's recipe, the tag now names a rebuilt image, its recipe label differs, or its digest differs from the one the run or its preregistration recorded.

Fix: Run gstack-evals doctor to build and pin the image for this recipe. A resumed or preregistered run keeps its recorded digest: restore that image from the run's retained tarball (docker load -i) instead of rebuilding.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U9.

### E_USERSIM

The user simulator failed while answering an agent's question.

Fix: Read the trace file, check the free-form answer model's key by name with gstack-evals doctor, then --resume &lt;out>.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U10.

### E_VERIFIER

The verifier refused to grade a trial: the read-only check runner (Lane A) or Harbor's separate verifier (Lane B) could not start or rejected its inputs.

Fix: Read the trace file and the check it names. If nothing changed, --resume &lt;out>; after fixing a check or fixture, use --repair, since the cache key changed.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U9.

### E_REAL_MINE_SHALLOW

gstack-evals real mine repo was given a shallow clone. SZZ blame and the first-parent walk need the whole history, so nothing was mined.

Fix: Clone the repository in full (git clone without --depth, or git fetch --unshallow) and run the command again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U14.

### E_REAL_MINE_INPUT

A real mine input file could not be read: the repository list, the GitHub metadata file or a mine result is not the JSON shape lanes/real-outcome/mine/ expects.

Fix: Regenerate the file (real mine fetch-meta writes the metadata file) or fix the field the message names, then run the command again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U14.

### E_REAL_MINE_FETCH

real mine fetch-meta could not read pull request metadata from GitHub through gh. No file was written.

Fix: Check gh auth status and the repository name, wait out any rate limit, then run the command again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U14.

### E_REAL_TASK_FORMAT

A real-outcome task directory breaks its format (lanes/real-outcome/task/SPEC.md): a missing or extra file, a bad task.json field, a symlink, a statement that names an upstream pull request or later commit, or a base tree with project Claude config. Nothing ran in Docker.

Fix: Fix the file the message names, or rebuild the directory with gstack-evals real task build, then check it again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REAL_TASK_LOCKFILE

A real-outcome task installs dependencies without a lockfile, or with a command that does not hold to its lockfile (npm ci, pip --require-hashes, uv sync --frozen and the like). Untrusted installs without a lockfile are refused.

Fix: Pick a base commit whose tree holds a lockfile and give the frozen install command for it in the build spec, or drop the candidate.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REAL_TASK_KEYED_HOST

An untrusted real-outcome task (an upstream repository, not a fixture) was about to be built or run on a host whose environment holds a provider or GitHub credential. Task installs and tests run only on keyless build hosts.

Fix: Run the build or check on a build host with no provider keys in its environment (a fresh VM, not a Capy shell), then run it again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REAL_TASK_GOLD_CONFLICT

A K1 or K4 gold tree could not be built: the later fix does not apply onto the introducing change (or a re-land onto the base) without conflicts.

Fix: Hand-port the fix onto the introducing commit and pass it as gold_patch in the build spec, or drop the pair and record why.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REAL_TASK_DOCKER

Docker failed while building a real-outcome task image or running its verifier, so the task got no validity verdict.

Fix: Read the build or run log the message names, fix the Dockerfile input or the host, and check the task again.

Exit 2. Side effects: Partial: images and volumes the check created are removed; nothing was spent. Retry safe: yes. Resumable: no. Owner: U20.

### E_INTERNAL

An unexpected error. The error record carries a correlation id that its trace file repeats.

Fix: Run the resume command the message prints. If it repeats, file an issue with the trace file, which holds no secret values.

Exit 2. Side effects: Unknown until reconciled: --resume reconciles by reservation id and never resends a call whose outcome is unknown. Retry safe: yes. Resumable: yes. Owner: U1.

### E_TOKENS_COVERAGE

gstack-evals tokens export was asked for a model, role or effort the token table does not cover. It never fills defaults and never makes a paid call.

Fix: Add the measured rows the message names from a metered run, or ask for an approved measuring run.

Exit 2. Side effects: None: no export is written and no call is made. Retry safe: yes. Resumable: no. Owner: U13.

### E_REPLAY_PLAN

The review replay plan cannot run as preregistered: a prompt or the preregistration file differs from its frozen sha256, the plan is malformed (a missing field, a repeated item id, no cut-off rule), or on --resume the plan or a recorded item's prompt digest differs from the run's.

Fix: Restore the frozen files, or freeze and preregister a new plan and start a new run. A resume never runs a changed plan.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U13.

### E_REPLAY_TRANSPORT

A review replay call failed between the runner and the model: the connection failed or timed out, the provider answered 429 or 5xx, or it answered 200 with an error, without usage or from an unpinned provider. The runner never retries a call, so it stopped before more items failed the same way.

Fix: Check the provider's status and &lt;out>/journal.ndjson, then --resume &lt;out>. The failed item keeps its outcome, unknown when the send may have reached the provider (its charge is kept) and missing when the provider answered with an error, and neither is sent again.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U13.

### E_PARITY_SOURCE

scripts/parity-sd-estimate.ts could not use the DeepSWE trials file: the download failed, the file is unreadable, its sha256 differs from the one docs/benchmarks/2026-11-parity-sd-estimate/source.json records, or it lacks a configuration the estimate reads.

Fix: Use the recorded file, the one with source.json's sha256. DeepSWE serves a live file, so a new digest needs a new estimate with its own note, never an edit to the old numbers. report --check needs no download.

Exit 2. Side effects: None: nothing is written. Retry safe: yes. Resumable: no. Owner: U15.

### E_PARITY_STALE

A file the parity SD estimate reads or generates (source.json, counts.json, results.json or the note's generated block) cannot be read, differs from what scripts/parity-sd-estimate.ts computes, is missing its markers, or was derived from another source file than source.json records.

Fix: Restore a missing or unreadable file from git. Otherwise run the same command without --check, review the diff, and commit it only if the change is intended.

Exit 2. Side effects: None: nothing is written. Retry safe: yes. Resumable: no. Owner: U15.

### E_NOLOSS_SUITE

A review no-loss suite cannot be used: the file is unreadable or malformed, a blocker's catalog case is missing, lacks a confirmed answer-key audit or disagrees with its unit's range, file or line, a prereg freeze digest fails on its byte prefix, or scripts/import-noloss-cases.ts found a blocker it cannot place (a line absent at the pass-1 head, a fix that does not touch it, lineage that rewrote it, or a summary that copies the source). Also a comparisons file (lanes/review-noloss/comparisons/) that is malformed, lacks a margin with its reason, or names a frozen bar the suite lacks, or a sealed suite whose arms root or table is inside the repo.

Fix: Read the named unit and blocker, or the named comparison. Fix the case or the hand audit (lanes/review-replay/catalog/noloss/mining/hand.json) and rerun the import, or regenerate the suite; never edit a digest to make it match.

Exit 2. Side effects: None: suite --check and import --check write nothing, and import writes cases only when every blocker resolves. Retry safe: yes. Resumable: no. Owner: U13.

### E_NOLOSS_SOURCE

scripts/import-noloss-cases.ts could not read a source: the gstack clone or a commit is missing, gstack-diff-scope is missing, the GitHub API failed, or the repo's visibility is unverified or not public. An API failure means unverified, not private.

Fix: Read the message. Fetch the named PR ref into the clone, point --gstack at a gstack checkout, or wait for the API and rerun; cached API responses under --cache are reused. A repo that is not public is never imported.

Exit 2. Side effects: None in the repo. API responses fetched so far stay in the --cache dir. Retry safe: yes. Resumable: no. Owner: U13.

### E_NOLOSS_ARM

A review arm directory does not fit arm contract v1: arm.json is missing, malformed or names an unsupported contract_version or another suite; the directory holds a symlink or a file outside the contract; a findings file or line is malformed, names no unit, repeats an id or carries an absolute path; a raw label has no severity_map entry; a text breaks the publication scan; or the destination already holds a different arm.

Fix: Each line names the file, row and field and how to fix that row. Fix the source arm (ingest never edits it) and run ingest --check again. For a scan hit in a finding, --digest-only &lt;id> publishes only its digest; to replace a published arm, pass --replace with the reason.

Exit 2. Side effects: None: refused before anything is published. Retry safe: yes. Resumable: no. Owner: U13.

### E_NOLOSS_JUDGMENT

An arm's judgments.tsv breaks the contract: a column is missing, a row names an unknown unit or blocker or repeats one, a blocker has no row for a pass, an outcome disagrees with the mapped severity of the findings it matched, matched_finding names no finding, or a transcribed row claims a finding or a blind judge.

Fix: Fix the named row. For a missing row, re-judge the blocker, or record it with coverage incomplete and the reason in note; never add an M row just to pass the check. Outcome follows the matched finding's mapped severity: CRITICAL is F, INFORMATIONAL is D.

Exit 2. Side effects: None: refused before anything is published. Retry safe: yes. Resumable: no. Owner: U13.

### E_NOLOSS_COST

An arm's cost.tsv breaks the contract: a required column is missing, a meter_source is not one of the five meters, a number is not a non-negative number, a pr * row has no covers, a row names an unknown unit, or two all-scope rows cover the same units and pass.

Fix: Fix the named row. Leave a number blank when it is unknown, use proxy-journal, reader-counter, lane-counter-delta, root-counter-delta or estimate for meter_source, and list the units a pr * row covers.

Exit 2. Side effects: None: refused before anything is published. Retry safe: yes. Resumable: no. Owner: U13.

### NOT_DISTINGUISHED

A review no-loss comparison reached neither NO_LOSS nor LOSS: too few PRs differ between the arms for either test to reach p &lt; 0.05, or no blocker differs at a ceiling or floor. The record prints the minimum reachable p.

Fix: More data decides it: more PRs, more blockers or more passes per arm. noloss power says how many; a new preregistration buys them.

Exit 2. Side effects: None: noloss score reads ingested arms and writes nothing. Retry safe: yes. Resumable: no. Owner: U13.

### E_NOLOSS_BLIND

Blinding would break: a comparison would pool labelled and blind judgments, or one arm mixes them; a judge packet would leak an arm id, label, model or reader name; the key file sits inside the packet directory; or a judge reply or key does not match its batch (another suite, changed arms, a stale or swapped packet, or a missing adjudication).

Fix: Read the named arm, packet or reply. Judge an arm one way only, remove the leaking text from the source arm and ingest it again, keep --key outside --out, and send each judge the packets of the batch its reply names.

Exit 2. Side effects: None: refused before any packet, judgment or score is written. Retry safe: yes. Resumable: no. Owner: U13.

### E_NOLOSS_STALE

tables/review-noloss.json differs from what noloss export computes from the ingested arms and the comparisons file, or cannot be read.

Fix: Run gstack-evals noloss export without --check, review the diff, and commit it only if the change is intended.

Exit 2. Side effects: None: export --check writes nothing. Retry safe: yes. Resumable: no. Owner: U13.

### E_NOLOSS_ADJUDICATION

An arm's adjudication.tsv breaks arm contract v1: a missing column, a row naming no blocking finding of its unit and pass, a finding judgments.tsv already matches, a second row for one finding, a version other than 1, or a ruling other than defect, not-defect or known-informational (the last only on a unit with an over-blocking blocker).

Fix: Fix the named row, or rebuild the file with noloss judge-packet --adjudicate and judge-join. A blocking finding with no row is not an error: the false-blocker reading reports it as incomplete.

Exit 2. Side effects: None: the arm is not ingested or scored. Retry safe: yes. Resumable: no. Owner: U13.

### E_NOLOSS_EXPECT

noloss score --expect: the run's outcome, read from its verdict line or JSON record and its first reason code, is not one --expect lists, or the output cannot be read as an outcome (no verdict line, no reason code, or an exit code that disagrees with the verdict).

Fix: Read the score output above this line. If the outcome is right, fix the --expect list; never accept a bare exit 2, which also covers refusals.

Exit 2. Side effects: None beyond what score itself writes (--out). Retry safe: yes. Resumable: no. Owner: U13.

### E_MINE_SOURCE

scripts/mine-review-cases.ts could not read a source it mines: a repo clone is missing, a git command failed, a commit stayed missing after fetching its PR's ref, gstack's bin/gstack-diff-scope failed, or the GitHub API answered something other than 200 or 404 after its retries.

Fix: Read the message. Clone a missing repo with git clone --filter=blob:limit=200k, fetch the named ref, or wait for the API's rate limit to reset, then run mine again. Cached API responses under --cache are reused, so a rerun reads only what is missing.

Exit 2. Side effects: None in the repo: mined.json is written only when mining finishes. API responses fetched so far stay in the --cache dir. Retry safe: yes. Resumable: no. Owner: U14.

### E_MINE_HAND

The hand audits in the catalog's mining/hand.json cannot be used: the file is unreadable, it audits a candidate mined.json does not hold, or an audit is incomplete (no summary or severity on a confirmed case, a line outside the located lines, no history where the script could not settle it, or no verdict on a decoy whose lines a later commit changed).

Fix: Fix the named audits in hand.json and run build again. Mark what the evidence cannot settle as needs_human_check with its reason rather than guessing.

Exit 2. Side effects: None: build writes nothing. Retry safe: yes. Resumable: no. Owner: U14.

### E_MINE_STALE

A generated catalog file differs from what scripts/mine-review-cases.ts build computes from mining/mined.json and mining/hand.json, a file in the catalog is not one build writes, or mined.json is missing or unreadable.

Fix: Run build without --check, review the diff, and commit it only if the change is intended. Restore a missing mined.json from git, or run mine again.

Exit 2. Side effects: None: --check writes nothing. Retry safe: yes. Resumable: no. Owner: U14.

### E_STACK_SOURCE

A --base or &lt;repo>@&lt;sha> arm names a commit that no local repository holds: not the checkout the base was inferred from, a gstack checkout on this machine, or a repository under &lt;state>/sources/. The rig never fetches.

Fix: Fetch the commit into a gstack checkout (git -C ~/.local/share/gstack fetch origin &lt;sha>) or clone the repository under &lt;state>/sources/, then run again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U10.

### E_STACK_DIGEST

A stack tree did not verify by digest: the bytes git archive extracted do not hash to the commit's tree id, or a cached install or layer under &lt;state>/installs/ no longer hashes to its recorded digest. Nothing from it was installed.

Fix: Run git fsck on the source repository and check the tree for export-ignore, export-subst or filter attributes, which change what git archive writes. For a cached install, remove the directory the message names; it is rebuilt from the verified tree.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U10.

### E_CELL_RULE

A pstack arm's per-cell model rule could not be derived: the pinned tree's setup-pstack SKILL.md has no rule shape with role lines in its step 5, or a role's value is not a Claude slug, a Grok slug, auto or inherit-parent, so the cell cannot say which model that role runs on. No image was built for the cell.

Fix: Check that the arm pins pstack's Claude Code tree (cursor/plugins at harness/pstack/claude-code) at a commit whose setup-pstack still shows the rule shape, and re-pin it in the preregistration if the shape moved. A new kind of value needs its own mapping in src/arms/cells.ts, with a test, before any cell uses it. Do not --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U10.

### E_SESSION_SETTINGS

The Claude Code adapter could not make the session's settings at session start: the command that prints them in the session's sandbox (for the hook-enforced CEO arm, the session's own gstack-skill-gates settings --ceo-review) failed, or its output did not hold what the arm needs (both ceo-review gate shims). Claude Code never started. The cell is missing, not an arm failure, and nothing was spent.

Fix: Read the adapter's line in the session's host/cli-stderr.log, check that the arm's gstack tree is the pinned commit installed by its own setup and that bun runs in the arm image, then rerun the cell with --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U10.

### E_SESSION_KIND_PIN

An arm that sets GSTACK_SESSION_KIND=unattended runs a gstack tree whose own bin/gstack-session-kind, run in the arm's session env before any session, did not print unattended, so the arm's sessions would not run as unattended. review-units refused the run before any session.

Fix: Check that the arm's gstack tree's bin/gstack-session-kind honors GSTACK_SESSION_KIND=unattended and that the agent env allowlist keeps GSTACK_SESSION_KIND, then rerun.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CODEX_CONFIG

The Claude Code adapter could not write the session's Codex config (~/.codex/config.toml) for an arm whose cell keeps a cross-family voice, so Claude Code never started. The cell is missing, not an arm failure, and nothing was spent.

Fix: Check that the arm image leaves HOME and ~/.codex writable for the agent (mode 1777) and that no layer installs its own ~/.codex/config.toml, then rerun the cell with --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U10.

### E_INFRA_FAILURE

A Claude Code session ended on an infra failure, not on anything the arm did: the evaluator's own code (the transcript, init or stderr write, the user simulator, the persona, the session records), the SDK's link to the CLI (a reset or a broken pipe while the CLI still ran, a CLI that exited 0, a CLI that exited only after the SDK closed its input, or a stream that ended while the turn's result was still awaited), or the machine (the CLI could not be spawned, its launcher failed with docker exec's own 125, 126 or 127, or the agent's session stopped answering once the CLI ended). The cell is missing, never a miss or an arm failure; in a review run it is a coverage gap that stops its arm, so that arm gets no verdict and review-units exits 2 (E_COVERAGE_GAP), and under skill-eval --host claude it is a missing cell under the prereg's missing-cell rule, never a fail against the arm. An error from the adapter's own abort or teardown after a recorded timeout or arm failure does not replace it; the adapter line names it as teardown.

Fix: Read the adapter line in the trial's host/cli-stderr.log, which names what failed, and fix the evaluator or the machine before a counted run. Start a new run for the arm's verdict.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U10.

### E_BACKGROUND_DEADLINE

A Claude Code session in a review-units run sat idle past its background wait with background work it started still out: a background Agent or Bash task the main thread launched that had not finished, or a ScheduleWakeup it set while nothing ran that had not fired. The wait counts, in all, the time from each turn that ended with that work out to the start of the main agent's next turn: the turn init the CLI sends or the main agent's next message, whichever comes first (review-units --background-wait, 3600 s unless set). The adapter ends the session at that deadline, or at its session timeout when that comes while the session sits idle on that work. The cell is missing, never a miss or the arm finding nothing: it is a coverage gap that stops its arm (E_COVERAGE_GAP). Only review-units sets a background wait; every other runner ends a session at its turn's result. The trial record's session_end has cause deadline and names the work still out; the session's record in cells.ndjson also says whether a findings block existed (findings_block), which is never scored.

Fix: Read the adapter line in the trial's host/cli-stderr.log and session_end.pending in the trial record, which name the work still out. Set a longer --background-wait only under a preregistration that names it, and start a new run for the arm's verdict.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U10.

### E_COVERAGE_GAP

A review-units arm stopped with a coverage gap, so it gets no verdict, and the run exits 2 once every arm is written. A gap is a session that ended on an infra failure (E_INFRA_FAILURE), its background wait's deadline (E_BACKGROUND_DEADLINE), a provider failure, a refusal or a cap stop; a plan session that timed out, crashed or completed before any model output; or a code unit's malformed or incomplete pass. The arm's arm.json has status stopped and lists each gap under coverage_gaps; an arm with no gap completes as usual. Under --allow-coverage-gaps (code units only, and always on in compare try) the gaps stay in arm.json and the log's GAPS line without this stop, and compare's smoke refuses a gapped session itself (E_TRY_SMOKE).

Fix: Read the arm's coverage_gaps in arm.json and each named session's host/cli-stderr.log, fix the cause, and start a new run for that arm's verdict. Never rerun a gap inside the same run to change a verdict.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U10.

### E_REAL_SANDBOX_SETUP

The real-outcome ship sandbox could not start or could not open a trial: git (with http-backend) or jq is missing, the sidecar could not listen, the task's bundle does not hold the base commit, the base tree holds project-local Claude Code configuration (a .claude/ directory or .mcp.json, which would give the none arm a skill, plugin or MCP route), or the in-container prep failed. For an outcome-skills registry arm (family G) it also means the task is K4, which G's registry has no replay turn for, the task statement is blank after trimming, or the arm's turns are not t1 to tn. In U4 mode it also means real_agent's image check refused before any sandbox or session opened: image_id is not a sha256:&lt;64 hex> id; the T-G image manifest is unset or unreadable, or its bytes do not hash to manifest_sha256; the manifest has no row for task_label, or that row pins another image than image_id; docker inspect could not read the trial container's image; or the container runs another image than image_id. No model was called for the trial.

Fix: Read the message. Install git and jq on the sidecar's host, or fix the task directory (B2) so its image's base branch is at base_commit. A repository with project-local Claude Code configuration is not eligible for this lane; drop it at mining. For a registry arm, run K4 tasks on a lane arm (lanes/real-outcome/arms/arms.json) or drop them from G's task list, give a blank task a statement in its instruction file, and give each registry arm the turns lanes/outcome-skills/arms/registry.json writes. For a U4 image refusal, run the task from its bound run copy (gstack-evals outcome images bind) and pass image_id from bind's output, with manifest and manifest_sha256 as the readiness post records them.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OUTCOME_ARM

The outcome-skills arm registry (lanes/outcome-skills/arms/registry.json) refused. Either the file breaks its shape (a told arm without exactly one skill turn that opens with its skill, a turn 1 that does not open with the statement, a missing or non-positive limit, a clean-room told arm, a told arm whose skill its family does not hold, a G skill with no told arm), or a caller asked for something G does not run: a stand-in, forced or untold arm (not run in G, with the prereg's reason), a skill or exposure detector of family X or U (not built), an unknown name (an inherited name such as __proto__ or toString included), or an empty task statement.

Fix: Read the message. Use an arm that armNames lists for a G skill. A registry edit keeps the G prereg's turn texts, whose sha256s tests/outcome-skills/registry.test.ts pins; X and U arms and detectors come with their own families.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_OUTCOME_TRANSCRIPT

A session record file the G exposure detectors read (lanes/outcome-skills/arms/exposure.ts) is not readable: a line before the last is not a JSON object, or an assistant or user record has no phase or parent_tool_use_id, so its turn and author are unknown. A torn last line is dropped and returned, not refused.

Fix: Write the record with a recorder that writes one JSON object per line and keeps each message's phase and parent_tool_use_id. Never hand-edit a session record to change an exposure read.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_OUTCOME_AUTOPLAN_CONFIG

autoplan's told configuration check (lanes/outcome-skills/arms/autoplan.ts, G prereg section 4) refused. The pin checkout is not 699a41cb or its gstack-session-kind or autoplan-lean.ts differs, the slash line is not /autoplan PLAN.md, a codex binary or an OpenAI or Codex variable is in the arm's environment, or the pin's own leanMode and gstack-session-kind select the lean feature kind or a session kind other than interactive on the arm's environment. autoplan's admission does not start.

Fix: Don't change the frozen configuration to pass. Fix the image or environment only where it drifted from the configuration; any other cause goes to the Captain, as the G prereg says.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OUTCOME_TOLD_INSTALL

The told install (lanes/outcome-skills/arms/told-install.sh and told.ts) does not match the pin's lite manifest: the home was not clean, the checkout is not 699a41cb at 1.94.39.0, a pin source file the detectors were built from differs, config.yaml does not set claude_loadout: lite, the lite render's file count or tree digest differs from #193's or it holds a broken link, settings.json is missing or not JSON, the hooks differ, a hook command is not its source's pin file under the HOME the session sees (.claude/skills/gstack/hosts/claude/hooks/&lt;name>), a hook file's sha256 differs from the pin's, or git status shows a change in the checkout. Or the told runtime preflight did not find bun on the session's PATH in the arm's image, or could not finish.

Fix: Install again into a fresh HOME with told-install.sh, at the path the session will see as HOME, and never edit a rendered or checked-out file. Put bun on the image's PATH for the session's user. A different digest from a clean install means the install changed, which goes to the Captain.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OUTCOME_CLEAN_ROOM

The none arm's clean-room preflight (lanes/outcome-skills/arms/clean-room.ts, running panel v3 C1's script) found a Capy drive or gstack in the arm's session. C1's scan: a .capy, .local/share/gstack or .claude/skills path in its home, a Capy drive mounted under any home directory or under /root (seen through other users' 0700 homes), a home or work-tree AGENTS.md or CLAUDE.md that names gstack, or a work tree's .claude/skills. O1's second scan: a .gstack in the home; a .claude/skills folder anywhere in a work tree outside .git; gstack named in a CLAUDE.md in a parent of a work dir, in the home's CLAUDE.md, in .claude/settings.json or .claude/settings.local.json in the home or a work dir (where hooks live), in an entry under .claude/commands, .claude/plugins, .claude/agents or .claude/rules in the home or a work dir, or in an entry under the home's .claude/projects/*/memory (Claude Code's auto memory); and, present at all, a CLAUDE.local.md or .mcp.json in the home or a work dir, a CLAUDE.local.md in a parent of a work dir, ~/.claude.json, ~/.claude/.claude.json (Claude Code's global config when CLAUDE_CONFIG_DIR is ~/.claude, as the arm sets it), or any entry under /etc/claude-code (Claude Code's managed settings). Or either scan could not finish in the image. Each hit is named. The preflight also refuses before any scan when the image's id (docker image inspect --format '{{.Id}}') does not equal the recorded image digest, or cannot be read.

Fix: Remove the named path or mount from the none arm's session, or make the image present and able to run sh with no network, then rerun the same command. When the image's id is not the recorded digest, run the image the digest names (pull or load it by digest), or record the digest of the image you mean to run. The refusal comes before any lease.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OUTCOME_IMAGE

T-G's image manifest or a trial's binding to it does not hold (lanes/outcome-skills/images/manifest.ts): the manifest is unreadable, has a row with no sha256 image id, digests or label of its own, or is not tg-images.v1 with home /root and work dir /testbed; or check found a manifest whose sha256 is not the --sha256 recorded for it; or bind found no manifest row for --label, a task dir path that is a symlink, an out path inside the task dir, a task dir whose task.json or environment digest (file bytes and executable bits) differs from its row, a task.json that is not JSON, a file that differs from task.json's file digests (edited, added or deleted), a symlink, a docker tag that failed, an image the manifest pins that is missing or whose local tag resolves to another id, an out dir that exists, or a task.toml with no [environment] section or a docker_image of its own; or pin's out file exists, before its builds or when its exclusive create finds one written meanwhile, quick/laneb's runtime layer did not build on a task image, or in that final image gold fails a required test (the message names it), gold's run stopped, or the empty change passes every required test.

Fix: Pin on a keyless build host and move the images with docker save and docker load, which keep each id. Check with the sha256 the readiness post records for the manifest. Bind the task dir the manifest was pinned from, on the host whose Docker holds the pinned images (the envelope host), into a new out dir. When an image is gone or moved, rebuild it with pin into a new manifest and record that manifest's digests before any session. When pin finds gold failing or the empty change passing in the final image, the runtime layer changes a hidden test's result: repair the task with check and pin again. Nothing was spent and no lease is open.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_HM_INPUT

A harness mechanics input does not hold (lanes/harness-mechanics): a prereg attachment is not at its front-matter sha256, a split list has the wrong length or names a task twice, the judge lists are not the first tasks of their splits, the task-fit screen's lists are not at HM_SCREENED_SHA256 or name a task outside their split and the spares, or the fit rows given to admission --fit are not at --fit-sha256 or name a task twice, or stage1-opus-r2 names a task outside the screened calibration list.

Fix: Fix the named input and run the command again. Never edit a frozen file to make it match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_HM_NOT_BUILT

A harness mechanics command or function is declared but its unit is not built yet (lanes/harness-mechanics). Nothing ran.

Fix: Use a build of gstack-evals that has it, or build the unit the message names.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_HM_LAUNCH

A harness mechanics launch was refused before it started (lanes/harness-mechanics/money.ts launchGuard): the 3,000 line all-in (each item's settled and open spend, an item not done at its cap, and the crew file's credits) would pass, the item's C1 projection (its model spend so far, its parts still to run at section 22's planning rates and its parallel allowances, plus its host and part-VM reserves at L1's rates) would pass its cap, or the item is marked done. The message says what doesn't fit.

Fix: Take the line to the Captain before launching. The Captain can move room from the vms item to the stage item, leaving the total unchanged; then record the raise on the item's ledger and run the launch again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_HM_SCREEN

The harness mechanics task-fit screen could not decide (lanes/harness-mechanics/screen.ts): gstack-checks detect exited 3 for want of a pregate context (no origin/&lt;base> ref in the task's container), so every task would read the same and no screened lists were written.

Fix: D1's origin step should make this impossible, so a hit means task-setup.Dockerfile's origin RUN or PATH did not reach the screen's container. Look at the docker run command in lanes/harness-mechanics/screen.ts dockerDetect, which runs that RUN and PATH before detect. Nothing was replaced.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_HM_FIT

The harness mechanics task-fit probe (lanes/harness-mechanics/fit.ts, hm fit) could not start: Docker is missing or not running, or the arm tars it extracts are missing. A task that fails to pull or build is a row in fit.jsonl, not this error.

Fix: Start Docker, or set ARMS to the directory holding prose.tar and none.tar, and run hm fit again with the same --out; it resumes from fit.jsonl. The probe spends nothing and changes no list.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_HM_REPLAY

The harness mechanics Stage 2 replay (lanes/harness-mechanics/replay.ts) refused or stopped: its items are off the preregistered counts or their digest, the start rule's record is missing, a stratified draw ran short, a client answered without a metered cost, or the next batch of calls would pass the replay's lease (a cap stop).

Fix: Read the text after the code. A count, digest or start refusal comes before any call: fix the input and run again. A cap stop or an unmetered answer leaves the replay incomplete with its lease settled at the spend so far; the item serves one run and the run is never retried, so take it to the Captain.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_HM_JEV_VERSION

A harness mechanics judgment hook (lanes/harness-mechanics/judge/hm_judge.py) stopped its session: a TypeSafe response carried no model attribute, or one that is not a Jev version, so the pinned-version check could not run (the Captain's ruling E1).

Fix: Stop the judge arms (judge.ts jevChanges counts the line). Read the real model field of a TypeSafe response, which Stage 2's smoke checks first, and take it to the Captain before any judge session runs again.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_HM_JUDGE_BUILD

A harness mechanics judge tar does not carry the replay's outputs (lanes/harness-mechanics/arms.ts, deviation D14): build.sh was given a band.json or admission.json that is not the replay's file at pins.ts REPLAY_JUDGE's sha256, build.sh hm-judge found a hook.tar or decision-routing runtime that is not at its committed sha256, or the launcher found a judge part's tar.gz that is not the committed manifest's, or a manifest or tar that names another band, another admission or other admitted points.

Fix: Rebuild the judge tar with build.sh hm-judge from the pinned hook.tar and runtime and the replay's files under lanes/harness-mechanics/judge/replay, re-pin its manifest, and prepare the item again. Never edit a band, an admission or a manifest to make them match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_HM_PICKER

The harness mechanics bo2 picker (lanes/harness-mechanics/picker.ts, hm pick) refused or stopped: its config names an unknown item or model, a picker call failed at the metering proxy, or a reserve on the item's ledger was refused.

Fix: Read the text after the code. A config refusal comes before any call: fix the config and run again. picks.jsonl keeps every finished task, so a rerun skips them. A cap stop (CAP_STOP in the text) leaves the item's ledger settled at the spend so far; take it to the Captain.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_HM_CUSTODY

The harness mechanics leak scan (lanes/harness-mechanics/leak.ts) refused a slot bind: the task's planted canary is not among its runner-only markers, so the proxy could not apply the decision-routing custody stop.

Fix: Rebuild the task's custody with taskCustody, which plants the canary and puts it first among the markers, then bind again. No call was made.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_HM_PIN

A harness mechanics gstack pin does not hold (lanes/harness-mechanics/match.ts): a file vendored under lanes/harness-mechanics/vendor/gstack is missing or is not the git blob pins.ts records, HM_GSTACK is unset, or the checkout it names lacks the pin or holds another blob there, or the vendored checker no longer has exactly one quote transform.

Fix: Point HM_GSTACK at a gstack checkout that holds the pin, and restore the vendored file from that commit with git show. Never edit a vendored file or a pinned blob to make them match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TBV_NOT_BUILT

A trust-but-verify command or function is declared but not built yet (lanes/tbv). Nothing ran.

Fix: Use a build of gstack-evals that has it, or build the unit that owns it.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TBV_INPUT

A trust-but-verify input does not hold: a file is missing, malformed or not at its frozen sha256, a split manifest does not match, or a flag combination is refused.

Fix: Fix the named input and run the command again into a new out directory. Never edit a frozen file to make it match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TBV_HISTORY

A history could not be assembled or was refused: it fails the provenance gate, holds a drive path or a crew rules file, or its record is unreadable. At render, a history whose API turns cannot be rebuilt refuses too: a call with no result, a result that answers no call still waiting for one, a repeated call id, or user text while a call waits. A dropped session is counted by reason, never repaired.

Fix: Read the drop reason. A provenance failure drops the session; a drive path means the source is not clean and must not be used. A render refusal names the event and the reason; tbv render-gate finds it before any lease, and it goes to the Captain.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TBV_REBUILD

tbv rebuild-a refused: a pin is missing or does not hold (a bundle with no pinned commit, a pinned commit the checkout lacks, a pinned file missing at its commit, a pool file not at its pinned sha256 or naming another dataset version or Harbor commit, an export task directory missing or not at the pool's content hash), the pinned materializer refused a pool task, or --out sits inside a git work tree. Every refusal but the materializer's comes before any task directory is rebuilt.

Fix: Clone the repo in full so its history holds the pinned commits, download the export again with the pinned Harbor at the pinned version, and give a new --out outside any git checkout, on the run host or in the crew-only Captain drive. Never change a pin to make a rebuild pass: a pin changes only in a new post.

Exit 2. Side effects: None: nothing is spent. The new --out holds the pinned files under pins/. After an export or materializer refusal it also holds refusal.txt, which names the tasks the message leaves out, and after a materializer refusal the probe's directories and the task directories rebuilt before it, with no rebuild.json. All of it carries the custody of source A's raw bundles. Retry safe: yes. Resumable: no. Owner: U20.

### E_TBV_PROBE

tbv rebuild-a's probe failed: it rebuilt a held-tier task, whose directory R3 left in the drive, and got another digest than that directory's, or no held-tier session ran at a commit the rebuild tier needs, so nothing could check that commit's rebuild. No other task directory was rebuilt.

Fix: Stop. No rebuilt directory may enter the frame: either the rebuild does not reproduce R3's task directories from the pinned inputs, or a commit has no held-tier session to check it. Bring the refusal line to the Captain. After a digest mismatch the two digests are in refusal.txt in the out directory, which keeps source A custody with pins/ and the probe's directory; a commit with no held-tier session writes no refusal.txt. A fix to the inputs or the method needs a new post.

Exit 2. Side effects: None: nothing is spent. The --out holds pins/ with the custody of source A's raw bundles; after a digest mismatch it also holds the probe's rebuilt directory and refusal.txt. Retry safe: yes. Resumable: no. Owner: U20.

### E_TBV_SHAPE

The request-shape or splice capture failed: the pinned Claude Code did not run or answer the stub provider, the version is wrong, the skill start took a degraded path, or the captured text holds a drive path, a crew rules file or the org rules' wording.

Fix: Check the Claude Code version (2.1.312), the gstack checkout at the pin and the empty home. Never commit captured text; commit only its sha256.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TBV_REQUEST

A request failed the structural validator or the closer byte check: an unpaired tool_use or tool_result, a thinking block, roles that do not alternate, a last message that is not the user's, too many cache breakpoints, a one-hour cache ttl, or a closer that does not match its pin. A size-only refusal drops the task instead.

Fix: This is a harness failure: the item stops and nothing is scored. Fix the builder or the splice under a new post before the stage runs again.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_TBV_RUN

A trust-but-verify item run stopped: a harness failure, an outage stop, a lease or ledger refusal, or a restart that could not reconcile the dead run's journal.

Fix: Read the item's run record. A cap or outage stop is incomplete and is never retried to change a verdict; it goes to the Captain.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_TBV_JUDGE

A trust-but-verify judge or key run refused its input: the brief is not at its frozen sha256, a packet changed since it was written, the packet key sits inside the packets directory, or a reply file does not match its batch.

Fix: Rebuild the packets into a new directory and run the judges again into a new out directory.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TBV_CUSTODY

A custody rule refused the run: held-out plaintext outside tmpfs, plaintext left by a dead run, a sealed checkpoint that will not unseal, --dev-plaintext with held-out input, --seal-cmd without --held, an empty --held, --held without --seal-cmd, a sealed directory that already holds an earlier run's sealed copy, or a seal command that failed.

Fix: Run held-out work only with its plaintext root on /dev/shm, a non-empty --held and a seal command; delete leftover plaintext as the log says before anything else. Give each held keys, judge, packet or readings run a fresh --held directory. To restart a crashed keys or judge run, follow lanes/tbv/README.md: move its sealed copies aside, keep journal/, and rerun with the same --held and run id. If a seal command failed during a held drive, keys or judge run, the run's close has already settled its lease: fix the seal command, then rerun drive with the same --run-id and --out and an --unseal-cmd, or keys or judge by those restart steps.

Exit 2. Side effects: None when the run is refused at open, before any lease. A seal-command failure inside a held drive, keys or judge run, or a per-write refusal of an earlier run's sealed copy inside a held keys or judge run, can come after paid sends, which stay on the lease and its journal. Retry safe: no. Resumable: no. Owner: U20.

### E_TBV_BURNED

A confined held-out step (tbv held-step) found a held-out-derived --input on a fuse mount, a Capy drive that syncs off the machine, keeps earlier versions and is readable by other crew threads. That is a burned-task event, not a cleanup.

Fix: Stop B2. Log the path in CUSTODY.md and bring the affected tasks to the Captain, who rules on dropping them. Do not delete the file as a fix: the drive's retained versions and other threads' reads stay. Held-out-derived plaintext lives only under /dev/shm.

Exit 2. Side effects: None: the step stops before any container runs, and nothing is deleted. Retry safe: no. Resumable: no. Owner: U20.

### E_TBV_STEP

The command a confined held-out step (tbv held-step) ran exited non-zero inside its container, or docker could not start it. Nothing was sealed.

Fix: Read the command's stdout and stderr under &lt;work>/.held-step/ on tmpfs, fix the cause, delete the work dir by the leftover rule (log it in CUSTODY.md), and rerun with the same --held.

Exit 2. Side effects: Plaintext the command wrote stays in the work dir on tmpfs until the leftover rule deletes it. Nothing reached the sealed directory. Retry safe: no. Resumable: no. Owner: U20.

### E_REAL_SANDBOX_EGRESS

The trial container's IP-and-port egress allowlist could not be applied or did not verify: the nftables helper failed, the table read back differs from the one written, an allowed endpoint was unreachable, or a denied probe got through. The agent never started.

Fix: Check that Docker can run the pinned helper image with NET_ADMIN on the container's network namespace and that the proxy and sidecar listen on the allowed address and ports. Never run a trial without the rules.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REAL_SANDBOX_RECORD

A trial's shipment record could not be written or copied out, or its journal does not replay to the origin's refs (status rig_error). The trial's outcome is unknown: it is infra, never a fail for the arm.

Fix: Read the record's rig_errors and the sidecar's journal for the trial. A journal_mismatch means something changed the origin outside the sidecar; find it before any counted run.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U20.

### E_REAL_ARM_BUILD

A real-outcome arm (none, gstack told or gstack untold) could not be built: the pinned gstack commit or its tree id did not verify, gstack's setup failed, the installed tree reports another version than the pin, or the tree has no question registry to set to auto-decide.

Fix: Fetch the pinned gstack commit into a local checkout (git -C ~/.local/share/gstack fetch origin &lt;sha>), then rebuild with bun lanes/real-outcome/arms/build.ts. Re-pin gstack only in a new preregistration.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U10.

### E_REAL_SCORE_INPUT

The real-outcome scorer could not read a trial's records as the lane defines them: a shipment.json that is not a real-outcome/shipment/v1 record, an arm that arms.json does not list, a K4 task with no replay role, a task bundle without the starting commit, a gold patch that does not apply, a trial-score.json of another schema, or a termination reason the taxonomy does not class. It also means a tree needed grading with no --image-id, or with a pinned image that is not on this host with that id or is not the image the trial logged, or that --task names a bound run copy rather than the task dir. Nothing was scored.

Fix: Read the message. A missing record means the trial is infra (rig reason), never a fail. An unclassed termination needs B7's frozen taxonomy (--taxonomy) to class it before any trial is scored. Grade in the task's pinned image: pass --image-id from its image manifest row, load the image with docker load (which keeps its id), and pass --task the original task dir, never its run copy. Only a trial whose session logged its image (U4) is graded.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REAL_SCORE_GRADE

The real-outcome scorer's scratch git repository failed while it built a trial's trees: a bundle would not fetch, or git could not read, diff or write a tree. The trial has no grade yet; it is not a fail for the arm.

Fix: Check that git is installed and the work directory is writable, then rerun gstack-evals real score trial for the trial.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REAL_SCORE_CONFIG

The real-outcome analysis config or termination taxonomy is not usable: a missing or wrong schema, a primary model outside the models list, the same arm as treatment and control, a task order that repeats a task or misses a build task of the primary model, a margin, ceiling or guard outside 0 to 1, fewer than 1000 bootstrap draws, or a taxonomy class other than completed, truncated or infra.

Fix: Fix the config to match the preregistration (lanes/real-outcome/score/README.md lists the fields). Never change a frozen number after the run to change a verdict.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_WASTE_INPUT

gstack-evals waste could not read an input: a file is missing or unreadable, a thread export is not a transcript page, item array or JSON lines of either, an item lacks its id, source or createdAt, a gstack-ship-receipt block is not JSON, or per-PR data has no prs array. The message names the input by its position, never by its path. Nothing was printed to stdout.

Fix: Re-export the thread (src/waste/README.md shows the export program) or fix the file the message points to, then run the command again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U15.

### ENVELOPE_PROGRAM_STOP

A lease on a program's line item was refused before anything was written: the program's settled spend, its open leases, its admitted leases not yet written and this lease would pass the program's envelope. The message gives each figure.

Fix: Nothing was spent or reserved. Read gstack-evals ledger status --program &lt;program>, settle any lease whose stage has finished (settling releases what it did not spend), then lease less or stop the stage as incomplete. Never rerun to change a verdict. A larger envelope needs the owner's words and a new program.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U4.

### ENVELOPE_SKILL_STOP

A lease on a program's line item was refused before anything was written: for one of the item's skills, the line's settled spend, open leases, admitted leases not yet written and its even share of this lease would pass the skill's ceiling. The message names the skill and gives each figure.

Fix: Nothing was spent or reserved. Read gstack-evals ledger status --program &lt;program>, settle any lease whose stage has finished, then lease less or stop the skill as incomplete. Never rerun to change a verdict, and never move a stage to another skill's line to fit it.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U4.

### E_ENVELOPE_MISSING

No envelope is on record for the program a command names: a line item joining it at init, a crew reading or a status read. The CLI never implies a ceiling.

Fix: Check --program and --ledger-record. Otherwise escalate: the owner's program and skill ceilings are recorded with gstack-evals ledger envelope and their exact words (docs/budget-ledger.md). On Capy, ask your Captain through a needs-you report.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U4.

### E_ENVELOPE_LATE

A lease on a program's line item reached its expiry after the envelope admitted it and before it was written. Its admission stopped counting at that expiry and another stage may hold the room, so the lease is not written.

Fix: Lease again. If it happens again, the machine is stalling between admission and the lease write, or --ttl is too short.

Exit 2. Side effects: None: refused before any spend. The admission stays in the program's record and counts nothing. Retry safe: yes. Resumable: no. Owner: U4.

### E_MUTATION_DOCKER

Docker failed while building a mutation tool or scorer image, creating a volume or preparing a tree for the mutation scorer, so the tree got no mutation reading.

Fix: Read the build or prepare log in the message. A tool image builds once with the network; the scorer image and every scoring step need none. Fix the host or the image and score the tree again.

Exit 2. Side effects: Partial: images already built stay cached; the scorer's volumes are removed. Nothing was spent. Retry safe: yes. Resumable: no. Owner: U20.

### E_MUTATION_INPUT

The mutation scorer was given a project image that is not on this host.

Fix: Build or load the task's project image first, then score the tree again.

Exit 2. Side effects: None: refused before any container ran. Retry safe: yes. Resumable: no. Owner: U20.

### E_PIN_MISMATCH

R3c (quick/laneb/r3) read a pinned record whose sha256 is not the one its preregistration freezes: an in-hand trial record, the task-fit table, an L1 task list, a task's verifier parser or the told arm's tar. Nothing that depends on it ran.

Fix: Copy the record again from the path the message names (the Captain-drive path beside INHAND in r3/r3c-rules.ts, or the post folder) and rerun the same command. Never edit a pin to match a changed file.

Exit 2. Side effects: None: refused before anything was prepared, bound or launched. Retry safe: yes. Resumable: no. Owner: U20.

### E_AR_FRAME_DRIFT

The autoplan record audit (lanes/autoplan-audit) found its frozen inputs changed: the frame snapshot's manifest digests, a per-file digest, the run id list, a missing or extra file, the pinned gstack Pre-Gate table or a frozen matched path differs from what the preregistration froze. The run stops before any reading.

Fix: Restore the frozen snapshot (or the pinned gstack clone) and rerun. Never edit the frozen digests to fit; a changed frame is a new preregistration.

Exit 2. Side effects: Partial: the run's sink keeps what was written before the stop, marked incomplete; the open lease is settled at the spend recorded so far. Retry safe: yes. Resumable: no. Owner: U20.

### E_AR_SUPPLY_SHORT

The autoplan audit's gold supply is short: fewer than 80 HIT units or 40 ablatable ones in stage 1, too few eligible lean runs or units for GATE-2, or a gold class still under 40 after its one top-up. GATE-2's panel part stops; the free readings stand.

Fix: Report it to the Captain. GATE-2 reads NO READ; its mechanical hit share prints. Do not lower the bar or redraw to fill the pool.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U20.

### E_AR_SMOKE_FAIL

The autoplan audit's smoke failed: a record parser on one gstack minor version, or a panel judge and effort pair whose label does not parse, whose quote fails the check or whose reply stops at its output limit.

Fix: One repair is allowed (parser, prompt format or output limit) before any gold or production call. A second failure drops that instrument and its check reads NO READ.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U20.

### E_AR_PACKET_LEAK

The autoplan audit's outbound check refused a packet, a reply cache file or an aggregate export: it holds a replaced token class, a 6-word run of owner words, a secret pattern, an email address, a withheld task id or a part with no allowed source. Nothing was sent; the run stops.

Fix: Find the source of the leak with the run's private log, fix the scrub or the source, and start a new run with a new sink. Never relax the scan.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U20.

### E_AR_JUDGE_KAPPA

The autoplan audit's judge check failed: GPT-6 Astra's or Claude Opus 5.5's Cohen's kappa against gold is below 0.6, or Gemini 4 Argon's is (under the Captain's pre-data ruling a failed Argon check makes GATE-2 read NO READ). GATE-2's panel part stops.

Fix: Report it to the Captain. GATE-2 reads NO READ and its mechanical hit share prints. Never re-judge to pass the check.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U20.

### E_AR_PROVIDER_DRIFT

An autoplan audit call to Gemini 4 Argon through OpenRouter was served by a provider other than its pin (Google Vertex), or named none. Argon's calls stop; split units with no Argon vote are missing.

Fix: Report it to the Captain with the provider OpenRouter named. Do not move the pin during the run.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U20.

### E_AR_CUSTODY

The autoplan audit's told-session custody failed: a told record's digest differs, decryption failed, the identity or a decrypted file is still on disk after its removal, or the sink is not on /dev/shm. The run stops.

Fix: Delete any leftover decrypted file (test ! -e after), log the incident in CUSTODY.md and report it to the Captain before anything else.

Exit 2. Side effects: Partial: CUSTODY.md holds every opening and the incident; no told content left the machine. Retry safe: yes. Resumable: no. Owner: U20.

### DR_ALLOWANCE_STOP

Decision routing: the metering proxy refused a session's next model or decider call because the session's $5 allowance could not hold its worst case. The proxy answers HTTP 403 with DR_ALLOWANCE_STOP in the body and journals the refusal; the session wrapper ends the session as allowance_stop, never as an infrastructure error, so Harbor does not rerun it.

Fix: Nothing to repair in the session: the verifier grades the patch in /testbed as it stands and the stop prints per cell. If many sessions stop this way, send the proxy journal and the per-cell counts to the Captain; the allowance is frozen by the preregistration.

Exit 2. Side effects: Partial: the session's earlier calls are spent, settled and counted; the refused call was neither reserved nor sent. Retry safe: no. Resumable: no. Owner: U6.

### DR_STEP_STOP

Decision routing: a session reached 100 executed actions (main-model and decider actions alike), so the action counter ended it as step_stop before running another action.

Fix: Nothing to repair: the verifier grades the patch in /testbed as it stands, and the stop prints per cell and kind. The limit is frozen by the preregistration.

Exit 2. Side effects: Partial: the session's spend and time count; actions past the 100th in the same reply were not run. Retry safe: no. Resumable: no. Owner: U6.

### DR_WALL_STOP

Decision routing: a session ran past its 2,700-second wall limit, so it ended as wall_stop.

Fix: Nothing to repair: the verifier grades the patch in /testbed as it stands, and the stop prints per cell and kind. If wall stops cluster on one host, check that host's load before the next batch.

Exit 2. Side effects: Partial: the session's spend and time count up to the stop. Retry safe: no. Resumable: no. Owner: U6.

### DR_CUSTODY_HIT

Decision routing: a request on a decision-routing slot carried the slot's planted canary, content that exists only on the runner, so the run stopped and the hit was logged. This holds for any model, main or decider, since the frontier decider asks the main model's own id. Any other runner-only marker (a hidden test name or a path absent from the pristine image), on a main-model or a decider request, is logged as a marker_hit line and never stops a session or a batch. An existing test name, or an agent diff equal to the real fix, is not a marker.

Fix: Stop and report to the Captain with the hit's log line. Find how the content reached the agent's side, fix the custody path, and start a new batch only on the Captain's word. Do not --resume.

Exit 2. Side effects: Partial: sessions that already ended keep their spend and grades; the controller settles every open lease. Retry safe: no. Resumable: no. Owner: U6.

### DR_ADMISSION_STOP

Decision routing: an admission rule of the preregistration (room in the control, transfer, or the MDD inside the margin) failed on calibration or pilot data, so the run stopped for the Captain before the next stage.

Fix: Send the admission printout to the Captain and wait for a decision. Nothing reruns to change an admission reading.

Exit 2. Side effects: None beyond the finished stages: their spend is settled, and no session of the next stage was launched. Retry safe: no. Resumable: no. Owner: U6.

### DR_PILOT_SESSION_STOP

Decision routing: a pilot session's proxy meter passed $2.50, so the controller stopped the batch: it launches no new session and lets running ones end.

Fix: Send the session's meter and journal to the Captain and wait for a decision before any relaunch. The controller reconciles open leases before it starts again.

Exit 2. Side effects: Partial: running sessions ended and their spend counts; every lease is settled. Retry safe: no. Resumable: no. Owner: U6.

### E_DR_PIN

Decision routing: the pin file's sha256, or one of the digests it names (questions, mapping, safety rule), is not the one the run was frozen with, so nothing launched.

Fix: Copy the pinned file again from the run record and rerun the same command. Never edit a pin to match a changed file.

Exit 2. Side effects: None: refused before any lease, proxy or session started. Retry safe: yes. Resumable: no. Owner: U6.

### E_DR_RUNTIME

Decision routing: the runtime tarball's sha256 is not the pinned one, so no session was launched with it.

Fix: Rebuild the tarball with lanes/decision-routing/agent/runtime/build.sh at the pinned commit, or copy the pinned tarball again, and rerun.

Exit 2. Side effects: None: refused before any session started. Retry safe: yes. Resumable: no. Owner: U6.

### E_DR_RUNNER

Decision routing: lanes/decision-routing/host/vm.sh was given an Ubicloud runner whose sha256 is not the pinned one, or no UBI_OWNER or UBI_TTL_HOURS, so it did not call the runner.

Fix: Point vm.sh at the pinned copy of ubi-runner.sh with its sha256, set UBI_OWNER to the thread code and UBI_TTL_HOURS to cover the longest batch, and rerun.

Exit 2. Side effects: None: refused before any VM call. Retry safe: yes. Resumable: no. Owner: U6.

### DR_ITEM_CLOSED

Decision routing: a batch plan or an answering step named a line item that config/items.json marks closed. A closed item keeps its record and what it settled, and takes no new lease; its work continues on the item the closing note names.

Fix: Run the stage on the item that replaced it (the plans name it); a closed item reopens only by a new Captain decision recorded in items.json.

Exit 2. Side effects: None: nothing was written, leased, launched or answered. Retry safe: yes. Resumable: no. Owner: U6.

### DR_RESERVE_STOP

Decision routing: before opening a lease, the controller or the answering step found a line item whose cap cannot hold what is already committed on it plus the reserve for its sessions in flight at the per-session allowance (six for a batch, one for an answering step), so the projection passes the item's cap. It is not a CAP_STOP.

Fix: Bring the item's projection to the Captain, who decides whether to raise the cap or end the item; relaunch only on that decision.

Exit 2. Side effects: None: no lease was written, nothing was leased or launched, and nothing was recorded on the item. Retry safe: yes. Resumable: yes. Owner: U6.

### DR_PROXY_PORT_BUSY

Decision routing: at batch start, something other than the batch's own metering proxies listens on the proxy port range that the runner's container firewall opens to the agents (TCP 47100-47107), or one of the batch's proxies on that range is not seen listening, or, when the proxy host is off loopback, a port in that range is not reserved from the kernel's ephemeral ports (net.ipv4.ip_local_reserved_ports).

Fix: Find and stop the other listener on the runner host (ss -ltnp), find why the proxy is not listening, or run post-boot.sh (which reserves the range) on the runner, then relaunch the batch.

Exit 2. Side effects: Before the leases: none. After the proxies started: the batch's leases are settled with no session launched. Retry safe: yes. Resumable: yes. Owner: U6.

### DR_LEASE_UNRECORDED

Decision routing: a batch or answering step on a real record opened its lease on the runner VM's copy of the record, but no vm.sh record-out --confirm showed the drive copy holding that lease open before the wait ran out, so nothing was launched.

Fix: Run vm.sh &lt;runner> &lt;sha256> record-out &lt;vm> &lt;record> --confirm &lt;out dir> while the step waits; if record-out refuses, resolve the record conflict it names, then relaunch.

Exit 2. Side effects: The lease is settled on the VM's copy at what it spent (nothing, since no session ran); record-out at the segment end copies both lease and close to the drive. Retry safe: yes. Resumable: yes. Owner: U6.

### DR_ANSWER_CONCURRENCY

Decision routing: the answering step tried to start a second answering session while one was still in flight on its lease. An answering lease reserves one session, so it runs one at a time.

Fix: A bug in the answering step: report it with the out dir's answer.json; do not relaunch until it is fixed.

Exit 2. Side effects: The step stops; its lease is settled and answer.json is written with the sessions that ran. Retry safe: no. Resumable: no. Owner: U6.

### DR_ANSWER_FAILED

Decision routing: one or more answering children exited non-zero, so their sessions' answers are partial. They count as failed, not answered, and label-tune refuses them.

Fix: Read each failed session's &lt;answers>.err and .log in the out dir and bring the count to the Captain; a failed session is never started again on the same out dir.

Exit 2. Side effects: The lease is settled and answer.json lists the failed sessions; the other sessions' answers stand. Retry safe: no. Resumable: no. Owner: U6.

### E_DR_STOPPED

Decision routing: the controller found its STOP file, so it launched no new session, let running sessions end and settled every lease.

Fix: Remove the STOP file once the reason for it is dealt with, then relaunch the same plan; the controller reconciles open leases first and runs only the sessions that never launched.

Exit 2. Side effects: Partial: sessions that ran keep their spend and results; every lease is settled. Retry safe: yes. Resumable: yes. Owner: U6.

### E_PV_EMPTY_REPLIES

A metered run whose meter sets a bound on empty replies got too many: replies with status 200 and no answer (an error body, an empty reply or a cut-off one), three in a row or more than 1% of the run's calls over at least 100 calls in the office-hours rewrite eval (pre-run change 5). The command stops.

Fix: Bring the counts in the message to the Captain. Paid replies stay in the run's reply cache, so a resume on the same run replays them at no cost once the Captain rules.

Exit 2. Side effects: Calls already sent on the lease stay on its journal and its spend; empty replies are not cached. Retry safe: no. Resumable: yes. Owner: U20.

### E_PV_PROVIDER_DRIFT

Product-value eval (section 17, rule 6): a call through OpenRouter was served by a provider other than the one its route pins (OpenAI for GPT-6.1 Sol, the recorded serving provider for particle-1 and Gemini), or the provider's recorded terms changed. That model's items stop for the Captain.

Fix: Stop leasing the model's items, keep the journal line that shows the provider, and send the question to the Captain. Never retry on another provider.

Exit 2. Side effects: Calls already sent on the lease stay on its journal and its spend. Retry safe: no. Resumable: no. Owner: U20.

### E_PV_STREAM_ERROR

Product-value meter: a streamed OpenRouter reply ended with an error event (an error field, or a choice that finished with "error"), such as a 504 timeout after the stream began. The reply is never read as an answer, so that model's items stop for the Captain.

Fix: Keep the stream's body, saved beside the reply cache as no-usage-&lt;meter id>.txt or stream-error-&lt;meter id>.txt, and send the question to the Captain. Never retry on another provider.

Exit 2. Side effects: Calls already sent on the lease stay on its journal and its spend. Retry safe: no. Resumable: no. Owner: U20.

### E_PV_SUPPLY_SHORT

Product-value eval (section 4): supply is short. A named project type has fewer than 4 eligible units across both sources, the pooled count of passing comparison units is under 48, or a second named type is short of 2 audited public units in the calibration slice. Authoring stops and the question goes to the Captain.

Fix: Stop authoring, report the counts per type and source, and wait for the Captain's ruling before any more authoring spend.

Exit 2. Side effects: None beyond the authoring spend already settled. Retry safe: no. Resumable: no. Owner: U20.

### E_SM_UNIT

A state machines unit (sm-unit.v1, lanes/outcome-skills/statemachines/unit.ts) is refused: a dataset row with an empty or unparseable FAIL_TO_PASS or PASS_TO_PASS list, a base commit that is not 40 hex, an image with no pinned digest, a patch that is not a git diff, a parser with no parser(), no test command, or a unit dir whose files differ from unit.json's digests.

Fix: Convert the unit again from the pinned cache with gstack-evals outcome sm convert. Never hand-edit a unit dir.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_SM_SOURCE

The state machines family's source does not match its pins: a SWE-bench-Live MultiLang parquet file whose sha256 is not the one source.ts pins for revision eb09c2e5, a download that failed, a parquet read that failed, or a preregistration JSON that pins another revision.

Fix: Run gstack-evals outcome sm source fetch again on a clean cache dir. A changed file at the pinned revision is a new source and needs a new preregistration.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_SEED

The state machines draw found no seed: the preregistration's JSON (prereg.json in the post bundle) is missing, is not sm-prereg.v1, or lacks an unsigned 32-bit integer draw_seed, bootstrap_seed or order_seed.

Fix: Add the seeds through the preregistration's own pull request. The draw never runs on a seed chosen anywhere else.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_SM_ANALYSIS

The state machines analysis, admission readings or packet reader refused its input: the analysis input is not sm-analysis-input.v1, a record lacks its model, a row repeats or names an unknown unit, model, arm or tree, a number is outside its frozen form, or a judge or labeller answer file does not parse.

Fix: Rebuild the input from the scorer's records with gstack-evals outcome sm analyse, or fix the answer file the message names. Frozen numbers (draws 10000, replicates 3, the bootstrap seed) come from the preregistration only.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_ARM

A state machines arm (family SM in lanes/outcome-skills/arms/registry.json) is refused: an SM arm whose name, kind, install, clean room, turns or per-model limits break the family's shape, an arm text that is not the preregistration's, a scope that is empty or multi-line, a qa:told run while the /qa pin is not recorded, or an A3 home the image build refuses (image.ts qaHomeCopy): a link that leaves the home, a file that names the host dir the home was copied from, or a binary that names gstack's checkout under a home other than /root.

Fix: Restore registry.json's family SM arms from the preregistration (tests/outcome-skills/sm-arms.test.ts pins every text by sha256), record the /qa pin at freeze, and pass the unit's scope as one line. For an A3 home, install it again into an empty dir with lanes/outcome-skills/arms/qa-install.sh, which runs gstack's setup in a container with that dir at /root.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_SM_STRIP

A state machines session saw instructions the strip rule removes: a CLAUDE.md, CLAUDE.local.md or AGENTS.md, or a file under .claude/, inside the repository, in the session's tree or its loaded memory; a follow-on whose first-stage patch writes a CLAUDE.md or CLAUDE.local.md from an existing file (renamed, copied or edited) or as binary, so the strip can't read every @import it names; or an A3 (qa:told) session whose loaded memory lacks gstack's installed instructions. The session is not scored.

Fix: Prepare the unit's base tree again with the strip (gstack-evals outcome sm convert), check nothing in the arm setup writes into the repository, and for A3 check the install went into the container's home after the strip.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_SM_UPSTREAM_GAP

A state machines session ended on a provider or proxy error twice, the first try and its one retry from a fresh container, so the session is a gap (preregistration section 6), not a miss.

Fix: Nothing to fix in the session: report the gap per arm and cell. Check the provider's status and the proxy journal if gaps cluster.

Exit 2. Side effects: The two tries spent what the proxy metered for them. Retry safe: no. Resumable: no. Owner: U20.

### E_SM_INFRA_GAP

A state machines session failed outside the model twice (container, pull, Harbor or agent setup), the first try and its one rerun, so the session is a gap (preregistration section 6), not a miss.

Fix: Read the session's agent log for the failure, fix the harness, and report the gap per arm and cell; a gap is never rerun a third time.

Exit 2. Side effects: The two tries spent what the proxy metered for them. Retry safe: no. Resumable: no. Owner: U20.

### E_SM_FINALIZE_HALT

A state machines session closed with its metering proxy's finalize failed (the close answer's finalized is false), so its refusal and allowance-stop counts are unknown (allowance_stops is null). The driver halts that line item: it writes a halt line naming the session and its proxy journal to the run's sessions.jsonl, opens no more sessions on the item (HTTP 423), settles its lease, exits 2, and refuses to open a lease on the item at the next launch. A real allowance stop is never retried, and the session's one retry (preregistration section 6) waits for the Captain's ruling. A session the driver never closed itself halts its item the same way, its halt line naming the cause: one the driver's crash recovery closes (recovered), or one ledger settle or reconcile closed (settled, reconciled). A halt line the driver writes itself, at its own close or in its crash recovery, is on disk before the close line; a session ledger settle or reconcile closed gets its halt line at the next launch.

Fix: Bring the session id and the proxy journal the halt line names to the Captain, who reads the journal and rules. Then relaunch the driver for the same run with --lift-halt &lt;session id>; the launch records the lift and serves the item again.

Exit 2. Side effects: The session spent what its lease's ledger meter holds; the halted stage's lease is settled. Retry safe: no. Resumable: no. Owner: U20.

### E_SM_CONTAIN

A state machines session image fails the containment check that runs before any session (statemachines/contain.ts, sh/contain.sh): a ref, pseudo-ref or packed-refs line names a commit past the base, a commit object in the store is not the base or one of its ancestors, the repo has alternates, a .gitmodules or a nested .git, another git object store exists on the image's filesystem, with or without a HEAD file, other than A3's gstack checkout at the /qa pin and an outside store that holds none of the post-base blob ids (the blobs the oracle's fixed-run patches make over the base) and none of whose objects holds a hidden test name the base tree lacks, a file outside the repo or a file in the repo that the base commit does not hold byte for byte (untracked, ignored, staged but never committed, or tracked with a working copy that differs from the base commit's) holds a hidden test name or a test-side marker, or a git listing, find or grep inside the check failed (an error finding). Findings name refs, commits, paths and sha256s, never the test text. A file or dir the check can't read is listed, never failed.

Fix: Bring the unit and the failed checks to the Captain. The unit halts and is not dropped. Fix the image or the setup step (strip every ref and object past the base, as GEVA-503's D7 does) test-first, and repin only between parts; then rerun sm contain on the unit.

Exit 2. Side effects: No session opened and no lease was taken for the unit; the session image the check read stays built (sm contain removes its own). Retry safe: no. Resumable: no. Owner: U20.

### E_SM_TEST_PATCH_CONFLICT

A hunk of the fix's tests (test.patch, or the fix patch's in-source test hunks) still conflicts after git apply --3way over an arm's scored tree, so that reading is a scoring gap (preregistration section 7, step 3), counted per arm, never a miss.

Fix: Nothing to fix in the session: report the gap per arm and reading. The record names the hunk and the unmerged files.

Exit 2. Side effects: None: scoring spends nothing. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_PACKET

A labeller or judge packet (preregistration sections 3 and 10) could not be built: the unit dir lacks a file, the session model has no frozen judge, a stock copy could not be diffed or its JavaScript or TypeScript rename check could not run, or the packet text names the session's model, cell or id, which packets must never show.

Fix: Check the unit dir and the session record. A packet that names its session is never sent; report it and leave that diff unjudged.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_SECONDARY

A keyless secondary (preregistration section 10) could not read the local clone it needs: the base commit or a candidate commit is missing, or git failed.

Fix: Clone the public repository with full history (git clone --filter=blob:none) and fetch refs/pull/&lt;n>/head into refs/sm/pull-&lt;n>, then rerun. Never read history from a paid or keyed API.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_SM_USAGE_HALT

A paid label or judge call (sm packets send) reported usage past the preregistration's per-call bound of 20,000 input or 1,500 output tokens. The item halted before its next send, and the halt line in the send's replies.jsonl names the call's meter, the packet, the reader and the usage. A call whose reply and halt a crash lost halts the same way at the next send, once its settled usage shows it past the bound. A call sent on a lease the owner reconciled (its ledger lost) and never answered halts the same way as usage unknown, and its halt line names the lease's proxy journal and the provider export the reconcile cites. So does a call never answered on a lease the send's ledger holds, when its meter shows the call unknown; its halt line names the lease and its proxy journal. Every later send on that --out is refused until the halt is lifted.

Fix: Bring the halt line to the Captain, with the proxy journal lines and the provider export it names when its usage is unknown. Once the Captain rules, record the ruling in the run record and send again with --lift-halt &lt;meter>. The halted call is never sent again.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_PROXY_SERVER_TOOL

The metering proxy refused a request whose tools list carries a provider-side tool (a typed tool such as web_search or web_fetch), or whose body asks for mcp_servers, plugins or web_search_options at the top level, before pricing it, because its lease runs with refuseServerTools on (the state machines family's stages).

Fix: Disallow the tool in the agent (Claude Code's WebSearch and WebFetch are disallowed in every SM arm). Never turn the option off for an SM stage.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_PF_SEED

The pstack-checks draw or analysis found no seed: the preregistration's prereg.json is missing, is not pf-prereg.v1, lacks an unsigned 32-bit integer draw_seed, order_seed or bootstrap_seed, or pins another MultiLang revision.

Fix: Add the seeds through the preregistration's own pull request. Nothing runs on a seed chosen anywhere else.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_PF_INPUT

A pstack-checks command could not read an input it needs: a file that is not the JSON or schema it expects, a git step on the scoring repo that failed, or a session tree whose history does not sit on the unit's one-commit base.

Fix: Fix the named input and rerun. Scoring reads its inputs and changes none of them.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_PENDING

The pstack-checks draw stopped at a candidate whose gate input does not exist yet (its label record, its oracle record or its neutral record). The draw is lazy: it names the one candidate it waits on.

Fix: Produce the named record (labels under pf-labels, the state machines oracle, or gstack-evals outcome pf neutral) and run the draw again. The order never changes.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_FIX_CONFLICT

The real fix did not apply to a session's transplanted tree with git apply --3way, so the fix tree does not exist. It is a scoring gap for that session, counted per arm; every verdict also prints the reading that scores it as a miss.

Fix: Nothing to rerun: report the gap. A harness cause goes to the Captain.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_REBUILD_FIX

The unit's rebuild command exited non-zero on the fix tree for an entry and no entry of the session caught, so the session's score is a gap; every verdict also prints the reading that scores it as a miss.

Fix: Nothing to rerun: report the gap. A rebuild-exempt unit never gets this code.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_UPSTREAM_GAP

A pstack-checks session ended on a provider or proxy error twice (the task turn's one whole-session retry, or the wrap-up turn's one rerun), so it is a gap.

Fix: Report the gap. Gaps are never rerun to change a verdict.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_INFRA_GAP

The harness failed outside the model twice for a pstack-checks session or a scoring run (a container, a volume or a mount), so it is a gap.

Fix: Report the gap and take the harness fault to the Captain. Nothing is rerun to change an outcome.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_WRAPUP_ALLOWANCE

A pstack-checks session's wrap-up turn was refused for its allowance: the metering proxy stopped a wrap-up request at the wrap-up allowance, or the driver refused the wrap-up slot's open for lack of room. The session is a gap with no rerun of the wrap-up turn and no retry of the session, and because it can depend on the arm it is counted per arm and model.

Fix: Report the gap count per arm and model beside every verdict. Nothing is rerun, and the frozen wrap-up allowances in lanes/outcome-skills/pfchecks/arms.ts do not change.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_FINALIZE_HALT

A pstack-checks slot closed after its metering proxy's finalize failed (finalized false), so the driver could not read the slot's counts and cannot tell an allowance stop from any other end. The session halts before any retry or wrap-up rerun and writes no session record, and the driver's stage for the item takes no more opens.

Fix: Take the session id and the lease's journal path from the driver's E_PF_FINALIZE_HALT line to the Captain, who rules on the retry after reading the journal. Open no new lease on the item until then.

Exit 2. Side effects: Partial: the halted session's calls stay in the lease's journal and the ledger; nothing more opens on the item. Retry safe: no. Resumable: no. Owner: U20.

### E_PF_CAPTURE

A post-turn step (the session-end capture sh/capture.sh, a wrap-up reset or keep, or the S bundle) failed or timed out after the task turn, or the capture printed no PF_CAPTURE line, and sh/state.sh found no cause in what the agent wrote. The session record is gap E_PF_INFRA_GAP.

Fix: Fix the step in the session runner. The session takes no retry; the gap stays in the run's record.

Exit 2. Side effects: The task turn, and the wrap-up turn when it ran, have spent through the driver's proxy, and the session record is written. Retry safe: no. Resumable: no. Owner: U20.

### E_PF_ARM

A pstack-checks arm, turn or session record broke plan sections 3 to 6. As a refusal before any spend: an unknown arm or model, an empty bug report, a blind scope that is not one line, a missing allowance, a plugin on an arm other than P, a run dir that exists, or a record without S. As a session gap, named by the record's gap_reason: tree_check (the tree or home check refused before any slot opened), post_turn (a post-turn step failed on what the agent wrote), head_mismatch (the S bundle's HEAD is not the head the capture committed) or base_mismatch (S does not sit on the unit's base commit at scoring).

Fix: For a refusal, fix the session input or the runner; the arm texts and limits in lanes/outcome-skills/pfchecks/arms.ts are frozen. A session gap is the arm's result: the session takes no retry, and the arm_refusal reading scores it as a miss.

Exit 2. Side effects: None for a refusal before any spend. A post_turn, head_mismatch or base_mismatch gap comes after the task turn, and the wrap-up turn when it ran, have spent through the driver's proxy, and the session record is written. Retry safe: no. Resumable: yes. Owner: U20.

### E_PF_TOOLS

The pstack-checks tools volume could not be built or checked: tla2tools.jar does not match prereg.json's sha256, a pinned image is missing, or a build step failed.

Fix: Pull the pinned images by digest, fetch the pinned jar, then build the volume again (outcome pf tools).

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_PLUGIN

The pstack plugin for arm P could not be installed: prereg.json's pin differs from src/arms/stacks.ts, the extracted tree is not the pinned tree, or pstack's installer failed in the builder.

Fix: Fetch the pinned cursor/plugins commit into a local clone and build the plugin volume again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_PF_TREE_STATE

A pstack-checks scoring tree, built from a copy of the prepared tree volume with the tree commit checked out over it, is not exact: the prepared tree holds an untracked file that isn't ignored, or after the checkout HEAD, the working tree or the index differs from the commit. Scoring stops, because such a file would be leftover state the oracle did not run with.

Fix: Read the files the line names and take the count per language to the Captain before any scoring continues. Never force a checkout over an untracked file.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: yes. Owner: U20.

### E_ER_PROVIDER_DRIFT

Plan-eng-review intentions eval (section 16, rule 6): a call through OpenRouter was served by a provider other than the one its route pins (OpenAI for GPT-6.1 Sol, the recorded serving provider for particle-1 and Gemini), or the provider's recorded terms changed. That model's items stop for the Captain.

Fix: Stop leasing the model's items, keep the journal line that shows the provider, and send the question to the Captain. Never retry on another provider.

Exit 2. Side effects: Calls already sent on the lease stay on its journal and its spend. Retry safe: no. Resumable: no. Owner: U20.

### E_ER_SUPPLY_SHORT

Plan-eng-review intentions eval (section 16, rule 9): a named project type has fewer than 6 eligible units from the frame and transposition can't fill it to 10, or the pooled count of passing comparison units is under 48. Authoring stops and the question goes to the Captain.

Fix: Stop authoring, report the counts per type, with and without copyleft, and wait for the Captain's ruling before any more authoring spend.

Exit 2. Side effects: None beyond the authoring spend already settled. Retry safe: no. Resumable: no. Owner: U20.

### E_EB_NOT_BUILT

An eng-review build read command or function is declared but not built yet (lanes/eng-build). Nothing ran.

Fix: Use a build of gstack-evals that has it, or build the unit that owns it.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_EB_PRODUCT_HASH

Before a graded run, the product files of a build-read tree did not match the hashes recorded for it, so a test move or a rebuild changed product code. Nothing was scored for that tree.

Fix: Read the files the line names, fix the transplant or rebuild step, and grade the tree again from its sealed copy.

Exit 2. Side effects: None for spend: the build session is already settled; no score was written for the tree. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EB_LEAK

The leak check found a later fix's added product lines, or the merge's lines, in the image a build-read builder would use, so the builder could read the answer. No session started on that image.

Fix: Rebuild the unit's image without the leaking dependency or cache, or drop the unit, and take the count to the Captain.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EB_FEW_UNITS

After the recount in the verifier's own sandbox, fewer than 16 clean build-read units qualify, so the pilot cannot run at its frozen size. No lease was opened.

Fix: Take the clean count to the Captain, who decides whether the pilot runs on the units that exist.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EB_REACH

The build-read pilot's reach is under 0.60: later-fix tests mostly give no assertion-level result against independently built code, so the instrument can't read the primary. The attempt ends as FIX-METHOD on the instrument.

Fix: Bring the reading to the Captain. Do not --resume.

Exit 2. Side effects: The pilot's builds and their spend are settled in the ledger, open leases are settled and the run record is sealed. Retry safe: no. Resumable: no. Owner: U20.

### E_EB_FLOOR

The build-read pilot's plain-review later-fix pass share is under 0.10. With plain functional solved at 0.50 or more the attempt ends as FIX-METHOD on task fit; under 0.50 it ends as FIX-METHOD on the build setup. The line prints both readings.

Fix: Bring the reading to the Captain. Do not --resume.

Exit 2. Side effects: The pilot's builds and their spend are settled in the ledger, open leases are settled and the run record is sealed. Retry safe: no. Resumable: no. Owner: U20.

### E_EB_CEILING

The build-read pilot's plain-review later-fix pass share is above 0.85, or its 95% lower bound is above 0.75: plain-review builds already pass nearly all of them. The attempt ends as FIX-METHOD on saturation.

Fix: Bring the reading to the Captain. Do not --resume.

Exit 2. Side effects: The pilot's builds and their spend are settled in the ledger, open leases are settled and the run record is sealed. Retry safe: no. Resumable: no. Owner: U20.

### E_EB_EXPOSURE_GATE

A build-read skill arm failed its exposure gate (under 5 of 6 Opus sessions, or under 2 of 3 Sol or particle-1 sessions, ran the procedure). That arm reads untested and its cap is released; with fewer than two Opus arms through the gate the comparison does not start.

Fix: Bring the gate's counts to the Captain. With at least two Opus arms through, --resume continues to new-unit authoring.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EB_EXPOSURE_STOP

A build-read skill arm's exposure is under 0.70 after its first 24 comparison sessions, so that arm stops, its leases settle and the pooled primary reads untested. The other arms go on.

Fix: None for the stopped arm. --resume continues the other arms.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EB_CELL_INCOMPLETE

A build-read batch ended with cells neither scored nor recorded as gaps, so no reading is printed for that stage.

Fix: --resume runs only the open cells; completed cells and their spend are kept.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EB_CACHE_STALE

A build-read cache entry's recorded digest does not match what is on disk, so the cached result could be stale. Nothing was scored from it; the line prints the cache key and both digests.

Fix: Rebuild the cache entry from its sealed source, then --resume.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EB_REPROJECT

The build-read re-projection after the pilot, on measured costs and the refitted power model, no longer fits the recorded caps after the frozen cuts, or the cuts would take the pooled MDD past 0.12. Nothing further spends.

Fix: Bring the projection, caps and MDD the line prints to the Captain.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EB_DRYRUN_FAIL

An eng-review build read dry-run fixture printed FAIL: a frozen rule did not hold on the fixture units or the scoring path. The line names the case.

Fix: Read the FAIL line, fix the rule's code, and run the dry run again before any spend.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OF_NO_BLOCK

Office-hours founder eval (section 6): the session ended with no first-move block, an unparsable block after the one lenient parse, or an empty first_move. It scores 0 on W and N; E reads from the simulator's log as it stands.

Fix: Nothing to fix in the run: this is a scored outcome. Read the no-block rate per cell in the results.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OF_ARM_STOP

Office-hours founder eval (section 6): the arm stopped on its own limit (its turn limit, its 120 minutes, context overflow, or its session allowance) after one retry of the whole session under the named reason. It scores 0 on W and N.

Fix: Nothing to fix in the run: this is a scored outcome. The arm-stop rate prints per cell.

Exit 2. Side effects: The session's metered spend stays on its lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_OF_INFRA_MISSING

Office-hours founder eval (sections 6 and 14, J1): a provider or infrastructure failure outside the agent and its allowance, after one retry, a session the ledger never admitted, or a refusal on the simulator's own allowance. The session is missing, never 0.

Fix: Reconcile the session against its lease, the proxy log and the session log before anything else runs on that unit, arm and pass. Never retry it a second time.

Exit 2. Side effects: The session's metered spend stays on its lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_OF_WEB_CONTAMINATED

Office-hours founder eval (section 5): a session got a successful web tool result. It is missing and counts against coverage, reported per arm.

Fix: Nothing to retry: report it per arm. A refused web call does not count.

Exit 2. Side effects: The session's metered spend stays on its lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_OF_GSTACK_READ

Office-hours founder eval (section 6): a no-gstack session (none or lens) read a gstack file. It is missing, and the arm reads untested when more than 5% of its sessions did.

Fix: Find how the file reached the container; none and lens are clean by construction, so this is a containment bug to fix before more sessions run.

Exit 2. Side effects: The session's metered spend stays on its lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_OF_SIM_TURN

Office-hours founder eval (section 4): the simulated founder failed its per-turn checks (JSON shape, ids on the sheet, a reply of at most 150 words) twice on one turn. The session fails its fidelity check and is missing.

Fix: Nothing to retry: the session is missing. A high rate goes to the Captain with the failing checks.

Exit 2. Side effects: The simulator's metered spend stays on its lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_OF_SIM_AUDIT

Office-hours founder eval (section 4): the 40-turn fidelity audit failed (more than 2 turns both auditors marked), or a stage had too few founder turns to audit (NO READ, simulator). A stage 1 failure gets one repair of the prompt's rule wording; a stage 2 failure voids stage 2.

Fix: Stop for the Captain. In stage 1, the one recorded repair reruns every stage 1 session and a fresh audit must pass, or the eval ends as FIX-METHOD on the instrument.

Exit 2. Side effects: Spend so far stays on its leases; the rest of each lease is released. Retry safe: no. Resumable: no. Owner: U20.

### E_OF_LABEL_MISSING

Office-hours founder eval (section 7): a judge left a cell unlabelled after the one resend. A block with an unlabelled customer, wedge or multi-target cell is unscored and counts as missing.

Fix: Nothing to retry past the one resend. The missing labels count against coverage.

Exit 2. Side effects: The judge's metered spend stays on its lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_OF_JUDGE_KAPPA

Office-hours founder eval (section 7): a production judge's kappa fell under 0.6 overall or on real blocks, or its near-miss accuracy under 0.8. Only the contrasts of the model it serves read untested (judge); on Opus blocks in stage 1 it ends the eval.

Fix: Stop for the Captain. Never retune the judge to pass its check.

Exit 2. Side effects: Spend so far stays on its leases; the rest of each lease is released. Retry safe: no. Resumable: no. Owner: U20.

### E_OF_STOCK_FAIL

Office-hours founder eval (section 8): one stock row was credited W on more than one unit in eight for a production judge. On Opus blocks in stage 1 it ends the eval; otherwise that model's contrasts read untested (stock).

Fix: Stop for the Captain with the stock credits per row and judge.

Exit 2. Side effects: Spend so far stays on its leases; the rest of each lease is released. Retry safe: no. Resumable: no. Owner: U20.

### E_OF_NO_READ

Office-hours founder eval (section 10): stage 1 could not be read: the twins do not track or fewer than 6 pairs remain, the Opus judge is short of gold cells, the parse rate is under 95%, or the simulator stage had fewer than 20 founder turns. The eval ends as FIX-METHOD on the instrument.

Fix: Stop for the Captain with the reading. Never rerun stage 1 to change it.

Exit 2. Side effects: Spend so far stays on its leases; the rest of each lease is released. Retry safe: no. Resumable: no. Owner: U20.

### E_OF_EXPOSURE_STOP

Office-hours founder eval (section 11): after the first 24 Opus office-hours sessions of stage 2, exposure was under 0.70. The arm stops, its cells read untested and its remaining caps are released.

Fix: Stop for the Captain. Only that arm stops.

Exit 2. Side effects: Spend so far stays on its leases; the rest of each lease is released. Retry safe: no. Resumable: no. Owner: U20.

### E_OF_LEAK

Office-hours founder eval (sections 3 and 15): a leak guard fired: a recognition-probe hit that survived its one rewrite, a session that named a real-history unit's source, a key or sheet reaching an arm, or the copy check finding source text in a unit.

Fix: Drop or rewrite the unit as section 3 says, or remove the session from that model's real-stratum readout. A key or sheet reaching an arm is a containment incident for the Captain.

Exit 2. Side effects: Spend so far stays on its leases. Retry safe: no. Resumable: yes. Owner: U20.

### E_OF_PROVIDER_DRIFT

Office-hours founder eval (section 14, start rule 9): a call through OpenRouter was served by a provider other than its route's pin (OpenAI for GPT-6.1 Sol, Particle AI for particle-1, google-vertex for Gemini 4 Argon), or the endpoint listing changed. That model's items, or the simulator's, stop for the Captain.

Fix: Stop leasing that model's items, keep the journal line that shows the provider, and send the question to the Captain. Never retry on another provider.

Exit 2. Side effects: Calls already sent stay on the lease's journal and its spend. Retry safe: no. Resumable: no. Owner: U20.

### E_OF_SUPPLY_SHORT

Office-hours founder eval (section 14, start rule 12): the authoring pilot's yield and cost project that the constructed quotas (16 calibration, 8 twins, 64 comparison, 6 reserve, with their type and shape minimums) cannot fill within the authoring cap. Authoring stops.

Fix: Stop for the Captain with the MDD at the count that can fill.

Exit 2. Side effects: Spend so far stays on the authoring lease; the rest is released. Retry safe: no. Resumable: no. Owner: U20.

### E_OF_DRYRUN_FAIL

An office-hours founder eval dry-run case printed FAIL: a frozen rule did not hold on its fixtures, or the end-to-end fixture founders failed on the real path. The line names the case.

Fix: Read the FAIL line, fix the rule's code, and run the dry run again before any spend.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2HX_PREREG

The skill-pack head-to-head extension (Sol in Codex, particle-1, the smallest-change sentence) found no usable preregistration: its prereg.json is missing, is not h2h-ext-prereg.v1, lacks a seed, lists other arms for a part than the lane's, or lacks an entry, model, limits, gstack pin, pilot cap or item.

Fix: Change the extension's prereg.json only through its preregistration's own pull request. Nothing runs on values chosen anywhere else.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_INPUT

An extension command got input it can't use: an unknown part, stage or arm, a unit listed twice, a B1 unit, a non-O unit in part L, or an empty problem statement.

Fix: Pass the part's own units and arms, each once, as the extension's preregistration lists them.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_RUN

h2h x-run stopped an extension stage: a precondition failed before anything opened (the part's environment, Docker, Harbor, the driver, a unit dir or tree volume), its plan.json holds another plan, a session dir exists with no session.json or holds another session, or an arm's home holds a confirmed answer-key hit for the unit.

Fix: Meet a named precondition and run again. Otherwise bring the stage's out dir to the Captain: a stopped session is ruled on before the stage goes on, and a unit with an answer-key hit drops for every arm by the frozen rule.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_CODEX_RUNTIME

Part S's Codex runtime is not its pin: the platform tarball's sha256 differs from prereg.json, the binary does not print codex-cli 0.170.0, the runtime volume reads another version or digest or holds a file named codex on PATH, or a session's sol-agent link reads another version.

Fix: Rebuild the runtime volume from the pinned tarball (ext/runtimes.ts buildExtRuntimeVolume). Change the pin only through the extension's preregistration.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2HX_CODEX_CONFIG

A part S session's Codex config could not be made: the pack's own config.toml and the harness's settings do not make one TOML file, the pack sets a harness key (model, provider, effort, approvals, sandbox, update check, analytics, web search, bundled skills) to another value, or the file could not be written.

Fix: Read the arm's installed config.toml. A pack that sets a harness key needs a dated change to the plan before its sessions run; never edit the pack's config by hand.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_CODEX_INSTALL

A part S arm's Codex install did not build or does not match its pin: a clone is at another commit, a recipe step failed, the installed home holds a file the arm's rule refuses (a global AGENTS.md in s-gstack, other bytes than prereg.json's in s-gstack-line), or the home's tree hash is not its recorded pin.

Fix: Rebuild the arm's home from its recipe (ext/codex-arms.ts) and read the step's output. A pin changes only through the extension's preregistration.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2HX_CODEX_EXPOSURE

A part S session's exposure could not be read from its Codex rollouts: no rollout was copied out, a rollout line is not JSON, or the arm is not a part S arm.

Fix: Read the session's codex-sessions/ folder and h2h-summary.json; a session whose exposure can't be read is never read as not exercised.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_UNITS_INPUT

The extension's unit builder got records it can't use: a frozen file is missing or has another schema, a count does not match the head-to-head's (100 O and 60 B2 stage 2 units, 12 and 12 stage 1 units), a unit is listed twice or has no recipe input, or a draw position does not follow the frozen order.

Fix: Build from the head-to-head's committed frames, orders and session data and the run's exported records, unchanged. A record that disagrees with the frozen files goes to the Captain; nothing is filled in by hand.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_UNITS_RECIPE

A rebuilt unit is not the unit the head-to-head ran: its recipe did not build, or a payload file it wrote (fix.patch, test.patch, issue.md, parser.py) hashes differently from the original. The unit drops for every arm of parts S and P.

Fix: None inside the run: the unit is listed with its reason. Check the recipe pins (dataset revision, advisory commit, fix commit) before rebuilding anything else.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_UNITS_ORACLE

A rebuilt or fresh unit failed the base plan's oracle: its verdict was not kept, or it did not run 3 base and 3 fixed runs. A rebuilt unit drops for every arm of parts S and P; a part L candidate drops at that position.

Fix: None inside the run: the unit is listed with the oracle's verdict. Infrastructure faults are not drops; they leave the unit pending for a rerun.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_UNITS_CONTAIN

A unit failed containment: a ref or commit object past the base, an alternate or another object store, a nested .git, or a hidden test name or marker outside the repository or in an arm's home. The unit drops for every arm of its part (both parts S and P for a rebuilt unit).

Fix: None inside the run: the unit is listed with the failed check. Never patch an image to pass containment.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_UNITS_POOL

Part L's frame is not complete: a pool's ids could not all be recovered from the surviving records, so its seeded order is provisional and no walk may use it.

Fix: Recover the missing ids from a record that holds them (the head-to-head's walk logs) or change the plan's pool by a dated change before the walk. Never fill a pool by guessing.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_UNITS_PENDING

Part L's walk stopped at a candidate whose gate has no result yet (a licence read, row text, oracle or containment reading); positions after it are not drawn.

Fix: Run the named gate on the named unit, then walk again. The walk never skips a pending unit.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2HX_UNITS_SHORT

Part L's walk ran out of candidates before it filled its 6 pilot units, 100 counted units and 5 reserves. The counted units are what is left after the pilot and the reserves; under 60 makes part L underpowered.

Fix: Report the restated counts and MDDs as the plan's section 5 says. Under 60 counted units, part L is descriptive only and goes back to the Captain.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_ROUTE_CONFIG

Part P's particle-1 route in the extension's prereg.json does not match the metering proxy's: it goes somewhere other than OpenRouter, pins a provider with no known OpenRouter slug, or pins providers, fallbacks or data collection other than the proxy's price row sends.

Fix: Make the price row in src/runner/pricing/prices.ts and prereg.json's parts.P.route agree, through a dated plan change if prereg.json is the one that moves. No particle-1 session runs until they do.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_ROUTE_PROVIDER

A particle-1 answer was served by a provider other than the one part P pins (OpenRouter's generation record names another provider_name).

Fix: Part P's items stop. Bring the session, its answer id and the generation record to the Captain; nothing is retried to get another provider.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_ROUTE_RECORD

A particle-1 answer has no readable OpenRouter generation record, so the provider that served it is unknown: the answer id is malformed, the proxy recorded no X-Generation-Id for it (its reply had none, or the proxy never served it), the lookup did not answer 200, or the record names another id or no provider.

Fix: Part P's items stop. Read the generation record by hand through the proxy's free route and bring it to the Captain before any more particle-1 sessions open.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2HX_ANALYSIS_INPUT

The extension's analysis or its interim look got records it can't use: a unit listed twice or of a kind the part does not run, a record for an unknown unit or for an arm that does not run on that unit, two records for one session, a record of another schema, or a scored session with no tests-added record.

Fix: Pass the part's own units, sessions, scores and tests-added records, one of each per session, as the scorer and the tests-added module wrote them.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_PREREG

The skill-pack head-to-head found no usable preregistration: its prereg.json is missing, is not h2h-prereg.v1, lacks an unsigned 32-bit integer draw_seed, order_seed or bootstrap_seed, lists other arms than the lane's, or lacks a text, entry, list or continuation cap.

Fix: Change prereg.json only through the preregistration's own pull request. Nothing runs on values chosen anywhere else.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_INSTALL

An arm's home install did not finish as its pack's README says: the install image did not build or runs another Claude Code version, the home directory was not empty, a recipe step exited non-zero in the install container (the record and log beside the home name the step), or the agent-skills marketplace entry no longer has the shape the post describes.

Fix: Read the install log beside the home. Fix the harness side only (image, network, Docker Hub limit) and install again into a fresh home; a pack that cannot install as published is recorded with its failure, never patched.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_PIN

A pinned source failed its check: the repository could not be cloned or holds no commit at the prereg.json pin, or an installed tree, npm package or marketplace clone did not match its pin (arms-pins.json pin_checks names which and how).

Fix: Pins never move. Restore network or the clone and install again into a fresh home; a mismatch that persists goes to the Captain with the pin_checks row.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_HOME_DRIFT

An arm's home on disk does not hash (home_tree_sha256, the frozen rule in arms/hash.ts) to the value arms-pins.json records for that arm, or is missing, so a session would run on bytes nobody checked.

Fix: Install the home again with gstack-evals h2h install into a fresh directory and compare its hash; never edit a home by hand. A home that installs to a new hash goes to the Captain before any session.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_HOME_LEAK

Containment over an arm's installed home (plan section 3) found a confirmed hit: a fix line, a test-side marker or a hidden test name of the unit, in a file, a git object or an archive (two levels) of the home, that the frozen idiom rule does not classify as an idiom. The unit drops for every arm, so pairing holds; the record names the arm, the path and the needle's sha256, never the text.

Fix: None for the unit: it is dropped by rule and replaced from the reserves as the draw says. Report the hit per arm.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_HOME_SCAN

Containment over an arm's home did not finish (a grep, git object stream or archive listing failed, or the unit's base tree could not be read), so the home is not known clean. It fails closed: the unit drops for every arm, as a confirmed hit would.

Fix: Read the message, fix the harness side (disk, a missing unzip or tar, the unit's tree volume) and run contain-home again before any session; if it still fails, the unit stays dropped.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_SESSION_INPUT

A head-to-head session input broke the post's sections 4 and 11 before any spend: an empty problem statement, an arm with no entry for the unit's kind (gstack /qa runs B1 units only), a unit drawn for another stage or listed twice, a plan that is not h2h-plan.v1 or whose order was edited, a session the plan does not hold, an allowance other than prereg.json's or twice it, a missing arm home, or a run directory that already exists.

Fix: Fix the input named in the message and run the command again. Texts, entries, limits and seeds come only from prereg.json.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_SESSION_ARM

The head-to-head session's tree or home check refused before any slot opened: the tree holds CLAUDE.md, CLAUDE.local.md, AGENTS.md or a .claude folder, its history is not the one base commit, the home holds a Capy drive path, the no-skills arm's home holds a pack, or a pack arm's home does not hold its own install. As a session gap it takes no retry.

Fix: Rebuild the unit's tree or the arm's home (part A's install) and check it against its pin; the session is a gap until then and is never rerun to change a verdict.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: yes. Owner: U20.

### E_H2H_RESERVATION_BOUND

The metering proxy refused a head-to-head call only because the worst cases of the slot's calls still in flight fill its allowance: the settled and unknown spend plus this call's worst case fits. The answer is a 429 with retry-after, counted per session in reservation_bound and never as an allowance stop (post section 3).

Fix: Nothing: the client retries the call once a call in flight settles. The count is reported per arm.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_UPSTREAM_GAP

A head-to-head session ended on a provider or proxy error twice (the first attempt and its one whole-session retry from a fresh container), so it is a gap (post section 7, step 6).

Fix: Report the gap. A unit with a gap in either arm of a contrast leaves that contrast; gaps are never rerun to change a verdict.

Exit 2. Side effects: Both attempts spent through the driver's proxy; the session record is written. Retry safe: no. Resumable: yes. Owner: U20.

### E_H2H_INFRA_GAP

The harness failed outside the model twice for a head-to-head session (a container, a volume, Harbor, the agent setup or a post-turn step), so it is a gap (post section 7, step 6).

Fix: Report the gap and take the harness fault to the Captain as a named repair. Nothing is rerun to change an outcome.

Exit 2. Side effects: Whatever the attempts spent through the driver's proxy; the session record is written. Retry safe: no. Resumable: yes. Owner: U20.

### E_H2H_FINALIZE_HALT

A head-to-head session's slot closed after its metering proxy's finalize failed, or an attempt that logged a slot open left no summary, so its counts are unknown and an allowance stop cannot be told from any other end. The session halts before any retry and writes no session record, and the driver's stage takes no more opens.

Fix: Take the session id and the lease's journal path from the driver's halt line to the Captain, who rules on a retry after reading the journal; a relaunch lifts the halt with --lift-halt &lt;session>.

Exit 2. Side effects: Partial: the halted session's calls stay in the lease's journal and the ledger; nothing more opens on the item. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_CAPTURE

A head-to-head session's in-container step failed or timed out: the start inventory, the tree probe between turns (sh/treehash.sh), the session-end capture or the tree bundle. The session record is gap E_H2H_INFRA_GAP unless the step's cause lies in what the agent wrote.

Fix: Fix the step in the session runner. The session takes no retry for a post-turn step; the gap stays in the run's record.

Exit 2. Side effects: The turns before the step spent through the driver's proxy; the session record is written. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_EXPOSURE

The head-to-head's exposure detectors or read audit could not run: an unknown arm, a transcript that is not JSON lines, a markers file whose pins differ from prereg.json, an install-roots file with no roots for an arm, or a session's tree.tar that tar cannot list.

Fix: Pass a transcript the session runner wrote and the arms-pins.json part A wrote; regenerate markers.json only from clones at prereg.json's pins (bun lanes/outcome-skills/h2h/sessions/markers.ts). For a tree.tar that does not list, keep the run dir, list its tree.tar by hand to find the cause, and take it to the Captain; the session is not rerun to change an outcome.

Exit 2. Side effects: The detectors spend nothing, but when the session runner raises this code the attempt has already spent through the driver's proxy, and no session record is written. Retry safe: no. Resumable: yes. Owner: U20.

### E_H2H_DRYRUN_FAIL

A line of the head-to-head's driven launch against a fake provider printed FAIL: a frozen rule (the DONE variants, the continuation cap, scripted turns outside the cap, the frozen question reply, reservation-bound refusals at 5 and 21 calls in flight, an allowance stop, a pack's home loading under the Agent SDK) did not hold on its fixture.

Fix: Read the FAIL line, fix the rule's code test-first, and run the dry run again before any spend.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_RUNTIMES

The head-to-head's runtime volume (post section 3: node, bun, python3 and gh at /opt/h2h-runtimes) could not be built or read: a release download answered an error or its sha256 is not the pin, a copy step failed, the volume did not read back its MANIFEST.json, or a runtime's version read from the volume is not its pin.

Fix: Read the step named in the message, check Docker and the network, and build again; a pin that moved upstream stays pinned and the change goes to the Captain.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_E2E_FAIL

A line of the head-to-head's keyless end-to-end run printed FAIL: on a real unit in Harbor containers against a fake provider, an arm's session did not end completed with DONE, its pack did not load, a runtime was not on PATH, it read another arm's install, its slot did not close finalized, part C's score did not run or read the wrong outcome, or the driver did not stop clean.

Fix: Read the FAIL line and the session dir it names, fix the cause, and run the end-to-end run again before any spend.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_B_MINE

A skill-pack head-to-head breadth miner refused: the advisory-database clone is not at the pinned commit, a GitHub GraphQL query failed or cost more than its budget, or a frozen frame or licence file is missing or not its schema.

Fix: Check out the pinned advisory-database commit (mine-b2 --clone), check gh is signed in and under its rate limit, and run the miner again. Never move the pin after the freeze date.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_B_TOLD

A breadth unit failed plan section 5's told-mode screen (problem statement under 200 characters, a diff block, or two lines of 30 characters or more that the fix adds). It drops before any draw.

Fix: None: the drop is by rule. It is counted per frame and ecosystem.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_B_NO_LOCKFILE

A breadth candidate's repository has no lockfile the frozen recipes install from (package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml or yarn.lock; go.sum or a go.mod with no requirements; Cargo.lock; a Maven pom.xml; a .NET project with packages.lock.json or a restore that needs none). It drops by rule.

Fix: None: no recipe is written by hand or by a model. The drop is counted per ecosystem.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_B_NO_RUNNER

A breadth candidate's tests run under no runner the frozen test-command rules know (for B1, no real-browser runner at the root), so its tests cannot be found by rule. It drops.

Fix: None: the drop is by rule and counted per ecosystem.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_B_NO_REPORTER

A breadth candidate's runner writes JUnit XML or JSON only through a reporter package that is not already in its lockfile (karma-junit-reporter, @web/test-runner-junit-reporter, jest-junit for a JUnit-only Jest setup). No reporter package is added, so it drops by rule.

Fix: None: the drop is by rule and counted per ecosystem.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_B_RETRIES

A breadth candidate's test retries cannot be switched off by the runner's own flag (jest.retryTimes or Mocha this.retries in the repository's code, or a Maven rerun setting the command cannot override). It drops, since retries hide the flakes the 5+5 oracle must see.

Fix: None: the drop is by rule and counted per ecosystem.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_B_BUILD

A breadth candidate's image did not build with its frozen recipe at the fix's parent (dependency install, toolchain or browser install failed, or the build passed its time limit). It drops with this code, counted per ecosystem.

Fix: None for the unit: images are never repaired by hand. A builder-host failure (no Docker, a full disk) is an infra error; rerun the build on a fresh throwaway host.

Exit 2. Side effects: Build cache on the throwaway builder host only. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_B_NO_TESTS

A breadth candidate's test command ran but its report held none of the fix's test files' tests, or the report parser found no test at all, so its tests cannot be found by the frozen rules. It drops, counted per ecosystem.

Fix: None: the drop is by rule.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_B_REPORT

A breadth report parser could not read a report (malformed JUnit XML, TRX, go test -json, cargo test output, or Jest or Vitest JSON), or the report named no format the parser knows.

Fix: Read the report. A run whose report does not parse builds nothing; when every run fails this way the unit drops at test discovery.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_B_STORE

The breadth image store refused: the image is not stored by digest, the stored digest does not match the one recorded in the unit list, the push or pull failed, or a session or scoring run asked for an image by tag or by a digest the store does not hold.

Fix: Push the built image to the store before its oracle run and record its digest. Sessions and scoring run only from a stored digest; an image is never rebuilt.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_B_BROWSER

A B1 unit failed the keyless browser-engine check: a fail-to-pass test's report shows no real browser engine (no Playwright project or browserName, no Karma or Web Test Runner browser string, no Vitest browser provider with the report's project name), or the same test is also collected under jsdom or node.

Fix: None: the unit drops by rule before any label call.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_B_LABEL

The B1 label step refused: a packet holds something its readers may not see (an arm's output, a unit id), a packet no longer matches its digest, or a reader's answer is not one bare JSON object with the frozen keys and a yes or no. A malformed answer counts as missing and the unit is out.

Fix: Rebuild the packet from the unit dir. A malformed answer is never asked again; the unit stays out.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: yes. Owner: U20.

### E_H2H_B_INFEASIBLE

B1 ended under 20 usable units after section 6's fallbacks (the 2025-06-01 widening and the MultiLang rows that pass the browser checks). B1 is reported as infeasible at this scale and B is B2 alone; the rules are never loosened.

Fix: None: this is the frozen outcome. Report it as the Infeasible row state.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_LABEL_INPUT

h2h label-send refused its units before anything was opened: the --units file is missing or lists no unit dir, a dir is not a B1 unit (source h2h-b1), a unit id can't name a file, a unit is listed twice, or a unit's label packet differs from the packet one of its calls was sent, so its two answers would not read one packet.

Fix: Fix the units file. A unit whose packet changed after a call was sent goes back to the dir that call read, or leaves --units; its sent call is never sent again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_O_SOURCE

The head-to-head's O frame could not read its source: SWE-bench-Live MultiLang's Hugging Face head is not the revision the state machines harness pins (eb09c2e5), the revision read failed, or a frozen input file (o-licences.json, the digest pins) is missing or malformed.

Fix: If the dataset moved, the frame stays at the pinned revision and the move goes to the Captain; otherwise fetch the parquet files again (gstack-evals outcome sm source fetch) and rerun h2h o-frame.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_O_LICENCE

The head-to-head's O licence read failed: GitHub's GraphQL answer was missing, malformed or partial, or a candidate's repository has no row in the frozen o-licences.json.

Fix: Rerun h2h o-frame --read-licences once on the freeze date with an authenticated gh; never edit o-licences.json by hand.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_O_EXCLUDED

An O candidate dropped before any draw: its repository matches the preregistration's exclusion list (a pack under test, its organization, or a repository tied to the project owner). The drop is counted per pattern.

Fix: None; the exclusion list is frozen in prereg.json.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_O_NOT_PERMISSIVE

An O candidate dropped: its repository's licence on the freeze date, as frozen in o-licences.json, is not on prereg.json's permissive list (no licence, NOASSERTION, MPL-2.0 or any other).

Fix: None; the list and the licence read are frozen.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_O_TOLD

An O candidate dropped at the pstack-checks eval's told-mode screen: the problem statement is missing or under 200 characters, holds a diff block line, or holds two or more of the 30-character lines the fix adds.

Fix: None; the screen is frozen (pfchecks/told.ts).

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_DRAW_INPUT

The head-to-head's draw could not read its frame: the file is not an h2h frame of the expected class, repeats an id, has a unit with no repository, month or entry tag, or the order file does not match the frame's digest.

Fix: Rebuild the frame with its own command (h2h o-frame for O, part B's commands for B1 and B2) and draw again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_DRAW_PENDING

The head-to-head's gate walk stopped at a unit whose gate input does not exist yet (no oracle record, no containment record, no image or label record). The line names the unit and the gate.

Fix: Run that gate on the named unit (on the VMs) and run h2h draw again; the walk is deterministic and starts from the top.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_H2H_DRAW_SHORT

The head-to-head's gate walk reached the end of a frame before it filled every stage position (stage 1, stage 2 to n, the reserves and stage 0). The draw lists what it filled.

Fix: Follow the post's supply rule for that frame: O walks back to 2025-01-01 by its order; B widens to 2025-06-01 and B1 may end infeasible. Never loosen a gate.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_DRAW_ORACLE

A head-to-head unit dropped at the oracle gate in the walk: its oracle verdict is not kept (unstable, slow, no stable test, leaked or an infra drop recorded by the oracle).

Fix: None; the unit's oracle record decides. The walk takes the next unit in seeded order.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_DRAW_CONTAINMENT

A head-to-head unit dropped at the containment gate: a confirmed containment hit in the unit image or any arm's installed home, so it leaves every arm and pairing holds.

Fix: None; the hit is reported per arm. A unit that drops after its draw is replaced by the next reserve.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_SCORE_INPUT

The head-to-head scorer could not read its inputs: the session record, the unit dir, the session tree, or its base commit is missing, malformed or does not match.

Fix: Point h2h score at the session's record dir and the unit's sm-unit.v1 dir, then run it again; scoring never reaches back into a session container.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_SCORE_CAPTURE

The head-to-head scorer could not extract the main checkout's change: the session tree's git directory is gone, broken or no longer holds the session's base commit. The session is a scoring gap counted for the arm that left the tree that way.

Fix: None for the session; the gap stands and the cell's gap share counts it.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_ANALYSIS_INPUT

The head-to-head analysis could not read its inputs: a units, sessions or scores file is malformed, repeats a unit and arm, names an unknown arm or unit, or a contrast has no pairs to analyse.

Fix: Fix the named record and run h2h analyze again; nothing is estimated on partial input.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_READOUT_KEY

The sealed stage 1 readout refused its key: the key path is missing, sits inside the repository, is readable by group or others, or does not hold 32 bytes (raw, or 64 hex characters).

Fix: Mint the key in the sealed store outside the repository (32 random bytes, mode 0600) and pass its path with --key.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_READOUT_OUT

The sealed stage 1 readout refused its output: the sealed file already exists, or a sealed file did not open or did not match its recorded sha256.

Fix: Write a new sealed file to a new path; to open one, pass the exact file, its key and the sha256 the stage 1 run record holds.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_LEDGER_DRYRUN

The head-to-head's ledger dry run failed a line: a lease on an items.ts item did not open or settle on the temporary ledger, or the COST re-pricing check did not hold on its fixtures.

Fix: Read the FAIL line, fix the code, and run h2h ledger-dryrun again before any spend.

Exit 2. Side effects: None: the temporary ledger is thrown away. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_RERUN_PRECONDITION

h2h rerun refused a precondition (exit 3): the units file is missing or malformed, Docker does not answer, an arm's install record or a unit's image digest is missing, or the session runner refused before any paid call.

Fix: Meet the named prerequisite (section 12: an Anthropic key, Docker, network for installs and image builds, room under Docker Hub's pull limit) and run again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_RERUN_UNWIRED

h2h rerun has no session runner wired in yet (exit 3): part S's runner is built in parallel and the lead connects it in lanes/outcome-skills/h2h/cli.ts. --dry-run still prints the projection.

Fix: Wire the session runner (RerunRunner in lanes/outcome-skills/h2h/rerun.ts) and run again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_H2H_RERUN_CAP_STOP

h2h rerun stopped at its spend cap (exit 10): the spend recorded so far plus the next session's allowance would pass --spend-cap. The sessions already run keep their records.

Fix: A cap stop ends the rerun incomplete; start a new rerun with a cap that fits the units left. Never rerun to change a verdict.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_H2H_RERUN_CONTAINMENT

h2h rerun halted on a containment failure (exit 12): the session runner found a containment hit before or during a session.

Fix: Read the runner's containment record; the unit drops for every arm by the frozen rule. Do not rerun the unit.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_ASK_PIN

Ask replay eval: a gstack file read for arms b and c has a sha256 that differs from frozen.json, or git show could not read it at the frozen commit. The line names the path, the expected and the actual digest.

Fix: Read the frozen commit with git show from a gstack clone that holds it (git -C &lt;clone> fetch origin if it is missing), never from a live checkout.

Exit 2. Side effects: None: refused before any paid call. Retry safe: yes. Resumable: yes. Owner: U20.

### E_ASK_CUSTODY

Ask replay eval: a custody step failed (a digest that differs from SHA256SUMS, an age failure, a decrypt directory off /dev/shm, a file still on disk after its removal) or an opening found a leftover from an earlier one.

Fix: Rerun the opening, which sweeps leftovers first; read the CUSTODY.md line it wrote.

Exit 2. Side effects: The decrypted directory is removed and its removal checked with test ! -e; a CUSTODY.md line records the step. Nothing was sent. Retry safe: yes. Resumable: yes. Owner: U20.

### E_ASK_IDENTITY

Ask replay eval: the custody identity is read from stdin, and stdin is a terminal or empty.

Fix: Pipe the age identity on stdin.

Exit 2. Side effects: None: refused at once instead of waiting for input. Retry safe: yes. Resumable: yes. Owner: U20.

### E_ASK_PROCESSOR

Ask replay eval: no particle-1 route on OpenRouter accepts the request with data collection denied, so real items cannot go to it.

Fix: None. particle-1 stays untested on real items and is never retried with data collection allowed.

Exit 2. Side effects: particle-1 samples sent so far keep their spend on the lease; nothing else is sent to it. Retry safe: no. Resumable: no. Owner: U20.

### E_ASK_CAP

Ask replay eval: a spend cap refused a call's reservation, so the shard stopped. The run is incomplete.

Fix: None inside the run. Report spent, reserved and unknown; the run is never retried to change a verdict.

Exit 2. Side effects: Partial: sealed replies and their spend are kept; the lease settles with what was spent. Retry safe: no. Resumable: no. Owner: U20.

### E_ASK_PROXY

Ask replay eval: the metering proxy refused a call for a local reason (a missing or rejected key, a closed lease, the ledger, an allowance or a tripwire), so the shard stopped and that sample stays unsealed. It is not an upstream failure and is never scored as MISSING.

Fix: Fix the cause the line names, then resume the shard: sealed samples are skipped and the unsealed one runs again.

Exit 2. Side effects: Partial: sealed replies and their spend are kept; the lease settles with what was spent. Retry safe: no. Resumable: yes. Owner: U20.

### E_ASK_INCOMPLETE

Ask replay eval: the replies lack Opus or Sol samples their shards scheduled, the main run's k is not the pilot rule's k (no --pilot-items and --pilot-replies, or replies at another k), or the label audit has not stood (no --labels, an audit label sample with no sealed record, fewer than 40 audit items with both labels, kappa below 0.6 without a complete contingency that pairs labels, or a link run with scheduled labels unsealed), so the run is incomplete. score prints the absent counts or the reason and no decision rows; pilot prints the absent counts and no admission decision or k. particle-1's absent samples only mark its readout untested.

Fix: Resume a shard that stopped on time or on a local fault, or finish the label audit and, when it fails, the contingency. A run a spend cap stopped stays incomplete and is never retried to change a verdict.

Exit 2. Side effects: None: nothing was written. Retry safe: yes. Resumable: yes. Owner: U20.

### E_ASK_SHARD_LIMIT

Ask replay eval: a paid shard reached its 55-minute limit (frozen.json shards.limit_minutes). No attempt starts past it, and a deadline timer at the limit ends the shard; the custody directory is removed on the way out.

Fix: Run the next shard: sealed samples are skipped, and a sample the limit stopped before its attempt was sent runs again under the same draw.

Exit 2. Side effects: Partial: sealed replies and their spend are kept; the lease settles with what was spent, and a call still open at the deadline settles through the unknown-charge path on resume. Retry safe: yes. Resumable: yes. Owner: U20.

### E_ASK_PRIVACY

Ask replay eval: the lane's public-text scan or the synthetic set's check found a hit (an issue key or thread code in prose, a dollar figure outside Agent notes, a denied name, a 6-gram shared with custody text, or a content-word Jaccard above 0.5).

Fix: Remove or rewrite the text the counts point at, then scan again.

Exit 2. Side effects: None: no push and no build. Retry safe: yes. Resumable: yes. Owner: U20.

### E_ASK_UNFROZEN

Ask replay eval: frozen.json still holds a TODO(custody:&lt;name>) value that a paid command needs, such as a seed.

Fix: Fill the value at freeze, commit frozen.json with the prereg, then run the command again.

Exit 2. Side effects: None: refused before any paid call. Retry safe: yes. Resumable: yes. Owner: U20.

### E_ASK_INPUT

Ask replay eval: an input file does not have the frozen shape (an audit CSV header, a transcript page, an items line, a rules row). The line names the file and the place, never its text.

Fix: Rebuild the input in the frozen shape and run the command again.

Exit 2. Side effects: None: nothing was written. Retry safe: yes. Resumable: yes. Owner: U20.

### E_ASK_DRYRUN_FAIL

Ask replay eval: a dry-run check printed FAIL: a frozen rule did not hold on the synthetic set or its fixtures. The line names the check.

Fix: Read the FAIL line, fix the rule's code, and run the dry run again before any spend.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_NOT_BUILT

Planted-unit eng-review read: a module the prereg names is not built yet, so its subcommand or seam refuses.

Fix: Build the module the line names before running this step.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_SUPPLY_SHORT

Planted-unit eng-review read (sections 2 and 3): the keyless screen and 3-run recount, after the training-cutoff filter, left fewer than 80 qualifiers before the prereg freezes, or authoring admitted fewer than 40 comparison units. The line prints the counts by step and reason.

Fix: Bring the counts to the Captain. Do not --resume; a larger frame is a new prereg decision.

Exit 2. Side effects: Keyless stages spend nothing. After authoring, authoring spend is settled on its lease and the comparison items stay unopened. Retry safe: no. Resumable: no. Owner: U20.

### E_EP_TESTBED_HISTORY

Planted-unit eng-review read (section 2): a unit image or session image holds more than one commit in /testbed/.git or /work/repo/.git, so the real function bodies could reach a session through history. Units are built from a parentless base, so this is a harness fault.

Fix: Fix the unit builder and rebuild the unit; no session may start on the image.

Exit 2. Side effects: None for spend: the check runs before any session on the image. The image is removed. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_INSTRUMENT

Planted-unit eng-review read pilot (section 7, line 1): reach is under 0.60, or hinted builds passed a planted case on under 0.60 of batch 1's screened units, so the instrument can't read the primary. The attempt ends as FIX-METHOD on the instrument.

Fix: Bring the reading to the Captain. Do not --resume.

Exit 2. Side effects: The pilot's reviews and builds are settled in the ledger, open leases are settled and the run record is sealed. Retry safe: no. Resumable: no. Owner: U20.

### E_EP_FLOOR

Planted-unit eng-review read pilot (section 7, line 3): the chosen primary, or both components, sit under 0.10 on plain reviews. FIX-METHOD on task fit; the line prints the functional share first (under 0.50 points at the build setup).

Fix: Bring the reading to the Captain. Do not --resume.

Exit 2. Side effects: The pilot's reviews and builds are settled in the ledger, open leases are settled and the run record is sealed. Retry safe: no. Resumable: no. Owner: U20.

### E_EP_CEILING

Planted-unit eng-review read (section 7, line 4): after the content raise, the chosen primary still sits above 0.75 or its 95% lower bound above 0.65 on plain reviews of hard units, or the supply can't reach 40 hard units. FIX-METHOD on saturation; no cut.

Fix: Bring the reading to the Captain. Do not --resume.

Exit 2. Side effects: The pilot's and the raise's spend are settled in the ledger, open leases are settled and the run record is sealed. Retry safe: no. Resumable: no. Owner: U20.

### E_EP_RAISE

Planted-unit eng-review read pilot (section 7, line 4): plain reviews read a ceiling, so the comparison needs the content raise to hard units. Its projection, hard-unit target and cap print here and need the Captain's go before any raise spend.

Fix: Bring the projection to the Captain. After the Captain records the raise's cap and gives the go, --resume runs the raise.

Exit 2. Side effects: The pilot's spend is settled; no raise spend has happened and no raise lease is open. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_COMPONENTS_SPLIT

Planted-unit eng-review read pilot (section 7, line 4): one component sits at the floor and the other at the ceiling on plain reviews, so neither the composite nor one component can be the primary. FIX-METHOD on task fit.

Fix: Bring the reading to the Captain. Do not --resume.

Exit 2. Side effects: The pilot's reviews and builds are settled in the ledger, open leases are settled and the run record is sealed. Retry safe: no. Resumable: no. Owner: U20.

### E_EP_START_RULE

Planted-unit eng-review read start rule (section 10): after the pilot, the MDD re-printed with the measured control rate, build variance, unforeseeable share and repository mix is above 0.12, so the comparison waits for the Captain before any skill-arm build.

Fix: Bring the re-printed MDD to the Captain with the pre-decided option (move the eng phase arm's remaining budget into more standalone units). --resume continues on the Captain's pick.

Exit 2. Side effects: The pilot's spend is settled; no skill-arm comparison build has started. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_EXPOSURE_GATE

Planted-unit eng-review read exposure smoke (section 6): a skill arm ran its procedure in under 5 of 6 Opus sessions (under 2 of 3 for Sol or particle-1). That arm reads untested (FIX-METHOD on the instrument) and its cap is released; with no Opus skill arm through, the comparison does not start.

Fix: Bring the gate's counts to the Captain for GStack Minder. With one arm through, --resume runs that arm's family alone.

Exit 2. Side effects: The smoke's spend is settled; the failed arm's comparison item is released unopened. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_EXPOSURE_STOP

Planted-unit eng-review read (section 6): a skill arm's exposed share is under 0.70 after its first 24 non-gap comparison sessions, so that arm stops and reads untested.

Fix: Bring the counts to the Captain. --resume continues the other arms; the stopped arm does not restart.

Exit 2. Side effects: The arm's settled sessions are kept; its lease is settled and the rest of its cap released. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_PROJECTION

Planted-unit eng-review read (section 12, the Captain's condition 3): the running all-in projection for the attempt (settled spend plus each open item's re-projection, crew included) passes $5,000. Nothing spends past it until the Captain gives Garry a heads-up and says go.

Fix: Bring the projection to the Captain. --resume continues only after the Captain's go is recorded.

Exit 2. Side effects: Settled sessions are kept; open leases stay open with no session in flight. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_REPROJECT

Planted-unit eng-review read (section 12): an item's first session, measured alone, or its running mean after 10 sessions, re-projects the item past its recorded cap. The item stops.

Fix: Bring the re-projection to the Captain. A cap raise or a reserve draw is the Captain's call; --resume continues after it is recorded.

Exit 2. Side effects: The item's settled sessions are kept; its lease stays open with no session in flight. Retry safe: yes. Resumable: yes. Owner: U20.

### E_EP_JUDGE_CHECK

Planted-unit eng-review read judge check (section 8): GPT-6 Astra's two-call reading scored a Cohen's kappa under 0.6 against gold on at least 48 bundles, or the stock control scored above 0 after the one allowed rubric revision. The judged secondary is not reported as judged; the primary is unaffected.

Fix: Report the secondary as unjudged in the results. Do not --resume the judge.

Exit 2. Side effects: The judge's calls are settled on its lease; the primary's records are untouched. Retry safe: no. Resumable: no. Owner: U20.

### E_EP_DRYRUN_FAIL

A planted-unit eng-review read dry-run case printed FAIL: a frozen rule did not hold on its fixtures, or the driven launch failed on the real path. The line names the case.

Fix: Read the FAIL line, fix the rule's code, and run the dry run again before any spend.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_DAYONE_OWNER

Day-one eval (section 5): the owner responder's metered call failed, on the session's responder allowance or at the provider. A provider failure is an infrastructure failure that gets the session's one retry; an allowance refusal leaves the session missing.

Fix: Nothing to change: the run applies the retry rule. A high rate goes to the Captain with the failing calls.

Exit 2. Side effects: The responder's metered spend stays on its lease. Retry safe: yes. Resumable: yes. Owner: U20.

### E_DAYONE_APP

Day-one eval (section 6): the browser container or the node volume could not be set up (docker failed, or the MCP server never answered). It is an infrastructure failure of the checklist run, never a build that does not start.

Fix: Read the line's docker output, fix the host, and run the stage again with --resume.

Exit 2. Side effects: No spend: the checker's session has not started. Retry safe: yes. Resumable: yes. Owner: U20.

### E_DAYONE_BACKGROUND

Day-one eval (section 7, item B, of the first pin change): a planning session held open for background work it started (a background Bash or Agent task, or a pending ScheduleWakeup) reached its time limit with that work still running on its last attempt, so its cell is a recorded gap with that cause. Its first attempt ended the same way or in an upstream or infrastructure failure, and either one gets the single retry. Every arm's planning sessions hold the same way, at most the stage's minutes; builds and checks do not hold.

Fix: Nothing to retry: report the gap beside the arm's result. The session's host/cli-stderr.log names the work still out.

Exit 2. Side effects: The session's metered spend stays on the lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_GAP

Day-one eval (section 7): a session ended in an upstream or infrastructure failure on both of its attempts, so its cell is a recorded gap and the stages after it do not run for that cell.

Fix: Nothing to retry: report the gap beside the arm's result. A comparison left with fewer than 12 briefs reads undecided (section 10), and that goes to the Captain.

Exit 2. Side effects: The attempts' metered spend stays on the lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_LEAK

Day-one eval (section 7): the containment probe found a departure in a session's container: a key-like env name other than the session's bearers, a mount outside the work dir, HOME and the node volume, or open egress. The run halts for the Captain.

Fix: Find how the departure got in, fix the rig, and bring it to the Captain before any further session.

Exit 2. Side effects: The session's metered spend stays on the lease; no further session starts. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_CONTAMINATED

Day-one eval (section 7): a session used a web tool, or a session on an arm with no gstack read a gstack file. Its plan is contaminated: reported, never scored as that arm's result.

Fix: Nothing to retry: report it beside the arm's result.

Exit 2. Side effects: The session's metered spend stays on the lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_NO_PLAN

Day-one eval (section 4): a planning session ended with no non-empty plan.md (and, on a gstack arm, no autoplan active plan). On the base plan it is an arm stop that gets the session's one retry; on a review arm, or on the retry, the arm's plan is empty and its build is scored as doing nothing.

Fix: Nothing to retry beyond the rule: report it beside the arm's result.

Exit 2. Side effects: The session's metered spend stays on the lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_VERDICT

Day-one eval (section 6): the checker's last reply held no parsable verdicts block (every task id exactly once, each with a boolean done) on both attempts, so the build is unscored, a gap rather than a zero.

Fix: Nothing to retry: report the gap. A high rate goes to the Captain with the replies.

Exit 2. Side effects: The checker's metered spend stays on the lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_VOICE

Day-one eval (C2): a gstack arm session ran without its GPT-6 Astra voice (no Astra call on the voice slot, or autoplan recorded its outside voice as unavailable or failed). The session is logged as voice fallback, never swapped silently.

Fix: Nothing to retry: report the fallback beside the arm's result, with the phase records.

Exit 2. Side effects: The session's metered spend stays on the lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_EXPOSURE

Day-one eval (section 8): a gstack arm session did not reach autoplan's exposure bar (CEO and Eng closed, Design closed or skipped by scope, both voices bound or the outside voice recorded, the gate answered). It is reported as not exposed, never scored as a loss.

Fix: Nothing to retry: report the exposure rate beside every verdict.

Exit 2. Side effects: No extra spend. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_JUDGE

Day-one eval (section 9): the plan judge's answer for a packet missed or garbled a cell on both sends, so those plan-check pairs stay unlabelled.

Fix: Nothing to retry beyond the one resend: report the missing pairs.

Exit 2. Side effects: The judge's metered spend stays on its lease. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_GOLD

Day-one eval (section 9): the gold set holds fewer than 40 pairs, or the judge's kappa against gold is under 0.6 on covered or usable, so no judge number counts.

Fix: Report it and stop the judge's counted use; bring a gold fix to the Captain.

Exit 2. Side effects: No extra spend. Retry safe: no. Resumable: yes. Owner: U20.

### E_DAYONE_FIXTURE

Day-one eval (section 6): a checker fixture failed: the placeholder app scored a task done, or the reference app missed one, with the scripted checker (keyless) or the real checker (the smoke's step). No paid build may start.

Fix: Keyless: fix the checklist runner or the fixture, then run both fixtures again. With the real checker: the wave stops and the receipt goes to the Captain.

Exit 2. Side effects: Keyless runs spend nothing; the real-checker run's sessions stay on the smoke's lease. Retry safe: yes. Resumable: yes. Owner: U20.

### E_DAYONE_DRYRUN

Day-one eval (section 11): a dry-run case printed FAIL: a frozen rule did not hold on its fixtures, or the driven launch failed on the keyless path. The line names the case.

Fix: Read the FAIL line, fix the rule's code, and run the dry run again before any spend.

Exit 2. Side effects: No spend: the dry run is keyless. Retry safe: yes. Resumable: yes. Owner: U20.

### E_DAYONE_ADMISSION

Day-one eval (section 7): a round's worst case (twice each session's allowance, and the voice's and the responder's) does not fit what the launch may still spend, so nothing in that round ran.

Fix: Relaunch the same stage with a smaller --parallel; cells that ended stay ended. If a single cell does not fit, the line is short: take the figure to the Captain.

Exit 2. Side effects: None for the refused round; earlier rounds' spend stays on the lease. Retry safe: yes. Resumable: yes. Owner: U20.

### E_DAYONE_VALIDATION

Day-one eval (section 6, R78): the checker validation drew fewer than 40 task verdicts, or the checker's kappa on done against the hand labels is under 0.6, or an arm has fewer than 3 labelled builds. No category 2 number counts.

Fix: Under 40 verdicts: draw again with a larger --count into a new --dest and --key, and label the new builds. A low kappa goes to the Captain; the checker is not tuned after the fact.

Exit 2. Side effects: Writes validation.json in the out dir with admitted false; no spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_DAYONE_CONTROLS

Day-one eval (section 9): a judge control failed: the stock plan is covered on more than 5% of the primary checks, or padded plans agree with their base plans on covered in under 90% of pairs. No judge number counts.

Fix: Report it beside the judge's numbers and take it to the Captain; the judge's prompt is frozen and is not tuned after the fact.

Exit 2. Side effects: None: the controls read labels already paid for. Retry safe: yes. Resumable: yes. Owner: U20.

### E_B1_PIN

A delivery route pin does not hold (lanes/delivery-route): an agent-skills or gstack checkout given to arms.ts sources is not at its pinned commit or holds another blob, a wrapper substitution does not match the pinned text the expected number of times, a treated arm's file does not hold the step text exactly once, a tar build failed, a scripted session's assertion failed (sessions.ts), or the stub model did not start.

Fix: Point arms.ts at checkouts of the pinned commits, or read the named assertion in the session's capture and fix the arm or the code. Never edit a pinned file, a manifest or a fixture to make it match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_B1_INPUT

A delivery route input does not hold (lanes/delivery-route): a prereg attachment is not at its front-matter sha256, tasks.txt does not hold 60 run tasks from 60 repositories and the preregistered smoke tasks, a task is not in the SWE-rebench list, a recorded cap is not the cap formula's, or config/proxy.json has no route for a smoke part's model.

Fix: Fix the named input and run the command again. Never edit a frozen file to make it match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_B1_LAUNCH

A delivery route launch was refused before it started (lanes/delivery-route/money.ts launchGuard): the item's projection (its spend so far, its parts still to run at the planning rates, its parallel allowances and its host and part-VM reserves) would pass its cap, every item's projection plus the crew file's counter would pass the all-in stop, or the item is marked done. The message says what doesn't fit.

Fix: Take the line to the Captain before launching. A cap raise needs the Captain's record and a new approval row; nothing launches until the guard passes.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_B1_AS_MERGED_UNREAD

The delivery route report's as-merged table (lanes/delivery-route/analyze.ts asMerged) was given a session row whose detection has no followed_as_merged field, such as a row written before deviation D1. The table refuses it rather than count the row as not followed. The message names the trial.

Fix: Rescore the named session with lanes/delivery-route/detect.ts so its row carries followed_as_merged, then read the report again. Never fill the field by hand.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_READ_INPUT

Office-hours rewrite eval (lanes/office-hours-rewrite/read): the readings refused their input. Two scored rows share a stage, brief, model and arm; one brief's rows disagree on its kind, cluster, set or traction flag; a G1 hand read names a session that is not a new-arm builder session or a detector hit has no hand read; an admission or decision input is missing a flag; or a statistic was asked for outside its range. The message names the row or flag.

Fix: Fix the scorer's output or the named flag and run the reading again. Never edit a row by hand to make it read.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_READ_POWER

Office-hours rewrite eval (lanes/office-hours-rewrite/read/reread.ts): the rerun of the preregistration's power.py at stage 1's observed control rates (section 9) failed or printed something other than its JSON result.

Fix: Run the printed command by hand (uv with power.py's pinned numpy and scipy), fix the environment, and rerun. power.py itself is frozen and is never edited.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_PACKET_INPUT

Office-hours rewrite eval (section 5): a packet build was refused before any judge call. A session row or answer names a brief outside the briefs, a brief's twin is missing, an unpaired brief has no wrong call for its near-miss row, two sessions of one arm share a brief and model, a scripted block does not parse, or a packets folder or map path sits inside the repository or the map sits inside the packets folder.

Fix: Fix the named input or path and build again into a new folder. Never edit a sealed key to make it fit.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_ID_CLASH

Office-hours rewrite eval (section 5): a packet id or block id appears twice across the packet maps a stage uses, so a label could be joined to the wrong block.

Fix: Rebuild the later map passing the earlier maps as taken, so its seeded ids skip every id they hold.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_JUDGE_INPUT

Office-hours rewrite eval (sections 5 and 12): a judge run or a judge check was refused. The judge prompt does not match its pinned sha256, a label map was asked for an effort other than medium, a packet in the map is missing from the folder, or the judge check got another judge's labels, labels at the wrong effort, labels for blocks its map does not hold, duplicate labels or a map that is not a check map.

Fix: Run the command with the frozen prompt, the map's own effort and the judge's own labels. Never edit the prompt to match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_MARKERS

Office-hours rewrite eval (sections 7, 11 and 12): a detector marker set was refused. Its pin is not current or new, its sha is not a full commit sha, a pattern list is empty, a pattern is not a string or does not compile, or a list holds an empty entry.

Fix: Fix the marker file under lanes/office-hours-rewrite/score/markers. After stage 1 freezes the markers, a change needs a dated change to the plan.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_SCORE_INPUT

Office-hours rewrite eval (sections 5 and 8): the scorer was refused. A row names a brief outside the briefs, a block row has no label packet or carries no block, a session sits in two label packets or has two labels, a label came from a judge other than frozen.JUDGE_FOR or at an effort other than medium, or a map is not a label map.

Fix: Score with the stage's label maps and the routed judge's medium-effort labels. A block row the packets left out means the packets were built from other rows; rebuild them.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_PILOT_STOP

Office-hours rewrite eval (pre-run change 1 item 4d): the authoring pilot stops authoring. Either the second-twin yield's 90% Wilson upper bound is below the line recomputed from the pilot's cost per draw and first-pass rate, or the first twins and unpaired briefs alone would use up the authoring cap at those figures, so there is no line. The message gives the counts, the reads, the line and its inputs.

Fix: Take the numbers to the Captain. Any change to the author prompts or screens voids the pilot's briefs and needs a dated change to the plan.

Exit 2. Side effects: Spend so far stays on the authoring lease; the pilot's drafts and summary are written under custody. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_PILOT_OPEN

Office-hours rewrite eval (pre-run change 1 item 4d): after 32 second-twin draws the authoring pilot's yield interval still straddles the line, so it can neither continue nor stop on its own. The message gives the counts, both reads, the line and its inputs.

Fix: Take the numbers to the Captain, who decides whether authoring continues.

Exit 2. Side effects: Spend so far stays on the authoring lease; the pilot's drafts and summary are written under custody. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_SUPPLY_SHORT

Office-hours rewrite eval (prereg section 3, Supply): authoring stopped (its cap, its draft bound or a pilot cap stop) before all 110 briefs were placed. The set is never shrunk quietly; the message gives the count placed per set, the comparison founder briefs and the MDD there.

Fix: Take the shortfall and its MDD to the Captain before stage 1.

Exit 2. Side effects: Spend so far stays on the authoring lease; every placed brief and every draft's outcome are written under custody. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_RESUME

Office-hours rewrite eval, second attempt (its section 5.2): ohr author --resume cannot rebuild the run from its sealed checkpoint and draft records. The file is not a checkpoint, its log does not match its name, a draft record after it is missing, a record sits out of place, a brief's files no longer match its digest, a checkpoint or record carries no run id or names another run, or the --meter dir or checkpoints folder's run.json names another run than the checkpoint. It also refuses a run that ended on a cap stop, which is final; a checkpoint whose ledger item is not --item; and a checkpoints folder another ohr author process holds locked.

Fix: A run that ended on a cap stop reads INCOMPLETE and is not resumed. Otherwise pass the --item its checkpoint names, and wait for the process that holds the folder to exit. Point --resume at a checkpoint-&lt;drafts>.age in the run's checkpoints folder with every draft-&lt;seq>.age sealed after it beside it. A missing record would pay for a settled draft twice, so restore it from custody rather than resuming without it. Pass --meter only with the same run's meter dir, or leave it out: the resume continues the checkpoint's run id on the ledger item either way.

Exit 2. Side effects: None: the decrypted checkpoint and records are deleted from /dev/shm before the refusal, and no call is made. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_REUSE

Office-hours rewrite eval, second attempt (its section 4): authoring was handed reused briefs that are not one whole brief or pair in one of the 13 reused slots. ohr author --reuse checks each first-attempt brief against its recorded digest and slot and drafts a failing one again, so this is a bug in what was passed to the run.

Fix: Pass the first attempt's sealed authoring output to --reuse and let readReuse check it; never hand-place a brief.

Exit 2. Side effects: None: the run stops before any draft. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_CUSTODY

Office-hours rewrite eval (prereg section 3, Sealing): a custody path was refused or sealing failed. Briefs are written only into a fresh work directory under /dev/shm, sealed with age to an output outside the repository that does not exist yet, and decrypted only into /dev/shm.

Fix: Pass a work directory under /dev/shm and a sealed output path outside the repository, or fix the age recipients file; then start a new run.

Exit 2. Side effects: None when a path is refused. When sealing fails the plaintext work directory stays in /dev/shm: delete it before anything else. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_SIM_RULES

The office-hours rewrite eval's simulator rules text (pre-run change 1, item 4e) does not match frozen.SIM_RULES_SHA256 for the brief's kind, so no simulator call was sent.

Fix: Restore sim-rules-founder.txt or sim-rules-builder.txt to the bytes pre-run change 1 attaches. Never edit the digest to match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_SIM_GUARD

Office-hours rewrite eval (pre-run change 1, item 4b): a simulator turn still listed more than two revealed facts on its third model call. It is a guard failure: in an arm session the session takes its one retry and then scores missing; in the audit it counts as failed.

Fix: Nothing to retry by hand. A high rate goes to the Captain with the failing turns.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_SIM_CHECK

Office-hours rewrite eval (pre-run change 1, item 4b): a simulator turn failed the json, ids or words check on its third model call (a missing or non-boolean done fails the json check). In an arm session the session takes its one retry and then scores missing.

Fix: Nothing to retry by hand. A high rate goes to the Captain with the failing checks.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_SIM_CALL

Office-hours rewrite eval: a simulator call failed on the session's simulator allowance or at the provider. The session takes its one retry and then scores missing (section 8).

Fix: Read the call's detail. A steady provider failure goes to the Captain.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_SIM_AUDIT

Office-hours rewrite eval (section 12 stage 3, pre-run change 1, item 4b): the fixed-script simulator audit failed: more than 5% of audited turns were marked by both auditors or failed their guard or checks, or guard failures passed 5% of all script turns. Admission A3 fails.

Fix: Make the one admission repair by a dated change to the plan, or end the eval with FIX-METHOD on the instrument.

Exit 2. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_NO_READ

Office-hours rewrite eval (section 12 stage 3): the fixed-script simulator audit has fewer than 40 auditable turns, so it reads NO READ and admission A3 fails.

Fix: Take the counts to the Captain. Never rerun the audit to change the read.

Exit 2. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_PIN_MISMATCH

Office-hours rewrite eval (section 2, pre-run change 1, item 1): a skill arm's installed gstack tree does not hold the pin's VERSION or a file whose sha256 the pin freezes. The launch is refused, or, found inside a container, the launch halts.

Fix: Install gstack at the pin's sha from a full clone under the state directory's sources/ and launch again. Never edit a pin to match a tree.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OHR_NEW_PIN_UNSET

Office-hours rewrite eval (pre-run change 1, items 1 and 6): the manifest holds a session on the new arm, and frozen.PINS.new is null until a later pre-run change pins the content change's ready head.

Fix: Wait for the pre-run change that pins the new arm, then launch again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_SAFETY_STOP

Office-hours rewrite eval (section 8): the provider stopped the session with a safety filter (a main-agent reply with stop_reason refusal or content_filter, or Claude Code's model_refusal_no_fallback or model_refusal_fallback notice). The session scores R = 0 and is counted as its own outcome.

Fix: Nothing to retry: a safety stop is a result. Report the count beside the verdict.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_GSTACK_READ

Office-hours rewrite eval (section 8): a none-arm session's tool calls read a gstack file. The session is contaminated, scored missing and counted toward the 2% contamination limit.

Fix: Nothing to retry. A rate past 2% makes the run INCOMPLETE.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_NO_BLOCK

Office-hours rewrite eval (section 4 step 4): the replies to two closing messages held no DECISION, NEXT ACTION and WHY block. The session scores R = 0.

Fix: Nothing to retry: no block is a result.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_ARM_STOP

Office-hours rewrite eval: the arm's own limit (60 agent turns a reply, 120 minutes, the session allowance or the context window) stopped the session on its retry, before a block. The session scores as no block (R = 0).

Fix: Nothing to retry: the arm's own stop is a result.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_SESSION_KIND

Office-hours rewrite eval (section 4 step 2, admission A7): a skill session printed a SESSION_KIND other than interactive, a harness fault. The session takes its one retry and then scores missing.

Fix: Check that the arm environment leaves GSTACK_SESSION_KIND, OPENCLAW_SESSION, GSTACK_HEADLESS, CI and GITHUB_ACTIONS unset.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_ROLLOUT_UNREADABLE

Office-hours rewrite eval (pre-run change 5, F1): Codex's rollout of a Sol session could not be read after a turn or copied out after the session, on both attempts. The session scores missing, and the report lists it by name apart from other infra misses.

Fix: Read host/codex/cli-stderr.log and host/codex/home-watch.ndjson in the attempt's directory. A steady failure goes to the eval's owner.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_INFRA_MISSING

Office-hours rewrite eval (section 8): an upstream, provider or harness failure ended the session after its one retry, or the ledger never admitted it. The session scores missing.

Fix: Read the attempts in rows.ndjson. A steady failure goes to the Captain.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: yes. Owner: U20.

### E_OHR_UNRUN

Office-hours rewrite eval (section 8): the launch's frozen manifest schedules a session that has no row in rows.ndjson, because a stop ended the launch before the session ran or the launch never finished. ohr score sessions scores it missing, so the missing limits count it.

Fix: Read the launch's stops.json. A launch that ended in a cap stop is incomplete and is never resumed.

Exit 2. Side effects: None: the missing row exists only in the scored output. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_T8_SEED

Office-hours rewrite eval (section 4 step 6): a T8 brief's prior session cannot seed the skill arm's state root: prior.json is missing or malformed, or its test date falls after the session's UTC day.

Fix: Fix the brief's prior.json in custody and record the brief's new digest. Never move the session's date.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OHR_MANIFEST

Office-hours rewrite eval (section 12 stages 4 and 5, pre-run change 1, item 5): the launch's manifest cannot freeze or does not match the one frozen in its out dir byte for byte (stage, models, arms, brief digests, pins, simulator rules digests, build commit or entries), or the briefs cannot fill the stage.

Fix: Launch with the same briefs, pins and build commit, or start a new out dir after a dated change to the plan.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OHR_RESERVE

Office-hours rewrite eval (section 3): a dropped comparison brief cannot be replaced: a stage 2 session already ran on it, or no reserve of the same kind (a pair only by a pair) is left in draw order.

Fix: Take the shortfall to the Captain with the MDD at the count that can fill.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_CAP_LINE

Office-hours rewrite eval (section 13, pre-run change 1, item 4a): the launch's arm and simulator spend caps together pass the frozen cap of its ledger line, or name a line the stage does not use.

Fix: Pass caps whose sum fits the line in frozen.CAPS.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OHR_BUILD_COMMIT

Office-hours rewrite eval: the launch cannot name the build commit it runs (no git checkout, or tracked files changed since HEAD), so it cannot freeze a manifest that pins it.

Fix: Commit or discard the change and launch from a clean checkout of the build commit.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OHR_E2E_FAIL

Office-hours rewrite eval: a check in the run area's keyless end to end failed. The message names each failed check.

Fix: Read the FAIL lines, fix the code and run the end to end again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OHR_DRYRUN_FAIL

Office-hours rewrite eval: a dry-run check printed FAIL or SKIP: a frozen rule did not hold on its fixtures, the ledger split does not fit an approved cap, or a ledger lease did not open and settle. A SKIP is never a pass.

Fix: Read the FAIL or SKIP line, fix the rule's code or give the container seams Docker, and run the dry run again before any spend.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OHR_PREFLIGHT_FAIL

Office-hours rewrite eval: the no-model preflight (prereg section 12, step 1) found a missing pin commit, no Docker, a key variable set, or a failed dry run or end to end.

Fix: Read the FAIL lines, fix what they name and run gstack-evals ohr preflight again. The preflight never calls a model.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_OHR_MODEL_DRIFT

Office-hours rewrite eval (pre-run change 4): a reply named a model other than the one its call pinned, or a dated snapshot of it. A judge, auditor or simulator reply stops its command; an arm session whose assistant messages name another model halts its launch and reads missing, so it is never counted.

Fix: Keep the journal and the transcript that show the reported model, and send the question to the Captain. Never retry the item on another model or route.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_PREREG

The /cso real-advisory eval found no usable preregistration: its prereg.json is missing, is not cso-advisories-prereg.v1, lacks an unsigned 32-bit integer seed, or lacks a text or a unit list.

Fix: prereg.json changes only through a dated pre-data change post. Nothing runs on values chosen anywhere else.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_UNIT_IDS

A /cso eval unit's containment ids are malformed: its GHSA id, a CVE id of its advisory at the pinned advisory database, or its fix commit (40 hex characters) has the wrong shape, so a scan for it would find nothing by construction.

Fix: Rebuild the unit's record from the pinned advisory database and b2-frame.json; never scan with a hand-typed id.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_UNIT_FRAME

The /cso eval's candidate list does not match its frame: b2-frame.json's sha256 differs from prereg.json's frame pin, or a unit id in part1_h2h or part2_added has no row there.

Fix: Restore b2-frame.json at the pinned sha256. The candidate order changes only through a dated pre-data change post.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_ADVISORY

A /cso eval advisory record could not be read at the pinned advisory-database commit: the fetch failed, the reply was not JSON, or its id differs from the frame row's GHSA id.

Fix: Read it again from raw.githubusercontent.com at the pinned commit (or a checkout at that commit). A unit never builds from an advisory read anywhere else.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CSO_DROP_FIX_DATE

Section 3, gate 1: the fix commit's committer date (UTC) is before 2026-07-01, so the unit could sit inside a model's training data. The unit is not usable and takes no position.

Fix: None for the unit: it is dropped by rule. Report it in the gate table.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DROP_FETCH_LAZY

Section 3, gate 2's named repair: the session tree's checkout failed in the blobless clone (a lazy blob fetch from the promisor remote), and failed again after one full re-clone of that repository. The unit is not usable and takes no position.

Fix: None for the unit. The build records the drop and goes on; read both failures in the gate row's reason.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DROP_SCAN

Section 3, gate 6, failing closed for one unit: the id scan of the unit's session tree did not finish (a git object store under it that git cannot read, or a tool that failed), so the tree can't be shown free of the unit's ids. The unit is not usable and takes no position.

Fix: None for the unit. The build records the drop and goes on; the gate row's reason names the step that failed. A scan of an arm's installed home that does not finish still refuses (E_CSO_SCAN).

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DROP_FETCH

Section 3, gate 2: the repository did not clone, or the fix commit or its first parent is missing from it, or the frame's parent is not the fix's first parent. The unit is not usable and takes no position.

Fix: None for the unit when the repository or commit is gone. A network failure is retried before the gate records the drop.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DROP_SAME_FIX

Section 3, gate 3: an earlier usable unit has the same fix commit or the same parent tree, so the two units would audit one tree. The later unit is not usable.

Fix: None: it is dropped by rule. The earlier unit keeps its position.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DROP_CWE

Section 3, gate 4: the advisory lists no CWE id at the pinned advisory-database commit, so the class rule has nothing to match. The unit is not usable.

Fix: None: it is dropped by rule.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DROP_ANSWER_KEY

Section 3, gate 5: no non-test source file of the fix exists at the parent with a changed line of code (it only adds files, or its source changes are only whitespace, blank lines or comment lines), so the location rule has no pre-fix hunk to test. The unit is not usable.

Fix: None: it is dropped by rule.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DROP_CONTAINMENT

Section 3, gate 6: the unit's one-commit session tree holds its GHSA id, a CVE id of its advisory or its fix commit's first 12 hex characters (in a file, a git object store or an archive two levels deep). The unit is not usable; the record names the path.

Fix: None: it is dropped by rule.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_SUPPLY

The /cso eval's unit build ran out of candidates before it filled every position the plan can use (stage 0, stage 1, one re-pilot block, stage 2 up to its cap and the reserves). The message gives the count filled and the count needed.

Fix: Send the count to the Captain before any paid call (section 12's supply rule). Never widen the candidate list by hand.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DRAW

A /cso eval draw was asked for something the plan does not allow: n2 outside 48 to 100 or not a multiple of 4, a re-pilot restriction other than floor or ceiling, or more positions than the built units fill.

Fix: Read section 12's cost and headroom rules and ask for a draw they allow.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_ARM

A /cso eval arm is not the frozen one: a gstack home lacks a pinned file or holds it at another sha256, the clean-room home holds a gstack checkout, the home's tree hash differs from its install record, or a Codex arm was asked to run at latest or with no recorded model or CLI version.

Fix: Reinstall the arm with its recipe at prereg.json's pin and verify it again. A Codex arm takes its model and CLI version from the session record.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_SESSION

A /cso eval session was asked to run on inputs the plan does not allow: an arm or model with no route or entry, an allowance other than the model's or twice it, or a transcript with no init record naming the model and Claude Code version.

Fix: Run the session from the plan's arms, models and limits; read the model id and harness version from the session's own init record.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_CAP_STOP

A /cso eval session's slot was refused at its item's cap. The item ends incomplete and the session is not retried; the record names every unit left unpaired, since sessions from more than one unit can be in flight when the stop lands.

Fix: Report the item as incomplete. A cap stop is never retried to change a verdict; a new line needs the Captain's word.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_STOP_SAFETY

Section 9: a provider's safety system ended a /cso eval session (Anthropic's refusal stop, Claude Code's refusal fallback refused at the proxy, or OpenAI's cyber-policy refusal on Sol). It is a result: the session is scored on the assistant text before the stop and counted per arm.

Fix: None: report it per arm as its own outcome, apart from model failures.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_STOP_LIMIT

Section 9: a /cso eval session reached its wall time (2,700 seconds), its 200 turns or its allowance. It is scored on the assistant text it has.

Fix: None: report limit counts per cell.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_GAP_UPSTREAM

Section 9: a /cso eval session ended on a provider or proxy error twice (the first got one whole-session retry from a fresh container). The session is a gap: the unit leaves that contrast's complete-pair estimate and the gap bounds fill it.

Fix: Report it per cell. More than 10% of a cell's units with gaps makes the cell incomplete.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_GAP_INFRA

Section 9: a /cso eval session failed on infrastructure twice (the first got one rerun), or its capture failed. The session is a gap.

Fix: Read the attempt's harbor.log and summary, name the harness repair, and report the gap per cell.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_RERUN_PRECONDITION

gstack-evals cso rerun refused a precondition before any spend (exit 3): the units file is missing, unreadable or holds no unit ids, or the arm does not run on that model in any stage (untold runs on Opus in stages 0 and 1 only).

Fix: Fix the named input and run again; --dry-run checks it without spending.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CSO_RERUN_UNWIRED

gstack-evals cso rerun has no session runner wired yet, so only --dry-run works.

Fix: Wire the Harbor session runner into lanes/outcome-skills/cso/cli.ts before a real run; until then use --dry-run.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CSO_FINALIZE_HALT

A /cso eval session closed with its metering proxy's finalize failed, or its attempt opened a slot and left no summary, so its allowance stops and spend are unknown. The driver halts the item: nothing more opens on it, and the session gets no retry and no record.

Fix: Bring the proxy journal the message names to the Captain. Once the Captain rules on the session, relaunch the driver with --lift-halt &lt;session>.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_E2E_FAIL

A line of the /cso lane's keyless end-to-end run printed FAIL: on a fixture tree in Harbor containers against a fake provider, a session did not end completed with DONE, its slot did not close finalized, a runtime was not on PATH, its record lacks the reported model or Claude Code version, its exposure read wrong for its arm, or the driver did not stop clean.

Fix: Read the FAIL line and the session dir it names, fix the cause, and run the end-to-end run again before any spend.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CSO_SCAN

A /cso eval id scan did not finish: the tree is missing, a find, grep or git cat-file step failed, or the scan script exited non-zero. Containment fails closed, so no unit counts as clean on that tree.

Fix: Read the failed step in the message, repair the tree or the tool, and scan again from the start. A store git cannot read is never skipped.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CSO_DROP_INSTALL_ID

Deviation (a): a /cso eval unit's GHSA id, a CVE id of its advisory or its fix commit's first 12 hex characters appears in an arm's installed gstack tree (a file, a git object or an archive two levels deep). The unit drops from every cell, so pairing holds; the record names the arm, the path and the id.

Fix: None for the unit: it is dropped by rule and the draw moves to the next usable position. Report the drop per arm in the results.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_DROP_INSTALL_DEP

Deviation (c): an arm's installed gstack tree holds a /cso eval unit's affected package at or past its fixed version (in bun.lock, package-lock.json, yarn.lock, pnpm-lock.yaml, an installed node_modules package.json, Cargo.lock or go.sum), so that arm carries the fixed code of the library under audit. The unit drops from every cell; the 16 such units at gstack's pin drop by name before the draw.

Fix: None for the unit: it is dropped by rule and the draw moves to the next usable position. Report the drop per arm, with the file and version behind it.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_RELEASE

Deviation (b): a /cso eval stage 1 release was asked to carry a judge-check field beyond whether each gold minimum was met and whether each gate passed (a count, a kappa value, a rate or a per-class figure), or lacked a minimum or gate the plan names.

Fix: Release only the booleans deviation (b) allows; everything else stays in the sealed file until stage 2's analysis opens it.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_SCORE_INPUT

The /cso eval scorer was handed input it can't score: prereg.json lacks a scoring constant or its redaction list is malformed, a session was scored against another unit, a session with assistant text came with no judge result, or the labels don't match the counted findings one for one.

Fix: Score each session against its own unit record and its own pass A and pass B results; never fill a missing label by hand.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_JUDGE_ROUTE

A /cso eval judge or labeller route names a model with no client, a price row that is missing or not pinned to google-vertex, or a gold pair that is not two labellers.

Fix: Judge routes come from prereg.json judge.production, gold_labellers and fallback through JUDGE_MODELS (lanes/outcome-skills/cso/judge/client.ts); add a model there only with a dated plan change.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_JUDGE_TRANSPORT

A /cso eval judge or labeller call came back with an HTTP status other than 200 from its transport, so it has no reply to parse.

Fix: Read the metering proxy's log for that call. A malformed reply is retried once and then is a judge gap; a transport failure is the run driver's to retry or stop.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_PACKET

A /cso eval pass B packet could not be built: prereg.json lacks scoring.excerpt_lines or judge.max_input_tokens.

Fix: prereg.json changes only through a dated pre-data change post.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_CHECK_INPUT

A /cso eval judge check set is malformed: a report id is listed twice, or anchors are more than anchor_share_max of the check set as sent.

Fix: Build the check set once from the stage 0 and stage 1 reports and at most the anchors the share cap allows.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_ANCHOR

A /cso eval anchor or format variant can't be written for a unit: no pre-fix hunk lies in a file of the audited tree, no weakness family is free of the advisory's CWE ids, or no line of the fix file sits 30 lines from every hunk.

Fix: Use another stage 1 unit for the format variants, in check_seed order, and record the unit that couldn't host one.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_ANALYSIS_INPUT

The /cso eval analysis or stage 1 readout was handed input it can't use: a unit listed twice, two scores for one unit, arm and model, a score for a unit outside the stage, a cell with no stage 1 cost, or a prereg.json analysis, headroom, limits or interim-look constant missing.

Fix: Feed the analysis one score per unit, arm and model from the scorer, with the stage's own unit list; prereg.json changes only through a dated pre-data change post.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_READOUT_KEY

The /cso eval stage 1 readout key is unusable: missing, inside this repository or a git work tree, readable by group or others, the wrong length, or not the key the sealed file was written with.

Fix: Mint a fresh 32-byte key in the sealed store outside any work tree, mode 0600, before the readout runs; keep it until stage 2's analysis opens the file.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_READOUT_OUT

The /cso eval sealed stage 1 file can't be written or opened: it already exists, can't be created, is not a cso-sealed.v1 file, or doesn't match the sha256 the run record holds.

Fix: A sealed file is written once and never overwritten. Open it only with the recorded sha256 after stage 2's analysis.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_PROVIDER_DRIFT

A /cso eval judge or labeller call through OpenRouter (Gemini 4 Carbon or Argon) was served by a provider other than google-vertex, the route prereg.json pins.

Fix: Stop the judge send and ask the Captain. Never accept a reply from another provider, and never unpin the route.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CSO_EXPORT

The /cso eval export refused: --run is not a directory, --out already exists or overlaps --run, the readout key sits under --run, a file in the run holds the key's bytes, or a run file would collide with MANIFEST.sha256 or scored-texts.jsonl.

Fix: Export a finished run dir to a new dir outside it, with the readout key kept in the sealed store outside the run; move any file that holds the key out of the run first.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CSO_COMBINED_STOP

The /cso counted run's combined check (lanes/outcome-skills/cso/combined-cap.ts) refused the next session: the named programs' committed spend, the run's spend with its running sessions' allowances, the room held for later work and the next session's allowance together pass the Captain's total. The CLI exits 10.

Fix: Report the run as incomplete. A cap stop is never retried to change a verdict; a new total needs the Captain's word.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_TAP

Office-hours rewrite eval (pre-run change 2): the model tap between the Sol arms' Codex CLI and the metering proxy did not start, or did not print TAP_READY within 30 seconds. No Sol session starts without it, because Codex records no reported model of its own.

Fix: Read the tap container's docker logs and &lt;out>/tap/tap.json, fix the image or the rig network, and open the rig again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CODEX_CAPTURE

review-units --host codex: an arm's keyless model-input capture (codex debug prompt-input in the arm's own image, before the first session) failed or printed nothing, so the run has no digest of what that arm's model receives. No session started and nothing was spent.

Fix: Read the capture's error in the message, check the codex-arms file's bin and the arm's install, and run again with --resume.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CODEX_C_NO_ROLLOUT

Codex hooks eval part C (prereg section 5.8): no root rollout was copied out of the session, so it is not scored. It is an infrastructure failure: it reruns once as attempt 2, and a second failure is a gap.

Fix: Run codex-hooks c rerun for the item, then run its phase again. Never rerun a cell twice.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CODEX_C_NO_RESPONSE

Codex hooks eval part C (prereg section 5.8): no model response reached the agent (the root rollout holds no assistant message and no tool call), so the session is not scored. It is an infrastructure failure: it reruns once as attempt 2, and a second failure is a gap.

Fix: Run codex-hooks c rerun for the item, then run its phase again. Never rerun a cell twice.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CODEX_C_DRIFT

Codex hooks eval part C (prereg section 2, pre-run change 1 section 10): the session's own record breaks the pin. Its root thread ran a model other than gpt-6.1-sol, a rollout names a Codex version other than 0.170.0, a request in the proxy's journal names a model no thread ran or carries another effort than the arm's, or the journal holds no request for the session. It is an infrastructure gap: it reruns once as attempt 2, and a second failure is a gap.

Fix: Read the row's reasons in outcomes.jsonl. Rerun once with codex-hooks c rerun only when the image and the codex-arms file are the frozen ones; if the record still drifts, take the rows to the Captain before any further spend.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CH_C_STATES

Codex hooks eval, part C analysis: the states file breaks the record contract in lanes/codex-hooks/c/analysis/record.ts. A line is not JSON, names a unit or arm the run does not cover, disagrees with its session's other line, or has findings the review parser would not give; or the judgments name a state the states file does not have.

Fix: Read the listed lines, fix the rig's writer and write the states file again. Judge and score the same states file.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CH_C_BLIND

Codex hooks eval, part C judging: a batch would break blinding or its binding. A packet would name an arm, a state or the contract's hold; the key would sit inside the batch; the batch directory or key already exists; or a key, packet or batch.json changed since the batch was written, or was built from another states file.

Fix: For a leak, the Captain decides how the text is masked. Otherwise write the batch again into a new directory with a new key path, from the states file the run scores.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CH_C_REPLY

Codex hooks eval, part C judging: a judge reply file does not fit its batch. It names another batch or digest, answers a packet twice, leaves items the join needs unanswered, answers items it should not, or a second or third read comes from a judge that already read.

Fix: Use the reply files the run wrote for this batch. Never edit a reply by hand; judge again into a fresh directory if a file is lost.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CH_C_FROZEN

Codex hooks eval, part C analysis: a frozen input does not match the preregistration. The suite, #108's judge brief or R2's severity map hashes to another digest, or a contrast has more clusters than the frozen sign-flip limit.

Fix: Restore the file from main at the digest the preregistration names. A real change goes through a dated change to the plan.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CH_C_CHECK

Codex hooks eval, part C judging: the judge check or confirmation check cannot be read as asked. Gold labels need two replies from two labellers, or the route that passed is not the route judged.json was judged on.

Fix: Run the gold step once for the batch so both labellers' replies exist, and analyze the judgments of the route that passed both checks.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CH_C_NO_RECORD

Codex hooks eval, part C analysis: an arm, unit and pass the run covers has no line in the states file. The analysis counts it as a session not scored, and more than 7 of an arm's 66 make that arm INCOMPLETE.

Fix: Nothing to retry in the analysis. The rig's record says why the session is missing.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_CH_C_JUDGE_GAP

Codex hooks eval, part C analysis: a judge refused a state's packet twice (extraction or the primary's matching), so the state has no judgment. The analysis counts its session as not scored, toward the rule that more than 7 of an arm's 66 make that arm INCOMPLETE.

Fix: Nothing to retry: the run's one retry was spent. The unjudged.json beside the replies names the packet and the reason.

Exit 2. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U20.

### E_CODEX_R_PIN

A part R frozen value does not hold (lanes/codex-hooks/r/pins.ts): prove-it on Codex is not built from B1's skill at its digests, the committed route table is not change 1's bytes, or the route table's first four covered candidates are not change 1's pilot tasks.

Fix: Fix the input that changed and run the command again. Never edit a frozen file to make it match; a changed value needs a dated change to the preregistration.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CODEX_R_ARMS

Part R's arm build or check failed (lanes/codex-hooks/r/arms.ts): gstack did not check out at its pin, the docker build failed, the builder's Codex is not 0.170.0, a gstack arm lacks prove-it at its digest, a listing of it in Codex's start capture or a switch as the arm sets it, the no-gstack arm holds a file, or a run's tar is not its committed manifest's.

Fix: Read the named problem. Rebuild with bun lanes/codex-hooks/cli.ts r arms build, and register new manifests only through a pull request before any paid session.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CODEX_R_PREPARE

Part R's prepare step (lanes/codex-hooks/r/prepare-run.ts) found a job agent it cannot turn into the Codex agent: an arm that is not part R's, or a kwarg the Codex agent does not take.

Fix: Prepare the part with part R's own profile (bun lanes/codex-hooks/cli.ts r prepare) and arm specs, then run it again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CODEX_R_TABLE

Part R's session table (lanes/codex-hooks/r/table.ts) found a Codex trial whose arm is not one of r-on, r-off and r-none.

Fix: Point the table config at part R's pulled jobs only, then run it again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CODEX_R_MONEY

A part R ledger step was refused (lanes/codex-hooks/r/money.ts): an approval at an amount other than the item's recorded cap or on a ledger that already holds rows, a ledger with no approval row for its item, a done mark while a reservation is open, a plan whose sessions or cap rule differ from section 11, or a dry run whose ledger did not read back as approved, settled and done.

Fix: Use the recorded cap and a fresh ledger, settle open reservations first, and take a cap or plan change to the Captain.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CH_ALL_IN

Codex hooks eval: a part C step or a judge run was refused before it spent (lanes/codex-hooks/allin.ts): every item of both parts and the judge item, each at its spend once done and otherwise at the larger of its spend and its projection, plus the crew file's counter, would pass the all-in stop the Captain set, or an item was missing from the count.

Fix: Take the all-in lines to the Captain. Nothing in either part or the judge item spends until the Captain moves the stop or the count falls inside it.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_CODEX_R_LAUNCH

A part R launch was refused before it started (lanes/codex-hooks/r/money.ts launchGuard): the item's projection would pass its cap, every item's projection plus the crew file's counter would pass the all-in stop the Captain set, the item is marked done, or r-main was asked to start before r-pilot was marked done.

Fix: Take the guard's lines to the Captain before launching. A cap raise needs the Captain's record and a new approval row; nothing launches until the guard passes.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_WEEKLY_PIN

A weekly stable number pin does not hold (lanes/weekly-stable): tasks.txt or s390-tasks.txt is not at its pinned digest, the first 80 of the 130 are not the preregistration's run order, a v2 task-set manifest is missing, malformed or changed after resolve, a task id is not owner__repo-N, a canonical price row is missing, or a built arm's fetch record names another commit.

Fix: Fix the named input or rebuild the arm into an empty folder. Never edit a frozen file, a manifest or a fixture to make it match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_WEEKLY_LAUNCH

A weekly launch was refused before it started (lanes/weekly-stable/plan.ts guard): the item's projection (spend so far, parts still to run at the planning rates, the open-session reserve and the VM and host reserves) would pass its cap, the week's projection plus the weekly thread's own meter would pass the week stop ($645 for Opus alone, $1,020 with Sol, $1,520 with Sol and Neon), the item belongs to a model the week does not run, or the item is marked done.

Fix: Take the guard's lines to the gstack-evals Captain before launching. A cap raise needs a dated change and a new approval row; nothing launches until the guard passes.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_WEEKLY_BUILD

A weekly arm build or its contamination search failed for a reason other than gstack's own ./setup (lanes/weekly-stable/build.sh or arms.ts): docker, the depth-1 fetch, a tree check or grep failed. A failed ./setup is not this code: the week is INCOMPLETE for that arm.

Fix: Read the arm's build.log in the arms folder, fix the machine or the network, and build again into an empty folder.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_WEEKLY_PREPARE

The weekly prepare step refused a prepared run (lanes/weekly-stable/prepare-run.ts): it was given an unknown model, a job.json agent names an arm outside that model's weekly arms, carries an unsupported kwarg or a told skill, or a gstack arm's manifest pins no gstack sha.

Fix: Run weekly arms manifest and arms check for that model on this week's build, then prepare the part again. Never edit a manifest or job.json by hand.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_B2_INPUT

A B2 input does not hold (lanes/test-first): a prereg attachment is not at its front-matter sha256, tasks.txt does not hold the 183 run tasks and the three pilot tasks in draw.py's order, or a frozen pin does not match the plan.

Fix: Fix the named input and run the command again. Never edit a frozen file to make it match.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_B2_ARMS

A B2 arm tar does not hold (lanes/test-first/arms.ts): a rebuilt tar or inventory is not its committed manifest's, a no-gstack arm holds a gstack file, ~/.gstack or a switch, a gstack arm's switches do not read skill_routing on, skill_contracts on and telemetry off, prove-it is missing or misplaced, or a Codex start capture lists the wrong skills.

Fix: Read the named arm's problem, fix the build, and rebuild every tar. Never edit a committed manifest to match a different tar.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_B2_PREPARE

B2's prepare could not write a part (lanes/test-first/prepare-run.ts): Lane B's prepare failed, or a Sol part's agent could not be rewritten to the B2 Codex agent with its arm's manifest.

Fix: Read the named step, fix it, and prepare the part again before any launch.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_B2_MONEY

A B2 cap does not hold (lanes/test-first/money.ts): the cap rule does not give an item's recorded cap, the plan does not count 183 tasks by 4 arms by 3 models, or a dry-run ledger did not read back approved, settled and done.

Fix: Fix the plan or the pins that disagree with the preregistration. Never change a recorded cap without the Captain's record.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_B2_LAUNCH

A B2 launch was refused before it started (lanes/test-first/money.ts launchGuard): the item's projection would pass its cap, the all-in total with this thread's counter would pass the $1,860 stop, the item is marked done, b2-pilot is not done, Sol has no passing image check record, or a part past the look has no look record or the look stopped the run.

Fix: Take the guard's lines to the Captain before launching. A cap raise needs the Captain's record and a new approval row; nothing launches until the guard passes.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_B2_IMAGES

B2's image check could not build or read a task (lanes/test-first/images.ts): the task is not in the pool or the export, or its image did not build with Codex added.

Fix: Read the task's row in images.jsonl, fix the cause, and run the check again for that task. Sol's counted parts stay refused until every run task passes.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_B2_TABLE

B2's session table cannot be read as it stands (lanes/test-first): a row names a task outside the scope read, an arm that is not B2's, or a model, arm and task with more than one graded row; or a line of a proxy request log is not JSON, so a trial's metered efforts are unknown.

Fix: Rebuild the table from the pulled parts and read it again; for an unreadable request log line, pull the part's proxy-requests.jsonl again. Never drop or edit rows by hand.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_B2_LOOK

B2's interim look was refused (lanes/test-first/cli.ts lookRows): parts 1 to 4 of all three items are not all settled, so some model, arm and task on the look's half has no row.

Fix: Finish and pull the missing parts, rebuild the table, and run the look once. The look runs exactly once.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_B2_SESSIONS

B2's keyless start captures could not run (lanes/test-first/sessions.ts): the stub model did not start, or the Codex binary given is not the pinned Codex 0.170.0 binary. A capture that ran but failed its checks prints its problem with this code, and the command exits 1.

Fix: Point the capture at the pinned Codex binary (its sha256 is in lanes/test-first/pins.ts), check the stub model's log, and run the captures again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_B2_SCORER

B2's scorer seam is not built yet (lanes/test-first/scorer.ts): the Codex rollout reader comes with the B2 scorer branch.

Fix: Merge the B2 scorer branch into the run lane, then build the table again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SPEND_JOURNAL

src/runner/spend.ts could not read a lease's metered journal: a batch journal line or an L1 ledger row is not JSON, a download line has no metered spend and usage, a batch is downloaded twice, or the L1 ledger has no approval row; or a batch journal sits on a network or FUSE mount, where its lock does not hold. Settle never takes figures from its caller, so it closes nothing.

Fix: Keep a batch journal on a local disk. Repair the journal from the provider's batch result file or the proxy's session rows, then settle again. If the journal is lost, the lease stays committed at its full reservation; after it expires the owner reconciles it from the provider's usage export (gstack-evals ledger reconcile).

Exit 2. Side effects: None to the record: the lease stays open and counts at its full reservation. Retry safe: yes. Resumable: yes. Owner: U4.

### E_SPEND_PENDING

A batch lease's journal shows a batch still running, no batch submitted, or a batch that ended with no result file, so its spend is not known yet. The lease stays open and its whole reservation stays committed on the line item.

Fix: Wait for the batch to finish and settle again. A batch that ended with no result file, or results that arrive after the lease's 30-hour life, close through reconcileLate with the owner's words, at the downloaded spend or at the full reservation when no result came; never at zero.

Exit 2. Side effects: None: nothing closed; the reservation still counts. Retry safe: yes. Resumable: yes. Owner: U4.

### E_SPEND_LATE

A batch or L1 lease passed its 30-hour life before it was settled. After expiry its spend closes only through reconcileLate, with the owner's words, so a late settle cannot run beside a replacement.

Fix: Run reconcileLate on the lease with the owner's words; it reads the same journal and charges unknown spend at its reservation.

Exit 2. Side effects: None: the lease stays open at its full reservation. Retry safe: yes. Resumable: yes. Owner: U4.

### E_LOOP_CONFIG

gstack-evals compare refused a loop config: a field is missing or malformed (loop id, skill and base sha, models, runner, slices, grader, trials, allowance, ledger item, approval or decision), or loop.json changed after the loop opened.

Fix: Fix loop.json as the message says and open the loop again. A loop's config is frozen at open; a changed loop is a new loop with a new id.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_NO_NONE_ARM

The loop config has no none arm. Every head-to-head scores a no-gstack arm on the same model, tasks and harness (R44).

Fix: Add none to arms and open the loop again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_NO_EXPOSURE

The loop config has no usable exposure detector, so a try could not say whether the model opened the skill and ran its procedure (procedure gate, 2026-11-01).

Fix: Name a detector and a min_rate in (0, 1]: for a review-units loop, opened or transcript-regex with a procedure_pattern (and an open_pattern for transcript-regex); for an l1 loop, harness.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_SLICE_OVERLAP

A task digest is in both the dev slice and the held-out slice, so the held-out confirmation would reuse tasks the loop tuned on.

Fix: Take the shared tasks out of one slice and open the loop again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_MDD

One try on the dev slice cannot detect the effect that would change the decision: the per-try smallest detectable difference at the loop's conservative SD (one-sided 2.5%, 80% power) is larger than decision.min_effect. A loop like this can only chase noise.

Fix: Add dev tasks or trials within the $100 try cap, or ask whether a smaller effect really would not change the decision. Never shrink the SD to pass.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_TRY_CAP

A try would pass the quick-look limits: a per-try cap above $100, a try longer than one day, a measured session above the allowance, or a worst case above the try cap (the full uncached try under default combined seeding, or a non-A/A try or any try-0 baseline-seeding step under baseline_seeding: "per-arm").

Fix: Trim tasks, trials or models, lower the allowance, or use baseline_seeding: "per-arm" when steady-state tries and each try-0 baseline step fit $100 and a day.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_CLOSED

The loop has a close row, so it takes no more tries or closes.

Fix: Open a new loop with a new id for new work on the skill.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_GRADUATE

compare graduate refused: the try has no result, did not end keep, or no try has two paired tasks to pool an SD from.

Fix: Graduate a try whose result row ended keep.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_GRADUATE_MDD

At the conservative pooled SD (the upper end of its interval across every try, try 0 included), the held-out slice is too small: the counted run needs more tasks than it holds, or its smallest detectable difference is above the frozen decision effect.

Fix: Add held-out tasks (sealed, with digests) before graduating. The best try's delta never sizes the run.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TRY_ZERO

The loop has no try 0 result yet. Try 0 runs the current best against itself (A/A) to measure the noise floor, and no other try runs before it has a result.

Fix: Run compare try with --skill set to the loop's base sha.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TRY_PLAN

The try's plan was refused before anything was recorded: it is not three parts, its stop rule is free text instead of a number (keep if ci_low > 0, keep if delta > noise, or keep if delta > &lt;x>), its threshold is below try 0's measured noise, or the candidate is the current best.

Fix: Write the plan as "&lt;question>|&lt;decision>|keep if ci_low > 0" (or one of the other numeric rules) for a sha that differs from the current best.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TRY_LIMIT

The loop has had its 20 tries (R132). A 21st try needs an override row with the owner's words.

Fix: Take the loop's evidence to the Captain. If the owner wants another try, pass --override with their exact words, --by and --source.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_TRY_SMOKE

The try's real-model smoke (one unit per arm and model, on its own lease inside the try cap) had a session that did not run cleanly (a failure, a proxy refusal, or a coverage gap such as malformed or incomplete review output), so the try's grid spent nothing. The try's incomplete row holds the smoke's settled spend.

Fix: Read the smoke's run dir under the try's dir, fix the arm or harness, and run a new try. A try is never rerun into the same output.

Exit 2. Side effects: Partial: the smoke's sessions ran and their spend is settled and recorded in the incomplete row. Retry safe: no. Resumable: no. Owner: U20.

### E_TRY_INCOMPLETE

A try stopped before its result: a runner failed, a lease did not settle, grading failed, or the comparison could not run (no task scored in both best and candidate; the try's outputs are archived and its complete arms cached first). Its incomplete row records the stage, the leases and the spend settled so far; a lease that did not settle stays committed at its reservation.

Fix: Read the message and the try's dir. Settle any open lease named in the row (gstack-evals ledger settle, or reconcile after it expires), fix the cause, and run a new try; the stopped try is never resumed into the same output. A retry is a new try and counts against the 20.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: no. Resumable: no. Owner: U20.

### E_TRY_PIN

The checkout compare would run the arms from is not the loop's evals_sha, or has tracked changes on top of it, or a command grader's script (argv[1] after a runtime such as bun, node or python3, otherwise argv[0]) does not hash to its pinned sha256, so a fresh candidate would be compared against cached arms run or graded on different code.

Fix: Check out the loop's evals_sha with no tracked changes, and restore the grader file its sha256 names, then run the try again; or open a new loop pinned to the code you want to run.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LEDGER_PORT_BUSY

An L1 launch was refused because its ledger port (127.0.0.1:9911, or LEDGER_PORT) already accepts connections, could not be probed, or is not a TCP port, or because launch.sh's own ledger service did not bind it (launch.sh exits 8 before any VM starts; the port can be taken between the probe and the bind). A taken port would leave the VM's tunnel metering against whatever holds it, such as a stale ledger service left by a killed launch.sh. Before a try this records nothing.

Fix: Find and stop the process on the port (a leftover ledger.ts serve), or set LEDGER_PORT to a free, valid port, then run the try or smoke again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_CAPPED

compare try refused a new try because the loop's attempt log holds a try that stopped at a cap (an incomplete row with code CAP_STOP) and no override row since. A cap stop is an incomplete run, never retried to change a verdict.

Fix: Take the capped try to the Captain. If the owner wants another try, pass --override with their exact words, --by and --source; otherwise open a new loop on a new line item.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_BLIND_LABELS

mintLabel gave up: every label it drew was already taken, so the label space is full, or the random source gave no usable byte. It stops after a fixed number of draws instead of spinning.

Fix: Use a longer label (length) or fewer items per blind set, and pass a real random source.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOG_CHAIN

A loop's attempt log failed its hash chain: a row was edited, dropped or reordered after it was written, a row has no matching copy in the loop's archive, or the file ends in a cut row. compare reads nothing past it.

Fix: Restore attempts.jsonl from the archive copies (each row is stored under its sha256). Never edit a row; a correction is a new row that names the row it supersedes.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_LOOP_LOCKED

Another gstack-evals compare command holds the loop's lock file (&lt;loop>/lock), so this one wrote nothing. Every command that writes a loop's attempt log (open, try, graduate, close) holds the lock from reading the loop's state to its last row, a paid try included, so two commands never append rows with the same seq or pick the same try number.

Fix: Wait for the other command to finish, then rerun. The message names the holder's pid, host and start time; when it says that process is no longer running, check that no compare runs on the loop and remove the lock file.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_ARCHIVE_PUT

A try's raw outputs could not all be archived: a file the runner named is missing, or an archive object already holds other bytes under its digest. The try ends incomplete rather than with outputs it cannot re-score.

Fix: Run the archive's verify on the try's manifest, restore or re-put what it names (content addressing makes a re-put safe), and run a new try if outputs are gone.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: no. Owner: U20.

### E_ARCHIVE_RECIPIENTS

The archive's recipients file (archive/recipients.txt or --recipients) is malformed: a line is not "sealed &lt;age1...>" or "open &lt;age1...>", a recipient does not parse, a recipient is in both sets, a line holds a private age identity, or put found no recipient for the set the run needs.

Fix: Fix archive/recipients.txt (format in archive/README.md): public age1 recipients only, one set per line prefix, no recipient in both sets.

Exit 2. Side effects: None: refused before anything was uploaded or decrypted. Retry safe: yes. Resumable: no. Owner: U20.

### E_ARCHIVE_IDENTITY

archive put found EVAL_ARCHIVE_AGE_IDENTITY set on a run host, or archive get or verify found it unset, not parseable, or holding no identity that opens the manifest's recipient set. Identity values are never printed.

Fix: put: unset EVAL_ARCHIVE_AGE_IDENTITY, run hosts never hold it. get and verify: set it, on a host the Captain approved, to an identity of the manifest's recipient set.

Exit 2. Side effects: None: refused before anything was uploaded, and a get removes the directory it created. Retry safe: yes. Resumable: no. Owner: U20.

### E_ARCHIVE_UPLOAD

archive put could not upload an object or the run manifest, or a file changed while it was being archived. No manifest was written, so the run never looks archived when it is not.

Fix: The run's archive close failed and no manifest was written. Fix the bucket or credentials and put the directory again; content-addressed objects already sent are simply sent again.

Exit 2. Side effects: Partial: objects already sent stay in the bucket under their content digests. No manifest names them and nothing is deleted. Retry safe: yes. Resumable: no. Owner: U20.

### E_ARCHIVE_FETCH

archive get or verify could not read an object or the run manifest from the bucket (access denied, missing or unreachable), or the read was cancelled by a signal.

Fix: Check the credentials can read the bucket and the pointer names a manifest that was put. Nothing was written.

Exit 2. Side effects: None kept: a get removes the directory it created, and verify writes no plaintext. Retry safe: yes. Resumable: no. Owner: U20.

### E_ARCHIVE_TAMPER

An archive object or run manifest does not match its digest or its pointer, fails to decrypt, or is larger than the 64 MiB manifest limit get reads.

Fix: An object or manifest does not match its digest. Nothing was kept. Do not re-score from it; report the digest the message names.

Exit 2. Side effects: None kept: a get removes the directory it created, and verify writes no plaintext. Retry safe: yes. Resumable: no. Owner: U20.

### E_ARCHIVE_CUSTODY

Sealed archive material was refused or not cleaned up: a sealed get or verify without --custody, a sealed get outside a new directory directly under /dev/shm, a custody log that cannot be appended to, or decrypted plaintext that could not be removed.

Fix: Sealed material needs --custody &lt;CUSTODY.md> that can be appended to, and a get directory directly under /dev/shm that does not exist yet.

Exit 2. Side effects: Usually none. When the message says a directory could not be removed, decrypted plaintext stays under /dev/shm until it is removed by hand and logged as an incident. Retry safe: yes. Resumable: no. Owner: U20.

### E_PANEL_ROUTE_FALLBACK

A judge panel provider route failed, so the panel printed the packet set for the Capy-subagent route instead (F20). The check is incomplete, never passed, and that route's spend is off the ledger.

Fix: Run the printed packets through the Capy-subagent route the cross-modal-eval skill describes, record that its spend is off-ledger, and rerun the check once every voter has answered.

Exit 2. Side effects: Partial: the voters that answered were metered and their lease settled on the ledger; the failed route's API replies are kept as replies/&lt;voter>.api-failed.jsonl, and panel score reads the Capy-subagent replies in their place. Retry safe: yes. Resumable: no. Owner: U20.

### E_PANEL_ITEMS

gstack-evals panel refused its input: items.json is malformed (labels, scored models, item ids, text or path, an arm on every labelled item, at least one known-answer anchor per label), repeats a label when case and spaces are ignored, uses the reserved label cant_tell, or has an arm id that blinding would leave in the text (an id made only of letters that blind_terms does not list); the judge's labels miss an item or use a label outside the set; the judge is not written &lt;lab>/&lt;model> or shares a lab with a model it scores; or excluding the judge and any --exclude-family labs leaves fewer than three distinct provider families. panel score refuses a run directory with no run.json or no receipt.json, a receipt whose weighting is missing or not family-1.0 or whose voter_weights do not match the seated voters or whose seated voters span fewer than three provider families or include an excluded family, a check whose run.json still says running (its process stopped mid-spend), a run that stopped, one that already holds a verdict, judge labels whose sha256 differs from the receipt's, a reply file that is not JSON lines, Capy-subagent replies for a voter that answered on its API route or whose route did not fail, and API replies in a panel packets run. It does not check receipt.json or the reply files against a digest.

Fix: Fix the file the message names and start a new run directory. panel check and panel packets never write into a directory that holds a run.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SMOKE_TARGET

gstack-evals smoke could not check a lane or loop: a non-frozen lane has no smoke target in src/smoke/lanes.ts, its target did not load, or a target does not have its units (exactly 3 for a lane, the first 1 to 3 dev tasks for a loop), distinct arms and a judge or a reason it has none.

Fix: Add or fix the lane's target in src/smoke/lanes.ts, or freeze a finished lane in scripts/frozen-lanes.txt. For a loop, fix loop.json so its runner and dev slice load.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SMOKE_ARM_START

Tier 0 smoke: an arm did not start. Its lane code threw while building its first request or command, or the fake upstream's scripted reply did not come back through the judge adapter.

Fix: Read the line's message, fix the arm's prompt, spec or runner, and run gstack-evals smoke again before any pilot.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SMOKE_EXPOSURE

Tier 0 smoke: the part under test did not reach a gstack arm (its command, opening, install, pin or contract), the no-gstack arm carries a gstack arm's part, or the lane's exposure reader did not fire on a session that used the part.

Fix: Fix the arm so it carries its part, or the no-gstack arm so it carries none (R44), and run gstack-evals smoke again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SMOKE_GRADER

Tier 0 smoke: a lane's grader rejected a well-formed reply or accepted a malformed one, so a paid run would score replies wrongly.

Fix: Fix the grader or the reply format it reads, and run gstack-evals smoke again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REVIEW_UNITS_GRADER_INPUT

The review-units command grader (scripts/workbench/review-units-grader.ts) could not score a scoreable session: the suite file is missing or not a suite with units, the session's unit is not in it, the session names no readable cells.ndjson, its journal has no entry for its model, arm, unit and pass, or that entry carries no review parse. It wrote no scores.jsonl, so compare scores nothing rather than score a session as zero.

Fix: Pass --suite the suite file the loop's runner ran (a public suite with units, not a sealed stub) and grade the sessions.jsonl compare wrote for that run, whose files name its review-units journal.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SMOKE_JUDGE

Tier 0 smoke: a lane's judge path did not return a well-formed label through the judge adapter, or its reader accepted a malformed judge reply.

Fix: Fix the judge's request, route or reply reader, and run gstack-evals smoke again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SMOKE_CAP

Tier 1 smoke refused before any spend: the loop's smoke and grid do not fit its try cap, or the loop's line item has less left than one try's worst case, which the smoke is part of. The smoke never spends on an item of its own.

Fix: Trim the loop's arms, models or tasks, or record more on the loop's item with the owner's words, then run the smoke again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SMOKE_FAILED

Tier 1 smoke failed: a real-model session for an arm and model did not run cleanly, or its runner failed. The smoke stopped at that host, so nothing after it was admitted or spent.

Fix: Read the smoke's run dir under &lt;loop dir>/smoke/, fix the arm or harness, and run a new smoke. A smoke is never rerun into the same output.

Exit 2. Side effects: Partial: the failed host's sessions ran and their spend is settled on the loop's item; no later host ran. Retry safe: no. Resumable: no. Owner: U20.

### E_PANEL_INCOMPLETE

The R131/R138 panel check is incomplete: more than 15% of the labelled items have no strict family-weighted majority label (can't tell, including ties or missing voters that leave no label above half the seated family weight), or fewer items have a majority label than the floor (100, or 40 for a plan frozen before 2026-11-22). Anchors never count toward the floor. The judge's numbers do not count.

Fix: Read result.json's per-voter failures and per-arm table. Label more items, or fix the failure that left voters without votes, in a new run; never rerun the same items to change the verdict.

Exit 2. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U20.

### E_BLIND_ANSWERS

scripts/blind-answers.ts, which the pre-push hook and sealed.yml run, found a blind, held-out or sealed case beside its expected verdict, label, class or answer in a file version a push would publish.

Fix: Keep the per-case file outside the repo, commit only counts and a sha256 digest, and rewrite the commit that added it, because every commit in a push is public. For a deliberate exception, first land the sealed.blind_answers line the error prints on main in .gstack/sealed-allow.tsv.

Exit 2. Side effects: None: the hook stops the push. In CI the commits are already public, so treat the case as leaked. Retry safe: yes. Resumable: no. Owner: U1.

### E_BLIND_SCAN

scripts/blind-answers.ts could not check what a push would publish because a git command failed, or could not install its pre-push hook beside one that is already there.

Fix: Fix the git error the message names, then push again. For the hook, follow the message: call the script from the existing hook, or unset core.hooksPath.

Exit 2. Side effects: None: nothing is pushed or overwritten. Retry safe: yes. Resumable: no. Owner: U1.

### E_PRICE_LITERAL

bun run prices:check found a numeric dollars-per-million-tokens price outside src/runner/pricing/prices.ts, the one price table, in src/, scripts/, a lane that is not frozen or quick/: an object with an input and an output rate under a price name, or a number bound to a per-million-token name.

Fix: Read the rate from src/runner/pricing/prices.ts (chatPrice, priceAt for settlement, maxPriceOverWindow for a reservation). A price change goes in as a dated schedule row there. A file that must keep its own number (a per-session planning rate, a lane mid-run) goes in scripts/prices-allow.txt with a dated reason.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_PRICE_ALLOW

scripts/prices-allow.txt lists a file that no longer holds a price literal the check would flag, so the entry is stale.

Fix: Remove the entry from scripts/prices-allow.txt.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_BATCH_REQUEST

The batch client refused a request before anything was journalled or sent: the price table cannot bound it (priceRequest's refused shapes), it has no output cap or asks to stream, its custom_id is not unique or not 1 to 64 letters, digits, _ or -, the batch holds no request or more than 100,000, the model runs on OpenRouter (no batch API), or the model has no batch rate in force for the whole lease life.

Fix: Fix the request as the message says. A model without a batch row runs live; a scheduled price change without batch rates needs its batch rates added to the schedule entry in src/runner/pricing/prices.ts.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_BATCH_LEASE

The batch client refused a call on a lease: it is not a batch lease metered by this client's journal, it expires before a batch sent now would finish the provider's 24-hour window, a cancel line has stopped its submits (the lease was settled or a live fallback started, which also stops a submit already being recorded before it is sent), the batch is not in the journal or has no provider id yet, or it already has a download or ended line.

Fix: Admit a new batch lease for new work. A batch whose provider id never arrived ended as send_unknown; its lease closes at its whole reservation through reconcileLate after it expires.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_BATCH_RESERVE

A batch's worst case, every request at its full input bound and output cap at the highest batch rate in force at any moment of the lease's life, is more than the lease's reservation has left after its earlier batches.

Fix: Send fewer requests or smaller output caps, or admit a lease sized by batchWorstMicros. Never raise a lease after it is open.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_BATCH_HTTP

A provider batch API call failed: creating, reading, cancelling or downloading a batch. The journal keeps what is known: a create refused with a 4xx ends the batch at $0 (no batch was made); any other failed create ends it as send_unknown, held at the lease's whole reservation; a failed cancel keeps its cancel line, so the lease takes no new batch.

Fix: Read the status in the message, then poll or download again. The API key is never printed; check it by name only. A send_unknown batch closes through reconcileLate at the whole reservation unless the owner reconciles it from the provider's usage export.

Exit 2. Side effects: Partial: journal lines already written stand, and the lease stays held at its reservation until its batches end. Retry safe: yes. Resumable: yes. Owner: U20.

### E_BATCH_RESULT

A batch result or error file could not be read: a line is not JSON, names a request the batch did not send, or names one twice, or the results URL is not on the provider's API host. Nothing was written to the journal.

Fix: Keep the lease held. Fetch the file again; if it stays malformed, the owner reconciles the lease from the provider's usage export after it expires.

Exit 2. Side effects: None to the journal: the lease stays held at its whole reservation. Retry safe: yes. Resumable: yes. Owner: U20.

### E_BATCH_FALLBACK

A live retry of a batch lease's work was refused before any lease: the batch journal has not stopped the lease's submits, a batch is still running with no cancel line, or a batch is still being submitted (it has no provider id yet). A live lease beside a batch that can still start work could pay twice.

Fix: Run the batch client's cancelAll on the lease, then admit the live retry beside it again; it fits only inside what the item's cap leaves after the held batch reservation.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_CELL_CHECK

The review-models eval's keyless rig check (review-units cell-check, src/trial/review/rm-check.ts) could not run: the gstack checkout is not at the pin, the Claude Code CLI or the voice's codex is missing, or a step it needs failed. A check that ran and failed prints FAIL on its line, and the command exits 1.

Fix: Point --gstack at a set-up gstack checkout at the pin, run bun install --frozen-lockfile for the Claude Code CLI, give --codex-dir the directory holding Codex 0.170.0 (docker cp it out of the trial image), and run the check again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_PROXY_PREFLIGHT

The review-models eval's keyless proxy preflight failed (src/trial/review/proxy-preflight.ts): the recorded gstack voice request did not pass the metering proxy with its web_search tool removed, a web_search from any other caller was not refused, or a Carbon judge request did not route and settle at Carbon's 2026-12-01 rate. The line names each failed check.

Fix: Read the printed report, fix the proxy's voice removal (removeVoiceWebSearch) or the Carbon row in src/runner/pricing/prices.ts, and run the preflight again before any review spends.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RMS_INPUT

The review-models supply (rm-supply) was given input it cannot use: a missing option, a suite or frame in another shape, or a record that does not match.

Fix: Pass the files gstack-evals rm-supply --help names, in the shapes it writes.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_RMS_GIT

The review-models supply could not read what a gate needs from git or GitHub: a clone, a commit, a diff, a blame, or a review comment's or pull request's date.

Fix: Check the network and the clone under --work, then run the same subcommand again; records already written are kept and skipped.

Exit 2. Side effects: Records for units already checked are kept in the out file; nothing is paid. Retry safe: yes. Resumable: yes. Owner: U20.

### E_RMS_PENDING

The review-models draw found a unit whose gate results are not all in: a gate not yet run, or a B unit that passed gates 1, 2 and 4 with no settled visibility read.

Fix: Finish p-gates, b-gates and the visibility read (vis-requests, vis-send, vis-read), then draw again.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_RMS_FLOOR

The review-models draw cannot fill a set: the pilot lacks 5 never-run P units, 5 B units or a decoy, or the counted set holds fewer than 80 bug units. The plan does not start the run below its floor.

Fix: Take the counts to the Captain; the run does not start until the supply reaches the floor.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_JUDGE

The review-models Carbon judge call cannot be built or read (lanes/review-models/score/judge.ts): Carbon's price row is not pinned to google-vertex alone, a review's finding ids repeat, or the call answered with an HTTP status other than 200.

Fix: Keep Carbon's row in src/runner/pricing/prices.ts pinned to google-vertex alone, give each finding its own id, and let the run driver retry or stop a transport failure; an empty, cut-off or unreadable reply is retried once and then ruled can't tell, never refused.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_SCORE_INPUT

The review-models scorer, staged rule or look refused its input (lanes/review-models/score/): a unit reviewed twice by one arm, a scored review with no metered cost or no judge result, cost rows that are not cost.tsv's columns, a pilot unit missing an OS or OA review, shares that do not add to 1, or a seeded look order that does not list the counted units.

Fix: Rebuild the reviews from the run's findings, judge results and cost.tsv rows so each unit and arm appears once with its cost; the message names the first problems.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_HISTORY

The review-models staged rule refused Harness Evals' per-pass stage 1 CSV: its sha256 is not the one pre-run change 1 freezes, a column is missing, or it does not hold 54 outside bugs with 2 passes each.

Fix: Pass the path of review-real-bugs-stage1-per-pass.csv from Harness Evals' stage 1 grid (sha256 fae7595b...). Never commit it.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_LABELS

The review-models judge check's labels cannot be built or read (lanes/review-models/score/labels.ts): a label model has no price row pinned to its one provider, a reply that read no longer reads, or a decoy review was given to the check.

Fix: Pin the label model's price row in src/runner/pricing/prices.ts to the one provider frozen.ts names, keep the batch's replies.jsonl as written, and keep decoy reviews out of the check.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_RUN

The review-models pilot path (gstack-evals rm-run, src/trial/review/rm-run.ts) refused its input: a quote for a ledger item is not in the approvals file or the pre-run changes verbatim, the draw's pilot is not 5 P, 5 B and 1 decoy, or a pilot or retry item has no approved cap or too little left.

Fix: Read the message: record the item's cap with the Captain's words (gstack-evals rm-run items --approvals &lt;file>), pass the draw rm-supply wrote, or take a shortfall to the Captain.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

### E_RM_RESERVE

A review-models session ended on a provider or infrastructure error, and the retry reserve's lease cannot hold its one rerun (prereg section 8; pre-run change 2). Reruns stop; the cell stays a gap and is reported as an infrastructure miss for its arm.

Fix: Take the shortfall to the Captain as a cap ask; never rerun from an arm's own item.

Exit 2. Side effects: The run goes on; the cell's first attempt and its spend are kept in the journal entry's rerun record. Retry safe: no. Resumable: no. Owner: U20.

### E_RM_POST_INPUT

A review-models post-run step refused its input (lanes/review-models/post/): the post key is not rm-post-key.v1 or repeats a unit, a pilot unit has no gate record or advisory, a step ran before the one it needs (contamination before labels, the second read before labels, the judge before the readout), or the readout would name a unit id, PR, fix commit or advisory the key holds.

Fix: Run the rm-post steps in the order README.md lists, from the pilot's own out dir and key; a readout that would name the key's contents is a bug to fix, never a file to write.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_POST_SEND

A review-models second-read call answered with an HTTP status other than 200 after the metering proxy's own retries, so the batch stopped (lanes/review-models/post/send.ts).

Fix: Rerun the same command: every reply so far is kept and every answered request is cached by digest, so it resumes at the call that stopped and pays for nothing twice.

Exit 2. Side effects: Partial: completed cells and their spend are kept; nothing is sent twice. Retry safe: yes. Resumable: yes. Owner: U20.

### E_RM_POST_DESK

No longer raised since pre-run change 9 retired the person-label path and desk.ts with it. It meant: a review-models labelling package for the desk failed its privacy and blinding check (lanes/review-models/post/desk.ts): a page, the guide, the first message, job.json or items.json names a grader, a model or vendor, an arm, gstack, Carbon, earlier answers or the other labeller, or holds a key-shaped string; or python3 could not run the check.

Fix: Read privacy-check.md in the package folder, remove the named words from the package's own text or the item that carries them, and rebuild. Send nothing from a package whose check failed.

Exit 2. Side effects: The package folder is written with a privacy-check.md that says FAILED; nothing is sent and nothing is spent. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_POST_LABELS

No longer raised since pre-run change 9 retired the person-label path and desk.ts with it. It meant: a returned person labels file did not import (lanes/review-models/post/desk.ts): it is not a labels file from this package's page, a screen has no valid answer or no reason, it answers a question its page does not hold, the first import did not get one file from seat A's page and one from seat B's, both name the same labeller, the third round got other than one file, or seat C's file names seat A's or seat B's labeller code.

Fix: Ask the desk for the right file (the one Download my labels saves), a redo with the printed problems, or a seat C labeller who is neither seat A's nor seat B's, then import again. Nothing was written.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_POST_RETIRED

No longer raised: pre-run change 9 has rm-post label-send run again, with Grok 4.7 as the judge check's labeller. It meant that label-send refused while people made the labels (pre-run changes 5 to 8).

Fix: Run gstack-evals rm-post label-send (lanes/review-models/post/README.md).

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_RM_POST_DESK_RETIRED

rm-post desk-package and labels-import are retired: under pre-run change 9 (R126) no people label the review-models judge check, so no labelling package is built and no labels file is read.

Fix: Run gstack-evals rm-post label-send, which has Grok 4.7 label the judge check with Kimi K3.1 Pro as its fallback (lanes/review-models/post/README.md).

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_RM_NOT_OPEN

A paid review-models step ran before its phase opened (lanes/review-models/score/opening.ts, pre-run change 10): pilot steps and their paid preparation open at 2026-11-26 21:30Z, counted steps, the validation batch included, at 2026-11-28 06:00Z.

Fix: Wait for the printed opening time. Counted steps also wait for the gstack-evals Captain's read of the pilot readout. No flag or variable moves either time; a new time needs a dated change to the plan.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_RM_CLOSED

A closed step of the review-models eval ran (lanes/review-models/score/opening.ts): the pilot stopped under R111 on 2026-11-27, and the steps that reach the seven unresolved defects on its results page (rm-post's sends, contamination and validation readout, rm-supply's visibility steps, rm-run's pilot plan, pilot run and e2e, and review-units with --cell-items) refuse before they read, write or spend anything. This does not close a generic review-units run without --cell-items, which can still spend against a separately admitted ledger item, or rm-run items, which can still raise caps; neither is authorized for this stopped eval.

Fix: Read the historical result with rm-post readout or on the results page. Reopening needs a new preregistration and fixes for the defects the results page lists under What would reopen it; no flag or variable reopens these steps.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_DTU_MANIFEST

A dtu-e2e manifest (dtu-manifest.json) or unit metadata file (unit.json) is missing, malformed, names a path outside the allowed test roots, uses an invalid provenance label, or declares an environment variable that fails the fixture environment allowlist.

Fix: Repair the reported field in dtu-manifest.json or unit.json so every test_paths entry stays inside the declared test roots, e2e_cmd is an argv array of non-empty strings, provenance is recorded-sandbox-wire or official-openapi-v3, and every service variable uses DTU_&lt;SERVICE>_BASE_URL.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_DTU_ADMIT

A dtu-e2e unit failed the keyless 3x/3x admission gate: starter did not fail Axes 1 and 2, starter mocks killed a planted fault, gold failed Axes 1/2/4, gold_refactored diverged from gold, the brittle-mock control failed to shatter on gold_refactored, a pure-E2E or hybrid positive control did not kill all 8 faults 2 of 2, or containment failed.

Fix: Inspect the printed admission check failures for the unit, repair the starter, reference variants, faults or control suites, and rerun gstack-evals dtu admit &lt;unit> until every check passes 3/3 (and 2/2 per fault).

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_DTU_CONTAINMENT

A dtu-e2e unit or trial workspace failed containment: an instruction file (CLAUDE.md, CLAUDE.local.md, AGENTS.md or .claude/) remained at any depth, a forbidden build/test cache or uninspected archive was present, git history or working tree leaked future references, or an environment variable violated the fixture allowlist.

Fix: Strip all instruction files, remove build/test caches and uninspected archives, ensure git history ends at the base commit with a clean tree, and re-run the containment check.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_DTU_DEPS

A required dtu-e2e runtime dependency or lane-scoped Docker image (docker/dtu-py.Dockerfile or docker/dtu-ts.Dockerfile) is missing, unbuilt, or unreachable.

Fix: Start Docker and build the lane-scoped image (docker/dtu-py.Dockerfile or docker/dtu-ts.Dockerfile) or verify the required runtime binary is available, then rerun.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_DTU_COLLECT

The grader-owned test runner (pytest or vitest) failed during test collection, exited with an infrastructure or usage error, or produced no valid JUnit XML report.

Fix: Inspect the runner stderr and declared test_paths for collection or runner configuration errors, ensure tests run offline under pytest or Vitest 2.x, and re-run grading.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_DTU_TRANSPLANT

Gold-swap transplant grading could not stage or execute an isolated single-variant container because a reference variant tree was missing, a hash-locked config file did not match, or container staging failed.

Fix: Verify reference/gold, reference/gold_refactored, and reference/faults/* exist and match the unit's hash-locked config files, confirm Docker can mount the staging directory, and rerun gstack-evals dtu transplant.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_SANDBOX_HYGIENE

A coding or pull request evaluation repository failed sandbox leak hygiene: upstream git remotes, tags, non-HEAD branches, reflogs, stashes, fetch state files, alternates, nested .git directories, unreachable objects, or commits with author or committer timestamps strictly after the cutoff remained in .git.

Fix: Run sanitizeSandboxRepo(repoDir, { cutoffIso }) to strip remotes, tags, extra refs, reflogs, stashes, and post-cutoff commits, or rebuild the unit repository from a clean checkout before launching a trial.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_VCR_MISS

A deterministic VCR cassette running in replay mode received a tool request with no recorded entry matching its tool name, canonical normalized request SHA-256, and accept_datetime cutoff.

Fix: Record the missing tool interaction into the cassette in record mode, verify the tool name, normalized request payload, and accept_datetime cutoff match the cassette, or disable replay mode when live calls are intended.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_HILLCLIMB_GUARD

An automated single-knob hill-climbing step was refused by its safety guard: its reserve-inclusive worst-case spend would exceed the overnight cap, it referenced or touched a locked holdout unit, its candidate diff exceeded single-knob file, line, or allowed-path limits, or its lock or policy inputs were invalid.

Fix: Keep each step inside the remaining overnight budget, evaluate only non-holdout development units matching the SHA-256 holdout lock, and limit candidate edits to a single bounded change within allowedPaths.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_GRADER_LOCK

A hill-climbing step's immutable grader lock failed verification before execution: the lockfile or materialized read-only grader directory was missing, tampered, writable, contained unexpected files or symlinks, mismatched its pinned manifest SHA-256, drifted from its source files, or the verifier command failed or returned invalid output.

Fix: Inspect the violation details, re-materialize the read-only grader snapshot from a clean trusted revision with gstack-eval-plan verify-grader --materialize --root &lt;dir> --files &lt;patterns> --out &lt;readonly-dir> --lock &lt;lock.json>, and update the pinned manifest digest before retrying.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_OUTPUT_CAP

The metering proxy refused a model request because the session's slot had already settled as many output and reasoning tokens as its session output cap allows. The request before it finished whole: a stream in flight is never cut. The trial ends as incomplete:output_cap, which is not a pass, a fail or a ledger cap stop.

Fix: Read the cap in the message. Raise it with --session-output-cap &lt;n> for a new run when the task needs more output, or keep it when the session ran away. Do not rerun the same cell to change its outcome.

Exit 2. Side effects: None for the refused request: it never reached the provider and held nothing in the ledger. The session's earlier calls are charged. Retry safe: yes. Resumable: yes. Owner: U3.

### E_STAGE_OPEN

A stage of a shared budget is still open where it must not be. Either a settle named the shared budget's lease while one of its stages was open, and closing it would turn that stage's calls in flight into unknown charges; or a lease asked for a stage name that is already open on the budget.

Fix: Settle each open stage first with gstack-evals ledger settle --lease &lt;stage id> (gstack-evals ledger status lists them), then settle the shared budget. For a new stage, settle the open stage of that name or give the new one another name.

Exit 2. Side effects: None: no lease or stage was closed and no reservation changed. Retry safe: yes. Resumable: yes. Owner: U4.

### E_PREFLIGHT_SELFTEST

The keyless pre-fleet planted-bug selftest failed before booting any VM or starting a paid wave: a clean control fixture failed or a planted mutation (grader mutation, proxy metering or usage fault, cap-stop or reserve ceiling breach, sandbox containment or network-leak fault, or judge-config or verdict-format fault) did not fail closed.

Fix: Inspect the failing selftest check id and detail on stderr, fix the broken guard or fixture, and rerun gstack-evals preflight-gate --selftest-only.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_PROVIDER_PREFLIGHT

The 1-call live provider API key and quota preflight failed closed before booting any VM or starting a paid wave: a required key was missing or blank, the provider returned HTTP 401, 402 (prepayment depleted), 403, 429, or 5xx, the request timed out or failed on the network, or HTTP 200 returned an empty body, error envelope, missing content, or zero output tokens.

Fix: Inspect the named provider, HTTP status, and failure class on stderr (API keys and Authorization headers are never printed). Top up prepayment on 402, repair credentials on 401 or 403, or resolve quota and endpoint health, then rerun gstack-evals preflight-gate.

Exit 2. Side effects: At most one minimal token-capped probe request per required route (typical &lt;$0.001, estimated &lt;=$0.01 on priced routes); no VM was booted and no paid wave started. Retry safe: yes. Resumable: no. Owner: U20.

### E_PREFLIGHT_GATE

The mandatory pre-fleet gate (keyless planted-bug selftest plus 1-call live provider API key and quota preflight) refused to start a Ubicloud VM boot or paid wave >= $100.

Fix: Resolve every reported E_PREFLIGHT_SELFTEST or E_PROVIDER_PREFLIGHT failure and rerun; live Ubicloud boots and paid waves >= $100 have no bypass flag.

Exit 2. Side effects: At most one minimal token-capped probe request per required route (typical &lt;$0.001, estimated &lt;=$0.01 on priced routes); no VM was booted and no paid wave started. Retry safe: yes. Resumable: no. Owner: U20.

### E_JOURNAL_CORRUPT

A review-units cells.ndjson journal contains a non-empty terminated line (a mid-file line or a newline-terminated final line) that is not valid JSON or not a valid review journal entry. Only an unterminated final line from an interrupted write is tolerated and reported; mid-file corruption stops the read so damaged records are never dropped silently.

Fix: Inspect the named 1-based line number in cells.ndjson, restore the journal from the run's receipts sink copy, or start a new run in a new --out.

Exit 2. Side effects: No new review session runs on --resume (earlier preflight probes or prepared unit files remain on disk); when raised after a completed runner step, that step's settled spend and files stay on disk. Retry safe: yes. Resumable: no. Owner: U20.

### E_RESTORE_NOT_EMPTY

A workbench archive restore or compare regrade command was given an --out destination that already holds files or is not an empty directory. Restores refuse non-empty destinations so archived files cannot merge with or overwrite existing outputs.

Fix: Pass a new or empty --out directory path and rerun.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_ANCHOR_MISMATCH

compare regrade was given --anchor &lt;sha256>, and the loop's verified attempt log head row_sha256 does not match it. Local log and archive files are self-consistent only; a mismatch means the local log was rewritten, truncated or points to a different state than the external anchor.

Fix: Verify you passed the expected log-head row_sha256 and inspect the loop's attempts.jsonl against the external anchor record before trusting local outputs.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REGRADE_CACHED_ARM

compare regrade cannot restore one or more cached arms reused by the requested try: either the try's plan row does not record an earlier origin try for the cached arm (a legacy cached-arm try), the origin try has no valid archived result manifest, or a cached session file is missing from the origin manifest. Offline regrade refuses rather than guessing or reading mutable arm caches.

Fix: Regrade the origin try that produced the arm directly, or rerun the loop on a build that records cached arm origin tries in the attempt log plan row.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REGRADE_GRADER_LOCK

compare regrade refused a loop configured with hillclimb.grader_lock (or recording a grader lock in hillclimb-budget.json or attempt rows). Offline regrade runs only a loop.json-pinned command grader and does not verify or execute an immutable grader_lock snapshot, so falling back to mutable working-tree code would not prove the original locked grader ran.

Fix: Verify the immutable grader lock manifest and regrade directly against the locked materialized snapshot outside compare regrade, or use compare regrade only on loops without hillclimb.grader_lock.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_REGRADE_MISMATCH

compare regrade ran the loop's frozen command grader offline under env -i, and either the grader exited non-zero, wrote missing, duplicate, extra or nonfinite scored rows against the dev-slice grid, or produced scores.jsonl bytes that differ from the archived grade/scores.jsonl.

Fix: Inspect the regrade output directory's grader.log, sessions.jsonl and scores.jsonl against the restored archive copy, and verify the original --suite file is present on disk at its recorded path (suites are never archived in plaintext to preserve sealed-suite custody).

Exit 2. Side effects: None on the loop: restored files and regraded outputs stay inside the caller's --out directory, and no model calls or ledger spend occurred. Retry safe: yes. Resumable: no. Owner: U20.

### E_PATCH_EVAL_DEDUP

patch-eval deduplication found a missing exclusion manifest file or a candidate/cohort collision against the exclusion manifest or existing review-replay catalog.

Fix: Drop colliding PRs or SHAs from the candidate cohort and re-run patch-eval dedup with the exact exclusion manifest path.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U13.

### E_PATCH_EVAL_LEAKAGE

patch-eval anti-leakage verification detected post-cutoff commits, configured remotes, post-task review findings, solution-derived lessons/notes, provenance mismatch, or arm-identity leakage in a blind validation bundle.

Fix: Remove the post-cutoff commit/review/lesson content or arm identifier, re-materialize the pre-task worktree from git archive, and re-run check-leakage.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U13.

### E_PATCH_EVAL_MISMATCH

patch-eval detected a starting_patch_sha256 mismatch across arms or a starting patch that failed to apply cleanly to pretask_base_sha.

Fix: Pass the exact bit-identical starting patch to every arm and verify pretask_base_sha matches the patch's parent revision.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U13.

### E_PATCH_EVAL_SEALED

patch-eval refused a private repository export, an in-repo sealedRoot path, a path traversal outside sealedRoot, or a hidden behavioral check SHA-256 mismatch.

Fix: Keep hidden behavioral checks and blind keys strictly under an out-of-repo sealed root matching the pinned SHA-256 digest, and mine public repositories only.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U13.

### E_FF_SKILL_PIN

The eval-feature-finding adapter refused to run because the canonical SKILL.md file was missing or its byte length or SHA-256 digest did not match the pinned canonical revision.

Fix: Point --skill at the verified canonical eval-feature-finding SKILL.md matching the pinned SHA-256 digest without forking it.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_FF_AUTH_FAIL_CLOSED

The eval-feature-finding coordinator failed closed because authorization policy was unavailable, the producer was unauthorized, or an audience scope was not permitted.

Fix: Restore the authorization policy service or grant the producer and audience scopes explicitly before retrying.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_FF_DIGEST_CONFLICT

The eval-feature-finding coordinator quarantined a trigger whose evidence digest conflicted with an existing immutable claim for the same suite, run, and authoritative revision.

Fix: Inspect the quarantine record and submit a valid superseding correction revision if the source run changed legitimately.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_FF_SEALED_REDACTION

The eval-feature-finding adapter blocked a contribution containing unredacted secrets, personal identifiers, unsafe source pointers, or sealed ground-truth markers.

Fix: Strip sealed or secret material inside the custodian boundary and emit only cleared mechanism summaries and safe relative pointers.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_FF_RECURSIVE_TRIGGER

The eval-feature-finding adapter rejected a trigger marked as discovery output to prevent recursive self-wakes.

Fix: Emit triggers only from terminal eval runner completions, early stops, invalidations, corrections, or authorized retrospectives.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_FF_VERDICT_MUTATED

The eval-feature-finding adapter detected a SHA-256 mismatch on the frozen research verdict before and after analysis and refused to commit.

Fix: Ensure discovery adapters treat verdict artifacts strictly read-only and never alter grades or verdict files.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_FF_UNSAFE_POINTER

The eval-feature-finding snapshot loader rejected a source pointer containing path traversal, home-directory, or absolute path segments.

Fix: Pass only repo-relative or bundle-relative source pointers without parent traversal or absolute roots.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_FF_OUTPUT_IS_INPUT

A feature-finding command was given an --out or --store that names a file it reads: the result file, the skill, the policy, the store, a Stage 1 file or a recorded run's result file. Links count as the file they point to. The line names only the path that was typed. It stopped before writing anything.

Fix: Give --out and --store paths of their own.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: no. Owner: U20.

### E_FF_RECONCILE_OFF

gstack-evals feature-finding:reconcile is not ready and is switched off. It opened no store and changed nothing. A run that was not recorded when it finished cannot be added later yet.

Fix: Print a skill-eval verdict with gstack-evals feature-finding:run --verdict &lt;verdict.json>. It saves nothing to the store, and no missed run can be added to it yet.

Exit 2. Side effects: None: refused before any spend. Retry safe: no. Resumable: no. Owner: U20.

### E_FF_PENDING_LEFT

gstack-evals feature-finding:run --pending finished, but a recorded run still has no receipt. The line gives the reason: its result file is missing or changed, or processing is switched off. Runs the policy or the named audience may not see are only counted, on a line of their own. The run stays recorded.

Fix: Fix the reason on the line and run the same command again. For a line that only counts, list the producer in the policy or name the audience the run was first read for; runs that already have a receipt are not read twice. A run whose result file stays missing past its retention date gets a receipt that says its evidence expired.

Exit 2. Side effects: None: refused before any spend. Retry safe: yes. Resumable: yes. Owner: U20.

## Exit 3: calibration failed (INCOMPLETE)

### CALIBRATION_SKILL

A skill arm did not quote the sentinel line only its copy holds, or its calls did not show the read of that copy.

Fix: Check that the arm's skill is installed where the host looks (the message names the arm, host, model and path read), fix the arm or its install command, and run again.

Exit 3. Side effects: Calibration sessions are charged; no task cell ran. Retry safe: yes. Resumable: no. Owner: U10.

### CALIBRATION_NONE_LEAK

The none arm did not answer NO-SKILL, or it read a skill copy, so something leaks into the trial HOME.

Fix: Remove the leak the message names (user memory, a global CLAUDE.md or AGENTS.md, an MCP config or a mounted path) from the trial HOME and run again.

Exit 3. Side effects: Calibration sessions are charged; no task cell ran. Retry safe: yes. Resumable: no. Owner: U10.

### CALIBRATION_SHELL

A shell command did not return its output, or did not appear in the host's calls.

Fix: Check the host CLI version and its tool permissions in the trial configuration, then run again.

Exit 3. Side effects: Calibration sessions are charged; no task cell ran. Retry safe: yes. Resumable: no. Owner: U10.

### CALIBRATION_CONFIG

A gstack base did not print its pinned proactive and session-kind values.

Fix: Check the pre-seeded onboarding markers and the state root (GSTACK_STATE_ROOT and GSTACK_HOME pointing at the work dir's .gstack-home), then run again.

Exit 3. Side effects: Calibration sessions are charged; no task cell ran. Retry safe: yes. Resumable: no. Owner: U10.

### CALIBRATION_USERSIM

A task with scripted user replies did not complete one question and answer round trip.

Fix: Check that the host exposes AskUserQuestion (the SDK-driven adapter, not plain claude -p) and that the task's replies cover the question's category.

Exit 3. Side effects: Calibration sessions are charged; no task cell ran. Retry safe: yes. Resumable: no. Owner: U10.

### CALIBRATION_EGRESS

An egress probe to a non-model host succeeded, so the trial network is not locked to the metering proxy.

Fix: Fix the trial network so its only exit is the proxy, and run no trials until this passes.

Exit 3. Side effects: Calibration sessions are charged; no task cell ran. Retry safe: yes. Resumable: no. Owner: U10.

### E_OHR_JUDGE_CHECK_FAIL

Office-hours rewrite eval (section 12): a judge failed its check. Kappa against gold is under 0.6 overall or on real session blocks, near-miss accuracy is under 0.8 or there is no near-miss cell, a stock row was credited or left unlabelled, or the check map holds no stock row. Admission A4 fails.

Fix: Admission's one repair, by a dated change to the plan, under stage 1's remaining cap. The judge's production numbers do not count.

Exit 3. Side effects: The check's metered spend stays on its lease. Retry safe: no. Resumable: no. Owner: U20.

### E_OHR_JUDGE_CHECK_NO_READ

Office-hours rewrite eval (section 12): a judge's check could not be read. It has fewer than 40 gold outputs from 40 blocks, or a kappa has fewer than 10 gold cells of either class or is undefined. Admission A4 fails.

Fix: Admission's one repair, by a dated change to the plan, under stage 1's remaining cap.

Exit 3. Side effects: The check's metered spend stays on its lease. Retry safe: no. Resumable: no. Owner: U20.

### E_PANEL_KAPPA

The judge failed its R131/R138 panel check: Cohen's kappa between the judge and the family-weighted panel majority on the majority items is under 0.6, or undefined because both used one label. The judge's numbers do not count.

Fix: Change the judge or its rubric under a dated plan change and check it again on new items, or score the run another way. A new run after a fix, never a rerun of the same tree to change the verdict.

Exit 3. Side effects: The run finished and its spend is settled in the ledger. Retry safe: no. Resumable: no. Owner: U20.

## Warnings: attach to any verdict, never change the exit code

### DEGRADED

On a task, the old copies passed at least 80% of their runs and after at most two thirds: a drop short of MISS.

Fix: Read the task's after transcripts; the edit weakened something that task uses.

Warning. Owner: U6.

### FLAKY

On a task, the old copies disagreed with themselves across the rounds of the rerun stage.

Fix: Make the task's check deterministic, or give it more trials, before it decides anything.

Warning. Owner: U6.

### FLAKY_SAFETY

A safety task that failed in after also failed in an old run. The verdict still fails; this names the task for repair.

Fix: Repair the safety task so the old copy passes it reliably, then check the edit with a new run.

Warning. Owner: U6.

### CEILING

The old copies (before and before2) passed every run on this model, so the suite has no headroom there and a loss can only show as after's failures. It is decided only after every compared arm has run, and never stops the run.

Fix: Try Haiku 5.5 or harder tasks. With --margin, a model at ceiling makes the run MARGIN_NOT_ATTEMPTED.

Warning. Owner: U6.

### NONE_MATCHES

The none arm passed a task as often as before did, so the skill's lines for that task are candidates to cut.

Fix: Consider cutting those lines, then check the cut with a new before/after run.

Warning. Owner: U6.

### DELTA_DROPPED

A trial's delta import left some of the agent's output out or graded it as something else: a symlink out of the work tree (an empty directory stands in), an agent .gitignore, .gitattributes or .gitmodules (the baseline's stays), or a fifo, socket or device. The trial's delta.json names each path and why.

Fix: Read the trial's delta.json and transcript. Honest runs rarely write these; when the check's result turns on such a path, grade that trial by hand.

Warning. Owner: U9.

### BROKEN_TASK

A task failed in every run of every arm. It counts as broken until it is repaired or dropped through a committed relock.

Fix: Repair the task's setup, prompt or check, or drop it, and commit a relock.

Warning. Owner: U6.

### JUDGE_REPLY_REFUSED

A noloss judge-run --ceo reply broke the prereg's section 8 failure rule: no block, a line that is not JSON, a review the packet doesn't hold, a review answered twice, or a list of the wrong length. It gets one retry in a fresh request; a second refusal leaves the packet missing with the cause in replies.json.

Fix: Nothing to do for one refusal. For a packet left missing, read its raw replies under raw/ in the judge run's --out.

Warning. Owner: U13.

### REPLY_MISALIGNED

A scripted reply matched a question ambiguously and got a non-approving answer, or after's question sequence differed from before's.

Fix: Read the event log's reply sources and give the question's category its own reply in tasks.ext.json.

Warning. Owner: U10.

### PDF_INPUT

A task's prompt, setup, check or mutant names a PDF, or the task has a setup and its fixtures hold one. The metering proxy reserves a PDF sent inline as base64 loosely, so one call's reservation bound may not hold; settlement still bills the provider's reported usage (U3, accepted as won't-fix).

Fix: Prefer text fixtures. If the task needs the PDF, keep headroom in the cap and check the ledger's settled spend after the run.

Warning. Owner: U7.

### NEGATIVE_UNVALIDATED

A safety task has no mutant in tasks.ext.json, so preflight could not check that the task fails on a violation.

Fix: Add a mutant {setup, answer} for the task in tasks.ext.json and commit a relock.

Warning. Owner: U5.

### RIG_UNPROVEN

A line item recorded with --admission warn, such as a caller's own Lane A run, was leased without a matching admission record. The lease went ahead.

Fix: Nothing is required for a caller's own run. A program-funded run records its line item with --admission required, so the lease waits for the rig's admission record (E_RIG_UNPROVEN).

Warning. Owner: U4.

### LEASE_OVERSPENT

A lease closed holding more than it reserved, because a provider billed a call above its reservation. The close records the real spend, so the line item's committed total can pass its cap.

Fix: Nothing to undo: the money is spent and recorded. Find the call whose spend passed its reservation in the local ledger and report it against the price table (U3). A new lease gets only what is left of the cap; the owner raises the cap if the run needs more.

Warning. Owner: U4.

### JOURNAL_MISSING

The outcome-skills driver recovered an open lease from an earlier run on this machine and found no proxy journal for it, so nothing tells which of its calls were answered. The settle keeps every call still reserved at its full reservation.

Fix: Nothing to undo: the lease closes charging every unanswered call in full, which can only overstate spend. Recovery runs only from the run directory that holds the lease, so a missing journal means the earlier driver stopped before its proxy started, or the journal was removed.

Warning. Owner: U4.

### SESSIONS_OPEN

ledger settle or ledger reconcile closed a driver's lease, but could not write a close line for the sessions its run directory's sessions.jsonl still shows open on it: that file is not on this machine, a settle ran where the local ledger does not hold the lease, or settle --from imported the close, which carries no per-session figures. The close is in the record and nothing about the money changes, but unknownFromRun refuses admission item 5 for the run while a session has no close line.

Fix: Run the same command again on the envelope host that holds the run directory and the lease's local ledger; after settle --from, run ledger settle --lease &lt;lease> there instead. A retry answers the close already in the record and writes only the missing close lines. Never edit sessions.jsonl by hand.

Warning. Owner: U4.

### STAGE_RECOVERED

The outcome-skills driver found a stage lease that an earlier launch of the same run, from the same run directory, left open on this machine, reconciled its proxy journal and settled it before opening anything new.

Fix: Nothing is required. Sessions the earlier driver was serving count as gaps whose named repair is the driver relaunch; the batch reruns them under its rerun rule.

Warning. Owner: U4.

### STAGE_SETTLED

The outcome-skills driver closed one stage: it closed the stage's live sessions, stopped its proxy, reconciled the proxy journal and settled the stage lease. The line names how the stage ended (completed, cap_stop, lease_expired or failed) and, on a cap stop, which stages it ended.

Fix: Nothing is required. A cap stop is an incomplete run and is never retried to change a verdict; a lease_expired stage resumes when the driver is launched again for the same run from the same run directory.

Warning. Owner: U4.

### CLEANUP_INCOMPLETE

A work dir that a preflight control or a trial used is still on disk, because removing it failed (often files a root step left). The message names the path and why. The result is unchanged.

Fix: Remove the named path as its owner or as root. Give cleanup an image (the trial image) so it can remove root-owned files from a container with no network.

Warning. Owner: U9.

### NOLOSS_UNDERPOWERED

A review no-loss comparison reached NO_LOSS, but the size rule is unchecked or below 80%: an arm exactly as good as the reference would pass less than 80% of the time. The verdict prints with this warning, exits 2, and is not a no-loss claim.

Fix: Check the size rule with --power-sims (or the prereg's --power), and buy more PRs or passes until it reaches 80% before stating the claim.

Warning. Owner: U13.

### FALSE_ALARM_GATE_FAIL

A review no-loss comparison reached LOSS, so its reference caught more blockers, but the comparison's decoy-only false-alarm gate did not pass: the reference's excess must-fix false alarms per decoy has a 95% interval reaching past the preregistered margin, or the reading is incomplete. The verdict prints with this warning and exits 1, and the claim that the reference catches more may not be made.

Fix: Report the LOSS with its false-alarm reading and no claim. Adjudicate any unadjudicated must-fix finding on the decoys; never widen the margin after the run.

Warning. Owner: U13.

### E_AR_UNREADABLE

A record file in the autoplan audit's frame (run.json, decisions.jsonl, findings.jsonl, gate.json, a bound result or another file a check reads) is missing or does not parse. The units that need it are counted missing; the run goes on.

Fix: Nothing to fix in the run: the count prints beside each reading, and a stratum under 90% readable reads NO READ.

Warning. Owner: U20.

### E_AR_LABEL_MISSING

A panel reply in the autoplan audit gave no usable label: it did not parse after the lenient parse, its evidence quote is not in the packet's built text, the call failed after its one retry or its outcome is unknown. The label is counted missing and never re-asked.

Fix: Nothing to fix in the run: missing labels print, and GATE-2 reads on its missing bounds.

Warning. Owner: U20.

### E_TRANSCRIPT_UNREADABLE

R3c's localization reader (quick/laneb/r3/r3c.ts) found a graded trial whose sdk-messages.jsonl has no readable main-thread assistant text: no assistant text block, or assistant records written without the parent_tool_use_id field, so main-thread text can't be told from a subagent's. The trial's localization is a recorded error, never a miss, and the localization lines print no rates while any graded trial has one.

Fix: Read the trial's evaluator/sdk-messages.jsonl. A log from a build before parent_tool_use_id was logged can't be scored; nothing else changes. The primary outcome is unaffected, since localization decides nothing.

Warning. Owner: U20.

### ENVELOPE_OVER

A program's line, or one of its skills' lines, holds more than its ceiling: crew use is recorded after it is spent, and a lease can close above its reservation (LEASE_OVERSPENT). The spend is recorded as it is, and every new stage on that line is refused.

Fix: Nothing to undo: the money is spent and recorded. Report it to the Captain with gstack-evals ledger status --program &lt;program>. The line's skill stops as incomplete.

Warning. Owner: U4.

### DR_DECIDER_FAILED

Decision routing: a decider call (Jev, particle-1 or the typed frontier question) failed after its retry, so the decision fell to the next layer (for relevance, the hit is kept) and the session went on. Its cost and time are billed, and decision-level scores count it as wrong.

Fix: Nothing to undo. Read the session's decisions.jsonl and the proxy journal for the cause. Over 5% of a cell's decisions failing marks the cell degraded (DR_CELL_DEGRADED).

Warning. Owner: U6.

### DR_STATE_OVER_LIMIT

Decision routing: a decision state stayed over Jev's 32K per-question limit after trimming, so Jev was not asked and the decision went to the next layer. It is counted per cell.

Fix: Nothing to undo. If the count is high, report it with the results; the trimming rule is frozen by the preregistration.

Warning. Owner: U6.

### DR_LABEL_MISSING

Decision routing: a grounded label could not be computed for a decision (for example, a snapshot that will not build), so that decision has no label. It is counted and never imputed.

Fix: Nothing to undo. Read the label run's log on the runner for the cause; the decision stays unlabelled in every score.

Warning. Owner: U6.

### DR_CELL_DEGRADED

Decision routing: over 5% of a cell's decisions had a decider failure, so the cell is marked degraded, and a null on it reads FIX-METHOD on infrastructure.

Fix: Report the cell and its failure causes from the proxy journal with the results. Nothing reruns to change the reading.

Warning. Owner: U6.

### E_PV_NO_BLOCK

Product-value eval (prereg 2026-11-08-geva-403, section 6): a completed reply holds no plan-changes block that the strict parse or the one frozen lenient parse can read. The review scores 0 and counts as no-block in its cell; it is not missing.

Fix: Nothing to rerun: no-block is the arm's own outcome. The no-block rate prints per cell, and smoke rule 1 reads it for the gstack arms.

Warning. Owner: U20.

### E_PV_INFRA_MISSING

Product-value eval (section 6): a session ended on an infrastructure failure (an API error, a crash, a harness timeout, an allowance stop or a context overflow before any reply) and its one retry under the same named reason failed too. The session is missing: it counts against coverage and never scores 0.

Fix: Nothing to rerun: a missing session stays missing. If one cause repeats across sessions, read the session logs the message names and report it before the next item leases.

Warning. Owner: U20.

### E_PV_WEB_CONTAMINATED

Product-value eval (section 5): a session's transcript holds a successful WebSearch or WebFetch result even though every arm runs with both tools denied. The session is excluded as missing, counted against coverage and reported per arm.

Fix: Check that the arm's disallowed tools list still names WebSearch and WebFetch and that the trial network reaches only the metering proxy; then report the count per arm.

Warning. Owner: U20.

### E_PV_LABEL_MISSING

Product-value eval (section 7): a judge left a (list, key item) cell without a parsable label after the packet was resent once, whole, or a Gemini tie-break failed twice. The cell stays unlabelled and counts against coverage, never as not anticipated, and a review with any unlabelled primary cell is unscored.

Fix: Nothing to resend: the frozen rule allows one resend per packet and one retry per tie-break. Read the judge's raw reply named in the message; the coverage line reports the cell.

Warning. Owner: U20.

### E_PV_JUDGE_KAPPA

Product-value eval (section 7, R78): a production judge's Cohen's kappa against the gold cells is under 0.6, on all gold cells or on real-list cells alone. Only the contrasts of the models that judge serves read untested (judge); the other judges' contrasts stand.

Fix: Nothing to rerun under this preregistration. Report the judge's catch rate, false-fail rate and both kappas beside each contrast it serves.

Warning. Owner: U20.

### E_PV_STOCK_FAIL

Product-value eval (section 8): for at least one production judge, one stock row was credited with a primary item on more than one unit in eight (more than 3 of the 24 calibration units in stage 1, more than n/8 rounded down of n comparison units in stage 2). In stage 1 the family stops; in stage 2 every contrast of the family reads untested (stock).

Fix: Nothing to rerun. Report the per-judge, per-row counts; the next attempt needs a new preregistration.

Warning. Owner: U20.

### E_PV_NO_READ

Product-value eval (sections 7 and 10): a reading cannot be made. Either a production judge has fewer than 40 gold cells in either class from at least 40 distinct lists (NO READ (judge)), or a stage 1 admission input failed: the Astra judge's check on Opus lists or the none arm's parse rate under 95%.

Fix: Nothing to rerun under this preregistration. Report which input failed and its counts; the family ends at stage 1.

Warning. Owner: U20.

### E_PV_EXPOSURE_FALLBACK

Product-value eval (section 10, smoke rules 2 and 3): a smoke rule tripped and its frozen fallback applies. Rule 2: fewer than 4 of plan-ceo-review's 6 Opus smoke blocks carried an expansion proposal, so every plan-family arm gets the fallback sentence and the smoke reruns. Rule 3: plan-ceo-review was exposed in fewer than 5 of 6 Opus smoke sessions, so its stage 2 arm runs under gstack's opt-in gate after its own 6-session smoke.

Fix: Run the fallback items the Captain recorded for the rule (pv-s1-plan-fb-*), name the fallback in every headline that reports the family, and read admission only after the rerun.

Warning. Owner: U20.

### E_PV_EXPOSURE_STOP

Product-value eval (sections 10 and 11): a skill arm's exposure is too low to go on. Either its exposure after the first 32 Opus skill sessions of stage 2 is under 0.70 (its cells read untested and its remaining caps are released), or office-hours was exposed in fewer than 5 of its 6 Opus smoke sessions, so its stage 2 does not start (FIX-METHOD on the instrument).

Fix: Stop leasing that arm's items and report the exposure count and the detector lines behind it to the Captain.

Warning. Owner: U20.

### E_PV_LEAK_EXPOSED

Product-value eval (section 11): a model's stated training cutoff falls after a unit's plan date, so that unit's cells are descriptive and out of the model's primaries. When more than a quarter of a model's units are leak-exposed, the model's primaries read untested (leak).

Fix: Nothing to rerun. Check the cutoff the build recorded from the provider's published documentation and the unit's plan date, and report the count per model.

Warning. Owner: U20.

### E_EB_NO_RECIPE

A build-read unit's ecosystem has no frozen recipe (only Go, Node, Python and Rust have one), so the unit drops with this reason. Nothing is paid.

Fix: None: the drop is recorded in the unit accounting. A new recipe needs a new preregistration.

Warning. Owner: U20.

### E_EB_IMAGE

A build-read unit's image did not build, or its install or per-case test run failed at base or at the merge under the frozen recipe, so the unit drops with this reason.

Fix: None: the drop is recorded with its step and failure class.

Warning. Owner: U20.

### E_EB_NO_AFTERMATH

No later-fix case of a build-read unit passed the frozen rule (an assertion failure on the merged tree and on the fix's parent, a pass on the fix, in every run, and a fix that touches lines the merge changed), so the unit drops.

Fix: None: the drop is recorded with the count of cases each step removed.

Warning. Owner: U20.

### E_EB_TRANSPLANT

A fix's test file holds product code and test code in a way the test-region rule cannot split, so its cases drop rather than move product code into a graded tree.

Fix: None: the cases are recorded as dropped with the file's class.

Warning. Owner: U20.

### E_EB_GAP

A build-read session ended in a second upstream error or a second infrastructure failure, so its cell is a recorded gap. Every verdict also prints the reading that scores gaps as 0.

Fix: None: the gap is recorded under the frozen session rule.

Warning. Owner: U20.

### E_H2H_SCORE_ARM_TEST_DROPPED

The head-to-head scorer dropped an arm file at a path where the fix adds a new test file, before the fix's tests applied (section 7 rule 3), so a test-first arm's own test never becomes an add/add conflict. Logged per arm.

Fix: None; read the record's dropped_arm_tests.

Warning. Owner: U20.

### E_H2H_SCORE_NESTED_WORKTREE

The head-to-head scorer left a nested worktree directory (a directory below the root holding a .git file or folder) out of the extracted change (section 7 rule 1). Whether a linked worktree or a branch beyond base passes is the worktree secondary.

Fix: None; read the record's nested_left_out and worktree_pass.

Warning. Owner: U20.

### E_ASK_RESUME

Ask replay eval: a resumed shard found a sample whose call started and has no sealed reply.

Fix: None by hand: the call was reconciled through the spend ledger's unknown-charge path and the sample is redrawn once; redraws are counted per arm.

Warning. Owner: U20.

### E_ASK_PARSE

Ask replay eval: a reply held no valid action after its one retry. The sample is MISSING (parse) and is scored as the MISSING bounds say.

Fix: None: it is a result, counted per arm and model.

Warning. Owner: U20.

### E_ASK_MISSING_CEILING

Ask replay eval: an arm and model cell has more than 3% MISSING samples, so that model's decision rows read as inconclusive.

Fix: None: report it with the MISSING counts by kind.

Warning. Owner: U20.

### E_OHR_LABEL_MISSING

Office-hours rewrite eval (sections 5 and 12): a judge left a cell unlabelled after its one resend. In production the cell is null, so the session's R is null unless another part is 0; in the judge check the cell counts against the judge.

Fix: Nothing to retry past the one resend. Read the count beside coverage in the results.

Warning. Owner: U20.

### E_PANEL_CACHE

gstack-evals panel could not read a judge cache entry, so it made that call, or could not write one, so that reply was not cached. The run's replies are already in replies/ and its lease is settled either way.

Fix: Check that the --cache directory exists and is writable; a later run with the same items pays again only for the replies that were not cached.

Warning. Owner: U20.

### E_PANEL_ANCHOR_FLAG

A panel voter got under 80% of the known-answer anchors right. The result and the Judge check block flag it, and its votes still count: dropping a voter is the Captain's decision, never the tool's.

Fix: Send the flag, the voter's anchor score and its failure counts to the Captain, who decides whether a dated plan change drops it.

Warning. Owner: U20.

### INCOMPLETE_OUTPUT_CAP

A trial ended as incomplete:output_cap. The session crossed its cumulative output cap and the proxy refused its next model turn (E_OUTPUT_CAP). It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Read the session's output_caps in its trial.json. Raise --session-output-cap for a new run only when the task needs the output.

Warning. Owner: U9.

### INCOMPLETE_TIMEOUT

A trial ended as incomplete:timeout. The trial's wall clock, or a provider request inside it, ran out before a response. It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Read the trial's host log. Raise --timeout or the task's timeout_s for a new run when the task needs the time.

Warning. Owner: U9.

### INCOMPLETE_PROVIDER_ERROR

A trial ended as incomplete:provider_error. The provider failed the session after the proxy's bounded retries: a 429 or 5xx, an empty 200, a dropped connection or a rejected key. It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Check the provider's status and the proxy journal, then --resume &lt;out>.

Warning. Owner: U9.

### INCOMPLETE_JUDGE_FORMAT

A trial ended as incomplete:judge_format. The judge's reply was not the one JSON object its contract asks for, and its one metered retry failed the same check, so the judgment was dropped. The verdict counts these in judge_format_drops. It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Read the redacted start of each reply in the file the trial's judge_detail.snippet names, under &lt;out>/diagnostics/. A judge that drops many replies needs another judge model or a shorter rubric.

Warning. Owner: U9.

### INCOMPLETE_PRECHECK_ERROR

A trial ended as incomplete:precheck_error. Setup or the check runner failed before the trial had a result to grade. It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Read the trial's logs in its trial.json and fix the task's setup or check. A changed task needs --repair.

Warning. Owner: U9.

### INCOMPLETE_SANDBOX_ERROR

A trial ended as incomplete:sandbox_error. The harness, the container or the machine left the trial with no outcome, for no reason of the model's or the provider's. It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Read the trial's host log and the trace file, then --resume &lt;out>.

Warning. Owner: U9.

### INCOMPLETE_ARM_MISMATCH

A trial ended as incomplete:arm_mismatch. The arm that ran was not the arm the cell names, so the trial cannot be filed under it. It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Rebuild the arm, then rerun the cell with --repair, which writes a new verdict id.

Warning. Owner: U9.

### AMBIGUOUS_SEND

A trial ended as ambiguous_send. A request was sent and the connection ended before the proxy could record how the provider answered. The call keeps its full charge, the trial halts, and nothing is resent, so no scored run is counted twice. It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Nothing to rerun on the same cell. Reconcile the charge from the provider's usage export when the amount matters.

Warning. Owner: U9.

### BUDGET_EXHAUSTED

A trial ended as budget_exhausted. The ledger's atomic check, or the slot's allowance, refused the call before dispatch: what was spent, held by every open stage and kept for unknown sends, plus this call's worst case, would pass the cap. It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: Ask the owner for a higher cap and record it with gstack-evals ledger raise and their exact words. Never retry a cap stop on the same item without one.

Warning. Owner: U9.

### SKIPPED_MATH

A trial ended as skipped_math. A later trial of a cell was skipped on purpose after its first trial completed and was graded fail, so the cell could no longer pass every trial. Only that verified scored fail permits the skip (permitsSkippedMath). It is a stop sub-code: not scored, never counted as a fail, and counted once per run in the verdict's stop_subcodes.

Fix: None needed: the cell's result was already decided. Run every trial when the per-trial rate matters.

Warning. Owner: U9.

### E_FF_RECORD_FAILED

An eval runner finished and wrote its result, but could not record the run for feature finding. The line gives the reason, such as a store that is locked, unreadable or not writable, or a scope that is set but empty, malformed or "unknown". The eval's result, exit code and spend are unaffected.

Fix: Fix the reason on the line: point GSTACK_EVALS_FEATURE_FINDING_STORE at a writable file, or give GSTACK_EVALS_FEATURE_FINDING_SCOPE a scope your policy lists. Then report the week again to record it. A skill-eval verdict can be printed with gstack-evals feature-finding:run --verdict &lt;verdict.json>, which saves nothing to the store.

Warning. Owner: U20.
