# Phase 1 — Use Case, Requirements, PRD & Solution Architecture
## AI Customer Email Classifier & Task Generator

---

## 1. Use Case

**Context:** A manufacturing/jewellery company receives a continuous stream of customer emails — RFQs, order status questions, complaints, sample requests, payment issues, etc. Today, a human reads every email, decides what it means, who should own it, and how urgent it is. This is slow, inconsistent, and doesn't scale.

**Use case statement:**

> When a customer email arrives in Gmail, the system should automatically read it, understand the customer's intent using an LLM, classify it into a business category, determine urgency and ownership, summarize it, draft a suggested reply, log everything to a structured system of record (Google Sheets), and notify the right internal team — without ever sending anything to the customer automatically.

**Primary actor:** The internal business (Sales / Support / Production / Finance / Logistics teams).

**Secondary actor:** The customer (passive — they just send an email; they get no automated reply).

**Trigger:** A new email lands in a monitored Gmail inbox.

**Outcome:** A structured row in Google Sheets + a notification email to the right internal team, containing everything a human needs to respond in under a minute instead of several.

**Explicitly out of scope for this project:**
- Automatically replying to the customer (human-in-the-loop is mandatory)
- Multi-language translation (can be a future enhancement)
- CRM integration (future enhancement — Sheets is the "poor man's CRM" for this demo)
- Attachments processing (e.g., parsing quote PDFs) — noted as future enhancement

---

## 2. Product Requirements Document (PRD)

### 2.1 Problem Statement
Customer-facing teams spend disproportionate time on **email triage** rather than **email resolution**. Every email requires the same repetitive cognitive steps: read → classify → prioritize → route → draft. This is a textbook case for LLM-based automation because the task is language-heavy, judgment-light, and highly repetitive.

### 2.2 Goals
1. Reduce time-to-first-understanding of a customer email from minutes to seconds.
2. Ensure no email is missed or misrouted.
3. Give internal teams a ready-to-review draft reply and action list.
4. Create a durable, searchable log of every customer interaction and how it was triaged.
5. Do all of this with free/low-cost tools so it is realistically buildable in a day.

### 2.3 Non-Goals
- Not a full CRM or helpdesk replacement.
- Not an autonomous agent that emails customers back.
- Not intended to handle every edge case perfectly — it is a triage assistant, not a decision-maker.

### 2.4 Success Metrics (how a senior engineer would judge this demo)
| Metric | Target |
|---|---|
| JSON parse success rate | > 98% of LLM responses parse without manual fixing |
| Classification correctness (spot-checked) | High agreement with human judgment on test set |
| End-to-end latency (email received → Sheet row + notification) | < 30 seconds |
| Failure visibility | 100% of failures logged with reason, none fail silently |
| Human approval gate | 0 customer-facing emails sent automatically |

### 2.5 Users
- **Sales/Support agents:** consume the Sheet + notification emails.
- **Team lead / manager:** reviews the Sheet for volume/trends (future dashboard).
- **You (the builder):** owns the n8n workflow, prompts, and credentials.

### 2.6 Functional Requirements
(Restated from project context, made concrete for Phase 1 design)

