# chamber-bridge

The gateway between an OpenChamber session and the Antigravity (`agy`) agents it launches: how work is handed to agy, how agy asks Teach for decisions, and how its work comes back.

## Launching

**Dispatcher**:
The OpenChamber session that launched an agy run; every card from that run (questions, permissions, results) arrives there.
_Avoid_: orchestrator session, parent session

**Launch card**:
The proposal the Dispatcher shows Teach before starting agy: task, scope, end criteria, files to read, decisions already taken, allowed commands, and a model and effort with the reason for each.
_Avoid_: dispatch form, launch request

**Allowed commands**:
Commands approved on the Launch card (or later "for the task") that agy may run without a Permission request.
_Avoid_: whitelist, allow list

## Asking Teach

**Question**:
A closed choice agy needs Teach to settle before it can continue, with options and a free-text field.
_Avoid_: prompt, ask, clarification

**Question batch**:
One to three Questions agy sends together; agy's turn pauses until Teach answers them or picks "decide yourself".
_Avoid_: question round, form

**OC advice**:
The Dispatcher's recommendation shown on a Question card, based on what it knows of the repository.
_Avoid_: recommendation (ambiguous on its own)

**agy recommendation**:
The option agy itself prefers, shown next to the OC advice so a disagreement is visible.
_Avoid_: default option

**Permission request**:
agy asking to run a command that is not an Allowed command; Teach allows it once, allows it for the task, or refuses.
_Avoid_: denied action

**Grilling request**:
agy ending its turn to ask the Dispatcher to interview Teach on a topic, with the doubts it has.
_Avoid_: grilling question

**Synthesis**:
The decisions from a Grilling request, sent back to agy in a single message.
_Avoid_: grilling result, summary

## Bringing work back

**Review verdict**:
The Dispatcher's short judgement of an agy diff, shown to Teach before any commit or merge.
_Avoid_: approval, sign-off
