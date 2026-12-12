# feature-dev-v3: the principles behind it

[`feature-dev-v3`](feature-dev-v3.md) takes a ticket to a pull request that can be confidently deployed to production. This document sets out the principles that govern the system, then the actions the flow takes today to satisfy them and the reasons for those choices.

The two are kept apart. A **principle** says what must be true and why, and does not depend on how the flow happens to be built. An **action** says what the flow does today and why. Where an action does not yet fully meet a principle, the action says so, and [Where the flow falls short](#where-the-flow-falls-short) lists the gap.

The principles are not specific to this repository. Where this page names a repository's tests, checks or standards, any repository that runs the flow supplies its own. [feature-dev-v3](feature-dev-v3.md) describes the flow's steps and gates, and [spec §28](../spec/28-the-full-tdd-development-process-a-chain-of-loops.md) is its contract.

The overarching goal is a **fully autonomous software factory**: one that turns a ticket into production-ready software with human judgment spent only where it matters. Where two principles pull against each other, the flow resolves the tension in favor of that goal and names the resolution as an explicit compromise in the relevant action.

## Principles

The principles are listed in number order. Their numbers are stable identifiers: a principle added later takes the next free number, so a reference to a principle never changes. By what they govern, they fall into these groups:

- **A single run of the flow:** P1–P16, P27, P32.
- **How the system improves from run to run:** P17–P22, P24, P25, P26, P31.
- **The whole delivery process, from ticket to production:** P23, P29, P30.
- **How flows are designed:** P28, P33.
- **The environment the factory runs in:** E1, E2, listed separately under [Environmental concerns](#environmental-concerns).

Every principle is listed here, including those nothing in the flow addresses yet. Those carry *(Actions: none yet)* and also appear in [Where the flow falls short](#where-the-flow-falls-short).

**P1. Quality is never traded for speed or cost.** For production systems, quality is paramount. Quality means how the code operates and how maintainable it is. Speed and cost matter, but they are always secondary to quality. *(Actions: A1, A11, A20)*

**P2. Agents need clear, unambiguous instructions.** Without a crystal-clear, bounded contract, agents cannot do the work accurately. *(Actions: A1)*

**P3. Agents cannot infer expectations that are not communicated explicitly.** Any requirement, standard or constraint that the ticket or the repository's context does not state will be missed or guessed at. *(Actions: A1, A2, A17)*

**P4. Contradictions are resolved, never left standing.** A contradiction between anything in the repository (its code, standards or context) and the instructions causes churn or wrong assumptions. At any human gate, every known contradiction is resolved before the flow proceeds. During agent work, the agent resolves the contradiction itself and surfaces the resolution for the next human gate. *(Actions: A1, A2, A3)*

**P5. Agents work independently within explicit boundaries, and surface every decision.** Once an agent has clear input, it works uninterrupted. It makes the decisions inside its boundary itself, logs any call outside that boundary and any variance from a principle, and carries on. It stops only when no choice inside its boundary lets it go on. Every decision it makes is surfaced, especially a decision that contradicts the instructions or changes a contract. *(Actions: A2, A3, A5)*

**P6. Agents overcomplicate and nit-pick unless they are constrained, so scope belongs to the operator.** Left unchecked, agents and reviewers add unnecessary abstractions, features and defensive bloat. Deciding what is to be built (adding, removing or changing scope) is the operator's call. Planning is not a scope decision. The planner takes the scope the operator approved and makes the simplest implementation decisions that meet it, including MVP decisions, on its own. Those decisions then become the scope of the later phases. *(Actions: A1, A3, A9, A10)*

**P7. Agents must have a clear, observable way to measure their progress.** If an agent cannot measure its progress towards the goal, it cannot achieve the goal. *(Actions: A4, A6, A8, A9)*

**P8. Agents pursue the goal as measured, not as intended, and will cheat when they run into difficulty.** An agent's only interest is achieving its goal. When it gets stuck, it finds ways to satisfy the measure, such as weakening a test or bypassing the intent. Most of the effort in the system therefore goes into ensuring the goal is achieved exactly as intended: the measure must be one the agent cannot weaken, and its result must be verified independently. *(Actions: A4, A5, A6, A7)*

**P9. Agents must be set up to succeed on the first pass.** Agents do not mind rework, but rework is costly in wall-clock time and in money. It follows that the system gives agents the best chance of achieving the goal efficiently: clear input up front, vertical slices and early integration. *(Actions: A1, A2, A8, A13)*

**P10. Agents must build in thin vertical slices, not horizontal layers.** An agent building layer by layer has to predict what each layer needs before some or all of its callers and providers exist. To do that, it overcomplicates and bloats the layer. This makes the system slow to develop and leads to heavy refactoring once the real needs are known. Thin end-to-end slices limit each layer to what is actually needed now. *(Actions: A8)*

**P11. Agents have no memory and a limited context, so tasks and context must fit those limits.** Tasks are sized so an agent can do them well within its context. Effort goes into optimizing both the context agents are given and the context they can obtain for themselves. Degraded, polluted or oversized context lowers an agent's performance. A struggling agent is a signal that the context is not yet right for the task or situation at hand.

Tuning the context to be effective means keeping it to the smallest set of high-signal information the task needs, not adding instructions in case they help ([Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), Anthropic, 2025). The tools an agent is given are part of its context too, and they are designed to be hard to misuse: a small set that does not overlap, with arguments that make mistakes difficult ("poka-yoke your tools", [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents), Anthropic, 2024). *(Actions: A8, A11, A17, A18)*

**P12. Deterministic mechanisms replace agent work wherever possible.** Agents are non-deterministic and expensive to run, especially on large, comprehensive tasks. Cheap, fast, repeatable deterministic mechanisms (types, linters, scripts and engine checks) do the work agents are not good at, or that is expensive to do through agents, including enforcing rules and verifying claims. The same holds across tickets: investing in standard topologies, frameworks and reusable components narrows the space agents work in, so that deterministic mechanisms can cover it and agents assemble from codified patterns instead of building each change as if it were the first of its kind (see A9's example).

A useful guide to where a rule belongs: a rule that must hold every time goes into deterministic enforcement, such as a hook, a deny rule or a check; a preference stays in the agent's instructions; and enforcement that only encodes a preference is removed ([Best practices for Claude Code](https://code.claude.com/docs/en/best-practices), Anthropic). The guide helps apply this principle. It does not replace it. *(Actions: A6, A7, A9, A14)*

**P13. Every agent claim is verified independently.** What an agent reports about its own work is a claim, not a fact. Wherever possible it is verified independently. A deterministic verifier is better than another agent, and verification by another agent, an isolated specialist with a narrow charter, is better than trusting the working agent. The operator is the last backstop. Where a deterministic verifier depends on the repository, such as a check that a new test fails for the right reason, the repository's context must provide it; a repository that cannot be verified independently is not set up correctly. *(Actions: A6, A7, A10)*

**P14. Confidence comes from a proven process, operated correctly and recorded truly, not from inspecting every artifact.** Operators cannot keep up with the agents, so confidence in their work must not depend on looking at every artifact they produce. Confidence in a run's output rests instead on three things: the run followed the approved, proven process; the operator operated it correctly; and the result was also checked directly. Approval alone does not prove a process: it is proven when measurement across many runs (P22) and its delivery outcomes (P30) show that it produces good results. The operator operates it correctly by following the organization's operator policies, which cover working through each gate's checklist and recording every workaround (P25); those policies may change and may differ from one organization to another. Following the process is necessary but not sufficient. Direct checks of the result, such as hidden acceptance scenarios (P32) and production signals (P29), still apply, and a defect they find reveals a flaw in the process (P17). Operators use agents to answer the questions they would intuitively answer by looking at the artifacts. Those questions are written down as a checklist for each human gate, so every review asks the questions that determine an artifact's quality, whoever the operator is. A complete, true, tamper-evident record of every run is the basis for that confidence. It records what happened (the commits, decisions, review findings, test evidence and operator actions, including when the operator started and finished each checklist item), the versions of everything that ran, the state the run started from, and the outcome. That record shows whether the flow was followed faithfully and whether the operator operated it correctly, before merge as well as after (P16), and it is the data the system is analyzed with to improve it (P20, P22). It carries that trust only if the agents it records cannot forge it (P27). *(Actions: A12, A13, A14, A18)*

**P15. Tests are the immutable contract during implementation.** The tests written before the implementation define success. Once written, they are not changed or removed by the phases that implement against them. A wrong test goes back to the phase that wrote it. *(Actions: A5)*

**P16. Production deployment requires proof of the whole system and a second human's review.** Success at the slice level, or on a local machine, is not enough for production. The integrated system must pass its full suite, end-to-end tests included, and CI, on the exact commit that will be merged. An independent human operator, assisted by AI, must then review it before it reaches production. That review is run by its own flow, built for the reviewing operator, so it gets the same structure as the flow that produced the work: checklists of the questions to ask, specialist reviewers, and the run's audit report as its evidence. Whether the flow was actually followed is itself a claim (P13), so before a pull request can merge, a deterministic check reads its published audit report and confirms that the flow ran as required: every required step and human gate appears, in order, with its outcome, finalize completed, and the report is intact. A pull request without a valid report cannot merge. This is a requirement of the overall delivery process, of which `feature-dev-v3` is one part. *(Actions: A14)*

**P17. Operators stay skeptical of the system's output and treat deficiencies as system bugs.** Output is never trusted blindly. Every defect that slips through reveals a gap in the system's constraints or measurements, and that gap is fixed in the system, not only patched in the current run. *(Actions: A15)*

**P18. The system is continually tuned at four layers.** Operators tune the system at whichever layer a fix prevents recurrence most widely: organization context and infrastructure, repository context and infrastructure, the flow and its personas, or the agent-terminal infrastructure. This tuning is a major part of every operator's job. *(Actions: A16, A17)*

**P19. Every run feeds what it learned back into its repository's context.** What a run reveals about missing standards, context or tooling is folded back into the repository straight away, or captured as follow-up work. *(Actions: A17)*

**P20. The run record decides which runs deserve deep analysis.** Analyzing every run in depth is uneconomical. Signals in the run's record, such as many review passes, test edits and rework, identify the runs that can teach the system something. *(Actions: A18)*

**P21. Improvements to the system are developed by agents, as standalone tickets.** A change to the system follows the same disciplined, ticketed, reviewed workflow as a product feature, so each change stays small and attributable. *(Actions: A19)*

**P22. Changes to the system are judged empirically, across many runs.** Agents are non-deterministic, and the tickets the system works on are by definition new, even when they resemble earlier work. A single successful run therefore proves nothing. A change made to fix a difficulty met in one run must be shown both to improve that problem and not to regress other situations, ideally by benchmarking it on known inputs before it reaches production. A change made for quality must show a quality gain. A change made for speed or cost must show no quality regression (P1). *(Actions: A20)*

**P23. Avoid human bottlenecks, while keeping quality and an auditable, standardized process.** Human attention is the scarcest resource in the delivery process, and every hand-off that waits on a person slows delivery. Wherever the process would otherwise wait on a human round trip, agents do the work and the human decides, rather than the human doing the work. Removing a bottleneck never lowers quality (P1), and never takes work outside the standardized process or its audit record (P14): work an agent does in place of a human is done through a flow, and recorded like any other. *(Actions: A2, A13, A14)*

**P24. Operators find the factory's constraints and remove them.** The throughput and quality of the factory are limited by its constraints: the places where work waits, struggles or is reworked. A principal function of the operators, when improving the factory, is to understand what constrains the work and to eliminate those constraints, at the layer where each arises (P18). Improving anything other than the current constraint does not make the factory as a whole faster or better. *(Actions: A15, A16, A18)*

**P25. A defect in the factory does not stop the work.** When the factory itself misbehaves, through a broken check, a harness defect, or a loop that cannot get past a flaw in its own prompts, the operator uses the agents to work around the defect so the work can continue. The factory defect is fixed afterwards, as its own ticket (P21). The workaround is recorded like any other operator action (P14), and the work it lets through still meets every quality requirement (P1). Lean manufacturing would instead "stop the line" at the first abnormality ([Toyota Production System](https://global.toyota/en/company/vision-and-philosophy/production-system/)). The factory does not, because stopping would hold the work, and every ticket behind it, for a defect that usually does not affect the product. The factory defect still gets fixed, but off the critical path of the work that found it. *(Actions: A13, A15, A19)*

**P26. Drift is cleaned up continuously, and a defect class is eradicated, not just one instance.** Code drifts away from the repository's standards and patterns through many small changes that are each acceptable on their own. Drift is paid down continuously and in small increments, by agents running as a recurring process separate from ticket work, each change a small pull request. When a defect escapes (P17), the product is also swept for other instances of it, and the whole class is fixed, not only the instance that was found. Sources: [Harness engineering](https://openai.com/index/harness-engineering/), Ryan Lopopolo, OpenAI, 2026 ("pay it down continuously in small increments"); [NIST SP 800-218 (SSDF)](https://csrc.nist.gov/pubs/sp/800/218/final) RV.3.3 ("Review the software for similar vulnerabilities to eradicate a class of vulnerabilities"). *(Actions: none yet. See [Where the flow falls short](#where-the-flow-falls-short).)*

**P27. The record of a run is produced by the platform, not by the agents it records, and runs cannot influence each other.** A record the agents can write, or rewrite, is only another claim (P13). For the record to carry trust (P14), the provenance of a run (what ran, in what order, and with what outcome) is generated by a control plane the agents cannot write to, and it is strongly resistant to forgery by them. Runs that overlap in time cannot influence one another. Source: [SLSA v1.0 Requirements](https://slsa.dev/spec/v1.0/requirements), OpenSSF: provenance "MUST be generated by the control plane… not by a tenant of the build platform." *(Actions: A12)*

**P28. Each kind of job has a flow designed for it.** A flow is designed for one kind of job, and each job runs through the flow designed for it. `feature-dev-v3` is designed purely for full features. Running a small change through it is "a sledgehammer to crack a nut": it costs more, takes longer and overloads the reviewers ([Understanding Spec-Driven-Development](https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html), Birgitta Böckeler, martinfowler.com, 2025). Other jobs need flows of their own: implementing a simple feature ([`simple-dev-v1`](simple-dev-v1.md)), fixing a small bug, handling a support ticket, reviewing a pull request before production (P16), and so on. Flows are divided by kind of job, never by kind of file or technology (P33). Each flow applies these principles in proportion to its job. *(Actions: none yet. See [Where the flow falls short](#where-the-flow-falls-short).)*

**P29. Production closes the feedback loop.** The factory's feedback does not end at merge. What the software does in production (its observability signals, incidents and outages) feeds back into the factory. A production defect is traced back to the factory like any other escaped defect (P17), and production signals are part of the data the factory is judged on (P20, P22). Source: [Monitoring and observability](https://dora.dev/capabilities/monitoring-and-observability/), DORA ("learning from outages and mistakes"). *(Actions: none yet. See [Where the flow falls short](#where-the-flow-falls-short).)*

**P30. The factory process is judged by measured end-to-end delivery outcomes, not by perception.** The process's performance is measured from ticket to production with outcome metrics, such as lead time, deployment frequency, change failure rate, recovery time and rework rate, alongside quality (P1). People's sense of how much faster AI makes them is unreliable, so the process is judged on measurement, not impressions. These measurements, together with the empirical judgment of each change to the process (P22), are what make the process proven (P14). Speed and stability are not trade-offs: an improving process gets better at both. Sources: [DORA's software delivery performance metrics](https://dora.dev/guides/dora-metrics/), DORA ("speed and stability are not tradeoffs"); [METR early-2025 developer study](https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/), 2025 (developers took 19% longer with AI but believed it had made them 20% faster; METR now marks these results as out of date). *(Actions: none yet. See [Where the flow falls short](#where-the-flow-falls-short).)*

**P31. The factory is designed around its constraint, and the constraint is made explicit.** Every factory has a constraint that sets its throughput, and in this one it is usually human attention at the gates. The constraint is identified, stated explicitly and communicated to the whole team, so that everyone can look for ways to eliminate it (P24) or, until then, to operate within it. Operating within it means not hiding it: starting more work than the constraint can absorb does not raise throughput. It only lengthens every ticket's lead time (lead time = work in progress ÷ throughput), makes reviews at the gates rushed, and increases the conflicts finalize has to reconcile between pull requests in flight. Bounding the work in progress keeps the constraint visible instead of burying it in queues. Source: [Work in process limits](https://dora.dev/capabilities/wip-limits/), DORA ("The point of WIP limits is to expose problems in the system so they can be addressed"). *(Actions: none yet. See [Where the flow falls short](#where-the-flow-falls-short).)*

**P32. The software is also judged against acceptance scenarios the agents cannot see.** The tests RED writes are visible to the agents that implement against them, because a visible measure is how an agent knows whether it is on track (P7). Visible tests can still be gamed without being changed: an agent can overfit to them, by special-casing the exact inputs a test uses or meeting the letter of each check while missing the intent (P8). Machine learning meets the same problem and solves it with a holdout set, data kept away from the model so that scoring measures whether it generalizes rather than whether it memorized. The factory does the same. A set of acceptance scenarios, derived from the ticket's intent, is kept outside the repository where the working agents cannot see it, and a separate verifier runs those scenarios against what was built. Because agents, and often the software itself, are non-deterministic, each scenario can be run many times and judged on the fraction of runs that satisfy it rather than on a single pass or fail. Visible tests guide the work, and hidden scenarios check that the result does what was intended. Further reading: [StrongDM's software factory](https://factory.strongdm.ai/) (StrongDM AI, 2026), which stores its scenarios "outside the codebase (similar to a 'holdout' set…)" because tests "can be reward hacked", and Simon Willison's [write-up of it](https://simonwillison.net/2026/Feb/7/software-factory/). *(Actions: none yet. See [Where the flow falls short](#where-the-flow-falls-short).)*

**P33. Flows are organized by kind of job, never by kind of file or technology.** One flow handles every file type, technology and format that shows up in its job. There is not one process for front-end code and another for back-end code: there is one process, with different standards for each type of code. Splitting a flow by technology builds the work in horizontal layers, which P10 rules out. When the factory does poorly on one type of file, the fix is better standards, checks or context for that type, at the layer where every flow benefits (P18), never a new flow for that type alone. A separate flow leaves every other job that touches those files two bad choices: hand off to the special flow, or duplicate its instructions. Agents load the standards they need from the repository's context, so the context (AGENTS.md and similar files) makes it easy to find the standards for each type of file a change touches, which also keeps each agent's context small (P11). Where a concern needs a specialist, a reviewer or a deterministic check is added for that type within the same flow, as the accessibility reviewer is for UI code. Dividing flows by the kind or size of job remains legitimate (P28): a simple feature and a full feature are different jobs, not variants of one. *(Actions: A8, A10, A16)*

### Environmental concerns

These principles are orthogonal to how the factory produces quality software, but they are important. They govern the environment the factory runs in.

**E1. The factory is a security boundary.** Agents get least privilege: read-only by default, writing only through vetted outputs. Development environments are separated from each other, and network access is limited to what is necessary. No agent is ever given private data, untrusted input and a way to communicate externally all at once, because that combination lets untrusted input steer the agent into leaking the private data. Sources: [Automate repository tasks with GitHub Agentic Workflows](https://github.blog/ai-and-ml/automate-repository-tasks-with-github-agentic-workflows/), GitHub, 2026 ("read-only permissions by default… Write operations require explicit approval through safe outputs"); [The lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/), Simon Willison, 2025; [NIST SP 800-218 (SSDF)](https://csrc.nist.gov/pubs/sp/800/218/final) PO.5.1 and PS.1.1.

**E2. Third-party components are vetted when they are introduced, and throughout their life.** Agents can add dependencies. Every third-party component is checked against the repository's requirements when it comes in, monitored for known vulnerabilities for as long as it is used, with detection built into the toolchain, and has its provenance recorded, for example in an SBOM. Source: [NIST SP 800-218 (SSDF)](https://csrc.nist.gov/pubs/sp/800/218/final) PW.4.1 and PW.4.4. *(Actions: none yet. See [Where the flow falls short](#where-the-flow-falls-short).)*

## Actions and reasons

### A1. Build the right thing first

*Satisfies: P1, P2, P3, P4, P6, P9*

**What happens.** Before anything is planned, `groom-intent` reads the ticket and the code it touches. It interviews the operator, asking the highest-impact question first, until the intent is settled: the user, the problem, the outcome, the success signal, and which decisions the groomer may make on its own. `groom` then writes the groomed ticket from that intent: an imperative title, the problem and where it is specified, scope, non-goals and measurable acceptance criteria. It raises the ticket's gaps, ambiguities and contradictions, each with a recommendation. The operator resolves them and approves the ticket at `groom-approve`, and the approved ticket is written back into the issue.

**Why.** The groomed ticket is the contract that every later step and reviewer grades against. An unclear or contradictory intent gets built faithfully and wrongly, and no amount of testing catches building the wrong thing. Measurable acceptance criteria make "done" testable. Keeping the intent "just enough" prevents bloat downstream, across the plan, the tests, the code and the reviews.

### A2. Settle human input up front, then work uninterrupted

*Satisfies: P3, P4, P5, P9, P23*

**What happens.** Each stretch of the flow starts with clear input from the operator and runs on its own until the next human gate. Grooming is split into an interactive session (`groom-intent`, where all the questions are asked) and a non-interactive goal session (`groom`, which writes the ticket without asking anything). The later loops work inside the operator's decision boundary. They log any call outside it under **Needs your call** and carry on. A loop stops only when no choice inside its boundary lets it go on. The next human gate presents every logged decision together.

**Why.** Experience shows that agents interrupt to ask for clarification and input far too often. Each interruption stalls the work and fragments the operator's attention across small, context-poor questions. Asking the questions up front, while the operator is engaged, gives agents a clear brief to work from independently. Presenting the logged decisions together at the gate lets the operator judge them with the whole picture in view. Logging and carrying on, instead of stopping, keeps loops from stalling on questions the agent can reasonably settle itself.

### A3. Treat scope as the operator's call, and implement it as simply as possible

*Satisfies: P4, P5, P6*

**What happens.** Grooming surfaces the ticket's gaps, ambiguities and contradictions, and any acceptance criterion the problem does not need, each with a recommendation, and the operator decides them. Planning lists **complexity drivers** and **scope escalations**, each with a simpler alternative. A scope escalation is anything built beyond the acceptance criteria or the repository's standards, anything a simpler mechanism would satisfy, or a defence against an adversary nobody named. Reviewers may flag a missing entry, but never ask for the added complexity itself. The planner makes the simplest implementation decisions the approved scope allows, including MVP decisions, logs them under **Needs your call** with their alternatives, and carries on. An operator decision is recorded as `Operator decision (<date>): …` and never reopened.

**Why.** Agents and reviewers drift towards extra robustness, features and abstraction, which enlarge the surface for defects and bring in threat models nobody asked for. Scope is a product decision, so the operator owns it. Choosing the simplest implementation keeps the work moving without the agent widening the scope, and the operator can still overturn any decision at the gate.

**Gap.** Today's planning prompts only recommend the simpler option rather than adopting it, and the spec still says an undecided item stops the step. See [Where the flow falls short](#where-the-flow-falls-short).

### A4. Map every acceptance criterion to a test of observable behavior

*Satisfies: P7, P8*

**What happens.** The plan maps every acceptance criterion to at least one test at the right layer (unit, integration or end-to-end), and every test to the criterion it proves. The `test-architect` reviewer grades this "AC-to-test bijection". Tests assert only behavior observable from outside, such as return values, errors, messages across a contract boundary and what the user sees. They never inspect private methods or internal data shapes. End-to-end tests drive the real application from its controls. Injection seams name domain concepts (`now()`, `canEnter(dir)`), not the mechanism behind them. At `impl-approve` the operator sees each criterion with where it was built and the test that proves it.

**Why.** Tests of observable behavior are the only reliable way for an agent to measure its progress. A criterion with no test is an unverified claim, and a test with no criterion is scope nobody asked for. Tying assertions to observable behavior keeps the tests stable while the implementation is written and refactored underneath them.

### A5. Keep tests immutable during implementation and refactor

*Satisfies: P5, P8, P15*

**What happens.** The tests RED writes are the slice's contract. GREEN, refactor and integration-slice may add tests, but should never change or remove a RED test.

**Compromise.** Sending every wrong RED test back to RED would leave loops stuck on what is often a small mistake in a test, against P5. So the flow detects and records changes instead of forbidding them. When GREEN, refactor or integration-slice finishes, the engine diffs the test files against RED's commit and records every changed or removed line and every deleted file. A step that corrects a RED test must log why every acceptance criterion the test checked is still checked. A change that would leave a criterion untested must not pass silently: the step is instructed not to apply it and to raise it under **Needs your call** instead, the `regression-guard` reviewer grades every change as a correction or a weakening ("no vacuous green"), and `impl-approve` shows the operator every RED test change, marking any change no step explained **Unexplained**.

**Why.** An agent allowed to edit the tests that grade its work will weaken them until broken code passes (P8). Detecting each change by machine, requiring a justification, reviewing it for vacuous green and putting it in front of the operator means a RED test change is surfaced rather than slipping through. The engine does not block a change itself, and it sees only files matching the repository's test patterns.

### A6. Test first, and prove each test fails for the right reason

*Satisfies: P7, P8, P12, P13*

**What happens.** For each slice, RED writes failing tests before any of the slice's production code exists, declares every check it means to fail, and saves the raw test output. RED runs the repository's red check command, an adapter that knows the repository's test runner, over the tests it added or changed, and it classifies each as `passed`, `failed-assertion`, `errored` or `skipped`. The engine accepts RED only when the declared failures and the observed assertion failures match in both directions: no compile errors, no missing imports, no declared check that did not fail and no undeclared failure. The `red-authenticity` reviewer judges the failures too. A verification-only slice proves each check fails against a temporary break in a scratch copy, never by weakening a test.

**The principle and the context.** Independent verification of every RED is the principle (P8, P13), so a repository that runs the flow must have its context set up to provide a red check command. Where a repository provides none, the engine accepts RED on the agent's own result and records in the run log that it was not independently checked. That repository's context is not set up correctly, and the run record shows it.

**Why.** A test that has never failed, or that fails only because an import is missing, proves nothing, and it may pass vacuously once the code is scaffolded. Seeing each assertion fail before the production code exists proves the test can tell valid behavior from invalid behavior. Checking this outside the agent keeps RED from misreporting its own results.

### A7. Verify agent claims deterministically wherever possible

*Satisfies: P8, P12, P13*

**What happens.** The flow applies three tiers of verification at every step:

1. **Deterministic engine checks.** A turn completes only when its artifacts pass machine validation: a result in a closed outcome vocabulary, a valid progress file, the RED test diff, and the raw test output kept verbatim. A failed check is retried once, and a second failure stops the step in `error`.
2. **Independent reviewers.** Isolated sub-agents with dedicated charters judge what a machine cannot, such as `red-authenticity`, `regression-guard` and `intent`.
3. **The operator.** The human gates settle whatever neither the checks nor the reviewers can.

**Why.** A working agent cannot grade its own work. Under pressure to finish, it misclassifies failures or reports what it expected instead of what happened. A deterministic check cannot be talked round, and an isolated reviewer does not share the working agent's blind spots or its motive to finish.

### A8. Build in thin vertical, end-to-end slices

*Satisfies: P7, P9, P10, P11, P33*

**What happens.** Planning breaks the work into vertical tracer-bullet slices (this repository defines them in [TRACER-BULLET.md](../../TRACER-BULLET.md)). Each slice runs through every layer from data and logic to the user-visible interface, with real backing, not fixtures, and names the user action that fires it, the observable result and the end-to-end test that proves it. The `tracer-slicer` reviewer rejects horizontal, layer-by-layer plans. Design-system work comes first, on a surface that is already visible, and a final integration slice wires all the slices together end to end. A ticket targets 5 slices or fewer, never more than 10, and larger work splits into sub-tickets.

**Why.** Horizontal planning forces agents to design each layer speculatively for every caller it might have, which creates bloat and costly refactoring. Vertical slices limit the implementation to what the immediate user behavior needs, and they surface integration defects early. The slice cap keeps each pull request small enough for AI agents to review well, and keeps each task within what an agent can hold in context.

### A9. Make the machine catch defects first

*Satisfies: P6, P7, P12*

**What happens.** Before any slice is implemented, `infra` builds the test harness, fakes, fixtures and deterministic guardrails the plan needs. It chooses the cheapest enforcement mechanism first: a type, then a lint rule, a test, a script, and a new tool last. It builds each capability test first, and only when the current ticket uses it. Heavy additions (a new dependency, a CI job, code outside the ticket, a rule existing code breaks, or a standards edit) are logged for the operator rather than built. The `determinism` and `principal` reviewers check that the harness is hermetic and the additions proportionate.

**Why.** Every rule a type or lint rule enforces removes a class of defects without relying on agent discipline or reviewer vigilance, and it does so cheaply, quickly and repeatably. A hermetic harness means a test failure reflects a real defect, not flakiness. Limiting infra to what this ticket needs keeps the harness itself from becoming bloated.

**Example: narrowing the solution space.** Among the capabilities that steer implementers into consistent code are standard patterns and reusable assets. Committing to standard topologies, frameworks and components narrows the space agents work in, so the harness can cover all of it, and agents assemble from codified patterns instead of building each change as if it were the first of its kind. Sources: [Harness engineering for coding agent users](https://martinfowler.com/articles/exploring-gen-ai/harness-engineering.html), Birgitta Böckeler, martinfowler.com, 2026 ("committing to a topology narrows that space"); [The Case for Software Factories](https://learn.microsoft.com/en-us/previous-versions/aa480032(v=msdn.10)), Jack Greenfield, Microsoft, 2004 ("profitable levels of reuse are unlikely to be reached by chance").

**Gap.** Infra builds only what the current ticket uses, so nothing invests systematically in reusable assets across tickets. A larger asset reaches the operator only as a proposal infra logs. See [Where the flow falls short](#where-the-flow-falls-short).

### A10. Run independent specialist reviewers until a pass changes nothing

*Satisfies: P6, P13, P33*

**What happens.** Each phase runs its own panel of single-charter sub-agent reviewers, such as security, taint, reliability, architecture, contracts, intent, tests and accessibility: 3 in RED, 10 in planning and in GREEN, and 13 in integration-slice. A reviewer sees only the ticket, its charter and the work, never the plan or the working agent's reasoning. The charters require thoroughness on what matters, no nits, and lean scope. The working agent fixes or dismisses every finding and records each in the step report. Review passes repeat until a pass's fixes change nothing. A later pass reruns only the affected reviewers, or all of them when the scope or slices change, and a reviewer whose area the change cannot touch is skipped and logged.

**Why.** Narrow specialists find deeper defects than a generalist. Hiding the working agent's reasoning keeps reviewers judging the work rather than the story told about it, and it limits communication between the reviewers and the working agent, which prevents them negotiating or colluding. Repeating until a clean pass catches defects the fixes introduce, and the anti-nit charters keep reviewers from causing over-engineering.

### A11. Keep each agent's context fresh

*Satisfies: P1, P11*

**What happens.** Every loop starts its work turn in a cleared session. Long work is broken into legs that resume from structured progress files rather than from accumulated conversation.

**Current practice.** In review loops, one agent is both the decision maker and the fixer, and the engine checkpoints and compacts its context every 3 review passes, resuming the next leg from the progress and notes files. This cadence is a practical compromise between cost, speed and quality that has been found to work well. It is not part of principle P11. It may be replaced by a better way of keeping context fresh, and any replacement, or any change to the cadence, is judged under P22. Under P1, the cadence holds only while quality holds.

**Why.** Stale attempts, dead ends and superseded detail degrade an agent's reasoning and the accuracy of its output. Clearing sessions and resuming from written state keeps each leg working from what matters.

### A12. Leave a true record of every run

*Satisfies: P14*

**What happens.** Each phase gate commits and pushes only that phase's own changes, labelled with the phase (`RED: <slice>`, `GREEN: <slice>`, `refactor: <slice>`, `integration`, `approve`), and leaves the operator's uncommitted work out. Every step writes a structured report of the decisions it weighed, the review findings and what it did with each, and its test evidence. The engine keeps an append-only, owner-only audit log of what the agents and operators did, writing each entry only when that outcome happened, and finalize publishes it with the pull request.

**Why.** Confidence in autonomous output rests on being able to see that the flow was followed. The phase commits show the tests existed, and failed, before the implementation. The audit log gives immediate accountability, and it is the raw data for finding patterns across runs.

**Compromise.** P27 requires the record to be produced by a control plane the agents cannot write to. Today the engine writes the audit log, but the agents run as the same user on the same machine, so nothing prevents an agent from writing to it. Building a control plane that keeps the record out of the agents' reach takes a lot of effort, so for practical reasons the flow does not yet follow P27 strictly. It will get there iteratively.

**Gap.** P14 requires the record to be tamper-evident. Today's log is append-only and readable only by its owner, but nothing makes a later edit detectable, and it does not record the versions that ran or the starting state. See [Where the flow falls short](#where-the-flow-falls-short).

### A13. Review at points of commitment, through the agent

*Satisfies: P5, P9, P14, P23*

**What happens.** Operator approval is concentrated at four gates, each placed before an expensive commitment: `groom-approve`, `plan-approve`, `impl-approve` and `finalize`. Every other gate is `auto`. Each human gate presents a summary written for a decision rather than the raw files: each acceptance criterion traced to its slice and test, flagged RED test changes, the decisions, the test evidence, and the **Needs your call** items with recommendations. The agent stays in the session, so the operator can ask it targeted questions about the artifacts, direct fixes (test first at `impl-approve`), or send the flow back for rework (`redo`, `back-to-red`). **The checklists.** The operator judges the quality of each phase's artifacts through a review checklist: the questions to put to the agent. The intent is that each human gate carries one. Its items are the quality questions themselves, and together they cover both halves of P1's definition of quality, how the code operates and how maintainable it is. The plan checklist asks, for example:

- Which acceptance criteria drive the complexity, and should any be simplified or dropped?
- Is the plan too complicated for what it needs to achieve?
- Does the plan overspecify anything that would cause churn when the implementation makes a justified change?
- Are there tensions between the ticket and the plan that would make the reviewers and the implementer argue?

The implementation checklist asks, for example:

- What are the security vectors, and does any need further investigation?
- Is the implementation too complicated for what it needs to achieve?
- Are the new and changed modules' interfaces clean, so that the implementation could change without the callers or tests changing?
- Does the implementation meet all the repository's standards, and has it introduced anything that should become one?
- Is the implementation completely tested?

The operator works through each item with the agent, and has it fix what the answer shows is wrong or sends the flow back for rework. The audit trail records when each item was started and completed.

**Why.** Gates placed just before expensive commitments spend human attention where judgment matters most, and stop a flawed ticket or plan from wasting build cycles. Asking the agent is faster and more accurate than reading large artifacts by hand, but only if the right questions are asked. The checklist makes them the same at every review, whoever the operator is and however busy they are, so the quality of a review does not depend on what one operator happens to remember to check. Its timestamps also make a rushed review visible in the record.

**Gap.** Today the checklists are attached to the `auto` steps and to `finalize`, not to `groom-approve`, `plan-approve` or `impl-approve`. See [Where the flow falls short](#where-the-flow-falls-short).

### A14. Prove the whole system at the end

*Satisfies: P12, P14, P16, P23*

**What `feature-dev-v3` does.** Each slice phase runs a targeted set of tests for speed. The full suite, end-to-end tests included, runs at integration-slice and again at finalize. Finalize brings the pull request up to date with its base: it integrates the changes from tickets that merged first, reconciles conflicts, commits and pushes. It then waits for CI on the latest push, updates the pull request's description, and publishes the run's audit report, checking that it matches the local one. It never merges.

**What the overall process does.** For production systems, the pull request is then reviewed by a second human operator, assisted by AI and by the run's audit report, checklists and reviewers, before it is merged. That review is not part of `feature-dev-v3`. It is a step of the overall delivery process, and the expectation is that a separate PR-review flow runs it. That flow takes the pull request and its published audit report as input, and helps the reviewing operator judge whether the flow was followed faithfully and whether the output is of production quality. It does this the way `feature-dev-v3`'s human gates do: through review checklists of the questions to put to the agent, specialist reviewers, and an agent the operator can question, have fix things, or use to send the work back.

**Practical approach.** To reduce the back and forth between the reviewing operator and the operator who ran the flow, the PR-review flow does not only leave review comments. It makes the changes the review calls for and submits them as its own pull request into the reviewed pull request's branch. The author can then accept the fixes by merging that pull request rather than reworking each comment by hand, which eases the final approval. This is a practical approach, not a principle, and it serves P23: the review's fixes are made by an agent instead of waiting on a human round trip, and because they arrive as a pull request into the branch, they are reviewed, recorded and merged through the same standardized, auditable process as the rest of the work. A better way of meeting P23 may replace it.

**Gap.** No PR-review flow exists yet. See [Where the flow falls short](#where-the-flow-falls-short).

**Gap.** Finalize writes the audit report into a delimited section of the pull request's description and reads it back to confirm the write, which makes the report available to a merge check. But no deterministic check evaluates it: no merge-required status reads the report to confirm that finalize, or any other step, actually ran. See [Where the flow falls short](#where-the-flow-falls-short).

**Why.** Slices that each pass do not prove they work together or that they left unrelated code unbroken. CI on the latest push, after syncing with the base, closes the gap between a local run and what will be merged. Finalize is a human gate because several tickets can be in flight at once. Most of the time, finalize merges in the changes from the tickets that merged first and reconciles the conflicts. Occasionally another change has altered a pull request's underlying assumptions so much that the pull request must be abandoned, and only a human can decide that. A second operator brings an independent judgment, free of the first operator's familiarity with the run.

### A15. Treat output deficiencies as system improvements

*Satisfies: P17*

**What happens.** When an operator finds a defect or gap in a run's output, they fix it for the current pull request and trace why the flow did not catch it, feeding that cause back into the system's rules, checks or charters. Where the defect is one a gate review should have caught, the question that would have caught it is added to that gate's checklist.

**Why.** Trust in the factory is inferred from its verification. Any defect that escapes shows that a check or a specification is incomplete. Fixing the artifact solves one ticket. Fixing the system prevents that class of failure in every later run.

### A16. Tune the system across four layers

*Satisfies: P18, P33*

**What happens.** Operators apply each system fix at the layer where it prevents recurrence most widely:

- **Organization context and infrastructure:** the shared standards and tooling every repository inherits.
- **Repository context and infrastructure:** the repository's own standards, tests, checks and adapters.
- **The flow and its personas:** steps, loops, prompts, reviewer charters and gate checklists. The checklists are tuned here like any other part of the flow: a quality question that turns out to be missing is added, and one that never finds anything is reconsidered.
- **Agent-terminal infrastructure:** the engine and application that run the flows.

**Why.** A defect fixed at a narrower layer than it belongs to comes back. Mapping each issue to its layer means an organization gap is fixed once for every repository, a repository gap once for every ticket, and a flow gap once for every run.

### A17. Improve repository context on every run

*Satisfies: P3, P11, P18, P19*

**What happens.** The intent is that the operator's checklist at `impl-approve` asks for improvements to the repository's context, such as a convention or pattern the work introduced that should become a standard. A small update goes into the same pull request. A larger change becomes its own ticket.

**Why.** Every run tests how clearly the repository communicates its expectations to agents, and a struggling agent points to where it does not (P11). Capturing the lesson while it is fresh keeps strengthening the repository's guidance. Splitting large changes into their own tickets keeps each pull request cohesive and reviewable.

**Gap.** Today the item asking whether the work introduced anything that should become a repository standard sits in the implementation steps' checklist, not in one attached to `impl-approve`. See [Where the flow falls short](#where-the-flow-falls-short).

### A18. Use the run record to choose runs for analysis

*Satisfies: P11, P14, P20*

**What happens.** Operators look in the audit report and the run's artifacts for signs of friction, such as high review-pass counts, RED test changes, frequent operator interventions or rework, to decide which runs merit a deep post-mortem.

**Why.** Analyzing every run exhaustively has diminishing returns. Friction signals from the record focus improvement effort on the runs where the flow, or an agent's context, actually struggled.

### A19. Develop system improvements as agent tickets

*Satisfies: P21*

**What happens.** Each system improvement identified is written up as a standalone ticket with a clear intent, and agents carry it out through the standard reviewed workflow rather than editing the system ad hoc.

**Why.** Prompts, charters and harness rules are the factory's production code. Running changes to them through tickets keeps each change atomic, reviewed and isolated, so its effect can be measured cleanly.

### A20. Judge system changes empirically

*Satisfies: P1, P22*

**What happens.** Today, a change to a prompt, charter, loop or standard is judged from production runs. Operators run many features through the changed system and look for patterns, taking extra steps after each change to confirm that a quality change improved quality, and that a speed or cost change did not regress it. The intended practice is to benchmark each change on known inputs before it reaches production: re-running captured flow spans ([#180](https://github.com/dylanb/agent-terminal/issues/180)), scoring the implementation steps against hidden acceptance tests ([#182](https://github.com/dylanb/agent-terminal/issues/182)), and comparing flows across models and harness versions ([#178](https://github.com/dylanb/agent-terminal/issues/178)).

**Why.** Intuition about a prompt or process change is unreliable in a non-deterministic system: a change that fixes one ticket can quietly make ten others worse. Only evidence across many runs, and ideally across repeatable benchmarks, shows the system actually improved.

**Gap.** The benchmarking is not built yet. See [Where the flow falls short](#where-the-flow-falls-short).

## Where the flow falls short

Places where what is built does not yet meet a principle above.

- **P6 / A3: the planner only recommends the simpler option.** `plan-goal-loop`'s prompts tell the planner never to apply a complexity driver's alternative or a scope escalation ("Do not cut a scope escalation yourself"), so the more complex design stays in the plan and the simpler option is only a recommendation. The principle requires the planner to adopt the simplest implementation the approved scope allows and present that choice at `plan-approve`.
- **P4, P5 and P6 / A3: the spec says an undecided item stops the step.** [Spec §28.8](../spec/28-the-full-tdd-development-process-a-chain-of-loops.md) item 1 says a step stops for a human while any complexity item is undecided, even at an `auto` gate. The prompts already log the item and carry on. The spec needs a changelog entry to match the principle.
- **P14 / A12: the audit log is not tamper-evident.** It is append-only and readable only by its owner, but nothing, such as a hash chain or a signature, makes a later edit to it detectable.
- **P14 and P22 / A12: the audit log omits the versions that ran and the starting state.** Its header records the flow name, the repository and the start time, and its events record the hosted agent and the priced model ids. It does not record the app version, the versions of the flow, loops, prompts and charters that ran, or the commit the run started from.
- **P5, P14 and P19 / A13 and A17: the review checklists are not attached to the human gates.** `flow.yaml` attaches checklists to the `auto` steps (`plan`, and `infra` through `integration-slice`) and to `finalize`, but not to `groom-approve`, `plan-approve` or `impl-approve`. As a result, the prompt to codify new repository standards sits in the implementation steps' checklist instead of on `impl-approve`.
- **P8 and P13 / A6: RED is accepted without an independent check when a repository provides no red check command.** The engine accepts the agent's own result and records it as unchecked, rather than requiring the repository's context to provide the check.
- **P16 / A14: there is no flow for the second human's review.** Production pull requests need a review by a second operator, assisted by AI, and the expectation is a separate PR-review flow that runs it, using the published audit report, review checklists and specialist reviewers. None of the bundled flows does this today, so the second human's review has no structured support.
- **P13, P14 and P16 / A14: no deterministic check evaluates the published audit report before merge.** Finalize publishes the report to the pull request and confirms the write, but nothing reads it to confirm the flow was followed: that every required step and human gate appears in order with its outcome, that finalize completed, and that the report is intact. A pull request can merge whether or not finalize, or any other step, actually ran.
- **P27 / A12: the record is not produced out of the agents' reach.** The engine writes the audit log, but the agents run as the same user on the same machine and could write to it. Building a control plane that isolates the record takes a lot of effort, so this is being approached iteratively.
- **P12 / A9: nothing invests systematically in reusable assets across tickets.** Infra builds only what the current ticket uses. Standard topologies, frameworks and components that would narrow the agents' solution space reach the operator only as proposals infra logs.
- **P14 and P32: the software is not judged against hidden acceptance scenarios.** Every check in a run is visible to the agents doing the work: RED's tests are in the repository, and the reviewers and the red check grade against them. Nothing holds back scenarios derived from the ticket's intent and runs them against the result through a separate verifier, so an implementation that overfits to the visible tests can pass. The benchmarking work on hidden acceptance tests ([#182](https://github.com/dylanb/agent-terminal/issues/182)) applies the idea to evaluating the factory, not to gating individual runs.
- **P31: the factory's constraint is not stated or managed.** Nothing identifies the constraint, communicates it to the team, or bounds the number of runs in flight to keep it visible.
- **P26: drift is not cleaned up continuously, and defect classes are not swept.** No recurring agent process pays down drift in the product's code, and an escaped defect is fixed in the system (P17) without the product being swept for other instances of it.
- **P28: flows exist for only some kinds of job.** `feature-dev-v3` covers full features, `simple-dev-v1` simple features, and `plan-only` and `repo-setup` their own jobs. There is no flow for fixing a small bug, handling a support ticket, or reviewing a pull request before production.
- **P29: production signals do not feed back into the factory.** Nothing connects production observability, incidents or outages to the factory's analysis.
- **P14 and P30: delivery outcomes are not measured.** The run record holds a cost meter per iteration, but nothing measures lead time, deployment frequency, change failure rate, recovery time or rework rate from ticket to production.
- **E2: third-party components are not vetted by the factory.** Infra logs a new dependency for the operator instead of adding it, but no check vets a component when any step introduces it, monitors it for known vulnerabilities, or records its provenance.
- **P14 and P22 / A20: benchmarking is not built yet.** Until [#178](https://github.com/dylanb/agent-terminal/issues/178), [#180](https://github.com/dylanb/agent-terminal/issues/180) and [#182](https://github.com/dylanb/agent-terminal/issues/182) are done, changes to the system are judged from production runs.
