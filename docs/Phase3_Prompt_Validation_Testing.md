# Phase 3 — Prompt Engineering, Validation, Error Handling, Retries, Logging & Testing
## AI Customer Email Classifier & Task Generator

This phase goes deep on the "brain" of the workflow (the Groq prompt) and the "safety net" around it (validation, retries, error handling, logging), then closes with a concrete test suite and a troubleshooting guide. It builds directly on the node structure from Phase 2 — this is not a redesign, it's the hardening layer.

---

## 1. Prompt Engineering

### 1.1 Design Principles Applied
- **Deterministic over creative:** low temperature, explicit enums, no open-ended fields where a closed set will do.
- **Schema-first:** the prompt states the exact JSON shape *and* the validator enforces the same shape — the two must never drift apart (Section 2 gives both as one source of truth).
- **Fail closed, not open:** the model is told to use `""`/`[]` for unknowns rather than guessing or omitting — an empty string is easy to detect and route to a human; a hallucinated value is not.
- **No customer-facing commitments:** the draft reply is explicitly constrained not to promise prices/dates, since a human reviews it before anything goes out.
- **Single responsibility per prompt:** this prompt only classifies+drafts. It does not attempt translation, sentiment scoring, or spam detection — keeping the JSON schema small and the model's job unambiguous.

### 1.2 Final System Prompt

This is identical to Phase 2's version, repeated here as the canonical copy (Phase 2's copy should always be kept in sync with this one — this file is the source of truth going forward):

```
You are a customer email triage assistant for a manufacturing/jewellery company.
You must analyze the customer email provided and return ONLY a single valid JSON object.

Rules:
- Do not include Markdown formatting, code fences, or any explanations.
- Do not include any text before or after the JSON object.
- All fields are required. If a value cannot be determined, use an empty string "" (or empty array [] for action_items), never null and never omit the key.
- "category" must be exactly one of: RFQ, Order Status, New Order, Complaint, Product Inquiry, Pricing Request, Sample Request, Vendor Communication, Shipment Issue, Payment Issue, General Inquiry, Unknown.
- "priority" must be exactly one of: High, Medium, Low.
- "department" must be exactly one of: Sales, Production, Finance, Logistics, Customer Support, Procurement, Management.
- "confidence_score" is an integer from 0 to 100 representing your confidence in this classification.
- "draft_reply" must be professional, concise, and must NOT promise specific prices, dates, or commitments you cannot verify.
- Output must be parseable by JSON.parse() with no modification.

Priority guidance:
- High: complaints, shipment issues, payment issues, or anything mentioning legal/regulatory concern, or a customer explicitly stating urgency.
- Medium: RFQs, new orders, order status checks, pricing requests.
- Low: general inquiries, vendor communication, sample requests with no stated urgency.

Return exactly this JSON shape:
{
  "category": "",
  "priority": "",
  "department": "",
  "summary": "",
  "customer_name": "",
  "company": "",
  "action_items": [],
  "draft_reply": "",
  "confidence_score": 0
}
```

**What changed vs. the Phase 2 draft:** added an explicit **"Priority guidance"** block. Without it, "High vs Medium" is left entirely to the model's judgment, which is the single biggest source of inconsistent output in this schema — an explicit rubric turns priority from a vibe into a rule the model can actually follow, and gives you something concrete to point to when asked "how did you make this reliable, not just plausible?"

### 1.3 User Prompt Template
```
Email Subject: {{subject}}

Email From: {{fromHeader}}

Email Body:
{{body}}
```
Kept intentionally minimal — all the "policy" logic lives in the system prompt; the user prompt is pure data. This separation is what makes the prompt reusable across categories/departments without rewriting the data-injection logic.

