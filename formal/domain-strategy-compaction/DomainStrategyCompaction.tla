---- MODULE DomainStrategyCompaction ----
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Keys,
    Threshold,
    CompactAfter,
    Mode

ASSUME Mode \in {
    "current",
    "fixed",
    "mutant_no_threshold_delete",
    "mutant_drop_live_on_compact"
}
ASSUME Threshold >= 1
ASSUME CompactAfter >= 1

Strategies == {"none", "proxy", "default"}
LiveStrategies == {"proxy", "default"}

VARIABLES
    inMem,
    inMemTombstones,
    diskEntries,
    appends,
    invalidated,
    expectedLive,
    action

vars == <<inMem, inMemTombstones, diskEntries, appends, invalidated, expectedLive, action>>

EmptyEntry == [present |-> FALSE, strategy |-> "none", failures |-> 0]
EmptyDisk == [present |-> FALSE, tombstone |-> FALSE, strategy |-> "none", failures |-> 0]
BootstrapEntry == [present |-> TRUE, strategy |-> "proxy", failures |-> 0]

TypeOK ==
    /\ inMem \in [Keys -> [present: BOOLEAN, strategy: Strategies, failures: 0..Threshold]]
    /\ inMemTombstones \subseteq Keys
    /\ diskEntries \in [Keys -> [present: BOOLEAN, tombstone: BOOLEAN, strategy: Strategies, failures: 0..Threshold]]
    /\ appends \in 0..CompactAfter
    /\ invalidated \subseteq Keys
    /\ expectedLive \in [Keys -> [active: BOOLEAN, strategy: Strategies]]

Init ==
    /\ inMem = [k \in Keys |-> BootstrapEntry]
    /\ inMemTombstones = {}
    /\ diskEntries = [k \in Keys |-> EmptyDisk]
    /\ appends = 0
    /\ invalidated = {}
    /\ expectedLive = [k \in Keys |-> [active |-> FALSE, strategy |-> "none"]]
    /\ action = <<"Init">>

RecordFailure(k) ==
    /\ inMem[k].present
    /\ LET nextF == IF inMem[k].failures < Threshold THEN inMem[k].failures + 1 ELSE Threshold
           shouldDelete == (Mode # "mutant_no_threshold_delete") /\ (nextF >= Threshold)
           nextAppends == IF appends < CompactAfter THEN appends + 1 ELSE CompactAfter
       IN
        /\ IF shouldDelete THEN
               /\ inMem' = [inMem EXCEPT ![k] = EmptyEntry]
               /\ inMemTombstones' = inMemTombstones \cup {k}
               /\ diskEntries' = [diskEntries EXCEPT ![k] = [
                      present |-> TRUE,
                      tombstone |-> TRUE,
                      strategy |-> inMem[k].strategy,
                      failures |-> nextF
                  ]]
               /\ invalidated' = invalidated \cup {k}
               /\ expectedLive' = [expectedLive EXCEPT ![k] = [active |-> FALSE, strategy |-> "none"]]
           ELSE
               /\ inMem' = [inMem EXCEPT ![k].failures = nextF]
               /\ inMemTombstones' = inMemTombstones
               /\ diskEntries' = [diskEntries EXCEPT ![k] = [
                      present |-> TRUE,
                      tombstone |-> FALSE,
                      strategy |-> inMem[k].strategy,
                      failures |-> nextF
                  ]]
               /\ invalidated' = invalidated
               /\ expectedLive' = expectedLive
        /\ appends' = nextAppends
        /\ action' = <<"RecordFailure", k>>

