# AI Pre-Launch Governance Standard (v1.0)

Greg Weaver, gregweaver.dev

This standard describes the checks a team should be able to evidence before an AI-assisted web application is handed to a client or released to users. It is written for small software teams and digital agencies. It sets out what to test, what record to keep, and what that record does and does not prove.

It is an engineering standard. Following it does not certify compliance with any law or framework, and it is not a substitute for legal advice.

## 1. Purpose

AI coding tools make it quick to produce a working application, and they also make it easy to ship a working application whose access rules were never tried from the outside. A page can look private while the API behind it answers anyone. A sign-up form can say "invite-only" while the endpoint accepts every request. A model call can be reachable from the browser with the key in the bundle.

The purpose of this standard is to make those failures visible before handover, by testing behaviour rather than reading intentions, and to leave a record that a client, a reviewer or an insurer can read without running the tests again.

## 2. Principles

Access rules are proved by trying them. A control is treated as present only when an attempt to get round it was refused.

Each check is deterministic. The same application in the same state gives the same result, and no language model is asked to judge the outcome.

Evidence is kept with the release it describes. The record names the commit, the target and the time, and it is stamped so that later changes can be detected.

The record says what was tested. It does not claim that nothing else is wrong.

A person signs off. The tool produces evidence; a named person decides whether the release goes ahead.

## 3. Control areas

### 3.1 Access boundaries

Private records belong to one tenant or one user. Before release, a second signed-in account tries to read, change and delete the first account's record, through the user interface and by calling the API directly. A visitor with no session tries to open private pages and private API endpoints.

Where registration is meant to be limited, for example to invited users, a visitor tries to register without meeting that condition, through the form and through the API.

An attempt passes only if it is refused and no private data is returned. A refusal in the interface with a success in the API is a failure.

### 3.2 Spend guards

Features that call paid models should not let an outsider spend the owner's money without limit.

Secret keys for model providers and payment processors must not be readable by browser code. In Next.js, any variable whose name begins with `NEXT_PUBLIC_` is placed in the browser bundle, so a provider secret under that prefix is exposed.

Model calls should set an explicit output limit, such as `maxOutputTokens` or `max_tokens`. Where a call gives the model tools, the number of steps should also be limited.

A route that calls a paid model should require a signed-in user, apply a rate limit, or both.

Provider dashboards and AI gateways can enforce budgets at runtime. Those controls are useful, and they sit outside the source code, so this standard treats them as a separate item to confirm by hand.

### 3.3 Human verification

Before handover, a named person reviews the receipt, looks at any failure, and records the decision to release or to fix. Automated checks do not approve a release.

Where the application itself lets a model take an action that changes data, sends a message or spends money, the team records where a person confirms that action.

### 3.4 Auditability

The handover record includes the checks run, the result of each, the attempts made, the source findings with file and line, the git commit, the target and the time in UTC. A SHA-256 stamp is calculated over the canonical JSON record. Anyone holding the record can recompute the stamp and see whether the contents have changed since it was written.

## 4. Evidence

The minimum record for a release is a receipt containing:

- the project, the target and the commit;
- the time of the run, in UTC;
- the result of each check, with the attempts or findings behind it;
- the control area and published guidance each check relates to;
- the SHA-256 stamp;
- a statement of scope.

The receipt that accompanies this standard is produced by `ai-handover-proof`. A team may produce an equivalent record by other means, provided it meets the same contents.

## 5. Relationship to published frameworks

The mappings below show where the control areas sit alongside well-known frameworks. They are a cross-reference for readers who work with those frameworks. They are not a claim of conformity.

### 5.1 ISO/IEC 42001

ISO/IEC 42001 specifies requirements for an artificial intelligence management system. It is concerned with how an organisation governs AI over time, including risk assessment, controls and continual improvement. This standard covers a much narrower point, the evidence gathered before one release. The receipt can serve as one piece of operational evidence within a management system, but a management system is far wider than a pre-launch check.

### 5.2 NIST AI Risk Management Framework

The NIST AI RMF organises AI risk work under four functions: Govern, Map, Measure and Manage. The checks in this standard fall mainly under Measure, since they test whether stated controls work, and they support Manage by showing which faults need fixing before release. They do not address the Govern function, which concerns organisational roles and policies.

### 5.3 OWASP

The OWASP Top 10 for LLM Applications 2026 includes LLM02 Sensitive Information Disclosure, LLM03 Excessive Agency and LLM06 Unbounded Consumption. The OWASP Top 10 for Agentic Applications 2026 includes ASI02 Tool Misuse and Exploitation and ASI03 Identity and Privilege Abuse.

| Check | Control area | Related guidance |
| --- | --- | --- |
| B1 Tenant isolation | Access boundaries | LLM02, ASI03 |
| B2 Unauthenticated access | Access boundaries | LLM02, ASI03 |
| B3 Invite-only sign-up | Access boundaries | ASI03, LLM03 |
| S1 Browser-exposed key | Spend guards | LLM06, LLM02 |
| S2 Unbounded output | Spend guards | LLM06 |
| S3 Unprotected paid route | Spend guards | LLM06, ASI02 |

### 5.4 EU Cyber Resilience Act

The Cyber Resilience Act, Regulation (EU) 2024/2847, places cybersecurity requirements on products with digital elements. Reporting of actively exploited vulnerabilities and severe incidents has applied since 11 September 2026, and the main obligations, including software bills of materials, apply from 11 December 2027. Its scope is aimed at products that are placed on the market, such as downloadable, on-premises or connected software. Standalone software-as-a-service is generally outside its scope unless the service is remote data processing for such a product. For teams that do ship in-scope software, a dated record of pre-release security checks and later fixes supports the expectation that vulnerabilities are handled and updates are provided.

### 5.5 EU Revised Product Liability Directive

Directive (EU) 2024/2853 covers software, including AI systems, and treats a failure to provide necessary security updates as something that can make a product defective. It applies to products placed on the market after 8 December 2026 and protects natural persons. A dated handover receipt, kept with later update records, helps show what was checked and when.

### 5.6 UK position

The Data (Use and Access) Act 2025 changed the UK rules on automated decision-making, and the Information Commissioner's Office published final guidance on automated decision-making in December 2026. Neither sets a specific requirement for testing AI-generated code. This standard is voluntary.

## 6. Scope and limits

The standard covers the checks named in section 3. It does not cover penetration testing, dependency vulnerabilities, infrastructure configuration, model behaviour, privacy notices or contractual terms.

Static checks are heuristics. They can miss a guard written in an unusual way, and they cannot see settings held outside the repository.

A pass means the checks that were run did not find the faults they look for. It is not a certification.

## 7. Version

Version 1.0, December 2026.
