# Phase 2 (As-Built) — Node Documentation
## AI Customer Email Classifier & Task Generator (n8n)

This document supersedes the original `Phase2_Node_Documentation.md` draft. It is a node-by-node reference for the **workflow exactly as implemented** in `workflow/AI Customer Email Classifier.json`. Several things changed between the original design and the final build — those changes are called out explicitly so this can double as an honest technical appendix (not just a description of the "ideal" version).

---

## 0. What Changed vs. the Original Phase 2 Draft

| # | Area | Original Draft Design | As-Built Behavior | Why It Matters |
|---|---|---|---|---|
| 1 | Gmail Trigger filter | Poll every 2–5 min; filter by label/query (e.g. `customer-emails`) | Polls **every minute**; filters only by `readStatus: unread` | Every unread email in the inbox is processed, not just customer mail — see Section 15 (Known Gaps) |
| 2 | Email body source | `textPlain ?? snippet` (full plain-text body, falling back to snippet) | **`snippet` only** | Groq only ever sees Gmail's ~100–200 character preview, not the full email — this can meaningfully hurt classification quality on longer emails |
| 3 | Field naming | `messageId` (camelCase) | **`message_Id`** (capital "I") | Cosmetic, but must be consistent across every downstream expression — documented per node below |
| 4 | Duplicate handling | IF checks `$input.all().length > 0`; True branch ends the workflow silently (optionally via a `NoOp`) | IF checks `{{ $json.message_id }} exists`; True branch → `NoOp` ("Duplicate Found") → **`Stop and Error`** node | Duplicates now terminate the execution as a **failed/red execution** in n8n, not a clean no-op. Flagged as a recommended fix in Section 15. |
| 5 | Execution logging | `Append Execution Log` writes `timestamp`, `message_id`, `status`, `duration_ms`, `notes` | `Append row in sheet` (renamed) **only maps `timestamp`** — the other columns exist in the sheet schema but are not populated | The audit trail is incomplete: you can't currently tell success vs. failure, or measure latency, from this row alone |
| 6 | Post-classification flow | Sequential: `Append Main Log → Send Team Notification → Append Execution Log` | **Parallel fan-out**: `Append Main Log` triggers `Send Team Notification` **and** `Append row in sheet` at the same time | Functionally fine (both still run), but the notification email now reads from the *Sheets append output*, not from the validator output — see Node 12 below |
| 7 | Department routing | Dynamic "To" address map (Sales → sales@…, Finance → finance@…, etc.) | **Hardcoded single recipient** (`internal-team@example.com`) | Department-based routing described in Phase 2 was not carried into the build — every notification goes to one inbox regardless of `department` |
| 8 | Terminal node | Workflow simply ends | New explicit **`Workflow Completion`** `NoOp` node both branches converge on | Cosmetic/clarity improvement — makes the canvas easier to read |
| 9 | Error output wiring | Not specified in detail | `Call Groq API` has `onError: continueErrorOutput`; **both** its success and error outputs are wired into `Validate LLM JSON` | Confirms the "degrade gracefully" design intent actually works: an API failure still produces an item, which fails JSON parsing safely and lands in the error path |
| 10 | Google Sheets lookup | Not specified | `Lookup Existing MessageID` has `alwaysOutputData: true` | Ensures the workflow always gets an item to test in `IF Is Duplicate`, even if the lookup itself throws |

---

## 1. Node Inventory (As-Built)