### 1.4 Model & Sampling Settings (recap + rationale)
| Setting | Value | Why |
|---|---|---|
| `model` | `openai/gpt-oss-120b` | Current Groq-recommended replacement for the deprecated Llama 3.3 70B on structured/classification workloads |
| `temperature` | `0.2` | Low but non-zero — fully deterministic (0.0) can sometimes get "stuck" repeating a bad pattern across retries; 0.2 keeps outputs stable but gives retries a chance to actually differ |
| `max_tokens` | `800` | Generous enough for a full draft reply + summary + action items without risking truncated JSON on long emails |
| `response_format` | `{ "type": "json_object" }` | Second enforcement layer beyond the system prompt (verify support on the chosen model in Groq's docs at build time) |

### 1.5 Prompt Versioning
Treat the system prompt as a versioned artifact, not a one-off string:
- Store it with a version comment, e.g. `PROMPT_VERSION = "v1.1-priority-rubric"`, either as a code comment in the `Build Groq Prompt` node or as an extra (hidden) column in the Sheet.
- Log the prompt version used per row in the `Execution Log` tab (add a `prompt_version` column) so that if you tune the prompt later, you can compare classification quality before/after by version, not just by date.

---

## 2. Formal JSON Schema

This is the same contract described in prose in the system prompt, expressed as an actual JSON Schema (draft-07) — useful both as documentation and as something you could plug into a stricter validator later (e.g., `ajv` in a Code node, or Groq's JSON-schema-constrained decoding if/when available on your chosen model).

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "EmailClassificationResult",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "category", "priority", "department", "summary",
    "customer_name", "company", "action_items",
    "draft_reply", "confidence_score"
  ],
  "properties": {
    "category": {
      "type": "string",
      "enum": [
        "RFQ", "Order Status", "New Order", "Complaint", "Product Inquiry",
        "Pricing Request", "Sample Request", "Vendor Communication",
        "Shipment Issue", "Payment Issue", "General Inquiry", "Unknown"
      ]
    },
    "priority": {
      "type": "string",
      "enum": ["High", "Medium", "Low"]
    },
    "department": {
      "type": "string",
      "enum": [
        "Sales", "Production", "Finance", "Logistics",
        "Customer Support", "Procurement", "Management"
      ]
    },
    "summary": {
      "type": "string",
      "maxLength": 500
    },
    "customer_name": {
      "type": "string"
    },
    "company": {
      "type": "string"
    },
    "action_items": {
      "type": "array",
      "items": { "type": "string" },
      "maxItems": 10
    },
    "draft_reply": {
      "type": "string",
      "maxLength": 2000
    },
    "confidence_score": {
      "type": "integer",
      "minimum": 0,
      "maximum": 100
    }
  }
}
```

**Why `additionalProperties: false`:** guards against the model adding an unexpected extra key (e.g., `"reasoning": "..."` from a chain-of-thought-style model), which would otherwise silently pass field-presence checks and pollute the Sheet mapping later.

---

## 3. Validation Logic (Expanded)

Phase 2's validator did presence + enum + type checks. This phase adds two categories of hardening: **input sanitization** (handle models that ignore "no code fences") and **bounds checking** (protect the Sheet from oversized fields).

### 3.1 Sanitization Step (new, runs before `JSON.parse`)
Even with `response_format: json_object`, it's worth defending against stray Markdown, since prompt/response-format behavior can vary by model or change with provider updates:

```javascript
function sanitizeLlmOutput(text) {
  let cleaned = text.trim();
  // Strip ```json ... ``` or ``` ... ``` code fences if present
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  // Strip any leading/trailing text outside the outermost { }
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.substring(firstBrace, lastBrace + 1);
  }
  return cleaned.trim();
}
```

### 3.2 Full Updated `Validate LLM JSON` Code Node

```javascript
// Node: Validate LLM JSON  (Phase 3 - hardened version)
// Purpose: sanitize, parse, and rigorously validate Groq's response
// against the EmailClassificationResult schema (see Phase 3 doc, Section 2).

const REQUIRED_FIELDS = [
  "category", "priority", "department", "summary",
  "customer_name", "company", "action_items",
  "draft_reply", "confidence_score"
];
const VALID_CATEGORIES = ["RFQ","Order Status","New Order","Complaint","Product Inquiry",
  "Pricing Request","Sample Request","Vendor Communication","Shipment Issue",
  "Payment Issue","General Inquiry","Unknown"];
const VALID_PRIORITIES = ["High","Medium","Low"];
const VALID_DEPARTMENTS = ["Sales","Production","Finance","Logistics",
  "Customer Support","Procurement","Management"];
const MAX_SUMMARY_LEN = 500;
const MAX_REPLY_LEN = 2000;
const MAX_ACTION_ITEMS = 10;

function sanitizeLlmOutput(text) {
  let cleaned = (text || "").trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.substring(firstBrace, lastBrace + 1);
  }
  return cleaned.trim();
}

function fail(reason, raw) {
  return [{ json: { isValid: false, errorReason: reason, rawLlmResponse: raw } }];
}

const rawContent = $json.choices?.[0]?.message?.content ?? "";
const cleaned = sanitizeLlmOutput(rawContent);

if (!cleaned) {
  return fail("Empty response from Groq", rawContent);
}

let parsed;
try {
  parsed = JSON.parse(cleaned);
} catch (e) {
  return fail("Invalid JSON: " + e.message, rawContent);
}

if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
  return fail("Response is not a JSON object", rawContent);
}

