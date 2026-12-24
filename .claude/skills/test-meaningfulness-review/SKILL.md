---
name: test-meaningfulness-review
description: "Review test code, test plans, or pre-submit implementation plans for test meaningfulness. Evaluate whether tests provide real value as living documentation, prevent bugs, and deliver trustworthy failure signals. Can be used post-facto on existing test files, or pre-submit on test plans/implementation plans to catch meaningless tests before they're written. Trigger on: 'review this test', 'is this test meaningful', 'test quality review', 'audit test plan', 'evaluate test coverage quality', 'pre-submit test plan review', 'plan review before submit'. Covers FIRST principles, test target significance, edge case adequacy, signal reliability, and flags coverage-padding tests. Also checks project test conventions via mcp_conventions_read-convention."
argument-hint: "test plan or test code to review. Describe what the test/plan is testing and how."
context: fork
background: true
---

# Test Meaningfulness Review

Review test code or test plans against the core purpose of testing. A meaningful test is one that earns its place by providing irreplaceable value. Every test must justify its existence — if removing it changes nothing about your confidence in the codebase, it shouldn't exist.

## Core Philosophy

Tests serve four fundamental purposes. A meaningful test must satisfy at least one purpose *that nothing else already satisfies*:

1. **Living Documentation** — Tests are the only always-up-to-date specification. Natural language is ambiguous; code is deterministic. "A user can sign up" is vague. "A user can sign up with alphanumeric ID, 3-20 chars" is concrete. Tests fail CI → tests must stay current.
2. **Guard Against Wrong Code in Production** — Tests are the gate. If they pass, the code is safe to ship. If they fail, shipping is blocked.
3. **Guarantee Logic Invariance During Refactoring** — Tests lock behavioral contracts. Refactor freely, but behavior stays the same. Without tests, refactoring is gambling.
4. **Reliable Bug Signal** — Test failure = bug exists. Test success + good coverage = confidence no bug. Flaky or low-coverage tests destroy this signal.

## Two Modes

This skill works in two modes depending on when you use it.

### Mode A: Post-Facto Review (Existing Test Code)
The default mode. Review test files that already exist in the codebase. Use this when:
- You're asked to review an existing test file's quality
- A PR includes test changes that need a meaningfulness check
- You're auditing test suite quality

### Mode B: Pre-Submit Plan Review (Before Writing Tests)
Review a *test plan* or *implementation plan's test section* **before** the tests are written. Use this when:

**When to trigger**: A plan (implementation plan, test plan, PR description with test strategy) has been drafted and is about to be submitted to the user for approval.

**What to look for in plan review**:
- Does the plan say *what* to test but not *why*? → Flag missing rationale (which core purpose does each test serve?)
- Does the plan propose testing things that are already tested by frameworks/libraries? → Flag as waste
- Does the plan miss obvious edge cases? → Flag as gaps
- Are the proposed tests meaningful enough to justify their run time and maintenance cost? → Flag low-ROI tests
- Would merging the PR without these proposed tests change confidence levels? → If no, the plan is suspect

**Goal**: Catch meaningless or wasteful tests *before* they consume engineering time to write, review, and maintain.

---

## Review Checklist

Run through each section systematically. Flag items with ✅ (pass), ⚠️ (weak), or ❌ (fail).

---

### Section 1: FIRST Principles

A test that fails FIRST is a test that won't be run, trusted, or maintained.

#### Fast
- ⚡ Does the test run in under a few seconds? (For unit tests: < 100ms. For integration: < 1s. For E2E: < 10s.)
- ⚡ Are there unnecessary I/O, network calls, or heavy setup that could be mocked?
- ⚡ Would a developer run this test locally *before* committing, or only in CI because it's too slow?

**Fail indicator**: `pnpm test` takes so long that developers skip running it locally.

#### Independent
- 🔗 Can this test run alone without any other test running first?
- 🔗 Does this test clean up after itself (or use isolated fixtures)?
- 🔗 If this test fails, does it only implicate *its own* logic, not some shared state set up by another test?

**Fail indicator**: Running a single test file passes, but running the whole suite fails — or vice versa.

#### Repeatable
- 🔄 Does this test produce the same result on every run, in every environment?
- 🔄 Are there time-dependent values (`Date.now()`, random numbers) that are controlled?
- 🔄 Are external services stubbed or mocked?

**Fail indicator**: `pnpm test` → ✅ then `pnpm test` again → ❌ without any code change.

#### Self-Validating
- ✅ Does the test have clear assertions with expected values, or does it require human inspection?
- ✅ Are there `console.log` assertions or "look at this output" patterns?
- ✅ Can CI determine pass/fail without a human reading logs?

**Fail indicator**: You have to read the test output and manually verify correctness.

#### Timely
- ⏰ Was the test written alongside or before the implementation (not retrofitted months later)?
- ⏰ Does the test reference the current API surface, not stale internal details?
- ⏰ Could this test have caught the bug it guards against *when that bug was introduced*?

**Fail indicator**: Test references implementation details that no longer exist, or tests behavior that was never the actual requirement.