| # | Node Name | Node Type | Purpose |
|---|---|---|---|
| 1 | `Gmail Trigger` | Gmail Trigger | Polls inbox every minute for unread mail |
| 2 | `Extract Email Fields` | Set | Normalize raw Gmail payload into flat fields |
| 3 | `Lookup Existing MessageID` | Google Sheets (Lookup) | Dedup check against Main Log |
| 4 | `IF Is Duplicate` | IF | Branch: stop vs. continue |
| 5 | `Duplicate Found` | NoOp | Marks the duplicate branch for clarity on canvas |
| 6 | `Stop and Error` | Stop and Error | Halts execution (as a failed run) when a duplicate is detected |
| 7 | `Build Groq Prompt` | Set | Assemble system + user prompt |
| 8 | `Call Groq API` | HTTP Request | LLM classification call (Groq, `openai/gpt-oss-120b`) |
| 9 | `Validate LLM JSON` | Code | Parse + schema-validate the LLM response |
| 10 | `IF Valid JSON` | IF | Branch: success vs. error path |
| 11 | `Append Main Log` | Google Sheets (Append) | Write business record to `Main Log` |
| 12 | `Send Team Notification` | Gmail (Send) | Notify internal reviewer |
| 13 | `Append Error Log` | Google Sheets (Append) | Write failure record to `Errors` |
| 14 | `Append row in sheet` | Google Sheets (Append) | Write operational record to `Execution Log` (timestamp only) |
| 15 | `Workflow Completion` | NoOp | Single terminal node both success and error paths converge on |

Execution order: `1 → 2 → 3 → 4 →(True/duplicate)→ 5 → 6 [ends: failed]` and `4 →(False/new)→ 7 → 8 → 9 → 10 →(True)→ 11 → {12, 14} → 15` / `10 →(False)→ 13 → 14 → 15`.

---

## 2. `Gmail Trigger`

**Node type:** `n8n-nodes-base.gmailTrigger` (v1.4)

**Credentials:** `Gmail OAuth2 API` — credential named **`Gmail - Email Automation`** in this instance.

**Configuration (as-built):**
| Setting | Value | Notes |
|---|---|---|
| Poll Times | Every minute (`everyMinute`) | More aggressive than the originally recommended 2–5 min interval — fine at low volume, but worth revisiting against Gmail API quota if inbox traffic grows |
| Filters | `readStatus: unread` | **No label or query filter is applied.** Any unread message in the inbox — internal or external — will trigger the workflow |

**Expected output:** Same shape as Phase 1/2 drafts (Gmail simplified payload), but note that in this build's downstream `Extract Email Fields` node, header values are read as **flat top-level fields** (`$json.Subject`, `$json.From`) rather than via `payload.headers.find(...)`. Confirm in your own n8n instance whether "Simplify" is elevating these headers automatically, or whether an extra "Include Headers" style setting was toggled — this is a behavior worth re-verifying if the Gmail node version changes.

**Recommendation:** Add a label or query filter (e.g. route customer mail to a dedicated Gmail label first) so internal/notification emails don't re-trigger the workflow.

---

## 3. `Extract Email Fields`

**Node type:** `n8n-nodes-base.set` (v3.4)

**Credentials:** None.

**Configuration (fields, as-built):**
| Field Name | Type | Expression |
|---|---|---|
| `message_Id` | String | `{{ $json.id }}` |
| `subject` | String | `{{ $json.Subject }}` |
| `fromHeader` | String | `{{ $json.From }}` |
| `fromEmail` | String | `{{ $json.From.match(/<([^>]+)>/)?.[1] ?? $json.From }}` |
| `fromName` | String | `{{ $json.From.split("<")[0].trim() }}` |
| `body` | String | `{{ $json.snippet }}` |
| `receivedAt` | String | `{{ $json.internalDate ? new Date(Number($json.internalDate)).toISOString() : $now.toISO() }}` |

**Expected output:**
```json
{
  "message_Id": "18f2a9c7e4b3d210",
  "subject": "RFQ - 500 units of 18K gold earrings",
  "fromHeader": "Jane Doe <jane@acmecorp.com>",
  "fromEmail": "jane@acmecorp.com",
  "fromName": "Jane Doe",
  "body": "Hi, we would like a quote for 500 units of 18K yellow gold diamond earrings before Friday...",
  "receivedAt": "2026-07-12T09:32:00.000Z"
}
```

**⚠️ Important — body truncation:** `body` is sourced from `$json.snippet` only, which is Gmail's short preview text (roughly the first 100–200 characters), **not** the full email. For longer or detail-heavy customer emails, this means Groq is classifying based on a partial view of the message. If classification quality on long emails becomes an issue, switch this back to `{{ $json.textPlain ?? $json.snippet }}` (requires the Gmail Trigger to return the full plain-text body — confirm "Download Attachments"/body-format settings support this).

