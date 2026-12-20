import IpGuard.Spec

namespace IpGuard

/-- `src/utils/browser-render-fallback.ts` の現行 `isPublicIpAddress`（`ipaddr.js` 2.4.0 前提）。
    `else` 側の `is6to4RelayV4` は `ipaddrUnicastV4` と重複し、IPv4-mapped 分岐では通らない。 -/
def summalyIsPublic : Addr → Bool
  | .v6 v6 =>
    if isIPv4Mapped v6 then
      ipaddrUnicastV4 (extractIPv4 v6)
    else
      summalyPublicNonMappedV6 v6
  | .v4 v4 =>
    if is6to4RelayV4 v4 then false
    else ipaddrUnicastV4 v4

/-- phase24.4 修正前の `tools/cf-browser-worker/src/url-guard.ts` の判定（反例記録用）。 -/
def legacyWorkerIsPublic : Addr → Bool
  | .v6 v6 =>
    if isIPv4Mapped v6 then
      workerBasePublicV4 (extractIPv4 v6)
    else
      workerBasePublicV6 v6
  | .v4 v4 =>
    workerBasePublicV4 v4

/-- phase24.4 修正後の `tools/cf-browser-worker/src/url-guard.ts` の判定。 -/
def workerIsPublic : Addr → Bool
  | .v6 v6 =>
    if isIPv4Mapped v6 then
      workerBasePublicV4 (extractIPv4 v6) && !isIpaddrExtraBlockedV4 (extractIPv4 v6)
    else
      workerBasePublicV6 v6 && !isIpaddrExtraBlockedV6 v6
  | .v4 v4 =>
    workerBasePublicV4 v4 && !isIpaddrExtraBlockedV4 v4

end IpGuard