RecordSuccess(k, s) ==
    LET nextAppends == IF appends < CompactAfter THEN appends + 1 ELSE CompactAfter
    IN
        /\ inMem' = [inMem EXCEPT ![k] = [present |-> TRUE, strategy |-> s, failures |-> 0]]
        /\ inMemTombstones' = inMemTombstones \ {k}
        /\ diskEntries' = [diskEntries EXCEPT ![k] = [
               present |-> TRUE,
               tombstone |-> FALSE,
               strategy |-> s,
               failures |-> 0
           ]]
        /\ appends' = nextAppends
        /\ invalidated' = invalidated \ {k}
        /\ expectedLive' = [expectedLive EXCEPT ![k] = [active |-> TRUE, strategy |-> s]]
        /\ action' = <<"RecordSuccess", k, s>>

Compact ==
    /\ appends >= CompactAfter
    /\ diskEntries' =
        [k \in Keys |->
            IF Mode = "current" THEN
                IF inMem[k].present THEN
                    [present |-> TRUE, tombstone |-> FALSE, strategy |-> inMem[k].strategy, failures |-> inMem[k].failures]
                ELSE
                    EmptyDisk
            ELSE IF Mode = "fixed" THEN
                \* 実装の [...this.map.values(), ...this.invalidated.values()] に対応 (上限内を仮定)
                IF inMem[k].present THEN
                    [present |-> TRUE, tombstone |-> FALSE, strategy |-> inMem[k].strategy, failures |-> inMem[k].failures]
                ELSE IF k \in inMemTombstones THEN
                    [present |-> TRUE, tombstone |-> TRUE, strategy |-> "proxy", failures |-> Threshold]
                ELSE
                    EmptyDisk
            ELSE IF Mode = "mutant_drop_live_on_compact" THEN
                IF k \in inMemTombstones THEN
                    [present |-> TRUE, tombstone |-> TRUE, strategy |-> "proxy", failures |-> Threshold]
                ELSE
                    EmptyDisk
            ELSE
                IF inMem[k].present THEN
                    [present |-> TRUE, tombstone |-> FALSE, strategy |-> inMem[k].strategy, failures |-> inMem[k].failures]
                ELSE
                    EmptyDisk
        ]
    /\ appends' = 0
    /\ UNCHANGED <<inMem, inMemTombstones, invalidated, expectedLive>>
    /\ action' = <<"Compact">>

Restart ==
    /\ inMem' =
        [k \in Keys |->
            IF ~diskEntries[k].present THEN
                BootstrapEntry
            ELSE IF diskEntries[k].tombstone THEN
                EmptyEntry
            ELSE
                [present |-> TRUE, strategy |-> diskEntries[k].strategy, failures |-> diskEntries[k].failures]
        ]
    /\ inMemTombstones' = {k \in Keys : diskEntries[k].present /\ diskEntries[k].tombstone}
    /\ appends' = 0
    /\ UNCHANGED <<diskEntries, invalidated, expectedLive>>
    /\ action' = <<"Restart">>

Next ==
    \/ \E k \in Keys : RecordFailure(k)
    \/ \E k \in Keys, s \in LiveStrategies : RecordSuccess(k, s)
    \/ Compact
    \/ Restart

Spec == Init /\ [][Next]_vars

\* B1: 破棄後に RecordSuccess されていない bootstrap エントリが復活しない (保持上限内)
NoBootstrapResurrection ==
    \A k \in Keys : k \in invalidated => ~inMem[k].present

\* B2: 閾値以上の連続失敗を持つエントリが in-memory に残らない
NoOverThresholdLive ==
    \A k \in Keys : inMem[k].present => inMem[k].failures < Threshold

\* B3: 最後に RecordSuccess した runtime 戦略が compaction + restart で失われない
LiveRuntimeSurvivesRestart ==
    \A k \in Keys :
        expectedLive[k].active =>
            (inMem[k].present /\ inMem[k].strategy = expectedLive[k].strategy)

\* 排他性: 同じキーがライブマップと破棄済みマーク集合に同時に存在しない
DisjointLiveAndTombstone ==
    \A k \in Keys : ~(inMem[k].present /\ k \in inMemTombstones)

\* 空虚な成功の排除: invalidated が空でない状態に到達可能であること
ReachabilitySanity ==
    ~(\E k \in Keys : k \in invalidated)

====