**Field naming note:** every downstream node in this build references this field as **`message_Id`** (capital "I") — not `messageId`. Keep this spelling exact if you extend the workflow; a mismatch here will silently break the dedup lookup and both append-log nodes.

---

## 4. `Lookup Existing MessageID`

**Node type:** `n8n-nodes-base.googleSheets` (v4.7, operation: Lookup Rows)

**Credentials:** `Google Sheets OAuth2 API` — credential named **`Google Sheets - Email Automation`**.

**Configuration:**
| Setting | Value |
|---|---|
| Document | `Customer Email Automation Log` (spreadsheet ID `REPLACE_WITH_YOUR_SPREADSHEET_ID`) |
| Sheet/Tab | `Main Log` (gid `1064015243`) |
| Filter column | `message_id` |
| Filter value | `{{ $json.message_Id }}` |
| Combine Filters | `OR` (harmless with a single filter) |
| Always Output Data | **On** |

**Expected output:**
- Match found → one or more row objects from `Main Log`, each including a `message_id` column.
- No match → empty output.

**Why "Always Output Data" matters here:** it guarantees the `IF Is Duplicate` node always receives an item to evaluate — even if the Sheets API call itself has a transient hiccup — so a flaky lookup doesn't silently stall the whole execution before the duplicate check even runs.

---

## 5. `IF Is Duplicate`

**Node type:** `n8n-nodes-base.if` (v2.3)

**Credentials:** None.

**Condition (as-built):**
| Field | Operator | Notes |
|---|---|---|
| `{{ $json.message_id }}` | `exists` (boolean) | Combinator: `OR` (only one condition present) |

This checks the **Sheets row's** `message_id` column (lowercase, no underscore-capital), which is only present in `$json` if `Lookup Existing MessageID` actually found a matching row. This is a cleaner check than an array-length comparison, but it depends entirely on the Lookup node's output shape — if Google Sheets ever returns an empty object instead of no item, this condition could misfire, so it's worth spot-checking after any Google Sheets node version upgrade.

**Branches:**
- **True (duplicate exists):** → `Duplicate Found`
- **False (new email):** → `Build Groq Prompt`

---

## 6. `Duplicate Found` *(new node — not in original draft)*

**Node type:** `n8n-nodes-base.noOp` (v1)

**Purpose:** Purely a labeling/readability node on the canvas — makes the duplicate branch self-explanatory at a glance before it hits `Stop and Error`. Performs no data transformation.

---

## 7. `Stop and Error` *(new node — not in original draft)*

**Node type:** `n8n-nodes-base.stopAndError` (v1)

**Configuration:**
| Setting | Value |
|---|---|
| Error Message | `"An Error Occured!"` (static string) |

**Behavior:** Immediately halts the execution and marks it as **failed** in n8n's execution list (shows red, not the neutral "success with early stop" you'd get from simply not connecting the True branch anywhere).

**⚠️ Recommendation:** Duplicates are an expected, benign condition — not a real error. Recording them as failed executions will pollute your execution history / any alerting you build on top of "failed executions," and the generic message gives no useful detail (e.g., which `message_Id` was duplicated). Consider replacing this with either:
- No downstream node at all (let the branch simply end), or
- A `NoOp` that just terminates cleanly, or
- If you want it logged, an `Append Execution Log` write with `status: "Skipped - Duplicate"` instead of an error throw.

---

## 8. `Build Groq Prompt`

**Node type:** `n8n-nodes-base.set` (v3.4)

**Credentials:** None.

**`systemPrompt`** — identical to the original Phase 2 draft (unchanged): enforces JSON-only output, the fixed category/priority/department enum lists, the confidence-score rule, and the no-unverifiable-commitments rule for `draft_reply`.

**`userPrompt` (expression, as-built):**
```
Email Subject: {{ $node["Extract Email Fields"].json.subject }}

Email From: {{ $node["Extract Email Fields"].json.fromHeader }}

Email Body:
{{ $node["Extract Email Fields"].json.body }}
```

No functional change from the draft other than the field-name/body-source implications already covered in Sections 3 and 0.

---

## 9. `Call Groq API`

