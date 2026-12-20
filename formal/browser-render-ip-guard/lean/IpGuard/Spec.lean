namespace IpGuard

structure IPv4 where
  o0 : UInt8
  o1 : UInt8
  o2 : UInt8
  o3 : UInt8
deriving DecidableEq, Repr

structure IPv6 where
  p0 : UInt16
  p1 : UInt16
  p2 : UInt16
  p3 : UInt16
  p4 : UInt16
  p5 : UInt16
  p6 : UInt16
  p7 : UInt16
deriving DecidableEq, Repr

inductive Addr where
  | v4 : IPv4 → Addr
  | v6 : IPv6 → Addr
deriving DecidableEq, Repr

def toIPv4Mapped (ip : IPv4) : IPv6 :=
  let hi : UInt16 := (ip.o0.toUInt16 <<< 8) ||| ip.o1.toUInt16
  let lo : UInt16 := (ip.o2.toUInt16 <<< 8) ||| ip.o3.toUInt16
  { p0 := 0, p1 := 0, p2 := 0, p3 := 0, p4 := 0, p5 := 0xffff, p6 := hi, p7 := lo }

/-- RFC 6145 IPv4-translated IPv6 (`::ffff:0:0:0/96`) -/
def toRfc6145 (ip : IPv4) : IPv6 :=
  let hi : UInt16 := (ip.o0.toUInt16 <<< 8) ||| ip.o1.toUInt16
  let lo : UInt16 := (ip.o2.toUInt16 <<< 8) ||| ip.o3.toUInt16
  { p0 := 0, p1 := 0, p2 := 0, p3 := 0, p4 := 0xffff, p5 := 0, p6 := hi, p7 := lo }

def isIPv4Mapped (ip : IPv6) : Bool :=
  ip.p0 == 0 && ip.p1 == 0 && ip.p2 == 0 && ip.p3 == 0 && ip.p4 == 0 && ip.p5 == 0xffff

def extractIPv4 (ip : IPv6) : IPv4 :=
  {
    o0 := (ip.p6 >>> 8).toUInt8
    o1 := (ip.p6 &&& 0x00ff).toUInt8
    o2 := (ip.p7 >>> 8).toUInt8
    o3 := (ip.p7 &&& 0x00ff).toUInt8
  }

def is6to4RelayV4 (ip : IPv4) : Bool :=
  ip.o0 == 192 && ip.o1 == 88 && ip.o2 == 99

/-- 修正前 Worker のベース判定（15 CIDR）。修正後は `Code.lean` の `workerIsPublic` が `isIpaddrExtraBlockedV4` と組み合わせる。 -/
def workerBasePublicV4 (ip : IPv4) : Bool :=
  let b0 := ip.o0
  let b1 := ip.o1
  let b2 := ip.o2
  if b0 == 0 then false
  else if b0 == 10 then false
  else if b0 == 100 && b1 >= 64 && b1 <= 127 then false
  else if b0 == 127 then false
  else if b0 == 169 && b1 == 254 then false
  else if b0 == 172 && b1 >= 16 && b1 <= 31 then false
  else if b0 == 192 && b1 == 0 && b2 == 0 then false
  else if b0 == 192 && b1 == 0 && b2 == 2 then false
  else if b0 == 192 && b1 == 88 && b2 == 99 then false
  else if b0 == 192 && b1 == 168 then false
  else if b0 == 198 && (b1 == 18 || b1 == 19) then false
  else if b0 == 198 && b1 == 51 && b2 == 100 then false
  else if b0 == 203 && b1 == 0 && b2 == 113 then false
  else if b0 >= 224 then false
  else true

/-- `ipaddr.js` 2.4.0 にのみ追加で含まれる IPv4 予約域 (`as112`, `amt`)。 -/
def isIpaddrExtraBlockedV4 (ip : IPv4) : Bool :=
  (ip.o0 == 192 && ip.o1 == 175 && ip.o2 == 48)
  || (ip.o0 == 192 && ip.o1 == 31 && ip.o2 == 196)
  || (ip.o0 == 192 && ip.o1 == 52 && ip.o2 == 193)

/-- `ipaddr.js` 2.4.0 の実際の IPv4 unicast 判定（`192.88.99.0/24` も `reserved` に含む）。 -/
def ipaddrUnicastV4 (ip : IPv4) : Bool :=
  workerBasePublicV4 ip && !isIpaddrExtraBlockedV4 ip

/-- 修正前 Worker の非 mapped IPv6 ベース判定。修正後は `Code.lean` の `workerIsPublic` が `isIpaddrExtraBlockedV6` と組み合わせる。 -/
def workerBasePublicV6 (ip : IPv6) : Bool :=
  if ip.p0 == 0 && ip.p1 == 0 && ip.p2 == 0 && ip.p3 == 0 && ip.p4 == 0 && ip.p5 == 0 then false
  else if ip.p0 == 0x0064 && ip.p1 == 0xff9b && ip.p2 == 0 && ip.p3 == 0 && ip.p4 == 0 && ip.p5 == 0 then false
  else if ip.p0 == 0x0064 && ip.p1 == 0xff9b && ip.p2 == 0x0001 then false
  else if ip.p0 == 0x0100 && ip.p1 == 0 && ip.p2 == 0 && ip.p3 == 0 then false
  else if ip.p0 == 0x2001 && (ip.p1 &&& 0xfff0) == 0x0010 then false
  else if ip.p0 == 0x2001 && (ip.p1 &&& 0xfff0) == 0x0020 then false
  else if ip.p0 == 0x2001 && ip.p1 == 0x0db8 then false
  else if ip.p0 == 0x2001 && ip.p1 == 0x0000 then false
  else if ip.p0 == 0x2002 then false
  else if (ip.p0 &&& 0xfe00) == 0xfc00 then false
  else if (ip.p0 &&& 0xffc0) == 0xfe80 then false
  else if (ip.p0 &&& 0xffc0) == 0xfec0 then false
  else if (ip.p0 &&& 0xff00) == 0xff00 then false
  else true

def isRfc6145 (ip : IPv6) : Bool :=
  ip.p0 == 0 && ip.p1 == 0 && ip.p2 == 0 && ip.p3 == 0 && ip.p4 == 0xffff && ip.p5 == 0

/-- `ipaddr.js` 2.4.0 にのみ追加で含まれる非 mapped IPv6 予約域。 -/
def isIpaddrExtraBlockedV6 (ip : IPv6) : Bool :=
  isRfc6145 ip
  || (ip.p0 == 0x2001 && (ip.p1 &&& 0xfe00) == 0x0000)
  || (ip.p0 == 0x2620 && ip.p1 == 0x004f && ip.p2 == 0x8000)
  || (ip.p0 == 0x3fff && (ip.p1 &&& 0xf000) == 0x0000)
  || (ip.p0 == 0x5f00)

/-- `ipaddr.js` 2.4.0 + `browser-render-fallback.ts` の非 mapped IPv6 判定。 -/
def summalyPublicNonMappedV6 (ip : IPv6) : Bool :=
  workerBasePublicV6 ip && !isIpaddrExtraBlockedV6 ip

end IpGuard
