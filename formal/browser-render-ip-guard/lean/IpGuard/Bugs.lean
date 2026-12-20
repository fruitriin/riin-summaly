import IpGuard.Spec
import IpGuard.Code

namespace IpGuard

/-- 旧反例 1: RFC 6145 (`::ffff:0:127.0.0.1`) を summaly は拒否、修正前 Worker は許可していた。 -/
theorem bug_legacy_worker_allows_rfc6145_witness :
    summalyIsPublic (.v6 (toRfc6145 ⟨127, 0, 0, 1⟩)) = false ∧
    legacyWorkerIsPublic (.v6 (toRfc6145 ⟨127, 0, 0, 1⟩)) = true ∧
    workerIsPublic (.v6 (toRfc6145 ⟨127, 0, 0, 1⟩)) = false := by
  decide

/-- 旧反例 1 一般化: RFC 6145 の全 2^32 アドレスで修正前 Worker は許可し、修正後 Worker は拒否する。 -/
theorem bug_legacy_worker_allows_rfc6145_all (ip : IPv4) :
    summalyIsPublic (.v6 (toRfc6145 ip)) = false ∧
    legacyWorkerIsPublic (.v6 (toRfc6145 ip)) = true ∧
    workerIsPublic (.v6 (toRfc6145 ip)) = false := by
  refine ⟨?_, ?_, ?_⟩
  · simp [summalyIsPublic, isIPv4Mapped, toRfc6145, summalyPublicNonMappedV6,
      isIpaddrExtraBlockedV6, isRfc6145]
  · simp [legacyWorkerIsPublic, isIPv4Mapped, toRfc6145, workerBasePublicV6]
  · simp [workerIsPublic, isIPv4Mapped, toRfc6145, isIpaddrExtraBlockedV6, isRfc6145]

/-- 旧反例 2: RFC 9637 (`3fff::1`) を修正前 Worker は許可し、修正後 Worker は拒否する。 -/
theorem bug_legacy_worker_allows_doc_3fff_witness :
    summalyIsPublic (.v6 ⟨0x3fff, 0, 0, 0, 0, 0, 0, 1⟩) = false ∧
    legacyWorkerIsPublic (.v6 ⟨0x3fff, 0, 0, 0, 0, 0, 0, 1⟩) = true ∧
    workerIsPublic (.v6 ⟨0x3fff, 0, 0, 0, 0, 0, 0, 1⟩) = false := by
  decide

/-- 旧反例 3: AS112 (`192.175.48.1`) を修正前 Worker は許可し、修正後 Worker は拒否する。 -/
theorem bug_legacy_worker_allows_as112_v4_witness :
    summalyIsPublic (.v4 ⟨192, 175, 48, 1⟩) = false ∧
    legacyWorkerIsPublic (.v4 ⟨192, 175, 48, 1⟩) = true ∧
    workerIsPublic (.v4 ⟨192, 175, 48, 1⟩) = false := by
  decide

end IpGuard