**Node type:** `n8n-nodes-base.httpRequest` (v4.4)

**Credentials:** HTTP Header Auth credential named **`Groq API Key`** (`Authorization: Bearer <key>`).

**Configuration:**
| Setting | Value |
|---|---|
| Method | `POST` |
| URL | `https://api.groq.com/openai/v1/chat/completions` |
| Body | JSON object literal (built via expression, not a raw string) — see below |
| Response Format | JSON |
| Retry On Fail | On, `waitBetweenTries: 2000ms` (max tries left at n8n default) |
| On Error | `continueErrorOutput` |

**Body (as expression object, functionally identical to the draft's JSON):**
```javascript
{
  model: "openai/gpt-oss-120b",
  temperature: 0.2,
  max_tokens: 800,
  response_format: { type: "json_object" },
  messages: [
    { role: "system", content: $json.systemPrompt },
    { role: "user", content: $json.userPrompt }
  ]
}
```

**Error handling (as-built):** Both the normal success output *and* the error output of this node are wired to `Validate LLM JSON`. This means:
- On success → `Validate LLM JSON` parses `choices[0].message.content` as designed.
- On failure (after retries exhausted) → the item passed downstream won't have that shape, `JSON.parse("")` throws inside the try/catch, and the item is correctly routed into `isValid: false` with an `"Invalid JSON: ..."` reason — landing in the `Append Error Log` path exactly as intended.

This confirms the "handle API failures gracefully" non-functional requirement from Phase 1's design is genuinely satisfied by the as-built wiring, not just by node settings in isolation.

---

## 10. `Validate LLM JSON`

**Node type:** `n8n-nodes-base.code` (v2, JavaScript, run once per item)

**Code:** Unchanged from the original Phase 2 draft — full schema validation against `REQUIRED_FIELDS`, `VALID_CATEGORIES`, `VALID_PRIORITIES`, `VALID_DEPARTMENTS`, plus type checks on `confidence_score` and `action_items`. See the original Phase 2 draft for the full listing; no line-level changes were made in the build.

**Output shape (unchanged):**
- Success: `{ isValid: true, data: { ...parsed fields... } }`
- Failure: `{ isValid: false, errorReason: "...", rawLlmResponse: "..." }`

---

## 11. `IF Valid JSON`

**Node type:** `n8n-nodes-base.if` (v2.3)

**Condition:** `{{ $json.isValid }}` equals `true` (boolean, combinator `AND`) — unchanged from draft.

**Branches:**
- **True:** → `Append Main Log`
- **False:** → `Append Error Log`

---

## 12. `Append Main Log`

**Node type:** `n8n-nodes-base.googleSheets` (v4.7, operation: Append)

**Credentials:** `Google Sheets - Email Automation`

**Target:** `Customer Email Automation Log` → `Main Log` (gid `1064015243`)

**Column mapping (as-built — note the `$('Extract Email Fields')` reference syntax rather than `$node[...]`):**
| Column | Expression |
|---|---|
| `timestamp` | `{{ $now.toISO() }}` |
| `message_id` | `{{ $('Extract Email Fields').item.json.message_Id }}` |
| `from_name` | `{{ $('Extract Email Fields').item.json.fromName }}` |
| `from_email` | `{{ $('Extract Email Fields').item.json.fromEmail }}` |
| `subject` | `{{ $('Extract Email Fields').item.json.subject }}` |
| `category` | `{{ $json.data.category }}` |
| `priority` | `{{ $json.data.priority }}` |
| `department` | `{{ $json.data.department }}` |
| `summary` | `{{ $json.data.summary }}` |
| `customer_name` | `{{ $json.data.customer_name }}` |
| `company` | `{{ $json.data.company }}` |
| `action_items` | `{{ $json.data.action_items.join("; ") }}` |
| `draft_reply` | `{{ $json.data.draft_reply }}` |
| `confidence_score` | `{{ $json.data.confidence_score }}` |
| `status` | `Pending Review` (static) |

**Downstream fan-out (as-built):** this node's output feeds **two parallel branches** — `Send Team Notification` **and** `Append row in sheet` — rather than the sequential chain in the original draft. Both receive the row data that was just written (see Node 12 below for why this matters to the notification email's expressions).

