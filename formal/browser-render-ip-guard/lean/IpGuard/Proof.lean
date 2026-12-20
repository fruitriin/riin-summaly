import IpGuard.Spec
import IpGuard.Code

namespace IpGuard

theorem isIPv4Mapped_toIPv4Mapped (ip : IPv4) :
    isIPv4Mapped (toIPv4Mapped ip) = true := by
  simp [isIPv4Mapped, toIPv4Mapped]

private theorem u8_shift8_or_hi (a b : UInt8) :
    ((a.toUInt16 <<< 8 ||| b.toUInt16) >>> 8).toUInt8 = a := by
  apply UInt8.toNat_inj.mp
  have ha : a.toNat < 256 := a.toNat_lt
  have hb : b.toNat < 256 := b.toNat_lt
  have hor : (a.toNat * 256) ||| b.toNat = a.toNat * 256 + b.toNat := by
    have hmul : a.toNat * 256 = a.toNat <<< 8 := by rw [Nat.shiftLeft_eq]
    rw [hmul, ← Nat.shiftLeft_add_eq_or_of_lt hb]
  simp only [UInt16.toNat_toUInt8, UInt16.toNat_shiftRight, UInt16.toNat_or,
    UInt16.toNat_shiftLeft, UInt8.toNat_toUInt16]
  have h8 : UInt16.toNat 8 % 16 = 8 := by decide
  have h16 : (2 : Nat) ^ 16 = 65536 := by decide
  have h8p : (2 : Nat) ^ 8 = 256 := by decide
  rw [h8, h16, h8p, Nat.shiftLeft_eq]
  have hm : a.toNat * 2 ^ 8 % 65536 = a.toNat * 256 := by rw [h8p]; omega
  rw [hm, hor, Nat.shiftRight_eq_div_pow, h8p]
  omega

private theorem u8_shift8_or_lo (a b : UInt8) :
    ((a.toUInt16 <<< 8).toUInt8 ||| b) &&& 255 = b := by
  apply UInt8.toNat_inj.mp
  have hb : b.toNat < 256 := b.toNat_lt
  simp only [UInt8.toNat_and, UInt8.toNat_or, UInt16.toNat_toUInt8,
    UInt16.toNat_shiftLeft, UInt8.toNat_toUInt16]
  have h8 : UInt16.toNat 8 % 16 = 8 := by decide
  have h16 : (2 : Nat) ^ 16 = 65536 := by decide
  have h8p : (2 : Nat) ^ 8 = 256 := by decide
  have hmask : (255 : UInt8).toNat = 2 ^ 8 - 1 := by decide
  rw [h8, h16, h8p, Nat.shiftLeft_eq, h8p]
  have hz : a.toNat * 256 % 65536 % 256 = 0 := by omega
  rw [hz, Nat.zero_or, hmask, Nat.and_two_pow_sub_one_eq_mod, h8p]
  omega

theorem extract_toIPv4Mapped (ip : IPv4) :
    extractIPv4 (toIPv4Mapped ip) = ip := by
  cases ip with
  | mk o0 o1 o2 o3 =>
    simp [extractIPv4, toIPv4Mapped, u8_shift8_or_hi, u8_shift8_or_lo]

private theorem not_6to4_of_ipaddrUnicastV4 (ip : IPv4) :
    ipaddrUnicastV4 ip = true → is6to4RelayV4 ip = false := by
  intro hu
  cases h : is6to4RelayV4 ip with
  | false => rfl
  | true =>
    cases ip with
    | mk o0 o1 o2 o3 =>
      simp only [is6to4RelayV4, Bool.and_eq_true, beq_iff_eq] at h
      obtain ⟨⟨h0, h1⟩, h2⟩ := h
      subst h0 h1 h2
      simp [ipaddrUnicastV4, workerBasePublicV4] at hu

/-- 現行 `ipaddr.js` 2.4.0 下では、全 IPv4 アドレス（2^32 通り）で `v4` と `::ffff:v4` が一致する。 -/
theorem summaly_ipv4_mapped_equiv (ip : IPv4) :
    summalyIsPublic (.v6 (toIPv4Mapped ip)) = summalyIsPublic (.v4 ip) := by
  simp [summalyIsPublic, isIPv4Mapped_toIPv4Mapped, extract_toIPv4Mapped]
  exact fun hu => not_6to4_of_ipaddrUnicastV4 ip hu

/-- 修正後 Worker `workerIsPublic` は全 IPv4 (2^32) と全 IPv6 (2^128) で `summalyIsPublic` と一致する。 -/
theorem worker_agrees_with_summaly (a : Addr) :
    workerIsPublic a = summalyIsPublic a := by
  cases a with
  | v4 v4 =>
    simp [workerIsPublic, summalyIsPublic, ipaddrUnicastV4]
    intro hw he
    exact not_6to4_of_ipaddrUnicastV4 v4 (by simp [ipaddrUnicastV4, hw, he])
  | v6 v6 =>
    cases hm : isIPv4Mapped v6 with
    | true =>
      simp [workerIsPublic, summalyIsPublic, hm, ipaddrUnicastV4]
    | false =>
      simp [workerIsPublic, summalyIsPublic, hm, summalyPublicNonMappedV6]

/-- 修正後 Worker でも、全 IPv4 アドレス（2^32 通り）で `v4` と `::ffff:v4` が一致する。 -/
theorem worker_ipv4_mapped_equiv (ip : IPv4) :
    workerIsPublic (.v6 (toIPv4Mapped ip)) = workerIsPublic (.v4 ip) := by
  rw [worker_agrees_with_summaly, worker_agrees_with_summaly]
  exact summaly_ipv4_mapped_equiv ip

end IpGuard
