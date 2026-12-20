---- MODULE HedgeSuppress ----
EXTENDS Naturals, Sequences

CONSTANTS Mode

ASSUME Mode \in {"current", "fixed", "mutant_never_suppress"}

HostStates == {"challenger_ok", "all_down"}
SuppressSources == {"none", "dead_url", "outage"}

VARIABLES
    hostState,
    suppressed,
    suppressSource,
    brickedByDeadUrl,
    suppressCount,
    action

vars == <<hostState, suppressed, suppressSource, brickedByDeadUrl, suppressCount, action>>

TypeOK ==
    /\ hostState \in HostStates
    /\ suppressed \in BOOLEAN
    /\ suppressSource \in SuppressSources
    /\ brickedByDeadUrl \in BOOLEAN
    /\ suppressCount \in 0..2

Init ==
    /\ hostState = "challenger_ok"
    /\ suppressed = FALSE
    /\ suppressSource = "none"
    /\ brickedByDeadUrl = FALSE
    /\ suppressCount = 0
    /\ action = <<"Init">>

\* champion (default) が 403 (非 final) → 未抑制なら hedge 発火 → challenger が 404 (final)
FetchDeadUrl ==
    /\ hostState = "challenger_ok"
    /\ IF ~suppressed /\ Mode = "current" THEN
           /\ suppressed' = TRUE
           /\ suppressSource' = "dead_url"
           /\ suppressCount' = IF suppressCount < 2 THEN suppressCount + 1 ELSE 2
       ELSE
           /\ suppressed' = suppressed
           /\ suppressSource' = suppressSource
           /\ suppressCount' = suppressCount
    /\ UNCHANGED <<hostState, brickedByDeadUrl>>
    /\ action' = <<"FetchDeadUrl">>

\* champion (default) が 403 → 未抑制なら challenger が 200 で成功 (抑制解除)、抑制中なら失敗
FetchValidUrl ==
    /\ hostState = "challenger_ok"
    /\ IF suppressed THEN
           /\ brickedByDeadUrl' = (brickedByDeadUrl \/ suppressSource = "dead_url")
           /\ suppressed' = suppressed
           /\ suppressSource' = suppressSource
       ELSE
           /\ brickedByDeadUrl' = brickedByDeadUrl
           /\ suppressed' = FALSE
           /\ suppressSource' = "none"
    /\ UNCHANGED <<hostState, suppressCount>>
    /\ action' = <<"FetchValidUrl">>

HostGoesDown ==
    /\ hostState = "challenger_ok"
    /\ hostState' = "all_down"
    /\ UNCHANGED <<suppressed, suppressSource, brickedByDeadUrl, suppressCount>>
    /\ action' = <<"HostGoesDown">>

HostRecovers ==
    /\ hostState = "all_down"
    /\ hostState' = "challenger_ok"
    /\ UNCHANGED <<suppressed, suppressSource, brickedByDeadUrl, suppressCount>>
    /\ action' = <<"HostRecovers">>

\* 全経路が非 final error (429 / 503) で失敗
FetchDuringOutage ==
    /\ hostState = "all_down"
    /\ IF ~suppressed /\ Mode # "mutant_never_suppress" THEN
           /\ suppressed' = TRUE
           /\ suppressSource' = "outage"
           /\ suppressCount' = IF suppressCount < 2 THEN suppressCount + 1 ELSE 2
       ELSE
           /\ suppressed' = suppressed
           /\ suppressSource' = suppressSource
           /\ suppressCount' = suppressCount
    /\ UNCHANGED <<hostState, brickedByDeadUrl>>
    /\ action' = <<"FetchDuringOutage">>

TtlExpire ==
    /\ suppressed
    /\ suppressed' = FALSE
    /\ suppressSource' = "none"
    /\ UNCHANGED <<hostState, brickedByDeadUrl, suppressCount>>
    /\ action' = <<"TtlExpire">>

Next ==
    \/ FetchDeadUrl
    \/ FetchValidUrl
    \/ HostGoesDown
    \/ HostRecovers
    \/ FetchDuringOutage
    \/ TtlExpire

Spec == Init /\ [][Next]_vars

\* B1: challenger で取得可能な正常 URL が、単一の 404 由来のホスト抑制で失敗しない
NoBrickFromDeadUrl == ~brickedByDeadUrl

\* B2 (障害時に抑制が発火することの安全性表現: mutant_never_suppress と到達性チェック用)
NeverSuppressesOnOutage == ~(hostState = "all_down" /\ suppressSource = "outage")

====