---

## 13. `Send Team Notification`

**Node type:** `n8n-nodes-base.gmail` (v2.2, operation: Send)

**Credentials:** `Gmail - Email Automation`

**Configuration (as-built):**
| Setting | Value |
|---|---|
| To | **`internal-team@example.com`** (hardcoded) |
| Subject | `[{{ $json.priority }}] {{ $json.category }}: {{ $node["Extract Email Fields"].json.subject }}` |
| Email Type | HTML |
| Append Attribution | Off |

**⚠️ Deviation from the Phase 2 draft's design intent:** the original draft mapped `department` to a dictionary of team addresses (Sales/Production/Finance/etc.) so each triaged email routed to the responsible team's inbox. The as-built workflow sends **every** notification to a single fixed address regardless of the AI's `department` classification. Functionally the workflow still runs end-to-end, but the "notify the appropriate team" business goal from Phase 1's design is only partially met — see Section 15 for a suggested fix.

**Expression source note:** because this node runs *after* `Append Main Log` (a Sheets append), its `$json` is the **row object that was just written to the sheet** — not the validator's `$json.data` wrapper. That's why the message body correctly references `{{ $json.category }}`, `{{ $json.priority }}`, `{{ $json.summary }}`, `{{ $json.action_items }}`, `{{ $json.confidence_score }}`, and `{{ $json.draft_reply }}` **without** the `.data.` prefix used earlier in the flow. `action_items` at this point is already the semicolon-joined string (from the sheet write), not the original array — the HTML output will render as a single joined line rather than one bullet per action item as the original draft's `.map(...).join("<br>")` version did. If you want the bulleted layout back, either reference `$('IF Valid JSON').item.json.data.action_items` here instead, or re-split the joined string before rendering.

**Message body (HTML, as-built):**
```html
<h3>New Customer Email Triaged</h3>
<p><b>From:</b> {{ $node["Extract Email Fields"].json.fromName }} ({{ $node["Extract Email Fields"].json.fromEmail }})</p>
<p><b>Subject:</b> {{ $node["Extract Email Fields"].json.subject }}</p>
<p><b>Category:</b> {{ $json.category }} &nbsp; | &nbsp; <b>Priority:</b> {{ $json.priority }} &nbsp; | &nbsp; <b>Confidence:</b> {{ $json.confidence_score }}%</p>
<p><b>Summary:</b> {{ $json.summary }}</p>
<p><b>Action Items:</b><br>{{ $json.action_items }}</p>
<p><b>Draft Reply (for review — not sent):</b></p>
<blockquote>{{ $json.draft_reply }}</blockquote>
<p><i>This is an automated triage notification. Please review before replying to the customer.</i></p>
```

**Note:** as in the original design, this only sends *internally* — never to the customer — preserving the human-approval requirement at the architecture level.

---

## 14. `Append Error Log`

**Node type:** `n8n-nodes-base.googleSheets` (v4.7, operation: Append)

**Credentials:** `Google Sheets - Email Automation`

**Target:** `Customer Email Automation Log` → **`Errors`** tab (gid `1880271034`) — the tab is explicitly named `Errors` in the as-built spreadsheet (the original draft referred to it generically as an "Error Log").

**Column mapping:** identical to the original draft — `timestamp`, `message_id` (from `$('Extract Email Fields').item.json.message_Id`), `subject`, `raw_llm_response`, `error_reason`, `retry_count` (defaults to `0` via `??`).

---

## 15. `Append row in sheet` *(renamed from "Append Execution Log")*

**Node type:** `n8n-nodes-base.googleSheets` (v4.7, operation: Append)

**Target:** `Customer Email Automation Log` → **`Execution Log`** tab (gid `1522885872`)

**Column mapping (as-built):**
| Column | Expression |
|---|---|
| `timestamp` | `{{ $now.toISO() }}` |

**⚠️ Significant gap vs. the original draft:** the sheet's schema still defines `message_id`, `status`, `duration_ms`, and `notes` columns, but **none of them are mapped** in this node — only `timestamp` is written. As implemented, every row in `Execution Log` is just a bare timestamp with no way to tell:
- which email it corresponds to,
- whether that execution succeeded or failed, or
- how long triage took.