const missing = REQUIRED_FIELDS.filter(f => !(f in parsed));
if (missing.length > 0) {
  return fail("Missing field(s): " + missing.join(", "), rawContent);
}

if (!VALID_CATEGORIES.includes(parsed.category)) {
  return fail("Invalid category: " + parsed.category, rawContent);
}
if (!VALID_PRIORITIES.includes(parsed.priority)) {
  return fail("Invalid priority: " + parsed.priority, rawContent);
}
if (!VALID_DEPARTMENTS.includes(parsed.department)) {
  return fail("Invalid department: " + parsed.department, rawContent);
}
if (!Array.isArray(parsed.action_items)) {
  return fail("action_items is not an array", rawContent);
}
if (parsed.action_items.some(item => typeof item !== "string")) {
  return fail("action_items contains non-string entries", rawContent);
}
if (typeof parsed.confidence_score !== "number" || !Number.isInteger(parsed.confidence_score)) {
  return fail("confidence_score is not an integer", rawContent);
}
if (parsed.confidence_score < 0 || parsed.confidence_score > 100) {
  return fail("confidence_score out of range: " + parsed.confidence_score, rawContent);
}
if (typeof parsed.summary !== "string" || typeof parsed.draft_reply !== "string") {
  return fail("summary or draft_reply is not a string", rawContent);
}

// Bounds checking - truncate rather than reject, since this is a formatting
// concern (Sheet cell size / notification email length), not a data-quality one.
parsed.summary = parsed.summary.slice(0, MAX_SUMMARY_LEN);
parsed.draft_reply = parsed.draft_reply.slice(0, MAX_REPLY_LEN);
parsed.action_items = parsed.action_items.slice(0, MAX_ACTION_ITEMS);

return [{ json: { isValid: true, data: parsed } }];
```

**Why truncate instead of reject on length overflow:** an over-long summary is a cosmetic problem, not a trust problem — rejecting it would waste a whole Groq call and route a perfectly good classification to the Errors tab for no good reason. Reserve hard rejection for cases where the *meaning* of the data is untrustworthy (bad enum, bad type), not where it's merely too verbose.

---

## 4. Error Handling & Retry Strategy

Errors in this workflow fall into three distinct categories, each handled at a different layer:

| Error Category | Example | Where It's Handled | Recovery |
|---|---|---|---|
| **Transient network/API errors** | Groq 429 rate limit, 5xx, timeout | `Call Groq API` node settings | Automatic retry (node-level) |
| **Model output errors** | Invalid JSON, missing field, bad enum | `Validate LLM JSON` code node | Route to Errors tab; optional self-correction retry (see 4.2) |
| **Downstream/infra errors** | Google Sheets API quota, OAuth token expiry | Individual Sheets/Gmail nodes | Node-level retry + manual alerting (see 4.3) |

### 4.1 Transient API Errors (Node-Level Retry)
On the `Call Groq API` HTTP Request node:
| Setting | Value |
|---|---|
| `Retry On Fail` | On |
| `Max Tries` | 3 |
| `Wait Between Tries` | 2000 ms (consider exponential: 2s, 4s, 8s if your n8n version supports custom backoff via a Wait node loop) |
| `Continue On Fail` | On — so exhausted retries produce a failed-but-non-blocking item |

**On exhausted retries:** the HTTP node's output will contain an error object instead of `choices[...]`. Add one guard clause at the top of `Validate LLM JSON`:
```javascript
if ($json.error) {
  return fail("Groq API error: " + ($json.error.message ?? JSON.stringify($json.error)), "");
}
```

### 4.2 Model Output Errors — Optional Self-Correction Loop (Recommended Enhancement)

Rather than sending every malformed response straight to the Errors tab, a production-grade version gives the model **one corrective retry** with the specific validation error fed back to it — this meaningfully improves the "JSON parse success rate" success metric from Phase 1.

**Additional nodes to insert between `Validate LLM JSON`/`IF Valid JSON` and `Append Error Log`:**

```mermaid
flowchart TD
    G[Validate LLM JSON] --> H{IF Valid JSON}
    H -->|True| I[Append Main Log]
    H -->|False| M{IF Retry Count < 2}
    M -->|Yes| N[Increment Retry Count + Build Correction Prompt]
    N --> F2[Call Groq API - retry]
    F2 --> G
    M -->|No| K[Append Error Log]
```

**`Build Correction Prompt` (Set node) — appended user message:**
```
Your previous response failed validation for this reason: {{ $json.errorReason }}

Your previous response was:
{{ $json.rawLlmResponse }}