1. Monitor a Gmail inbox for new incoming mail (poll-based, since we're on n8n Community Edition without a paid trigger service).
2. Read the email's subject, body, sender name, sender email.
3. De-duplicate — never process the same message twice, even if the workflow runs again.
4. Send the extracted content to Groq's LLM API with a deterministic, schema-constrained prompt.
5. Parse the model's JSON response.
6. Validate that all required fields are present and well-typed; if not, do not silently continue — flag it.
7. Append a row to a Google Sheet acting as the system of record.
8. Send a notification email to the responsible internal team (or a shared inbox) summarizing the case.
9. Log execution outcome (success/failure) with timestamp for every run.
10. On API failure (Groq down, rate-limited, malformed JSON), retry with backoff, and if still failing, log the error and continue gracefully rather than crashing the whole workflow.

### 2.7 Non-Functional Requirements
- **Modularity:** each responsibility (read → classify → validate → store → notify → log) is a separable node group, not one giant Function node.
- **Maintainability:** prompts live in one place (a Set node / Code node constant) so they can be updated without touching workflow logic.
- **Reliability:** retries on transient failures; workflow doesn't halt on a single bad email.
- **Observability:** every run leaves a trace — either a Sheet row or an error log row.
- **Cost:** Groq's free tier + Google Workspace free tier (Gmail + Sheets) = $0 to run.
- **Security:** credentials stored only in n8n's credential store, never hard-coded in nodes.
- **Low-code:** native n8n nodes (Gmail, Groq/HTTP Request, Google Sheets, IF, Set) preferred over Function/Code nodes; Code nodes reserved for JSON validation logic that has no clean native equivalent.

---

## 3. High-Level System Architecture

```mermaid
flowchart TB
    subgraph External["External Systems"]
        Gmail[(Gmail Inbox)]
        Groq[Groq LLM API]
    end

    subgraph N8N["n8n Workflow Engine"]
        Trigger[Gmail Trigger<br/>Poll every N minutes]
        Extract[Extract Fields<br/>Set Node]
        Dedup[Dedup Check<br/>Google Sheets Lookup]
        Prompt[Build Prompt<br/>Set Node]
        LLMCall[HTTP Request to Groq<br/>Structured JSON prompt]
        Validate[Validate JSON<br/>Code Node]
        Branch{Valid?}
        ErrorLog[Log Error<br/>Google Sheets - Errors tab]
        Store[Append Row<br/>Google Sheets - Main Log]
        Notify[Send Notification Email<br/>Gmail Node]
        RunLog[Log Execution<br/>Google Sheets - Execution Log]
    end

    subgraph Storage["System of Record"]
        Sheet[(Google Sheets)]
    end

    subgraph Humans["Internal Teams"]
        Team[Sales / Support / Production / Finance]
    end

    Gmail --> Trigger --> Extract --> Dedup --> Prompt --> LLMCall --> Validate --> Branch
    Branch -->|No| ErrorLog --> RunLog
    Branch -->|Yes| Store --> Notify --> RunLog
    Store --> Sheet
    ErrorLog --> Sheet
    Notify --> Team
    LLMCall --> Groq
```

**Why this shape:**
- The Gmail Trigger is the only entry point — no webhooks needed, so no public endpoint or ngrok tunnel to manage, which keeps the "buildable in a day" constraint realistic.
- Dedup happens *before* the (paid-in-effort, rate-limited) LLM call, not after — never waste an API call on an email you've already processed.
- Validation is a hard gate (`Branch`) — bad JSON never reaches the business log; it goes to a separate error log instead, so the human-facing Sheet stays trustworthy.
- Notification only fires on the "happy path," so internal teams are never pinged about a malformed/failed classification — that's an engineering concern, not a business one.
- A single `RunLog` step at the end means every execution — success or failure — leaves exactly one row of operational evidence.

---

## 4. Detailed Workflow Diagram (Node-Level)

```mermaid
flowchart TD
    A[Gmail Trigger<br/>New Email] --> B[Set: Extract Subject, Body,<br/>From Name, From Email, Message ID]
    B --> C{Google Sheets Lookup:<br/>Message ID already logged?}
    C -->|Yes - Duplicate| Z[No-Op / Stop]
    C -->|No - New| D[Set: Build System + User Prompt]
    D --> E[HTTP Request: Groq Chat Completions API]
    E --> F[Code: Parse + Validate JSON Schema]
    F --> G{Valid JSON with<br/>required fields?}
    G -->|No| H[Google Sheets Append:<br/>Errors Tab]
    H --> K[Google Sheets Append:<br/>Execution Log Tab]
    G -->|Yes| I[Google Sheets Append:<br/>Main Classification Log]
    I --> J[Gmail: Send Notification<br/>to Department Inbox]
    J --> K
```

---

## 5. Sequence Diagram (Runtime Behavior)

```mermaid
sequenceDiagram
    participant Cust as Customer
    participant GmailIn as Gmail (Inbox)
    participant N8N as n8n Workflow
    participant Sheets as Google Sheets
    participant Groq as Groq API
    participant Team as Internal Team (Email)

    Cust->>GmailIn: Sends email
    loop Every polling interval
        N8N->>GmailIn: Check for new messages
    end
    GmailIn-->>N8N: New message payload
    N8N->>Sheets: Check if Message-ID exists
    Sheets-->>N8N: Not found (new email)
    N8N->>Groq: POST /chat/completions (subject + body, JSON-only prompt)
    Groq-->>N8N: JSON classification response
    N8N->>N8N: Validate JSON against schema
    alt JSON valid
        N8N->>Sheets: Append row to Main Log
        N8N->>Team: Send notification email with summary + draft reply
    else JSON invalid or API error
        N8N->>Sheets: Append row to Errors tab
    end
    N8N->>Sheets: Append row to Execution Log (status, timestamp, duration)
```

---

## 6. Data Flow Summary

| Stage | Input | Transformation | Output |
|---|---|---|---|
| Gmail Trigger | Raw Gmail message object | n8n normalizes Gmail API payload | JSON with `id`, `subject`, `from`, `snippet`, `textPlain`/`textHtml` |
| Extract Fields | Trigger JSON | Pull subject, body, sender name/email, Gmail Message-ID into flat fields | `{ messageId, subject, body, fromName, fromEmail }` |
| Dedup Lookup | `messageId` | Query Google Sheets for existing row with same Message-ID | Boolean: found / not found |
| Build Prompt | `subject`, `body` | Insert into fixed system + user prompt template | `{ systemPrompt, userPrompt }` |
| Groq Call | `systemPrompt`, `userPrompt` | LLM inference (JSON-only response) | Raw text response (should be JSON) |
| Validate | Raw text | `JSON.parse` + required-field + type checks | `{ isValid: bool, data / errorReason }` |
| Store (success) | Validated data + original email metadata | Map fields to Sheet columns | New row in **Main Log** |
| Store (failure) | Error reason + original email metadata | Map fields to Error columns | New row in **Errors** tab |
| Notify | Validated data | Populate email template | Sent email to department address |
| Run Log | Status + timestamps | Append operational metadata | New row in **Execution Log** |

---

## 7. Google Sheets Schema (System of Record)

We use **one Google Sheet with three tabs**, so the whole system of record lives in a single file (simple, and easy for a reviewer to open and understand at a glance).

### 7.1 Tab: `Main Log` (the business-facing output)

| Column | Type | Description |
|---|---|---|
| `timestamp` | datetime | When the row was written |
| `message_id` | string | Gmail Message-ID (used for dedup) |
| `from_name` | string | Sender's display name |
| `from_email` | string | Sender's email address |
| `subject` | string | Original email subject |
| `category` | string | e.g., RFQ, Complaint, Order Status |
| `priority` | string | High / Medium / Low |
| `department` | string | Sales / Production / Finance / Logistics / Customer Support / Procurement / Management |
| `summary` | string | 1-2 sentence LLM summary |
| `customer_name` | string | Extracted from email body/signature if present |
| `company` | string | Extracted company name if present |
| `action_items` | string (joined) | Bullet list flattened to `; `-separated string |
| `draft_reply` | string | LLM-generated draft reply (never auto-sent) |
| `confidence_score` | number | 0–100 |
| `status` | string | `Pending Review` / `Reviewed` / `Sent` (manually updated by a human, or by a future phase) |

### 7.2 Tab: `Errors`

| Column | Type | Description |
|---|---|---|
| `timestamp` | datetime | When the failure occurred |
| `message_id` | string | Gmail Message-ID |
| `subject` | string | Original subject (for human triage) |
| `raw_llm_response` | string | The unparsed text Groq returned |
| `error_reason` | string | e.g., `Invalid JSON`, `Missing field: priority`, `Groq API 429` |
| `retry_count` | number | How many retries were attempted |

### 7.3 Tab: `Execution Log`

| Column | Type | Description |
|---|---|---|
| `timestamp` | datetime | Run timestamp |
| `message_id` | string | Which email this run was for |
| `status` | string | `Success` / `Failed` / `Duplicate Skipped` |
| `duration_ms` | number | End-to-end processing time |
| `notes` | string | Free text, e.g. which node failed |

**Why three tabs instead of three files:** one Google Sheets file = one credential connection to configure in n8n, one URL to bookmark, and a natural place for a future "Dashboard" tab with pivot tables/charts — while still keeping business data (Main Log) cleanly separated from engineering data (Errors, Execution Log).

---

## 8. Solution Design Decisions (the "why")

| Decision | Rationale |
|---|---|
| **Polling Gmail Trigger over Webhook/Push** | No public endpoint, no Google Cloud Pub/Sub setup needed — matches the "buildable in a day, low-code" constraint. Trade-off: near-real-time, not instant (acceptable for triage). |
| **Groq over OpenAI/Anthropic paid APIs** | Free tier, extremely fast inference (good for a live demo), and Llama 3.3 70B / DeepSeek-R1 are strong at structured JSON output. |
| **Google Sheets over a real database** | Zero setup cost, human-readable by non-technical stakeholders, native n8n node support, and perfectly adequate for a demo-scale volume of emails. Explicitly framed as a stepping stone to a real DB (Postgres/Airtable) in "Future Enhancements." |
| **Message-ID for dedup, not Sheet-side formulas** | Gmail Message-IDs are globally unique and stable, so a simple lookup node is more reliable than trying to hash subject+body. |
| **Hard validation gate before storage** | Keeps the business-facing Sheet 100% trustworthy — a reviewer should never see garbage/partial data. |
| **Separate Errors tab instead of failing the workflow** | n8n workflows that "hard fail" on bad input are fragile in production; logging and continuing is the correct production posture. |
| **No auto-send to customers** | Deliberate design requirement — demonstrates responsible AI deployment judgment, not just automation capability. |
| **Prompts centralized in one Set/Code node** | Prompt drift across multiple nodes is a common real-world maintenance failure; centralizing means one edit point. |

---

## 9. Manual Setup Checklist (things only you can do)

These are outside what I can do for you — they require access to your own Google/Groq accounts and the n8n instance UI.

### 9.1 n8n
- [ ] Install/confirm n8n Community Edition is running (self-hosted or n8n cloud free tier).
- [ ] Create a new, empty workflow named e.g. `AI Customer Email Classifier`.

### 9.2 Gmail / Google Cloud
- [ ] Create (or choose) the Gmail inbox that will receive customer emails.
- [ ] In Google Cloud Console: create a project (or reuse one), enable the **Gmail API**.
- [ ] Create OAuth 2.0 credentials (Client ID + Client Secret) for a **Desktop/Web app**, with the redirect URI n8n gives you during credential setup.
- [ ] In n8n, add a **Gmail OAuth2 credential**, complete the consent screen flow, and confirm it authenticates successfully.
- [ ] Decide the polling interval (e.g., every 1–5 minutes) — you'll set this on the Gmail Trigger node in Phase 2.

### 9.3 Groq
- [ ] Create a free account at Groq (console.groq.com or equivalent).
- [ ] Generate an API key.
- [ ] Store it in n8n as an **HTTP Header Auth credential** (or generic credential) — never paste it directly into a node's URL/body.
- [ ] Confirm which model you'll use (`llama-3.3-70b-versatile` or a DeepSeek-R1 variant on Groq) — note the exact model string from Groq's current model list, since these change over time.

### 9.4 Google Sheets
- [ ] Create one new Google Sheet, name it e.g. `Customer Email Automation Log`.
- [ ] Create three tabs named exactly: `Main Log`, `Errors`, `Execution Log`.
- [ ] Add the header row to each tab, using exactly the column names listed in Section 7 above (this matters — n8n's Google Sheets node maps by header name).
- [ ] Share/confirm the Sheet is accessible by the Google account you'll connect in n8n.
- [ ] In n8n, add a **Google Sheets OAuth2 credential** using the same (or appropriate) Google account, and confirm it can list the Sheet.

### 9.5 Notification Routing
- [ ] Decide: will department notifications go to (a) one shared internal inbox, or (b) different addresses per department? Have those email addresses ready — we'll map `department → email` in Phase 3.

### 9.6 Test Data
- [ ] Have 3–5 sample customer emails ready (or let me draft them in Phase 6 "Testing") covering: an RFQ, a complaint, an order status question, a payment issue, and a vague/ambiguous email — this will let us validate classification quality once built.

---

## 10. What's Next

Once the above manual checklist is complete (or in parallel), we move to:

**Phase 2:** Gmail Trigger + Field Extraction + Dedup Lookup (first working segment of the pipeline, testable in isolation).

Let me know when you're ready, or if you'd like to adjust anything in this Phase 1 design first (e.g., sheet schema, categories, or architecture choices) before we start building.
