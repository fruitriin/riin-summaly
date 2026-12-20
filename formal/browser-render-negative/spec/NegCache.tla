---------------------------- MODULE NegCache ----------------------------
(***************************************************************************)
(* Browser Run のネガティブキャッシュ（1 ホスト分）と、同じホストの URL を *)
(* 描画する複数のジョブ。                                                  *)
(*                                                                         *)
(* 期限は時刻ではなく「有効な窓」で抽象化する。                            *)
(*   tempActive: 一時的な失敗（thin の Worker 失敗 / quota_unavailable）   *)
(*               でついた 10 分の窓が有効                                  *)
(*   longActive: 救えなかった事象（thin の再薄口 / fetch_error の非        *)
(*               quota_unavailable 失敗）でついた TTL(strikes) の窓が有効  *)
(*                                                                         *)
(* bumpsThisLongWindow は O2 を 1 ステップの恒真式にしないためのゴースト   *)
(* 変数で、同じ長い窓の中で strikes を進めた累計回数を数える。             *)
(* Clear または ExpireLong で 0 に戻る。                                   *)
(*                                                                         *)
(* Mutant:                                                                 *)
(*   "none"     修正前の実装（1 つの expiresAt を共有）                    *)
(*   "fixed"    修正後の実装（tempExpiresAt と expiresAt を分離）          *)
(*   "no-dedup" 感度分析用: 期限内でも必ず段階を進める                     *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Jobs, MaxStrikes, Mutant

VARIABLES strikes, tempActive, longActive, bumpsThisLongWindow, trigger, pc, res, action

vars == <<strikes, tempActive, longActive, bumpsThisLongWindow, trigger, pc, res, action>>

Min(a, b) == IF a < b THEN a ELSE b
Negative == tempActive \/ longActive

Init ==
    \* 期限切れの記録が残っている（strikes = 1）か、記録なし（0）から始める
    /\ strikes \in 0..1
    /\ tempActive = FALSE
    /\ longActive = FALSE
    /\ bumpsThisLongWindow = 0
    /\ trigger = [j \in Jobs |-> "none"]
    /\ pc = [j \in Jobs |-> "idle"]
    /\ res = [j \in Jobs |-> "none"]
    /\ action = <<"Init">>

\* executeRenderRequest の先頭: canAttemptRender。描画中のジョブがあれば待つ（serialQueue）
Start(j, trig) ==
    /\ pc[j] = "idle"
    /\ trig \in {"thin", "fetch_error"}
    /\ \A k \in Jobs : pc[k] # "rendering"
    /\ pc' = [pc EXCEPT ![j] = IF Negative THEN "done" ELSE "rendering"]
    /\ trigger' = [trigger EXCEPT ![j] = trig]
    /\ action' = <<"Start", j, trig, IF Negative THEN "skipped" ELSE "render">>
    /\ UNCHANGED <<strikes, tempActive, longActive, bumpsThisLongWindow, res>>

\* 一時的な失敗: markBrowserRenderHostNegative(…, 10 分)。
\* thin の Worker 失敗と、fetch_error の 503 quota_unavailable が該当する。
FinishFailTemp(j, reason) ==
    /\ pc[j] = "rendering"
    /\ (trigger[j] = "thin" /\ reason = "worker_fail")
       \/ (trigger[j] = "fetch_error" /\ reason = "quota_unavailable")
    /\ pc' = [pc EXCEPT ![j] = "done"]
    /\ tempActive' = TRUE
    /\ action' = <<"FinishFailTemp", j, reason>>
    /\ UNCHANGED <<strikes, longActive, bumpsThisLongWindow, trigger, res>>

StillActive ==
    CASE Mutant = "fixed"    -> strikes > 0 /\ longActive
      [] Mutant = "no-dedup" -> FALSE
      [] OTHER               -> strikes > 0 /\ Negative

\* fetch_error 起因の Worker 失敗（503 quota_unavailable 以外）:
\* recordWorkerFailureNegative から markBrowserRenderHostUnrescuable を呼ぶ。
FinishFailFetchErr(j) ==
    /\ pc[j] = "rendering"
    /\ trigger[j] = "fetch_error"
    /\ pc' = [pc EXCEPT ![j] = "done"]
    /\ IF StillActive
         THEN /\ UNCHANGED <<strikes, longActive, bumpsThisLongWindow>>
         ELSE /\ strikes' = Min(strikes + 1, MaxStrikes)
              /\ longActive' = TRUE
              /\ bumpsThisLongWindow' = Min(bumpsThisLongWindow + 1, 2)
    /\ action' = <<"FinishFailFetchErr", j, ~StillActive>>
    /\ UNCHANGED <<tempActive, trigger, res>>

\* 描画は返ってきた。救えたかどうかの判定と記録は直列キューの外であとから行う
FinishOk(j, r) ==
    /\ pc[j] = "rendering"
    /\ pc' = [pc EXCEPT ![j] = "toMark"]
    /\ res' = [res EXCEPT ![j] = r]
    /\ action' = <<"FinishOk", j, r>>
    /\ UNCHANGED <<strikes, tempActive, longActive, bumpsThisLongWindow, trigger>>

\* markBrowserRenderHostUnrescuable
MarkUnrescuable(j) ==
    /\ pc[j] = "toMark" /\ res[j] = "thin"
    /\ pc' = [pc EXCEPT ![j] = "done"]
    /\ IF StillActive
         THEN /\ UNCHANGED <<strikes, longActive, bumpsThisLongWindow>>
         ELSE /\ strikes' = Min(strikes + 1, MaxStrikes)
              /\ longActive' = TRUE
              /\ bumpsThisLongWindow' = Min(bumpsThisLongWindow + 1, 2)
    /\ action' = <<"MarkUnrescuable", j, ~StillActive>>
    /\ UNCHANGED <<tempActive, trigger, res>>

\* clearBrowserRenderHostStrikes。strikes を 0 に戻し、有効な期限（長い窓 / 一時期限）は残す
Clear(j) ==
    /\ pc[j] = "toMark" /\ res[j] = "rich"
    /\ pc' = [pc EXCEPT ![j] = "done"]
    /\ strikes' = 0
    /\ bumpsThisLongWindow' = 0
    /\ action' = <<"Clear", j>>
    /\ UNCHANGED <<tempActive, longActive, trigger, res>>

ExpireTemp ==
    /\ tempActive
    /\ tempActive' = FALSE
    /\ action' = <<"ExpireTemp">>
    /\ UNCHANGED <<strikes, longActive, bumpsThisLongWindow, trigger, pc, res>>

ExpireLong ==
    /\ longActive
    /\ longActive' = FALSE
    /\ bumpsThisLongWindow' = 0
    /\ action' = <<"ExpireLong">>
    /\ UNCHANGED <<strikes, tempActive, trigger, pc, res>>

Done ==
    /\ \A j \in Jobs : pc[j] = "done"
    /\ UNCHANGED vars

Next ==
    \/ \E j \in Jobs :
        \/ \E trig \in {"thin", "fetch_error"} : Start(j, trig)
        \/ \E reason \in {"worker_fail", "quota_unavailable"} : FinishFailTemp(j, reason)
        \/ FinishFailFetchErr(j)
        \/ MarkUnrescuable(j)
        \/ Clear(j)
        \/ \E r \in {"thin", "rich"} : FinishOk(j, r)
    \/ ExpireTemp \/ ExpireLong \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ strikes \in 0..MaxStrikes
    /\ bumpsThisLongWindow \in 0..2
    /\ pc \in [Jobs -> {"idle", "rendering", "toMark", "done"}]
    /\ trigger \in [Jobs -> {"none", "thin", "fetch_error"}]
    /\ res \in [Jobs -> {"none", "thin", "rich"}]

\* O1: 救えなかった事象（thin 再薄口 / fetch_error 失敗）を記録した直後、長い窓で外されている
O1_UnrescuableKeepsLongWindow ==
    action[1] \in {"MarkUnrescuable", "FinishFailFetchErr"} => longActive

\* O2: 同じ長い窓の中で strikes を 2 回以上進めない（Clear / ExpireLong でリセットされる累計）
O2_NoDoubleBump ==
    bumpsThisLongWindow <= 1

\* 空虚でないことの確認（破れることを期待する）: 段階が 2 まで進む状態に届く
Sanity_ReachStrike2 == strikes < 2
=============================================================================