Please return a corrected JSON object that fixes this specific issue, following all the original rules exactly.
```

**Retry counter mechanic:** since n8n doesn't track loop iterations natively across a cycle back to an earlier node, carry a `retryCount` field forward explicitly:
- On the first pass, initialize `retryCount: 0` in `Build Groq Prompt`.
- In `Increment Retry Count`, set `retryCount: {{ $json.retryCount + 1 }}`.
- The `IF Retry Count < 2` condition checks `{{ $json.retryCount }} < 2` (i.e., allow up to 2 corrective attempts before giving up).

**Trade-off to state plainly:** this doubles worst-case latency and Groq token usage for the small fraction of emails that fail validation. It is an *optional* enhancement — the Phase 2 baseline (fail straight to Errors tab) is already production-safe; this loop is a quality-vs-cost tuning decision, not a correctness requirement.

### 4.3 Downstream Infra Errors
- **Google Sheets:** enable `Retry On Fail` (Max Tries 3) on all Sheets nodes — transient quota/rate-limit errors here are common under burst load.
- **OAuth token expiry (Gmail/Sheets):** n8n auto-refreshes OAuth2 tokens using the stored refresh token; if refresh itself fails (e.g., you revoked access in Google Account settings), the node will error persistently, not transiently — this is a **manual credential-repair** situation, not something retries can fix. See Troubleshooting (Section 6) for the fix.

---

## 5. Logging Strategy

| Log | Tab | Written When | Purpose |
|---|---|---|---|
| Business record | `Main Log` | Every successfully validated email | What a human reviews and acts on |
| Error record | `Errors` | Every validation/API failure that exhausts retries | What an engineer reviews to fix prompts/schema/infra |
| Execution record | `Execution Log` | Every processed (non-duplicate) email, success or failure | Operational metrics: volume, latency, success rate over time |

**Retention/hygiene recommendations:**
- Keep `Execution Log` lean — it's meant for metrics, not deep debugging, so avoid stuffing large raw payloads into it (that's what `Errors.raw_llm_response` is for).
- Periodically (e.g., monthly) archive old rows from `Errors` and `Execution Log` to a separate "Archive" spreadsheet or export to CSV, so the live sheet stays fast to load — Google Sheets performance degrades noticeably past tens of thousands of rows.
- Since `Main Log` is the business record, never auto-delete from it; use the `status` column (`Pending Review` → `Reviewed` → `Sent`) to track lifecycle instead of removing rows.

---

## 6. Testing

### 6.1 Test Emails & Expected Output

| # | Test Email (Subject / Body summary) | Expected `category` | Expected `priority` | Expected `department` |
|---|---|---|---|---|
| 1 | "RFQ - 500 units" / customer asks for a quote for 500 units, needs pricing and lead time | `RFQ` | `Medium` | `Sales` |
| 2 | "URGENT: Wrong item shipped" / customer received the wrong SKU, needs replacement urgently | `Shipment Issue` | `High` | `Logistics` |
| 3 | "Invoice #4021 - payment not reflecting" / customer says they paid but account shows unpaid | `Payment Issue` | `High` | `Finance` |
| 4 | "Can I get a sample of the 18k gold chain?" / casual sample request, no urgency stated | `Sample Request` | `Low` | `Sales` |
| 5 | "Very unhappy with quality of last order" / explicit complaint about product quality | `Complaint` | `High` | `Customer Support` |
| 6 | "hey just checking something" / vague, one-line, no clear intent | `Unknown` or `General Inquiry` | `Low` | `Customer Support` |

**Why test #6 matters most:** it's the ambiguous/low-information case. A workflow that only works on clean RFQs isn't proven — a workflow that gracefully degrades to `Unknown`/`General Inquiry` with a low `confidence_score` on garbage input, rather than hallucinating a confident-but-wrong category, is what demonstrates real robustness.

### 6.2 Sample Full Expected JSON (for Test #1)
```json
{
  "category": "RFQ",
  "priority": "Medium",
  "department": "Sales",
  "summary": "Customer is requesting a quote for 500 units, including pricing and lead time.",
  "customer_name": "Jane Doe",
  "company": "Acme Corp",
  "action_items": [
    "Prepare formal quote for 500 units",
    "Confirm current lead time",
    "Send pricing breakdown to customer"
  ],
  "draft_reply": "Hi Jane, thank you for reaching out. We're preparing a detailed quote for 500 units and will follow up shortly with pricing and lead time information.",
  "confidence_score": 91
}
```

### 6.3 Validation Checklist (run through this for every test email)
- [ ] Workflow triggers within the configured polling interval.
- [ ] `Extract Email Fields` correctly separates `fromName` vs `fromEmail` (test with a From header that has no display name, e.g. `jane@acmecorp.com` alone).
- [ ] Re-running the same email a second time is correctly skipped by the dedup lookup (`IF Is Duplicate` → True).
- [ ] Groq returns a response; `response_format` behaves as expected on the chosen model.
- [ ] `category`/`priority`/`department` are always one of the allowed enum values — never a free-text variant like `"urgent"` instead of `"High"`.
- [ ] `confidence_score` is always an integer 0–100, never a string, decimal, or out-of-range value.
- [ ] `action_items` is always an array of strings, never a single string or nested object.
- [ ] A malformed/empty email body doesn't crash the workflow — it should land in `Unknown`/`General Inquiry` with a note, or fail cleanly to `Errors`.
- [ ] Successful rows appear correctly in `Main Log`, with all 15 columns populated (no blank required fields).
- [ ] Notification email arrives at the correct department address, with correct HTML rendering.
- [ ] Failure cases appear in `Errors`, with a clear, actionable `error_reason`.
- [ ] Every processed email (success or failure) produces exactly one row in `Execution Log` — no duplicates, no gaps.
- [ ] Deliberately break the Groq API key (typo it) and confirm the retry logic fires 3 times, then fails gracefully to `Errors` with a clear "Groq API error" reason rather than crashing the whole n8n execution.

---

## 7. Troubleshooting Guide

| Symptom | Likely Cause | Fix |
|---|---|---|
| Workflow never triggers | Gmail Trigger filter/query too narrow, or label doesn't exist | Check the trigger's query/label filter; test with a broad query like `in:inbox` temporarily |
| Same email processed twice | Dedup lookup filter column mismatch, or `message_id` written inconsistently (with/without whitespace) | Ensure `messageId` is trimmed and written identically in both the Lookup filter and the Append mapping |
| Groq returns valid-looking text but `JSON.parse` fails | Model added a code fence or a leading sentence despite instructions | Confirm the `sanitizeLlmOutput` step (Section 3.1) is present in the Code node; consider lowering temperature further |
| `category`/`department` sometimes outside the allowed list | Model drifting from the enum, especially on ambiguous emails | Tighten the system prompt's enum instruction; the validator will already correctly reject these into `Errors` rather than corrupting `Main Log` — check `Errors` tab for patterns |
| `confidence_score` appears as a string in Sheets | Model returned `"92"` instead of `92`, or a Sheets column format issue | Validator already checks `Number.isInteger`; if failing rows show up as valid anyway, confirm the Code node is actually wired before the IF node, not bypassed |
| Groq API calls fail with 401 | API key typo, extra whitespace in the credential, or key revoked | Regenerate the key in Groq console, update the n8n credential, re-test the node in isolation |
| Groq API calls fail with 429 | Rate limit exceeded (free tier caps) | Confirm `Retry On Fail`/backoff settings; consider slowing the Gmail polling interval, or batching |
| Gmail/Sheets node suddenly fails with an auth error after working fine for weeks | OAuth refresh token revoked (e.g., password change, security review, or Google's periodic re-consent policy) | Re-authenticate the credential in n8n's Credentials screen — this is a manual step, not something retries fix |
| Notification email goes to the wrong department | The "To" address mapping object (Node 10) doesn't have an entry for a `department` value the model returned | Confirm the mapping object covers all 7 department enum values and has a sane fallback default |
| Sheet becomes slow to load/append | Sheet has grown very large (tens of thousands of rows) | Archive old `Errors`/`Execution Log` rows periodically (see Section 5) |
| Everything works in testing but notification emails look broken/unstyled in some clients | HTML email rendering differences across clients (Outlook vs Gmail vs mobile) | Keep the notification HTML simple (no complex CSS); test in at least Gmail web + one other client |
| Self-correction loop (Section 4.2) never terminates / runs more than expected | Retry counter not being carried forward correctly through the loop | Explicitly verify `retryCount` is present on every item flowing back into `Call Groq API`; add a hard `Max Tries` circuit breaker at the IF node regardless |

---

## 8. What's Next

With prompt engineering, schema, validation, error handling, retries, logging, testing, and troubleshooting all documented, the natural next phases are:

- **Phase 4:** Documentation standards deliverables — formal Functional/Non-Functional Requirements doc, Security Considerations, Deployment Notes, and Future Enhancements (Slack integration, CRM/database upgrade, attachment parsing, multi-language support).
- **Or:** move to the actual build walkthrough in n8n now that every node's logic is fully specified.

Let me know which direction you'd like to take next.