This means the "operational record" / success-metrics goal from Phase 1 (and the observability story this project is meant to demonstrate) is not actually being captured yet. **Recommended fix** — update the column mapping to match the original design:
```javascript
timestamp:    {{ $now.toISO() }}
message_id:   {{ $('Extract Email Fields').item.json.message_Id }}
status:       {{ $('IF Valid JSON').item.json.isValid ? "Success" : "Failed" }}
duration_ms:  {{ Date.now() - Date.parse($('Extract Email Fields').item.json.receivedAt) }}
notes:        {{ $('IF Valid JSON').item.json.isValid ? "Processed successfully" : $json.errorReason }}
```
Note the `$('IF Valid JSON')` reference works even from the error branch, since both `Append Main Log` and `Append Error Log` converge on this node.

**Fan-in (as-built):** both `Append Main Log`'s parallel branch and `Append Error Log` connect into this node, so — for every non-duplicate email — it still fires exactly once, as originally intended.

---

## 16. `Workflow Completion` *(new node — not in original draft)*

**Node type:** `n8n-nodes-base.noOp` (v1)

**Purpose:** A single, explicit terminal node that both `Send Team Notification` and `Append row in sheet` connect into. Purely cosmetic/organizational — makes it obvious at a glance in the n8n canvas where the "successful, notified, logged" path finally ends, and gives you one place to hang a future step (e.g., a Slack ping, a metrics webhook) without rewiring two separate branches.

---

## 17. Full Execution Flow (As-Built Reference Diagram)

```mermaid
flowchart TD
    A[Gmail Trigger] --> B[Extract Email Fields]
    B --> C[Lookup Existing MessageID]
    C --> D{IF Is Duplicate}
    D -->|True: message_id exists| E[Duplicate Found]
    E --> F[Stop and Error]
    D -->|False: new email| G[Build Groq Prompt]
    G --> H[Call Groq API]
    H -->|success or error output| I[Validate LLM JSON]
    I --> J{IF Valid JSON}
    J -->|True| K[Append Main Log]
    J -->|False| L[Append Error Log]
    K --> M[Send Team Notification]
    K --> N[Append row in sheet]
    L --> N
    M --> O[Workflow Completion]
    N --> O
```

---

## 18. Credentials Summary (As-Built)

| Credential Name | Type | Used By Nodes |
|---|---|---|
| `Gmail - Email Automation` | OAuth2 | `Gmail Trigger`, `Send Team Notification` |
| `Google Sheets - Email Automation` | OAuth2 | `Lookup Existing MessageID`, `Append Main Log`, `Append Error Log`, `Append row in sheet` |
| `Groq API Key` | HTTP Header Auth (`Authorization: Bearer <key>`) | `Call Groq API` |

Spreadsheet: **`Customer Email Automation Log`** (`REPLACE_WITH_YOUR_SPREADSHEET_ID`), with three tabs: `Main Log`, `Errors`, `Execution Log`.

---

## 19. Known Gaps & Recommended Fixes (Summary)

| Priority | Gap | Fix |
|---|---|---|
| High | Execution Log only records `timestamp` | Map `message_id`, `status`, `duration_ms`, `notes` per Section 15 |
| High | All notifications go to one hardcoded address, ignoring `department` | Reinstate the department → email dictionary from the original draft (see original `Send Team Notification` mapping expression) |
| Medium | Duplicate emails are recorded as **failed** executions | Replace `Stop and Error` with a clean no-op or a logged "Skipped - Duplicate" row |
| Medium | Only Gmail's `snippet` (not full body) is sent to Groq | Switch `body` back to `{{ $json.textPlain ?? $json.snippet }}` if longer emails need full-context classification |
| Low | Trigger filters only on `unread`, not a customer-specific label/query | Add a label filter or a Gmail-side rule so internal mail doesn't re-trigger the workflow |
| Low | Action items render as one joined line in the notification email, not a bulleted list | Reference the validator's array output directly in `Send Team Notification` instead of the already-joined sheet value |