---

### Section 2: Target Significance — Is This Worth Testing?

Not everything needs a test. Assess whether the test target justifies its existence.

#### ✅ Meaningful Targets (Test These)

**Business Logic**
- Rules that directly affect user-visible behavior or business outcomes
- Example: "User can roll characters" — involves random generation, constraints, validation
- Example: "User can sign up" — involves validation rules, duplicate checks, side effects

**Exceptional / Error Paths**
- What happens when the API is unreachable? → Proper error message, not a crash
- What happens with `getUser(null)`? → 400/404, not returning random data
- What happens when storage is full? → Graceful degradation, not silent data loss

**Implementation Corner Cases**
- Payment is requested only once (idempotency)
- Concurrent state mutations produce correct results
- Off-by-one errors in loops and boundaries

#### ❌ Not Worth Testing (Remove or Don't Write)

**Already Tested Elsewhere**
- Language/framework guarantees: Kotlin's null-safety, TypeScript's type checker
- Library guarantees: Lombok getters, Zod schema parsing (unless you're testing *your* schema customization)
- Platform guarantees: `Array.push` appends to array

**No Logic**
- Pure getters/setters that just return a field
- DTOs with no methods or computed properties
- Passthrough functions that delegate without transformation

**Tautological Tests**
- Tests that mock everything and assert the mock was called — testing the mock, not the logic
- `expect(add(1,1)).toBe(2)` where `add` is `return a + b` with no validation, no overflow check, no edge cases

**Coverage Padding** 🚩
- Tests written solely to increase coverage percentage, not to verify behavior
- `expect(new Foo()).toBeInstanceOf(Foo)` — testing that a constructor creates an instance of itself proves nothing; if it didn't, JS/TS would throw at the `new` keyword
- `expect(foo.getName()).toBe("bar")` where `getName` is `return this.name` with zero transformation logic — testing a field accessor
- `expect(new Bar().baz).toBeNull()` where `baz` is an uninitialized property — testing that undefined defaults to undefined
- If the test's **only observable effect** is that the coverage number went up, it has negative value (adds maintenance cost without providing documentation, bug prevention, or reliable signals)

---

### Section 3: Edge Case Adequacy

For each test target identified as meaningful, verify edge cases are covered.

#### Null / Undefined / Empty
- [ ] Does the function handle `null`, `undefined`, `""`, `[]`, `{}` gracefully?
- [ ] Are ambiguous inputs explicitly defined in tests? ("Is empty string valid for name?" → test documents this decision)

#### Boundary Values
- [ ] Zero, one, maximum — the classic trinity
- [ ] Negative numbers where only positive is expected
- [ ] Very long strings (overflow, truncation)
- [ ] Maximum array length, empty array

#### Type Confusion
- [ ] String where number expected, number where string expected
- [ ] Object where primitive expected
- [ ] `NaN`, `Infinity` for numeric fields

#### Concurrency / Ordering
- [ ] Does idempotency hold? (Same input → same result, no side effects duplicated)
- [ ] Race conditions in state mutations (if applicable)

---

### Section 4: Signal Reliability — Can You Trust This Test?

A test that can pass when bugs exist, or fail when the code is correct, has negative value.

#### False Negatives (Test passes but bug exists)
- [ ] Are assertions specific enough? (`expect(result).toBeDefined()` is weak; `expect(result).toBe(expectedValue)` is stronfwg)
- [ ] Are edge cases covered, or only the happy path?
- [ ] Is the mock setup realistic? Over-mocked tests pass regardless of real behavior changes.

#### False Positives (Test fails but code is correct)
- [ ] Does the test depend on implementation details that may change during refactoring?
- [ ] Are there hardcoded timestamps, IDs, or environment-specific values?
- [ ] Is the test order-dependent? (See: Independent in FIRST)

#### Coverage vs. Confidence Gap
- [ ] If code coverage is >80% but tests only cover happy paths, real confidence may be <50%
- [ ] Identify untested error paths: what % of branches throw/return errors vs. the happy path?
- [ ] Are `catch` blocks tested, or only `try` blocks?

---

## Output Format

For each test file or test plan reviewed, produce a structured report:

```markdown
# Test Meaningfulness Report: [file or description]

## Summary
- **Overall Verdict**: ✅ Meaningful / ⚠️ Partially Meaningful / ❌ Not Meaningful
- **Quick Wins**: [2-3 most impactful improvements]
- **Tests to Remove**: [list of tests that don't justify their existence]
- **Tests to Add**: [gaps that would significantly increase confidence]

## FIRST Scorecard
| Principle | Status | Notes |
|-----------|--------|-------|
| Fast      | ✅/⚠️/❌ | ... |
| Independent | ✅/⚠️/❌ | ... |
| Repeatable | ✅/⚠️/❌ | ... |
| Self-Validating | ✅/⚠️/❌ | ... |
| Timely    | ✅/⚠️/❌ | ... |

## Per-Test Analysis
### `[test name]`
- **Purpose**: Which of the 4 core purposes does this serve?
- **Target Significance**: Meaningful / Already tested elsewhere / No logic / Tautological
- **Edge Cases Covered**: [list or "none"]
- **Signal Quality**: Strong / Weak / Misleading
- **Recommendation**: Keep / Improve / Remove / Replace

## Edge Case Gaps
[Missing edge cases that should be tested for meaningful targets]

## Signal Reliability Issues
[Tests whose failure signal is unreliable — false positives or false negatives]
```

## Procedure

0. **Check project conventions** — Use `mcp_conventions_read-convention` with query `"tests"` to find established testing conventions, patterns, style guidelines, and test-specific configs. If the project has a test rules doc (`docs/rule/tests.md` or similar), read it. Align the review with what the project already expects — a test that violates project conventions is meaningless regardless of its content.
1. **Identify scope** — Determine what is being reviewed: a single test file, a test plan document, or a feature's entire test suite.
2. **Determine mode** — Is this a Mode A (post-facto code review) or Mode B (pre-submit plan review)? Adjust checklist emphasis accordingly.
   - Mode A: Full FIRST evaluation, edge case gap analysis, signal reliability check
   - Mode B: Target significance first (are they planning to test the right things?), then edge case gaps in the plan. FIRST is mostly forward-looking ("will these planned tests be fast? independent?")
3. **Map test targets** — For each test, identify *what* it's testing and *why*. Map to the 4 core purposes.
4. **Evaluate FIRST** — Run through the FIRST checklist for each test or the suite as a whole.
5. **Assess target significance** — Is each test target worth testing? Flag tautological, redundant, or no-logic tests.
6. **Check edge cases** — For meaningful targets, verify boundary/null/error cases are covered.
7. **Gauge signal reliability** — Can you trust this test's pass/fail signal? Look for over-mocking, weak assertions, implementation coupling.
8. **Produce report** — Use the output format above. Prioritize actionable recommendations.
9. **Highlight quick wins** — The fastest improvements that would increase test meaningfulness the most.

---

## Calling as a Subagent (Fork)

When invoking this skill from a subagent (fork context), the caller **must** provide a well-structured `argumentHint` (description) so the subagent can produce a useful review. Use this template:

### Description Prompt Template

```markdown
Review the test plan below for meaningfulness (pre-submit review, Mode B).
Evaluate whether each proposed test is worth writing, whether edge cases are covered,
and whether the plan would provide reliable bug signals.

Context: [What feature/change is being tested? What's the implementation approach?]
Test Plan:
[Paste the test plan or implementation plan's test section here]
```

### Context Requirements

The description **must** include:

| Field | Required | Why |
|-------|----------|-----|
| Feature/change being tested | ✅ | So the reviewer can assess business logic significance |
| Implementation approach | ✅ | So the reviewer can spot implementation-coupling or over-mocking risks |
| The test plan itself | ✅ | The object of review |
| Existing test patterns (optional) | ⚠️ | Helps assess if plan is consistent with current test strategy |
| Language/framework being used | ⚠️ | Helps assess what's already tested by the framework |

### What the Subagent Returns

The subagent returns a structured markdown report (see Mode B Output Format above).
- **Do NOT** return the full report inline — it's too verbose.
- **Do** include the Overall Verdict, Quick Wins, and any blocking issues in the summary.
- Reference the full report (subagent will save it to a session file or return it as a string).

### Integration into Pre-Submit Workflow

```
1. Implementation plan is drafted (by main agent or other subagent)
2. Main agent calls this skill as a subagent with the plan's test section
3. Subagent returns verdict + quick wins + blocking issues
4. If ❌ or major ⚠️: Plan needs revision before submitting to user
5. If ✅ or minor ⚠️: Plan is ready for user submission
```

### Output Format — Mode B (Pre-Submit Plan Review)

When reviewing a test plan (not existing test code), use this abbreviated format:

```markdown
# Test Plan Meaningfulness Review

## Verdict
- **Overall**: ✅ Sound / ⚠️ Needs Work / ❌ Revise Before Submitting
- **Risk Level**: Low / Medium / High (meaningless tests would be written)

## Proposed Tests Analysis
| Proposed Test | Target Significance | Edge Cases in Plan | Signal Potential | Verdict |
|--------------|-------------------|-------------------|-----------------|---------|
| [test name] | ✅/⚠️/❌ | ✅/⚠️/❌ | High/Med/Low | Keep/Improve/Drop |

## Red Flags
- [Tests proposed for things already tested by frameworks]
- [Tests that would be tautological or over-mocked]
- [Meaningful targets that are missing from the plan]

## Edge Case Gaps in Plan
- [Edge cases not mentioned that should be explicitly called out]

## Quick Wins
1. [Actionable change with highest impact]
2. [Actionable change with second highest impact]

## Recommendation
- ✅ **Submit as-is**: Plan is sound, tests will be meaningful
- ⚠️ **Fix before submit**: Address the issues above, then resubmit
- ❌ **Major rework needed**: Too many meaningless tests proposed; rethink strategy
```
